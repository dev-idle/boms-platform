# BOMS — Architecture Spec

Authoritative reference for backend (Go/Fiber, Hexagonal) and frontend (Next.js App Router, Feature-Sliced). Derived from the current codebase.

---

## 1. High-level architecture

```
┌─────────────────────────┐                ┌────────────────────────────┐
│      Frontend           │  HTTPS         │         Backend            │
│  Next.js 16 + RSC       │  ───────────▶  │  Go 1.27 + Fiber           │
│  Feature-Sliced         │   /api/v1/*    │  Hexagonal (Ports/Adapters)│
└────────────┬────────────┘                └──────────────┬─────────────┘
             │                                            │
       Proxy (Node runtime)                       Postgres (Atlas + sqlc)
       Cookie session check                       Redis (sessions, rate limit, event bus)
       Cross-feature gates                        Asynq (email queue) → SMTP
                                                  PayPal Orders v2 (HTTPS, net/http)
             │                                            │
       Browser ── ws(s)://…/ws?ticket= ──▶  Realtime listener (push-only, own port)
```

---

## 2. Backend — Hexagonal layout

```
backend/
├── cmd/
│   ├── api/main.go              # HTTP entrypoint + composition root
│   ├── worker/main.go           # Worker: sweeps undelivered outbox events, prunes old ones, sends queued email, runs the jobs (orders, unread replies, erased photos)
│   └── genkey/main.go           # Ed25519 key generator CLI
├── db/schema.hcl                # Atlas declarative schema (source of truth)
├── migrations/                  # Atlas versioned SQL (timestamp_*.sql)
├── internal/
│   ├── domain/                  # Entities, value objects, domain errors
│   │   ├── user/                # user, role, audit, errors
│   │   ├── event/               # generic change notice (topic, audience); topics live with their aggregate
│   │   ├── catalog/             # slug, manager audit actions
│   │   ├── category/            # category entity
│   │   ├── product/             # product entity
│   │   ├── profile/             # customer, staff, admin
│   │   ├── session/
│   │   └── store/               # pickup settings, closed days, fixed bakery time zone
│   ├── port/                    # Interfaces (driven + driving)
│   │   ├── user.go, *_profile.go, audit_log.go
│   │   ├── outbox.go            # EventOutbox + EventPublisher
│   │   ├── store.go             # StoreSettingsRepository
│   │   ├── session.go, token.go, password.go, tx.go, health.go
│   ├── usecase/                 # Application services (orchestration)
│   │   ├── auth.go, me.go, admin_user.go, manager_category.go, manager_product.go, catalog.go, readiness.go
│   ├── service/                 # Domain/application services
│   │   ├── profilesvc/          # Role → profile dispatcher
│   │   ├── auditlogger/         # Audit log writer
│   │   ├── eventdispatch/       # Delivers outbox events after commit; sweep + prune for the worker; Fanout
│   │   └── notification/        # Turns committed order events into queued emails
│   ├── handler/v1/              # HTTP handlers (driving adapters)
│   │   ├── auth.go, me.go, admin_user.go, manager_category.go, manager_product.go, catalog.go, health.go
│   ├── adapter/
│   │   ├── repository/
│   │   │   ├── postgres/        # sqlc-backed repos + tx context
│   │   │   │   ├── sql/{query,schema}/
│   │   │   │   └── sqlcgen/     # generated
│   │   │   └── redis/           # sessions, realtime tickets, client
│   │   ├── eventbus/            # Redis Pub/Sub publisher + subscriber; channel names + message shape
│   │   ├── realtime/            # Push-only WebSocket listener: ticket redemption, hub, sockets
│   │   ├── queue/               # Asynq: the email queue (enqueue, one task per event) and its worker handler
│   │   ├── paypal/              # PayPal Orders v2 over net/http: token, create, capture, look up, verify webhooks
│   │   ├── cloudinary/          # Cloudinary Admin API: delete an erased customer's reference photos
│   │   └── email/               # Email templates (HTML + text) and the SMTP mailer
│   ├── infrastructure/          # Pure tech: jwt (EdDSA), crypto (argon2id), logger (zap)
│   ├── middleware/              # auth, ratelimit, cors, security_headers, request_meta
│   ├── shared/                  # ctxmeta, errors, response, utils, validator
│   ├── dto/                     # API request/response shapes (catalog.go, admin_user.go, …)
│   └── bootstrap/               # Composition-root seeding (dev admin)
├── scripts/                     # docker-compose.dev.yml
├── atlas.hcl, sqlc.yaml, Makefile
```

### Dependency rule (strict)

```
domain    ← port    ← usecase / service    ← handler / adapter / cmd
                                            ↑
                              infrastructure (no domain deps)
```

- `domain` depends on nothing.
- `port` depends only on `domain`.
- `usecase` orchestrates ports + domain; never imports adapters.
- `handler` and `adapter` depend on `port` (interfaces) — wired in `cmd/api`.
- `dto` is a leaf: handlers and usecases map domain ↔ dto.

### Naming conventions

| Layer | File pattern | Example |
|-------|-------------|---------|
| Domain entity | `<entity>.go` | `domain/user/user.go` |
| Repo iface | `<entity>.go` | `port/user.go` |
| Postgres repo | `<entity>_repository.go` | `adapter/repository/postgres/user_repository.go` |
| Usecase | `<entity>.go` (singular) | `usecase/admin_user.go` |
| Handler | `<entity>.go` (singular) | `handler/v1/admin_user.go` |
| DTO | `<entity>.go` | `dto/admin_user.go` |
| SQL query | `<entity>.sql` | `sql/query/user.sql` |
| Migration | `YYYYMMDDhhmmss_<name>.sql` | `20260601120000_initial_schema.sql` |

### List pagination (offset, CodeQL-safe)

Canonical implementation: `GET /admin/users` (`handler/v1/admin_user.go`, `usecase/admin_user.go`, `usecase/admin_user_list_page.go`).

| Piece | Location |
|-------|----------|
| Parse query `page` / `page_size` | `shared/utils.ParseQueryInt32` (`strconv.ParseInt`, bit size 32) |
| Generic clamp + offset | `shared/utils.NormalizePageParams`, `PageOffset`, `Int32FromInt64` |
| Feature defaults & max `page_size` | `usecase/*_list_page.go` (int32 const + derived query default string; e.g. admin: 20 / 100) |
| SQL `LIMIT`/`OFFSET` | `port.*Params` as `int32`; usecase returns effective page values for `OKPaginated` meta |
| Page + count together | `usecase/list_with_total.go` — `listWithTotal` runs the page query and its count concurrently (`errgroup`) |

**Rules:** normalize once in usecase (zero-trust); handler does not duplicate clamp; never `strconv.Atoi` → `int` → `int32` for SQL limits. Admin list excludes soft-deleted users (`deleted_at IS NULL`).

**One round trip per page.** Postgres is managed and remote, so a list endpoint
spends its time on round trips, not on queries. Every list goes through
`listWithTotal`, which is read-only by construction: it refuses to run inside a
transaction (`ctxmeta.InTransaction`), because one transaction connection cannot
serve two queries at once. Rows a page needs from another table are joined into
the page query rather than fetched afterwards — the product gallery is a
`LEFT JOIN LATERAL` over the already-paginated rows, not a second query. A list
therefore costs two concurrent connections for the width of one round trip;
`POSTGRES_STATEMENT_TIMEOUT` bounds what a single statement may hold.

**Handler errors:** map usecase failures with `handler/v1/writeMapUsecaseError`; repositories map pgx errors with `mapRepoError`; bind/validation failures use `writeValidationError`.

---

## 3. Frontend — Feature-Sliced layout

```
frontend/src/
├── proxy.ts                     # Next.js proxy (page cookie gate, header strip)
├── app/api/v1/[...path]/route.ts # BFF: browser /api/v1 → Fiber + X-Internal-Secret + Set-Cookie
├── app/                         # Route layer ONLY (thin pages)
│   ├── (public)/                # /, /login, /register, /unsubscribe, /terms, /privacy, /refund-policy (+ PublicSessionGate layout)
│   ├── (customer)/              # /products, /cart, /orders, /customer/saved, /customer/account/*
│   ├── (staff)/                 # /staff/orders, /staff/orders/new, /staff/pickups, /staff/availability, /staff/chat, /staff/account/*
│   ├── (baker)/                 # /baker/production, /baker/account/*
│   ├── (manager)/               # /manager, /manager/categories, /manager/products, /combos, /discount-codes, /promotions, /reviews, /incidents, /engagement, /reports, /settings, /account/*
│   └── (admin)/admin/           # /admin, /admin/users, /admin/account/*
├── features/                    # Feature slices (auth | user | admin | manager | staff | baker | customer | catalog | assistant | legal)
│   ├── auth/                    # api/, schemas/, hooks/, components/, lib/, provider/
│   ├── user/                    # api/, schemas/, types/, hooks/, components/
│   ├── admin/                   # api/, schemas/, types/, hooks/, components/
│   ├── manager/                 # operations dashboard, catalog CRUD, promotions, review moderation, incident log, sales and engagement reports → /api/v1/manager/*
│   ├── staff/                   # order queue, counter orders, pickups (with the counter's prep), availability, messages → /api/v1/staff/*
│   ├── baker/                   # kitchen queue → /api/v1/baker/tickets/*
│   ├── customer/                # cart, checkout, orders, messages with staff and reviews, saved lists → /api/v1/cart/*, /orders/*, /conversation/*, /saved-products/*
│   ├── catalog/                 # storefront browse, product reviews → /api/v1/catalog/*
│   ├── assistant/               # the storefront assistant panel → /api/v1/assistant/messages (streamed)
│   └── legal/                   # policy pages and the consent tick used at sign-up and checkout (no API)
├── components/
│   ├── ui/                      # Primitives (button, input, form, confirm-dialog)
│   └── layouts/                 # dashboard-shell.tsx, staff/manager/baker/admin-shell.tsx
├── lib/
│   ├── api-client.ts, browser-api-client.ts, api-envelope.ts, env.ts, utils.ts
│   ├── validate-next.ts
│   ├── auth/                      # refresh-manager, cross-tab (refresh lock + shared token), session, end-local-session
│   ├── realtime/                  # the tab's push socket: ticket via BFF, reconnect, useLiveQueries
│   ├── server/backend-proxy.ts    # BFF forwarder (browser /api/v1)
│   ├── routing/                   # role-routes.ts, post-auth-destination.ts
│   ├── schemas/auth.ts            # refreshResponseSchema (lib/auth consumer)
│   ├── dal/                       # server-only RSC data access
│   ├── errors/
│   └── validation/
├── stores/                      # Zustand: auth-store only
├── constants/                   # routes.ts, roles.ts, cookies.ts
└── providers/                   # query, theme
```

### Feature-slice anatomy (auth/user/admin all follow this)

```
features/<slice>/
├── api/index.ts                 # Fetch + Zod-validated responses
├── schemas/index.ts             # Zod schemas + inferred types
├── types/index.ts               # Branded ids, derived types
├── hooks/
│   ├── index.ts                 # useXxx mutations/queries
│   └── query-options.ts         # queryKeys + meQueryOptions()
├── components/
│   ├── index.ts                 # Barrel
│   └── <kebab-case>.tsx         # 1 file = 1 component
├── lib/                         # Pure helpers (optional)
├── provider/                    # Context (auth only)
└── index.ts                     # Public surface (barrel)
```

### Shared code placement (no duplicate surfaces)

| Concern | Canonical location |
|---------|------------------|
| Routes / role homes | `constants/routes.ts`, `lib/validate-next.ts` |
| Role route helpers | `lib/routing/role-routes.ts` |
| Post-login / return redirect | `lib/routing/post-auth-destination.ts` |
| Browser API BFF | `app/api/v1/[...path]/route.ts`, `lib/server/backend-proxy.ts` |
| API envelope | `lib/api-envelope.ts` — `parseResponseBody`, `parseApiEnvelope` (browser + server clients) |
| Password complexity (forms) | `lib/validation/password.ts` (`newPasswordZodString`) |
| Internal dashboard chrome | `components/layouts/dashboard-shell.tsx` (+ role shells) |
| Auth refresh / session | `lib/auth/` + `lib/schemas/auth.ts` (`refreshResponseSchema`) |
| Realtime push | `lib/realtime/` (socket, `useLiveQueries`) + per slice `<slice>QueryKeysForEvent` in `hooks/query-options.ts` and `<Slice>LiveUpdates` mounted in the role layout |
| RSC auth bootstrap | `features/auth/server.ts` → `provider/auth-bootstrap.tsx` (not `@/features/auth` barrel) |
| Validation messages | `lib/validation/messages.ts` |
| Identity API | `features/user` owns `GET /me`, the personal data export `GET /me/export` and asking for a new confirmation link `POST /me/email-verification` |

**Rules:** no `features/index.ts` meta-barrel; `app/` pages stay thin; RBAC gates are UX — backend enforces roles.

### URL conventions (canonical from `constants/routes.ts`)

| Audience | URLs |
|----------|------|
| Public | `/`, `/login`, `/register`, `/unsubscribe`, `/terms`, `/privacy`, `/refund-policy` |
| Customer | `/products`, `/cart`, `/orders`, `/customer/saved`, `/customer/account/{profile,password,delete}` |
| Staff | `/staff/orders`, `/staff/orders/new`, `/staff/orders/{id}`, `/staff/pickups`, `/staff/availability`, `/staff/account/{profile,password}` |
| Baker | `/baker/production`, `/baker/production/:id` (a kitchen ticket), `/baker/account/{profile,password}` |
| Manager | `/manager`, `/manager/categories`, `/manager/products`, `/manager/combos`, `/manager/discount-codes`, `/manager/promotions`, `/manager/promotions/new`, `/manager/reviews`, `/manager/incidents`, `/manager/engagement`, `/manager/reports`, `/manager/settings`, `/manager/account/{profile,password}` |
| Admin | `/admin`, `/admin/users`, `/admin/users/{new,[id]}`, `/admin/account/profile` (profile + password) |

**Rule:** one role = one namespace. Each role may only access its own URL prefix (enforced by FE `RoleGate` + post-login redirect). Only `admin` is seeded in development (`bootstrap.EnsureDevAdmin`). No mixing of `/dashboard/*` with `/admin/*`.

### Naming conventions

| Item | Pattern | Example |
|------|---------|---------|
| Page | `page.tsx`, ≤ 10 lines, delegates to feature component | `app/(admin)/admin/users/page.tsx` |
| Layout | `layout.tsx` | `app/(admin)/layout.tsx` |
| Component file | `kebab-case.tsx` | `admin-users-table.tsx` |
| Component export | `PascalCase` | `AdminUsersTable` |
| Hook | `useXxx` | `useMe`, `useUsers` |
| Store | `xxx-store.ts` → `useXxxStore` | `auth-store.ts` |
| Schema | `xxxSchema` + `XxxInput` | `meSchema`, `UpdateSelfProfileInput` |
| Query keys | `<slice>QueryKeys` | `userQueryKeys.me` |

### Import discipline

- Cross-feature imports → through `@/features/<slice>` barrel only (avoid new deep imports; see overview rule).
- **`lib/` must not import `features/*`** — shared contracts live under `lib/schemas/`, `lib/routing/`, etc.
- Role route helpers: `@/lib/routing/role-routes` (canonical).
- Pages import from `@/features/<slice>` or `@/components/ui/*` only.
- No deep imports like `@/features/admin/components/x` from `app/`.
- ESLint blocks `@/lib/api-client` outside `lib/dal/*` (server-only boundary).

---

## 4. Security model

| Threat | Control |
|--------|---------|
| Token theft | EdDSA-signed short-lived access JWT + HttpOnly refresh cookie (`Path=/`; consumed only on `/api/v1/auth/*`) |
| Unauthenticated page access | Next.js `proxy.ts` coarse gate: protected HTML routes require refresh cookie **presence**; cookie `Path` must be `/` (`middleware.AuthCookiePath`) so the browser sends it on `/admin`, `/products`, etc. |
| Session hijack | Redis session store; bearer + cookie hybrid logout; `RequireAuthWithSession` for mutating routes. Ending every session of an account (a new password — changed, reset or set by an administrator — a role change, disabling it, or an administrator's revoke) also raises `users.session_version` in the same write; a refresh token carries the version read with the password hash at sign-in, and refresh drops a session whose version is older. The store sweep (SCAN) can miss a session being refreshed or created at that moment; the version cannot, so such a session never refreshes again — it lasts until its access token expires (`JWT_ACCESS_TTL`), plus `REALTIME_MAX_LIFETIME` for a realtime socket opened in that time |
| Password attack | Argon2id (params from config); timing-safe dummy hash on login |
| Replay | request-id propagation; refresh rotation |
| CSRF | SameSite=Lax cookie; the BFF refuses a write (any method but GET/HEAD/OPTIONS) whose `Sec-Fetch-Site` is present and not `same-origin` with 403 `forbidden` (requests without it, such as server calls, pass), so another site cannot post a forged sign-in or borrow visitors' browsers against per-IP limits; internal proxy secret on inbound headers, sanitize `X-User-Role`, `X-Request-ID`, `X-Auth-Hint` |
| Bruteforce | Redis-backed rate limit per IP (login/refresh/logout) + sign-in attempts per account from any address (10 per 15 min, every attempt counted, the body read by the login handler's own binder and the email hashed in the key, fails closed, `RATE_LIMIT_REDIS_AUTH_USER_*`; accepted trade-off: whoever knows an address can hold its sign-in shut for the window, the per-IP cap bounding how many accounts one address holds — telling known devices apart is out of scope) + per-user admin writes (30/min), manager catalog writes (30/min, `RATE_LIMIT_REDIS_MANAGER_WRITE_*`), order mutations — checkout, starting and capturing a payment, staff order status, staff moving a pickup, reporting an issue with an order, ticket status and ticket moves, resolving a conversation (20/min, `RATE_LIMIT_REDIS_ORDER_WRITE_*`) + messages with the counter per user — `POST /orders/:id/messages`, `POST /conversation/messages`, `POST /staff/orders/:id/messages`, `POST /staff/customers/:id/messages` (10/min, `RATE_LIMIT_REDIS_MESSAGE_WRITE_*`) + questions to the assistant per customer, or per address for a guest — `POST /assistant/messages` (10/min, `RATE_LIMIT_REDIS_ASSISTANT_*`, fails open) + reviews per customer — `POST /orders/:id/reviews` (20/hour, `RATE_LIMIT_REDIS_REVIEW_WRITE_*`) + self-service account writes — `PATCH /me`, `PATCH /me/password`, `DELETE /me` (10/min, `RATE_LIMIT_REDIS_SELF_WRITE_*`) + discount code attempts per customer — `PUT /cart/discount` (10/15 min, `RATE_LIMIT_REDIS_DISCOUNT_ATTEMPT_*`) + manager Cloudinary signatures (20/min, `RATE_LIMIT_REDIS_MANAGER_MEDIA_*`) + customer reference photo signatures — `GET /cart/reference-upload` (10/10 min, `RATE_LIMIT_REDIS_REFERENCE_UPLOAD_*`) + realtime tickets per user (60/min, `RATE_LIMIT_REDIS_REALTIME_TICKET_*`) + personal data exports per user — `GET /me/export` (5/hour, `RATE_LIMIT_REDIS_DATA_EXPORT_*`) + emailed links per IP — `POST /auth/verify-email`, `POST /auth/password-reset/confirm`, `POST /promotions/unsubscribe` (10/15 min, fails closed, `RATE_LIMIT_REDIS_AUTH_LINK_*`) + reset requests per IP — `POST /auth/password-reset/request` (5/15 min, fails closed, `RATE_LIMIT_REDIS_PASSWORD_RESET_*`; each account is also sent at most 3 links an hour, whoever asks, `RATE_LIMIT_REDIS_PASSWORD_RESET_ACCOUNT_*`) + new confirmation links per user — `POST /me/email-verification` (3/hour, `RATE_LIMIT_REDIS_VERIFICATION_RESEND_*`) + PayPal webhook deliveries per IP — `POST /payments/paypal/webhook` (60/min, `RATE_LIMIT_REDIS_PAYMENT_WEBHOOK_*`) + pickup code tries per order — a handover (`PATCH /staff/orders/:id/status` to `fulfilled`) (10/24 h, fails closed, `RATE_LIMIT_REDIS_PICKUP_CODE_*`) |
| RBAC | `RequireRole(Admin)` on `/admin/*`; admin can't modify self; staff self-update only fills `full_name`, `phone` |
| Forced password change | `must_change_password` flag → `RequirePasswordChanged` middleware blocks all routes except `/me` GET and `/me/password` PATCH |
| Audit | All admin mutations write to `audit_logs` with actor/target/before/after |
| Soft delete | `users.deleted_at` (no hard delete from app) |
| Realtime socket | The only public surface besides `/health` and `/ready`, on its own port and path (`/ws`). Admission refuses a missing or unlisted `Origin`, a malformed token and anything over the per-address or per-process redeem rate before touching Redis, then needs a single-use ticket issued through the BFF to a signed-in session (32 random bytes, stored hashed, 30 s, redeemed with `GETDEL`) whose session still exists, and a free slot under the per-user and per-process caps. Handshakes are bounded by `REALTIME_HANDSHAKE_TIMEOUT`. Channels are chosen from the ticket, never from the browser; the socket carries change notices only and refuses any data frame from the browser |
| Multi-tab sessions | Tabs share one refresh cookie and the API revokes every session when a refresh token is spent twice, so tabs refresh one at a time (Web Locks) and pass the new access token to the others (`BroadcastChannel`, same origin, adopted only by tabs of the same account) |
| Fields in URLs | A form submitted before the page hydrates falls back to the browser's default GET, which would put its fields — passwords included — in the URL, history and access logs. Every `<form>` states its `method` (ESLint `boms/form-method`): forms a script submits are `post`, so such a submit re-renders the page and the fields stay in the body; the catalog search, whose term is public, is `get` |
| Inbound | Strip `x-internal-secret`, `x-user-role`, `x-auth-hint` and the forwarding headers (`x-forwarded-for`, `x-real-ip`, `forwarded`, `x-client-ip`) from client requests in proxy |
| Landing flash | The access token is memory-only, so a returning visitor is anonymous until the session is restored. Fiber issues a role cookie beside the session cookie (`COOKIE_ROLE_NAME`) and `proxy.ts` lands them at the edge (`lib/routing/signed-in-landing.ts`). A **navigation hint only** — never authorization: every byte of data stays behind the API session check, and a forged or stale role reaches a page whose gate sends it back. **Document navigations only** (`Sec-Fetch-Dest: document`, never `/api/*`): on a client navigation the hint would fight the gate that knows the real session, and the two would bounce a visitor between them — including away from the sign-in page, exactly when the session cannot be restored. The redirect carries `Cache-Control: no-store, private` and `Vary: Cookie`, because a cookie decided it |
| Visitor identity | The API only ever sees the BFF. `proxy.ts` resolves the visitor from what the hosting edge reported (`resolveClientIp`) before it drops the forwarding headers, stamps the checked address as `X-Client-IP`, and the BFF forwards that stamp (`stampedClientIp`, `lib/server/client-ip.ts`); `middleware.ClientIP` reads it, falling back to the socket address when it is absent or malformed. Rate-limit buckets and `audit_logs.ip` would otherwise all be the BFF |
| Customer data by role | Each role gets only the customer data its work needs, decided in the usecase DTO mappers: staff get name and email on the order list and the phone as well on one order (`StaffOrderCustomerResponse`) to coordinate its pickup — a list page never hands out every customer's number, a guest's included (a guest's order has no account: no id or email, and the name and phone staff wrote down); staff look up a customer account only by its exact email (`POST /staff/customers/lookup`, the email in the body so no URL or access log holds it) to take an order for it; the kitchen gets the display name only (`TicketCustomerResponse`) — a station never contacts a customer; staff read the messages about an order to answer them, with who at the counter wrote each one, while the customer reads the counter's messages as the bakery's, without the staff member's name (`MessageResponse.author_name`) |
| Abandoned request | `HTTP_REQUEST_TIMEOUT` deadlines the handler context (below `HTTP_WRITE_TIMEOUT`), `POSTGRES_STATEMENT_TIMEOUT` caps one statement — a caller that walks away cannot hold database connections |
| Payments | The buyer approves on PayPal's own page — a redirect, no PayPal script or frame, so the CSP stays closed and BOMS never sees card or account details; the approve URL the browser follows must be an https `paypal.com` address (Zod). The amount is the order total the server priced, and a capture is recorded only when its amount and currency equal the order's — otherwise nothing changes and the error is logged. `PAYPAL_CLIENT_SECRET` stays on the API and the worker (`PAYPAL_MODE=live` required in production). The webhook is the one `/api/v1` route without a session: PayPal posts through the BFF, and nothing is read from a delivery until PayPal confirms its signature for `PAYPAL_WEBHOOK_ID` (required in staging/production; without it every delivery is refused); a delivery can only move a payment forward along the path a capture takes, so a replay changes nothing |
| Pickup code | Only the customer sees it — on their order and in their emails; staff APIs never return it, so the counter must hear it from the customer. Derived from a server key (`ORDER_PICKUP_CODE_SECRET`, ≥ 32 characters, never stored or sent) rather than stored; tries are limited to ten a day per order before the comparison, failing closed, and running out is logged with who tried |

### Product images and reference photos (Cloudinary)

Signed upload keeps `CLOUDINARY_API_SECRET` on the server: the API signs with it, and the worker uses it for the one Admin API call it makes — deleting an erased customer's folder (below). One usecase signs both (`usecase/media`): a manager's catalog images into the upload folder, and a customer's reference photo for a custom cake into a folder of their own, `CLOUDINARY_REFERENCE_FOLDER`/<user id> (default `boms/references`), via `GET /api/v1/cart/reference-upload` (customer with a confirmed address, session, per-user rate limit). A reference signature names the image itself (`public_id` = folder/<random id>, `overwrite=false`), so one signature makes one image and the rate limit caps uploads, and it signs `transformation=c_limit,h_2000,w_2000`, so Cloudinary scales the stored image down to fit 2000 px whatever was sent. The API returns the signed fields as `params`, and the browser sends exactly those with the file. A cart line takes a reference photo only from the customer's own folder (`IsCloudinaryDeliveryURLInFolder`), only with `reference_rights_confirmed`, and only while Cloudinary is configured; staff and the kitchen see it on the order and the ticket. Erasing an account deletes the customer's photos: its transaction takes `reference_image_url` off their order lines and asks for the folder to go (`reference_photo_erasures`, one row per customer, the customers erased before this added by the migration); the worker's `erase_reference_photos` then deletes everything under `CLOUDINARY_REFERENCE_FOLDER`/<user id> with the Admin API (`DELETE /resources/image/upload?prefix=…&invalidate=true`, so the CDN's copies go too; up to 1,000 images a call, asked again while Cloudinary says more are left — `adapter/cloudinary`), 20 customers a run, and marks each done (`erased_at`). One Cloudinary refuses is reported and tried again on the next run. The worker needs Cloudinary's credentials in staging and production for this; in development without them the job does not run and the requests wait.

| Step | Owner |
|------|-------|
| Manager requests signature | `GET /api/v1/manager/media/cloudinary-signature` (`manager` role, session, per-user rate limit) |
| Browser uploads file | Direct `POST` to `https://api.cloudinary.com/v1_1/{cloud}/image/upload` |
| Persist URLs | `product_images` table (max 5 per product, `sort_order` 0–4) stores Cloudinary `secure_url` values |
| Storefront image URLs | `catalogProductImageUrl()` / gallery on detail; cards use first image |

**Validation (defense in depth):**

| Layer | Rule |
|-------|------|
| Signed params | `folder`, `allowed_formats`, `unique_filename`, `timestamp` |
| Size cap | API returns `max_bytes` (5 MiB) for client-side checks; FE validates `file.size` before upload and response `bytes` when present |
| Persist | BE `IsCloudinaryDeliveryURLInFolder` on create/update when Cloudinary is enabled |
| FE submit | Zod `productImageUrlsSchema` (max 5) mirrors folder + cloud rules |

When Cloudinary env is set on both sides, product create/update rejects URLs outside the configured upload folder. When unset (development only), managers may use any HTTPS image URL.

**Production:** `cloudinary.cloud_name`, `api_key`, and `api_secret` are required when `app.env` is `staging` or `production`.

Env (must match):

| Backend | Frontend |
|---------|----------|
| `CLOUDINARY_CLOUD_NAME` | `NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME` |
| `CLOUDINARY_UPLOAD_FOLDER` (default `boms/products`) | `NEXT_PUBLIC_CLOUDINARY_UPLOAD_FOLDER` when overriding |

URL path parsing for folder checks is duplicated in `backend/internal/domain/media` and `frontend/src/lib/cloudinary/config` — keep tests in sync when changing either.

---

## 5. Performance principles

- **Backend:** prepared statements via sqlc, paginated queries (max 100), single JOIN for admin user listing, `GET /me` JWT-only (no Redis), session meta cached in Fiber Locals.
- **JWT:** stateless access JWT for read routes (`GET /me`); Redis session only on writes — limits Redis QPS.
- **Frontend:** Turbopack build, RSC + Partial Prerendering, route-group code-split per role, Zod parse only at boundary.
- **Polling avoidance:** TanStack Query cache + invalidation on mutation success and on pushed change notices (§6 Realtime push) — no polling.
- **Concurrency:** Postgres transactions via `TxManager` for multi-table writes (auth register; admin role and profile edits, which lock the account row and edit the shared staff profile in place; phone writes, which take a per-number advisory lock before the duplicate check; enable, which restores the account and releases its phone if an active account took it meanwhile; checkout and order status moves, which write their outbox event in the same transaction).

---

## 6. Module ownership (canonical sources of truth)

| Concern | Owner |
|---------|-------|
| Session identity (`/me`) | `features/user` (FE) + `usecase/me` (BE) |
| Customer policies and personal data | `features/legal` + `features/user` (FE) + `domain/policy` + `usecase/data_export` (BE) — `/terms`, `/privacy`, `/refund-policy`, `GET /me/export` |
| Auth (login/register/logout) | `features/auth` (FE) + `usecase/auth` (BE) |
| Admin user CRUD | `features/admin` (FE) + `usecase/admin_user` (BE) |
| Admin home | `features/admin` dashboard (FE) + `usecase/admin_dashboard` (BE): `GET /admin/dashboard` — accounts in use by role, disabled (not erased), customers new since Monday (bakery time), customers yet to confirm their email; and health — the database and Redis as `/ready` probes them, the worker (up within three `ORDER_JOB_INTERVAL`s of its last run, late after, unknown with no run on record; the worker records each run of a job on that interval in Redis, `worker:last_run`, kept 7 days), events the outbox has held over five minutes and refunds asked for over an hour ago (database clock), and emails Asynq archived after their last try in the `email` and `promotion` queues (null while the queue cannot be read). One read, the parts at once; read again every minute |
| Store settings (pickup rules) | `features/manager` settings + `features/customer` checkout panel (FE) + `domain/store` + `usecase/manager_store_settings` + `usecase/store` (BE) — `/manager/settings`, `/manager/closed-dates/*`, public `/store/pickup-rules` and `/store/pickup-slots` |
| Manager catalog CRUD | `features/manager` (FE) + `usecase/manager_category` + `usecase/manager_product` (with a product's options) + `manager_combo` (a combo is sold only while every product in it is on sale) + `manager_discount_code` (BE) |
| Custom cakes | `features/customer` custom cake form + `components/ui/customization-summary` (FE) + `domain/product` options and `Choose` + `usecase/cart` (configure and price) + `usecase/staff_order` (accept in time) (BE) — `/cart/items` with `customization`, `/cart/reference-upload` |
| Product images (Cloudinary) | `lib/cloudinary/*` + `components/ui/catalog-image-list-field` (FE) + `usecase/media` + `service/cloudinary` + `usecase/reference_photo` + `adapter/cloudinary` (the Admin API) + the job `erase_reference_photos` in `cmd/worker` (BE) |
| Storefront catalog browse | `features/catalog` (FE) + `usecase/catalog` (BE) — API path `/catalog/*` |
| Favorites and wishlist | `features/customer` saved page and `ProductSaveButtons`, composed into catalog cards and the product detail at the app layer (FE) + `domain/saved` + `usecase/saved_product` (BE) — `/saved-products` (read), `PUT`/`DELETE /saved-products/:list/:product_id` |
| Promotions | `features/manager` promotions pages + `features/auth` unsubscribe page + the consent box at sign-up and on the customer profile (FE) + `domain/promotion` + `usecase/manager_promotion` + `usecase/promotion_email` (worker) + `usecase/unsubscribe` + `service/notification.PromotionEmails` (BE) — `/manager/promotions` (list, send), `/manager/promotions/audience`, public `POST /promotions/unsubscribe`; consent on `customer_profiles.marketing_consent_at` through `PATCH /me` and sign-up |
| Reviews | `features/customer` order page reviews + `features/catalog` product reviews + `features/manager` reviews page + `components/ui/rating-stars` (FE) + `domain/review` + `usecase/review` + `usecase/manager_review` (BE) — `/orders/:id/reviews` (read, write), public `/catalog/products/:id/reviews`, `/manager/reviews`, `/manager/reviews/summary`, `PATCH /manager/reviews/:id` |
| Order incidents | `features/staff` report dialog + `features/manager` incidents page + `lib/schemas/incident` (FE) + `domain/order/incident.go` + `usecase/order_incident` (recorded inside the moves that cause them) + `usecase/staff_order_incident` + `usecase/manager_incident` + `adapter/repository/postgres/order_incident_repository.go` (BE) — `POST /staff/orders/:id/incidents`, `/manager/incidents?week=&type=`, `/manager/incidents/summary?week=` |
| Operations dashboard | `features/manager` home (`/manager`) (FE) + `usecase/manager_operations` + `adapter/repository/postgres/operations_repository.go`, production time from `sales_report_repository.go` (BE) — `/manager/operations` |
| Sales reports | `features/manager` reports page, `lib/dom/save-file` (FE) + `usecase/manager_sales_report` + `adapter/repository/postgres/sales_report_repository.go` (BE) — `/manager/reports/sales?from=&to=&group=` |
| Engagement report | `features/manager` engagement page (FE) + `usecase/manager_engagement` + `adapter/repository/postgres/engagement_repository.go` (BE) — `/manager/engagement` |
| Customer cart & checkout | `features/customer` (FE) + `usecase/cart` + `usecase/order` (BE) — `/cart/*`, `/orders/*` (session + server pricing; **pickup-only**, see below) |
| Payments (PayPal) | `features/customer` order page (FE) + `domain/payment` + `usecase/payment` + `adapter/paypal` + `adapter/repository/postgres/payment_repository.go` + the order jobs in `cmd/worker` (expiry, refunds, missed pickups) (BE) — `/orders/:id/payment`, `/orders/:id/payment/capture`, `/payments/paypal/webhook` |
| Cancelling and rescheduling | `features/customer` order page + `features/staff` cancel dialog (FE) + `usecase/order_change` + `usecase/order_transition` (BE) — `/orders/:id/cancel`, `/orders/:id/pickup`, `PATCH /staff/orders/:id/status` with `reason` |
| Staff order queue | `features/staff` (FE) + `usecase/staff_order` + `usecase/staff_order_create` (BE) — `/staff/orders/*` (list, detail, status transitions, `POST /staff/orders` to take an order, `POST /staff/orders/quote` to price one), `POST /staff/customers/lookup`, `/staff/pickups?date=` (a day's pickups) |
| Messages with the counter | `features/customer` order page and `GeneralMessages` (in the assistant panel) + `features/staff` chat + `components/ui/message-thread`, `message-composer` (FE) + `domain/conversation` + `usecase/conversation` + `usecase/staff_conversation` + the job `email_unread_replies` in `cmd/worker`, `service/notification.ReplyEmails`, `usecase/reply_email`, `adapter/email` (reply) and `adapter/queue` (`email:reply`) (BE) — `/orders/:id/messages` (read, write), `POST /orders/:id/messages/read`, `/conversation/messages` (the general conversation), `POST /conversation/messages/read`, `/staff/conversations` (the inbox), `/staff/conversations/counts`, `/staff/orders/:id/messages`, `/staff/customers/:id/messages`, `POST …/messages/read`, `PATCH /staff/orders/:id/conversation`, `PATCH /staff/customers/:id/conversation` |
| Assistant | `features/assistant` panel in `StorefrontShell` + `lib/sse.ts` + `browserEventStream` (FE) + `domain/assistant` + `usecase/assistant` + `usecase/assistant_tools` + `adapter/llm` + `adapter/repository/postgres/assistant_repository.go` (BE) — `POST /assistant/messages` (guest or customer, streamed) |
| Sold out today | `features/staff` availability page (FE) + `usecase/staff_product` (BE) — `/staff/products`, `PATCH /staff/products/:id/sold-out`; the storefront, the cart's pickup picker and every booking read `products.sold_out_on` |
| Counter prep | `features/staff` pickup schedule (FE) + `usecase/staff_ticket`, `usecase/staff_order` (BE) — `GET /staff/pickups` carries each order's counter ticket; `/staff/tickets/:id/status` (ready), `/staff/tickets/:id/station` (move a ticket to the other station) |
| Baker kitchen queue | `features/baker` (FE) + `usecase/baker_ticket` (BE) — `/baker/tickets/*` (kitchen tickets, ticket detail, ticket status) |
| Audit logs | `service/auditlogger` (BE only) |
| Event delivery | `domain/event` + `port/outbox.go` + `adapter/repository/postgres/outbox_repository.go` + `adapter/eventbus` + `service/eventdispatch` + `bootstrap.EventPublisher` + `cmd/worker` (BE only) |
| Order emails | `domain/order/notice.go` + `service/notification` + `adapter/queue` + `usecase/order_email` + `adapter/email` + `cmd/worker` (BE only) |
| Account links (confirm email, reset password) | `domain/account` + `usecase/{email_verification,password_reset,account_email}` + `adapter/repository/postgres/user_token_repository.go` + `adapter/email` (FE: `features/auth` link pages, `features/user` `EmailVerificationNotice`) |
| Realtime push | `lib/realtime` + slice live updates (FE) + `usecase/realtime` + `adapter/realtime` + `adapter/eventbus` subscriber (BE) |
| Profile entity dispatch | `service/profilesvc` (BE) |
| Routes table | `constants/routes.ts` (FE) |
| Roles enum | `constants/roles.ts` (FE) + `domain/user/role.go` (BE) |
| Validation messages | `lib/validation/` (FE) + `shared/validator/` (BE) |

### Event delivery (transactional outbox)

A change other people must see writes an `outbox_events` row **in the same transaction** as the change, so an event exists exactly when the change committed.

| Step | Where |
|------|-------|
| Record | usecase calls `EventOutbox.Add(txCtx, event)` inside `TxManager.WithTx`; outside a transaction it is refused |
| Deliver | after the commit, `Pool.WithTx` hands the transaction's events to `eventdispatch.Dispatcher.AfterCommit`, which publishes them in the background (bounded by `OUTBOX_DISPATCH_TIMEOUT`) and then, on a fresh deadline of the same length, marks them published or records the failure on the row — a publish that timed out is still written down. A rollback publishes nothing. The API waits for these deliveries on shutdown |
| Recover | `cmd/worker` sweeps rows still unpublished `OUTBOX_SWEEP_GRACE` (longer than twice the dispatch timeout) after they were written — at start and then every `OUTBOX_SWEEP_INTERVAL`, draining full batches at once. Each worker job — the sweep, the prune, and each job on `ORDER_JOB_INTERVAL` — runs in a loop of its own on its interval, with that interval as each run's deadline, so a slow or stuck job never holds another back. `FOR UPDATE SKIP LOCKED` means two workers never hold the same row at once; a sweep that published but could not mark rolls back and sends again. The worker validates only the database, Redis, outbox, order, PayPal, Cloudinary (staging/production, for erased customers' photos) and mail settings (`config.LoadWorker`) |
| Retain | published rows are deleted after `OUTBOX_RETENTION` — delivery records, not business data, so no soft delete |
| Clock | `created_at` defaults to `clock_timestamp()` and every age (sweep grace, retention) is measured in SQL, so the API and the worker never compare two hosts' clocks |

Delivery is **at least once** and **unordered across transactions** (each commit is delivered on its own): an event may arrive twice or after a later one, and subscribers use it only as a hint to refetch through the API. The bus is Redis Pub/Sub (`adapter/eventbus`): channel `boms:events:user:{id}` per user, `boms:events:role:{role}` per role and `boms:events:public` for notices with nothing private in them, message `{id, type, at, data}` — identifiers and labels, never the changed record.

| Topic | Written by | Audience | Data |
|-------|------------|----------|------|
| `order.created` | checkout; staff taking an order | the customer (none for a guest) and the bakery roles that see the order as it starts — none for an order awaiting payment, which the bakery hears of once it is paid; the counter, managers and the kitchen for one staff took, which starts confirmed | `order_id`, `status` |
| `product.sold_out_changed` | staff marking a product sold out for today, or back | everyone with a page open (public channel): carts and pickup pickers refresh | `product_id` |
| `order.status_changed` | staff status moves, a customer's cancellation, the status a ticket move derives, a captured payment (`awaiting_payment` → `confirmed`), expiry, a missed pickup (`ready` → `no_show`) and a request left unreviewed (`pending` → `cancelled`) | the customer · staff and managers unless the order was never paid (`Status.VisibleToStaff`) · baker only when the order enters, leaves or moves within the statuses bakers see (`Status.VisibleToBaker`) | `order_id`, `from`, `status` |
| `ticket.changed` | a station starting or finishing a ticket, a staff move, and cancelling or expiring its order | the customer · staff and managers unless the order was never paid · baker only when bakers see the order (`Status.VisibleToBaker`; for a cancellation, the status it left) — a kitchen ticket shows where the order's other tickets stand | `ticket_id`, `order_id`, `station`, `status` |
| `order.rescheduled` | a customer moving the pickup of an order not being made yet | the customer · staff, managers and baker as for a status change, on the order's status | `order_id` |
| `order.refunded` | the worker once PayPal returned a cancelled order's payment | the customer · staff and managers (a cancelled order is the bakery's when it was paid) | `order_id` |
| `message.created` | a customer or staff writing about an order, or in the customer's general conversation | the customer · staff | `order_id`, or `customer_id` for a general conversation |
| `conversation.changed` | a conversation read by its customer, or read, resolved or opened again at the counter | the customer for their own read (their other tabs) · staff for the rest — the customer sees no read receipts and no inbox | `order_id`, or `customer_id` for a general conversation |
| `review.changed` | a customer writing a review; a manager hiding one or publishing it again | managers · the author's other pages, which show whether theirs is hidden — the storefront reads the published reviews as it shows them | `product_id` |
| `promotion.created` | a manager sending a promotion | managers; the email queue takes it and the worker emails the promotion | `promotion_id` |
| `promotion.sent` | the worker once a promotion's emails are queued, with how many | managers | `promotion_id` |
| `incident.recorded` | an incident recorded with an order — by the move or payment that caused it, or by staff — and a payment flag | managers | `incident_id`, `type` |
| `settings.updated` | a manager's settings and closed-day changes | everyone with a page open (public channel) | none |
| `slots.changed` | a checkout or a moved pickup that takes a slot's last place, the slot a moved pickup leaves, and any cancellation or expiry | everyone with a page open (public channel) | `date` (the bakery day of the slot) |

Topics and their audiences live with the aggregate that raises them (`domain/order/event.go` and `incident.go`, `domain/store/event.go`, `domain/product/event.go`, `domain/conversation/event.go`, `domain/review/event.go`, `domain/promotion/event.go`), as audit actions do.

The API, and the worker for the orders it expires, refunds or marks missed and the replies it emails about, deliver after commit; run `cmd/worker` beside the API (`make run-worker`) to recover what a delivery missed and to send email.

Every delivery — the API's after commit and the worker's sweep — goes to the same destinations, `bootstrap.EventPublisher`: the realtime bus, then the email queue (`eventdispatch.Fanout`). A delivery that fails at either leaves the event pending and hands it to both again, so each takes an event twice.

### Order emails

A customer gets an email at the moments they act on (the received, accepted and ready ones carry the pickup code; an order staff took on the phone for an account says it is paid in cash at the counter instead, and a guest's order has no address to email): the order was paid and received (`order.status_changed` from `awaiting_payment` to `confirmed`) — for a cake with a reference photo, received for review (to `pending`) and then accepted (`pending` to `confirmed`) — it is ready to collect (`order.status_changed` to `ready`), it was cancelled, it expired unpaid, or it was not collected (`no_show`). The cancellation email says who cancelled — the customer, or the bakery with the reason staff gave or, for a request left unreviewed, the one the worker gives — and, for a paid order, that the total goes back to their PayPal account. Steps inside the bakery (confirmed, in production) show on the order page instead. `domain/order.NoticeFor` decides from the event.

| Step | Where |
|------|-------|
| Queue | `service/notification.OrderEmails` is a publisher on the outbox delivery path: for each event that calls for a notice it enqueues an Asynq task (`adapter/queue`, queue `email`) whose **task id is the event id**. A second enqueue for the same event is refused by Asynq and counts as done; sent tasks are kept 24 h so a late redelivery still finds them. The row is marked published only once the task is in the queue, which Redis keeps across restarts (append-only file) |
| Send | `cmd/worker` runs the Asynq server (`MAIL_CONCURRENCY` at once). `usecase/order_email` reads the order as it is now (`StaffGetByID`, which joins active accounts only) and skips the email when the customer closed their account, has not confirmed their address, or the order has moved past the notice (`Notice.StillApplies` — no "ready" for an order already collected). `adapter/email` writes it — HTML in the bakery's style with a plain-text part, pickup time in bakery time, a receipt on the "received" email, a link to the order — and sends it over SMTP (`MAIL_*`; STARTTLS or implicit TLS, credentials and an https `APP_SITE_URL` required in staging/production), from `MAIL_FROM_ADDRESS` with replies to `MAIL_REPLY_TO` |
| Retry | a failed or dropped connection, a timeout, a "try again later" (4xx) and a 5xx that is not about the address — a full mailbox (5.2.2), a sending quota (5.4.5) or a policy (5.7.x) — are retried with Asynq's backoff, up to 8 times (about an hour and a half); only the server refusing the address itself (enhanced status 5.1.x, or a bare 550, 551 or 553 from a server that gives none) or an email that cannot be written is final — archived in Asynq for inspection and logged as an error. A message the server accepted is never sent again, even if hanging up fails |
| Redis | the queue lives in Redis, so a deployed Redis must keep its data: append-only persistence on, and `maxmemory-policy noeviction` — an evicted task is an email lost. The dev compose file runs Redis with the append-only file |
| Once | the queue keeps one task per event, and Asynq runs a task at least once: a worker stopped after the server accepted a message but before recording it sends that email again. That is the one rare duplicate; nothing else sends twice |
| Privacy | the task holds the event id, order id and notice — never the address, which is read at send time. Send errors name the SMTP stage and reply code, not the recipient, because they are logged and kept on the task (`adapter/email/smtp.go`) |
| Dev | Mailpit (`scripts/docker-compose.dev.yml`) catches every message at http://localhost:8025; the worker's defaults point at it |

The bakery's name and contact details in the emails match the storefront's; both are tested against `contracts/brand.json`.

**Promotions (4.3.1):** a customer agrees to promotion emails only by ticking a box — unticked at sign-up and on their profile — and `customer_profiles.marketing_consent_at` records when (kept while they stay agreed, cleared when they withdraw; a profile save changes it only when `marketing_opt_in` is sent, judged on the stored row, and the profile page sends it only when the box was changed there); each change is in the audit trail (`me.updated_profile` before and after, `me.unsubscribed_from_promotions`). A manager writes a subject (1–120 plain characters) and a message (1–5,000, lines kept) and sees how many customers it will reach (`GET /manager/promotions/audience`: open customer accounts with a confirmed address that agreed); sending (`POST /manager/promotions`, audited `manager.sent_promotion`) records it as `sending` with `promotion.created` in the same transaction. The email destination turns that event into one task (id = event id) in the `promotion` queue, which the worker serves on a server of its own, `MAIL_PROMOTION_CONCURRENCY` at a time (default 1), apart from the `email` queue's `MAIL_CONCURRENCY`, so a promotion to every customer never takes a place an order update or a reset link needs; the worker reads the customers it goes to 100 at a time by id and queues one email task each (id `promotion:<promotion>:<customer>`, so a promotion queued again mails nobody twice), then marks it `sent` with the count and `promotion.sent` for managers' pages. Each email is sent only while the customer still agrees — one who stopped them since is skipped — with the manager's lines as paragraphs, a link to the shop, and an unsubscribe link that also goes in a `List-Unsubscribe` header so mail clients offer their own button. The link's token is the customer's id signed with `PROMOTION_UNSUBSCRIBE_SECRET` (HMAC-SHA256, shared by the API and the worker, at least 32 characters), so nothing is stored and none can be made for someone else; it rides in the fragment of `/unsubscribe`, which posts it to `POST /promotions/unsubscribe` (no session, rate limited per address; a token we did not make is `invalid_link`, 422; it locks the account first, as an erasure does, and works while an administrator has the account disabled, so it holds if the account is enabled again; a customer who already stopped them, or whose account is erased, gets 204 all the same). Erasing an account clears the agreement.

### Realtime push (WebSocket)

A Route Handler cannot accept a WebSocket upgrade, so the socket cannot pass through the BFF. The BFF stays the only way to *obtain* access; the socket gets its own small, push-only listener in `cmd/api` (second `http.Server` on `REALTIME_ADDR`, `github.com/coder/websocket`, `/ws` only).

```
browser ── POST /api/v1/realtime/tickets (BFF, signed-in session) ──▶ { ticket, url }
browser ── GET url?ticket=… (WebSocket) ──▶ realtime listener ── redeem ticket, check Origin, per-user cap
Redis boms:events:* ── one pattern subscription per API process ──▶ hub ──▶ sockets on the ticket's channels
socket message ──▶ TanStack Query invalidation ──▶ refetch through the BFF (authorization stays on REST)
```

| Concern | Rule |
|---------|------|
| Channels | every ticket hears its own `boms:events:user:{id}` and `boms:events:public`; staff, baker and manager also hear their role channel. Nothing private travels on a channel a customer shares |
| Lifetime | the socket re-checks its session every `REALTIME_SESSION_CHECK_INTERVAL` and closes with `4001` once it is gone (logout, revocation, token refresh — every refresh rotates the session) or after `REALTIME_MAX_LIFETIME`; `4001` tells the tab to fetch a new ticket at once. A Redis error is tolerated for two checks in a row; the third closes the socket (`1013`) |
| Liveness | ping every `REALTIME_PING_INTERVAL`; each socket has `REALTIME_SEND_BUFFER` queued events and is closed (`1013`) when it falls behind, instead of slowing the hub |
| Browser | one socket per tab, opened by the first `<Slice>LiveUpdates` and closed a second after the last unmounts; reconnect waits grow to 30 s with jitter and are skipped when the tab returns or the network comes back; every (re)connect refetches what the page shows, since events sent meanwhile are gone |
| Bus gaps | the API's pattern subscription is made again whenever it drops (closed on shutdown, a read failing, Redis restarting); events published meanwhile are lost, so every subscription after the first sends each socket once `realtime.resync`, and the page refetches what it shows as on a reconnect |
| Shutdown | the listener stops admitting, open sockets get `1001`, then the bus subscription ends — before the API waits for its outbox deliveries |
| Deploy | browsers reach the listener directly: expose it as `wss://<site>/ws` (edge proxy, TLS), set `REALTIME_PUBLIC_URL` to that URL, `REALTIME_ALLOWED_ORIGINS` to the site origin exactly as browsers send it, `REALTIME_TRUSTED_PROXIES` to the edge so admission meters the real client address, and `BOMS_REALTIME_URL` on the frontend so CSP `connect-src` allows it in development (`wss:` is allowed by scheme). The `?ticket=` query must not be logged by the proxy |

### Fulfillment model (pickup-only — no Address module)

BOMS is a **bakery pickup** flow, not delivery or shipping.

| Topic | Spec (canonical) |
|-------|------------------|
| **Fulfillment** | Customer orders for **in-store / counter pickup** at the bakery. |
| **No Address module** | No `addresses` table, no shipping/delivery address on profile or orders, no geocoding, no carrier integration. **Do not add** unless this document is updated first. |
| **Customer profile** | `customer_profiles`: `display_name`, `phone` (+ account `email` on `users`). Phone is contact info for pickup coordination — **not** a delivery address. |
| **Checkout / orders** | `orders`: `code`, `order_type`, pricing, discount snapshot, `status`, required `pickup_at` at checkout, held to the pickup rules below, line items with `configuration` jsonb — **no** shipping/delivery address fields. |
| **Storefront `BRAND.addressLine`** | Static marketing copy for footer “Visit us” (`constants/brand.ts`) — the **bakery location**, not per-customer data. |
| **Marketing copy** | UI may say “pickup” but must not imply saved delivery addresses or ship-to-door unless a feature is implemented. |

**Pickup rules (the manager's Settings page, `store_settings` + `store_closed_dates`):** opening hours, slot length and capacity, pre-order notice, the counter's instant preparation time, booking window and time to pay live in one settings row (migration defaults: 08:00–18:00, 30-minute slots of 10 orders, 2 h, 20 min, 14 days, 15 min), plus closed days with a reason customers see. Checkout reads them per request — one primary-key row and the closed days inside the window, fetched together — so an edit applies to the next checkout at once; open carts refresh through `settings.updated`. Refusals are specific: `pickup_too_soon`, `pickup_too_far`, `pickup_closed_day`, `pickup_outside_hours`, `pickup_off_slot`, `pickup_slot_full`, `pickup_day_limit`. Closing a day or changing the opening hours is refused while orders the bakery still has to make or hand over — an unpaid one included — are booked for the times it closes (`pickups_stranded`, 409, checked in the change's transaction); `GET /manager/settings/stranded-pickups?closed_date=` or `?opens_at=&closes_at=` lists them (the first 100 and the total; the hours from now to the furthest booking window, the time of day read in the bakery's zone), and `POST /manager/settings/stranded-pickups/cancel` cancels them, each tried once a page at a time, with the reason the manager gives — each refunded in full and its customer emailed it, an unpaid one first checked with PayPal as a customer's cancellation is (`OrderUsecase.CancelForBakery`), one whose payment PayPal is reviewing left and reported; an order moved or handed over since the list was read is left, and each cancellation commits with its audit row (`manager.cancelled_stranded_order`). Every booking — checkout, a customer's or the counter's move, an order the counter takes — holds the settings row (`FOR SHARE`) in its transaction and checks the day is still open and the time in the hours (`HoldPickupRules`), and a closure or new hours take the row for update before counting, so neither can slip past the other. The settings page opens that list when the save meets `pickups_stranded` and saves again once they are cancelled.

**Order type and slots:** categories name their station (`kitchen` makes to order, `counter` sells ready-made) and products their own notice (`lead_time_minutes`). Checkout decides the order type from the locked cart's items: counter items only, collected the day they are ordered, make an **instant** order that waits the counter's preparation time; anything else is a **pre-order** that waits the pre-order notice — either waits the longest notice an item needs (combos count by what they hold). Pickups start on slot marks from opening; checkout holds its slot with a transaction-scoped advisory lock and refuses it once the slot holds as many orders as it takes — every order neither cancelled nor expired whose pickup falls in the slot, so orders booked on an older grid still count; an order the worker would expire — unpaid past its `payment_due_at` and the two-minute grace a capture started in time is given, with no payment PayPal is reviewing — holds nothing, though the worker has yet to run. One customer may hold at most three orders for a bakery day (`order.MaxOrdersPerCustomerPerDay`), so no single account can fill the day's slots; an order the counter takes for an account is the bakery's own call and is not capped. `GET /store/pickup-slots?date=` lists a day's slots marked full, the cart reports what its items need (`fulfillment`), and the picker offers the slots that suit them; `slots.changed` goes out when a checkout fills a slot or an order is cancelled or expires, so it tells no more than the slot list shows. The time zone is fixed (Asia/Ho_Chi_Minh, no DST): the bakery does not move, and every stored hour is read in it.

**Order status (schema v2):** `awaiting_payment` → `confirmed` → `in_production` → `ready` → `fulfilled` | `cancelled`; an order not paid in time becomes `expired`, and one ready but not collected by the close of its pickup day becomes `no_show`. A paid order holding a cake with a reference photo goes to `pending` instead of `confirmed` (`order.PaidStatus`), for staff to review before the kitchen sees it.

| Role | Allowed transitions |
|------|---------------------|
| **Customer** (paying) | `awaiting_payment`→`confirmed` when PayPal takes the money; `awaiting_payment`→`pending` for an order holding a cake with a reference photo |
| **Customer** (changing plans) | `awaiting_payment`\|`pending`\|`confirmed`→`cancelled` (`POST /orders/:id/cancel`); while in those statuses, also a new pickup (`PATCH /orders/:id/pickup`) |
| **System** (worker) | `awaiting_payment`→`expired` once `payment_due_at` has passed; `pending`→`cancelled` (refunded) 24 hours after payment; `ready`→`no_show` once its pickup day has closed; recorded with no actor. It also flags each order still to accept or make when its pickup day closed (`left_open` incident, once) |
| **Staff** | taking an order at the counter or on the phone: created `confirmed`, audited `staff.created_order`; `pending`→`confirmed`\|`cancelled`; `confirmed`\|`in_production`→`cancelled`; `ready`→`fulfilled`\|`cancelled`; `no_show`→`fulfilled` (a customer come late) — a handover takes the customer's pickup code (an online order) or the cash it is paid with (`cash_collected`, an order staff took), a cancellation states a reason (1–200 characters of plain text); and a new pickup for an order not handed over yet (`PATCH /staff/orders/:id/pickup`: pending, confirmed, in production or ready — any free slot ahead within the bakery's days and hours, the kitchen's notice being the counter's call (`PickupPolicy.Moves`); the order keeps its type; audited `staff.moved_pickup`) |
| **Manager** | `ready`\|`no_show`→`fulfilled` for an online order whose customer cannot give the code (`GET /manager/orders/lookup?code=`, `POST /manager/orders/:id/handover` with how the manager checked who collected it, 1–200 characters of plain text, kept in the audit log as `manager.handed_over_without_code`) |
| **Manager (store settings)** | `awaiting_payment`\|`pending`\|`confirmed`\|`in_production`\|`ready`→`cancelled` for the orders a closed day or new hours strand, with the manager's reason (see Pickup rules) |
| **Tickets** (derived) | `confirmed`→`in_production` when the first ticket starts or is made ready; →`ready` when every ticket is ready (an order only the counter makes goes `confirmed`→`ready`) |

**Staff workflow:** counter confirm/cancel, its own part of each order got ready from the pickup schedule, and handoff when `ready` or missed; moving a pickup; an order found by its code or its customer's name or email (`GET /staff/orders?search=`); the orders left open when their day closed listed under Left open (`GET /staff/orders?status=left_open`: pending, confirmed or in production with a pickup before the last closing time) to accept, cancel or move; the kitchen works its own tickets.

**Counter and phone orders, sold out today (4.1.2):** staff take an order at the counter or on the phone (`orders.channel` `counter`|`phone`; `online` for a checkout) for a customer account, found by its exact email, or for a guest without one (`orders.guest_name`, `orders.guest_phone`: a name of 1–100 plain characters and a Vietnam mobile number; `orders.user_id` is then empty, and a check keeps exactly one of the two). `POST /staff/orders` (`Idempotency-Key` required; the same key returns the order it took, unique per staff order) prices the items from the catalog now, as a cart is priced — a custom cake is configured online, so it is refused here — and books the pickup under the checkout's rules and locks (slot capacity; no daily cap — the counter's call). The order starts `confirmed`, its tickets go to the stations, the first status event names the staff member, and its total is due in cash (`payments.provider` `cash`, `created` until the counter takes it; cash is never refunded, as it is taken only with the order). `POST /staff/orders/quote` prices items and says what they ask of the bakery, so the page can offer only the pickups that suit them. A cash order is handed over with `cash_collected` instead of a code, which marks its cash taken in the move's transaction; it has no pickup code (`Order.HasPickupCode`). An account's phone order shows in their orders and sends the received, ready and missed emails with cash copy. Staff mark a product sold out for today (`products.sold_out_on` = the bakery day, or null; audited, `product.sold_out_changed`): no order may be collected that day with it (`pickup_sold_out`, 422), which the checkout, a moved pickup, a counter order and the cart's pickup picker all apply (`Fulfillment.SoldOutOn`, the shared pickup contract); an order that already holds it keeps it, moving within its day included. The storefront marks it, and a combo holding it, "Sold out today" — still orderable for a later day. A mark is only ever made for today, so it lapses by itself.

**Messages about an order (4.6.2):** a customer and the counter write to each other about one of the customer's orders once the bakery has taken it (`domain/order.SeenByStaff` — not while it awaits payment, nor for one cancelled before it was paid; the order response carries `can_message`). A guest's order has no account to write to (`messaging_unavailable`, 422). There is one conversation per order (`conversations.order_id` unique), started by its first message from either side: the insert upserts the row, so two first messages at once share it. A message is 1–2000 characters of plain text that may break across lines (`conversation.NewBody`; `messages_body_check`), trimmed, with `\r\n` stored as `\n`. What each side has not read is counted on the row (`unread_by_customer`, `unread_by_staff`), so the inbox, the nav count and the order list read it without counting messages: a message adds one for the other side and clears the writer's own, as writing means they read what came before; `POST …/messages/read` clears it — a page sends it only while it is on screen, so a tab left in the background does not read for the customer — and only a change raises an event. The counter shares one inbox — a message one staff member reads is read for all. A staff reply assigns the conversation to its writer (`assigned_staff_id`, shown as "Answered by"). Staff resolve a conversation (`closed`, which also reads it) or open it again; any new message opens it again. A thread reads 50 messages a page, newest first, by keyset on `(created_at, id)` before a given message (`?before=<message id>`), shown oldest first. The inbox (`/staff/chat`) lists conversations of open accounts, latest message first, open ones by default, with a 200-character preview of the last message and its unread count; `GET /staff/conversations/counts` gives the open and unread totals the filter and the nav show. There is no search: a term holding an email would sit in the URL and the access logs. The customer's order list shows each order's unread count, and the assistant's launcher the general conversation's (opening on it). A customer who leaves the counter's replies unread for 15 minutes (`conversation.RepliesUnreadEmailAfter`, measured from the conversation's last message on the database clock) is emailed once — "A message from our staff about your order …", linking to its page (staff may have written first), or "Our staff replied to your message", linking to the shop, for the general conversation — and again only after reading them: the worker's `email_unread_replies` marks the conversation (`reply_emailed_at`, guarded on replies still unread) and records `conversation.replies_unread` (audience nobody) in one transaction, 50 a run; reading, or writing, clears the mark. Only an open account with a confirmed address is emailed (`email:reply` in the `email` queue, the conversation read again when it is sent, so replies read meanwhile — even with more since — send nothing). Replies left unread before this shipped are not emailed about: the migration marks those conversations, so their later replies email only once the customer has read.

**Messages about anything else:** a customer also writes to the counter about none of their orders, in their one general conversation (`order_id` null; `conversations.customer_id` names every conversation's customer, and a partial unique index keeps one general conversation each). The customer starts it — from the assistant panel, or when the assistant passes them on — and reads it there (`/conversation/messages`); the counter answers it in the same inbox, marked General instead of an order code (`/staff/chat/customers/:customerId`, `/staff/customers/:id/messages`), with no order beside it. It counts, reads, resolves and opens again as an order's does; its events name the customer instead of an order. A signed-in customer's storefront pages follow it live: `CustomerLiveUpdates` sits in `StorefrontShell` and listens only for a signed-in customer.

**Assistant (4.10.2–4.10.4):** every storefront page offers the assistant in a corner panel — guests and customers; staff roles are not offered it. `POST /assistant/messages` (`GuestOrSession`: no token is a guest, a token must hold a live session; `GuestOrRole(customer)`; rate limited) checks the question (1–500 plain characters), finds the session it continues — a session never changes hands, so one of someone else starts a new one (the read of its last turns is filtered by its owner) — and streams the answer as server-sent events: `session`, `delta` as the model writes, then `answer` (the answer as kept, which replaces the streamed text) or `error` (`assistant_unavailable`, also past the reply timeout; `assistant_busy` when the model is already writing `ASSISTANT_CONCURRENCY` answers for this API process — default 2 — or the caller's previous answer, one at a time for each customer or guest address, refused at once rather than queued behind them, the panel asking to try again in a moment). A question that cannot be asked is refused before the stream, with the usual envelope. The answer comes from a language model asked over the OpenAI-compatible chat API (`adapter/llm`; `ASSISTANT_BASE_URL`, `ASSISTANT_MODEL`, no key: it is the bakery's own model, as the privacy policy says) — by default one served on the same machine by Ollama, so no question leaves it, and in staging/production one on another machine only over https; `reasoning_effort: none` keeps a reasoning model from thinking for longer than `ASSISTANT_REPLY_TIMEOUT` (20 s, below the write timeout and the BFF's 25 s), and the API asks it once at start-up so the first visitor does not wait for it to load. The model answers only through tools the API runs with the caller's rights (`usecase/assistant_tools`): products on sale with their prices and whether they sold out today (a search with no match returns the menu), the opening hours and pickup rules — to anyone; the status and pickup time of one of the signed-in customer's own orders by its code (`GetByCodeForUser`; never the pickup code), and passing them to the counter — to a customer only. Its instructions keep it to facts a tool returned, in English, in three short plain sentences, refusing anything unrelated. A hand-off — one per answer, however often the model calls it — writes the customer's own questions of the session since the last hand-off as their message: on the order named, when it is theirs and the bakery has taken it, or else in their general conversation, where the panel turns to — staff hear of it at once (`message.created`). The reply is cleaned before it is kept (markdown dropped, at most 1000 characters) and withheld when it shows the assistant's workings (tool names or call markup), the panel then offering staff; the stream already holds the workings back (`domain/assistant.ReplyStream`: the last 16 bytes wait until they can no longer become a marker, and it stops at one or past 1000 characters). Three rounds of tools at most; the last round runs only a hand-off. The panel states that answers are written by AI and can be wrong, and "Talk to staff" is always one click away (a guest is asked to sign in). Sessions keep the question and the answer of each turn (`assistant_sessions`, `assistant_messages`); the model reads a session's last ten turns. They are kept 60 days after their last message (`ASSISTANT_RETENTION`, deleted by the worker's prune), exported with the account and deleted when it is erased. The BFF ends the API's work when the visitor leaves (`request.signal`).

**Favorites and wishlist (4.4.5):** a customer keeps products on two lists (`saved_products.list` `favorite`|`wishlist`): favorites they order again, and a wishlist of what they want to try. A heart and a bookmark on every product card and on the product detail toggle a product on each (a guest is sent to sign in); `/customer/saved` shows both lists, latest first, with each product as the catalog shows it. A favorite goes in the cart and stays a favorite; a wishlist product moves to the cart (added, then taken off the list); a custom cake opens its page to be configured. A product the bakery stopped selling is kept but not shown, as the catalog does not show it, and comes back with it; nothing of it changed in the meantime reaches the customer. There is one row per customer, product and list: taking a product off marks the row (`deleted_at`) and saving it again brings the same row back on top, while saving one already on the list leaves it where it is. Only a product on sale can be saved (404 otherwise), and a save is refused once 100 products on sale are on the list (`saved_list_full`, 422; one not shown takes no place) — `PUT` holds the account `FOR UPDATE` while it counts and writes, so two saves at once cannot pass it and one that waited on an erasure finds no account. The export holds every row of the lists, shown or not, taken off or not (`removed_at`); an erasure empties them. Only the engagement report counts them besides, so they raise no events.

**Reviews and feedback (4.7.6, 4.14.4):** a customer reviews a product they picked up: only on a `fulfilled` order of theirs, only a product line's product (a combo is not one of its products), once per product per order (unique `(order_id, product_id)`; a second is `review_exists`, 409; an order not picked up or a product not on it is `review_unavailable`, 422; an order that is not theirs is `not_found`, 404) — a rating of 1–5 stars and an optional comment of up to 1,000 characters of plain text that may break across lines (`domainstore.PlainLines`, as messages). `POST /orders/:id/reviews` is rate limited and holds the account `FOR SHARE` while it writes, as a message does, so an erasure waits for it and one that waited finds no account. Every review is `published` from the moment it is written and the storefront shows the `published` ones: a manager hides one that breaks the rules, or publishes it again (`PATCH /manager/reviews/:id`, status `published`|`hidden`), which is audited (`manager.moderated_review`, the status before and after) and stamps the moderator and the time (a check holds that a `hidden` review names its moderator). Only a verified pickup can write, so a review cannot be faked; nothing waits for a manager (the owner's decision of 2026-11-28 — until then a review started `pending` and showed only once a manager published it). The product page reads `GET /catalog/products/:id/reviews?before=` — 10 published reviews at a time, latest first, by keyset on `(created_at, id)` from the last one shown (a review published or hidden meanwhile never repeats or skips one), with the count and the average to one decimal (null before the first), each review under the short form of the name its author gave (`review.PublicName`: "Mai Tran" reads "Mai T.", null when they gave none) — never an email or the name in full. `/manager/reviews` lists every review (status filter, latest first, with the order code and the name the customer gave) and `/manager/reviews/summary` adds up every review not hidden of a product the bakery keeps: the count, the average, how many gave each rating, and each product's count and average, the lowest first (100 products). A review written or moderated tells managers and the author's other tabs (`review.changed` with the product). The export holds the customer's reviews; an erasure clears their comments and marks them deleted, so they no longer count.

**Order incidents (4.2.3, anomalous transaction monitoring):** `order_incidents` logs what went wrong with an order — its type, the note staff write when they report one, who recorded it (`actor_*`, both empty for the system) and when. The source follows from the type, so it is not stored: the system records ten types in the transaction of what caused them — `bakery_cancelled` (the bakery — staff, or a manager closing a day — cancelling an order it had accepted: confirmed, in production or ready; declining a custom request is not one), `left_open` (an order still to accept or make when its pickup day closed, flagged once by the worker's `flag_left_open`), `ready_late` (the last ticket finishing after the pickup time), `no_show`, `payment_failed` (PayPal refusing a payment, on the return page, the webhook or the expiry check: a declined card (`INSTRUMENT_DECLINED`, `ErrDeclined`) is recorded on the payment as `denied` with no capture, as a refused capture is, so it counts once and paying again starts a new PayPal order; a capture asked for before the buyer approved is no failure and records nothing), `payment_expired`, `refunded` (when the worker's refund, or one PayPal made from its dashboard, is recorded), `refund_failed` (PayPal refusing the worker's refund the fifth time), `payment_reversed` (money PayPal took back on the buyer's dispute) and `payment_anomaly` — and staff report three from the order page (`POST /staff/orders/:id/incidents`, a type of `wrong_items`, `custom_mismatch` or `other` and a note of 1–500 plain characters that may break across lines; rate limited as order writes; an order staff do not see is `not_found`). Each failed or expired payment attempt counts towards a flag on its customer (one order declined and then expired counts twice): the third within 24 hours (`order.PaymentAnomalyWindow`, `PaymentAnomalyThreshold`) records `payment_anomaly` on the order that tipped it, once per window. The flag is one guarded insert after a transaction-scoped advisory lock on the customer, so failures landing together are all counted. A flag only informs: nothing is blocked, a manager looks into it. `/manager/incidents` reads a bakery week (Monday to Sunday, `?week=` its Monday): four numbers (`/manager/incidents/summary` counts each type), the type filter with each type's count, and the incidents, latest first, with the order code and pickup time, the staff member who recorded each (never the customer's details) and, for a bakery cancellation, the reason the customer was given, read from the order's history rather than copied. `incident.recorded` keeps managers' pages live. The export lists each order's incidents; an erasure clears their notes.

**Operations dashboard (4.14.3):** the manager's home (`/manager`) shows where the work stands now (`GET /manager/operations`, aggregates only): the orders still to make or hand over by status (pending, confirmed, in production, ready — whatever their pickup day); each station's tickets of the orders being made or waiting at the counter (queued, in progress, ready); the bakery day's pickups (due, collected, still to collect, not collected — the counter's orders, never one unpaid, expired or cancelled, nor, as on the counter's and the kitchen's lists, one of a closed account); the late orders — still to collect, their pickup slot over, as the counter's pickups mark them (pickup + `slot_minutes` at or before now, the slot length read in the same statement) — the ten waiting longest by code, status and pickup time, with how many in all; and the average production time of the orders that became ready today (the sales report's `ProductionTime` over the bakery day). The five parts are read at once, each over what is open or today rather than the order history (`orders_open_pickup_idx` — the kitchen's queue uses it too — and `order_status_events_ready_created_idx`). Managers now hear what the counter hears about orders — `order.created`, `order.status_changed`, `ticket.changed`, `order.rescheduled`, `order.refunded` go to the manager role whenever they go to staff (`rolesSeeing`) — and the dashboard reads again on each; it also reads again every minute, since an order turns late as time passes and no event says so, keeping it within the 60 seconds 4.14.3 asks. The manager's sidebar shows the live indicator, as the counter's and the kitchen's do.

**Sales reports (4.14.1, 4.14.2):** `/manager/reports` reads the bakery days a manager picks (`GET /manager/reports/sales?from=&to=&group=`: YYYY-MM-DD, `to` no later than today, at most 366 days; `group` day, week from Monday, or month; a day runs midnight to midnight at the bakery, `domainstore.Location`). The money is counted when it moved: a period's orders and sales are the payments taken in it (PayPal at capture, cash at handover), its refunds the payments given back in it, net = sales − refunds — so a period can net below zero — and the average order is the sales over the payments, to the cent. The breakdowns cover the orders kept: paid in the range and not cancelled — the ten best-selling products and combos (units and line totals before any order discount, under their current names), sales by each product's current category with combos as one row, and the discount codes (how many of those orders used one and what came off; the ten codes that took off most, each with its orders). Production time is the average minutes from an order's first ticket started (`in_production`) to `ready`, over the orders that became ready in the range; an order the counter alone got ready in one step was never in production and is not in it. Every period of the range is listed, even an empty one, the first starting on the range's first day. The six parts are read at once (`errgroup`). The page shows the net revenue, orders, average order and production time as a KPI strip; net revenue by period as an SVG bar chart (no chart library; bars below the baseline for a period that gave back more than it took; the table below lists every figure) and a table; then best sellers, categories (with each one's share) and discounts. The periods and the best sellers download as CSV (`saveFile`; RFC 4180, every text cell quoted, one that a spreadsheet would run as a formula kept as text with a leading apostrophe).

**Engagement report (4.3.2, 4.3.3):** `/manager/engagement` measures objective 4.3.1 — the share of registered customers (open customer accounts) using two or more engagement features, against its 60% goal. It reads what the features already record, so nothing new is logged: a review written, a product ever saved as a favorite or to the wishlist (a removed one kept its row for this), a message written to the counter, about an order or not (the questions the assistant passed on, `messages.via_assistant`, are the assistant's, not the customer writing), agreeing to promotion emails now, and a conversation with the assistant still kept (4.3.2's chatbot). `GET /manager/engagement` counts it in one statement — each feature's customers read once as a distinct set, the usage worked out once per customer (a `MATERIALIZED` CTE, so the counts do not repeat it), then how many used none, one, or two or more — and returns those counts with each feature's (aggregates only; no customer is named). The page shows the customers and the three shares as a KPI strip, then each feature's customers and share. A closed account does not count.

**Pickup and handoff (4.6.4):** an order has a 4-digit pickup code from when the bakery accepts it until it is collected (`Status.HasPickupCode`: confirmed, in production, ready, and missed — a missed order is still handed over with it). The code is not stored: it is the first four bytes of HMAC-SHA256(`ORDER_PICKUP_CODE_SECRET`, order id) as a number mod 10000 (`domain/order.PickupCodes`), so a database copy holds no code and nobody can work one out without the key; the API and the worker refuse to start without a key of at least 32 characters. The customer's order (`OrderResponse.pickup_code`, null outside those statuses) and the received, accepted, ready and missed-pickup emails show it; staff and manager APIs never return it. The counter moves `ready`→`fulfilled` (and `no_show`→`fulfilled`) only with the code (`pickup_code`, 4 digits — required on a handover and refused on any other move), compared in constant time; every try takes one place of a Redis window per order (`pickup_code:<order id>`, `RATE_LIMIT_REDIS_PICKUP_CODE_*`) before the comparison, so after ten tries in 24 hours even the right code waits (`pickup_code_locked`, 429, logged at warn with the order and the staff member) and the window fails closed. A day's window, not minutes: an order may wait ready for days, and a short window would refill until the code space was walked. A wrong code is `pickup_code_invalid` (422). `GET /staff/pickups?date=YYYY-MM-DD` lists a bakery day's pickups — every order the bakery took for that day, collected or missed included, but not cancelled or unpaid ones — by time, a page at a time (`page`, `page_size` ≤ 100, the count in `meta.pagination`); `data` is the page with the bakery's slot length (`{slot_minutes, pickups}`), since a pickup is late only once its slot has ended — customers are asked to come during their slot. `/staff/pickups` groups them by time, flags a time with orders still to collect after its slot ended, counts the ready ones, and hands a ready one over. The staff order list leads with orders still to collect, soonest pickup first, then closed ones, latest pickup first.

**Custom cakes (4.4.4, 4.7.4, 4.8.6):** a manager marks a product customizable and gives it options — `product_options`, grouped size, flavor, filling and decoration, each with a label of 1–60 characters of plain text, an added price of $0–$1,000, a place in its group and an "offered" switch, at most 30 per product. An option is never deleted: one the manager leaves out is retired (`deleted_at`), because cart lines name options by id. The product page offers each group the product has; the customer picks one option from each, may add a message of up to 60 characters of plain text and a reference photo, and the line goes in the cart as its own line (`cart_items.configuration` holds the option ids, message and photo; the plain-product unique index covers only unconfigured lines). The server prices it on every read: the product's price plus what each chosen option adds now; a line whose choice no longer fits what the product offers — an option retired or no longer offered, a group added — is unavailable and blocks checkout. Checkout snapshots the line into `order_items.configuration` as bought (options by group, label and added price, message, photo), so later catalog edits never change an order; staff see it on the order and the kitchen on its ticket. A paid order holding a cake with a reference photo waits in `pending` (`OrderHasReferencePhoto`); one built from the options alone is confirmed on payment like any other. Staff accept it (`pending`→`confirmed`) only while its pickup is still ahead and follows the booking rules (`PickupPolicy.Accepts`), the notice its items need counted from when the order was placed — the time it waited for staff is the bakery's to make up — and the booking window from now, which holds a pickup moved since — or reject it with a reason, which refunds it in full. One left waiting 24 hours after payment (`order.ReviewWindow`, from its move to `pending`) is cancelled by the worker every `ORDER_JOB_INTERVAL` (`OrderUsecase.CancelUnreviewed`, up to 50 a run), refunded in full, and its customer emailed the reason (`order.UnreviewedReason`).

**Changing plans:** a customer may cancel an order or move its pickup until the bakery starts making it (`Status.BeforeProduction`: awaiting payment, pending or confirmed). Before an unpaid order is cancelled PayPal is asked about its payment, as before one expires (`PaymentUsecase.settle`): money the shop did not hear of is recorded, which confirms the order, and the cancellation then refunds it; a capture PayPal is still reviewing refuses the cancellation with `payment_under_review` (409) until PayPal decides. The cancellation itself locks the order and moves it from the status it has then. A move follows the checkout rules: the new time must suit what the items need now, on an open day within the booking window and on a slot with room; it takes the slot under the same advisory lock, recomputes the order type, and a move within the same bakery day does not count against the three orders a day. Staff cancel with a reason, stored on the cancelled `order_status_events` row (`reason`, only on that status) and shown to the customer on the order page and in the email. Every way an order is dropped — a cancellation, expiry — goes through one place (`orderTransitions`) in the move's transaction: it cancels the tickets, gives back the discount use when the order had not been started, asks for the refund when the payment was captured, and frees the slot (`slots.changed`). Once production started the discount use stays taken. A missed pickup is not refunded and keeps its discount use. Every `ORDER_JOB_INTERVAL` the worker marks up to 50 ready orders whose pickup day closed as `no_show` (the day closes at the bakery's closing time; `Settings.MissedBefore`).

**Refunds:** a cancelled order with a captured payment is refunded in full. The cancel transaction only marks the payment (`refund_requested_at`); the worker makes the refund every `ORDER_JOB_INTERVAL`, up to 50 at a time (`PaymentUsecase.RefundDue`): `POST /v2/payments/captures/{id}/refund` with `PayPal-Request-Id` = `refund-<capture id>`, so a retry gets the first refund, never a second. A completed or still-clearing refund is recorded (`refunded`, `refund_id`, `refunded_at`) on a payment still captured and asked for, so it is recorded once, and `order.refunded` follows. A capture PayPal reports already refunded (`CAPTURE_FULLY_REFUNDED`, e.g. from the PayPal dashboard) is recorded without a refund id. A refund PayPal refuses stays asked for: the payment counts the refusal (`refund_attempts`), keeps PayPal's answer (`refund_last_error`, at most 500 characters) and waits for its next try (`refund_retry_at`: a minute, doubling with each refusal up to six hours), so the payments behind it are tried meanwhile — the worker takes those due, the longest due first; the fifth refusal records a `refund_failed` incident. Money PayPal gives back on its own — a refund from its dashboard (`PAYMENT.CAPTURE.REFUNDED`) or a reversal on a dispute (`PAYMENT.CAPTURE.REVERSED`) — arrives by webhook, is matched by its capture (the refund's `up` link) and recorded once by its refund id (`payment_refund_notices`), so a notice delivered again changes nothing. When the capture has given back all of the payment (`seller_payable_breakdown.total_refunded_amount`, in one refund or over several) the payment is recorded refunded with `order.refunded` and a `refunded` or `payment_reversed` incident; less leaves it captured and records only the incident. The worker's own refund, notified, changes nothing.

**Payment (PayPal Orders v2, USD, intent CAPTURE, over `net/http`):** checkout places an order `awaiting_payment` that holds its slot and its discount use until `payment_due_at` — the transaction clock plus the admin's time to pay (5–120 min); an order with nothing to pay is confirmed at once. Checkout requires an `Idempotency-Key` (UUID) kept per customer (`orders.checkout_key`, unique with `user_id`), so a retried checkout answers with the order the first attempt placed — also when both run at once, since the second waits on the cart row and finds it emptied. `POST /orders/:id/payment` creates the PayPal order — the order total, `custom_id` = order id, return and cancel URLs on `APP_SITE_URL` — or reuses the one still open, and answers its approve URL; PayPal sends the buyer back to `/orders/:id?paypal=approved`, where the page calls `POST /orders/:id/payment/capture` once. Paying is refused once `payment_due_at` has passed, and an order expires only two minutes after it, so a capture started in time finishes first; it captures with `PayPal-Request-Id` = `capture-<paypal order id>` so a retry gets the first answer, then records the capture and confirms the order in one transaction. PayPal is asked for immediate funding only (no eCheck), so a capture it holds for review (`pending`, the order still awaiting payment) is rare; a declined card lets the buyer approve again with another funding source, and a capture PayPal refuses (`DECLINED` or `FAILED`, recorded `denied`) lets them start again with a new PayPal order. `payments` keeps one row per order (`created` → `pending` → `captured` | `denied`, then `refunded`), every move guarded in SQL, so the return page, the webhook and the worker may report the same capture in any order and it is recorded once. The webhook is the backup for a buyer who never comes back: `CHECKOUT.ORDER.APPROVED` takes the payment the buyer approved although they closed the page before returning, while the order is still payable — when the return page and the notice arrive together they share one capture, the one PayPal finds still running (`PREVIOUS_REQUEST_IN_PROGRESS`) asking again for its answer for a few seconds; the worker is the last: every `ORDER_JOB_INTERVAL` it takes up to 50 orders more than two minutes overdue and asks PayPal about each — money taken confirms the order, a capture under review leaves it waiting, anything else (including a PayPal order PayPal no longer has) expires it (guarded on status and due time), cancels its tickets, frees its slot, gives back its discount use and emails the customer. A capture for an order that closed meanwhile is recorded and refunded like a cancellation (`payment_refund_requested_for_closed_order`). Unpaid and expired orders, and orders their customer cancelled before paying, are the customer's alone: staff lists and order pages, the kitchen's queue and the staff and kitchen channels see an order once it is paid (`Status.VisibleToStaff`; for a cancelled order, `SeenByStaff` asks whether its history reached pending or confirmed, and a cancellation is announced only to those who saw the order before it). A discount code's use is taken at checkout under the code's row lock (`max_uses`), and only then are the customer's own uses counted (`max_uses_per_customer`: their orders neither cancelled nor expired), so two checkouts never take the last use twice.

**Tickets:** production works on `order_tickets`, not on the priced receipt lines. Checkout splits an order into one ticket per station (`order_ticket_items`; a combo arrives as its products, each at its category's station). A kitchen ticket goes `queued` → `in_progress` → `ready` (`/baker/tickets/*`, each step confirmed in the UI); a counter ticket — drinks and items from the case — goes straight to `ready` from the pickup schedule (`/staff/tickets/*`); either is `cancelled` with its order, and moves only once the order is accepted (`confirmed` or `in_production`). Every ticket move locks the order row first (`OrderRepository.LockForUpdate`) and derives the order status in the same transaction (`order.DeriveStatus`): the first ticket started or made ready puts the order `in_production`, the last one ready makes it `ready`, recorded in `order_status_events` as moved by whoever moved the ticket. With the lock taken first, two stations finishing at once make the order ready once. Staff may move a ticket nobody started to the other station — one ticket per station per order, audited. Cancelling an order cancels its tickets in the same transaction. Order details carry the tickets: customers and the kitchen see where each station stands, staff also see what each makes.

**Policies and personal data:** the terms of sale, privacy policy and refund policy are one versioned set (`domain/policy.TermsVersion`, `constants/policies.ts`, both tested against `contracts/terms-version.json`). Registration and checkout send the version the customer ticked and are refused with `terms_not_accepted` (422) unless it is the current one, or the one it replaced (`PreviousTermsVersion`) within an hour of an API first serving the current one (`policy_versions`, written at API start; `PreviousTermsOverlap`), so a page opened just before a change is not refused while one left open longer does not count as agreement; the version and the instant (the transaction clock, like `created_at`) are recorded on `users` and on each `orders` row (`terms_version`, `terms_accepted_at`, both set or neither). `GET /me/export` (session, password changed, rate limited, `Cache-Control: no-store`) returns everything held about the signed-in person: account and profile as `GET /me` shapes them, the version accepted at sign-up, their live sign-in sessions (when, network and browser — never a session's id or token), the changes recorded to the account (`audit_logs` about them; the network and browser only for changes they made themselves), and for a customer their cart, their favorites and wishlist, their reviews, when they agreed to promotions (in the profile), every order with its lines, history, messages (who wrote each, the customer or staff — never the staff member's name), incidents (the type, when, and what staff noted — never who) and payment (provider, status, amount, PayPal's order, capture and refund references and times), their general conversation with the counter (`messages`) and their conversations with the assistant still kept (`assistant_conversations`: each turn from "you" or the assistant). Orders and changes are read 100 at a time by keyset on `(created_at, id)`, so a row written while the export reads never repeats or goes missing, with each order page's lines, histories, messages, incidents and payments read at once. The frontend saves it as a JSON file without dropping any field.

**Confirming an address and resetting a password:** a customer who signs up is unconfirmed (`users.email_verified_at` null); accounts an administrator creates count as confirmed, and every account from before this existed was backfilled as confirmed. Checkout refuses an unconfirmed account with `email_not_verified` (422), and order emails skip one, because order updates go to that address. Both flows use single-use links (`user_tokens`: at most one per user and purpose, SHA-256 of a 256-bit token, expiry on the database clock — 48 h to confirm, 30 min to reset). The link is made by the worker when it sends the email (`usecase/account_email`), from a task holding ids only, so a token never sits in an event, the realtime bus or the queue; it rides in the URL fragment (`/verify-email#token=…`, `/reset-password#token=…`), which a browser never sends to a server, and the page clears it from the address bar. Redeeming deletes the row in the statement that reads it, so a link works once, and a link of a closed account opens nothing; every failure is the same `invalid_link` (422). Registration asks for the confirmation email in its own transaction (`account.verification_requested`, an outbox event with no audience), and `POST /me/email-verification` asks again. `POST /auth/password-reset/request` answers 202 whatever the address, and only an open account gets a link (`account.password_reset_requested`). `POST /auth/password-reset/confirm` sets the password, lifts a required change, confirms the address (the link reached the inbox), records `me.reset_password` and ends every session inside the transaction — if they cannot end, nothing changes and the link still works — then sweeps again after the commit. `POST /auth/verify-email` records `me.verified_email`. Neither link needs a session: they are often opened on another device. `POST /me/email-verification` for an address already confirmed sends nothing and answers `email_already_verified` (409), so the page can say so. A new password of any kind — changed, reset from a link or set by an administrator — and disabling the account delete every link the account was emailed, in the same transaction, so a reset link sent earlier cannot undo the change; each of these takes the link rows before the account row, the order redeeming a link takes them. The emails travel like order emails (below): `service/notification.AccountEmails` enqueues an `email:account` task per event (task id = event id), retried up to 5 times and kept 1 h after sending.

**Erasing an account:** `DELETE /me` is a customer's right to erasure (`usecase/account_erasure`), not a soft delete. It cannot be undone, so it takes the current password again (`{"password"}`; a wrong one is `invalid_credentials`, 401). It is refused with `account_has_open_orders` (422) while any of their orders is neither fulfilled, cancelled, expired nor missed (`no_show`) — the bakery still has to make or hand it over. It locks the cart row and then the account row before that check, the order checkout takes them in: checkout holds the account with `FOR SHARE` while it places an order, so an erasure waits for that order and sees it. A checkout that starts during an erasure waits on the cart and finds it emptied; one with a cart filled after the erasure, or during an admin disable, finds the account closed (`me_not_found`). `PATCH /me` holds the account the same way and records its audit entry in its own transaction, so a profile change never lands on, or outlives the scrub of, an erased account. In one transaction it then empties the cart and their favorites and wishlist, erases their reviews' comments and the reviews with them, withdraws their agreement to promotions, erases every message of their conversations with the counter, about their orders or not (the text cleared and `deleted_at` set — what was written is about them, the counter's replies included) and closes those conversations, deletes their conversations with the assistant, clears what staff noted on their orders' incidents (the incidents stay, as the orders do), takes the reference photo and the cake's message off their order lines (both about them; the options — what was made — stay) and asks the worker to delete their photos from Cloudinary (see Product images and reference photos), clears the profile's name and phone, turns the email into `erased-<id>@erased.invalid` (freeing the address, RFC 2606), makes the password unmatchable, closes the account (`deleted_at` and `erased_at`), records `me.erased_account` (the record commits with the erasure or not at all), deletes its emailed links, and scrubs the audit trail: entries about the account and its profile lose their before/after values and the account's own entries lose their network and browser, while what happened, when and by which role stays. Every session ends after the commit; if that fails, asking again finishes it — for an erased account `DELETE /me` only ends the remaining sessions and answers 204. The row itself stays, so the customer's orders remain anonymous sales records, which accounting law requires. An erased account never comes back: admins see it as Erased with Enable greyed, `Enable` refuses it with `account_erased`, and the restore query ignores it. Staff accounts are closed by an administrator, not erased by their holder.

**Order code and history:** every order carries `CH-YYMMDD-NNN` — the bakery day it was placed and its number that day. Checkout takes the number from `order_day_counters` with an upsert inside its transaction, on the bakery day of the transaction clock (the instant `created_at` records); the counter row stays locked until commit, so numbers are unique and gap-free per day. `order_status_events` records each status an order enters, when, and who moved it (actor id and role — neither when the system expired an unpaid order or marked a missed pickup; a staff cancellation also its reason), written in the transaction that makes the move — checkout writes the first entry; payment, staff transitions, ticket moves and expiry the rest. Order details return it as `timeline` (customers: status, time and a cancellation's reason; staff: also the actor role, null for the system); the kitchen gets the code only. Customers filter their history by `status` and by the bakery days orders were placed on (`from`, `to`, both inclusive).

---

### Shared contracts (`contracts/`)

Rules enforced on **both** sides are held to one fixture at the repo root, owned
by neither side:

```
contracts/
├── README.md                    # what belongs here, how to add a case
└── vietnam-phone-cases.json     # Vietnam mobile rule — accepted, stored, rejected, displayed
```

`backend/internal/shared/utils/phone_test.go` and
`frontend/src/lib/validation/phone.test.ts` read the same file, and both CI
workflows watch `contracts/**`, so a change to one implementation that the other
does not follow fails the build. Cases go in the fixture, never in either test.

A fixture belongs here only when Go and TypeScript both enforce the rule and must
agree exactly. A rule that lives on one side stays with that side; codes mirrored
across the boundary (`apperrors` → `ApiErrorCode`) are covered by
`internal/shared/errors/contract_test.go` instead.

---

## 7. Verification gates

```bash
# Backend
cd backend
go vet ./...
go test ./...           # all green
go build ./...          # all packages compile
golangci-lint run --timeout=4m
make sqlc-check         # generated code in sync (CI)

# Frontend
cd frontend
pnpm typecheck          # tsc --noEmit
pnpm lint
pnpm test               # Vitest — validate-next, role-routes, …
pnpm build              # production build
```

CI must run backend tests + frontend typecheck, lint, test, and build. Production deploys block on failure.

### Production guardrails (enforced in code + CI)

| Area | Backend | Frontend |
|------|---------|----------|
| **Security** | `RequireRole` per route; `X-Internal-Secret`; soft-delete filters; session revoke on role/disable (a role change and disabling also raise `session_version`; a failed Redis sweep is logged and the change stands); an admin cannot disable a customer with an order still to make or hand over (`account_has_open_orders`, checked with the account locked) | `proxy.ts` strips spoofed headers; `validateNext` / `validateNextForRole`; HttpOnly refresh; access token in memory only |
| **Performance** | Pagination caps in usecase; `ParseQueryInt32`; `GET /me` no Redis; Locals session meta | 25s fetch timeout; one refresh at a time across tabs; `cache: no-store` on API |
| **Clean boundaries** | Handler → usecase → port; `mapRepoError` / `writeMapUsecaseError` | `lib/` never imports `features/`; Zod at API boundary; one gate = one role |
| **Contracts** | `apperrors` codes | `ApiErrorCode` + shared `newPasswordZodString` |

---

## 8. Architectural constraints (DO NOT violate)

1. **No domain → infra imports.** Domain is pure; infra wires it.
2. **No deep feature imports.** Cross-feature uses the slice's `index.ts`.
3. **No business logic in `app/`.** Pages route only; components live in features.
4. **No raw SQL outside `adapter/repository/postgres/sql/`.** Use sqlc.
5. **No env reads outside `internal/config` (BE) or `lib/env.ts` (FE).**
6. **No untyped API responses.** Zod parse at the FE boundary; struct binding + validator on BE.
7. **One file = one component (FE).** Helpers go in `helpers.ts` next to consumers.
8. **One namespace per role.** No mixed URL prefixes (e.g. `/dashboard/*` + `/admin/*`).
9. **No Address module.** Pickup-only fulfillment — no customer delivery/shipping addresses on profile or orders (see §6 Fulfillment model).

---

## 9. Open extensions (foundation present, not wired)

| Hook | Status | Next step |
|------|--------|-----------|
| Server actions | DAL ready | wire mutations from RSC pages |
| Pickup time | `orders.pickup_at` (required at checkout) | still **no** delivery addresses |

Adding a feature SHOULD follow this spec; deviations require updating this document.

---

## 10. Deployment (containers)

One server runs Docker Engine with five containers (`deploy/compose.yaml`); only the proxy is published.

| Container | Image | Role |
|-----------|-------|------|
| proxy | `caddy:2.11-alpine` + `deploy/Caddyfile` | TLS (Caddy issues and renews the certificate for `SITE_ADDRESS`); `/ws` to the API's realtime listener, everything else to the web app; overwrites `X-Real-IP` with the visitor's address, which the BFF reads first (`lib/server/client-ip.ts`) |
| web | `frontend/Dockerfile` (Next.js `output: "standalone"`, Node 26, non-root) | storefront, dashboards and the BFF; `NEXT_PUBLIC_*` are build arguments because they are inlined into the browser bundle; `BOMS_BACKEND_URL` is `http://api:8080` |
| api | `backend/Dockerfile` (static binaries on distroless, non-root) | REST on 8080 and the realtime listener on 8081, both reachable only inside the network; `REALTIME_TRUSTED_PROXIES` names the proxy's fixed address (172.30.0.2), outside the range Docker gives the other containers |
| worker | same image, entrypoint `/app/worker` | outbox sweeper, order jobs, email and promotion queues |
| redis | `redis:8-alpine` | append-only file on a volume and `maxmemory-policy noeviction` (see Order emails) |

PostgreSQL is Neon (TLS from the API and the worker) and the language model is the bakery's Ollama over HTTPS; neither runs in a container. The server keeps `deploy/backend.env` and `deploy/web.env` (ignored by git), made from the two `.env.example` files with `APP_ENV=production`; `config.Validate` refuses a production start without TLS settings, secure cookies, live PayPal and the other guards of §4. Migrations are applied before a release from an operator machine with Atlas (`atlas migrate apply`), not by a container.
