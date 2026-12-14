// Google Sheets: appends one row per paid order. Authenticates with OAuth 2.0
// using a Google service account (the JWT bearer grant, RFC 7523): the server
// signs a short JWT with the account's private key and exchanges it for an
// access token. Written with node:crypto, no Google SDK.
import { sign as cryptoSign, createPrivateKey } from 'node:crypto';
import { request } from '../http.js';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

export function serviceAccountJwt(account, { tokenUrl, now = Date.now() }) {
  const iat = Math.floor(now / 1000);
  const unsigned = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({ iss: account.client_email, scope: SCOPE, aud: tokenUrl, iat, exp: iat + 3600 })}`;
  const signature = cryptoSign('RSA-SHA256', Buffer.from(unsigned), createPrivateKey(account.private_key));
  return `${unsigned}.${signature.toString('base64url')}`;
}

export class GoogleSheets {
  constructor({ serviceAccount, sheetId, range, tokenUrl, apiBase }) {
    this.mode = 'google';
    this.account = serviceAccount;
    this.sheetId = sheetId;
    this.range = range;
    this.tokenUrl = tokenUrl;
    this.apiBase = apiBase;
    this.token = null;
  }

  // Access tokens last an hour; reuse one until a minute before it expires.
  async accessToken() {
    if (this.token && this.token.expiresAt > Date.now() + 60000) return this.token.value;
    const data = await request(this.tokenUrl, {
      method: 'POST',
      service: 'Google OAuth',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: serviceAccountJwt(this.account, { tokenUrl: this.tokenUrl }),
      }).toString(),
    });
    this.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 };
    return this.token.value;
  }

  async appendRow(values) {
    const url = `${this.apiBase}/v4/spreadsheets/${encodeURIComponent(this.sheetId)}/values/${encodeURIComponent(this.range)}:append` +
      '?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS';
    const send = async () => request(url, {
      method: 'POST',
      service: 'Google Sheets',
      headers: { Authorization: `Bearer ${await this.accessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [values] }),
    });
    try {
      return await send();
    } catch (err) {
      // A token revoked or expired early: get a new one and try once more.
      if (err.status === 401) {
        this.token = null;
        return send();
      }
      throw err;
    }
  }
}

// Local stand-in that keeps rows in the data store, shown on the dashboard.
export class EmulatedSheet {
  constructor({ store }) {
    this.mode = 'emulated';
    this.store = store;
  }

  async appendRow(values) {
    await this.store.addSheetRow(values);
    return { updates: { updatedRows: 1 } };
  }
}

export const SHEET_HEADER = ['Order', 'Date', 'Customer', 'Email', 'Items', 'Total', 'Currency', 'Payment reference'];

export function orderRow(order) {
  return [
    order.number,
    order.paidAt,
    order.customer.name,
    order.customer.email,
    order.items.map((i) => `${i.qty} x ${i.name}`).join('; '),
    (order.totalCents / 100).toFixed(2),
    order.currency.toUpperCase(),
    order.payment?.reference || '',
  ];
}
