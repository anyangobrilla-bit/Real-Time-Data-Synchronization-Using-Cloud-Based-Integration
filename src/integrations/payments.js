// Payments: Stripe Checkout (test mode) through its REST API, plus a local
// simulator that behaves the same way, including signed webhooks.
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { request, formEncode } from '../http.js';

// ---------- webhook signatures (Stripe scheme) ----------

// Stripe signs "<timestamp>.<raw body>" with HMAC-SHA256 and sends
// "Stripe-Signature: t=<timestamp>,v1=<hex signature>".
export function signWebhook(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = createHmac('sha256', secret).update(`${timestamp}.${payload}`).digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

export function verifyWebhook(payload, header, secret, { toleranceSec = 300, now = Date.now() } = {}) {
  if (!header || !secret) return false;
  const parts = {};
  const signatures = [];
  for (const item of String(header).split(',')) {
    const [k, v] = item.split('=');
    if (k === 't') parts.t = v;
    if (k === 'v1') signatures.push(v);
  }
  const t = Number(parts.t);
  if (!t || !signatures.length) return false;
  // Old signatures are refused, so a captured webhook cannot be replayed later.
  if (Math.abs(now / 1000 - t) > toleranceSec) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex'));
  return signatures.some((s) => {
    const got = Buffer.from(s);
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

// ---------- real Stripe ----------

export class StripePayments {
  constructor({ secretKey, apiBase = 'https://api.stripe.com' }) {
    this.mode = 'stripe';
    this.secretKey = secretKey;
    this.apiBase = apiBase;
  }

  async createCheckoutSession(order, { successUrl, cancelUrl }) {
    const params = {
      mode: 'payment',
      client_reference_id: order.id,
      customer_email: order.customer.email,
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: { order_id: order.id },
      payment_intent_data: { metadata: { order_id: order.id } },
      line_items: Object.fromEntries(order.items.map((item, i) => [i, {
        quantity: item.qty,
        price_data: { currency: order.currency, unit_amount: item.unitCents, product_data: { name: item.name } },
      }])),
    };
    const session = await request(`${this.apiBase}/v1/checkout/sessions`, {
      method: 'POST',
      service: 'Stripe',
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': `checkout-${order.id}`,
      },
      body: formEncode(params),
    });
    return { id: session.id, url: session.url };
  }
}

// ---------- local simulator ----------

// Mimics Stripe Checkout: a hosted payment page, Stripe's test card numbers,
// and a signed webhook sent to our own endpoint after payment.
export const TEST_CARDS = {
  '4242424242424242': 'success',
  '4000000000000002': 'card_declined',
  '4000000000009995': 'insufficient_funds',
};

export class SimulatedPayments {
  constructor({ publicUrl, webhookUrl, webhookSecret, faults }) {
    this.mode = 'simulated';
    this.publicUrl = publicUrl;
    this.webhookUrl = webhookUrl;
    this.webhookSecret = webhookSecret;
    this.faults = faults;
    this.sessions = new Map();
  }

  async createCheckoutSession(order, { successUrl, cancelUrl }) {
    const id = `cs_test_sim_${randomBytes(12).toString('hex')}`;
    this.sessions.set(id, { id, order, successUrl, cancelUrl, status: 'open' });
    return { id, url: `${this.publicUrl}/sim-checkout/${id}` };
  }

  session(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    const { order, ...rest } = s;
    return { ...rest, orderId: order.id, amountCents: order.totalCents, currency: order.currency, email: order.customer.email };
  }

  // Called by the simulated checkout page when the customer pays.
  async pay(sessionId, cardNumber) {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== 'open') return { ok: false, error: 'This checkout session is no longer open.' };
    const outcome = TEST_CARDS[String(cardNumber).replace(/\s+/g, '')] || 'card_declined';
    const paymentIntent = `pi_sim_${randomBytes(10).toString('hex')}`;
    if (outcome !== 'success') {
      this.#sendWebhook('payment_intent.payment_failed', {
        id: paymentIntent, object: 'payment_intent', metadata: { order_id: s.order.id },
        last_payment_error: { code: outcome, message: outcome === 'insufficient_funds' ? 'Your card has insufficient funds.' : 'Your card was declined.' },
      });
      return { ok: false, error: outcome === 'insufficient_funds' ? 'Your card has insufficient funds.' : 'Your card was declined.' };
    }
    s.status = 'complete';
    const event = {
      id: s.id, object: 'checkout.session', client_reference_id: s.order.id, payment_status: 'paid',
      amount_total: s.order.totalCents, currency: s.order.currency, payment_intent: paymentIntent,
      customer_details: { email: s.order.customer.email }, metadata: { order_id: s.order.id },
    };
    this.#sendWebhook('checkout.session.completed', event);
    return { ok: true, redirect: s.successUrl };
  }

  // Deliver the event like Stripe does: signed, retried if our endpoint fails,
  // and sometimes more than once (turned on from the dashboard to show that
  // duplicate deliveries are ignored).
  #sendWebhook(type, object) {
    const payload = JSON.stringify({
      id: `evt_sim_${randomBytes(12).toString('hex')}`, object: 'event', type, created: Math.floor(Date.now() / 1000),
      data: { object },
    });
    const copies = this.faults?.duplicateWebhooks ? 2 : 1;
    for (let i = 0; i < copies; i++) this.#deliver(payload, 0, 300 + i * 400);
  }

  #deliver(payload, attempt, delayMs) {
    setTimeout(async () => {
      try {
        const res = await fetch(this.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signWebhook(payload, this.webhookSecret) },
          body: payload,
        });
        if (!res.ok && res.status >= 500 && attempt < 5) this.#deliver(payload, attempt + 1, 1000 * 2 ** attempt);
      } catch {
        if (attempt < 5) this.#deliver(payload, attempt + 1, 1000 * 2 ** attempt);
      }
    }, delayMs).unref?.();
  }
}
