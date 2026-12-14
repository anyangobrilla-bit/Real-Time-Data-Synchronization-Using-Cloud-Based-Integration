# Real-time data synchronization using cloud-based integration

This project connects an online shop to three cloud services: Stripe for payments, SendGrid for email and Google Sheets for order records. When a customer pays, Stripe confirms the payment with a signed webhook. In local testing, within a second, the customer receives a receipt and the order appears in the shop's Google Sheet, and both the customer's order page and the monitoring dashboard update live.

The integration retries failed calls with exponential backoff, keeps jobs that keep failing in a dead-letter queue, raises an alert, and lets an operator retry those jobs from the dashboard. 15 automated tests pass, and a 56-second demo video shows the full flow, a simulated outage and recovery.

Source code: [github.com/anyangobrilla-bit/Real-Time-Data-Synchronization-Using-Cloud-Based-Integration](https://github.com/anyangobrilla-bit/Real-Time-Data-Synchronization-Using-Cloud-Based-Integration)

Demo video: [watch on Google Drive](https://drive.google.com/file/d/1eng8bce41EqZlL1w8zGozD70r8jGCBrw/view?usp=sharing)

## Objectives and use case

The objective was to build a small system that integrates a web application with third-party services through cloud APIs, keeps their data consistent in real time, and copes with failures without losing data.

The use case is Savanna Goods, a small Nairobi shop selling Kenyan products online, with prices in Kenya shillings (KSh). After every successful payment, three systems must agree:

- the payment provider has taken the money;
- the customer has a receipt;
- the owner's order sheet has a row for the order, which they use for packing and bookkeeping.

Two problems make this harder than three API calls in a row. Any of the services can be slow or down when the order arrives. And payment providers may send the same confirmation more than once. The system must still send exactly one receipt and write exactly one row, and it must never lose a paid order.

## Architecture

The design is event-driven. The customer's payment starts the work, and a queue spreads it across independent workers.

![System architecture](architecture.png)

The shop creates an order through the Order API and sends the customer to Stripe Checkout. Stripe calls the webhook handler, which verifies the signature, records the payment and queues one job for each downstream service. The workers call SendGrid and Google Sheets. A job that keeps failing moves to the dead-letter queue, which raises an alert. The customer's order page and the dashboard receive every change live.

## Tools and technologies

| Layer | Technology | Use |
| --- | --- | --- |
| Frontend | HTML, CSS, Vue.js 3 | Shop, order status page and monitoring dashboard |
| Backend | Node.js 22, built-in modules only | API, webhook endpoint, queue, workers, live updates |
| Payments | Stripe Checkout (test mode), REST API | Hosted payment page; signed webhooks |
| Email | SendGrid v3 Mail Send API | Receipts and alert emails |
| Records | Google Sheets API v4 | One row per paid order |
| Live updates | Server-Sent Events | Push order and dashboard changes to the browser |
| Cloud deployment | AWS SAM: Lambda, API Gateway, SQS, DynamoDB, Secrets Manager, CloudWatch, SNS | Production version of the same design |
| Testing | Node's test runner, Playwright | Automated tests; demo recording and screenshots |

The server has no npm dependencies. The Stripe, SendGrid and Google clients call the REST APIs directly with `fetch`, and the OAuth 2.0 token signing uses `node:crypto`. Each authentication step can therefore be read in the project's own code. The project also runs without any accounts: each service falls back to a local emulation that behaves the same way, including signed webhooks from a simulated Stripe Checkout.

## Implementation

### Real-time synchronisation

The payment provider pushes the confirmation as a webhook; nothing polls for it. The webhook handler does only what must happen straight away. It verifies the signature, records the payment and puts two messages on a queue, one for the email and one for the sheet. Each message has its own worker, so a Google outage never delays a receipt.

```javascript
// src/core.js: fan out after a confirmed payment
await queue.send('email.receipt', { orderId });
await queue.send('sheets.append', { orderId });
```

Every change of state is pushed to the browser over Server-Sent Events. The order page shows each step tick off as it finishes, and the dashboard updates its counters and log.

### Authentication

Each service uses its own scheme, all implemented by hand:

- Stripe and SendGrid: secret API keys sent as Bearer tokens. Each Stripe request also carries an idempotency key, so a retried request cannot create two checkout sessions.
- Webhooks from Stripe: checked with HMAC-SHA256, compared in constant time. Signatures older than five minutes are refused, so a captured webhook cannot be replayed.
- Google Sheets: OAuth 2.0, using a service account. The server signs a short JWT with the account's RSA private key and exchanges it for an access token. The token is reused until it expires.

```javascript
// src/integrations/sheets.js: OAuth 2.0 JWT bearer grant for Google
const unsigned = `${b64u({ alg: 'RS256', typ: 'JWT' })}.${b64u({ iss: account.client_email, scope: SCOPE, aud: tokenUrl, iat, exp: iat + 3600 })}`;
const signature = cryptoSign('RSA-SHA256', Buffer.from(unsigned), createPrivateKey(account.private_key));
```

```javascript
// src/integrations/payments.js: webhook signature check
if (Math.abs(now / 1000 - t) > toleranceSec) return false;
const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex'));
```

The monitoring dashboard needs an API key. Signing in exchanges the key for an HttpOnly session cookie, so the key is not kept in the browser.

### Error handling

Errors are split into two kinds. Network failures, timeouts, 429 and 5xx responses are transient and retried. Other 4xx responses, such as a rejected API key, are permanent: retrying cannot fix them, so they go straight to the dead-letter queue.

Retries wait longer each time (exponential backoff) with a random part (jitter), so that many failed jobs do not all retry at the same moment:

```javascript
// src/queue.js: about 1, 2, 4, 8 s ... capped at 30 s, half of it random
const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
return Math.round(exp / 2 + random() * (exp / 2));
```

After five failed attempts a job moves to the dead-letter queue with its last error. The order is marked as needing attention, an alert is shown on the dashboard and emailed to the operations address, and an operator can retry the job with one click once the service is back.

Duplicates are handled at two points. Each webhook event ID is recorded the first time it arrives, so a second delivery is ignored. Each worker also checks whether its step is already done before acting.

### Monitoring

The dashboard shows, live:

- for each integration: successes, failed attempts, latency (p50 and p95), the last error, and a health indicator;
- the queue: messages waiting, in progress, waiting to retry and dead-lettered;
- alerts and the dead-letter queue, with Retry buttons;
- recent orders, with each integration's status;
- the event log.

A fault-injection panel can make the email or sheet service fail a set share of the time, or deliver every webhook twice. With it, the error handling can be shown at any time. Every event is also written as a single JSON line, which on AWS can be searched with CloudWatch Logs Insights.

## Testing and demonstration

All 15 automated tests pass. The flow tests start the real server with the local emulations and go through the whole path.

![All 15 automated tests passing](screenshots/10-tests.png)

| Test | Result |
| --- | --- |
| Paid order | Receipt sent and sheet row written in under a second; row and email contents checked |
| Server-side pricing | A price sent by the browser is ignored; unknown products and invalid emails are refused |
| Declined card | Order marked as failed; no email or sheet job created |
| Forged or replayed webhook | Wrong signature and a signature an hour old both get 400 |
| Duplicate webhook | Same event delivered twice: one receipt, one sheet row |
| Sheet service down | Three attempts with backoff, then dead-letter queue and alert; email unaffected; retry after recovery completes the order |
| Dashboard access | Refused without the key; works with the key or the session cookie |
| Live updates | The order page's event stream receives "paid" then "completed" |
| Real API clients | Stripe, SendGrid and Google clients checked against stand-in servers, including the Google JWT signature and token refresh after a 401 |

The [demo video](https://drive.google.com/file/d/1eng8bce41EqZlL1w8zGozD70r8jGCBrw/view?usp=sharing) (56 seconds) was recorded in a browser and has captions. It shows:

1. a customer placing an order and paying with Stripe's test card;
2. the order page completing live;
3. the dashboard receiving new orders as they come in;
4. the sheet service failing, retrying and being dead-lettered with an alert;
5. recovery from the dashboard;
6. a duplicated webhook being ignored.

### Screens from the demo

The shop, with the cart and customer details:

![Shop with cart](screenshots/01-shop.png)

The simulated Stripe Checkout page, which accepts Stripe's published test cards:

![Simulated Stripe Checkout](screenshots/02-checkout.png)

The order page straight after payment, with the email and sheet steps in progress, and a moment later with all three done:

![Order page in progress](screenshots/03-order-in-progress.png)

![Order page complete](screenshots/04-order-complete.png)

The monitoring dashboard after the first orders: integration health, queue depth, event log, the synced sheet rows and the receipt in the outbox.

![Monitoring dashboard](screenshots/05-dashboard.png)

The dashboard during a simulated Google Sheets outage. The sheet job for ORD-1004 failed three times, moved to the dead-letter queue and raised an alert, while its receipt email went out normally.

![Dead-letter queue and alert](screenshots/07-dead-letter.png)

After recovery and the duplicate-webhook test: every order is complete, and the log shows the second copy of the webhook being ignored.

![Duplicate webhook ignored](screenshots/09-duplicate-ignored.png)

## Challenges and solutions

| Challenge | Solution |
| --- | --- |
| A slow or failed service holding up everything after payment | The webhook only records the payment and queues two jobs; separate workers send the email and update the sheet, each retrying on its own |
| Stripe can deliver the same webhook more than once | Event IDs are recorded on first arrival; workers check whether their step is already done |
| Telling errors worth retrying from errors that will never succeed | HTTP errors are classed as transient (network, 429, 5xx) or permanent (other 4xx); permanent ones skip retries |
| Retries all firing at once after an outage | Exponential backoff with random jitter |
| Not losing paid orders when a service is down for a long time | Dead-letter queue, alert, and one-click redrive from the dashboard; queued work is saved to disk and survives a restart |
| Google's OAuth 2.0 without an SDK | Service-account JWT signed with RS256 using `node:crypto`; tested by verifying the signature with the matching public key |
| Demonstrating failures on purpose | Fault injection on the dashboard: failure rates per service and duplicate webhooks |
| Building and testing without cloud accounts | Every service has a local emulation with the same interface; real services switch on per service through environment variables |

## Deployment on AWS

The repository includes an AWS SAM template (`aws/template.yaml`) for the cloud version of the same design:

| AWS service | Role |
| --- | --- |
| API Gateway (HTTP API) + Lambda | Shop API and Stripe webhook endpoint |
| SQS, one queue per integration, each with a dead-letter queue | Replaces the local queue; a message moves to its dead-letter queue after five failed receives |
| Lambda workers (SQS trigger, partial batch failures) | Email and sheet workers; a failed message is hidden for the backoff delay before SQS retries it |
| DynamoDB | Orders (with optimistic locking) and processed webhook IDs (expire after 30 days) |
| Secrets Manager | Stripe, SendGrid and Google keys |
| CloudWatch and SNS | Dashboard of queue depths, errors and durations; alarms on the dead-letter queues email the operations team |

The Lambda handlers (`aws/handlers.mjs`) reuse the same integration code as the local server; only the storage, queue and secret loading change. The AWS version was prepared but not run on a live account; the tests and the demo use the local version, which runs the same core code.
