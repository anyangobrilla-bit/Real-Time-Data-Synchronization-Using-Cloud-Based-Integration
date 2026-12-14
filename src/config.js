// All settings come from environment variables. Anything not configured
// falls back to a local emulation, so the whole system runs with no accounts.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// Load KEY=value lines from a .env file in the project root, if there is one.
export function loadEnvFile(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

export function readConfig(env = process.env, root = process.cwd()) {
  const google = env.GOOGLE_SERVICE_ACCOUNT_FILE && existsSync(env.GOOGLE_SERVICE_ACCOUNT_FILE)
    ? JSON.parse(readFileSync(env.GOOGLE_SERVICE_ACCOUNT_FILE, 'utf8'))
    : null;
  return {
    port: Number(env.PORT || 4000),
    publicUrl: env.PUBLIC_URL || `http://localhost:${env.PORT || 4000}`,
    dataDir: env.DATA_DIR || join(root, 'data'),
    // Key for the monitoring dashboard and admin API.
    adminApiKey: env.ADMIN_API_KEY || 'dashboard-demo-key',

    stripe: env.STRIPE_SECRET_KEY
      ? { mode: 'stripe', secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET || '', apiBase: env.STRIPE_API_BASE || 'https://api.stripe.com' }
      : { mode: 'simulated', webhookSecret: env.STRIPE_WEBHOOK_SECRET || 'whsec_simulated_local_secret' },

    email: env.SENDGRID_API_KEY
      ? { mode: 'sendgrid', apiKey: env.SENDGRID_API_KEY, from: env.EMAIL_FROM || 'orders@shop.example', apiBase: env.SENDGRID_API_BASE || 'https://api.sendgrid.com' }
      : { mode: 'outbox', from: env.EMAIL_FROM || 'orders@shop.example' },

    sheets: google && env.GOOGLE_SHEET_ID
      ? {
          mode: 'google',
          serviceAccount: google,
          sheetId: env.GOOGLE_SHEET_ID,
          range: env.GOOGLE_SHEET_RANGE || 'Orders!A:H',
          tokenUrl: env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
          apiBase: env.GOOGLE_SHEETS_API_BASE || 'https://sheets.googleapis.com',
        }
      : { mode: 'emulated' },

    alertEmail: env.ALERT_EMAIL || 'ops@shop.example',

    queue: {
      maxAttempts: Number(env.QUEUE_MAX_ATTEMPTS || 5),
      baseDelayMs: Number(env.QUEUE_BASE_DELAY_MS || 1000),
      maxDelayMs: Number(env.QUEUE_MAX_DELAY_MS || 30000),
      pollMs: Number(env.QUEUE_POLL_MS || 100),
    },
  };
}
