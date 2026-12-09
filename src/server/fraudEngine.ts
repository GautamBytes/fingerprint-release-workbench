import crypto from "node:crypto";
import type {
  CohortMetrics,
  FraudOutcomeRecord,
  FraudScoreEventRow,
  FrozenReviewSummary,
  OutcomeStatus,
  ReleaseCriteria,
  ReleaseVerdict,
  ReviewBlocker
} from "../shared/types.js";
import { COHORT_LABELS, type SeedFraudEvent } from "./seedData.js";

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function resolveEffectiveOutcome(
  history: FraudOutcomeRecord[],
  cutoffIso: string,
  maxOutcomeSeq: number
): {
  effective: OutcomeStatus;
  filteredHistory: FraudOutcomeRecord[];
  hasReversedDispute: boolean;
} {
  const cutoffMs = Date.parse(cutoffIso);
  const filteredHistory = history
    .filter((h) => h.seq <= maxOutcomeSeq && Date.parse(h.recordedAt) <= cutoffMs)
    .sort((a, b) => a.seq - b.seq);

  if (filteredHistory.length === 0) {
    return { effective: "UNKNOWN", filteredHistory, hasReversedDispute: false };
  }

  const latest = filteredHistory[filteredHistory.length - 1];
  const hasReversedDispute = filteredHistory.some(
    (row, i) =>
      i > 0 &&
      filteredHistory[i - 1].outcomeStatus === "CONFIRMED_FRAUD" &&
      row.outcomeStatus === "CONFIRMED_LEGITIMATE"
  );

  return {
    effective: latest.outcomeStatus,
    filteredHistory,
    hasReversedDispute
  };
}

export function evaluateFrozenReview(params: {
  events: SeedFraudEvent[];
  outcomesByEvent: Map<string, FraudOutcomeRecord[]>;
  currentThreshold: number;
  candidateThreshold: number;
  outcomeCutoff: string;
  maxOutcomeSeq: number;
  criteria: ReleaseCriteria;
  currentModelVersion: string;
  candidateModelVersion: string;
  useCase: string;
}): {
  eventRows: FraudScoreEventRow[];
  summary: FrozenReviewSummary;
  verdict: Exclude<ReleaseVerdict, "APPROVED">;
  snapshotHash: string;
} {
  const sortedEvents = [...params.events].sort((a, b) => a.eventId.localeCompare(b.eventId));

  const eventRows: FraudScoreEventRow[] = sortedEvents.map((ev) => {
    const allHistory = params.outcomesByEvent.get(ev.eventId) ?? [];
    const { effective, filteredHistory, hasReversedDispute } = resolveEffectiveOutcome(
      allHistory,
      params.outcomeCutoff,
      params.maxOutcomeSeq
    );

    return {
      ...ev,
      effectiveOutcome: effective,
      outcomeHistory: filteredHistory,
      hasReversedDispute,
      currentChallenged: ev.currentScore >= params.currentThreshold,
      candidateChallenged: ev.candidateScore >= params.candidateThreshold
    };
  });

  // Group by cohort in deterministic order
  const cohortOrder = [
    "desktop_web_us",
    "android_mobile_web",
    "ios_app_mobile",
    "desktop_web_eu_new_checkout"
  ];
  const presentCohorts = Array.from(new Set(eventRows.map((e) => e.cohort))).sort((a, b) => {
    const ia = cohortOrder.indexOf(a);
    const ib = cohortOrder.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    return a.localeCompare(b);
  });

  const blockers: ReviewBlocker[] = [];
  const cohorts: CohortMetrics[] = [];

  for (const cohort of presentCohorts) {
    const rows = eventRows.filter((e) => e.cohort === cohort);
    const cohortLabel = COHORT_LABELS[cohort] ?? cohort;

    const fraudRows = rows.filter((r) => r.effectiveOutcome === "CONFIRMED_FRAUD");
    const legitRows = rows.filter((r) => r.effectiveOutcome === "CONFIRMED_LEGITIMATE");
    const pendingRows = rows.filter((r) => r.effectiveOutcome === "PENDING");
    const unknownRows = rows.filter((r) => r.effectiveOutcome === "UNKNOWN");

    const matureCount = fraudRows.length + legitRows.length;
    const outcomeCoveragePct = rows.length > 0 ? round1((matureCount / rows.length) * 100) : 0;

    const currentFraudDetected = fraudRows.filter((r) => r.currentChallenged).length;
    const candidateFraudDetected = fraudRows.filter((r) => r.candidateChallenged).length;
    const currentFraudDetectionPct =
      fraudRows.length > 0 ? round1((currentFraudDetected / fraudRows.length) * 100) : null;
    const candidateFraudDetectionPct =
      fraudRows.length > 0 ? round1((candidateFraudDetected / fraudRows.length) * 100) : null;

    const currentLegitChallengedRows = legitRows.filter((r) => r.currentChallenged);
    const candidateLegitChallengedRows = legitRows.filter((r) => r.candidateChallenged);
    const currentLegitChallenged = currentLegitChallengedRows.length;
    const candidateLegitChallenged = candidateLegitChallengedRows.length;

    const currentLegitChallengePct =
      legitRows.length > 0 ? round1((currentLegitChallenged / legitRows.length) * 100) : null;
    const candidateLegitChallengePct =
      legitRows.length > 0 ? round1((candidateLegitChallenged / legitRows.length) * 100) : null;
    const legitChallengeDeltaPct =
      currentLegitChallengePct !== null && candidateLegitChallengePct !== null
        ? round1(candidateLegitChallengePct - currentLegitChallengePct)
        : null;

    const breachReasons: string[] = [];
    let status: CohortMetrics["status"] = "PASS";
    let linkedEventIds: string[] = [];

    if (outcomeCoveragePct < params.criteria.minOutcomeCoveragePct) {
      status = "INSUFFICIENT_MATURITY";
      const immatureIds = [...pendingRows, ...unknownRows].map((r) => r.eventId);
      linkedEventIds = immatureIds;
      const detail = `${cohortLabel} has only ${matureCount}/${rows.length} (${outcomeCoveragePct}%) confirmed outcomes (${pendingRows.length} pending, ${unknownRows.length} unknown), below the ${params.criteria.minOutcomeCoveragePct}% maturity floor. Pending and unknown events are never treated as legitimate.`;
      breachReasons.push(detail);
      blockers.push({
        code: "COHORT_INSUFFICIENT_MATURITY",
        cohort,
        cohortLabel,
        title: `Insufficient outcome maturity in ${cohortLabel}`,
        detail,
        linkedEventIds: immatureIds
      });
    } else if (
      candidateLegitChallengePct !== null &&
      (candidateLegitChallengePct > params.criteria.maxLegitChallengeRatePct ||
        (legitChallengeDeltaPct !== null &&
          legitChallengeDeltaPct > params.criteria.maxLegitChallengeDeltaPct))
    ) {
      status = "BREACH_LEGIT_CHALLENGE";
      const breachedIds = candidateLegitChallengedRows.map((r) => r.eventId);
      linkedEventIds = breachedIds;
      const detail = `${cohortLabel} candidate challenges ${candidateLegitChallenged}/${legitRows.length} (${candidateLegitChallengePct}%) confirmed legitimate users vs ${currentLegitChallenged}/${legitRows.length} (${currentLegitChallengePct}%) current (${legitChallengeDeltaPct !== null && legitChallengeDeltaPct >= 0 ? "+" : ""}${legitChallengeDeltaPct}pp), breaching the ${params.criteria.maxLegitChallengeRatePct}% cohort limit and +${params.criteria.maxLegitChallengeDeltaPct}pp max regression.`;
      breachReasons.push(detail);
      blockers.push({
        code: "COHORT_LEGIT_CHALLENGE_BREACH",
        cohort,
        cohortLabel,
        title: `Legitimate-user challenge breach in ${cohortLabel}`,
        detail,
        linkedEventIds: breachedIds
      });
    }

    cohorts.push({
      cohort,
      cohortLabel,
      totalEvents: rows.length,
      confirmedFraudCount: fraudRows.length,
      confirmedLegitCount: legitRows.length,
      pendingCount: pendingRows.length,
      unknownCount: unknownRows.length,
      matureCount,
      outcomeCoveragePct,
      currentFraudDetected,
      candidateFraudDetected,
      currentFraudDetectionPct,
      candidateFraudDetectionPct,
      currentLegitChallenged,
      candidateLegitChallenged,
      currentLegitChallengePct,
      candidateLegitChallengePct,
      legitChallengeDeltaPct,
      status,
      breachReasons,
      linkedEventIds
    });
  }

  const totalFraudRows = eventRows.filter((r) => r.effectiveOutcome === "CONFIRMED_FRAUD");
  const totalLegitRows = eventRows.filter((r) => r.effectiveOutcome === "CONFIRMED_LEGITIMATE");
  const totalPendingCount = eventRows.filter((r) => r.effectiveOutcome === "PENDING").length;
  const totalUnknownCount = eventRows.filter((r) => r.effectiveOutcome === "UNKNOWN").length;
  const matureCount = totalFraudRows.length + totalLegitRows.length;
  const outcomeCoveragePct =
    eventRows.length > 0 ? round1((matureCount / eventRows.length) * 100) : 0;

  const currentFraudDetected = totalFraudRows.filter((r) => r.currentChallenged).length;
  const candidateFraudDetected = totalFraudRows.filter((r) => r.candidateChallenged).length;
  const currentFraudDetectionPct =
    totalFraudRows.length > 0 ? round1((currentFraudDetected / totalFraudRows.length) * 100) : null;
  const candidateFraudDetectionPct =
    totalFraudRows.length > 0
      ? round1((candidateFraudDetected / totalFraudRows.length) * 100)
      : null;

  const currentLegitChallenged = totalLegitRows.filter((r) => r.currentChallenged).length;
  const candidateLegitChallenged = totalLegitRows.filter((r) => r.candidateChallenged).length;
  const currentLegitChallengePct =
    totalLegitRows.length > 0
      ? round1((currentLegitChallenged / totalLegitRows.length) * 100)
      : null;
  const candidateLegitChallengePct =
    totalLegitRows.length > 0
      ? round1((candidateLegitChallenged / totalLegitRows.length) * 100)
      : null;

  if (
    currentFraudDetectionPct !== null &&
    candidateFraudDetectionPct !== null &&
    candidateFraudDetectionPct - currentFraudDetectionPct < params.criteria.minFraudDetectionGainPct
  ) {
    blockers.push({
      code: "INSUFFICIENT_FRAUD_DETECTION_GAIN",
      cohort: null,
      cohortLabel: null,
      title: "Candidate regresses overall fraud detection",
      detail: `Overall fraud detection moved from ${currentFraudDetectionPct}% to ${candidateFraudDetectionPct}%, below minimum required gain of ${params.criteria.minFraudDetectionGainPct}pp.`,
      linkedEventIds: totalFraudRows.filter((r) => !r.candidateChallenged).map((r) => r.eventId)
    });
  }

  const summary: FrozenReviewSummary = {
    totalEvents: eventRows.length,
    confirmedFraudCount: totalFraudRows.length,
    confirmedLegitCount: totalLegitRows.length,
    pendingCount: totalPendingCount,
    unknownCount: totalUnknownCount,
    matureCount,
    outcomeCoveragePct,
    currentFraudDetected,
    candidateFraudDetected,
    currentFraudDetectionPct,
    candidateFraudDetectionPct,
    currentLegitChallenged,
    candidateLegitChallenged,
    currentLegitChallengePct,
    candidateLegitChallengePct,
    cohorts,
    blockers
  };

  const verdict: Exclude<ReleaseVerdict, "APPROVED"> =
    blockers.length > 0 ? "HELD" : "READY_FOR_APPROVAL";

  const canonicalFrozenInput = {
    useCase: params.useCase,
    currentModelVersion: params.currentModelVersion,
    candidateModelVersion: params.candidateModelVersion,
    currentThreshold: params.currentThreshold,
    candidateThreshold: params.candidateThreshold,
    outcomeCutoff: params.outcomeCutoff,
    maxOutcomeSeq: params.maxOutcomeSeq,
    criteria: params.criteria,
    events: eventRows.map((e) => ({
      eventId: e.eventId,
      cohort: e.cohort,
      currentScore: e.currentScore,
      candidateScore: e.candidateScore,
      effectiveOutcome: e.effectiveOutcome,
      outcomeSeqs: e.outcomeHistory.map((h) => h.seq)
    })),
    verdict
  };

  const snapshotHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalFrozenInput))
    .digest("hex");

  return { eventRows, summary, verdict, snapshotHash };
}
