import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentApprovalRecord,
  AgentCheckoutDecisionCode,
  AgentDecisionReceiptRecord,
  AgentOrderRecord,
  AgentWorkbenchPayload,
  CartItem,
  EventSignals,
  FieldMappingDiscrepancy,
  FraudOutcomeRecord,
  FraudScoreEventRow,
  FraudScoreReviewRecord,
  FraudScoreWorkbenchPayload,
  FraudUseCase,
  FrozenReviewSummary,
  MockFpV3BrowserGetResponse,
  MockFpV4BrowserGetResponse,
  OutcomeStatus,
  ReleaseCriteria,
  ReleaseVerdict,
  ReproducibilityCheckResult,
  SdkAdapterMode,
  SdkReadinessPayload,
  SdkRehearsalRunRecord,
  SdkReviewQueueItem,
  SdkTrafficProfile,
  SignedApprovalPayload
} from "../shared/types.js";
import {
  canonicalizeCart,
  computeCartDiff,
  computeCartHash,
  computeCartTotalCents,
  generateLocalEd25519Keypair,
  signApprovalPayload,
  verifyApprovalSignature
} from "./agentCrypto.js";
import { evaluateFrozenReview } from "./fraudEngine.js";
import {
  AGENT_BASE_CLOCK_ISO,
  AGENT_CHECKOUT_ID,
  AGENT_MERCHANT_ID,
  AGENT_MERCHANT_NAME,
  buildSeedFraudDataset,
  DEFAULT_RELEASE_CRITERIA,
  FROZEN_CUTOFF_ISO,
  SEED_AGENT_CART,
  SEED_AGENT_IDENTITY,
  type SeedFraudEvent,
  V3_TO_V4_SCHEMA_DIFF
} from "./seedData.js";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function nowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export class FingerprintWorkbenchStore {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
    this.seedIfEmpty();
  }

  close(): void {
    this.db.close();
  }

  private withTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private initSchema(): void {
    this.withTx(() => {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- Workflow 1: Fraud Score Release Review
      CREATE TABLE IF NOT EXISTS fs_events (
        event_id TEXT PRIMARY KEY,
        use_case TEXT NOT NULL,
        cohort TEXT NOT NULL,
        cohort_label TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        customer_handle TEXT NOT NULL,
        amount_usd REAL NOT NULL,
        current_model_version TEXT NOT NULL,
        current_score REAL NOT NULL,
        candidate_model_version TEXT NOT NULL,
        candidate_score REAL NOT NULL,
        signals_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fs_outcome_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL REFERENCES fs_events(event_id),
        outcome_status TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        source TEXT NOT NULL,
        reason TEXT NOT NULL,
        supersedes_seq INTEGER
      );

      CREATE TABLE IF NOT EXISTS fs_reviews (
        review_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        use_case TEXT NOT NULL,
        current_model_version TEXT NOT NULL,
        candidate_model_version TEXT NOT NULL,
        current_threshold REAL NOT NULL,
        candidate_threshold REAL NOT NULL,
        outcome_cutoff TEXT NOT NULL,
        max_outcome_seq INTEGER NOT NULL,
        criteria_json TEXT NOT NULL,
        event_ids_json TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        verdict TEXT NOT NULL,
        approved_by TEXT,
        approved_at TEXT,
        created_at TEXT NOT NULL
      );

      -- Workflow 2: SDK Upgrade Readiness (v3 -> v4)
      CREATE TABLE IF NOT EXISTS sdk_rehearsal_runs (
        run_id TEXT PRIMARY KEY,
        traffic_profile TEXT NOT NULL,
        v4_adapter_mode TEXT NOT NULL,
        adapter_epoch INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sdk_fp_events (
        fp_event_id TEXT PRIMARY KEY,
        api_version TEXT NOT NULL,
        visitor_id TEXT NOT NULL,
        linked_id TEXT,
        tags_json TEXT,
        raw_response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sdk_review_queue (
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
        browser_get_payload_json TEXT,
        fp_api_payload_json TEXT NOT NULL,
        consumer_payload_json TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );

      -- Workflow 3: Agent Action Receipts (AP2-informed local PoC)
      CREATE TABLE IF NOT EXISTS agent_approvals (
        approval_id TEXT PRIMARY KEY,
        checkout_id TEXT NOT NULL,
        cart_hash TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        consumed_at TEXT,
        consumed_by_order_id TEXT,
        signature_b64 TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_orders (
        order_id TEXT PRIMARY KEY,
        checkout_id TEXT NOT NULL UNIQUE,
        approval_id TEXT NOT NULL UNIQUE,
        agent_id TEXT NOT NULL,
        merchant_id TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        cart_hash TEXT NOT NULL,
        items_json TEXT NOT NULL,
        receipt_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_decision_receipts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        receipt_id TEXT NOT NULL UNIQUE,
        checkout_id TEXT NOT NULL,
        approval_id TEXT,
        agent_id TEXT NOT NULL,
        decision TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        reason TEXT NOT NULL,
        cart_diff_json TEXT NOT NULL,
        order_id TEXT,
        idempotent_replay INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      );
      `);

      // Repeatable transactional schema migrations for databases created by earlier builds:
      const runCols = this.db
        .prepare("PRAGMA table_info(sdk_rehearsal_runs)")
        .all() as Array<{ name: string }>;
      if (!runCols.some((c) => c.name === "adapter_epoch")) {
        this.db.exec(
          "ALTER TABLE sdk_rehearsal_runs ADD COLUMN adapter_epoch INTEGER NOT NULL DEFAULT 0;"
        );
        // Keep prior-schema SDK runs historical (adapter_epoch = 0) so they cannot turn the
        // currently selected adapter green before a fresh rehearsal under the new schema.
        const priorRunCount = (
          this.db.prepare("SELECT COUNT(*) AS c FROM sdk_rehearsal_runs").get() as { c: number }
        ).c;
        const currentEpoch = Number(this.getState("sdk_adapter_epoch") || "0");
        const nextEpoch = priorRunCount > 0 ? Math.max(currentEpoch, 1) : currentEpoch;
        this.setState("sdk_adapter_epoch", String(nextEpoch));
      }

      const queueCols = this.db
        .prepare("PRAGMA table_info(sdk_review_queue)")
        .all() as Array<{ name: string }>;
      if (!queueCols.some((c) => c.name === "browser_get_payload_json")) {
        // Leave existing legacy rows NULL so UI reports unavailable browser payload honestly
        this.db.exec("ALTER TABLE sdk_review_queue ADD COLUMN browser_get_payload_json TEXT;");
      }
    });
  }

  private getState(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM app_state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  private setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  seedIfEmpty(): void {
    const existing = this.db.prepare("SELECT COUNT(*) AS c FROM fs_events").get() as { c: number };
    if (existing.c > 0) return;
    this.resetDemo();
  }

  resetDemo(): void {
    this.withTx(() => {
      this.db.exec(`
        DELETE FROM agent_decision_receipts;
        DELETE FROM agent_orders;
        DELETE FROM agent_approvals;
        DELETE FROM sdk_review_queue;
        DELETE FROM sdk_fp_events;
        DELETE FROM sdk_rehearsal_runs;
        DELETE FROM fs_reviews;
        DELETE FROM fs_outcome_events;
        DELETE FROM fs_events;
        DELETE FROM app_state;
        DELETE FROM sqlite_sequence;
      `);

      // 1. Seed Fraud Score events & append-only outcomes
      const { events, outcomes } = buildSeedFraudDataset();
      const insertEv = this.db.prepare(`
        INSERT INTO fs_events (
          event_id, use_case, cohort, cohort_label, occurred_at, visitor_id,
          customer_handle, amount_usd, current_model_version, current_score,
          candidate_model_version, candidate_score, signals_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const ev of events) {
        insertEv.run(
          ev.eventId,
          ev.useCase,
          ev.cohort,
          ev.cohortLabel,
          ev.occurredAt,
          ev.visitorId,
          ev.customerHandle,
          ev.amountUsd,
          ev.currentModelVersion,
          ev.currentScore,
          ev.candidateModelVersion,
          ev.candidateScore,
          JSON.stringify(ev.signals)
        );
      }

      // Insert initial outcomes first (so frozen Dec 1 reviews see initial outcomes cleanly),
      // then insert post-cutoff reversed dispute correction(s) as higher seqs!
      const initialOutcomes = outcomes.filter((o) => !o.isCorrection);
      const correctionOutcomes = outcomes.filter((o) => o.isCorrection);

      const insertOut = this.db.prepare(`
        INSERT INTO fs_outcome_events (
          event_id, outcome_status, recorded_at, source, reason, supersedes_seq
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);

      const firstSeqByEvent = new Map<string, number>();
      for (const o of initialOutcomes) {
        const res = insertOut.run(o.eventId, o.outcomeStatus, o.recordedAt, o.source, o.reason, null);
        firstSeqByEvent.set(o.eventId, Number(res.lastInsertRowid));
      }

      const frozenMaxSeq = (
        this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM fs_outcome_events").get() as {
          m: number;
        }
      ).m;

      // Append post-cutoff reversed dispute correction (ev_pf_031: CONFIRMED_FRAUD -> CONFIRMED_LEGITIMATE on Dec 4)
      for (const c of correctionOutcomes) {
        insertOut.run(
          c.eventId,
          c.outcomeStatus,
          c.recordedAt,
          c.source,
          c.reason,
          firstSeqByEvent.get(c.eventId) ?? null
        );
      }

      // Create the two seeded frozen multi-label reviews as of Dec 1, 2026:
      // 1. Payment Fraud (HELD — iOS mobile challenge breach + EU checkout immature outcomes)
      this.createFrozenReviewInternal({
        reviewId: "rev_pf_held_01",
        title: "Payment Fraud · fs-pf-v2.4 Candidate Release Review",
        useCase: "payment_fraud",
        currentModelVersion: "fs-pf-v2.1",
        candidateModelVersion: "fs-pf-v2.4",
        currentThreshold: 70,
        candidateThreshold: 70,
        outcomeCutoff: FROZEN_CUTOFF_ISO,
        maxOutcomeSeq: frozenMaxSeq,
        criteria: DEFAULT_RELEASE_CRITERIA,
        createdAt: "2026-12-01T10:00:00Z"
      });

      // 2. Account Takeover (READY_FOR_APPROVAL — separate clean passing review!)
      this.createFrozenReviewInternal({
        reviewId: "rev_ato_pass_01",
        title: "Account Takeover · fs-ato-v2.0 Candidate Release Review",
        useCase: "account_takeover",
        currentModelVersion: "fs-ato-v1.8",
        candidateModelVersion: "fs-ato-v2.0",
        currentThreshold: 65,
        candidateThreshold: 65,
        outcomeCutoff: FROZEN_CUTOFF_ISO,
        maxOutcomeSeq: frozenMaxSeq,
        criteria: DEFAULT_RELEASE_CRITERIA,
        createdAt: "2026-12-01T10:05:00Z"
      });

      // 2. Seed Workflow 2 initial state
      this.setState("sdk_v4_adapter_mode", "v4_broken");
      this.setState("sdk_adapter_epoch", "0");

      // 3. Seed Workflow 3 initial state (Ed25519 local signing keypair + clean cart + simulated clock)
      const keys = generateLocalEd25519Keypair();
      this.setState("agent_public_key_pem", keys.publicKeyPem);
      this.setState("agent_private_key_pem", keys.privateKeyPem);
      this.setState("agent_cart_json", JSON.stringify(canonicalizeCart(SEED_AGENT_CART)));
      this.setState("agent_clock_iso", AGENT_BASE_CLOCK_ISO);
      this.setState("agent_approval_seq", "0");
      this.setState("agent_receipt_seq", "0");
    });
  }

  // ===========================================================================
  // WORKFLOW 1: Fraud Score Release Review
  // ===========================================================================

  private loadFraudEventsByUseCase(useCase: FraudUseCase, eventIds?: string[]): SeedFraudEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM fs_events WHERE use_case = ? ORDER BY event_id ASC")
      .all(useCase) as Record<string, unknown>[];

    const idFilter = eventIds ? new Set(eventIds) : null;
    return rows
      .filter((r) => !idFilter || idFilter.has(String(r.event_id)))
      .map((r) => ({
        eventId: String(r.event_id),
        useCase: String(r.use_case) as FraudUseCase,
        cohort: String(r.cohort),
        cohortLabel: String(r.cohort_label),
        occurredAt: String(r.occurred_at),
        visitorId: String(r.visitor_id),
        customerHandle: String(r.customer_handle),
        amountUsd: Number(r.amount_usd),
        currentModelVersion: String(r.current_model_version),
        currentScore: Number(r.current_score),
        candidateModelVersion: String(r.candidate_model_version),
        candidateScore: Number(r.candidate_score),
        signals: JSON.parse(String(r.signals_json)) as EventSignals
      }));
  }

  private loadAllOutcomesMap(): Map<string, FraudOutcomeRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM fs_outcome_events ORDER BY seq ASC")
      .all() as Record<string, unknown>[];
    const map = new Map<string, FraudOutcomeRecord[]>();
    for (const r of rows) {
      const rec: FraudOutcomeRecord = {
        seq: Number(r.seq),
        eventId: String(r.event_id),
        outcomeStatus: String(r.outcome_status) as OutcomeStatus,
        recordedAt: String(r.recorded_at),
        source: String(r.source),
        reason: String(r.reason),
        supersedesSeq: r.supersedes_seq !== null ? Number(r.supersedes_seq) : null
      };
      const list = map.get(rec.eventId) ?? [];
      list.push(rec);
      map.set(rec.eventId, list);
    }
    return map;
  }

  private createFrozenReviewInternal(params: {
    reviewId: string;
    title: string;
    useCase: FraudUseCase;
    currentModelVersion: string;
    candidateModelVersion: string;
    currentThreshold: number;
    candidateThreshold: number;
    outcomeCutoff: string;
    maxOutcomeSeq: number;
    criteria: ReleaseCriteria;
    createdAt: string;
  }): FraudScoreReviewRecord {
    const events = this.loadFraudEventsByUseCase(params.useCase);
    const outcomesByEvent = this.loadAllOutcomesMap();
    const evaluated = evaluateFrozenReview({
      events,
      outcomesByEvent,
      currentThreshold: params.currentThreshold,
      candidateThreshold: params.candidateThreshold,
      outcomeCutoff: params.outcomeCutoff,
      maxOutcomeSeq: params.maxOutcomeSeq,
      criteria: params.criteria,
      currentModelVersion: params.currentModelVersion,
      candidateModelVersion: params.candidateModelVersion,
      useCase: params.useCase
    });

    const eventIds = events.map((e) => e.eventId);
    this.db
      .prepare(
        `INSERT INTO fs_reviews (
          review_id, title, use_case, current_model_version, candidate_model_version,
          current_threshold, candidate_threshold, outcome_cutoff, max_outcome_seq,
          criteria_json, event_ids_json, snapshot_hash, summary_json, verdict,
          approved_by, approved_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
      )
      .run(
        params.reviewId,
        params.title,
        params.useCase,
        params.currentModelVersion,
        params.candidateModelVersion,
        params.currentThreshold,
        params.candidateThreshold,
        params.outcomeCutoff,
        params.maxOutcomeSeq,
        JSON.stringify(params.criteria),
        JSON.stringify(eventIds),
        evaluated.snapshotHash,
        JSON.stringify(evaluated.summary),
        evaluated.verdict,
        params.createdAt
      );

    return this.getFraudReviewById(params.reviewId)!;
  }

  private hydrateReviewRow(r: Record<string, unknown>): FraudScoreReviewRecord {
    return {
      reviewId: String(r.review_id),
      title: String(r.title),
      useCase: String(r.use_case) as FraudUseCase,
      currentModelVersion: String(r.current_model_version),
      candidateModelVersion: String(r.candidate_model_version),
      currentThreshold: Number(r.current_threshold),
      candidateThreshold: Number(r.candidate_threshold),
      outcomeCutoff: String(r.outcome_cutoff),
      maxOutcomeSeq: Number(r.max_outcome_seq),
      criteria: JSON.parse(String(r.criteria_json)) as ReleaseCriteria,
      eventIds: JSON.parse(String(r.event_ids_json)) as string[],
      snapshotHash: String(r.snapshot_hash),
      summary: JSON.parse(String(r.summary_json)) as FrozenReviewSummary,
      verdict: String(r.verdict) as ReleaseVerdict,
      approvedBy: r.approved_by ? String(r.approved_by) : null,
      approvedAt: r.approved_at ? String(r.approved_at) : null,
      createdAt: String(r.created_at)
    };
  }

  getFraudReviewById(reviewId: string): FraudScoreReviewRecord | null {
    const row = this.db.prepare("SELECT * FROM fs_reviews WHERE review_id = ?").get(reviewId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.hydrateReviewRow(row) : null;
  }

  getFraudScoreWorkbench(): FraudScoreWorkbenchPayload {
    const rows = this.db
      .prepare("SELECT * FROM fs_reviews ORDER BY created_at ASC, review_id ASC")
      .all() as Record<string, unknown>[];
    const reviews = rows.map((r) => this.hydrateReviewRow(r));
    const latestOutcomeSeq = (
      this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM fs_outcome_events").get() as {
        m: number;
      }
    ).m;
    const reversedDisputeCount = (
      this.db
        .prepare("SELECT COUNT(*) AS c FROM fs_outcome_events WHERE supersedes_seq IS NOT NULL")
        .get() as { c: number }
    ).c;

    const tailRows = this.db
      .prepare(
        `SELECT * FROM fs_outcome_events
         WHERE supersedes_seq IS NOT NULL
         ORDER BY seq DESC LIMIT 10`
      )
      .all() as Record<string, unknown>[];

    const allOutcomesTail: FraudOutcomeRecord[] = tailRows.map((r) => ({
      seq: Number(r.seq),
      eventId: String(r.event_id),
      outcomeStatus: String(r.outcome_status) as OutcomeStatus,
      recordedAt: String(r.recorded_at),
      source: String(r.source),
      reason: String(r.reason),
      supersedesSeq: r.supersedes_seq !== null ? Number(r.supersedes_seq) : null
    }));

    return {
      reviews,
      activeReviewId: reviews[0]?.reviewId ?? "",
      latestOutcomeSeq,
      reversedDisputeCount,
      allOutcomesTail
    };
  }

  getFraudReviewEvents(
    reviewId: string,
    filters?: { cohort?: string; outcome?: string; eventIds?: string[]; onlyChallengedByCandidate?: boolean }
  ): FraudScoreEventRow[] {
    const review = this.getFraudReviewById(reviewId);
    if (!review) {
      throw new HttpError(404, "REVIEW_NOT_FOUND", `Review ${reviewId} not found.`);
    }
    const events = this.loadFraudEventsByUseCase(review.useCase, review.eventIds);
    const outcomesByEvent = this.loadAllOutcomesMap();
    const evaluated = evaluateFrozenReview({
      events,
      outcomesByEvent,
      currentThreshold: review.currentThreshold,
      candidateThreshold: review.candidateThreshold,
      outcomeCutoff: review.outcomeCutoff,
      maxOutcomeSeq: review.maxOutcomeSeq,
      criteria: review.criteria,
      currentModelVersion: review.currentModelVersion,
      candidateModelVersion: review.candidateModelVersion,
      useCase: review.useCase
    });

    let result = evaluated.eventRows;
    if (filters?.cohort) {
      result = result.filter((e) => e.cohort === filters.cohort);
    }
    if (filters?.outcome) {
      result = result.filter((e) => e.effectiveOutcome === filters.outcome);
    }
    if (filters?.eventIds && filters.eventIds.length > 0) {
      const set = new Set(filters.eventIds);
      result = result.filter((e) => set.has(e.eventId));
    }
    if (filters?.onlyChallengedByCandidate) {
      result = result.filter((e) => e.candidateChallenged);
    }
    return result;
  }

  verifyFraudReviewReproducibility(reviewId: string): ReproducibilityCheckResult {
    const review = this.getFraudReviewById(reviewId);
    if (!review) {
      throw new HttpError(404, "REVIEW_NOT_FOUND", `Review ${reviewId} not found.`);
    }
    const events = this.loadFraudEventsByUseCase(review.useCase, review.eventIds);
    const outcomesByEvent = this.loadAllOutcomesMap();
    const recomputed = evaluateFrozenReview({
      events,
      outcomesByEvent,
      currentThreshold: review.currentThreshold,
      candidateThreshold: review.candidateThreshold,
      outcomeCutoff: review.outcomeCutoff,
      maxOutcomeSeq: review.maxOutcomeSeq,
      criteria: review.criteria,
      currentModelVersion: review.currentModelVersion,
      candidateModelVersion: review.candidateModelVersion,
      useCase: review.useCase
    });

    const expectedBaseVerdict = review.verdict === "APPROVED" ? "READY_FOR_APPROVAL" : review.verdict;
    return {
      reviewId: review.reviewId,
      storedSnapshotHash: review.snapshotHash,
      recomputedSnapshotHash: recomputed.snapshotHash,
      exactMatch:
        review.snapshotHash === recomputed.snapshotHash &&
        expectedBaseVerdict === recomputed.verdict,
      storedVerdict: review.verdict,
      recomputedVerdict: recomputed.verdict,
      checkedAt: nowIso(),
      frozenEventCount: review.eventIds.length,
      outcomeCutoff: review.outcomeCutoff,
      maxOutcomeSeq: review.maxOutcomeSeq
    };
  }

  approveFraudReview(reviewId: string, reviewerName: string): FraudScoreReviewRecord {
    return this.withTx(() => {
      const review = this.getFraudReviewById(reviewId);
      if (!review) {
        throw new HttpError(404, "REVIEW_NOT_FOUND", `Review ${reviewId} not found.`);
      }
      if (review.verdict === "HELD" || review.summary.blockers.length > 0) {
        throw new HttpError(
          409,
          "RELEASE_HELD",
          `Cannot approve ${review.candidateModelVersion} (${review.useCase}) for promotion: ${review.summary.blockers.length} release blocker(s) active. Review remains HELD.`,
          { blockers: review.summary.blockers }
        );
      }
      if (review.verdict === "APPROVED") {
        return review;
      }
      const actor = reviewerName.trim() || "Elena Vance (Senior Fraud Analyst)";
      this.db
        .prepare(
          `UPDATE fs_reviews
           SET verdict = 'APPROVED', approved_by = ?, approved_at = ?
           WHERE review_id = ?`
        )
        .run(actor, nowIso(), reviewId);
      return this.getFraudReviewById(reviewId)!;
    });
  }

  appendOutcomeCorrection(input: {
    eventId: string;
    outcomeStatus: OutcomeStatus;
    source?: string;
    reason: string;
    recordedAt?: string;
  }): { appended: FraudOutcomeRecord; workbench: FraudScoreWorkbenchPayload } {
    return this.withTx(() => {
      const ev = this.db
        .prepare("SELECT event_id FROM fs_events WHERE event_id = ?")
        .get(input.eventId) as { event_id: string } | undefined;
      if (!ev) {
        throw new HttpError(404, "EVENT_NOT_FOUND", `Event ${input.eventId} not found.`);
      }
      const prev = this.db
        .prepare("SELECT seq FROM fs_outcome_events WHERE event_id = ? ORDER BY seq DESC LIMIT 1")
        .get(input.eventId) as { seq: number } | undefined;

      const recordedAt = input.recordedAt?.trim() || "2026-12-06T11:30:00Z";
      const source = input.source?.trim() || "dispute_representment_won";
      const res = this.db
        .prepare(
          `INSERT INTO fs_outcome_events (
            event_id, outcome_status, recorded_at, source, reason, supersedes_seq
          ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.eventId,
          input.outcomeStatus,
          recordedAt,
          source,
          input.reason.trim(),
          prev?.seq ?? null
        );
      const seq = Number(res.lastInsertRowid);
      const appended: FraudOutcomeRecord = {
        seq,
        eventId: input.eventId,
        outcomeStatus: input.outcomeStatus,
        recordedAt,
        source,
        reason: input.reason.trim(),
        supersedesSeq: prev?.seq ?? null
      };
      return { appended, workbench: this.getFraudScoreWorkbench() };
    });
  }

  createNewFraudReview(input: {
    useCase: FraudUseCase;
    title?: string;
    candidateThreshold?: number;
    outcomeCutoff?: string;
  }): { review: FraudScoreReviewRecord; workbench: FraudScoreWorkbenchPayload } {
    return this.withTx(() => {
      const latestSeq = (
        this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM fs_outcome_events").get() as {
          m: number;
        }
      ).m;
      const count = (
        this.db.prepare("SELECT COUNT(*) AS c FROM fs_reviews").get() as { c: number }
      ).c;
      const isPf = input.useCase === "payment_fraud";
      const threshold = input.candidateThreshold ?? (isPf ? 70 : 65);
      const cutoff = input.outcomeCutoff?.trim() || "2026-12-09T00:00:00Z";
      const reviewId = `rev_${isPf ? "pf" : "ato"}_snap_${String(count + 1).padStart(2, "0")}`;
      const title =
        input.title?.trim() ||
        `${isPf ? "Payment Fraud" : "Account Takeover"} · New Frozen Review (Cutoff ${cutoff.slice(0, 10)}, Thr ${threshold})`;

      const review = this.createFrozenReviewInternal({
        reviewId,
        title,
        useCase: input.useCase,
        currentModelVersion: isPf ? "fs-pf-v2.1" : "fs-ato-v1.8",
        candidateModelVersion: isPf ? "fs-pf-v2.4" : "fs-ato-v2.0",
        currentThreshold: isPf ? 70 : 65,
        candidateThreshold: threshold,
        outcomeCutoff: cutoff,
        maxOutcomeSeq: latestSeq,
        criteria: DEFAULT_RELEASE_CRITERIA,
        createdAt: nowIso()
      });
      return { review, workbench: this.getFraudScoreWorkbench() };
    });
  }

  // ===========================================================================
  // WORKFLOW 2: SDK Upgrade Readiness (JS Agent v3 -> v4)
  // ===========================================================================

  private getActiveAdapterEpoch(): number {
    return Number(this.getState("sdk_adapter_epoch") || "0");
  }

  setActiveV4AdapterMode(mode: "v4_broken" | "v4_corrected"): SdkReadinessPayload {
    return this.withTx(() => {
      const prev = (this.getState("sdk_v4_adapter_mode") as "v4_broken" | "v4_corrected") || "v4_broken";
      if (prev !== mode) {
        this.setState("sdk_v4_adapter_mode", mode);
        this.setState("sdk_adapter_epoch", String(this.getActiveAdapterEpoch() + 1));
      }
      return this.getSdkReadinessPayload();
    });
  }

  /**
   * Mock Fingerprint v3 identification endpoint.
   * Persists full Server API v3 event (linkedId + tag) in SQLite and returns the lean
   * browser `get()` response (`requestId`, `visitorId`, `visitorFound`, `confidence`).
   */
  mockFpIdentifyV3(input: {
    linkedId?: string | null;
    tag?: Record<string, unknown> | null;
  }): MockFpV3BrowserGetResponse {
    return this.withTx(() => {
      const ts = Date.now();
      const suffix = crypto.randomBytes(3).toString("hex");
      const requestId = `${ts}.v3${suffix}`;
      const visitorId = `vis_ns_v3_${suffix}`;
      const browserResponse: MockFpV3BrowserGetResponse = {
        requestId,
        visitorId,
        visitorFound: true,
        confidence: { score: 0.995 },
        _mockApiVersion: "v3"
      };
      const serverStored = {
        ...browserResponse,
        linkedId: input.linkedId ?? null,
        tag: input.tag ?? null,
        timestamp: ts
      };
      this.db
        .prepare(
          `INSERT INTO sdk_fp_events (
            fp_event_id, api_version, visitor_id, linked_id, tags_json, raw_response_json, created_at
          ) VALUES (?, 'v3', ?, ?, ?, ?, ?)`
        )
        .run(
          requestId,
          visitorId,
          serverStored.linkedId,
          JSON.stringify(serverStored.tag),
          JSON.stringify(serverStored),
          nowIso()
        );
      return browserResponse;
    });
  }

  /**
   * Mock Fingerprint v4 identification endpoint.
   * Per Fingerprint JS Agent v4 docs: deprecated singular `tag` is STILL accepted and returned
   * on the Server API v4 / webhook event (`tags` takes precedence if both are provided).
   * Returns the lean browser `get()` response (`event_id`, `visitor_id`, `visitor_found`, `confidence`).
   */
  mockFpIdentifyV4(input: {
    linkedId?: string | null;
    tags?: Record<string, unknown> | null;
    /** Deprecated in JS Agent v4 in favor of `tags`, still accepted and preserved on server event */
    tag?: Record<string, unknown> | null;
  }): MockFpV4BrowserGetResponse {
    return this.withTx(() => {
      const ts = Date.now();
      const suffix = crypto.randomBytes(3).toString("hex");
      const event_id = `${ts}.v4${suffix}`;
      const visitor_id = `vis_ns_v4_${suffix}`;
      const resolvedTags = input.tags ?? input.tag ?? null;
      const deprecationNotes: string[] = [];
      if (input.tag && !input.tags) {
        deprecationNotes.push(
          "JS Agent v4 `tag` option is deprecated in favor of `tags`, but v4 still accepts and returns it on Server API / webhook events."
        );
      }
      const browserResponse: MockFpV4BrowserGetResponse = {
        event_id,
        visitor_id,
        visitor_found: true,
        confidence: { score: 0.996 },
        _mockApiVersion: "v4",
        ...(deprecationNotes.length > 0 ? { _mockDeprecationNotes: deprecationNotes } : {})
      };
      const serverStored = {
        ...browserResponse,
        linked_id: input.linkedId ?? null,
        tags: resolvedTags,
        timestamp: ts
      };
      this.db
        .prepare(
          `INSERT INTO sdk_fp_events (
            fp_event_id, api_version, visitor_id, linked_id, tags_json, raw_response_json, created_at
          ) VALUES (?, 'v4', ?, ?, ?, ?, ?)`
        )
        .run(
          event_id,
          visitor_id,
          serverStored.linked_id,
          JSON.stringify(serverStored.tags),
          JSON.stringify(serverStored),
          nowIso()
        );
      return browserResponse;
    });
  }

  getMockFpEventV3(requestId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT raw_response_json FROM sdk_fp_events WHERE fp_event_id = ? AND api_version = 'v3'")
      .get(requestId) as { raw_response_json: string } | undefined;
    if (!row) return null;
    const raw = JSON.parse(row.raw_response_json) as {
      requestId: string;
      visitorId: string;
      linkedId: string | null;
      tag: Record<string, unknown> | null;
      confidence: { score: number };
      timestamp: number;
    };
    // Server API v3 nested products.identification.data shape
    return {
      products: {
        identification: {
          data: {
            requestId: raw.requestId,
            visitorId: raw.visitorId,
            linkedId: raw.linkedId,
            tag: raw.tag,
            confidence: raw.confidence,
            timestamp: raw.timestamp
          }
        }
      },
      _mockApiVersion: "v3"
    };
  }

  getMockFpEventV4(eventId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT raw_response_json FROM sdk_fp_events WHERE fp_event_id = ? AND api_version = 'v4'")
      .get(eventId) as { raw_response_json: string } | undefined;
    if (!row) return null;
    const raw = JSON.parse(row.raw_response_json) as {
      event_id: string;
      visitor_id: string;
      visitor_found: boolean;
      linked_id: string | null;
      tags: Record<string, unknown> | null;
      confidence: { score: number };
      timestamp: number;
      _mockDeprecationNotes?: string[];
    };
    // Server API v4 GET /v4/events/{event_id} documented shape:
    // visitor ID lives under `identification.visitor_id` (no duplicate top-level `visitor_id`).
    return {
      event_id: raw.event_id,
      linked_id: raw.linked_id,
      tags: raw.tags,
      identification: {
        visitor_id: raw.visitor_id,
        visitor_found: raw.visitor_found,
        confidence: raw.confidence
      },
      timestamp: raw.timestamp,
      _mockApiVersion: "v4",
      ...(raw._mockDeprecationNotes ? { _mockDeprecationNotes: raw._mockDeprecationNotes } : {})
    };
  }

  startSdkRehearsalRun(input: {
    trafficProfile: SdkTrafficProfile;
    v4AdapterMode: "v4_broken" | "v4_corrected";
  }): { runId: string; readiness: SdkReadinessPayload } {
    return this.withTx(() => {
      const prevMode =
        (this.getState("sdk_v4_adapter_mode") as "v4_broken" | "v4_corrected") || "v4_broken";
      let epoch = this.getActiveAdapterEpoch();
      if (prevMode !== input.v4AdapterMode) {
        this.setState("sdk_v4_adapter_mode", input.v4AdapterMode);
        epoch += 1;
        this.setState("sdk_adapter_epoch", String(epoch));
      }

      const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
      this.db
        .prepare(
          `INSERT INTO sdk_rehearsal_runs (
            run_id, traffic_profile, v4_adapter_mode, adapter_epoch, verdict, summary, created_at
          ) VALUES (?, ?, ?, ?, 'IN_PROGRESS', 'Rehearsal in progress for selected adapter...', ?)`
        )
        .run(runId, input.trafficProfile, input.v4AdapterMode, epoch, nowIso());
      return { runId, readiness: this.getSdkReadinessPayload() };
    });
  }

  /**
   * Storefront backend checkout endpoint + downstream review queue consumer.
   * Checkout ALWAYS returns HTTP 200 OK. Under `v4_broken`, the v4 Server API / webhook
   * payload DOES include `event_id`, `visitor_id`, `linked_id`, and `tags` metadata —
   * yet the v3-only downstream consumer fails correlation because it reads legacy nested
   * v3 paths (`products.identification.data.requestId / visitorId / linkedId / tag`).
   */
  recordSdkCheckoutAndIngest(input: {
    runId: string;
    journeyLabel: string;
    adapterMode: SdkAdapterMode;
    checkoutSessionId: string;
    expectedCartTotalUsd: number;
    fpRawResponse: Record<string, unknown>;
  }): {
    checkoutHttpStatus: 200;
    orderConfirmationRef: string;
    queueItem: SdkReviewQueueItem;
  } {
    return this.withTx(() => {
      const run = this.db
        .prepare("SELECT * FROM sdk_rehearsal_runs WHERE run_id = ?")
        .get(input.runId) as Record<string, unknown> | undefined;
      if (!run) {
        throw new HttpError(404, "RUN_NOT_FOUND", `Rehearsal run ${input.runId} not found.`);
      }

      const sdkVersion: "v3" | "v4" = input.adapterMode === "v3_baseline" ? "v3" : "v4";
      const fpEventId =
        sdkVersion === "v3"
          ? String(input.fpRawResponse.requestId ?? "")
          : String(input.fpRawResponse.event_id ?? "");
      const fpVisitorId =
        sdkVersion === "v3"
          ? String(input.fpRawResponse.visitorId ?? "")
          : String(input.fpRawResponse.visitor_id ?? "");

      // Fetch persisted downstream Server API v3 or v4 / webhook payload (distinct from browser `get()` response)
      const serverEvent =
        sdkVersion === "v3"
          ? (this.getMockFpEventV3(fpEventId) ?? input.fpRawResponse)
          : (this.getMockFpEventV4(fpEventId) ?? input.fpRawResponse);

      const discrepancies: FieldMappingDiscrepancy[] = [];
      let consumerEventId: string | null = null;
      let consumerVisitorId: string | null = null;
      let consumerLinkedId: string | null = null;
      let consumerCheckoutSessionId: string | null = null;
      let consumerCartTotalUsd: number | null = null;
      let consumerPayload: Record<string, unknown>;

      if (input.adapterMode === "v3_baseline") {
        // Legacy v3 consumer reading nested products.identification.data.*
        const idData = ((serverEvent.products as Record<string, unknown> | undefined)
          ?.identification as Record<string, unknown> | undefined)?.data as
          | Record<string, unknown>
          | undefined;
        const tagObj = (idData?.tag ?? null) as Record<string, unknown> | null;
        consumerEventId = idData?.requestId ? String(idData.requestId) : null;
        consumerVisitorId = idData?.visitorId ? String(idData.visitorId) : null;
        consumerLinkedId = idData?.linkedId ? String(idData.linkedId) : null;
        consumerCheckoutSessionId = tagObj?.checkoutSessionId
          ? String(tagObj.checkoutSessionId)
          : null;
        consumerCartTotalUsd =
          typeof tagObj?.cartTotalUsd === "number" ? tagObj.cartTotalUsd : null;

        consumerPayload = {
          consumerMode: "legacy_v3_only",
          parsedRequestId: consumerEventId,
          parsedVisitorId: consumerVisitorId,
          parsedLinkedId: consumerLinkedId,
          parsedTag: tagObj
        };
      } else if (input.adapterMode === "v4_broken") {
        // SIGNATURE FAILURE: Checkout returns HTTP 200 and Server API v4 / webhook event
        // carries `event_id`, `visitor_id`, `linked_id`, AND `tags` metadata —
        // but the v3-only downstream review queue consumer reads legacy nested v3 paths
        // (`products.identification.data.requestId / visitorId / linkedId / tag`), failing correlation!
        const legacyData = ((serverEvent.products as Record<string, unknown> | undefined)
          ?.identification as Record<string, unknown> | undefined)?.data as
          | Record<string, unknown>
          | undefined;
        consumerEventId = legacyData?.requestId ? String(legacyData.requestId) : null;
        consumerVisitorId = legacyData?.visitorId ? String(legacyData.visitorId) : null;
        consumerLinkedId = legacyData?.linkedId ? String(legacyData.linkedId) : null;
        const legacyTag = (legacyData?.tag ?? null) as Record<string, unknown> | null;
        consumerCheckoutSessionId = legacyTag?.checkoutSessionId
          ? String(legacyTag.checkoutSessionId)
          : null;
        consumerCartTotalUsd =
          typeof legacyTag?.cartTotalUsd === "number" ? legacyTag.cartTotalUsd : null;

        if (!consumerEventId) {
          discrepancies.push({
            code: "MISSING_EVENT_ID_MAPPING",
            fieldExpectedByConsumer: "products.identification.data.requestId",
            fieldEmittedByV4: "event_id (top-level snake_case)",
            layer: "backend_webhook_consumer",
            detail:
              "Downstream review queue looked for legacy v3 `products.identification.data.requestId`, but Server API v4 / webhook emits top-level `event_id`."
          });
        }
        if (!consumerVisitorId) {
          discrepancies.push({
            code: "MISSING_VISITOR_ID_MAPPING",
            fieldExpectedByConsumer: "products.identification.data.visitorId",
            fieldEmittedByV4: "identification.visitor_id",
            layer: "backend_webhook_consumer",
            detail:
              "Downstream consumer read legacy v3 `products.identification.data.visitorId` instead of Server API v4 `identification.visitor_id`."
          });
        }
        if (!consumerLinkedId) {
          discrepancies.push({
            code: "MISSING_LINKED_ID_MAPPING",
            fieldExpectedByConsumer: "products.identification.data.linkedId",
            fieldEmittedByV4: "linked_id (top-level snake_case)",
            layer: "backend_webhook_consumer",
            detail:
              "Downstream consumer read legacy v3 `products.identification.data.linkedId` instead of v4 `linked_id`, losing customer correlation."
          });
        }
        if (!consumerCheckoutSessionId) {
          const hasV4Tags = Boolean(serverEvent.tags && typeof serverEvent.tags === "object");
          discrepancies.push({
            code: "MISSING_TAGS_PATH_MAPPING",
            fieldExpectedByConsumer: "products.identification.data.tag.{checkoutSessionId, cartTotalUsd}",
            fieldEmittedByV4: "tags.{checkoutSessionId, cartTotalUsd} (top-level snake_case)",
            layer: "backend_webhook_consumer",
            detail: hasV4Tags
              ? "Checkout metadata IS present on the v4 Server API / webhook payload under top-level `tags`, but the v3-only consumer only reads nested `products.identification.data.tag`."
              : "Review queue received null `checkoutSessionId` and null `cartTotalUsd` from legacy v3 path."
          });
        }

        consumerPayload = {
          consumerMode: "legacy_v3_only_broken_on_v4",
          parsedRequestId: consumerEventId,
          parsedVisitorId: consumerVisitorId,
          parsedLinkedId: consumerLinkedId,
          parsedTag: legacyTag,
          v4ServerMetadataPresentUnderTags: Boolean(serverEvent.tags),
          rawV4KeysReceived: Object.keys(serverEvent)
        };
      } else {
        // CORRECTED DUAL-VERSION v3/v4 ADAPTER & CONSUMER:
        // Reads documented Server API v4 / webhook fields (`event_id`, `identification.visitor_id`,
        // `linked_id`, and `tags` — without relying on any duplicate top-level `visitor_id`).
        const tagsObj = (serverEvent.tags ?? null) as Record<string, unknown> | null;
        const identificationObj = (serverEvent.identification ?? null) as Record<
          string,
          unknown
        > | null;
        consumerEventId = serverEvent.event_id ? String(serverEvent.event_id) : null;
        consumerVisitorId = identificationObj?.visitor_id
          ? String(identificationObj.visitor_id)
          : null;
        consumerLinkedId = serverEvent.linked_id ? String(serverEvent.linked_id) : null;
        consumerCheckoutSessionId = tagsObj?.checkoutSessionId
          ? String(tagsObj.checkoutSessionId)
          : null;
        consumerCartTotalUsd =
          typeof tagsObj?.cartTotalUsd === "number" ? tagsObj.cartTotalUsd : null;

        if (!consumerEventId) {
          discrepancies.push({
            code: "MISSING_EVENT_ID_MAPPING",
            fieldExpectedByConsumer: "event_id",
            fieldEmittedByV4: "event_id",
            layer: "backend_webhook_consumer",
            detail: "Missing v4 `event_id` in Server API / webhook payload."
          });
        }
        if (!consumerVisitorId) {
          discrepancies.push({
            code: "MISSING_VISITOR_ID_MAPPING",
            fieldExpectedByConsumer: "identification.visitor_id",
            fieldEmittedByV4: "identification.visitor_id",
            layer: "backend_webhook_consumer",
            detail: "Missing v4 `identification.visitor_id` in Server API / webhook payload."
          });
        }
        if (!consumerCheckoutSessionId || consumerCartTotalUsd === null) {
          discrepancies.push({
            code: "MISSING_TAGS_PATH_MAPPING",
            fieldExpectedByConsumer: "tags.{checkoutSessionId, cartTotalUsd}",
            fieldEmittedByV4: "tags",
            layer: "backend_webhook_consumer",
            detail: "Checkout metadata missing from v4 `tags`."
          });
        }

        consumerPayload = {
          consumerMode: "dual_v3_v4_normalized",
          normalizedEventId: consumerEventId,
          normalizedVisitorId: consumerVisitorId,
          normalizedVisitorIdSource: "identification.visitor_id",
          normalizedLinkedId: consumerLinkedId,
          normalizedTags: tagsObj
        };
      }

      const correlationStatus: "CORRELATED" | "CORRELATION_FAILED" =
        discrepancies.length === 0 &&
        consumerEventId === fpEventId &&
        consumerVisitorId === fpVisitorId &&
        consumerCheckoutSessionId === input.checkoutSessionId &&
        consumerCartTotalUsd === input.expectedCartTotalUsd
          ? "CORRELATED"
          : "CORRELATION_FAILED";

      const queueId = `rq_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
      const recordedAt = nowIso();
      this.db
        .prepare(
          `INSERT INTO sdk_review_queue (
            queue_id, run_id, journey_label, adapter_mode, sdk_version,
            checkout_session_id, expected_cart_total_usd, checkout_http_status,
            fp_event_id, fp_visitor_id, consumer_event_id, consumer_visitor_id,
            consumer_linked_id, consumer_checkout_session_id, consumer_cart_total_usd,
            correlation_status, discrepancies_json, browser_get_payload_json,
            fp_api_payload_json, consumer_payload_json, recorded_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 200, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          queueId,
          input.runId,
          input.journeyLabel,
          input.adapterMode,
          sdkVersion,
          input.checkoutSessionId,
          input.expectedCartTotalUsd,
          fpEventId,
          fpVisitorId,
          consumerEventId,
          consumerVisitorId,
          consumerLinkedId,
          consumerCheckoutSessionId,
          consumerCartTotalUsd,
          correlationStatus,
          JSON.stringify(discrepancies),
          JSON.stringify(input.fpRawResponse),
          JSON.stringify(serverEvent),
          JSON.stringify(consumerPayload),
          recordedAt
        );

      // Recompute this run's verdict strictly from observed DB rows!
      this.recomputeRunVerdict(input.runId);

      const queueItem: SdkReviewQueueItem = {
        queueId,
        runId: input.runId,
        journeyLabel: input.journeyLabel,
        adapterMode: input.adapterMode,
        sdkVersion,
        checkoutSessionId: input.checkoutSessionId,
        expectedCartTotalUsd: input.expectedCartTotalUsd,
        checkoutHttpStatus: 200,
        fpEventId,
        fpVisitorId,
        consumerEventId,
        consumerVisitorId,
        consumerLinkedId,
        consumerCheckoutSessionId,
        consumerCartTotalUsd,
        correlationStatus,
        discrepancies,
        browserGetPayload: input.fpRawResponse,
        fpServerPayload: serverEvent,
        consumerPayload,
        recordedAt
      };

      return {
        checkoutHttpStatus: 200,
        orderConfirmationRef: `ord_sdk_${input.checkoutSessionId}`,
        queueItem
      };
    });
  }

  private recomputeRunVerdict(runId: string): void {
    const run = this.db
      .prepare("SELECT traffic_profile, v4_adapter_mode FROM sdk_rehearsal_runs WHERE run_id = ?")
      .get(runId) as { traffic_profile: SdkTrafficProfile; v4_adapter_mode: string } | undefined;
    if (!run) return;

    const items = this.db
      .prepare("SELECT sdk_version, correlation_status FROM sdk_review_queue WHERE run_id = ?")
      .all(runId) as Array<{ sdk_version: string; correlation_status: string }>;

    const total = items.length;
    const failed = items.filter((i) => i.correlation_status !== "CORRELATED").length;
    const hasV4 = items.some((i) => i.sdk_version === "v4");
    const hasV3 = items.some((i) => i.sdk_version === "v3");

    let verdict: SdkRehearsalRunRecord["verdict"] = "IN_PROGRESS";
    let summary = "Rehearsal in progress for selected adapter...";

    if (total === 0) {
      verdict = "IN_PROGRESS";
    } else if (failed > 0) {
      verdict = "UPGRADE_BLOCKED";
      summary = `Blocked: ${failed}/${total} checkout journey(s) returned HTTP 200 but failed downstream review queue correlation.`;
    } else if (run.traffic_profile === "v3_baseline") {
      verdict = "BASELINE_PASS";
      summary = `v3 baseline verified: ${total}/${total} checkout event(s) correlated with full context.`;
    } else if (run.traffic_profile === "mixed_rollout") {
      if (hasV3 && hasV4) {
        verdict = "UPGRADE_READY";
        summary = `Mixed v3 + v4 rollout verified (${run.v4_adapter_mode}): ${total}/${total} events correlated across both SDK versions.`;
      } else {
        verdict = "IN_PROGRESS";
        summary = "Mixed rollout in progress: waiting for both v3 and v4 checkout journeys to finish.";
      }
    } else {
      verdict = hasV4 ? "UPGRADE_READY" : "IN_PROGRESS";
      summary = `v4 candidate verified (${run.v4_adapter_mode}): ${total}/${total} event(s) correlated with full checkout context.`;
    }

    this.db
      .prepare("UPDATE sdk_rehearsal_runs SET verdict = ?, summary = ? WHERE run_id = ?")
      .run(verdict, summary, runId);
  }

  getSdkReadinessPayload(): SdkReadinessPayload {
    const activeV4AdapterMode =
      (this.getState("sdk_v4_adapter_mode") as "v4_broken" | "v4_corrected") || "v4_broken";
    const activeAdapterEpoch = this.getActiveAdapterEpoch();

    const runRows = this.db
      .prepare("SELECT * FROM sdk_rehearsal_runs ORDER BY rowid DESC")
      .all() as Record<string, unknown>[];

    const queueRows = this.db
      .prepare("SELECT * FROM sdk_review_queue ORDER BY rowid DESC")
      .all() as Record<string, unknown>[];

    const reviewQueue: SdkReviewQueueItem[] = queueRows.map((r) => ({
      queueId: String(r.queue_id),
      runId: String(r.run_id),
      journeyLabel: String(r.journey_label),
      adapterMode: String(r.adapter_mode) as SdkAdapterMode,
      sdkVersion: String(r.sdk_version) as "v3" | "v4",
      checkoutSessionId: String(r.checkout_session_id),
      expectedCartTotalUsd: Number(r.expected_cart_total_usd),
      checkoutHttpStatus: Number(r.checkout_http_status),
      fpEventId: String(r.fp_event_id),
      fpVisitorId: String(r.fp_visitor_id),
      consumerEventId: r.consumer_event_id ? String(r.consumer_event_id) : null,
      consumerVisitorId: r.consumer_visitor_id ? String(r.consumer_visitor_id) : null,
      consumerLinkedId: r.consumer_linked_id ? String(r.consumer_linked_id) : null,
      consumerCheckoutSessionId: r.consumer_checkout_session_id
        ? String(r.consumer_checkout_session_id)
        : null,
      consumerCartTotalUsd:
        r.consumer_cart_total_usd !== null ? Number(r.consumer_cart_total_usd) : null,
      correlationStatus: String(r.correlation_status) as "CORRELATED" | "CORRELATION_FAILED",
      discrepancies: JSON.parse(String(r.discrepancies_json)) as FieldMappingDiscrepancy[],
      browserGetPayload:
        typeof r.browser_get_payload_json === "string" &&
        r.browser_get_payload_json.trim().length > 0 &&
        r.browser_get_payload_json.trim() !== "{}"
          ? (JSON.parse(r.browser_get_payload_json) as Record<string, unknown>)
          : null,
      fpServerPayload: JSON.parse(String(r.fp_api_payload_json)) as Record<string, unknown>,
      consumerPayload: JSON.parse(String(r.consumer_payload_json)) as Record<string, unknown>,
      recordedAt: String(r.recorded_at)
    }));

    const runs: SdkRehearsalRunRecord[] = runRows.map((r) => {
      const runId = String(r.run_id);
      const items = reviewQueue.filter((q) => q.runId === runId);
      return {
        runId,
        trafficProfile: String(r.traffic_profile) as SdkTrafficProfile,
        v4AdapterMode: String(r.v4_adapter_mode) as "v4_broken" | "v4_corrected",
        adapterEpoch: Number(r.adapter_epoch ?? 0),
        verdict: String(r.verdict) as SdkRehearsalRunRecord["verdict"],
        summary: String(r.summary),
        totalJourneys: items.length,
        checkout200Count: items.filter((i) => i.checkoutHttpStatus === 200).length,
        correlatedCount: items.filter((i) => i.correlationStatus === "CORRELATED").length,
        failedCorrelationCount: items.filter((i) => i.correlationStatus !== "CORRELATED").length,
        createdAt: String(r.created_at),
        items
      };
    });

    const latestRunOverall = runs[0] ?? null;
    const latestCompletedV4OrMixedAny =
      runs.find((r) => r.trafficProfile !== "v3_baseline" && r.verdict !== "IN_PROGRESS") ?? null;
    const latestCompletedForSelectedAdapter =
      runs.find(
        (r) =>
          r.trafficProfile !== "v3_baseline" &&
          r.verdict !== "IN_PROGRESS" &&
          r.v4AdapterMode === activeV4AdapterMode &&
          r.adapterEpoch === activeAdapterEpoch
      ) ?? null;
    const latestBaselineRun =
      runs.find((r) => r.trafficProfile === "v3_baseline" && r.verdict === "BASELINE_PASS") ?? null;

    let overallVerdict: SdkReadinessPayload["overallVerdict"] = "NOT_RUN";
    let verdictReason =
      "Run a live browser rehearsal (v3 baseline, v4 candidate, or mixed v3+v4) to compute readiness from observed checkout and review queue records.";
    let historicalRun: SdkRehearsalRunRecord | null = null;

    // 1. If a new rehearsal is currently in progress, never display a prior pass as current verdict
    if (latestRunOverall && latestRunOverall.verdict === "IN_PROGRESS") {
      overallVerdict = "IN_PROGRESS";
      verdictReason = latestRunOverall.summary;
      historicalRun = latestCompletedV4OrMixedAny;
    } else if (latestCompletedForSelectedAdapter) {
      // 2. Completed v4/mixed run exists for the exact currently selected adapter & epoch
      overallVerdict =
        latestCompletedForSelectedAdapter.verdict === "UPGRADE_READY"
          ? "UPGRADE_READY"
          : "UPGRADE_BLOCKED";
      verdictReason = latestCompletedForSelectedAdapter.summary;
    } else if (latestCompletedV4OrMixedAny) {
      // 3. Selected adapter differs from the last verified run -> Needs Rerun (preserve historical evidence)
      overallVerdict = "NEEDS_RERUN";
      historicalRun = latestCompletedV4OrMixedAny;
      const selectedLabel =
        activeV4AdapterMode === "v4_broken"
          ? "v4 Broken (Legacy v3-only Consumer)"
          : "v4 Corrected (Dual v3/v4 Consumer)";
      const prevLabel =
        latestCompletedV4OrMixedAny.v4AdapterMode === "v4_broken"
          ? "v4 Broken (Legacy v3-only Consumer)"
          : "v4 Corrected (Dual v3/v4 Consumer)";
      verdictReason = `Selected adapter (${selectedLabel}) has no completed rehearsal yet. Previous historical run (${latestCompletedV4OrMixedAny.runId}, ${prevLabel} → ${latestCompletedV4OrMixedAny.verdict.replace(/_/g, " ")}) is preserved below as historical evidence; rerun the rehearsal for the selected adapter.`;
    } else if (latestBaselineRun) {
      overallVerdict = "BASELINE_ONLY";
      verdictReason =
        "v3 baseline passed. Run a v4 candidate or mixed-version rehearsal next to verify upgrade readiness.";
    }

    return {
      activeV4AdapterMode,
      activeAdapterEpoch,
      overallVerdict,
      verdictReason,
      historicalRun,
      runs,
      reviewQueue,
      v3ToV4SchemaDiff: V3_TO_V4_SCHEMA_DIFF
    };
  }

  // ===========================================================================
  // WORKFLOW 3: Agent Action Receipts (AP2-Informed Local Proof of Concept)
  // ===========================================================================

  private loadAgentCart(): CartItem[] {
    const raw = this.getState("agent_cart_json");
    if (!raw) return canonicalizeCart(SEED_AGENT_CART);
    return canonicalizeCart(JSON.parse(raw) as CartItem[]);
  }

  private loadAgentClock(): string {
    return this.getState("agent_clock_iso") || AGENT_BASE_CLOCK_ISO;
  }

  private nextReceiptId(): string {
    const next = Number(this.getState("agent_receipt_seq") || "0") + 1;
    this.setState("agent_receipt_seq", String(next));
    return `rcpt_agent_${String(next).padStart(3, "0")}`;
  }

  private nextApprovalId(): string {
    const next = Number(this.getState("agent_approval_seq") || "0") + 1;
    this.setState("agent_approval_seq", String(next));
    return `appr_ap2_${String(next).padStart(3, "0")}`;
  }

  getAgentWorkbench(): AgentWorkbenchPayload {
    const publicKeyPem = this.getState("agent_public_key_pem")!;
    const clockIso = this.loadAgentClock();
    const clockMs = Date.parse(clockIso);
    const items = this.loadAgentCart();
    const totalCents = computeCartTotalCents(items);
    const cartHash = computeCartHash(items, "USD");

    const approvalRows = this.db
      .prepare("SELECT * FROM agent_approvals ORDER BY issued_at DESC, approval_id DESC")
      .all() as Record<string, unknown>[];

    const latestApprovalId = approvalRows[0] ? String(approvalRows[0].approval_id) : null;

    const approvals: AgentApprovalRecord[] = approvalRows.map((r) => {
      const payload = JSON.parse(String(r.payload_json)) as SignedApprovalPayload;
      const signatureB64 = String(r.signature_b64);
      const signatureValid = verifyApprovalSignature(payload, signatureB64, publicKeyPem);
      const revokedAt = r.revoked_at ? String(r.revoked_at) : null;
      const consumedAt = r.consumed_at ? String(r.consumed_at) : null;
      const consumedByOrderId = r.consumed_by_order_id ? String(r.consumed_by_order_id) : null;
      const expired = clockMs >= Date.parse(payload.expiresAt);

      let status: AgentApprovalRecord["status"] = "ACTIVE";
      if (consumedAt) status = "CONSUMED";
      else if (revokedAt) status = "REVOKED";
      else if (expired) status = "EXPIRED";
      else if (String(r.approval_id) !== latestApprovalId) status = "SUPERSEDED";

      return {
        approvalId: String(r.approval_id),
        checkoutId: String(r.checkout_id),
        payload,
        signatureB64,
        signatureAlgorithm: "Ed25519",
        signatureValid,
        status,
        revokedAt,
        consumedAt,
        consumedByOrderId
      };
    });

    const orderRows = this.db
      .prepare("SELECT * FROM agent_orders ORDER BY created_at DESC")
      .all() as Record<string, unknown>[];

    const orders: AgentOrderRecord[] = orderRows.map((r) => ({
      orderId: String(r.order_id),
      checkoutId: String(r.checkout_id),
      approvalId: String(r.approval_id),
      agentId: String(r.agent_id),
      merchantId: String(r.merchant_id),
      customerName: String(r.customer_name),
      totalCents: Number(r.total_cents),
      currency: "USD",
      cartHash: String(r.cart_hash),
      items: JSON.parse(String(r.items_json)) as CartItem[],
      receiptHash: String(r.receipt_hash),
      createdAt: String(r.created_at)
    }));

    const receiptRows = this.db
      .prepare("SELECT * FROM agent_decision_receipts ORDER BY seq DESC")
      .all() as Record<string, unknown>[];

    const receipts: AgentDecisionReceiptRecord[] = receiptRows.map((r) => ({
      receiptId: String(r.receipt_id),
      checkoutId: String(r.checkout_id),
      approvalId: r.approval_id ? String(r.approval_id) : null,
      agentId: String(r.agent_id),
      decision: String(r.decision) as AgentCheckoutDecisionCode,
      httpStatus: Number(r.http_status),
      reason: String(r.reason),
      cartDiff: JSON.parse(String(r.cart_diff_json)),
      orderId: r.order_id ? String(r.order_id) : null,
      idempotentReplay: Number(r.idempotent_replay) === 1,
      recordedAt: String(r.recorded_at)
    }));

    return {
      merchantName: AGENT_MERCHANT_NAME,
      merchantId: AGENT_MERCHANT_ID,
      checkoutId: AGENT_CHECKOUT_ID,
      simulatedClockIso: clockIso,
      agentIdentity: SEED_AGENT_IDENTITY,
      publicKeyPem,
      currentCart: {
        items,
        totalCents,
        currency: "USD",
        cartHash
      },
      approvals,
      activeApproval: approvals[0] ?? null,
      orders,
      receipts
    };
  }

  /** Customer signs a local Ed25519 approval bound to agent, merchant, exact cart/total, currency, expiry, and single checkout */
  signCustomerCartApproval(input?: { ttlMinutes?: number }): AgentWorkbenchPayload {
    return this.withTx(() => {
      const privateKeyPem = this.getState("agent_private_key_pem")!;
      const clockIso = this.loadAgentClock();
      const issuedMs = Date.parse(clockIso);
      const ttlMs = (input?.ttlMinutes ?? 10) * 60_000;
      const expiresAt = new Date(issuedMs + ttlMs).toISOString().replace(/\.\d{3}Z$/, "Z");
      const items = this.loadAgentCart();
      const totalCents = computeCartTotalCents(items);
      const cartHash = computeCartHash(items, "USD");
      const approvalId = this.nextApprovalId();

      const payload: SignedApprovalPayload = {
        protocol: "AP2-informed-local-poc/v1",
        approvalId,
        checkoutId: AGENT_CHECKOUT_ID,
        agentId: SEED_AGENT_IDENTITY.agentId,
        merchantId: AGENT_MERCHANT_ID,
        customerId: "cust_maya_lin_01",
        customerName: "Maya Lin",
        currency: "USD",
        totalCents,
        maxSpendCents: totalCents,
        cartHash,
        items,
        issuedAt: clockIso,
        expiresAt,
        singleUseNonce: crypto.randomBytes(12).toString("hex")
      };

      const signatureB64 = signApprovalPayload(payload, privateKeyPem);
      this.db
        .prepare(
          `INSERT INTO agent_approvals (
            approval_id, checkout_id, cart_hash, total_cents, currency,
            issued_at, expires_at, revoked_at, consumed_at, consumed_by_order_id,
            signature_b64, payload_json
          ) VALUES (?, ?, ?, ?, 'USD', ?, ?, NULL, NULL, NULL, ?, ?)`
        )
        .run(
          approvalId,
          payload.checkoutId,
          cartHash,
          totalCents,
          payload.issuedAt,
          payload.expiresAt,
          signatureB64,
          JSON.stringify(payload)
        );

      return this.getAgentWorkbench();
    });
  }

  /** Simulator control: mutate cart (e.g., price bump or prompt-injected accessory addition) */
  mutateAgentCart(mode: "price_increase" | "add_warranty" | "reset_cart"): AgentWorkbenchPayload {
    return this.withTx(() => {
      let nextItems = this.loadAgentCart();
      if (mode === "reset_cart") {
        nextItems = canonicalizeCart(SEED_AGENT_CART);
      } else if (mode === "price_increase") {
        nextItems = nextItems.map((it) =>
          it.sku === "NS-CAM-240" ? { ...it, unitPriceCents: it.unitPriceCents + 3000 } : it
        );
      } else if (mode === "add_warranty") {
        if (!nextItems.some((it) => it.sku === "NS-WAR-045")) {
          nextItems = [
            ...nextItems,
            {
              sku: "NS-WAR-045",
              title: "3-Year Accidental Protection Plan (Unapproved Add-On)",
              qty: 1,
              unitPriceCents: 4500
            }
          ];
        }
      }
      this.setState("agent_cart_json", JSON.stringify(canonicalizeCart(nextItems)));
      return this.getAgentWorkbench();
    });
  }

  /** Simulator control: advance simulated merchant clock to test approval expiry */
  advanceAgentClockMinutes(minutes: number): AgentWorkbenchPayload {
    return this.withTx(() => {
      if (!Number.isSafeInteger(minutes) || minutes <= 0 || minutes > 525600) {
        throw new HttpError(400, "INVALID_CLOCK_STEP", "Advance by one minute to one year.");
      }
      const currentMs = Date.parse(this.loadAgentClock());
      const nextIso = new Date(currentMs + minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
      this.setState("agent_clock_iso", nextIso);
      return this.getAgentWorkbench();
    });
  }

  /** Revoke an active approval immediately */
  revokeAgentApproval(approvalId?: string): AgentWorkbenchPayload {
    return this.withTx(() => {
      const targetId =
        approvalId ||
        (
          this.db
            .prepare("SELECT approval_id FROM agent_approvals ORDER BY issued_at DESC, approval_id DESC LIMIT 1")
            .get() as { approval_id: string } | undefined
        )?.approval_id;
      if (!targetId) {
        throw new HttpError(404, "APPROVAL_NOT_FOUND", "No approval exists to revoke.");
      }
      const clockIso = this.loadAgentClock();
      this.db
        .prepare("UPDATE agent_approvals SET revoked_at = COALESCE(revoked_at, ?) WHERE approval_id = ?")
        .run(clockIso, targetId);
      return this.getAgentWorkbench();
    });
  }

  /**
   * Atomic merchant checkout execution inside a single SQLite BEGIN IMMEDIATE transaction.
   * Guarantees:
   *  - Mutated cart, expired approval, revoked approval, invalid signature -> ZERO orders created.
   *  - Two concurrent checkout retries for the exact same checkout + signed approval ->
   *    consume approval and create order atomically, BOTH return HTTP 200 resolving to the exact SAME orderId,
   *    with strictly ONE order row stored in SQLite.
   */
  submitAgentCheckout(input?: {
    approvalId?: string | null;
    overrideSignatureB64?: string;
  }): {
    httpStatus: number;
    decision: AgentCheckoutDecisionCode;
    reason: string;
    idempotentReplay: boolean;
    order: AgentOrderRecord | null;
    receipt: AgentDecisionReceiptRecord;
    workbench: AgentWorkbenchPayload;
  } {
    return this.withTx(() => {
      const publicKeyPem = this.getState("agent_public_key_pem")!;
      const clockIso = this.loadAgentClock();
      const clockMs = Date.parse(clockIso);
      const currentItems = this.loadAgentCart();
      const currentTotalCents = computeCartTotalCents(currentItems);
      const currentCartHash = computeCartHash(currentItems, "USD");

      const approvalRow = (
        input?.approvalId
          ? this.db
              .prepare("SELECT * FROM agent_approvals WHERE approval_id = ?")
              .get(input.approvalId)
          : this.db
              .prepare(
                "SELECT * FROM agent_approvals ORDER BY issued_at DESC, approval_id DESC LIMIT 1"
              )
              .get()
      ) as Record<string, unknown> | undefined;

      const recordReceipt = (params: {
        approvalId: string | null;
        decision: AgentCheckoutDecisionCode;
        httpStatus: number;
        reason: string;
        cartDiff?: ReturnType<typeof computeCartDiff>;
        orderId?: string | null;
        idempotentReplay?: boolean;
      }): AgentDecisionReceiptRecord => {
        const receiptId = this.nextReceiptId();
        const diff = params.cartDiff ?? [];
        const recordedAt = nowIso();
        this.db
          .prepare(
            `INSERT INTO agent_decision_receipts (
              receipt_id, checkout_id, approval_id, agent_id, decision,
              http_status, reason, cart_diff_json, order_id, idempotent_replay, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            receiptId,
            AGENT_CHECKOUT_ID,
            params.approvalId,
            SEED_AGENT_IDENTITY.agentId,
            params.decision,
            params.httpStatus,
            params.reason,
            JSON.stringify(diff),
            params.orderId ?? null,
            params.idempotentReplay ? 1 : 0,
            recordedAt
          );
        return {
          receiptId,
          checkoutId: AGENT_CHECKOUT_ID,
          approvalId: params.approvalId,
          agentId: SEED_AGENT_IDENTITY.agentId,
          decision: params.decision,
          httpStatus: params.httpStatus,
          reason: params.reason,
          cartDiff: diff,
          orderId: params.orderId ?? null,
          idempotentReplay: Boolean(params.idempotentReplay),
          recordedAt
        };
      };

      if (!approvalRow) {
        const reason =
          "No signed customer cart approval found for this checkout. Customer approval is required before an AI agent can submit payment.";
        const receipt = recordReceipt({
          approvalId: null,
          decision: "BLOCKED_NO_APPROVAL",
          httpStatus: 403,
          reason
        });
        return {
          httpStatus: 403,
          decision: "BLOCKED_NO_APPROVAL",
          reason,
          idempotentReplay: false,
          order: null,
          receipt,
          workbench: this.getAgentWorkbench()
        };
      }

      const approvalId = String(approvalRow.approval_id);
      const payload = JSON.parse(String(approvalRow.payload_json)) as SignedApprovalPayload;
      const sig = input?.overrideSignatureB64 ?? String(approvalRow.signature_b64);

      // 1. Cryptographic Ed25519 verification
      const sigOk = verifyApprovalSignature(payload, sig, publicKeyPem);
      if (!sigOk) {
        const reason = `Ed25519 signature verification failed for ${approvalId}. Zero orders created.`;
        const receipt = recordReceipt({
          approvalId,
          decision: "BLOCKED_SIGNATURE_INVALID",
          httpStatus: 403,
          reason
        });
        return {
          httpStatus: 403,
          decision: "BLOCKED_SIGNATURE_INVALID",
          reason,
          idempotentReplay: false,
          order: null,
          receipt,
          workbench: this.getAgentWorkbench()
        };
      }

      // 2. Check idempotent retry on an ALREADY CONSUMED approval for the EXACT same checkout & cart!
      const consumedAt = approvalRow.consumed_at ? String(approvalRow.consumed_at) : null;
      const consumedByOrderId = approvalRow.consumed_by_order_id
        ? String(approvalRow.consumed_by_order_id)
        : null;
      if (consumedAt && consumedByOrderId) {
        const existingOrderRow = this.db
          .prepare("SELECT * FROM agent_orders WHERE order_id = ?")
          .get(consumedByOrderId) as Record<string, unknown> | undefined;

        if (
          existingOrderRow &&
          String(existingOrderRow.checkout_id) === AGENT_CHECKOUT_ID &&
          String(existingOrderRow.cart_hash) === currentCartHash
        ) {
          const existingOrder: AgentOrderRecord = {
            orderId: String(existingOrderRow.order_id),
            checkoutId: String(existingOrderRow.checkout_id),
            approvalId: String(existingOrderRow.approval_id),
            agentId: String(existingOrderRow.agent_id),
            merchantId: String(existingOrderRow.merchant_id),
            customerName: String(existingOrderRow.customer_name),
            totalCents: Number(existingOrderRow.total_cents),
            currency: "USD",
            cartHash: String(existingOrderRow.cart_hash),
            items: JSON.parse(String(existingOrderRow.items_json)) as CartItem[],
            receiptHash: String(existingOrderRow.receipt_hash),
            createdAt: String(existingOrderRow.created_at)
          };
          const reason = `Idempotent concurrent retry resolved to existing persisted order ${existingOrder.orderId} for approval ${approvalId}. Exactly 1 order stored.`;
          const receipt = recordReceipt({
            approvalId,
            decision: "IDEMPOTENT_REPLAY_SAME_ORDER",
            httpStatus: 200,
            reason,
            orderId: existingOrder.orderId,
            idempotentReplay: true
          });
          return {
            httpStatus: 200,
            decision: "IDEMPOTENT_REPLAY_SAME_ORDER",
            reason,
            idempotentReplay: true,
            order: existingOrder,
            receipt,
            workbench: this.getAgentWorkbench()
          };
        }

        const reason = `Approval ${approvalId} was already consumed by order ${consumedByOrderId} and cannot be reused for a different cart or checkout.`;
        const receipt = recordReceipt({
          approvalId,
          decision: "BLOCKED_APPROVAL_ALREADY_CONSUMED",
          httpStatus: 409,
          reason
        });
        return {
          httpStatus: 409,
          decision: "BLOCKED_APPROVAL_ALREADY_CONSUMED",
          reason,
          idempotentReplay: false,
          order: null,
          receipt,
          workbench: this.getAgentWorkbench()
        };
      }

      // 3. Revocation check
      if (approvalRow.revoked_at) {
        const reason = `Customer revoked approval ${approvalId} at ${String(approvalRow.revoked_at)}. Checkout blocked; zero orders created.`;
        const receipt = recordReceipt({
          approvalId,
          decision: "BLOCKED_APPROVAL_REVOKED",
          httpStatus: 403,
          reason
        });
        return {
          httpStatus: 403,
          decision: "BLOCKED_APPROVAL_REVOKED",
          reason,
          idempotentReplay: false,
          order: null,
          receipt,
          workbench: this.getAgentWorkbench()
        };
      }

      // 4. Expiry check against simulated clock
      if (clockMs >= Date.parse(payload.expiresAt)) {
        const reason = `Approval ${approvalId} expired at ${payload.expiresAt} (current clock ${clockIso}). Fresh customer approval required; zero orders created.`;
        const receipt = recordReceipt({
          approvalId,
          decision: "BLOCKED_APPROVAL_EXPIRED",
          httpStatus: 403,
          reason
        });
        return {
          httpStatus: 403,
          decision: "BLOCKED_APPROVAL_EXPIRED",
          reason,
          idempotentReplay: false,
          order: null,
          receipt,
          workbench: this.getAgentWorkbench()
        };
      }

      // 5. Exact cart, total, currency, merchant & agent binding check
      if (
        payload.cartHash !== currentCartHash ||
        payload.totalCents !== currentTotalCents ||
        payload.merchantId !== AGENT_MERCHANT_ID ||
        payload.agentId !== SEED_AGENT_IDENTITY.agentId
      ) {
        const cartDiff = computeCartDiff(payload.items, currentItems);
        const reason = `Cart changed after customer signed ${approvalId} (${cartDiff.length} difference(s)). Fresh approval required before checkout; zero orders created.`;
        const receipt = recordReceipt({
          approvalId,
          decision: "REAPPROVAL_REQUIRED_CART_MUTATED",
          httpStatus: 409,
          reason,
          cartDiff
        });
        return {
          httpStatus: 409,
          decision: "REAPPROVAL_REQUIRED_CART_MUTATED",
          reason,
          idempotentReplay: false,
          order: null,
          receipt,
          workbench: this.getAgentWorkbench()
        };
      }

      // 6. Check if checkout_id already has an order under an earlier approval
      const existingCheckoutOrder = this.db
        .prepare("SELECT * FROM agent_orders WHERE checkout_id = ?")
        .get(AGENT_CHECKOUT_ID) as Record<string, unknown> | undefined;
      if (existingCheckoutOrder) {
        const existingOrder: AgentOrderRecord = {
          orderId: String(existingCheckoutOrder.order_id),
          checkoutId: String(existingCheckoutOrder.checkout_id),
          approvalId: String(existingCheckoutOrder.approval_id),
          agentId: String(existingCheckoutOrder.agent_id),
          merchantId: String(existingCheckoutOrder.merchant_id),
          customerName: String(existingCheckoutOrder.customer_name),
          totalCents: Number(existingCheckoutOrder.total_cents),
          currency: "USD",
          cartHash: String(existingCheckoutOrder.cart_hash),
          items: JSON.parse(String(existingCheckoutOrder.items_json)) as CartItem[],
          receiptHash: String(existingCheckoutOrder.receipt_hash),
          createdAt: String(existingCheckoutOrder.created_at)
        };
        const reason = `Checkout ${AGENT_CHECKOUT_ID} already completed as order ${existingOrder.orderId}.`;
        const receipt = recordReceipt({
          approvalId,
          decision: "IDEMPOTENT_REPLAY_SAME_ORDER",
          httpStatus: 200,
          reason,
          orderId: existingOrder.orderId,
          idempotentReplay: true
        });
        return {
          httpStatus: 200,
          decision: "IDEMPOTENT_REPLAY_SAME_ORDER",
          reason,
          idempotentReplay: true,
          order: existingOrder,
          receipt,
          workbench: this.getAgentWorkbench()
        };
      }

      // 7. Atomically consume approval AND persist strictly ONE order in the same BEGIN IMMEDIATE tx!
      const orderId = `ord_ns_${AGENT_CHECKOUT_ID.slice(-4)}_${approvalId.slice(-3)}`;
      const createdAt = nowIso();
      const receiptHash = crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            orderId,
            checkoutId: AGENT_CHECKOUT_ID,
            approvalId,
            agentId: SEED_AGENT_IDENTITY.agentId,
            cartHash: currentCartHash,
            totalCents: currentTotalCents,
            signatureB64: sig
          })
        )
        .digest("hex");

      const updateRes = this.db
        .prepare(
          `UPDATE agent_approvals
           SET consumed_at = ?, consumed_by_order_id = ?
           WHERE approval_id = ? AND consumed_at IS NULL AND revoked_at IS NULL`
        )
        .run(createdAt, orderId, approvalId);

      if (Number(updateRes.changes) !== 1) {
        throw new HttpError(
          409,
          "APPROVAL_CONFLICT",
          `Approval ${approvalId} could not be consumed atomically.`
        );
      }

      this.db
        .prepare(
          `INSERT INTO agent_orders (
            order_id, checkout_id, approval_id, agent_id, merchant_id,
            customer_name, total_cents, currency, cart_hash, items_json,
            receipt_hash, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?)`
        )
        .run(
          orderId,
          AGENT_CHECKOUT_ID,
          approvalId,
          SEED_AGENT_IDENTITY.agentId,
          AGENT_MERCHANT_ID,
          payload.customerName,
          currentTotalCents,
          currentCartHash,
          JSON.stringify(currentItems),
          receiptHash,
          createdAt
        );

      const order: AgentOrderRecord = {
        orderId,
        checkoutId: AGENT_CHECKOUT_ID,
        approvalId,
        agentId: SEED_AGENT_IDENTITY.agentId,
        merchantId: AGENT_MERCHANT_ID,
        customerName: payload.customerName,
        totalCents: currentTotalCents,
        currency: "USD",
        cartHash: currentCartHash,
        items: currentItems,
        receiptHash,
        createdAt
      };

      const reason = `Verified AI agent + valid Ed25519 customer approval ${approvalId} matched exact cart hash (${currentCartHash.slice(0, 12)}). Approval consumed atomically and order ${orderId} created.`;
      const receipt = recordReceipt({
        approvalId,
        decision: "APPROVED_ORDER_CREATED",
        httpStatus: 200,
        reason,
        orderId
      });

      return {
        httpStatus: 200,
        decision: "APPROVED_ORDER_CREATED",
        reason,
        idempotentReplay: false,
        order,
        receipt,
        workbench: this.getAgentWorkbench()
      };
    });
  }

  // Diagnostic ledger counts for automated tests & DB state verification
  getDbVerificationCounts(): {
    fraudEvents: number;
    fraudOutcomes: number;
    fraudReviews: number;
    approvedFraudReviews: number;
    sdkRuns: number;
    sdkCorrelatedEvents: number;
    sdkFailedEvents: number;
    agentApprovals: number;
    agentOrders: number;
    agentReceipts: number;
  } {
    const count = (sql: string) => (this.db.prepare(sql).get() as { c: number }).c;
    return {
      fraudEvents: count("SELECT COUNT(*) AS c FROM fs_events"),
      fraudOutcomes: count("SELECT COUNT(*) AS c FROM fs_outcome_events"),
      fraudReviews: count("SELECT COUNT(*) AS c FROM fs_reviews"),
      approvedFraudReviews: count("SELECT COUNT(*) AS c FROM fs_reviews WHERE verdict = 'APPROVED'"),
      sdkRuns: count("SELECT COUNT(*) AS c FROM sdk_rehearsal_runs"),
      sdkCorrelatedEvents: count(
        "SELECT COUNT(*) AS c FROM sdk_review_queue WHERE correlation_status = 'CORRELATED'"
      ),
      sdkFailedEvents: count(
        "SELECT COUNT(*) AS c FROM sdk_review_queue WHERE correlation_status = 'CORRELATION_FAILED'"
      ),
      agentApprovals: count("SELECT COUNT(*) AS c FROM agent_approvals"),
      agentOrders: count("SELECT COUNT(*) AS c FROM agent_orders"),
      agentReceipts: count("SELECT COUNT(*) AS c FROM agent_decision_receipts")
    };
  }
}
