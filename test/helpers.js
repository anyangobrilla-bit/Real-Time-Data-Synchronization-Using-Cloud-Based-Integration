import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../src/config.js';
import { createApp } from '../src/server.js';

export const ADMIN_KEY = 'test-admin-key';

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// Start the app on a free port with an empty data folder and fast retries.
export async function startApp(env = {}) {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'sync-test-'));
  const config = readConfig({
    PORT: String(port), PUBLIC_URL: `http://localhost:${port}`, DATA_DIR: dataDir, ADMIN_API_KEY: ADMIN_KEY,
    QUEUE_BASE_DELAY_MS: '20', QUEUE_MAX_DELAY_MS: '80', QUEUE_MAX_ATTEMPTS: '3', QUEUE_POLL_MS: '10', ...env,
  });
  const app = createApp(config, { logger: { log() {} } });
  await new Promise((r) => app.server.listen(port, r));
  const base = `http://localhost:${port}`;
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  const stop = async () => {
    await new Promise((r) => {
      app.server.close(r);
      app.server.closeAllConnections();
    });
    rmSync(dataDir, { recursive: true, force: true });
  };
  return Object.assign(app, { config, base, call, stop });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll until fn() returns something truthy.
export async function waitFor(fn, { timeoutMs = 4000, everyMs = 20 } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(everyMs);
  }
  throw new Error('timed out waiting');
}

export const ORDER = {
  customer: { name: 'Amina Wanjiru', email: 'amina@example.org' },
  items: [{ productId: 'kenya-aa-coffee', qty: 2 }, { productId: 'sisal-tote', qty: 1 }],
};

// Place an order and pay for it on the simulated checkout.
export async function placeAndPay(app, card = '4242424242424242') {
  const created = await app.call('POST', '/api/orders', ORDER);
  const sessionId = created.body.checkoutUrl.split('/').pop();
  const paid = await app.call('POST', `/api/sim-checkout/${sessionId}/pay`, { card });
  return { order: created.body.order, paid: paid.body };
}

// A tiny HTTP server standing in for an external API.
export async function fakeService(handler) {
  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const call = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
      calls.push(call);
      let status, body;
      try {
        [status, body] = await handler(call, calls.length);
      } catch (err) {
        // An assertion inside the stand-in fails the request instead of hanging it.
        [status, body] = [599, { assertion: err.message }];
      }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, r));
  const close = () => new Promise((r) => {
    server.close(r);
    server.closeAllConnections();
  });
  return { url: `http://localhost:${server.address().port}`, calls, close };
}
