# Real-Time Data Synchronization Using Cloud-Based Integration

[![Tests](https://github.com/anyangobrilla-bit/Real-Time-Data-Synchronization-Using-Cloud-Based-Integration/actions/workflows/test.yml/badge.svg)](https://github.com/anyangobrilla-bit/Real-Time-Data-Synchronization-Using-Cloud-Based-Integration/actions/workflows/test.yml)

A Nairobi online shop, with prices in Kenya shillings, connected to three cloud services through an event-driven integration layer. When a customer pays, the payment provider confirms it with a signed webhook. The order is then emailed as a receipt and written to a Google Sheet, both within a second. Each step retries on failure and ends up in a dead-letter queue if it keeps failing. A live dashboard shows every step.

| Order page, updating live | Monitoring dashboard |
| --- | --- |
| ![Order status](docs/screenshots/04-order-complete.png) | ![Dashboard](docs/screenshots/05-dashboard.png) |

Demo video (56 seconds): [watch on Google Drive](https://drive.google.com/file/d/1eng8bce41EqZlL1w8zGozD70r8jGCBrw/view?usp=sharing), also in [docs/demo.mp4](docs/demo.mp4). Technical documentation: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Report: [docs/REPORT.md](docs/REPORT.md) ([PDF](docs/report.pdf)).

## What it does

| Requirement | How it is met |
| --- | --- |
| Cloud services | Stripe Checkout (payments), SendGrid (email), Google Sheets API (records); AWS SAM template for Lambda, API Gateway, SQS, DynamoDB, Secrets Manager and CloudWatch |
| Real-time synchronisation | Payment webhook → message queue → email and sheet workers in parallel; the order page and dashboard update live over Server-Sent Events |
| Authentication | OAuth 2.0 service-account flow (RS256 JWT) for Google; API keys for Stripe and SendGrid; HMAC-SHA256 signatures on webhooks; API key and HttpOnly session cookie for the dashboard |
| Error handling | Retries with exponential backoff and jitter; permanent errors skip retries; dead-letter queue with one-click redrive; alert email and dashboard alert; idempotent webhook handling |
| Monitoring | Dashboard with per-integration success and failure counts, latency, queue depth, alerts, dead letters and a live event log; CloudWatch dashboard and alarms on AWS |

## Tests

15 automated tests, run with Node's built-in test runner and on every push by GitHub Actions. The flow tests run the whole system on local emulations of the services. They cover the paid-order path, price tampering, declined cards, forged and replayed webhooks, duplicate webhooks, retries with the dead-letter queue and redrive, dashboard authentication, live updates and security headers. The client tests check the real Stripe, SendGrid and Google clients against stand-in servers, including the JWT signature in Google's OAuth 2.0 token request.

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
