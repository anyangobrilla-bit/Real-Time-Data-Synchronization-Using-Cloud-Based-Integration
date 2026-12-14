# Technical documentation

## Use case

A small online shop, Savanna Goods, sells five products. When a customer pays, three things must happen and stay consistent:

1. the payment is confirmed by the payment provider;
2. the customer receives an email receipt;
3. the order is added to the shop's order sheet in Google Sheets, which the owner uses for fulfilment and accounting.

Each step uses a different external service. Any of them can be slow or unavailable at the moment an order arrives.

## Architecture

```
 Browser (Vue.js)                     Integration service (Node.js)                         External services
 ----------------                     -----------------------------                         -----------------
 Shop ── POST /api/orders ──────────> create order, price from catalogue ───────────────>  Stripe Checkout
   │                                  store order (pending_payment)                         (hosted payment page)
   └── redirect to checkout ───────────────────────────────────────────────────────────>        │
                                                                                                │ signed webhook
 Order page <── SSE ─────────────────  POST /webhooks/stripe  <─────────────────────────────────┘
                                       verify HMAC signature, ignore duplicates
                                       mark order paid
                                       send two messages ──> queue
                                                              ├── email.receipt ──> email worker ──> SendGrid
                                                              └── sheets.append ──> sheet worker ──> Google Sheets (OAuth 2.0)
                                       failures: backoff retry ──> dead-letter queue ──> alert
 Dashboard <── SSE ──────────────────  every step logged and published live
```

The design is event-driven. The webhook handler does only the work that must happen at once: verify, record, enqueue. It answers the provider within milliseconds. Email and sheet sync are separate messages with separate workers, so a Google outage never delays a receipt, and each one retries on its own schedule.

### Components

| Component | File | Responsibility |
| --- | --- | --- |
| HTTP server | `src/server.js` | Shop API, webhook endpoint, dashboard API, Server-Sent Events, static files, security headers |
| Integration core | `src/core.js` | Order creation, webhook handling, the two workers, retry and dead-letter callbacks. Has no knowledge of where it runs. |
| Queue | `src/queue.js` | SQS-style queue: visibility, exponential backoff with jitter, max attempts, dead-letter queue, redrive, persisted across restarts |
| Store | `src/store.js` | Orders, processed event IDs, log, alerts, counters; JSON file with atomic writes |
| Payments | `src/integrations/payments.js` | Stripe Checkout Sessions over REST; webhook signing and verification; local simulator |
| Email | `src/integrations/email.js` | SendGrid Mail Send API; local outbox; receipt template |
| Sheets | `src/integrations/sheets.js` | OAuth 2.0 service-account token (JWT bearer grant); `values:append`; local sheet |
| AWS handlers | `aws/handlers.mjs` | The same core with DynamoDB, SQS and Secrets Manager |

### Order states

| Status | Meaning |
| --- | --- |
| `pending_payment` | Order created, customer sent to checkout |
| `payment_failed` | The provider reported a declined or failed payment |
| `paid` | Payment confirmed; email and sheet jobs queued |
| `completed` | Receipt sent and sheet row written |
| `needs_attention` | Paid, but a job reached the dead-letter queue |

Each integration also has its own status: `waiting`, `queued`, `retrying` (with attempt count), `done` or `failed`.

## Real-time synchronisation

- Webhook to queue: the payment provider pushes the confirmation. Nothing polls for it.
- Queue to workers: the local queue checks for due messages every 100 ms. On AWS, SQS triggers Lambda directly.
- To the browser: the order page and the dashboard keep a Server-Sent Events connection open. Every state change is pushed to them, and the browser reconnects by itself if the connection drops. The order page reloads the order on reconnect, so it never shows stale data.

In the emulated setup, the time from clicking Pay to the order being `completed` is under a second. The automated test asserts this.

## Authentication and security

| Connection | Method |
| --- | --- |
| Server → Stripe | Secret API key as a Bearer token; an `Idempotency-Key` per order, so a retried request cannot create two sessions |
| Stripe → server (webhook) | `Stripe-Signature` header: HMAC-SHA256 of `timestamp.body` with the endpoint secret, compared in constant time; signatures older than 5 minutes are refused, which blocks replays |
| Server → SendGrid | API key as a Bearer token |
| Server → Google Sheets | OAuth 2.0 JWT bearer grant (RFC 7523): a JWT signed with the service account's RSA key (RS256) is exchanged for an hour-long access token. The token is cached and refreshed when it expires or a call returns 401. |
| Operator → dashboard | API key, exchanged for an HttpOnly, SameSite=Strict session cookie (an HMAC of the key, so the key itself is never stored in the browser) |

Other measures:

- Prices are always taken from the server's catalogue, never from the browser.
- Every response carries a Content Security Policy, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`.
- Request bodies are capped at 256 KB.
- On AWS, keys live in Secrets Manager. DynamoDB tables and SQS queues are encrypted at rest, and each Lambda function gets only the permissions it needs.

## Error handling

| Mechanism | Where | What it does |
| --- | --- | --- |
| Transient vs permanent errors | `src/http.js` | Network errors, timeouts, 429 and 5xx are transient and retried. Other 4xx responses are permanent and go straight to the dead-letter queue, since retrying a bad request cannot help. |
| Exponential backoff with jitter | `src/queue.js` | Wait about 1, 2, 4, 8 s and so on, capped at 30 s, with a random half so many failed jobs do not all retry at once |
| Dead-letter queue | `src/queue.js` | After 5 attempts (configurable), or on a permanent error, the message is kept aside with its last error |
| Redrive | dashboard, `POST /api/admin/dead-letters/:id/retry` | Puts a dead letter back on the queue with a fresh attempt count |
| Idempotency | `store.claimEvent`, worker checks | A webhook event ID is processed once; a worker skips a step already marked done; Stripe requests carry an idempotency key |
| Alerts | `core.onDead` | Recorded on the dashboard and emailed to `ALERT_EMAIL`. On AWS, CloudWatch alarms on each dead-letter queue notify an SNS topic. |
| Logging | `core.log` | One JSON line per event (searchable in CloudWatch Logs Insights), also kept for the dashboard |
| Durability | `src/store.js` | Queue messages are saved with the store, so work survives a restart. Writes go to a temp file that is then renamed. |

## Monitoring

The dashboard (`/dashboard.html`) shows, live:

- one tile per integration: successes, failed attempts, latency (p50 and p95), the last error, and a health dot that turns amber while retrying and red when something is dead-lettered;
- queue depth: waiting, in flight, waiting to retry, dead-lettered;
- alerts, and the dead-letter queue with Retry and Retry all buttons;
- recent orders with each integration's status;
- the event log;
- the emulated sheet and email outbox, when those are in use;
- fault injection controls.

On AWS, the template adds:
- a CloudWatch dashboard with queue depths, function errors, worker duration (p95) and a log query for warnings and errors;
- a custom metric (`OrderSync` namespace) per integration, written in Embedded Metric Format;
- alarms on each dead-letter queue.

## Testing

| Area | Tests |
| --- | --- |
| Full flow (emulated services) | Paid order is synced within a second; server-side pricing; declined card; forged and replayed webhooks refused; duplicate webhook processed once; retry, dead-letter, alert and redrive; dashboard authentication; live updates over SSE; security headers |
| Real clients against stand-in APIs | Stripe Checkout request format, auth and idempotency key; SendGrid auth and error classification; Google OAuth 2.0 JWT signature, token reuse and refresh after 401 |
| Queue | Backoff curve; permanent error goes straight to the dead-letter queue |

Run them with `npm test`.

## Deployment on AWS

`aws/template.yaml` is an AWS SAM template.

| Resource | Purpose |
| --- | --- |
| HTTP API + `ApiFunction` | `/api/products`, `/api/orders`, `/api/orders/{id}`, `/webhooks/stripe` |
| `EmailQueue`, `SheetsQueue` | One SQS queue per integration, each with a dead-letter queue after 5 receives |
| `EmailWorker`, `SheetsWorker` | Lambda functions triggered by SQS with partial-batch failure reporting; a failed message's visibility is set to the backoff delay |
| `OrdersTable`, `ProcessedEventsTable` | DynamoDB; order updates use optimistic locking; event IDs expire after 30 days |
| `IntegrationSecrets` | Secrets Manager secret holding the Stripe, SendGrid and Google keys |
| Alarms, `AlertTopic`, dashboard | Dead-letter alarms email the alert address; CloudWatch dashboard for live tracking |

Steps:

1. Install the AWS SAM CLI and configure AWS credentials.
2. Run `sam build -t aws/template.yaml`, then `sam deploy --guided`. Enter the keys when prompted; they are stored in Secrets Manager.
3. In the Stripe dashboard, add a webhook endpoint at `<ApiUrl>/webhooks/stripe` for `checkout.session.completed` and `payment_intent.payment_failed`. Put its signing secret in the stack parameters.
4. Host `public/` on S3 with CloudFront, or any static host, with `/api/*` routed to the API.
5. Confirm the SNS subscription email so dead-letter alarms reach you.

The Lambda handlers reuse `src/core.js` unchanged. The AWS deployment itself was not run as part of this project; the local version, with the same core logic, is what the tests and the demo cover.
