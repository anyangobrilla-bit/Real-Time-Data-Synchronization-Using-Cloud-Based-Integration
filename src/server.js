// Local server: shop API, payment webhook, monitoring API and live updates
// (Server-Sent Events), wired to the local store and queue.
import { createServer as createHttpServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { LocalStore } from './store.js';
import { LocalQueue } from './queue.js';
import { createCore, publicOrder, CATALOG, CURRENCY, InputError } from './core.js';
import { StripePayments, SimulatedPayments } from './integrations/payments.js';
import { SendGridEmail, OutboxEmail } from './integrations/email.js';
import { GoogleSheets, EmulatedSheet, SHEET_HEADER } from './integrations/sheets.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
const CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";

export function createApp(config, { logger = console } = {}) {
  const store = new LocalStore(config.dataDir);
  const queue = new LocalQueue({ store, ...config.queue });

  // ---- live updates (Server-Sent Events) ----
  const streams = new Set();
  const publish = (type, data) => {
    const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const s of streams) {
      if (s.admin || (type === 'order' && data.id === s.orderId)) s.res.write(frame);
    }
  };

  // ---- service clients: real when configured, emulated otherwise ----
  const payments = config.stripe.mode === 'stripe'
    ? new StripePayments(config.stripe)
    : new SimulatedPayments({ publicUrl: config.publicUrl, webhookUrl: `http://127.0.0.1:${config.port}/webhooks/stripe`, webhookSecret: config.stripe.webhookSecret, faults: store.faults });
  const email = config.email.mode === 'sendgrid' ? new SendGridEmail(config.email) : new OutboxEmail({ from: config.email.from, store });
  const sheets = config.sheets.mode === 'google' ? new GoogleSheets(config.sheets) : new EmulatedSheet({ store });

  const core = createCore({ store, queue, payments, email, sheets, publish, config, logger });
  queue.handle('email.receipt', core.processEmail);
  queue.handle('sheets.append', core.processSheets);
  queue.on('retrying', (msg, err, delay) => core.onRetry(msg, err, delay).catch(() => {}));
  queue.on('dead', (msg, err) => core.onDead(msg, err).catch(() => {}));
  queue.on('redriven', (msg) => core.onRedrive(msg).catch(() => {}));
  queue.on('sent', () => publish('queue', queue.depth()));
  queue.on('succeeded', () => publish('queue', queue.depth()));

  // ---- admin authentication: API key, or a cookie issued for it ----
  const sessionToken = createHmac('sha256', config.adminApiKey).update('dashboard-session').digest('base64url');
  const isAdmin = (req) => {
    const key = req.headers['x-api-key'] || '';
    const cookie = (req.headers.cookie || '').match(/(?:^|;\s*)admin=([^;]+)/)?.[1] || '';
    return safeEqual(key, config.adminApiKey) || safeEqual(cookie, sessionToken);
  };

  async function overview() {
    const orders = await store.listOrders(200);
    const stats = await store.getStats();
    const summary = (name) => {
      const s = stats[name] || { success: 0, failure: 0, latencies: [] };
      const lat = [...s.latencies].sort((a, b) => a - b);
      return { ...s, latencies: undefined, p50: lat[Math.floor(lat.length / 2)] ?? null, p95: lat[Math.floor(lat.length * 0.95)] ?? null };
    };
    const paid = orders.filter((o) => o.integrations.payment.status === 'done').length;
    const failedPayments = orders.filter((o) => o.integrations.payment.status === 'failed').length;
    return {
      modes: { payments: payments.mode, email: email.mode, sheets: sheets.mode },
      integrations: { payment: { success: paid, failure: failedPayments }, email: summary('email'), sheets: summary('sheets') },
      queue: queue.depth(),
      deadLetters: queue.deadLetters.slice(0, 50),
      orders: orders.slice(0, 30),
      log: await store.recentLog(80),
      alerts: store.data.alerts.slice(0, 20),
      faults: store.faults,
      sheet: { header: SHEET_HEADER, rows: store.data.sheetRows.slice(-50) },
      outbox: store.data.outbox.slice(0, 20),
    };
  }

  const routes = [
    ['GET', /^\/health$/, () => ({ ok: true, queue: queue.depth() })],
    ['GET', /^\/api\/products$/, () => ({ currency: CURRENCY, products: CATALOG })],
    ['POST', /^\/api\/orders$/, async (req) => core.createOrder(await readJSON(req))],
    ['GET', /^\/api\/orders\/([\w-]+)$/, async (req, [id]) => {
      const o = await store.getOrder(id);
      if (!o) throw httpError(404, 'Order not found');
      return publicOrder(o);
    }],
    ['POST', /^\/webhooks\/stripe$/, async (req, _m, res) => {
      const raw = await readRaw(req);
      const result = await core.handleWebhook(raw, req.headers['stripe-signature']);
      res.statusCode = result.status;
      return result.body;
    }],

    // Simulated Stripe Checkout (local mode only).
    ['GET', /^\/api\/sim-checkout\/([\w-]+)$/, (req, [id]) => {
      const s = payments.session?.(id);
      if (!s) throw httpError(404, 'Checkout session not found');
      return s;
    }],
    ['POST', /^\/api\/sim-checkout\/([\w-]+)\/pay$/, async (req, [id]) => {
      if (!payments.pay) throw httpError(404, 'Not available');
      return payments.pay(id, (await readJSON(req)).card);
    }],

    // Monitoring dashboard API.
    ['POST', /^\/api\/admin\/login$/, async (req, _m, res) => {
      if (!safeEqual(String((await readJSON(req)).apiKey || ''), config.adminApiKey)) throw httpError(401, 'Wrong API key');
      res.setHeader('Set-Cookie', `admin=${sessionToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`);
      return { ok: true };
    }],
    ['POST', /^\/api\/admin\/logout$/, (req, _m, res) => {
      res.setHeader('Set-Cookie', 'admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return { ok: true };
    }],
    ['GET', /^\/api\/admin\/overview$/, (req) => (requireAdmin(req), overview())],
    ['POST', /^\/api\/admin\/faults$/, async (req) => {
      requireAdmin(req);
      const body = await readJSON(req);
      for (const k of ['email', 'sheets']) if (body[k] !== undefined) store.faults[k] = Math.max(0, Math.min(1, Number(body[k]) || 0));
      if (body.duplicateWebhooks !== undefined) store.faults.duplicateWebhooks = !!body.duplicateWebhooks;
      store.save();
      await core.log('info', 'dashboard', `Fault injection set: email ${store.faults.email * 100}%, sheets ${store.faults.sheets * 100}%, duplicate webhooks ${store.faults.duplicateWebhooks ? 'on' : 'off'}`);
      publish('faults', store.faults);
      return store.faults;
    }],
    ['POST', /^\/api\/admin\/dead-letters\/retry-all$/, (req) => {
      requireAdmin(req);
      const ids = queue.deadLetters.map((m) => m.id);
      ids.forEach((id) => queue.redrive(id));
      return { redriven: ids.length };
    }],
    ['POST', /^\/api\/admin\/dead-letters\/([\w-]+)\/retry$/, (req, [id]) => {
      requireAdmin(req);
      if (!queue.redrive(id)) throw httpError(404, 'Not in the dead-letter queue');
      return { ok: true };
    }],
  ];

  function requireAdmin(req) {
    if (!isAdmin(req)) throw httpError(401, 'API key required');
  }

  function openStream(req, res, { admin, orderId }) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const entry = { res, admin, orderId };
    streams.add(entry);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      streams.delete(entry);
    });
  }

  async function handle(req, res) {
    for (const [k, v] of Object.entries({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': CSP })) res.setHeader(k, v);
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/api/stream') {
      const orderId = url.searchParams.get('order');
      if (!orderId) return sendJSON(res, 400, { error: 'order is required' });
      return openStream(req, res, { admin: false, orderId });
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/stream') {
      if (!isAdmin(req)) return sendJSON(res, 401, { error: 'API key required' });
      return openStream(req, res, { admin: true });
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/webhooks/') || url.pathname === '/health') {
      for (const [method, pattern, fn] of routes) {
        const m = url.pathname.match(pattern);
        if (m && method === req.method) {
          try {
            const out = await fn(req, m.slice(1), res);
            if (!res.writableEnded) sendJSON(res, res.statusCode === 200 ? 200 : res.statusCode, out);
          } catch (err) {
            const status = err.status || (err instanceof InputError ? 400 : 502);
            if (status >= 500) await core.log('error', 'api', `${req.method} ${url.pathname} failed: ${err.message}`);
            sendJSON(res, status, { error: status === 502 ? `A connected service failed: ${err.message}` : err.message });
          }
          return;
        }
      }
      return sendJSON(res, 404, { error: 'Not found' });
    }
    if (url.pathname.startsWith('/sim-checkout/')) return serveFile(res, 'sim-checkout.html');
    return serveFile(res, url.pathname === '/' ? 'index.html' : url.pathname);
  }

  const server = createHttpServer((req, res) => handle(req, res).catch(() => res.writableEnded || sendJSON(res, 500, { error: 'Server error' })));
  server.on('listening', () => queue.start());
  server.on('close', () => {
    queue.stop();
    for (const s of streams) s.res.end();
    store.close();
  });
  return { server, store, queue, core, payments, email, sheets, publish };
}

// ---------- helpers ----------

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

async function readRaw(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 256 * 1024) throw httpError(413, 'Body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJSON(req) {
  const raw = await readRaw(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw httpError(400, 'Body must be JSON');
  }
}

function sendJSON(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveFile(res, path) {
  let rel;
  try {
    rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, '');
  } catch {
    return sendJSON(res, 400, { error: 'Bad path' });
  }
  const file = join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + sep)) return sendJSON(res, 403, { error: 'Forbidden' });
  try {
    if (!(await stat(file)).isFile()) throw new Error();
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(await readFile(file));
  } catch {
    sendJSON(res, 404, { error: 'Not found' });
  }
}
