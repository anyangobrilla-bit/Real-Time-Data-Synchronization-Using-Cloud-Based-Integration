// A local message queue that behaves like Amazon SQS with a dead-letter queue:
// - each message is handled by the worker registered for its type;
// - a failed message is retried after an exponential backoff with jitter;
// - after maxAttempts failures (or one permanent failure) it moves to the
//   dead-letter queue, where it waits until someone redrives it.
// Messages are saved with the store, so pending work survives a restart.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PermanentError } from './http.js';

export function backoffDelay(attempt, { baseDelayMs, maxDelayMs }, random = Math.random) {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2)); // "equal jitter"
}

export class LocalQueue extends EventEmitter {
  constructor({ store, maxAttempts = 5, baseDelayMs = 1000, maxDelayMs = 30000, pollMs = 100, concurrency = 4 }) {
    super();
    this.store = store;
    this.opts = { maxAttempts, baseDelayMs, maxDelayMs };
    this.pollMs = pollMs;
    this.concurrency = concurrency;
    this.handlers = new Map();
    this.inFlight = new Set();
    this.timer = null;
    // Messages that were in flight when the process stopped become visible again.
    for (const m of this.store.data.queue) m.inFlight = false;
  }

  get messages() {
    return this.store.data.queue;
  }
  get deadLetters() {
    return this.store.data.deadLetters;
  }

  handle(type, fn) {
    this.handlers.set(type, fn);
  }

  async send(type, body, { delayMs = 0 } = {}) {
    const msg = { id: randomUUID(), type, body, attempts: 0, sentAt: new Date().toISOString(), visibleAt: Date.now() + delayMs, inFlight: false, lastError: null };
    this.messages.push(msg);
    this.store.save();
    this.emit('sent', msg);
    return msg.id;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  // Deliver every message that is due, up to the concurrency limit.
  async poll(now = Date.now()) {
    const due = this.messages.filter((m) => !m.inFlight && m.visibleAt <= now);
    const work = [];
    for (const msg of due) {
      if (this.inFlight.size >= this.concurrency) break;
      work.push(this.#deliver(msg));
    }
    await Promise.all(work);
  }

  // Wait until nothing is due or in flight (used by tests).
  async drain({ timeoutMs = 5000 } = {}) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      await this.poll();
      if (!this.inFlight.size && !this.messages.some((m) => m.visibleAt <= Date.now())) return;
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async #deliver(msg) {
    const handler = this.handlers.get(msg.type);
    if (!handler) return;
    msg.inFlight = true;
    msg.attempts += 1;
    this.inFlight.add(msg.id);
    const started = Date.now();
    try {
      await handler(msg.body, msg);
      this.#remove(msg);
      this.emit('succeeded', msg, Date.now() - started);
    } catch (err) {
      msg.inFlight = false;
      msg.lastError = err.message;
      const permanent = err instanceof PermanentError;
      if (permanent || msg.attempts >= this.opts.maxAttempts) {
        this.#remove(msg);
        const dead = { ...msg, deadAt: new Date().toISOString(), reason: permanent ? 'permanent error' : `failed ${msg.attempts} times` };
        this.deadLetters.unshift(dead);
        this.emit('dead', dead, err);
      } else {
        msg.visibleAt = Date.now() + backoffDelay(msg.attempts, this.opts);
        this.emit('retrying', msg, err, msg.visibleAt - Date.now());
      }
    } finally {
      this.inFlight.delete(msg.id);
      this.store.save();
    }
  }

  #remove(msg) {
    const i = this.messages.indexOf(msg);
    if (i >= 0) this.messages.splice(i, 1);
  }

  // Move a dead letter back onto the queue with a fresh attempt count.
  redrive(id) {
    const i = this.deadLetters.findIndex((m) => m.id === id);
    if (i < 0) return false;
    const [dead] = this.deadLetters.splice(i, 1);
    this.messages.push({ id: dead.id, type: dead.type, body: dead.body, attempts: 0, sentAt: dead.sentAt, visibleAt: Date.now(), inFlight: false, lastError: dead.lastError });
    this.store.save();
    this.emit('redriven', dead);
    return true;
  }

  depth() {
    return {
      waiting: this.messages.filter((m) => !m.inFlight && m.attempts === 0).length,
      retrying: this.messages.filter((m) => !m.inFlight && m.attempts > 0).length,
      inFlight: this.inFlight.size,
      dead: this.deadLetters.length,
    };
  }
}
