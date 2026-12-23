# Verification results

The runtime checks used Node.js 24.24, PostgreSQL 17.12, Redis 8.0.2, RabbitMQ 4.0.5 and k6 1.2.3 on a single local Linux x86-64 environment. The API tests started two independent application processes for the booking race and used separate schemas for isolated waiting-room and Razorpay cases.

| Check | Result |
| --- | --- |
| Clean dependency install, TypeScript check and Vite production build | Passed |
| Production dependency installation and imports | Passed |
| Dependency audit | npm reported zero known vulnerabilities |
| Docker Compose configuration | Parsed and resolved successfully |
| API integration tests | All 11 passed both with Redis and RabbitMQ and with PostgreSQL alone |
| Chromium desktop workflow | Seat reservation, simulated payment failure and retry, QR verification, ticket cancellation, analytics and checkout dismissal after cancellation in a second session sharing the same cookie passed |
| Chromium mobile workflow | Seat map loaded and accepted a selection without horizontal page overflow |
| Same-seat API integration race | 1,000 guests, one winning hold, 999 conflicts, one confirmed booking and one persisted capture after 16 duplicate payment requests |
| k6 same-seat load | See below |

The API suite also checked FIFO waiting-room admission and lease expiry, waitlist offers and abandonment, idempotent checkout and cancellation, late-payment refunds, cancellation racing against capture, cross-replica WebSocket delivery, and ticket ownership. The Razorpay tests used a provider fixture for signature validation, authorisation, capture, duplicate webhooks and refunds.

The service processes were started directly for verification. The Docker Compose configuration was validated without a Docker daemon. Running against a Razorpay account requires test-mode credentials and the webhook configuration documented in the README.

## Final k6 run

The run used a fresh database schema with 1,200 queue slots, a 120-second admission lease and a 60-second reservation hold. Every virtual user started an independent guest session and attempted seat H11 after the admission barrier.

| Measurement | Observed |
| --- | ---: |
| Virtual users and completed iterations | 1,000 |
| Successful holds | 1 |
| Expected seat conflicts | 999 |
| Confirmed checkouts | 1 |
| Seat-request p50 / p95 / maximum | 174.58 ms / 506.56 ms / 528.88 ms |
| Passed checks | 4,002 of 4,002 |
| Unexpected HTTP failures | 0 of 4,965 requests |

The load test configures the waiting room to admit all contenders before the synchronized burst. The separate capacity test uses one slot to exercise queue order and expiry. The measured latencies apply to individual local runs and vary with machine load.

## Changes checked in this revision

- A stale queue entry receives a new position even if the expiry worker has not swept it yet. The heartbeat and position lookup share a database round trip.
- Replaying a reservation request and cancelling an expired hold now agree about the deadline. Account history includes active tickets even with more than 100 newer bookings.
- Concurrent seat map reads are batched before the database query. A fresh read follows a notification received while a refresh is running.
- The checkout simulator dismisses a hold released elsewhere. Countdown updates run once per second and reuse currency and date formatters.
- The reservation endpoint checks committed conflicts and previously processed requests before attempting the Redis lease. PostgreSQL rechecks availability under lock for every new allocation.


## Additional checks

- Mixed batches of 60 requests from three guests verified separate results for the original owner, an admitted competitor and a guest without admission, even when they used the same idempotency key.
- The provider fixture replayed a captured payment against a different order. The API returned HTTP 409 and kept the second hold pending.
- A clean install, type check, production build and development-dependency pruning were followed by all 11 API tests using the production dependency set.
- The Compose configuration includes an integration test profile. Docker Engine was unavailable in this environment.

The final seat-request p95 was 506.56 ms. The previous review recorded 557.11 ms and the initial build recorded 446.84 ms. These isolated local runs show variability and do not establish a sustained improvement.
