# BOMS — Bakery Ordering and Management System

BOMS gives a pickup-only bakery one traceable order workflow, shared by five roles: Customer, Staff, Baker, Manager and Admin. The storefront brand is **Choux**.

An order placed online, at the counter or by phone enters one record. A custom cake is captured once, as structured choices with a message and a reference photo. Every order is classified as a pre-order or an instant order, split into a ticket for each preparation station, and declared ready only when its last ticket is. Customers pay through PayPal, follow their order in real time and can ask a storefront assistant about products and orders.

> **Status.** Built as a final-year university project for one partner bakery. Payments run in the PayPal sandbox, and the system has not been deployed publicly.

## Roles

Each role has its own URL namespace, and every API route group is guarded by one role.

| Role | Area | Main functions |
|---|---|---|
| Guest | `/`, `/products` | Browse and search the catalog, read reviews and policies, ask the assistant, register |
| Customer | `/cart`, `/orders`, `/customer` | Cart and checkout with a pickup time, custom cakes, discount codes, PayPal payment, order tracking, messages, reviews, saved products, download or erasure of personal data |
| Staff | `/staff` | Counter and phone orders, order list, pickups and handover, messages with customers, product availability |
| Baker | `/baker` | Production queue ordered by pickup time, progress of each ticket |
| Manager | `/manager` | Categories, products, combos, discount codes, promotions, review moderation, sales and engagement reports, incidents, store settings |
| Admin | `/admin` | Accounts and roles, operations dashboard |

## Architecture

```
Browser ──HTTPS──▶ Next.js 16 (pages + BFF) ──/api/v1/*──▶ Go API (Fiber, hexagonal)
   │                                                        ├─ PostgreSQL (Atlas + sqlc)
   │                                                        ├─ Redis (sessions, rate limits, event bus)
   │                                                        ├─ Asynq worker (outbox, order jobs, email)
   │                                                        └─ PayPal, Cloudinary, language model
   └──WebSocket (ticket-admitted, push-only)──▶ Realtime listener on its own port
```

- **One entry for the browser.** All traffic to `/api/v1/*` goes through the Next.js BFF, which adds a shared secret. The API's only public surfaces are `/health`, `/ready` and the realtime listener.
- **Hexagonal back end.** Domain rules import no framework; use cases depend on ports; adapters implement them (PostgreSQL, Redis, PayPal, email, Cloudinary, language model, realtime).
- **Rules enforced where concurrency could break them.** Locks, conditional updates and idempotent payment requests, with a transactional outbox so that a committed change is never lost before it is published.
- **One contract.** JSON is `snake_case`, responses share one envelope, and error codes are stable and defined once per side. Fixtures in `contracts/` are read by both test suites.

`ARCHITECTURE.md` is the specification of record.

## Technology

| Layer | Technology |
|---|---|
| Back end | Go 1.27, Fiber v3, pgx v5, sqlc, Atlas, Asynq, zap |
| Front end | Next.js 16 (App Router), React 19, TypeScript 6, Tailwind CSS 4, TanStack Query 5, Zustand 5, Zod 4 |
| Data | PostgreSQL (Neon), Redis 8 |
| Integrations | PayPal Orders v2, Cloudinary, SMTP, a language model behind an OpenAI-compatible endpoint (Ollama) |
| Testing | Go tests with Testcontainers, Vitest |
| Delivery | GitHub Actions, Docker Compose, Caddy |

## Repository layout

```
backend/          Go API and worker
  cmd/            api, worker, seed, genkey
  internal/       domain, port, usecase, adapter, handler, middleware, config
  db/schema.hcl   Declarative schema (source of truth)
  migrations/     Versioned SQL migrations
frontend/         Next.js web app and BFF
  src/app/        Routes, one group per role
  src/features/   Feature slices
  src/lib/        Shared client, validation and server helpers
contracts/        Fixtures for rules that both sides implement
deploy/           Production containers: compose.yaml and Caddyfile
.github/          Continuous integration workflows
ARCHITECTURE.md   Specification of record
```

## Getting started

### Prerequisites

- Go 1.27.4, Node 26 or later, and pnpm 12
- Docker, for Redis and Mailpit
- [Atlas](https://atlasgo.io) CLI, for migrations
- A PostgreSQL database; the project uses [Neon](https://neon.tech)
- For the full feature set: a PayPal sandbox app, a Cloudinary account, and Ollama with the model named in `backend/.env.example`

### Back end

```bash
cd backend
cp .env.example .env    # set POSTGRES_URL and the secrets the file describes
make docker-up          # Redis on 6379, Mailpit on 1025 (inbox at http://localhost:8025)
make atlas-apply        # apply the migrations; export POSTGRES_URL in the shell first
make seed               # demo catalog, idempotent
make run                # API on http://127.0.0.1:8080, realtime listener on 8081
make run-worker         # in a second terminal: outbox, order jobs and email
```

`make help` lists every target; `make dev` runs the API with hot reload through Air. In development the API creates the admin account set by `SEED_DEV_ADMIN_*` when it starts; the other roles are created through registration or by the Admin.

### Front end

```bash
cd frontend
cp .env.example .env    # INTERNAL_PROXY_SECRET must match HTTP_INTERNAL_SECRET
pnpm install
pnpm dev                # http://localhost:3000
```

Never commit a `.env` file.

## Quality gates

```bash
# backend/
go vet ./...
go test ./... -count=1
go build ./...
golangci-lint run --timeout=4m
make sqlc-check         # generated queries are in sync

# frontend/
pnpm typecheck
pnpm lint
pnpm check:design
pnpm test
pnpm build              # not while `pnpm dev` is running: both write to .next
```

Continuous integration runs the same gates on every push that changes the paths a workflow watches.

| Workflow | Checks |
|---|---|
| Backend CI | Module integrity, sqlc vet and drift, `go vet`, golangci-lint, tests with the race detector, build, govulncheck |
| Backend Atlas | Validity of the migrations and their agreement with `db/schema.hcl` |
| Frontend CI | Type check, lint, design tokens, unit tests, production build, dependency audit |
| CodeQL | Static analysis of Go and TypeScript |

## Database changes

The schema is declared in `backend/db/schema.hcl`. A change is made there, turned into a versioned migration with `make atlas-diff NAME=<name>`, mirrored for sqlc, and checked with `make sqlc-check`. A migration that has been committed or applied is never edited; a new one is added.

## Deployment

`deploy/compose.yaml` runs five containers on one server: a Caddy proxy that terminates TLS, the web app, the API, the worker and Redis. Only the proxy is published. PostgreSQL and the language model run outside the containers.

```bash
docker compose -f deploy/compose.yaml up -d --build
```

The server keeps `deploy/backend.env` and `deploy/web.env`, made from the two `.env.example` files with `APP_ENV=production`, and exports `SITE_ADDRESS`. Migrations are applied with Atlas before a release. See `ARCHITECTURE.md`, section 10.

## Conventions

- Commits follow [Conventional Commits](https://www.conventionalcommits.org): `<type>(<scope>): <subject>`.
- `main` is the default branch.
- Code, comments, logs and interface text are in English.
- Soft delete only: every read filters `deleted_at IS NULL`.
