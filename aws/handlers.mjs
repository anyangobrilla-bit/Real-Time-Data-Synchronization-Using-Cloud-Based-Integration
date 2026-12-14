// AWS Lambda handlers. They reuse src/core.js unchanged; only the store
// (DynamoDB), the queue (SQS) and the way secrets are loaded differ from the
// local server. The AWS SDK v3 is included in the Lambda Node.js runtime.
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { SQSClient, SendMessageCommand, ChangeMessageVisibilityCommand } from '@aws-sdk/client-sqs';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { createCore, publicOrder, CATALOG, CURRENCY, InputError } from '../src/core.js';
import { StripePayments } from '../src/integrations/payments.js';
import { SendGridEmail } from '../src/integrations/email.js';
import { GoogleSheets } from '../src/integrations/sheets.js';
import { PermanentError } from '../src/http.js';
import { backoffDelay } from '../src/queue.js';

const env = process.env;
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const sqs = new SQSClient({});
const QUEUES = { 'email.receipt': env.EMAIL_QUEUE_URL, 'sheets.append': env.SHEETS_QUEUE_URL };
const DLQS = { 'email.receipt': env.EMAIL_DLQ_URL, 'sheets.append': env.SHEETS_DLQ_URL };
const MAX_ATTEMPTS = Number(env.MAX_ATTEMPTS || 5);

// ---------- DynamoDB store, same methods as the local store ----------
const store = {
  faults: {},
  async nextOrderNumber() {
    const r = await ddb.send(new UpdateCommand({
      TableName: env.ORDERS_TABLE, Key: { id: '#counter' },
      UpdateExpression: 'ADD n :one', ExpressionAttributeValues: { ':one': 1 }, ReturnValues: 'UPDATED_NEW',
    }));
    return `ORD-${1000 + r.Attributes.n}`;
  },
  async getOrder(id) {
    return (await ddb.send(new GetCommand({ TableName: env.ORDERS_TABLE, Key: { id } }))).Item || null;
  },
  async putOrder(order) {
    await ddb.send(new PutCommand({ TableName: env.ORDERS_TABLE, Item: { ...order, rev: 1 } }));
  },
  // Optimistic locking: write only if nobody else changed the order since we
  // read it; otherwise read again and reapply the change.
  async updateOrder(id, fn) {
    for (let i = 0; i < 5; i++) {
      const order = await this.getOrder(id);
      if (!order) return null;
      const rev = order.rev || 0;
      fn(order);
      order.updatedAt = new Date().toISOString();
      order.rev = rev + 1;
      try {
        await ddb.send(new PutCommand({
          TableName: env.ORDERS_TABLE, Item: order,
          ConditionExpression: 'attribute_not_exists(rev) OR rev = :rev', ExpressionAttributeValues: { ':rev': rev },
        }));
        return order;
      } catch (err) {
        if (err.name !== 'ConditionalCheckFailedException') throw err;
      }
    }
    throw new Error(`Could not update order ${id}: too many concurrent changes`);
  },
  async listOrders(limit = 50) {
    const r = await ddb.send(new ScanCommand({ TableName: env.ORDERS_TABLE, Limit: 200 }));
    return (r.Items || []).filter((o) => o.id !== '#counter').sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
  },
  // Conditional put: succeeds only the first time this event ID is written.
  async claimEvent(eventId) {
    try {
      await ddb.send(new PutCommand({
        TableName: env.EVENTS_TABLE,
        Item: { id: eventId, at: new Date().toISOString(), expiresAt: Math.floor(Date.now() / 1000) + 30 * 86400 },
        ConditionExpression: 'attribute_not_exists(id)',
      }));
      return true;
    } catch (err) {
      if (err.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  // Logs and alerts go to CloudWatch Logs (the core prints one JSON line per
  // entry); the dead-letter alarms in the template send the alert emails.
  async appendLog() {},
  async addAlert() {},
  // CloudWatch Embedded Metric Format: this log line becomes a custom metric.
  async recordStat(name, ok, durationMs) {
    console.log(JSON.stringify({
      _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: 'OrderSync', Dimensions: [['Integration']], Metrics: [{ Name: ok ? 'Succeeded' : 'Failed', Unit: 'Count' }, { Name: 'DurationMs', Unit: 'Milliseconds' }] }] },
      Integration: name, [ok ? 'Succeeded' : 'Failed']: 1, DurationMs: durationMs || 0,
    }));
  },
};

const queue = {
  async send(type, body) {
    await sqs.send(new SendMessageCommand({ QueueUrl: QUEUES[type], MessageBody: JSON.stringify({ type, body }) }));
  },
};

// ---------- secrets and core, loaded once per Lambda container ----------
let corePromise = null;
function getCore() {
  corePromise ??= (async () => {
    const secret = JSON.parse((await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: env.SECRET_ARN }))).SecretString);
    const config = { publicUrl: env.PUBLIC_URL, alertEmail: env.ALERT_EMAIL, stripe: { webhookSecret: secret.stripeWebhookSecret } };
    return createCore({
      store,
      queue,
      config,
      payments: new StripePayments({ secretKey: secret.stripeSecretKey }),
      email: new SendGridEmail({ apiKey: secret.sendGridApiKey, from: env.EMAIL_FROM }),
      sheets: new GoogleSheets({
        serviceAccount: secret.googleServiceAccount, sheetId: env.GOOGLE_SHEET_ID, range: 'Orders!A:H',
        tokenUrl: 'https://oauth2.googleapis.com/token', apiBase: 'https://sheets.googleapis.com',
      }),
    });
  })();
  return corePromise;
}

// ---------- API Gateway (HTTP API) ----------
const json = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export async function api(event) {
  const core = await getCore();
  const method = event.requestContext.http.method;
  const path = event.rawPath;
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '';
  try {
    if (method === 'GET' && path === '/api/products') return json(200, { currency: CURRENCY, products: CATALOG });
    if (method === 'POST' && path === '/api/orders') return json(200, await core.createOrder(JSON.parse(raw || '{}')));
    if (method === 'GET' && path.startsWith('/api/orders/')) {
      const o = await store.getOrder(event.pathParameters.id);
      return o ? json(200, publicOrder(o)) : json(404, { error: 'Order not found' });
    }
    if (method === 'POST' && path === '/webhooks/stripe') {
      const r = await core.handleWebhook(raw, event.headers['stripe-signature']);
      return json(r.status, r.body);
    }
    return json(404, { error: 'Not found' });
  } catch (err) {
    if (err instanceof InputError) return json(400, { error: err.message });
    console.log(JSON.stringify({ level: 'error', integration: 'api', message: err.message }));
    return json(502, { error: 'A connected service failed' });
  }
}

// ---------- SQS workers ----------
// A failed message is reported back to SQS with a backoff delay. On the last
// attempt, or for an error that retrying cannot fix, it is moved to the
// dead-letter queue straight away and the order is marked for attention.
async function work(event, process) {
  const core = await getCore();
  const failures = [];
  for (const record of event.Records) {
    const { type, body } = JSON.parse(record.body);
    const attempts = Number(record.attributes.ApproximateReceiveCount);
    const msg = { id: record.messageId, type, body, attempts };
    try {
      await process(core, body, msg);
    } catch (err) {
      if (err instanceof PermanentError || attempts >= MAX_ATTEMPTS) {
        await core.onDead(msg, err);
        await sqs.send(new SendMessageCommand({ QueueUrl: DLQS[type], MessageBody: record.body, MessageAttributes: { error: { DataType: 'String', StringValue: err.message.slice(0, 250) } } }));
      } else {
        const delayMs = backoffDelay(attempts, { baseDelayMs: 2000, maxDelayMs: 300000 });
        await core.onRetry(msg, err, delayMs);
        const queueUrl = QUEUES[type];
        await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: record.receiptHandle, VisibilityTimeout: Math.ceil(delayMs / 1000) }));
        failures.push({ itemIdentifier: record.messageId });
      }
    }
  }
  return { batchItemFailures: failures };
}

export const emailWorker = (event) => work(event, (core, body, msg) => core.processEmail(body, msg));
export const sheetsWorker = (event) => work(event, (core, body, msg) => core.processSheets(body, msg));
