import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { FingerprintWorkbenchStore } from "../src/server/db.js";
import type {
  AgentWorkbenchPayload,
  FraudScoreEventRow,
  FraudScoreReviewRecord,
  FraudScoreWorkbenchPayload,
  MockFpV3BrowserGetResponse,
  MockFpV4BrowserGetResponse,
  ReproducibilityCheckResult,
  SdkReadinessPayload
} from "../src/shared/types.js";

describe("Fingerprint Release Workbench — End-to-End Acceptance Suite", () => {
  let tmpDir: string;
  let dbPath: string;
  let store: FingerprintWorkbenchStore;
  let server: Server;
  let baseUrl: string;

  async function reqJson<T>(urlPath: string, init?: RequestInit): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {})
      }
    });
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-workbench-test-"));
    dbPath = path.join(tmpDir, "test.sqlite3");
    store = new FingerprintWorkbenchStore(dbPath);
    const app = createApp(store);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  beforeEach(() => {
    store.resetDemo();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------------
  // WORKFLOW 1: Fraud Score Release Review
  // ---------------------------------------------------------------------------

  it("1. Fraud Score Release Review: candidate improves overall yet Payment Fraud is HELD for iOS mobile challenge breach and EU immature outcomes (pending/unknown excluded from legit)", async () => {
    const { status, data } = await reqJson<FraudScoreWorkbenchPayload>("/api/fraud-reviews");
    expect(status).toBe(200);
    expect(data.reviews).toHaveLength(2);

    const pf = data.reviews.find((r) => r.reviewId === "rev_pf_held_01")!;
    expect(pf.useCase).toBe("payment_fraud");
    expect(pf.verdict).toBe("HELD");

    // Candidate looks better overall
    expect(pf.summary.candidateFraudDetectionPct!).toBeGreaterThan(
      pf.summary.currentFraudDetectionPct!
    );
    expect(pf.summary.candidateLegitChallengePct!).toBeLessThan(
      pf.summary.currentLegitChallengePct!
    );

    // Pending + Unknown are strictly excluded from confirmed legitimate count
    expect(pf.summary.pendingCount).toBe(13);
    expect(pf.summary.unknownCount).toBe(2);
    expect(
      pf.summary.confirmedFraudCount +
        pf.summary.confirmedLegitCount +
        pf.summary.pendingCount +
        pf.summary.unknownCount
    ).toBe(pf.summary.totalEvents);

    // Cohort 1: iOS mobile breaches legit challenge limit (5.0% -> 25.0%)
    const ios = pf.summary.cohorts.find((c) => c.cohort === "ios_app_mobile")!;
    expect(ios.status).toBe("BREACH_LEGIT_CHALLENGE");
    expect(ios.currentLegitChallengePct).toBe(5.0);
    expect(ios.candidateLegitChallengePct).toBe(25.0);
    expect(ios.linkedEventIds).toHaveLength(5);

    // Cohort 2: EU checkout has insufficient mature outcomes (8/20 = 40.0% < 75%)
    const eu = pf.summary.cohorts.find((c) => c.cohort === "desktop_web_eu_new_checkout")!;
    expect(eu.status).toBe("INSUFFICIENT_MATURITY");
    expect(eu.outcomeCoveragePct).toBe(40.0);
    expect(eu.pendingCount).toBe(10);
    expect(eu.unknownCount).toBe(2);
    expect(eu.linkedEventIds).toHaveLength(12);

    // Drill-down returns exact linked events for the mobile blocker
    const drill = await reqJson<{ events: FraudScoreEventRow[] }>(
      `/api/fraud-reviews/rev_pf_held_01/events?eventIds=${ios.linkedEventIds.join(",")}`
    );
    expect(drill.status).toBe(200);
    expect(drill.data.events).toHaveLength(5);
    expect(drill.data.events.every((e) => e.effectiveOutcome === "CONFIRMED_LEGITIMATE")).toBe(true);
    expect(drill.data.events.every((e) => e.candidateChallenged)).toBe(true);
  });

  it("2. Fraud Score Release Review: blocks approving a HELD review with 409 and allows independent approval of the passing Account Takeover review", async () => {
    const blocked = await reqJson<{ error: string }>("/api/fraud-reviews/rev_pf_held_01/approve", {
      method: "POST",
      body: JSON.stringify({ reviewerName: "Reviewer A" })
    });
    expect(blocked.status).toBe(409);
    expect(blocked.data.error).toBe("RELEASE_HELD");
    expect(store.getDbVerificationCounts().approvedFraudReviews).toBe(0);

    // Account Takeover review passes independently
    const verify = await reqJson<ReproducibilityCheckResult>(
      "/api/fraud-reviews/rev_ato_pass_01/verify",
      { method: "POST" }
    );
    expect(verify.status).toBe(200);
    expect(verify.data.exactMatch).toBe(true);
    expect(verify.data.recomputedVerdict).toBe("READY_FOR_APPROVAL");

    const approved = await reqJson<{ review: FraudScoreReviewRecord }>(
      "/api/fraud-reviews/rev_ato_pass_01/approve",
      {
        method: "POST",
        body: JSON.stringify({ reviewerName: "Elena Vance" })
      }
    );
    expect(approved.status).toBe(200);
    expect(approved.data.review.verdict).toBe("APPROVED");
    expect(approved.data.review.approvedBy).toBe("Elena Vance");
    expect(store.getDbVerificationCounts().approvedFraudReviews).toBe(1);

    // Payment Fraud remains independently HELD
    const after = await reqJson<FraudScoreWorkbenchPayload>("/api/fraud-reviews");
    expect(after.data.reviews.find((r) => r.reviewId === "rev_pf_held_01")!.verdict).toBe("HELD");
  });

  it("3. Fraud Score Release Review: append-only reversed dispute updates a new review while original frozen review remains bit-for-bit reproducible", async () => {
    const beforeVerify = await reqJson<ReproducibilityCheckResult>(
      "/api/fraud-reviews/rev_pf_held_01/verify",
      { method: "POST" }
    );
    const originalHash = beforeVerify.data.storedSnapshotHash;
    const beforePf = store.getFraudReviewById("rev_pf_held_01")!;
    expect(beforePf.summary.confirmedFraudCount).toBe(20);
    expect(beforePf.summary.confirmedLegitCount).toBe(65);

    // Append a live dispute reversal (ev_pf_003: CONFIRMED_FRAUD -> CONFIRMED_LEGITIMATE)
    const corr = await reqJson("/api/fraud-outcomes/correction", {
      method: "POST",
      body: JSON.stringify({
        eventId: "ev_pf_003",
        outcomeStatus: "CONFIRMED_LEGITIMATE",
        reason: "Representment won with carrier proof of delivery.",
        recordedAt: "2026-12-07T14:20:00Z"
      })
    });
    expect(corr.status).toBe(200);

    // Original frozen review MUST still reproduce with identical hash & denominators
    const afterVerify = await reqJson<ReproducibilityCheckResult>(
      "/api/fraud-reviews/rev_pf_held_01/verify",
      { method: "POST" }
    );
    expect(afterVerify.data.exactMatch).toBe(true);
    expect(afterVerify.data.recomputedSnapshotHash).toBe(originalHash);

    // New review with Dec 9 cutoff sees BOTH reversals (seeded ev_pf_031 + live ev_pf_003)
    const created = await reqJson<{ review: FraudScoreReviewRecord }>("/api/fraud-reviews", {
      method: "POST",
      body: JSON.stringify({
        useCase: "payment_fraud",
        candidateThreshold: 70,
        outcomeCutoff: "2026-12-09T00:00:00Z"
      })
    });
    expect(created.status).toBe(200);
    expect(created.data.review.summary.confirmedFraudCount).toBe(18);
    expect(created.data.review.summary.confirmedLegitCount).toBe(67);
    expect(created.data.review.snapshotHash).not.toBe(originalHash);
  });

  // ---------------------------------------------------------------------------
  // WORKFLOW 2: SDK Upgrade Readiness (v3 -> v4)
  // ---------------------------------------------------------------------------

  it("4. SDK Upgrade Readiness: v4 preserves deprecated singular `tag` on Server API/webhook while browser `get()` stays lean; broken v3-only consumer still fails correlation even when metadata is present", async () => {
    // 1. Run v3 baseline
    const runV3 = await reqJson<{ runId: string; readiness: SdkReadinessPayload }>(
      "/api/sdk-readiness/runs",
      {
        method: "POST",
        body: JSON.stringify({ trafficProfile: "v3_baseline", v4AdapterMode: "v4_broken" })
      }
    );
    expect(runV3.data.readiness.overallVerdict).toBe("IN_PROGRESS");

    const fpV3 = await reqJson<MockFpV3BrowserGetResponse>("/api/mock-fp/v3/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_maya_lin_01",
        tag: { checkoutSessionId: "chk_v3_1001", cartTotalUsd: 288, merchantFlow: "checkout" }
      })
    });
    expect(fpV3.data.requestId).toBeTruthy();
    // Browser `get()` response is distinct from Server API payload
    expect("tag" in fpV3.data).toBe(false);

    const chkV3 = await reqJson<{
      checkoutHttpStatus: number;
      queueItem: { correlationStatus: string; consumerCheckoutSessionId: string };
      readiness: SdkReadinessPayload;
    }>("/api/storefront/sdk-checkout", {
      method: "POST",
      body: JSON.stringify({
        runId: runV3.data.runId,
        journeyLabel: "v3 Baseline",
        adapterMode: "v3_baseline",
        checkoutSessionId: "chk_v3_1001",
        expectedCartTotalUsd: 288,
        fpRawResponse: fpV3.data
      })
    });
    expect(chkV3.status).toBe(200);
    expect(chkV3.data.queueItem.correlationStatus).toBe("CORRELATED");
    expect(chkV3.data.queueItem.consumerCheckoutSessionId).toBe("chk_v3_1001");
    expect(chkV3.data.readiness.overallVerdict).toBe("BASELINE_ONLY");

    // 2. Run v4 broken consumer with deprecated singular `tag` -> v4 MUST preserve it on Server API / webhook under `tags`!
    const runV4Bad = await reqJson<{ runId: string }>("/api/sdk-readiness/runs", {
      method: "POST",
      body: JSON.stringify({ trafficProfile: "v4_candidate", v4AdapterMode: "v4_broken" })
    });
    const fpV4DeprecatedTag = await reqJson<MockFpV4BrowserGetResponse>("/api/mock-fp/v4/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_maya_lin_01",
        tag: { checkoutSessionId: "chk_v4_2002", cartTotalUsd: 288 }
      })
    });
    expect(fpV4DeprecatedTag.data.event_id).toBeTruthy();
    expect("tags" in fpV4DeprecatedTag.data).toBe(false);
    expect(fpV4DeprecatedTag.data._mockDeprecationNotes?.length).toBeGreaterThan(0);

    // Verify Server API v4 / webhook payload PRESERVES deprecated `tag` metadata under `tags`
    const serverV4 = await reqJson<{
      event_id: string;
      tags: { checkoutSessionId: string; cartTotalUsd: number } | null;
    }>(`/api/mock-fp/v4/events/${encodeURIComponent(fpV4DeprecatedTag.data.event_id)}`);
    expect(serverV4.status).toBe(200);
    expect(serverV4.data.tags?.checkoutSessionId).toBe("chk_v4_2002");
    expect(serverV4.data.tags?.cartTotalUsd).toBe(288);

    // Even when metadata IS present on Server API v4, checkout returns HTTP 200 while v3-only consumer fails correlation!
    const chkV4Bad = await reqJson<{
      checkoutHttpStatus: number;
      queueItem: {
        correlationStatus: string;
        discrepancies: Array<{ code: string }>;
        fpServerPayload: { tags?: { checkoutSessionId?: string } };
      };
      readiness: SdkReadinessPayload;
    }>("/api/storefront/sdk-checkout", {
      method: "POST",
      body: JSON.stringify({
        runId: runV4Bad.data.runId,
        journeyLabel: "v4 Broken (Legacy Consumer)",
        adapterMode: "v4_broken",
        checkoutSessionId: "chk_v4_2002",
        expectedCartTotalUsd: 288,
        fpRawResponse: fpV4DeprecatedTag.data
      })
    });
    expect(chkV4Bad.status).toBe(200);
    expect(chkV4Bad.data.queueItem.fpServerPayload.tags?.checkoutSessionId).toBe("chk_v4_2002");
    expect(chkV4Bad.data.queueItem.correlationStatus).toBe("CORRELATION_FAILED");
    const codes = chkV4Bad.data.queueItem.discrepancies.map((d) => d.code);
    expect(codes).toContain("MISSING_EVENT_ID_MAPPING");
    expect(codes).toContain("MISSING_TAGS_PATH_MAPPING");
    expect(chkV4Bad.data.readiness.overallVerdict).toBe("UPGRADE_BLOCKED");

    // Also prove v4 `tags` takes precedence over deprecated `tag` and STILL fails v3-only consumer!
    const fpV4Both = await reqJson<MockFpV4BrowserGetResponse>("/api/mock-fp/v4/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_maya_lin_01",
        tag: { checkoutSessionId: "old_tag", cartTotalUsd: 1 },
        tags: { checkoutSessionId: "chk_v4_2003", cartTotalUsd: 350 }
      })
    });
    const serverV4Both = await reqJson<{ tags: { checkoutSessionId: string; cartTotalUsd: number } }>(
      `/api/mock-fp/v4/events/${encodeURIComponent(fpV4Both.data.event_id)}`
    );
    expect(serverV4Both.data.tags).toEqual({ checkoutSessionId: "chk_v4_2003", cartTotalUsd: 350 });
  });

  it("5. SDK Upgrade Readiness (Regression): verdict scopes strictly to selected adapter — mixed pass -> switch to broken -> NEEDS_RERUN -> IN_PROGRESS -> fresh rerun -> UPGRADE_BLOCKED -> corrected rerun -> UPGRADE_READY", async () => {
    // 1. Run corrected mixed v3 + v4 traffic -> UPGRADE_READY
    const runMixOk = await reqJson<{ runId: string; readiness: SdkReadinessPayload }>(
      "/api/sdk-readiness/runs",
      {
        method: "POST",
        body: JSON.stringify({ trafficProfile: "mixed_rollout", v4AdapterMode: "v4_corrected" })
      }
    );
    expect(runMixOk.data.readiness.overallVerdict).toBe("IN_PROGRESS");

    const fpV3 = await reqJson<MockFpV3BrowserGetResponse>("/api/mock-fp/v3/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_maya_lin_01",
        tag: { checkoutSessionId: "chk_mix_v3", cartTotalUsd: 249 }
      })
    });
    const afterV3Only = await reqJson<{ readiness: SdkReadinessPayload }>(
      "/api/storefront/sdk-checkout",
      {
        method: "POST",
        body: JSON.stringify({
          runId: runMixOk.data.runId,
          journeyLabel: "Mixed v3",
          adapterMode: "v3_baseline",
          checkoutSessionId: "chk_mix_v3",
          expectedCartTotalUsd: 249,
          fpRawResponse: fpV3.data
        })
      }
    );
    // Still waiting for v4 leg of mixed rollout -> must NOT be UPGRADE_READY yet
    expect(afterV3Only.data.readiness.overallVerdict).toBe("IN_PROGRESS");

    const fpV4 = await reqJson<MockFpV4BrowserGetResponse>("/api/mock-fp/v4/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_alex_chen_02",
        tags: { checkoutSessionId: "chk_mix_v4", cartTotalUsd: 318 }
      })
    });
    const chkV4 = await reqJson<{
      queueItem: { correlationStatus: string; consumerCheckoutSessionId: string; consumerCartTotalUsd: number };
      readiness: SdkReadinessPayload;
    }>("/api/storefront/sdk-checkout", {
      method: "POST",
      body: JSON.stringify({
        runId: runMixOk.data.runId,
        journeyLabel: "Mixed v4 Corrected",
        adapterMode: "v4_corrected",
        checkoutSessionId: "chk_mix_v4",
        expectedCartTotalUsd: 318,
        fpRawResponse: fpV4.data
      })
    });
    expect(chkV4.status).toBe(200);
    expect(chkV4.data.queueItem.correlationStatus).toBe("CORRELATED");
    expect(chkV4.data.queueItem.consumerCheckoutSessionId).toBe("chk_mix_v4");
    expect(chkV4.data.queueItem.consumerCartTotalUsd).toBe(318);
    expect(chkV4.data.readiness.overallVerdict).toBe("UPGRADE_READY");

    // 2. Switch selected adapter to v4_broken -> stale UPGRADE_READY MUST clear to NEEDS_RERUN while preserving historicalRun!
    const switchedToBroken = await reqJson<SdkReadinessPayload>("/api/sdk-readiness/adapter-mode", {
      method: "POST",
      body: JSON.stringify({ mode: "v4_broken" })
    });
    expect(switchedToBroken.status).toBe(200);
    expect(switchedToBroken.data.activeV4AdapterMode).toBe("v4_broken");
    expect(switchedToBroken.data.overallVerdict).toBe("NEEDS_RERUN");
    expect(switchedToBroken.data.historicalRun?.runId).toBe(runMixOk.data.runId);
    expect(switchedToBroken.data.historicalRun?.verdict).toBe("UPGRADE_READY");

    // 3. Start a new run for v4_broken -> MUST show IN_PROGRESS (never old pass)
    const runBroken = await reqJson<{ runId: string; readiness: SdkReadinessPayload }>(
      "/api/sdk-readiness/runs",
      {
        method: "POST",
        body: JSON.stringify({ trafficProfile: "v4_candidate", v4AdapterMode: "v4_broken" })
      }
    );
    expect(runBroken.data.readiness.overallVerdict).toBe("IN_PROGRESS");

    // Complete v4_broken run -> UPGRADE_BLOCKED
    const fpV4Broken = await reqJson<MockFpV4BrowserGetResponse>("/api/mock-fp/v4/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_alex_chen_02",
        tags: { checkoutSessionId: "chk_broken_after_switch", cartTotalUsd: 318 }
      })
    });
    const afterBroken = await reqJson<{ readiness: SdkReadinessPayload }>(
      "/api/storefront/sdk-checkout",
      {
        method: "POST",
        body: JSON.stringify({
          runId: runBroken.data.runId,
          journeyLabel: "v4 Broken After Switch",
          adapterMode: "v4_broken",
          checkoutSessionId: "chk_broken_after_switch",
          expectedCartTotalUsd: 318,
          fpRawResponse: fpV4Broken.data
        })
      }
    );
    expect(afterBroken.data.readiness.overallVerdict).toBe("UPGRADE_BLOCKED");

    // 4. Switch back to v4_corrected -> MUST show NEEDS_RERUN (requiring fresh rehearsal for selected adapter!)
    const switchedBack = await reqJson<SdkReadinessPayload>("/api/sdk-readiness/adapter-mode", {
      method: "POST",
      body: JSON.stringify({ mode: "v4_corrected" })
    });
    expect(switchedBack.data.overallVerdict).toBe("NEEDS_RERUN");
    expect(switchedBack.data.historicalRun?.verdict).toBe("UPGRADE_BLOCKED");

    // 5. Fresh rerun on v4_corrected -> UPGRADE_READY
    const runFreshOk = await reqJson<{ runId: string }>("/api/sdk-readiness/runs", {
      method: "POST",
      body: JSON.stringify({ trafficProfile: "v4_candidate", v4AdapterMode: "v4_corrected" })
    });
    const fpV4Fresh = await reqJson<MockFpV4BrowserGetResponse>("/api/mock-fp/v4/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_alex_chen_02",
        tags: { checkoutSessionId: "chk_fresh_ok", cartTotalUsd: 299 }
      })
    });
    const afterFreshOk = await reqJson<{ readiness: SdkReadinessPayload }>(
      "/api/storefront/sdk-checkout",
      {
        method: "POST",
        body: JSON.stringify({
          runId: runFreshOk.data.runId,
          journeyLabel: "Fresh v4 Corrected",
          adapterMode: "v4_corrected",
          checkoutSessionId: "chk_fresh_ok",
          expectedCartTotalUsd: 299,
          fpRawResponse: fpV4Fresh.data
        })
      }
    );
    expect(afterFreshOk.data.readiness.overallVerdict).toBe("UPGRADE_READY");
  });

  // ---------------------------------------------------------------------------
  // WORKFLOW 3: Agent Action Receipts (AP2-Informed Local Proof of Concept)
  // ---------------------------------------------------------------------------

  it("6. Agent Action Receipts: cart mutation prompts fresh approval with exact diff and creates zero orders; invalid signature also creates zero orders", async () => {
    // Customer signs Ed25519 approval for initial cart ($288.00)
    const approved = await reqJson<AgentWorkbenchPayload>("/api/agent-receipts/approve", {
      method: "POST",
      body: JSON.stringify({ ttlMinutes: 10 })
    });
    expect(approved.status).toBe(200);
    expect(approved.data.activeApproval?.signatureValid).toBe(true);

    // Tampered signature must fail with 0 orders
    const badSig = await reqJson<{ decision: string; order: unknown }>("/api/agent-receipts/checkout", {
      method: "POST",
      body: JSON.stringify({
        approvalId: approved.data.activeApproval!.approvalId,
        overrideSignatureB64: Buffer.from("forged-signature-bytes").toString("base64")
      })
    });
    expect(badSig.status).toBe(403);
    expect(badSig.data.decision).toBe("BLOCKED_SIGNATURE_INVALID");
    expect(store.getDbVerificationCounts().agentOrders).toBe(0);

    // Mutate cart price (+$30) and inject unapproved warranty (+$45)
    await reqJson("/api/agent-receipts/mutate-cart", {
      method: "POST",
      body: JSON.stringify({ mode: "price_increase" })
    });
    await reqJson("/api/agent-receipts/mutate-cart", {
      method: "POST",
      body: JSON.stringify({ mode: "add_warranty" })
    });

    const mutatedCheckout = await reqJson<{
      decision: string;
      order: unknown;
      receipt: { cartDiff: Array<{ kind: string; approvedValue: string; currentValue: string }> };
    }>("/api/agent-receipts/checkout", {
      method: "POST",
      body: JSON.stringify({})
    });
    expect(mutatedCheckout.status).toBe(409);
    expect(mutatedCheckout.data.decision).toBe("REAPPROVAL_REQUIRED_CART_MUTATED");
    expect(mutatedCheckout.data.order).toBeNull();
    expect(mutatedCheckout.data.receipt.cartDiff.map((d) => d.kind)).toEqual(
      expect.arrayContaining(["PRICE_CHANGED", "ITEM_ADDED", "TOTAL_CHANGED"])
    );
    expect(store.getDbVerificationCounts().agentOrders).toBe(0);
  });

  it("expires a signed cart at the exact expiry instant", async () => {
    const approval = store.signCustomerCartApproval({ ttlMinutes: 10 }).activeApproval!;
    expect(() => store.advanceAgentClockMinutes(-1)).toThrow();
    const state = store.advanceAgentClockMinutes(10);
    expect(state.activeApproval?.status).toBe("EXPIRED");
    const res = await reqJson<{ decision: string }>("/api/agent-receipts/checkout", {
      method: "POST",
      body: JSON.stringify({ approvalId: approval.approvalId })
    });
    expect(res.data.decision).toBe("BLOCKED_APPROVAL_EXPIRED");
    expect(store.getDbVerificationCounts().agentOrders).toBe(0);
  });

  it("7. Agent Action Receipts: expired and revoked approvals create zero orders", async () => {
    // Sign approval and advance clock past 10-minute expiry
    const first = await reqJson<AgentWorkbenchPayload>("/api/agent-receipts/approve", {
      method: "POST",
      body: JSON.stringify({ ttlMinutes: 10 })
    });
    await reqJson("/api/agent-receipts/advance-clock", {
      method: "POST",
      body: JSON.stringify({ minutes: 15 })
    });

    const expiredRes = await reqJson<{ decision: string; order: unknown }>(
      "/api/agent-receipts/checkout",
      {
        method: "POST",
        body: JSON.stringify({ approvalId: first.data.activeApproval!.approvalId })
      }
    );
    expect(expiredRes.status).toBe(403);
    expect(expiredRes.data.decision).toBe("BLOCKED_APPROVAL_EXPIRED");
    expect(expiredRes.data.order).toBeNull();
    expect(store.getDbVerificationCounts().agentOrders).toBe(0);

    // Sign fresh approval, then explicitly revoke it
    const second = await reqJson<AgentWorkbenchPayload>("/api/agent-receipts/approve", {
      method: "POST",
      body: JSON.stringify({ ttlMinutes: 10 })
    });
    await reqJson("/api/agent-receipts/revoke", {
      method: "POST",
      body: JSON.stringify({ approvalId: second.data.activeApproval!.approvalId })
    });

    const revokedRes = await reqJson<{ decision: string; order: unknown }>(
      "/api/agent-receipts/checkout",
      {
        method: "POST",
        body: JSON.stringify({ approvalId: second.data.activeApproval!.approvalId })
      }
    );
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.data.decision).toBe("BLOCKED_APPROVAL_REVOKED");
    expect(revokedRes.data.order).toBeNull();
    expect(store.getDbVerificationCounts().agentOrders).toBe(0);
  });

  it("8. Agent Action Receipts: two concurrent checkout retries after fresh approval consume approval atomically and resolve to the EXACT same single persisted order", async () => {
    // Mutate cart, then sign fresh approval for the updated cart
    await reqJson("/api/agent-receipts/mutate-cart", {
      method: "POST",
      body: JSON.stringify({ mode: "price_increase" })
    });
    const fresh = await reqJson<AgentWorkbenchPayload>("/api/agent-receipts/approve", {
      method: "POST",
      body: JSON.stringify({ ttlMinutes: 10 })
    });
    const approvalId = fresh.data.activeApproval!.approvalId;

    // Submit TWO truly concurrent checkout requests for the exact same checkout + approval
    const [resA, resB] = await Promise.all([
      reqJson<{ decision: string; order: { orderId: string; totalCents: number } | null }>(
        "/api/agent-receipts/checkout",
        {
          method: "POST",
          body: JSON.stringify({ approvalId })
        }
      ),
      reqJson<{ decision: string; order: { orderId: string; totalCents: number } | null }>(
        "/api/agent-receipts/checkout",
        {
          method: "POST",
          body: JSON.stringify({ approvalId })
        }
      )
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resA.data.order).not.toBeNull();
    expect(resB.data.order).not.toBeNull();
    expect(resA.data.order!.orderId).toBe(resB.data.order!.orderId);
    expect(resA.data.order!.totalCents).toBe(31800);

    // One created the order, the other resolved idempotently — strictly ONE order persisted!
    const decisions = [resA.data.decision, resB.data.decision].sort();
    expect(decisions).toEqual(["APPROVED_ORDER_CREATED", "IDEMPOTENT_REPLAY_SAME_ORDER"]);
    expect(store.getDbVerificationCounts().agentOrders).toBe(1);
  });

  it("9. Deterministic Reset restores all three workflows cleanly", async () => {
    await reqJson("/api/fraud-reviews/rev_ato_pass_01/approve", {
      method: "POST",
      body: JSON.stringify({ reviewerName: "Test" })
    });
    await reqJson("/api/agent-receipts/approve", { method: "POST", body: JSON.stringify({}) });
    await reqJson("/api/agent-receipts/checkout", { method: "POST", body: JSON.stringify({}) });
    expect(store.getDbVerificationCounts().approvedFraudReviews).toBe(1);
    expect(store.getDbVerificationCounts().agentOrders).toBe(1);

    const reset = await reqJson<{ ok: boolean }>("/api/reset", { method: "POST" });
    expect(reset.status).toBe(200);
    expect(reset.data.ok).toBe(true);

    const counts = store.getDbVerificationCounts();
    expect(counts.fraudEvents).toBe(160);
    expect(counts.fraudReviews).toBe(2);
    expect(counts.approvedFraudReviews).toBe(0);
    expect(counts.sdkRuns).toBe(0);
    expect(counts.agentOrders).toBe(0);
  });

  it("10. Regression (Server API v4 nested visitor_id): v4 Server API omits duplicate top-level visitor_id, corrected consumer reads identification.visitor_id, browser get() keeps top-level visitor_id, and legacy consumer still fails with HTTP 200", async () => {
    const fpV4 = await reqJson<MockFpV4BrowserGetResponse>("/api/mock-fp/v4/identify", {
      method: "POST",
      body: JSON.stringify({
        linkedId: "cust_nested_01",
        tags: { checkoutSessionId: "chk_nested_vis", cartTotalUsd: 412 }
      })
    });
    // Browser `get()` response has top-level visitor_id
    expect(fpV4.data.visitor_id).toBeTruthy();
    expect(fpV4.data.event_id).toBeTruthy();

    // Downstream Server API v4 event has ONLY nested `identification.visitor_id` (no duplicate top-level `visitor_id`)
    const serverV4 = await reqJson<Record<string, unknown>>(
      `/api/mock-fp/v4/events/${encodeURIComponent(fpV4.data.event_id)}`
    );
    expect(serverV4.status).toBe(200);
    expect("visitor_id" in serverV4.data).toBe(false);
    const ident = serverV4.data.identification as { visitor_id?: string };
    expect(ident?.visitor_id).toBe(fpV4.data.visitor_id);

    // Corrected consumer correlates cleanly from nested `identification.visitor_id`
    const runOk = await reqJson<{ runId: string }>("/api/sdk-readiness/runs", {
      method: "POST",
      body: JSON.stringify({ trafficProfile: "v4_candidate", v4AdapterMode: "v4_corrected" })
    });
    const chkOk = await reqJson<{
      checkoutHttpStatus: number;
      queueItem: {
        correlationStatus: string;
        consumerVisitorId: string | null;
        fpServerPayload: Record<string, unknown>;
        consumerPayload: Record<string, unknown>;
      };
      readiness: SdkReadinessPayload;
    }>("/api/storefront/sdk-checkout", {
      method: "POST",
      body: JSON.stringify({
        runId: runOk.data.runId,
        journeyLabel: "v4 Nested Visitor ID Check",
        adapterMode: "v4_corrected",
        checkoutSessionId: "chk_nested_vis",
        expectedCartTotalUsd: 412,
        fpRawResponse: fpV4.data
      })
    });
    expect(chkOk.status).toBe(200);
    expect("visitor_id" in chkOk.data.queueItem.fpServerPayload).toBe(false);
    expect(chkOk.data.queueItem.correlationStatus).toBe("CORRELATED");
    expect(chkOk.data.queueItem.consumerVisitorId).toBe(fpV4.data.visitor_id);
    expect(chkOk.data.queueItem.consumerPayload.normalizedVisitorIdSource).toBe(
      "identification.visitor_id"
    );
    expect(chkOk.data.readiness.overallVerdict).toBe("UPGRADE_READY");

    // Legacy consumer STILL fails correlation on that same v4 event while checkout returns HTTP 200
    const runBad = await reqJson<{ runId: string }>("/api/sdk-readiness/runs", {
      method: "POST",
      body: JSON.stringify({ trafficProfile: "v4_candidate", v4AdapterMode: "v4_broken" })
    });
    const chkBad = await reqJson<{
      checkoutHttpStatus: number;
      queueItem: { correlationStatus: string; discrepancies: Array<{ code: string; fieldEmittedByV4: string }> };
      readiness: SdkReadinessPayload;
    }>("/api/storefront/sdk-checkout", {
      method: "POST",
      body: JSON.stringify({
        runId: runBad.data.runId,
        journeyLabel: "v4 Legacy Consumer Failure",
        adapterMode: "v4_broken",
        checkoutSessionId: "chk_nested_vis",
        expectedCartTotalUsd: 412,
        fpRawResponse: fpV4.data
      })
    });
    expect(chkBad.status).toBe(200);
    expect(chkBad.data.queueItem.correlationStatus).toBe("CORRELATION_FAILED");
    const visDisc = chkBad.data.queueItem.discrepancies.find(
      (d) => d.code === "MISSING_VISITOR_ID_MAPPING"
    );
    expect(visDisc?.fieldEmittedByV4).toBe("identification.visitor_id");
    expect(chkBad.data.readiness.overallVerdict).toBe("UPGRADE_BLOCKED");
  });

  it("11. Regression (SQLite startup migration): upgrades a populated prior-schema DB twice idempotently, preserves all records, keeps legacy SDK runs historical (NEEDS_RERUN), and completes a fresh SDK rehearsal", () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-legacy-migration-"));
    const legacyDbPath = path.join(legacyDir, "prior-schema.sqlite3");

    try {
      // 1. Seed a normal DB first, then recreate sdk_rehearsal_runs & sdk_review_queue in the EXACT prior schema
      // (missing `adapter_epoch`, `browser_get_payload_json`, and `sdk_adapter_epoch`) with populated rows!
      const tempStore = new FingerprintWorkbenchStore(legacyDbPath);
      tempStore.approveFraudReview("rev_ato_pass_01", "Legacy Reviewer");
      tempStore.signCustomerCartApproval({ ttlMinutes: 10 });
      const orderRes = tempStore.submitAgentCheckout({});
      expect(orderRes.order).not.toBeNull();
      const legacyOrderId = orderRes.order!.orderId;
      tempStore.close();

      // Downgrade the two SDK tables to prior-build schema and insert a historical UPGRADE_READY run + queue item
      const rawDb = new DatabaseSync(legacyDbPath);
      rawDb.exec("PRAGMA foreign_keys = OFF;");
      rawDb.exec("BEGIN IMMEDIATE;");
      rawDb.exec(`
        DELETE FROM app_state WHERE key = 'sdk_adapter_epoch';
        UPDATE app_state SET value = 'v4_corrected' WHERE key = 'sdk_v4_adapter_mode';
        DROP TABLE sdk_review_queue;
        DROP TABLE sdk_rehearsal_runs;

        CREATE TABLE sdk_rehearsal_runs (
          run_id TEXT PRIMARY KEY,
          traffic_profile TEXT NOT NULL,
          v4_adapter_mode TEXT NOT NULL,
          verdict TEXT NOT NULL,
          summary TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE sdk_review_queue (
          queue_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES sdk_rehearsal_runs(run_id),
          journey_label TEXT NOT NULL,
          adapter_mode TEXT NOT NULL,
          sdk_version TEXT NOT NULL,
          checkout_session_id TEXT NOT NULL,
          expected_cart_total_usd REAL NOT NULL,
          checkout_http_status INTEGER NOT NULL,
          fp_event_id TEXT NOT NULL,
          fp_visitor_id TEXT NOT NULL,
          consumer_event_id TEXT,
          consumer_visitor_id TEXT,
          consumer_linked_id TEXT,
          consumer_checkout_session_id TEXT,
          consumer_cart_total_usd REAL,
          correlation_status TEXT NOT NULL,
          discrepancies_json TEXT NOT NULL,
          fp_api_payload_json TEXT NOT NULL,
          consumer_payload_json TEXT NOT NULL,
          recorded_at TEXT NOT NULL
        );

        INSERT INTO sdk_rehearsal_runs (run_id, traffic_profile, v4_adapter_mode, verdict, summary, created_at)
        VALUES ('run_legacy_ok', 'mixed_rollout', 'v4_corrected', 'UPGRADE_READY', 'Prior-schema mixed pass', '2026-12-08T12:00:00Z');

        INSERT INTO sdk_review_queue (
          queue_id, run_id, journey_label, adapter_mode, sdk_version,
          checkout_session_id, expected_cart_total_usd, checkout_http_status,
          fp_event_id, fp_visitor_id, consumer_event_id, consumer_visitor_id,
          consumer_linked_id, consumer_checkout_session_id, consumer_cart_total_usd,
          correlation_status, discrepancies_json, fp_api_payload_json,
          consumer_payload_json, recorded_at
        ) VALUES (
          'rq_legacy_01', 'run_legacy_ok', 'Legacy Mixed v4', 'v4_corrected', 'v4',
          'chk_legacy_100', 288, 200,
          '1796700000000.v4old', 'vis_legacy_01', '1796700000000.v4old', 'vis_legacy_01',
          'cust_maya_lin_01', 'chk_legacy_100', 288,
          'CORRELATED', '[]', '{"event_id":"1796700000000.v4old","identification":{"visitor_id":"vis_legacy_01"}}',
          '{"consumerMode":"dual_v3_v4_normalized"}', '2026-12-08T12:00:01Z'
        );
      `);
      rawDb.exec("COMMIT;");
      rawDb.close();

      // 2. First open with new build: migrates cleanly, preserves all rows, keeps prior-schema SDK run historical (NEEDS_RERUN)
      const migrated1 = new FingerprintWorkbenchStore(legacyDbPath);
      const fraud1 = migrated1.getFraudScoreWorkbench();
      expect(fraud1.reviews.find((r) => r.reviewId === "rev_ato_pass_01")?.verdict).toBe("APPROVED");
      expect(fraud1.reviews.find((r) => r.reviewId === "rev_pf_held_01")?.verdict).toBe("HELD");

      const agent1 = migrated1.getAgentWorkbench();
      expect(agent1.orders).toHaveLength(1);
      expect(agent1.orders[0].orderId).toBe(legacyOrderId);
      expect(agent1.receipts.length).toBeGreaterThanOrEqual(1);

      const sdk1 = migrated1.getSdkReadinessPayload();
      expect(sdk1.runs).toHaveLength(1);
      expect(sdk1.runs[0].runId).toBe("run_legacy_ok");
      expect(sdk1.reviewQueue[0].queueId).toBe("rq_legacy_01");
      // Unavailable legacy browser payload reported honestly as null
      expect(sdk1.reviewQueue[0].browserGetPayload).toBeNull();
      // Prior-schema UPGRADE_READY MUST stay historical only (cannot turn current adapter green!)
      expect(sdk1.overallVerdict).toBe("NEEDS_RERUN");
      expect(sdk1.historicalRun?.runId).toBe("run_legacy_ok");
      migrated1.close();

      // 3. Second open with new build: idempotent migration, retains all records & NEEDS_RERUN, and completes a fresh SDK rehearsal!
      const migrated2 = new FingerprintWorkbenchStore(legacyDbPath);
      const sdk2Before = migrated2.getSdkReadinessPayload();
      expect(sdk2Before.overallVerdict).toBe("NEEDS_RERUN");
      expect(sdk2Before.runs).toHaveLength(1);
      expect(migrated2.getAgentWorkbench().orders[0].orderId).toBe(legacyOrderId);

      // Complete a fresh v4 rehearsal on the migrated DB
      const freshRun = migrated2.startSdkRehearsalRun({
        trafficProfile: "v4_candidate",
        v4AdapterMode: "v4_corrected"
      });
      const fpFresh = migrated2.mockFpIdentifyV4({
        linkedId: "cust_post_mig",
        tags: { checkoutSessionId: "chk_post_mig", cartTotalUsd: 310 }
      });
      migrated2.recordSdkCheckoutAndIngest({
        runId: freshRun.runId,
        journeyLabel: "Post-Migration v4 Corrected",
        adapterMode: "v4_corrected",
        checkoutSessionId: "chk_post_mig",
        expectedCartTotalUsd: 310,
        fpRawResponse: fpFresh as unknown as Record<string, unknown>
      });

      const sdk2After = migrated2.getSdkReadinessPayload();
      expect(sdk2After.overallVerdict).toBe("UPGRADE_READY");
      expect(sdk2After.runs).toHaveLength(2);
      expect(sdk2After.reviewQueue[0].browserGetPayload).not.toBeNull();
      expect(sdk2After.reviewQueue[1].browserGetPayload).toBeNull(); // Legacy row still preserved honestly
      migrated2.close();

      // 4. Third open confirms post-migration fresh rehearsal persists as UPGRADE_READY (epoch not bumped again)
      const migrated3 = new FingerprintWorkbenchStore(legacyDbPath);
      expect(migrated3.getSdkReadinessPayload().overallVerdict).toBe("UPGRADE_READY");
      migrated3.close();
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
