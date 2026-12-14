// End-to-end tests of the integration flow, using the local emulations.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, waitFor, placeAndPay, ORDER, ADMIN_KEY, sleep } from './helpers.js';
import { signWebhook } from '../src/integrations/payments.js';

let app;
before(async () => (app = await startApp()));
after(async () => app.stop());

const order = (id) => app.store.getOrder(id);

test('a paid order is emailed and synced to the sheet within a second', async () => {
  const started = Date.now();
  const { order: o, paid } = await placeAndPay(app);
  assert.equal(paid.ok, true);
  const done = await waitFor(async () => ((await order(o.id)).status === 'completed' ? order(o.id) : null));
  assert.ok(Date.now() - started < 1000, 'synchronised in under a second');
  assert.equal(done.integrations.email.status, 'done');
  assert.equal(done.integrations.sheets.status, 'done');
  const row = app.store.data.sheetRows.find((r) => r[0] === o.number);
  assert.deepEqual(row.slice(2, 7), ['Amina Wanjiru', 'amina@example.org', '2 x Kenya AA Coffee Beans, 500 g; 1 x Handwoven Sisal Tote Bag', '60.00', 'USD']);
  const mail = app.store.data.outbox.find((m) => m.subject === `Receipt for order ${o.number}`);
  assert.equal(mail.to, 'amina@example.org');
  assert.match(mail.text, /Total paid: USD 60\.00/);
});

test('prices come from the server, not from the browser', async () => {
  const res = await app.call('POST', '/api/orders', { ...ORDER, items: [{ productId: 'kenya-aa-coffee', qty: 1, unitCents: 1 }] });
  assert.equal(res.body.order.totalCents, 1800);
  const bad = await app.call('POST', '/api/orders', { ...ORDER, items: [{ productId: 'no-such-thing', qty: 1 }] });
  assert.equal(bad.status, 400);
  const noEmail = await app.call('POST', '/api/orders', { ...ORDER, customer: { name: 'X', email: 'not-an-email' } });
  assert.equal(noEmail.status, 400);
});

test('a declined card marks the order failed and starts no follow-up jobs', async () => {
  const { order: o, paid } = await placeAndPay(app, '4000 0000 0000 0002');
  assert.equal(paid.ok, false);
  assert.match(paid.error, /declined/);
  const failed = await waitFor(async () => ((await order(o.id)).status === 'payment_failed' ? order(o.id) : null));
  assert.equal(failed.integrations.email.status, 'waiting');
  assert.ok(!app.queue.messages.some((m) => m.body.orderId === o.id));
});

test('a webhook with a bad or old signature is rejected', async () => {
  const payload = JSON.stringify({ id: 'evt_forged', type: 'checkout.session.completed', data: { object: {} } });
  const forged = await fetch(app.base + '/webhooks/stripe', { method: 'POST', headers: { 'Stripe-Signature': signWebhook(payload, 'wrong-secret') }, body: payload });
  assert.equal(forged.status, 400);
  const old = signWebhook(payload, app.config.stripe.webhookSecret, Math.floor(Date.now() / 1000) - 3600);
  const replayed = await fetch(app.base + '/webhooks/stripe', { method: 'POST', headers: { 'Stripe-Signature': old }, body: payload });
  assert.equal(replayed.status, 400);
});

test('a webhook delivered twice is processed once (idempotency)', async () => {
  app.store.faults.duplicateWebhooks = true;
  const before = app.store.data.outbox.length;
  const { order: o } = await placeAndPay(app);
  await waitFor(async () => (await order(o.id)).status === 'completed');
  await sleep(600); // the second copy arrives about 400 ms after the first
  app.store.faults.duplicateWebhooks = false;
  assert.equal(app.store.data.outbox.length - before, 1, 'one receipt');
  assert.equal(app.store.data.sheetRows.filter((r) => r[0] === o.number).length, 1, 'one sheet row');
  assert.ok(app.store.data.log.some((l) => /Duplicate webhook/.test(l.message)));
});

test('a failing service is retried with backoff, then dead-lettered with an alert, then redriven', async () => {
  app.store.faults.sheets = 1; // the sheet API "returns 503" every time
  const { order: o } = await placeAndPay(app);
  const dead = await waitFor(() => app.queue.deadLetters.find((d) => d.body.orderId === o.id));
  assert.equal(dead.attempts, 3);
  assert.match(dead.lastError, /503/);
  const stuck = await order(o.id);
  assert.equal(stuck.status, 'needs_attention');
  assert.equal(stuck.integrations.email.status, 'done', 'email is not held up by the sheet');
  assert.equal(stuck.integrations.sheets.status, 'failed');
  assert.ok(app.store.data.alerts.some((a) => a.orderId === o.id));
  assert.equal(app.store.data.log.filter((l) => l.orderId === o.id && /Retrying in/.test(l.message)).length, 2);

  // The outage ends; an operator retries from the dashboard.
  app.store.faults.sheets = 0;
  const res = await app.call('POST', `/api/admin/dead-letters/${dead.id}/retry`, undefined, { 'x-api-key': ADMIN_KEY });
  assert.equal(res.status, 200);
  const fixed = await waitFor(async () => ((await order(o.id)).status === 'completed' ? order(o.id) : null));
  assert.equal(fixed.integrations.sheets.status, 'done');
});

test('the dashboard API needs the API key, or the cookie issued for it', async () => {
  assert.equal((await app.call('GET', '/api/admin/overview')).status, 401);
  assert.equal((await app.call('GET', '/api/admin/overview', undefined, { 'x-api-key': 'wrong' })).status, 401);
  const login = await app.call('POST', '/api/admin/login', { apiKey: ADMIN_KEY });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const ok = await app.call('GET', '/api/admin/overview', undefined, { cookie });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.modes.payments, 'simulated');
  assert.ok(ok.body.integrations.email.success >= 1);
});

test('the order page receives live status updates (Server-Sent Events)', async () => {
  const created = await app.call('POST', '/api/orders', ORDER);
  const id = created.body.order.id;
  const res = await fetch(`${app.base}/api/stream?order=${id}`);
  const reader = res.body.getReader();
  const seen = [];
  const reading = (async () => {
    let buf = '';
    while (!seen.includes('completed')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += Buffer.from(value).toString();
      for (const m of buf.matchAll(/event: order\ndata: (.+)\n/g)) seen.push(JSON.parse(m[1]).status);
      buf = buf.slice(buf.lastIndexOf('\n\n') + 2);
    }
  })();
  await app.call('POST', `/api/sim-checkout/${created.body.checkoutUrl.split('/').pop()}/pay`, { card: '4242424242424242' });
  await Promise.race([reading, sleep(3000)]);
  reader.cancel();
  assert.ok(seen.includes('paid'), 'saw paid');
  assert.ok(seen.includes('completed'), 'saw completed');
});

test('security headers are set on every response', async () => {
  const res = await fetch(app.base + '/');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
});
