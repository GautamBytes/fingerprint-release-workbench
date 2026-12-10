# Fingerprint Release Workbench — Demo Recording Runbook

An **independent Fingerprint-inspired local prototype** running strictly locally on React, TypeScript, Node.js, and SQLite WAL against the shared synthetic storefront **Northstar Goods** (`northstar-goods.local`).

---

## 1. Setup & Clean Reset

From the repository root:

```bash
npm run build
rm -f /tmp/fp-demo-recording.sqlite3 /tmp/fp-demo-recording.sqlite3-wal /tmp/fp-demo-recording.sqlite3-shm
HOST=127.0.0.1 PORT=4310 FP_WORKBENCH_DB=/tmp/fp-demo-recording.sqlite3 node dist/server/server/index.js
```

Open `http://127.0.0.1:4310` at `1440×900` (100% zoom). Between takes, click **Reset Demo** in the top-right bar or run:

```bash
curl -s -X POST http://127.0.0.1:4310/api/reset > /dev/null
```

---

## 2. Three-Beat Walkthrough (Exact Clicks & Expected Outcomes)

### Beat 1 · Fraud Score Release Review *(Tab 1 — Lead Demo)*

*Framing:* Fingerprint already ships specialized fraud models (such as Payment Fraud and Account Takeover); this demo proposes the release-review layer on top of them — frozen cohorts, reproducible release decisions, and append-only late outcome corrections.

1. **Opening view (`rev_pf_held_01` — Payment Fraud):**
   - **Expected:** Top scorecard shows candidate `fs-pf-v2.4` looks better overall (`Fraud Detection 75.0% → 100.0%`, `Overall Legit Challenged 13.8% → 10.8%`), yet **Verdict: HELD** with two blockers:
     - `ios_app_mobile`: legit challenge spikes `5.0% (1/20) → 25.0% (5/20)` (`+20.0pp`).
     - `desktop_web_eu_new_checkout`: only `8/20 (40.0%)` confirmed outcomes (`10 pending · 2 unknown`, kept strictly separate from confirmed legitimate).
2. **Click `Inspect 5 Linked Events`** on the iOS mobile blocker:
   - **Expected:** Drill-down opens showing the exact 5 confirmed-legitimate iOS events challenged by `fs-pf-v2.4` (`scores 76–88`).
3. **Click `Approve for Promotion`** on Payment Fraud:
   - **Expected:** Red banner displays `[409 RELEASE_HELD] Cannot approve fs-pf-v2.4 (payment_fraud) for promotion: 2 release blocker(s) active. Review remains HELD.`
4. **In `Simulated Outcome Feed · Demo Controls Only`, click `Append Reversed Dispute (ev_pf_003: Fraud → Legit)` then click `Reproduce & Verify Snapshot` on `rev_pf_held_01`:**
   - **Expected:** Original frozen snapshot reproduces with exact SHA-256 hash match (`Reproduced · Exact Hash Match`). Clicking **`Create New Frozen Payment Review (Cutoff 2026-12-09)`** creates a new review reflecting both reversed disputes (`18` fraud / `67` legit vs original `20` / `65`).
5. **Click `Account Takeover (rev_ato_pass_01)` → click `Approve for Promotion`:**
   - **Expected:** Separate ATO review records approval cleanly (`Verdict: APPROVED FOR PROMOTION`, button updates to **`Approved for Promotion`**, green banner **`Approved for Promotion:`** persisted in SQLite) while Payment Fraud remains independently `HELD`.

---

### Beat 2 · SDK Upgrade Readiness (`v3 → v4`) *(Tab 2)*

1. **Click tab `2 SDK Upgrade Readiness`:**
   - **Expected:** Selected adapter starts on `Broken v4 (Legacy Consumer)` (`Verdict: Not Run`).
2. **Click `1. Run v3 Baseline Checkout`:**
   - **Expected:** Browser invokes local `FingerprintJS.load()` → `/api/mock-fp/v3/identify` (lean browser `get()` response) → checkout `HTTP 200` → downstream Server API v3 payload correlates in review queue (`CORRELATED`, verdict `Baseline Only`).
3. **Click `2. Run v4 Candidate Checkout (Broken)`:**
   - **Expected:** Checkout still returns **`HTTP 200`** and the downstream Server API v4 / webhook payload preserves checkout metadata under top-level `tags` and visitor ID at `identification.visitor_id` (with no duplicate top-level `visitor_id`), **yet** the v3-only review queue consumer fails correlation (`CORRELATION FAILED`, `null (lost)` event ID) because it reads legacy `products.identification.data.requestId / visitorId / linkedId / tag`. Overall verdict flips to **`Upgrade Blocked`**, and the 3-pane trace inspector separates **1. Browser Agent `get()` Response** (top-level `visitor_id`), **2. Downstream Server API / Webhook** (`identification.visitor_id`), and **3. Review Queue Consumer Parse Result**.
4. **Click `Switch to Corrected v4 Adapter`:**
   - **Expected:** Overall verdict immediately clears to **`Needs Rerun`** (keeping the earlier blocked run visible as `Historical Only` evidence).
5. **Click `3. Run Mixed v3 + v4 Traffic (2 Checkouts)`:**
   - **Expected:** Browser runs both a v3 checkout and a corrected v4 checkout. Both rows appear **`CORRELATED`** in the SQLite review queue with full `checkoutSessionId` and `cartTotalUsd`, and the verdict for the selected adapter flips to **`Upgrade Ready`**. *(Optional check: switching back to `Adapter: v4 Broken (Legacy Consumer)` immediately clears the green badge back to amber **`Needs Rerun`** rather than keeping the stale pass.)*

---

### Beat 3 · Agent Action Receipts *(Tab 3)*

1. **Click tab `3 Agent Action Receipts`:**
   - **Expected:** Merchant review screen displays all three evidence cards together: **1. Synthetic Agent Identity** (`VERIFIED_AI_AGENT`), **2. Signed Customer Approval** (`NONE SIGNED`), and **3. Merchant Decision & Order** (`0 ORDERS CREATED`). Cart total is `$288.00 USD`.
2. **Click `Customer: Approve Cart (Sign Ed25519)`:**
   - **Expected:** Issues `appr_ap2_001` (`Ed25519 Valid`, `ACTIVE`, bound to `$288.00 USD` and exact cart hash).
3. **In `Simulated Storefront Mutators · Demo Controls Only`, click `Mutate Cart: Bump Camera Price (+$30)` → click `Agent: Submit Checkout`:**
   - **Expected:** Returns `[HTTP 409] REAPPROVAL REQUIRED CART MUTATED`, displays exact cart diff table (`$249.00 → $279.00`, `$288.00 USD → $318.00 USD`), and keeps **`Persisted Orders: 0`**.
4. **Click `Advance Simulated Clock (+15 min → Expire)` → click `Agent: Submit Checkout`:**
   - **Expected:** Returns `[HTTP 403] BLOCKED APPROVAL EXPIRED`, **`Persisted Orders: 0`**.
5. **Click `Customer: Re-Approve Current Cart (Ed25519)` → click `Revoke Approval` → click `Agent: Submit Checkout`:**
   - **Expected:** Returns `[HTTP 403] BLOCKED APPROVAL REVOKED`, **`Persisted Orders: 0`**.
6. **Click `Customer: Re-Approve Current Cart (Ed25519)` → click `Submit 2 Concurrent Retries (Atomic Test)`:**
   - **Expected:** Fires two simultaneous `POST /api/agent-receipts/checkout` requests. Both return `HTTP 200` resolving to the **exact same `orderId`**, `Persisted Orders: 1`, and the **Persisted Order** card and **Merchant Decision Receipts** log show `APPROVED ORDER CREATED` + `IDEMPOTENT REPLAY SAME ORDER`.

---

## 3. Clean Up After Recording

Stop the server (`Ctrl+C`) and remove the disposable SQLite database:

```bash
rm -f /tmp/fp-demo-recording.sqlite3 /tmp/fp-demo-recording.sqlite3-wal /tmp/fp-demo-recording.sqlite3-shm
```
