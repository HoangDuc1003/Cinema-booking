# API conventions

New clients use `/api/v1`. The unversioned `/api/...` paths keep their shapes for the current web client. `GET /api/v1/openapi.json` describes every v1 endpoint and is generated from the routes and their zod schemas.

## Envelope

Every v1 response is `{ success: true, data, meta }` or `{ success: false, error: { code, message, details? }, meta }`, where `meta` holds `requestId` and `timestamp`. Lists return `data.items` and `data.pagination`. `POST /api/v1/bookings` accepts an `Idempotency-Key` header: a retry answers 200 with the original booking. Types are in `server/core/contracts.ts`.

## Errors

Every error is JSON with a stable `code`. Clients branch on `code`, never on `message`. Unversioned paths put the fields at the top level:

```json
{ "success": false, "code": "VALIDATION_ERROR", "message": "The request is invalid.",
  "details": [{ "in": "body", "path": "showId", "message": "Must be a valid ID." }],
  "requestId": "3f0c…" }
```

| Status | When | Codes |
|---|---|---|
| 400 | Input failed its zod schema, or malformed JSON | `VALIDATION_ERROR`, `INVALID_JSON` |
| 401 | Not signed in | `AUTHENTICATION_REQUIRED` |
| 403 | Signed in but not an admin | `ADMIN_REQUIRED` |
| 404 | Unknown route or resource | `NOT_FOUND` |
| 409 | State conflict (seat taken, payment in progress) | `SEATS_HELD_BY_ANOTHER_CUSTOMER`, `PAYMENT_IN_PROGRESS`, … |
| 410 | Seat hold expired or reached its limit | `HOLD_LIMIT_REACHED` |
| 429 | Rate limit or unpaid-booking cap; see `Retry-After` | `RATE_LIMIT_EXCEEDED`, `TOO_MANY_PENDING_BOOKINGS` |
| 503 | A dependency is down or not configured | `DATABASE_UNAVAILABLE`, `AUTH_UNAVAILABLE` |

5xx messages never include internal details; quote `requestId` (also in the `X-Request-Id` header) when reporting a problem.

## Validation

Routes declare zod schemas for `params`, `query` and `body` (`server/middleware/validate.js`). Parsed values replace the raw ones, unknown keys are refused with a 400, and objects such as `{ "$ne": null }` are rejected before any database query.

## Pagination

`GET /api/booking/my-bookings?page=1&limit=20&status=paid` (limit 1–100, default 20) and the admin lists `GET /api/admin/all-bookings` and `/all-shows` (default and maximum 100) return:

```json
{ "success": true, "bookings": [...],
  "pagination": { "page": 1, "limit": 20, "totalItems": 45, "totalPages": 3, "hasNextPage": true, "hasPreviousPage": false } }
```

Sorting always ends with `_id`, so pages never overlap.

## Rate limits

Counted in Redis so every serverless instance shares them. If Redis is down, each process counts on its own with the same limits, and the MongoDB cap on unpaid bookings still holds.

| Endpoint | Limit | Key |
|---|---:|---|
| Everything except health, Stripe and Inngest | 600/min | IP |
| Booking create, pay, cancel | 10/min | user |
| Seat availability | 300/min | IP |
| Movie search | 30/min | IP |
| Trailer batch | 60/min | IP |
| Admin writes | 20/min | admin |
| Catalog refresh | 2/min | admin |

## Running the server

`npm start` (or `npm run dev`) runs `bin/server.js`, which listens on `PORT` and shuts down cleanly on SIGTERM/SIGINT: it stops accepting connections, lets in-flight requests finish, then closes MongoDB and Redis (10-second limit). Vercel imports `api/index.js` and never runs `bin/server.js` (a root-level `server.js` would be taken as the Vercel entry and break the deploy).

Without Clerk keys the public catalog still works and signed-in routes answer `503 AUTH_UNAVAILABLE`. In production a missing or malformed provider variable never stops the boot: its feature answers 503, `/api/health/ready` reports `configuration.valid: false`, and one `runtime-config-invalid` log line lists the variable names.

`npm run typecheck` checks the files listed in `server/tsconfig.json` in strict mode: API contracts, the v1 modules and the payment path. They are JavaScript with JSDoc types, so there is no build step.

## Local stack and integration tests

`docker compose up -d --wait` starts MongoDB 7 (single-node replica set, needed for transactions), Redis 7 and the API image on `127.0.0.1:3000`. Provider keys come from `server/.env` if it exists; without Clerk keys the API runs in degraded mode.

The integration tests drive the real app over HTTP (Supertest) against those services. Only Stripe's HTTP API and Clerk are faked. Each run uses its own `nitrocine_flow_test_*` database and drops it at the end:

```
docker compose up -d --wait mongo redis
cd server
ALLOW_INTEGRATION_TESTS=true TEST_MONGODB_URI="mongodb://127.0.0.1:27017/nitrocine_test?directConnection=true" TEST_REDIS_URL=redis://127.0.0.1:6379 npm run test:integration
```

CI runs the same commands in the `Server integration` job, then builds the API image and checks `/api/health`.

`api/index.js` must keep its `import 'express'`: Vercel's Express preset refuses an entry file that does not import express.

## Security checks

- `.github/workflows/security.yml` runs on every PR, on `main` and weekly:
  - CodeQL with the `security-extended` queries; findings appear under Security → Code scanning.
  - gitleaks on the commits of the push or PR.
  - `npm audit` for production dependencies of `server` and `client`. It fails only on critical advisories for now.
- `.github/dependabot.yml` opens weekly PRs for npm (minor and patch grouped per folder) and monthly ones for GitHub Actions and the Docker base image.
- GitHub secret scanning and push protection are enabled on the repository, so a push that contains a known key type is refused.
