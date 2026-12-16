# Fingerprint Release Workbench *(Independent Local Prototype)*

[Watch the 3:03 demo](https://drive.google.com/file/d/1qMFoG0PZ7i5kwj5UPfrzJcbZ2Ez3G6Kr/view)

An **independent, strictly local prototype** inspired by [Fingerprint](https://fingerprint.com/) demonstrating three end-to-end fraud & developer-experience workflows on top of one shared synthetic storefront (**Northstar Goods**, `northstar-goods.local`).

> **Scope & Independence:** This application is an independent portfolio prototype built with React, TypeScript, Node.js, and SQLite WAL. It is **not** affiliated with Fingerprint and makes **zero** live Fingerprint API calls, real browser/device data collection, payment network calls, or external requests.

---

## Architecture

- **Frontend (`src/client`):** React 19 + TypeScript + Vite with locally bundled `@fontsource/inter` and `@fontsource/jetbrains-mono` fonts. Includes a real local browser SDK adapter (`src/client/sdk/fingerprintAdapter.ts`) that drives the v3/v4 migration rehearsal against the local server.
- **Backend (`src/server`):** Node.js + Express 5 + built-in `node:sqlite` (`DatabaseSync`) configured with `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, `PRAGMA busy_timeout = 5000`, and `BEGIN IMMEDIATE` atomic transactions.
- **Persistence:** Local SQLite WAL database (`data/fingerprint-workbench.sqlite3` by default, or override with `FP_WORKBENCH_DB=/path/to/disposable.sqlite3`).

### The Three Workflows

1. **Fraud Score Release Review (`src/server/fraudEngine.ts`, `FraudScoreReviewView.tsx`)**
   - Fingerprint already ships specialized fraud models (such as Payment Fraud and Account Takeover); this workbench proposes the **release-review layer** on top of them: frozen cohorts, reproducible release decisions, separate per-model release gates (**Payment Fraud** `fs-pf-v2.1 → fs-pf-v2.4` at threshold `70` and **Account Takeover** `fs-ato-v1.8 → fs-ato-v2.0` at threshold `65`), and late outcome corrections.
   - Freezes event IDs, `outcome_cutoff`, `max_outcome_seq`, model versions, thresholds, and release criteria under a deterministic SHA-256 `snapshotHash` so a second reviewer can reproduce any decision bit-for-bit.
   - Keeps `PENDING` and `UNKNOWN` outcomes strictly separate from `CONFIRMED_LEGITIMATE` denominators.
   - Models reversed disputes as **append-only outcome corrections** (`fs_outcome_events.supersedes_seq`), allowing new reviews to reflect reversals without altering earlier frozen snapshots.
2. **SDK Upgrade Readiness — JS Agent v3 → v4 (`src/client/sdk/fingerprintAdapter.ts`, `SdkUpgradeReadinessView.tsx`)**
   - Drives a real browser through `FingerprintJS.load()` (v3) vs `Fingerprint.start()` (v4), distinguishing the lean browser `get()` response (`requestId`/`visitorId` in v3, top-level `event_id`/`visitor_id` in v4) from the downstream Server API / webhook payload (`products.identification.data.*` in v3 vs `event_id`, `linked_id`, `tags`, and nested `identification.visitor_id` in v4, without duplicating a top-level `visitor_id`).
   - Follows Fingerprint’s v4 JS Agent docs: deprecated singular `tag` is still accepted and returned on Server API / webhook payloads under `tags` (with `tags` taking precedence if both are sent).
   - Demonstrates the signature downstream failure: checkout returns `HTTP 200` and checkout metadata is present on the v4 Server API / webhook event, yet a legacy v3-only review queue consumer fails correlation because it reads `products.identification.data.requestId / visitorId / linkedId / tag`.
   - Scopes readiness strictly to the currently selected adapter (`Needs Rerun` on adapter change, `In Progress` while running, `Upgrade Ready` only after a completed rehearsal for the selected adapter) and includes a repeatable transactional SQLite startup migration for prior-schema databases.
3. **Agent Action Receipts — AP2-Informed Local PoC (`src/server/agentCrypto.ts`, `AgentReceiptsView.tsx`)**
   - Combines three distinct pieces of evidence on one merchant review screen: synthetic Fingerprint-style agent identity (`VERIFIED_AI_AGENT`), customer’s local **Ed25519-signed approval** bound to agent, merchant, exact canonical cart hash, total, currency (`USD`), expiry, and single checkout, plus the merchant’s persisted decision receipt.
   - Blocks mutated carts (showing exact item/price/total diff), expired approvals, revoked approvals, and forged signatures with **zero orders created**.
   - Executes two concurrent checkout retries (`Promise.all`) inside atomic `BEGIN IMMEDIATE` transactions so both resolve to the exact same `orderId` with strictly **1 order** persisted in SQLite.

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Seed or reset the deterministic local SQLite WAL database
npm run reset

# 3. Verify typecheck, automated test suite, and production build
npm run typecheck
npm test
npm run build

# 4. Run the local production server (disposable DB path supported via FP_WORKBENCH_DB)
HOST=127.0.0.1 PORT=4310 FP_WORKBENCH_DB=/tmp/fp-workbench-demo.sqlite3 npm start
```

Open `http://127.0.0.1:4310` in a desktop or mobile browser. Use **Reset Demo** in the top-right bar (or `POST /api/reset` / `npm run reset`) to return to the clean opening state at any time.

---

## What the Fixtures Simulate & Mock-Specific Fields

- **Fraud Score Fixtures (`src/server/seedData.ts`):** 160 deterministic synthetic Northstar Goods events (100 Payment Fraud across 4 cohorts + 60 Account Takeover across 3 cohorts) with deterministic model scores, Smart Signal indicators (`vpn`, `tampering`, `incognito`, `suspectScore`, `deviceAgeDays`, `velocity24h`), an immature EU cohort (`40.0%` confirmed outcomes), an iOS mobile regression cohort (`5.0% → 25.0%` legit challenged), and a post-cutoff reversed dispute (`ev_pf_031`).
- **SDK v3/v4 Fixtures (`src/server/db.ts`, `src/client/sdk/fingerprintAdapter.ts`):** Derived from Fingerprint’s public JS Agent `get()` docs, Server API v3-to-v4 migration guide, and Server API Get Event reference (`requestId → event_id`, `visitorId → identification.visitor_id` on Server API v4 while browser `get()` returns top-level `visitor_id`, `linkedId → linked_id`, deprecated `tag` still preserved on Server API / webhook payloads under `tags`). Two mock-only diagnostic fields are explicitly prefixed with `_mock`:
  - `_mockApiVersion`: `"v3" | "v4"` (identifies which local mock endpoint produced the payload)
  - `_mockDeprecationNotes`: `string[]` (non-blocking notice when deprecated singular `tag` is passed to v4 `get()`)
- **Agent Action Receipts (`src/server/agentCrypto.ts`):** Independent local proof of concept informed by the Agent Payments Protocol (AP2). Uses a locally generated Ed25519 keypair stored in SQLite `app_state`, a simulated merchant clock (`agent_clock_iso`) for deterministic expiry testing, and zero external identity or payment rails.

---

## Public Sources Referenced

- Fingerprint Fraud Score: https://fingerprint.com/blog/introducing-fraud-score/
- Fingerprint Q3 2026 Product Updates (shipped specialized Fraud Score models): https://fingerprint.com/blog/q3-2026-product-updates/
- Smarter SDK Update Notifications Roadmap: https://roadmap.fingerprint.com/c/212-smarter-sdk-update-notifications
- JS Agent `get()` `tag` deprecation reference: https://docs.fingerprint.com/reference/js-agent-get-function#tag-deprecated
- Server API v3-to-v4 Migration Guide: https://docs.fingerprint.com/reference/migrating-from-server-api-v3-to-v4
- Server API v4 Get Event reference: https://docs.fingerprint.com/reference/server-api-get-event
- AI Agent Detection Smart Signal: https://fingerprint.com/smart-signals-explorer/signals/ai-agent-detection/
- Agent Payments Protocol (AP2) Specification: https://github.com/google-agentic-commerce/AP2/blob/main/docs/ap2/specification.md

---

## Verification and screenshots

- Local verification steps: [`docs/local-verification.md`](docs/local-verification.md)
- Local signature screenshots (captured against the production build): `docs/screenshots/`
