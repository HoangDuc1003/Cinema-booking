# Booking and Stripe payment recovery

## Inventory and holds

MongoDB owns seat availability. Each held or confirmed seat has one `SeatReservation`, protected by a unique `(show, seat)` index. The booking transaction checks both reservations and legacy sales in `Show.occupiedSeats`. A payment updates both in the same transaction. Redis mirrors holds with a TTL and caches seat maps. MongoDB enforces the limits even during a Redis outage.

A customer may hold up to five pending bookings with up to eight seats each. Each hold transaction writes that user's `BookingQuota` row before counting live holds. Concurrent attempts on different shows therefore contend for the same quota. A sixth booking receives `429 TOO_MANY_PENDING_BOOKINGS`. Booking writes share a separate limit of ten per user per minute. That limiter returns `429 RATE_LIMIT_EXCEEDED` and a `Retry-After` header.

## API and retry behavior

- `POST /api/v1/bookings` creates a hold. Supply a unique `Idempotency-Key` per intended booking and reuse it for retries. The same user, show and seats return the existing booking. Changed inputs with the same key produce a conflict.
- `POST /api/v1/bookings/:id/checkout` and `POST /api/v1/checkout/batch` create Stripe checkout links. Use `POST /api/v1/bookings/:id/cancel` to release an unpaid hold.
- The existing React client uses `POST /api/booking/create` to create a hold and payment link together. On a Stripe outage the hold survives until `holdExpiresAt`. Use the returned `bookingId` with `POST /api/booking/pay-now` to retry. Rebooking those seats while held returns `EXISTING_PENDING_BOOKING` with the original ID for their owner.
- `POST /api/booking/pay-all` groups payable bookings into one checkout. A replacement link is published only if every booking still matches the expected hold and previous checkout.
- Both checkout routes and cancellation expire the previous Stripe session first. A completed session yields `409 PAYMENT_IN_PROGRESS` until settlement. A conflicting change during checkout yields `409 INVALID_BOOKING_STATE`. Refresh My Bookings before retrying.
- Cancellation preserves a `cancelled` record with `cancelledAt`, releases the seats and removes the entry from My Bookings. A cancelled booking cannot be paid or reinstated.

## Webhooks and refunds

Configure Stripe to deliver signed events to `/api/webhooks/stripe`. The server handles `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `payment_intent.succeeded`. It checks the raw signature and requires a paid checkout. It checks the amount, USD currency, customer metadata and attached checkout before issuing tickets. It can still honour a delayed event for a pending or expired booking if its seats are free and, once expired, its show is still open. A cancelled booking, a superseded checkout or a seat sold to somebody else triggers a refund of the unfulfilled portion.

The settlement transaction records the outcome and refund amount in `PaymentSettlement`, keyed by Checkout Session ID. This survives Redis eviction and different event IDs for the same payment. Refunds use provider idempotency keys and account for previous refunds. Failed submissions return an error to Stripe so delivery can retry.

Register the Inngest function `reconcile-booking-refunds` through the existing `/api/inngest` endpoint. Every ten minutes it retries up to five pending refund submissions untouched for at least five minutes. Monitor `payment-unfulfilled`, `payment-refunded` and failed Inngest runs. A `refundSubmittedAt` timestamp indicates submission or a previously observed refund. Verify final settlement with Stripe, including any later failed or cancelled refund.

## Legacy seat migration

New writes normalize `A01` to `A1`. Reads check both historical spellings. Before applying changes, take a database backup and pause concurrent booking and payment writes. Set `MONGODB_URI` explicitly for the selected replica set and `REDIS_URL` for its cache. The script does not load a local `.env` file.

From `server/`, run the read-only report first.

```powershell
npm run migrate:seat-aliases
```

Inspect skipped shows and resolve conflicting claims manually. To apply the migration, run the following commands in order.

```powershell
npm run migrate:seat-aliases -- --apply
npm run migrate:seat-aliases
```

Each show is migrated in its own transaction, covering bookings, reservations and occupied seat keys. Skipped shows are reported by ID and produce a nonzero exit. Completed shows remain committed. After all conflicts are resolved, a final dry run should report zero changed documents and zero skipped shows.

## Production checks

Set `CLIENT_URL` to the canonical frontend origin, configure `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `REDIS_URL` on the server, and keep private credentials out of all client variables. The default `SEAT_HOLD_TTL_SECONDS` of 1860 allows one minute beyond Stripe's checkout minimum. A renewal must fit within `MAX_SEAT_HOLD_SECONDS` counted from creation, default 7200.

```powershell
Invoke-RestMethod https://<server-domain>/api/health/ready
```

Check `dependencies.stripe.configured` and `dependencies.clientUrl.configured`. Configuration flags only indicate that settings are present. Use a disposable booking and a Stripe test card to check the provider connection in staging. Local HTTP integration tests use mocked Stripe and Clerk clients with isolated MongoDB and optional Redis.

For a failed checkout in Vercel, inspect the function invocation for `[Stripe session failed]`, `[Pay-now Stripe session failed]` or `[Pay-all Stripe session failed]`. The diagnostics include booking IDs, amount, configuration flags and Stripe error identifiers. Raw provider messages and redirect origins are omitted.
