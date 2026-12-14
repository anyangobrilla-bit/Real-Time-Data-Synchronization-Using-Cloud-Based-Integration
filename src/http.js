// Small HTTP helpers shared by the integration clients.

// A failure worth retrying: network error, timeout, 429 or 5xx.
export class TransientError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'TransientError';
    this.status = status;
  }
}

// A failure that will not succeed on retry (bad request, bad credentials).
// The queue sends these straight to the dead-letter queue.
export class PermanentError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'PermanentError';
    this.status = status;
  }
}

// fetch with a timeout, turning HTTP errors into Transient/Permanent errors.
export async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 10000, service = 'API' } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new TransientError(`${service} unreachable: ${err.name === 'TimeoutError' ? 'timed out' : err.message}`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (res.ok) return data;
  const detail = typeof data === 'object' && data ? JSON.stringify(data).slice(0, 200) : String(text).slice(0, 200);
  const message = `${service} returned ${res.status}: ${detail}`;
  if (res.status === 429 || res.status >= 500) throw new TransientError(message, res.status);
  throw new PermanentError(message, res.status);
}

// URL-encode nested objects the way Stripe's API expects (a[b][c]=value).
export function formEncode(obj, prefix = '') {
  const parts = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof value === 'object') parts.push(formEncode(value, name));
    else parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  }
  return parts.filter(Boolean).join('&');
}
