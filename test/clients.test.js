// The real Stripe, SendGrid and Google clients, tested against stand-in
// servers on localhost that check each request the way the real API would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { fakeService } from './helpers.js';
import { StripePayments, verifyWebhook, signWebhook } from '../src/integrations/payments.js';
import { SendGridEmail } from '../src/integrations/email.js';
import { GoogleSheets } from '../src/integrations/sheets.js';
import { PermanentError, TransientError } from '../src/http.js';
import { backoffDelay, LocalQueue } from '../src/queue.js';

const order = {
  id: 'ord-1', currency: 'kes', customer: { name: 'Amina', email: 'amina@example.org' },
  items: [{ name: 'Kenya AA Coffee Beans, 500 g', unitCents: 230000, qty: 2 }],
};

test('Stripe: creates a Checkout Session with the secret key, form encoding and an idempotency key', async () => {
  const stripe = await fakeService(() => [200, { id: 'cs_test_123', url: 'https://checkout.stripe.com/c/pay/cs_test_123' }]);
  const client = new StripePayments({ secretKey: 'sk_test_abc', apiBase: stripe.url });
  const s = await client.createCheckoutSession(order, { successUrl: 'http://shop/ok', cancelUrl: 'http://shop/no' });
  assert.equal(s.url, 'https://checkout.stripe.com/c/pay/cs_test_123');
  const call = stripe.calls[0];
  assert.equal(call.url, '/v1/checkout/sessions');
  assert.equal(call.headers.authorization, 'Bearer sk_test_abc');
  assert.equal(call.headers['idempotency-key'], 'checkout-ord-1');
  const form = new URLSearchParams(call.body);
  assert.equal(form.get('client_reference_id'), 'ord-1');
  assert.equal(form.get('line_items[0][price_data][unit_amount]'), '230000');
  assert.equal(form.get('line_items[0][price_data][currency]'), 'kes');
  assert.equal(form.get('line_items[0][quantity]'), '2');
  await stripe.close();
});

test('Stripe webhook signatures: valid, tampered, wrong secret, too old', () => {
  const body = '{"id":"evt_1"}';
  const header = signWebhook(body, 'whsec_x');
  assert.ok(verifyWebhook(body, header, 'whsec_x'));
  assert.ok(!verifyWebhook(body.replace('1', '2'), header, 'whsec_x'));
  assert.ok(!verifyWebhook(body, header, 'whsec_y'));
  assert.ok(!verifyWebhook(body, signWebhook(body, 'whsec_x', Math.floor(Date.now() / 1000) - 600), 'whsec_x'));
});

test('SendGrid: sends with the API key; 4xx is permanent, 5xx is retried', async () => {
  const sg = await fakeService((call, n) => (n === 1 ? [202, null] : n === 2 ? [503, { errors: ['busy'] }] : [400, { errors: [{ message: 'bad from address' }] }]));
  const mail = new SendGridEmail({ apiKey: 'SG.key', from: 'orders@shop.example', apiBase: sg.url });
  await mail.send({ to: 'amina@example.org', subject: 'Receipt', text: 'Thanks' });
  const body = JSON.parse(sg.calls[0].body);
  assert.equal(sg.calls[0].headers.authorization, 'Bearer SG.key');
  assert.equal(body.personalizations[0].to[0].email, 'amina@example.org');
  await assert.rejects(mail.send({ to: 'a@b.c', subject: 's', text: 't' }), TransientError);
  await assert.rejects(mail.send({ to: 'a@b.c', subject: 's', text: 't' }), PermanentError);
  await sg.close();
});

test('Google Sheets: OAuth 2.0 service-account token (RS256 JWT), reused, then refreshed after a 401', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const account = { client_email: 'sync@project.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  let tokens = 0;
  const google = await fakeService((call, n) => {
    if (call.url === '/token') {
      const form = new URLSearchParams(call.body);
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [h, c, s] = form.get('assertion').split('.');
      assert.ok(verify('RSA-SHA256', Buffer.from(`${h}.${c}`), publicKey, Buffer.from(s, 'base64url')), 'JWT signature verifies');
      const claims = JSON.parse(Buffer.from(c, 'base64url'));
      assert.equal(claims.iss, account.client_email);
      assert.equal(claims.scope, 'https://www.googleapis.com/auth/spreadsheets');
      tokens += 1;
      return [200, { access_token: `token-${tokens}`, expires_in: 3600 }];
    }
    // The append endpoint rejects the first token on the third call, as if it had been revoked.
    if (call.headers.authorization === 'Bearer token-1' && n >= 4) return [401, { error: 'invalid_token' }];
    return [200, { updates: { updatedRows: 1 } }];
  });
  const sheets = new GoogleSheets({ serviceAccount: account, sheetId: 'sheet123', range: 'Orders!A:H', tokenUrl: `${google.url}/token`, apiBase: google.url });
  await sheets.appendRow(['ORD-1', 'x']);
  await sheets.appendRow(['ORD-2', 'y']);
  assert.equal(tokens, 1, 'token reused');
  await sheets.appendRow(['ORD-3', 'z']);
  assert.equal(tokens, 2, 'new token after 401');
  const append = google.calls.find((c) => c.url.startsWith('/v4/'));
  assert.match(append.url, /^\/v4\/spreadsheets\/sheet123\/values\/Orders!A%3AH:append\?valueInputOption=USER_ENTERED/);
  assert.deepEqual(JSON.parse(append.body), { values: [['ORD-1', 'x']] });
  await google.close();
});

test('backoff grows exponentially, with jitter, up to the cap', () => {
  const opts = { baseDelayMs: 1000, maxDelayMs: 30000 };
  assert.equal(backoffDelay(1, opts, () => 0), 500);
  assert.equal(backoffDelay(1, opts, () => 1), 1000);
  assert.equal(backoffDelay(4, opts, () => 1), 8000);
  assert.equal(backoffDelay(10, opts, () => 1), 30000);
});

test('queue: a permanent error goes straight to the dead-letter queue', async () => {
  const store = { data: { queue: [], deadLetters: [] }, save() {} };
  const q = new LocalQueue({ store, maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 10 });
  q.handle('job', async () => {
    throw new PermanentError('bad request', 400);
  });
  await q.send('job', { n: 1 });
  await q.drain();
  assert.equal(q.deadLetters.length, 1);
  assert.equal(q.deadLetters[0].attempts, 1);
  assert.equal(q.deadLetters[0].reason, 'permanent error');
});
