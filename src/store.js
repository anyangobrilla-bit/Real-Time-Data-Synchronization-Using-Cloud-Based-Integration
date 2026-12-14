// Local data store: everything in memory, saved to a JSON file shortly after
// each change (temp file + rename, so a crash never leaves half a file).
// The methods are async so the same core code can use DynamoDB on AWS.
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const LOG_LIMIT = 500;

export class LocalStore {
  constructor(dataDir) {
    this.file = join(dataDir, 'db.json');
    mkdirSync(dataDir, { recursive: true });
    const blank = { orders: {}, processedEvents: {}, log: [], alerts: [], sheetRows: [], outbox: [], queue: [], deadLetters: [], counter: 1000, faults: { email: 0, sheets: 0, duplicateWebhooks: false } };
    this.data = existsSync(this.file) ? { ...blank, ...JSON.parse(readFileSync(this.file, 'utf8')) } : blank;
    this.timer = null;
  }

  save() {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 50);
    this.timer.unref?.();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.file);
  }

  // ---- orders ----
  async nextOrderNumber() {
    this.data.counter += 1;
    this.save();
    return `ORD-${this.data.counter}`;
  }
  async getOrder(id) {
    return structuredClone(this.data.orders[id] || null);
  }
  async putOrder(order) {
    this.data.orders[order.id] = structuredClone(order);
    this.save();
  }
  // Read-modify-write in one step, so two workers finishing at the same time
  // cannot overwrite each other's status.
  async updateOrder(id, fn) {
    const order = this.data.orders[id];
    if (!order) return null;
    fn(order);
    order.updatedAt = new Date().toISOString();
    this.save();
    return structuredClone(order);
  }
  async listOrders(limit = 50) {
    return Object.values(this.data.orders).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  }

  // ---- idempotency: true the first time an event ID is seen ----
  async claimEvent(eventId) {
    if (this.data.processedEvents[eventId]) return false;
    this.data.processedEvents[eventId] = new Date().toISOString();
    this.save();
    return true;
  }

  // ---- log and alerts ----
  async appendLog(entry) {
    this.data.log.unshift(entry);
    this.data.log.length = Math.min(this.data.log.length, LOG_LIMIT);
    this.save();
  }
  async recentLog(n = 100) {
    return this.data.log.slice(0, n);
  }
  async addAlert(alert) {
    this.data.alerts.unshift(alert);
    this.data.alerts.length = Math.min(this.data.alerts.length, 100);
    this.save();
  }

  // ---- per-integration counters for the dashboard ----
  async recordStat(name, ok, durationMs, error) {
    const s = ((this.data.stats ??= {})[name] ??= { success: 0, failure: 0, latencies: [], lastSuccessAt: null, lastFailureAt: null, lastError: null });
    if (ok) {
      s.success += 1;
      s.lastSuccessAt = new Date().toISOString();
      s.latencies = [...s.latencies, durationMs].slice(-100);
    } else {
      s.failure += 1;
      s.lastFailureAt = new Date().toISOString();
      s.lastError = error;
    }
    this.save();
  }
  async getStats() {
    return structuredClone(this.data.stats || {});
  }

  // ---- emulated services ----
  async addSheetRow(values) {
    this.data.sheetRows.push(values);
    this.save();
  }
  async addOutbox(message) {
    this.data.outbox.unshift(message);
    this.data.outbox.length = Math.min(this.data.outbox.length, 200);
    this.save();
  }

  // Write once more and stop saving (used when the server shuts down).
  close() {
    this.flush();
    this.closed = true;
  }

  get faults() {
    return this.data.faults;
  }
}
