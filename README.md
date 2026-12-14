# Real-Time Data Synchronization Using Cloud-Based Integration

[![Tests](https://github.com/anyangobrilla-bit/Real-Time-Data-Synchronization-Using-Cloud-Based-Integration/actions/workflows/test.yml/badge.svg)](https://github.com/anyangobrilla-bit/Real-Time-Data-Synchronization-Using-Cloud-Based-Integration/actions/workflows/test.yml)

An online shop connected to three cloud services through an event-driven integration layer. When a customer pays, the payment provider confirms it with a signed webhook. The order is then emailed as a receipt and written to a Google Sheet, both within a second. Each step retries on failure and ends up in a dead-letter queue if it keeps failing. A live dashboard shows every step.

| Order page, updating live | Monitoring dashboard |
| --- | --- |
| ![Order status](docs/screenshots/04-order-complete.png) | ![Dashboard](docs/screenshots/05-dashboard.png) |

Demo video (54 seconds): [docs/demo.mp4](docs/demo.mp4). Technical documentation: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Report: [docs/REPORT.md](docs/REPORT.md) ([PDF](docs/report.pdf)).

## What it does

| Requirement | How it is met |
| --- | --- |
| Cloud services | Stripe Checkout (payments), SendGrid (email), Google Sheets API (records); AWS SAM template for Lambda, API Gateway, SQS, DynamoDB, Secrets Manager and CloudWatch |
| Real-time synchronisation | Payment webhook → message queue → email and sheet workers in parallel; the order page and dashboard update live over Server-Sent Events |
| Authentication | OAuth 2.0 service-account flow (RS256 JWT) for Google; API keys for Stripe and SendGrid; HMAC-SHA256 signatures on webhooks; API key and HttpOnly session cookie for the dashboard |
| Error handling | Retries with exponential backoff and jitter; permanent errors skip retries; dead-letter queue with one-click redrive; alert email and dashboard alert; idempotent webhook handling |
| Monitoring | Dashboard with per-integration success and failure counts, latency, queue depth, alerts, dead letters and a live event log; CloudWatch dashboard and alarms on AWS |

## Run it

You need Node.js 22 or later. There are no packages to install.

```bash
npm start
```

| Page | Address |
| --- | --- |
| Shop | http://localhost:4000 |
| Dashboard | http://localhost:4000/dashboard.html (API key `dashboard-demo-key` unless `ADMIN_API_KEY` is set) |

With no keys configured, everything runs on local emulations:
- a simulated Stripe Checkout that accepts Stripe's test cards and sends a signed webhook, just as Stripe does;
- an email outbox;
- a sheet shown on the dashboard.

Pay with `4242 4242 4242 4242` for a successful payment, or `4000 0000 0000 0002` for a declined one.

On the dashboard you can make the email or sheet service fail 50 to 100% of the time, or have each webhook delivered twice. This shows the retries, the dead-letter queue, alerts and idempotency at work.

### Using the real services

Copy `.env.example` to `.env` and fill in any of the following. Each service switches over independently.

| Service | Setting | Notes |
| --- | --- | --- |
| Stripe (test mode) | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | For local webhooks run `stripe listen --forward-to localhost:4000/webhooks/stripe` and use the secret it prints |
| SendGrid | `SENDGRID_API_KEY`, `EMAIL_FROM` | The sender address must be verified in SendGrid |
| Google Sheets | `GOOGLE_SERVICE_ACCOUNT_FILE`, `GOOGLE_SHEET_ID` | Create a service account, download its JSON key, and share the sheet with the account's email address as an editor. Name the tab `Orders`. |

### Deploying to AWS

```bash
sam build -t aws/template.yaml
sam deploy --guided
```

The stack creates:
- an HTTP API and three Lambda functions (API and webhook, email worker, sheets worker);
- two SQS queues, each with its own dead-letter queue;
- two DynamoDB tables;
- a Secrets Manager secret for the API keys;
- a CloudWatch dashboard, plus alarms that email you when anything reaches a dead-letter queue.

Point the Stripe webhook at the `ApiUrl` output followed by `/webhooks/stripe`, and host `public/` on S3 or any static host. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#deployment-on-aws) for details.

## Tests

```bash
npm test
```

There are 15 tests, run with Node's built-in test runner. The flow tests run the whole system on the emulations:
- the paid-order path;
- price tampering;
- declined cards;
- forged and replayed webhooks;
- duplicate webhooks;
- retry, dead-letter and redrive;
- dashboard authentication;
- live updates;
- security headers.

The client tests check the real Stripe, SendGrid and Google clients against stand-in servers. Those servers verify each request the way the real API would, including the JWT signature in Google's OAuth 2.0 token request.

## Project layout

```
src/
  index.js            start-up
  config.js           settings from environment variables (.env supported)
  server.js           HTTP API, webhook endpoint, dashboard API, Server-Sent Events
  core.js             the integration logic, shared by the local server and AWS Lambda
  queue.js            SQS-style queue: backoff, dead-letter queue, redrive
  store.js            JSON-file store (DynamoDB on AWS)
  http.js             fetch with timeouts; transient vs permanent errors
  integrations/
    payments.js       Stripe Checkout client, webhook signatures, local simulator
    email.js          SendGrid client, local outbox, receipt template
    sheets.js         Google Sheets client with OAuth 2.0 service account, local sheet
aws/
  template.yaml       AWS SAM template
  handlers.mjs        Lambda handlers (API, email worker, sheets worker)
public/               shop, order status page, simulated checkout, dashboard (Vue.js 3)
test/                 automated tests
docs/                 architecture, report, screenshots, demo video
```
