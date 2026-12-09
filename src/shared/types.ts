// =============================================================================
// Shared Types — Fingerprint Release Workbench (Independent Local Prototype)
// =============================================================================

export type FraudUseCase = "payment_fraud" | "account_takeover";

export type OutcomeStatus =
  | "CONFIRMED_FRAUD"
  | "CONFIRMED_LEGITIMATE"
  | "PENDING"
  | "UNKNOWN";

export interface EventSignals {
  vpn: boolean;
  tampering: boolean;
  incognito: boolean;
  suspectScore: number;
  deviceAgeDays: number;
  velocity24h: number;
  botDetected: boolean;
}

export interface FraudOutcomeRecord {
  seq: number;
  eventId: string;
  outcomeStatus: OutcomeStatus;
  recordedAt: string;
  source: string;
  reason: string;
  supersedesSeq: number | null;
}

export interface FraudScoreEventRow {
  eventId: string;
  useCase: FraudUseCase;
  cohort: string;
  cohortLabel: string;
  occurredAt: string;
  visitorId: string;
  customerHandle: string;
  amountUsd: number;
  currentModelVersion: string;
  currentScore: number;
  candidateModelVersion: string;
  candidateScore: number;
  signals: EventSignals;
  effectiveOutcome: OutcomeStatus;
  outcomeHistory: FraudOutcomeRecord[];
  hasReversedDispute: boolean;
  currentChallenged: boolean;
  candidateChallenged: boolean;
}

export interface ReleaseCriteria {
  maxLegitChallengeRatePct: number;
  maxLegitChallengeDeltaPct: number;
  minOutcomeCoveragePct: number;
  minFraudDetectionGainPct: number;
}

export interface CohortMetrics {
  cohort: string;
  cohortLabel: string;
  totalEvents: number;
  confirmedFraudCount: number;
  confirmedLegitCount: number;
  pendingCount: number;
  unknownCount: number;
  matureCount: number;
  outcomeCoveragePct: number;
  currentFraudDetected: number;
  candidateFraudDetected: number;
  currentFraudDetectionPct: number | null;
  candidateFraudDetectionPct: number | null;
  currentLegitChallenged: number;
  candidateLegitChallenged: number;
  currentLegitChallengePct: number | null;
  candidateLegitChallengePct: number | null;
  legitChallengeDeltaPct: number | null;
  status: "PASS" | "BREACH_LEGIT_CHALLENGE" | "INSUFFICIENT_MATURITY";
  breachReasons: string[];
  linkedEventIds: string[];
}

export interface ReviewBlocker {
  code:
    | "COHORT_LEGIT_CHALLENGE_BREACH"
    | "COHORT_INSUFFICIENT_MATURITY"
    | "OVERALL_LEGIT_CHALLENGE_BREACH"
    | "INSUFFICIENT_FRAUD_DETECTION_GAIN";
  cohort: string | null;
  cohortLabel: string | null;
  title: string;
  detail: string;
  linkedEventIds: string[];
}

export interface FrozenReviewSummary {
  totalEvents: number;
  confirmedFraudCount: number;
  confirmedLegitCount: number;
  pendingCount: number;
  unknownCount: number;
  matureCount: number;
  outcomeCoveragePct: number;
  currentFraudDetected: number;
  candidateFraudDetected: number;
  currentFraudDetectionPct: number | null;
  candidateFraudDetectionPct: number | null;
  currentLegitChallenged: number;
  candidateLegitChallenged: number;
  currentLegitChallengePct: number | null;
  candidateLegitChallengePct: number | null;
  cohorts: CohortMetrics[];
  blockers: ReviewBlocker[];
}

export type ReleaseVerdict = "HELD" | "READY_FOR_APPROVAL" | "APPROVED";

export interface FraudScoreReviewRecord {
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
  eventIds: string[];
  snapshotHash: string;
  verdict: ReleaseVerdict;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
  summary: FrozenReviewSummary;
}

export interface FraudScoreWorkbenchPayload {
  reviews: FraudScoreReviewRecord[];
  activeReviewId: string;
  latestOutcomeSeq: number;
  reversedDisputeCount: number;
  allOutcomesTail: FraudOutcomeRecord[];
}

export interface ReproducibilityCheckResult {
  reviewId: string;
  storedSnapshotHash: string;
  recomputedSnapshotHash: string;
  exactMatch: boolean;
  storedVerdict: ReleaseVerdict;
  recomputedVerdict: ReleaseVerdict;
  checkedAt: string;
  frozenEventCount: number;
  outcomeCutoff: string;
  maxOutcomeSeq: number;
}

// =============================================================================
// Workflow 2: SDK Upgrade Readiness (Commercial JS Agent v3 -> v4)
// =============================================================================

export type SdkAdapterMode = "v3_baseline" | "v4_broken" | "v4_corrected";

export type SdkTrafficProfile = "v3_baseline" | "v4_candidate" | "mixed_rollout";

/**
 * Lean browser `get()` response for mock JS Agent v3.
 * Custom metadata (`linkedId`, `tag`) is sent in `get()` options and returned on the
 * downstream Server API v3 / webhook event payload rather than echoed in full on the client.
 */
export interface MockFpV3BrowserGetResponse {
  requestId: string;
  visitorId: string;
  visitorFound: boolean;
  confidence: { score: number };
  /** Mock-only diagnostic field documenting simulated SDK version */
  _mockApiVersion: "v3";
}

/**
 * Lean browser `get()` response for mock JS Agent v4.
 * Per Fingerprint v4 docs, deprecated singular `tag` is still accepted for backward compatibility
 * (with `tags` taking precedence if both are provided) and persisted onto the Server API v4 / webhook event.
 */
export interface MockFpV4BrowserGetResponse {
  event_id: string;
  visitor_id: string;
  visitor_found: boolean;
  confidence: { score: number };
  /** Mock-only diagnostic field documenting simulated SDK version */
  _mockApiVersion: "v4";
  /** Mock-only non-blocking deprecation note when singular `tag` is passed to v4 `get()` */
  _mockDeprecationNotes?: string[];
}

export interface FieldMappingDiscrepancy {
  code:
    | "MISSING_EVENT_ID_MAPPING"
    | "MISSING_VISITOR_ID_MAPPING"
    | "MISSING_LINKED_ID_MAPPING"
    | "MISSING_TAGS_PATH_MAPPING";
  fieldExpectedByConsumer: string;
  fieldEmittedByV4: string;
  layer: "backend_webhook_consumer";
  detail: string;
}

export interface SdkReviewQueueItem {
  queueId: string;
  runId: string;
  journeyLabel: string;
  adapterMode: SdkAdapterMode;
  sdkVersion: "v3" | "v4";
  checkoutSessionId: string;
  expectedCartTotalUsd: number;
  checkoutHttpStatus: number;
  fpEventId: string;
  fpVisitorId: string;
  consumerEventId: string | null;
  consumerVisitorId: string | null;
  consumerLinkedId: string | null;
  consumerCheckoutSessionId: string | null;
  consumerCartTotalUsd: number | null;
  correlationStatus: "CORRELATED" | "CORRELATION_FAILED";
  discrepancies: FieldMappingDiscrepancy[];
  /** Null for legacy prior-schema queue rows captured before browser get() logging was added */
  browserGetPayload: Record<string, unknown> | null;
  fpServerPayload: Record<string, unknown>;
  consumerPayload: Record<string, unknown>;
  recordedAt: string;
}

export interface SdkRehearsalRunRecord {
  runId: string;
  trafficProfile: SdkTrafficProfile;
  v4AdapterMode: "v4_broken" | "v4_corrected";
  adapterEpoch: number;
  verdict: "IN_PROGRESS" | "BASELINE_PASS" | "UPGRADE_BLOCKED" | "UPGRADE_READY";
  summary: string;
  totalJourneys: number;
  checkout200Count: number;
  correlatedCount: number;
  failedCorrelationCount: number;
  createdAt: string;
  items: SdkReviewQueueItem[];
}

export interface SdkReadinessPayload {
  activeV4AdapterMode: "v4_broken" | "v4_corrected";
  activeAdapterEpoch: number;
  overallVerdict:
    | "NOT_RUN"
    | "BASELINE_ONLY"
    | "IN_PROGRESS"
    | "NEEDS_RERUN"
    | "UPGRADE_BLOCKED"
    | "UPGRADE_READY";
  verdictReason: string;
  historicalRun: SdkRehearsalRunRecord | null;
  runs: SdkRehearsalRunRecord[];
  reviewQueue: SdkReviewQueueItem[];
  v3ToV4SchemaDiff: Array<{
    concept: string;
    v3Shape: string;
    v4Shape: string;
    impact: string;
  }>;
}

// =============================================================================
// Workflow 3: Agent Action Receipts (AP2-Informed Local Proof of Concept)
// =============================================================================

export interface CartItem {
  sku: string;
  title: string;
  qty: number;
  unitPriceCents: number;
}

export interface SyntheticAgentIdentity {
  agentId: string;
  agentName: string;
  provider: string;
  verificationStatus: "VERIFIED_AI_AGENT";
  botCategory: "ai_assistant";
  visitorId: string;
  eventId: string;
  confidenceScore: number;
  perAgentRule: string;
  ipLocation: string;
}

export interface SignedApprovalPayload {
  protocol: "AP2-informed-local-poc/v1";
  approvalId: string;
  checkoutId: string;
  agentId: string;
  merchantId: string;
  customerId: string;
  customerName: string;
  currency: "USD";
  totalCents: number;
  maxSpendCents: number;
  cartHash: string;
  items: CartItem[];
  issuedAt: string;
  expiresAt: string;
  singleUseNonce: string;
}

export interface AgentApprovalRecord {
  approvalId: string;
  checkoutId: string;
  payload: SignedApprovalPayload;
  signatureB64: string;
  signatureAlgorithm: "Ed25519";
  signatureValid: boolean;
  status: "ACTIVE" | "CONSUMED" | "EXPIRED" | "REVOKED" | "SUPERSEDED";
  revokedAt: string | null;
  consumedAt: string | null;
  consumedByOrderId: string | null;
}

export interface CartDiffEntry {
  kind: "PRICE_CHANGED" | "QTY_CHANGED" | "ITEM_ADDED" | "ITEM_REMOVED" | "TOTAL_CHANGED";
  sku: string | null;
  title: string;
  approvedValue: string;
  currentValue: string;
}

export type AgentCheckoutDecisionCode =
  | "APPROVED_ORDER_CREATED"
  | "IDEMPOTENT_REPLAY_SAME_ORDER"
  | "REAPPROVAL_REQUIRED_CART_MUTATED"
  | "BLOCKED_APPROVAL_EXPIRED"
  | "BLOCKED_APPROVAL_REVOKED"
  | "BLOCKED_NO_APPROVAL"
  | "BLOCKED_SIGNATURE_INVALID"
  | "BLOCKED_APPROVAL_ALREADY_CONSUMED";

export interface AgentOrderRecord {
  orderId: string;
  checkoutId: string;
  approvalId: string;
  agentId: string;
  merchantId: string;
  customerName: string;
  totalCents: number;
  currency: "USD";
  cartHash: string;
  items: CartItem[];
  receiptHash: string;
  createdAt: string;
}

export interface AgentDecisionReceiptRecord {
  receiptId: string;
  checkoutId: string;
  approvalId: string | null;
  agentId: string;
  decision: AgentCheckoutDecisionCode;
  httpStatus: number;
  reason: string;
  cartDiff: CartDiffEntry[];
  orderId: string | null;
  idempotentReplay: boolean;
  recordedAt: string;
}

export interface AgentWorkbenchPayload {
  merchantName: string;
  merchantId: string;
  checkoutId: string;
  simulatedClockIso: string;
  agentIdentity: SyntheticAgentIdentity;
  publicKeyPem: string;
  currentCart: {
    items: CartItem[];
    totalCents: number;
    currency: "USD";
    cartHash: string;
  };
  approvals: AgentApprovalRecord[];
  activeApproval: AgentApprovalRecord | null;
  orders: AgentOrderRecord[];
  receipts: AgentDecisionReceiptRecord[];
}
