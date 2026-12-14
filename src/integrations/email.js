// Email: SendGrid's v3 Mail Send API (API-key authentication), or a local
// outbox that keeps the message so the dashboard can show it.
import { request } from '../http.js';

export class SendGridEmail {
  constructor({ apiKey, from, apiBase = 'https://api.sendgrid.com' }) {
    this.mode = 'sendgrid';
    this.apiKey = apiKey;
    this.from = from;
    this.apiBase = apiBase;
  }

  async send({ to, subject, text, html }) {
    await request(`${this.apiBase}/v3/mail/send`, {
      method: 'POST',
      service: 'SendGrid',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: this.from },
        subject,
        content: [{ type: 'text/plain', value: text }, ...(html ? [{ type: 'text/html', value: html }] : [])],
      }),
    });
    return { provider: 'sendgrid' };
  }
}

export class OutboxEmail {
  constructor({ from, store }) {
    this.mode = 'outbox';
    this.from = from;
    this.store = store;
  }

  async send({ to, subject, text }) {
    await this.store.addOutbox({ from: this.from, to, subject, text, sentAt: new Date().toISOString() });
    return { provider: 'outbox' };
  }
}

const money = (cents, currency) => `${currency.toUpperCase()} ${(cents / 100).toFixed(2)}`;

export function receiptEmail(order) {
  const lines = order.items.map((i) => `  ${i.qty} x ${i.name}  ${money(i.unitCents * i.qty, order.currency)}`);
  const text = [
    `Hi ${order.customer.name},`,
    '',
    `Thank you for your order ${order.number}. Your payment has been received.`,
    '',
    ...lines,
    '',
    `  Total paid: ${money(order.totalCents, order.currency)}`,
    `  Payment reference: ${order.payment?.reference || ''}`,
    '',
    'We will let you know when it ships.',
  ].join('\n');
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const html = `<p>Hi ${esc(order.customer.name)},</p><p>Thank you for your order <b>${esc(order.number)}</b>. Your payment has been received.</p>` +
    `<table>${order.items.map((i) => `<tr><td>${i.qty} x ${esc(i.name)}</td><td>${money(i.unitCents * i.qty, order.currency)}</td></tr>`).join('')}` +
    `<tr><td><b>Total paid</b></td><td><b>${money(order.totalCents, order.currency)}</b></td></tr></table>`;
  return { to: order.customer.email, subject: `Receipt for order ${order.number}`, text, html };
}
