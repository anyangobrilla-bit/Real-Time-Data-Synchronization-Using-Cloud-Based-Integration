// The integration logic, independent of where it runs. The local server and
// the AWS Lambda handlers both build this core from their own store, queue
// and service clients.
import { randomUUID } from 'node:crypto';
import { verifyWebhook } from './integrations/payments.js';
import { receiptEmail } from './integrations/email.js';
import { orderRow } from './integrations/sheets.js';
import { TransientError } from './http.js';

export const CATALOG = [
  { id: 'kenya-aa-coffee', name: 'Kenya AA Coffee Beans, 500 g', unitCents: 230000, image: '/img/coffee.svg' },
  { id: 'kericho-gold-tea', name: 'Kericho Gold Tea, 100 bags', unitCents: 85000, image: '/img/tea.svg' },
  { id: 'sisal-tote', name: 'Handwoven Sisal Tote Bag', unitCents: 310000, image: '/img/tote.svg' },
  { id: 'kikoy-towel', name: 'Cotton Kikoy Beach Towel', unitCents: 195000, image: '/img/kikoy.svg' },
  { id: 'soapstone-bowl', name: 'Kisii Soapstone Bowl', unitCents: 285000, image: '/img/bowl.svg' },
];
export const CURRENCY = 'kes'; // Kenya shillings; amounts are in cents, as Stripe expects

// "KSh 2,300" (whole shillings are shown without decimals).
export function formatKsh(cents) {
  const v = cents / 100;
  return `KSh ${v.toLocaleString('en-KE', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

export class InputError extends Error {}

export function createCore({ store, queue, payments, email, sheets, publish = () => {}, config, logger = console }) {
  const faults = () => store.faults || {};

  async function log(level, integration, message, extra = {}) {
    const entry = { at: new Date().toISOString(), level, integration, message, ...extra };
    await store.appendLog(entry);
    logger.log(JSON.stringify(entry)); // one JSON line per event; CloudWatch can search these
    publish('log', entry);
  }

  async function changed(order) {
    if (order) publish('order', publicOrder(order));
  }

  // Simulated outage, switched on from the dashboard to show retries working.
  function maybeFail(name) {
    const rate = Number(faults()[name] || 0);
    if (rate > 0 && Math.random() < rate) throw new TransientError(`Simulated outage: ${name} service returned 503`, 503);
  }

  // ---------- 1. order and checkout ----------

  async function createOrder({ customer = {}, items = [] }) {
    const name = String(customer.name || '').trim().slice(0, 80);
    const mail = String(customer.email || '').trim().slice(0, 120);
    if (!name) throw new InputError('Please enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail)) throw new InputError('Please enter a valid email address.');
    const lines = [];
    for (const { productId, qty } of items) {
      const product = CATALOG.find((p) => p.id === productId);
      const n = Number(qty);
      if (!product || !Number.isInteger(n) || n < 1 || n > 20) throw new InputError('One of the items in the cart is not valid.');
      lines.push({ productId, name: product.name, unitCents: product.unitCents, qty: n });
    }
    if (!lines.length) throw new InputError('Your cart is empty.');

    const now = new Date().toISOString();
    const order = {
      id: randomUUID(),
      number: await store.nextOrderNumber(),
      customer: { name, email: mail },
      items: lines,
      currency: CURRENCY,
      totalCents: lines.reduce((s, l) => s + l.unitCents * l.qty, 0), // prices come from the server, never the browser
      status: 'pending_payment',
      integrations: {
        payment: { status: 'pending', provider: payments.mode },
        email: { status: 'waiting', provider: email.mode },
        sheets: { status: 'waiting', provider: sheets.mode },
      },
      createdAt: now,
      updatedAt: now,
    };
    const started = Date.now();
    const session = await payments.createCheckoutSession(order, {
      successUrl: `${config.publicUrl}/order.html?id=${order.id}`,
      cancelUrl: `${config.publicUrl}/?cancelled=${order.id}`,
    });
    order.checkout = { sessionId: session.id };
    await store.putOrder(order);
    await log('info', 'payment', `Checkout session created for ${order.number}`, { orderId: order.id, durationMs: Date.now() - started });
    await changed(order);
    return { order: publicOrder(order), checkoutUrl: session.url };
  }

  // ---------- 2. payment webhook ----------

  async function handleWebhook(rawBody, signature) {
    if (!verifyWebhook(rawBody, signature, config.stripe.webhookSecret)) {
      await log('warn', 'payment', 'Webhook rejected: invalid or expired signature');
      return { status: 400, body: { error: 'Invalid signature' } };
    }
    const event = JSON.parse(rawBody);
    // Stripe may deliver the same event more than once; act on it only once.
    if (!(await store.claimEvent(event.id))) {
      await log('info', 'payment', `Duplicate webhook ${event.id} ignored`);
      return { status: 200, body: { received: true, duplicate: true } };
    }
    const obj = event.data?.object || {};
    const orderId = obj.client_reference_id || obj.metadata?.order_id;

    if (event.type === 'checkout.session.completed' && orderId) {
      const order = await store.updateOrder(orderId, (o) => {
        o.status = 'paid';
        o.paidAt = new Date().toISOString();
        o.payment = { reference: obj.payment_intent, amountCents: obj.amount_total };
        o.integrations.payment = { ...o.integrations.payment, status: 'done', at: o.paidAt };
        o.integrations.email.status = 'queued';
        o.integrations.sheets.status = 'queued';
      });
      if (!order) return { status: 200, body: { received: true, unknownOrder: true } };
      // Fan out: each downstream system gets its own message and retries on its own.
      await queue.send('email.receipt', { orderId });
      await queue.send('sheets.append', { orderId });
      await log('info', 'payment', `Payment confirmed for ${order.number}; receipt and sheet sync queued`, { orderId });
      await changed(order);
    } else if (event.type === 'payment_intent.payment_failed' && orderId) {
      const reason = obj.last_payment_error?.message || 'Payment failed';
      const order = await store.updateOrder(orderId, (o) => {
        if (o.status !== 'pending_payment') return;
        o.status = 'payment_failed';
        o.integrations.payment = { ...o.integrations.payment, status: 'failed', error: reason };
      });
      await log('warn', 'payment', `Payment failed for ${order?.number || orderId}: ${reason}`, { orderId });
      await changed(order);
    }
    return { status: 200, body: { received: true } };
  }

  // ---------- 3. workers ----------

  async function runStep(name, orderId, msg, action) {
    const order = await store.getOrder(orderId);
    if (!order) return; // deleted; nothing to do
    if (order.integrations[name].status === 'done') return; // already done by an earlier delivery
    const started = Date.now();
    maybeFail(name);
    await action(order);
    const updated = await store.updateOrder(orderId, (o) => {
      o.integrations[name] = { ...o.integrations[name], status: 'done', at: new Date().toISOString(), attempts: msg?.attempts ?? 1, error: null };
      if (o.integrations.email.status === 'done' && o.integrations.sheets.status === 'done') o.status = 'completed';
    });
    await store.recordStat?.(name, true, Date.now() - started);
    const what = name === 'email' ? `Receipt emailed to ${order.customer.email}` : `Row added to ${sheets.mode === 'google' ? 'Google Sheet' : 'sheet'}`;
    await log('info', name, `${what} for ${order.number}`, { orderId, attempt: msg?.attempts ?? 1, durationMs: Date.now() - started });
    await changed(updated);
  }

  const processEmail = ({ orderId }, msg) => runStep('email', orderId, msg, (order) => email.send(receiptEmail(order)));
  const processSheets = ({ orderId }, msg) => runStep('sheets', orderId, msg, (order) => sheets.appendRow(orderRow(order)));

  const stepName = (type) => (type === 'email.receipt' ? 'email' : 'sheets');

  async function onRetry(msg, err, delayMs) {
    const name = stepName(msg.type);
    await store.recordStat?.(name, false, 0, err.message);
    const order = await store.updateOrder(msg.body.orderId, (o) => {
      o.integrations[name] = { ...o.integrations[name], status: 'retrying', attempts: msg.attempts, error: err.message, nextTryAt: new Date(Date.now() + delayMs).toISOString() };
    });
    await log('warn', name, `Attempt ${msg.attempts} failed for ${order?.number || msg.body.orderId}: ${err.message}. Retrying in ${(delayMs / 1000).toFixed(1)} s`, { orderId: msg.body.orderId, attempt: msg.attempts });
    await changed(order);
  }

  async function onDead(msg, err) {
    const name = stepName(msg.type);
    await store.recordStat?.(name, false, 0, err.message);
    const order = await store.updateOrder(msg.body.orderId, (o) => {
      o.integrations[name] = { ...o.integrations[name], status: 'failed', attempts: msg.attempts, error: err.message };
      o.status = 'needs_attention';
    });
    const alert = { at: new Date().toISOString(), integration: name, orderId: msg.body.orderId, messageId: msg.id, text: `${name === 'email' ? 'Receipt email' : 'Sheet sync'} for ${order?.number || msg.body.orderId} moved to the dead-letter queue after ${msg.attempts} attempt(s): ${err.message}` };
    await store.addAlert(alert);
    await log('error', name, alert.text, { orderId: msg.body.orderId, attempt: msg.attempts });
    publish('alert', alert);
    await changed(order);
    // Tell the operations team. If email itself is down this fails too, which
    // is why the alert is also kept on the dashboard.
    if (name !== 'email') {
      email.send({ to: config.alertEmail, subject: `Integration alert: ${name}`, text: alert.text }).catch(() => {});
    }
  }

  async function onRedrive(msg) {
    const name = stepName(msg.type);
    const order = await store.updateOrder(msg.body.orderId, (o) => {
      o.integrations[name] = { ...o.integrations[name], status: 'queued', error: null };
      if (o.status === 'needs_attention') o.status = 'paid';
    });
    await log('info', name, `Dead letter for ${order?.number || msg.body.orderId} sent back to the queue`, { orderId: msg.body.orderId });
    await changed(order);
  }

  return { createOrder, handleWebhook, processEmail, processSheets, onRetry, onDead, onRedrive, log };
}

// What the shop page may see about an order.
export function publicOrder(o) {
  return {
    id: o.id, number: o.number, status: o.status, customer: { name: o.customer.name }, items: o.items,
    totalCents: o.totalCents, currency: o.currency, createdAt: o.createdAt, paidAt: o.paidAt || null,
    integrations: Object.fromEntries(Object.entries(o.integrations).map(([k, v]) => [k, { status: v.status, attempts: v.attempts || 0, at: v.at || null }])),
  };
}
