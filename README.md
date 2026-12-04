# Trust Drive

A mobile-first used-car marketplace and vehicle acquisition platform for India: sellers submit cars,
Trust Drive inspects them, and each car is routed to the right channel (direct purchase, dealer auction,
owner listing or trade marketplace).

> **Status: Phases 0–6 implemented**: all four routes. Foundations, seller intake, inspection & QC,
> valuation → routing → direct purchase → stock with a double-entry ledger, the retail marketplace
> (certified listings, test drives, reservations with payments, sale and delivery), dealer auctions
> (dealer onboarding, sealed bids, seller acceptance, commission), owner listings and the dealer trade
> marketplace. Phase 7 (insight) adds management reports, the accountant's export and inspector
> auto-assignment; the remaining scale items wait for their triggers (ADR 0007). Launch readiness (containers,
> monitoring, hardening, backups with a restore drill, auction load test) is in place: see **docs/runbook.md**.
> The notification centre and invoices (inbox, channel preferences, credit control) are described in ADR 0009;
> inspection integrity (fraud) checks in ADR 0010; automated payouts through RazorpayX in ADR 0011;
> RTO transfer tracking, registration (VAHAN) lookup, buyer add-ons and saved searches with price alerts in ADRs 0012–0015. Roadmap:
> [docs/architecture/10-roadmap-risks-decisions.md](docs/architecture/10-roadmap-risks-decisions.md).

## What works today

| Area | Implemented |
|---|---|
| **Auth** | Phone OTP (hashed codes, attempt limits, resend cooldown, per-IP caps), opaque hashed sessions (httpOnly cookie on web, bearer on mobile), idle timeouts for back-office, logout / logout-all, **TOTP MFA** required for admin/finance/pricing/super-admin roles |
| **Authorization** | Roles + scopes (global / city / hub / organisation) enforced in the API; privileged-role grants need super-admin; no self-escalation; staff deactivation revokes sessions instantly |
| **Platform** | Transactional outbox + worker, append-only audit log and status history (DB grants + triggers), state-machine engine with optimistic locking, `Idempotency-Key` support, keyset pagination, standard error envelope with request ids |
| **Media** | Direct-to-storage uploads (presigned PUT), size + SHA-256 verification, idempotent upload slots, private/restricted access with signed download URLs and access logging; local dev storage or S3/Cloudflare R2 |
| **Seller intake (Phase 1)** | Sell-your-car flow, vehicle de-duplication by registration (race-safe), one open case per vehicle (DB-enforced), linking repeat submissions + ownership-conflict flag, ops task queue, WhatsApp notification via outbox |
| **Back office** | Seller-lead list/filters, lead detail with history, assign / qualify / reject / close / mark-duplicate, task list; staff, role and device approval APIs |
| **Inspection & QC (Phase 2)** | Versioned checklist templates (26 items, 23 photo shots), evaluation job scheduling and assignment, offline sync API (per-device mutation ids, job device lease, last-write-wins, quarantine of late data), photo uploads that can finish after submission, completeness rules, QC queue with review lease, four-eyes rule, targeted reshoots, QC adjustments, rejection → reinspection job, immutable versioned reports with scores and red flags, case → *evaluated* |
| **Valuation & routing (Phase 3)** | Vehicle details; valuation from a retail estimate plus refurbishment computed from the inspection (QC adjustments included); versioned routing rules with eligibility + reasons; admin route decision (override needs a reason) |
| **Direct purchase (Phase 3)** | Offers with approval above the maximum price or ₹15 L (approver ≠ creator), validity window and automatic expiry; seller accepts with a step-up OTP bound to that offer, rejects or counters; purchase order with document checklist (verifier ≠ uploader, lender NOC when there is a loan), payouts to seller and lender, handover → stock unit, ownership transfer, case completed; cancellation reverses the ledger |
| **Finance (Phase 3)** | Double-entry, append-only ledger (DB-enforced balance and immutability, reversals only); expenses and payouts with maker-checker; vehicle P&L; refurbishment capitalised into the car's cost. **No GST lines yet**: pending a chartered accountant's confirmation (decision D2) |
| **Marketplace (Phase 4)** | Certification inspection of stock; listings (photos copied to a public bucket, plates check, price history, withdraw); one sales channel per car (DB lock); public search with filters/sort, car page with gallery, EMI, inspection report; wishlist, enquiries; hub test drives with DB-enforced no double booking |
| **Reservations & payments (Phase 4)** | ₹10,000 refundable deposit with a 30-minute hold and one live reservation per car; Razorpay (Orders, Checkout signature, signed webhooks with replay protection) or a simulated gateway in development; reconciliation + hold expiry job; automatic refund of late or cancelled payments |
| **Sale (Phase 4)** | Sale order from a paid reservation, balance by bank transfer (finance, unique UTR), delivery → revenue, cost of sale, ownership to the buyer, listing and stock sold, channel lock released |
| **Dealers (Phase 5)** | Self-service dealer application with KYC documents, staff verification (not the uploader), activation with organisation-scoped roles, members, security deposit and amounts owed derived from the ledger, strikes and automatic suspension |
| **Dealer auctions (Phase 5)** | Route 2 for seller cars and disposal of Trust Drive stock: sealed bids checked against the database clock, one current bid per dealer, invitations frozen at scheduling, no dealer ever sees another's bid, seller accepts the top bid with an OTP (dealer stays anonymous), winner confirms or defaults (penalty, next bidder), completion moves ownership and posts the buyer's premium; scheduled job runs the clock |
| **Owner listings (Phase 6)** | Route 3: public listing sold by the owner; seller accepts the listing agreement (fee, 30 days, buyer pays the owner) with an OTP before publishing; buyers ask questions and book test drives (no deposits through Trust Drive); owner sale with transfer form → ownership to the buyer and a 2% success fee in the ledger; expiry and renewal |
| **Trade marketplace (Phase 6)** | Route 4: fixed-price catalogue visible only to verified dealers, for seller cars (e.g. after an auction with no sale) and our aged stock; "buy now" with an OTP, first confirmed dealer wins; completion posts the premium (and revenue/cost of sale for our stock); dealer default → penalty, strike, car back on sale |
| **Vehicle history (Phase 6)** | One timeline per car across every route: leads, inspections, route decisions, auctions, listings, purchases, sales and owners |
| **Reports & export (Phase 7)** | Funnel, route outcomes, income and contribution from the ledger, sales by channel, auction health, stock ageing, dealer performance, predicted vs actual margin per car; trial balance and journal CSV for the chartered accountant |
| **Inspector auto-assignment (Phase 7)** | Least-loaded free inspector in the job's city, respecting daily caps and a 30-minute travel buffer, with the reason each other inspector was skipped |
| **Launch readiness** | Production images (API/worker/migrate, web standalone) built in CI; JSON logs with request ids; Prometheus `/metrics` and a System health page; security headers and CSP; per-IP rate limits; production refuses unsafe config; backups with an automated restore drill and integrity checks; 50-dealer auction load test |
| **Inspection integrity** | Fraud checks on every inspection: photos hashed on the server and compared with every earlier inspection (identical files, same picture of another car, one picture used for several shots), odometer rollback against verified history, plate and chassis mismatches, photos taken before the visit or far from the check-in; critical flags block QC approval until a QC lead clears them with a reason (audited); inspector integrity page |
| **Payouts (RazorpayX)** | Payee bank accounts encrypted at rest (last four digits shown), checked by a ₹1 penny drop with a match against the payee's name; people change their own account with an OTP and money waits 24 h after a change; the person who entered bank details cannot send money to them; one-click IMPS/RTGS payouts with an idempotency key per attempt; paid, failed and returned payouts from signed webhooks or reconciliation post to the ledger (with fees); simulated provider in development |
| **RTO transfers** | Every change of owner is tracked until the new RC: 30-day deadline, who files it (Trust Drive, dealer, buyer), document checklist with four-eyes checks (NOC and Form 35 for cars with a loan), filing, send-back and new RC; dealers and buyers send proof; overdue reminders; old and new owners told when the RC changes names |
| **Registration lookup** | RTO record for every new lead (simulated register in development, off in production until a licensed provider is chosen): fills missing details; theft, blacklist, suspended registration or chassis mismatch stop offers, auctions and listings until an admin accepts them |
| **Buyer add-ons** | Extended warranty, roadside assistance and service packs: catalog with eligibility by car age and km, chosen on the reservation, included in the balance, certificates and cover dates at delivery, revenue to 4300 and partner cost as a payable |
| **Saved searches & price alerts** | Buyers save a search and hear about new matching cars; wishlisters and searches hear about price drops; at most five alerts a day |
| **Notifications** | In-app inbox for everyone (bell with unread count, categories, mark read) fed from outbox events across every route; WhatsApp or SMS by each person's choice; deadlines, confirmations and overdue payments always also by SMS; idempotent per event |
| **Invoices** | Issued with the receivable: dealer buyer's premium, stock sold to dealers, owner success fee; receipts allocated oldest-due first; finance records payments per invoice; overdue invoices block bidding and buying until paid; daily reminders; printable statement (GST lines pending decision D2) |
| **Web** | Next.js mobile-first site in the Trust Drive brand (green / black / white): home, buy (search), car page, reservation checkout, login + MFA, sell, account (reservations, test drives, wishlist); dealer portal (apply, auctions, sealed bidding, confirm win, trade catalogue with buy now), seller auction decision and listing agreement, "sold by owner" car pages; back office: leads (all four routes), inspection scheduling, jobs board, QC queue and review, stock, listings (owner sale, trade handover, renew), test drives, sales, auctions, dealers, vehicle history, reports, finance (with exports), system health |
| **Inspector app** | Expo: OTP login, device approval, jobs list, guided in-app camera, checklist, tyres, offline SQLite store with mutation + photo upload queue (see `apps/inspector/README.md`; type-checked and bundled, **not yet run on a device**) |
| **Tests** | 97 API integration tests against real PostgreSQL + 72 domain unit tests (RTO transfer workflow and dealer proof, registration blocks and admin acceptance, add-ons in the balance and ledger, saved-search and price-drop alerts with the daily cap, payouts: four eyes on bank details, ledger and fees, failure and retry, reversal, webhook signatures and replays, OTP-protected account changes, photo reuse across inspections, odometer rollback, approval blocked until a QC lead clears critical flags, invoice issue, allocation and credit control, notification preferences and inbox, 50-dealer bid load test, metrics, production config refusal, auto-assignment, report ↔ ledger agreement, CSV safety, owner agreement and sale, listing expiry, auction no-sale → trade sale with one history, trade buy race, sealed-bid privacy, late bids, concurrent bids, winner default, commission, concurrency, idempotency, permissions, append-only enforcement, MFA replay, uploads, offline sync, QC loop, offer expiry, four-eyes rules, ledger balance and reversal, slot clashes, reservation races, webhook signatures and replays, late-payment refunds, full sale P&L) |

### Brand

Colours come from the Trust Drive logo (green `#1f9d3a`, black `#111111`, white). Put the official logo
file at `apps/web/public/brand/trust-drive-logo.png`; until it exists the site shows a matching text wordmark.

## Repository layout

```
apps/api          NestJS modular monolith (REST /v1) + worker; SQL migrations in src/db/migrations
apps/web          Next.js customer site + back office (proxies /v1 to the API)
apps/inspector    Expo (React Native) inspector app, installed separately
packages/domain   State machines, money, normalisation, roles & permissions (shared)
packages/contracts Zod request schemas + response types (shared)
tools/db          Local PostgreSQL 16 via embedded-postgres
docs/             Architecture (start at docs/architecture/README.md) and ADRs
```

## Running locally

Requirements: **Node.js ≥ 22.12** and **pnpm 11** (`npm i -g pnpm`). No Docker needed.

```bash
pnpm install
pnpm db:setup            # creates .env with random local secrets + a PostgreSQL 16 cluster in ~/.trust-drive/pg16
pnpm db:start            # keep this terminal open (Ctrl+C stops the database)
```

In a second terminal:

```bash
pnpm run build:packages
pnpm db:migrate
pnpm db:seed-staff -- --phone 9000000001 --name "Ops Admin" --role admin   # first back-office user
pnpm dev:api             # http://localhost:4000 (API docs: http://localhost:4000/docs)
pnpm dev:worker          # outbox + notifications
pnpm dev:web             # http://localhost:3000
```

In development the OTP is shown on the login screen (`OTP_DEV_ECHO=true`) and SMS/WhatsApp messages
are printed to the API/worker console. Admins are asked to set up an authenticator app on first sign-in.

**One-person back office:** set `SINGLE_OPERATOR_MODE=true` in `.env` (and restart the API) when the admin is the
only back-office employee. The admin then does every step (QC, valuation, route, offers, purchase orders, payments)
and may approve their own offers, document checks, expenses and payouts; with a team, leave it `false` so a second
person checks each of those. The admin adds and removes inspectors under **Team** and approves their phones under
**Devices**; customers need no setup (anyone who signs in with a phone number is one). Each seller lead shows its
**Next step**.

**Try the inspection flow without a phone:** create an inspector
(`pnpm db:seed-staff -- --phone 9000000003 --name "Demo Inspector" --role inspector`), schedule an inspection
from a qualified lead in the back office and assign that inspector, then run the simulator, which plays the
inspector app (login, photos, checklist, submit):

```bash
pnpm --filter @trust-drive/api run simulate:inspection -- --phone 9000000003 --minor brakes
```

The inspection then appears in **Back office → QC queue**.

**Try the marketplace:** put a demo car straight into stock (development only), then certify and list it from
the back office:

```bash
pnpm --filter @trust-drive/api run seed:demo-stock -- --reg KA03NB7316 --year 2022 --model creta
```

Back office → **Stock → Certify**, assign the inspector under **Inspections**, run the simulator above, approve
in **QC**, then **Stock → Create listing** → choose photos → **Publish**. The car appears under **Buy**; reserve
it and pay with the test gateway (`PAYMENT_PROVIDER=simulated`, no real money). Then **Sales → Start sale**;
a user with the `finance` role records the balance, and ops marks it delivered.

**Try dealer auctions:** sign in with a new number and open **/dealer** to apply (upload any PDFs as the KYC
documents). In the back office, **Dealers** → verify the documents → **Activate**; a `finance` user records the
₹25,000 deposit. Then **Stock → Dealer auction** (or choose *dealer auction* as the route on a seller lead),
**Schedule**, and bid from the dealer portal. Bidding closes on the clock (the worker must be running); accept
the top bid (ops for our stock, the seller in their account for their car), the dealer confirms, and ops completes
the handover.

**Try owner and trade listings:** on a seller lead, choose **Owner lists it** (or **Trade marketplace**) as the route
and create the listing. For an owner listing, the seller accepts the agreement under **Account → My car listings**
before you publish. Stock that is ready can also go straight to **Stock → Trade marketplace**. Dealers buy from the
**Trade marketplace** section of **/dealer**. Every car's full timeline is under **Vehicle history**.

### Operations

```bash
pnpm db:verify           # integrity checks on the database (ledger, invariants, migrations)
pnpm db:schema-doc       # regenerate docs/db-schema.html (searchable view of every table, key and index)
pnpm db:backup           # pg_dump backup + SHA-256 (needs PostgreSQL 16 client tools / PG_BIN)
pnpm db:restore-drill    # backup → restore into a scratch DB → verify → drop
```

Deploying, monitoring, alerts and the launch checklist: [docs/runbook.md](docs/runbook.md).

### Tests

```bash
pnpm db:start            # in another terminal, if not running
pnpm test                # domain unit tests + API integration tests (rebuilds the trust_drive_test database)
pnpm typecheck
```

## Security notes

- `.env` holds local secrets and is git-ignored; production secrets belong in the hosting provider's secret manager.
- `OTP_DEV_ECHO`, `SMS_DRIVER=console` and `STORAGE_DRIVER=local` are rejected when `NODE_ENV=production`.
- The API connects as the restricted `td_app` role; migrations run as the schema owner.

## Architecture

Start with [docs/architecture/README.md](docs/architecture/README.md) (executive summary, review and document map).
Implementation deviations are recorded in [docs/adr](docs/adr/).
