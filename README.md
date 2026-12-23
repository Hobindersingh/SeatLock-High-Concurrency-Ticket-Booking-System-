# SeatLock

SeatLock is a ticket booking platform with a 96-seat demo event, a live seat map, timed holds, a virtual waiting room, seat-specific waitlists, test checkout, QR tickets, cancellation and read-only admin analytics.

## Run locally

Install Docker Desktop or Docker Engine with Compose. Unzip the project and open a terminal in the `SeatLock` folder.

```bash
cp .env.example .env
docker compose up --build -d
docker compose ps
```

On Windows PowerShell, use `Copy-Item .env.example .env` for the first command. Open [http://localhost:3000](http://localhost:3000). The default checkout simulator requires no account or payment credentials.

1. Join the waiting room, select a seat and reserve it.
2. Start checkout. Simulate a failure to keep the hold available for a retry, or simulate success to issue a QR ticket.
3. Open **My tickets** to verify the QR code or cancel the booking. Cancellation invalidates the QR code and requests a refund for a captured payment.
4. Open **Admin** and enter the `ADMIN_KEY` from your local `.env` file.

The seed creates one fictional event on first startup. Guests use signed browser sessions. A checkout reserves and pays for one seat. Reloading the page restores holds, tickets, waitlist entries and waiting-room position for the same browser session. The QR verifies that a ticket is active and shows its seat and event. It is reusable and does not implement entry scanning or redemption.

## Implementation plan and design

| Phase | Implementation |
| --- | --- |
| Booking invariants | Model seat inventory and booking states in PostgreSQL. Guard every ownership change with a row lock on the affected seat and a partial unique index covering held and confirmed bookings. |
| Traffic control | Admit guests in FIFO order using capacity-limited database leases. Use a short Redis token lease to shed same-seat contention before taking the database lock. |
| Payment and recovery | Persist server-created orders, validate payment evidence, make capture application idempotent, expire holds and enqueue refunds in persisted database state. |
| Live booking experience | Publish committed changes using a PostgreSQL outbox and RabbitMQ. Deliver event-scoped WebSocket invalidations and refresh the authoritative API state. |
| Verification | Exercise cross-replica races, expiry, provider callback handling, FIFO queues, cancellation, desktop and mobile browser interactions and a 1,000-user k6 burst. |

- **Seat allocation.** The unique partial index enforces one active booking per event and seat. Per-seat locking orders expiry, reservation, confirmation, cancellation and waitlist offers. Request idempotency keys are scoped to a guest, with a conflict if a key is reused for a different seat. The server batches simultaneous admission and idempotency checks for the same seat in groups of up to 256. Redis uses SET NX PX GET and compare-and-delete with a unique token. PostgreSQL still enforces correctness when the lease expires or Redis is unavailable.
- **Two queues.** The virtual waiting room grants a limited number of browsing leases. The seat waitlist belongs to a specific seat. Under the same seat lock, expiry or cancellation creates a timed offer for the oldest queued guest.
- **Payments.** Checkout uses server-defined amounts in paise. A stored checkout claim prevents concurrent order create calls. Confirmation requires a captured payment for the right order and amount while the hold is still valid. A unique capture ID makes retries safe. Late or second captures are queued for a full refund. The refund worker claims work in bounded batches with retry backoff and a stable provider idempotency key. The dashboard reports provider failures and pending refunds.
- **Real-time updates.** The outbox commits with the booking and is removed after broker confirmation. Consumers batch up event invalidations. Browsers refetch on reconnect and poll to recover missed broadcasts. When RabbitMQ is omitted for local development, PostgreSQL notifications provide cross-process invalidation. The UI gets no private booking data over the public WebSocket.
- **Background jobs.** Expiry, refunds and outbox processing use bounded batches. Workers coordinate via advisory locks or `FOR UPDATE SKIP LOCKED`. Admission, hold and offer deadlines use the database clock, and the UI adjusts countdowns using the server clock.

## Razorpay test mode

In Razorpay Test Mode, generate a test key pair and enable automatic capture. Set `PAYMENT_MODE=razorpay`, `RAZORPAY_KEY_ID` (starting with `rzp_test_`), `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` in `.env`. Recreate the app with `docker compose up --build -d app`.

To receive asynchronous captures, give Razorpay a reachable HTTPS test endpoint at `/api/webhooks/razorpay`, subscribe to `payment.captured`, and use the same webhook secret on both sides. Set `PUBLIC_ORIGIN` to the browser-facing URL so ticket QR codes resolve. For HTTPS browser access, set `SECURE_COOKIES=true`.

The server verifies the raw webhook signature and the Checkout signature independently. It fetches the payment after a browser callback and only confirms a capture. The endpoint is designed for repeated deliveries and acknowledges them after the database commits. Use the Razorpay Dashboard to reconcile an ambiguous order creation or a persistent provider-side refund failure.

- [Razorpay Standard Checkout](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps/)
- [Razorpay webhook verification](https://razorpay.com/docs/webhooks/validate-test/)
- [Razorpay refund API](https://razorpay.com/docs/api/refunds/)

Use the same payment mode, keys, session secret and shared infrastructure across replicas. If changing modes, finish or reconcile the previous mode’s outstanding payments first. The application accepts simulator or Razorpay test mode and rejects live keys.

## Reproduce verification

Use Node.js 22.12 or later and PostgreSQL. `npm ci` installs the locked dependencies and `npm run build` checks the frontend types and builds its assets. To run the application directly, copy `.env.example` to `.env`, point `DATABASE_URL` at PostgreSQL and run `npm start`. You can add `REDIS_URL` and `RABBITMQ_URL` to use the distributed services.

### API and database integration

After creating the local `.env`, run the suite against the Compose services with the following command.

```bash
docker compose --profile test run --build --rm integration
```

For a local Node.js installation with an accessible PostgreSQL instance, use the following command.

```bash
TEST_DATABASE_URL=postgres://seatlock:seatlock@localhost:5432/seatlock npm test
```

The tests start isolated app processes and create and remove uniquely named schemas. Use a development database and a role with schema creation rights. Set `TEST_REDIS_URL` and `TEST_RABBITMQ_URL` to exercise both broker integrations. The Razorpay contract tests intercept provider calls while sending real HTTP requests to the application.

### Desktop and mobile browser smoke test

```bash
npx playwright install chromium
npm run test:browser
```

Run against an active simulator deployment. Override `BROWSER_BASE_URL`, `BROWSER_TEST_SEAT` and `ADMIN_KEY` as needed. The script creates and cancels one ticket so it can be rerun on the same seat.

### k6 same-seat contention

Use a dedicated local simulator instance. Add `QUEUE_CAPACITY=1200`, `ADMISSION_SECONDS=120` and `HOLD_SECONDS=60` to its `.env` or change the existing entries, then run:

```bash
docker compose up --build -d app
docker compose --profile load run --rm k6
```

The benchmark registers 1,000 separate guest sessions, waits for admission and coordinates their requests for one seat. It checks for exactly one successful hold, 999 conflicts, one confirmed checkout and p95 under five seconds for the contention requests. It leaves the winning ticket booked. Before rerunning, let existing waiting-room leases expire or use a fresh isolated database. Set `LOAD_SEAT` to another available seat, such as `H10`. A previous run still occupies capacity until its admission leases expire.

## Deployment scope

The included Compose configuration is a local demo with guest sessions, a single seeded event, one administrator credential and test payments. Before a public release, integrate your identity provider and operational controls, configure TLS and secret management, and review traffic limits, session recovery, refunds and entry-ticket redemption for your venue. The local load result applies to the documented scenario and environment.
#   S e a t L o c k - H i g h - C o n c u r r e n c y - T i c k e t - B o o k i n g - S y s t e m -  
 