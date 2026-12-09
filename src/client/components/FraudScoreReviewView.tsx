import { useEffect, useState } from "react";
import type {
  FraudScoreEventRow,
  FraudScoreReviewRecord,
  FraudScoreWorkbenchPayload,
  ReproducibilityCheckResult
} from "../../shared/types";
import { ApiError, api } from "../api";

interface Props {
  data: FraudScoreWorkbenchPayload;
  onUpdated: (next: FraudScoreWorkbenchPayload) => void;
}

function fmtPct(v: number | null): string {
  return v === null ? "—" : `${v.toFixed(1)}%`;
}

export function FraudScoreReviewView({ data, onUpdated }: Props) {
  const [selectedReviewId, setSelectedReviewId] = useState<string>(
    data.reviews[0]?.reviewId ?? "rev_pf_held_01"
  );
  const [drillTitle, setDrillTitle] = useState<string | null>(null);
  const [drillEvents, setDrillEvents] = useState<FraudScoreEventRow[]>([]);
  const [drillLoading, setDrillLoading] = useState(false);
  const [verifyResult, setVerifyResult] = useState<ReproducibilityCheckResult | null>(null);
  const [feedback, setFeedback] = useState<{
    tone: "green" | "amber" | "red" | "blue";
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!data.reviews.some((r) => r.reviewId === selectedReviewId) && data.reviews[0]) {
      setSelectedReviewId(data.reviews[0].reviewId);
    }
  }, [data.reviews, selectedReviewId]);

  const review: FraudScoreReviewRecord =
    data.reviews.find((r) => r.reviewId === selectedReviewId) ?? data.reviews[0];

  useEffect(() => {
    setDrillTitle(null);
    setDrillEvents([]);
    setVerifyResult(null);
  }, [review.reviewId]);

  async function openDrillDown(
    title: string,
    params: { cohort?: string; outcome?: string; eventIds?: string[]; onlyChallenged?: boolean }
  ) {
    setDrillLoading(true);
    setDrillTitle(title);
    try {
      const res = await api.getFraudReviewEvents(review.reviewId, params);
      setDrillEvents(res.events);
    } finally {
      setDrillLoading(false);
    }
  }

  async function handleVerifyReproducibility() {
    setBusy(true);
    setFeedback(null);
    try {
      const check = await api.verifyFraudReview(review.reviewId);
      setVerifyResult(check);
      setFeedback({
        tone: check.exactMatch ? "green" : "red",
        text: check.exactMatch
          ? `Reproducibility verified: recomputed SHA-256 snapshot (${check.recomputedSnapshotHash.slice(0, 16)}) and verdict (${check.recomputedVerdict}) match the frozen record exactly.`
          : "Reproducibility mismatch detected!"
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleApproveRelease() {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.approveFraudReview(
        review.reviewId,
        "Elena Vance (Senior Fraud Analyst)"
      );
      onUpdated(res.workbench);
      setFeedback({
        tone: "green",
        text: `Approved for Promotion: ${res.review.candidateModelVersion} (${res.review.useCase}) recorded in SQLite WAL by ${res.review.approvedBy}.`
      });
    } catch (err) {
      if (err instanceof ApiError) {
        setFeedback({
          tone: "red",
          text: `[${err.status} ${err.code}] ${err.message}`
        });
      } else {
        setFeedback({ tone: "red", text: String(err) });
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleAppendDisputeReversal() {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.appendOutcomeCorrection({
        eventId: "ev_pf_003",
        outcomeStatus: "CONFIRMED_LEGITIMATE",
        source: "dispute_representment_won",
        reason:
          "Append-only dispute reversal: issuer overturned chargeback after signed delivery proof.",
        recordedAt: "2026-12-07T14:20:00Z"
      });
      onUpdated(res.workbench);
      setFeedback({
        tone: "blue",
        text: `Appended outcome correction seq #${res.appended.seq} for ev_pf_003 (CONFIRMED_FRAUD -> CONFIRMED_LEGITIMATE). Original frozen review rev_pf_held_01 stays bit-for-bit unchanged; create a new Dec 9 review to see the updated denominator.`
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateNewPaymentReview() {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.createNewFraudReview({
        useCase: "payment_fraud",
        candidateThreshold: 70,
        outcomeCutoff: "2026-12-09T00:00:00Z"
      });
      onUpdated(res.workbench);
      setSelectedReviewId(res.review.reviewId);
      setFeedback({
        tone: "blue",
        text: `Created new frozen review ${res.review.reviewId} (cutoff 2026-12-09, max outcome seq #${res.review.maxOutcomeSeq}). Reversed disputes recorded after Dec 1 now apply here while rev_pf_held_01 remains untouched.`
      });
    } finally {
      setBusy(false);
    }
  }

  const s = review.summary;
  const verdictBadgeClass =
    review.verdict === "APPROVED"
      ? "badge-green"
      : review.verdict === "READY_FOR_APPROVAL"
        ? "badge-blue"
        : "badge-amber";

  return (
    <div className="stack-lg">
      {/* Multi-Label Review Selector (Separate Decisions for Payment Fraud vs Account Takeover) */}
      <section className="card stack-md">
        <div className="row-between">
          <div>
            <div className="eyebrow">Fraud Score · Multi-Label Release Governance</div>
            <h2 className="section-title" style={{ marginTop: 4 }}>
              {review.title}
            </h2>
            <p className="section-sub">
              Comparing <strong>{review.currentModelVersion}</strong> (current) vs{" "}
              <strong>{review.candidateModelVersion}</strong> (candidate) at threshold{" "}
              <span className="mono">{review.candidateThreshold}</span> · Separate release gate for{" "}
              <strong>
                {review.useCase === "payment_fraud" ? "Payment Fraud" : "Account Takeover"}
              </strong>
            </p>
          </div>
          <div className="row">
            <span className={`badge ${verdictBadgeClass}`} data-testid="review-verdict-badge">
              Verdict:{" "}
              {review.verdict === "APPROVED"
                ? "APPROVED FOR PROMOTION"
                : review.verdict.replace(/_/g, " ")}
            </span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleVerifyReproducibility()}
              disabled={busy}
              data-testid="verify-reproducibility-btn"
            >
              Reproduce & Verify Snapshot
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void handleApproveRelease()}
              disabled={busy || review.verdict === "APPROVED"}
              data-testid="approve-release-btn"
            >
              {review.verdict === "APPROVED"
                ? "Approved for Promotion"
                : "Approve for Promotion"}
            </button>
          </div>
        </div>

        {/* Review Switcher Pills */}
        <div className="row" role="group" aria-label="Select fraud score release review">
          {data.reviews.map((r) => (
            <button
              key={r.reviewId}
              type="button"
              className={`btn btn-sm ${r.reviewId === review.reviewId ? "btn-dark" : ""}`}
              onClick={() => setSelectedReviewId(r.reviewId)}
              data-testid={`select-review-${r.reviewId}`}
            >
              <span>
                {r.useCase === "payment_fraud" ? "Payment Fraud" : "Account Takeover"} (
                {r.reviewId})
              </span>
              <span
                className={`badge ${
                  r.verdict === "APPROVED"
                    ? "badge-green"
                    : r.verdict === "READY_FOR_APPROVAL"
                      ? "badge-blue"
                      : "badge-amber"
                }`}
              >
                {r.verdict === "APPROVED"
                  ? "APPROVED FOR PROMOTION"
                  : r.verdict.replace(/_/g, " ")}
              </span>
            </button>
          ))}
        </div>

        {feedback && (
          <div
            className={`callout callout-${feedback.tone} row-between`}
            role="status"
            data-testid="fraud-feedback"
          >
            <span>{feedback.text}</span>
            <button type="button" className="btn btn-sm" onClick={() => setFeedback(null)}>
              Dismiss
            </button>
          </div>
        )}

        {review.verdict === "APPROVED" && (
          <div className="callout callout-green" data-testid="approved-banner">
            <strong>Approved for Promotion:</strong> {review.candidateModelVersion} approved for
            promotion by <strong>{review.approvedBy}</strong> at{" "}
            <span className="mono">{review.approvedAt}</span>. Payment Fraud and Account Takeover
            release decisions remain independent.
          </div>
        )}

        {/* Active Release Blockers (HELD state) */}
        {s.blockers.length > 0 && (
          <div className="stack-sm" data-testid="release-blockers">
            <div className="eyebrow">
              Promotion Held — {s.blockers.length} Release Gate Blocker(s)
            </div>
            {s.blockers.map((b) => (
              <div
                key={`${b.code}_${b.cohort ?? "all"}`}
                className={`callout ${
                  b.code === "COHORT_LEGIT_CHALLENGE_BREACH" ? "callout-red" : "callout-amber"
                } row-between`}
              >
                <div style={{ flex: "1 1 320px" }}>
                  <strong>{b.title}:</strong> {b.detail}
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void openDrillDown(`${b.title} (${b.linkedEventIds.length} events)`, {
                      eventIds: b.linkedEventIds
                    })
                  }
                  data-testid={`drill-blocker-${b.cohort ?? b.code}`}
                >
                  Inspect {b.linkedEventIds.length} Linked Events
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Overall Comparison KPI Strip (Explicit Denominators + Pending/Unknown Separation) */}
        <div className="kpi-strip">
          <div className="kpi-box">
            <div className="eyebrow">Overall Fraud Detection</div>
            <div className="kpi-value tabular">
              {fmtPct(s.currentFraudDetectionPct)} → {fmtPct(s.candidateFraudDetectionPct)}
            </div>
            <div className="kpi-sub tabular">
              Current {s.currentFraudDetected}/{s.confirmedFraudCount} vs Candidate{" "}
              {s.candidateFraudDetected}/{s.confirmedFraudCount} confirmed fraud
            </div>
          </div>

          <div className="kpi-box">
            <div className="eyebrow">Overall Legit Challenged</div>
            <div className="kpi-value tabular">
              {fmtPct(s.currentLegitChallengePct)} → {fmtPct(s.candidateLegitChallengePct)}
            </div>
            <div className="kpi-sub tabular">
              Current {s.currentLegitChallenged}/{s.confirmedLegitCount} vs Candidate{" "}
              {s.candidateLegitChallenged}/{s.confirmedLegitCount} confirmed legit
            </div>
          </div>

          <div className="kpi-box">
            <div className="eyebrow">Confirmed Outcome Coverage</div>
            <div className="kpi-value tabular">{fmtPct(s.outcomeCoveragePct)}</div>
            <div className="kpi-sub tabular">
              {s.matureCount}/{s.totalEvents} mature ·{" "}
              <strong>
                {s.pendingCount} pending, {s.unknownCount} unknown
              </strong>{" "}
              (excluded from legit)
            </div>
          </div>

          <div className="kpi-box">
            <div className="eyebrow">Frozen Snapshot Hash</div>
            <div className="kpi-value mono" style={{ fontSize: 15 }}>
              {review.snapshotHash.slice(0, 14)}…
            </div>
            <div className="kpi-sub mono">
              Cutoff {review.outcomeCutoff.slice(0, 10)} · seq ≤ #{review.maxOutcomeSeq}
            </div>
          </div>
        </div>

        {/* Frozen Criteria & Reproducibility Strip */}
        <div className="card-subtle row-between">
          <div className="meta-muted">
            <strong>Frozen Criteria:</strong> Cohort legit challenge ≤{" "}
            <span className="mono">{review.criteria.maxLegitChallengeRatePct}%</span> · Max delta ≤{" "}
            <span className="mono">+{review.criteria.maxLegitChallengeDeltaPct}pp</span> · Min
            cohort outcome coverage ≥{" "}
            <span className="mono">{review.criteria.minOutcomeCoveragePct}%</span> · Frozen events:{" "}
            <span className="mono">{review.eventIds.length}</span>
          </div>
          {verifyResult && (
            <span
              className={`badge ${verifyResult.exactMatch ? "badge-green" : "badge-red"}`}
              data-testid="reproducibility-badge"
            >
              {verifyResult.exactMatch
                ? `Reproduced · Exact Hash Match (${verifyResult.recomputedSnapshotHash.slice(0, 10)})`
                : "Hash Mismatch"}
            </span>
          )}
        </div>
      </section>

      {/* Cohort Breakdown Table */}
      <section className="card stack-md">
        <div className="row-between">
          <div>
            <h3 className="card-title">Cohort Breakdown & Outcome Maturity</h3>
            <p className="section-sub">
              Every denominator excludes pending and unknown outcomes so immature cohorts never
              artificially dilute challenge rates.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void openDrillDown(`All Frozen Events (${review.eventIds.length})`, {})}
          >
            View All {review.eventIds.length} Frozen Events
          </button>
        </div>

        <div
          className="table-scroll"
          role="region"
          aria-label="Cohort fraud score comparison"
          tabIndex={0}
        >
          <table className="data-table">
            <thead>
              <tr>
                <th>Cohort</th>
                <th>Outcome Coverage</th>
                <th>Pending / Unknown</th>
                <th>Fraud Detection (Cur → Cand)</th>
                <th>Legit Challenged (Cur → Cand)</th>
                <th>Gate Status</th>
                <th>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {s.cohorts.map((c) => (
                <tr
                  key={c.cohort}
                  className={c.status !== "PASS" ? "row-highlight" : ""}
                  data-testid={`cohort-row-${c.cohort}`}
                >
                  <td>
                    <div style={{ fontWeight: 600 }}>{c.cohortLabel}</div>
                    <div className="meta-muted mono">{c.cohort}</div>
                  </td>
                  <td className="tabular">
                    <strong>{fmtPct(c.outcomeCoveragePct)}</strong>
                    <div className="meta-muted">
                      {c.matureCount}/{c.totalEvents} ({c.confirmedFraudCount} fraud,{" "}
                      {c.confirmedLegitCount} legit)
                    </div>
                  </td>
                  <td className="tabular">
                    <span>
                      {c.pendingCount} pending · {c.unknownCount} unknown
                    </span>
                    <div className="meta-muted">Kept separate</div>
                  </td>
                  <td className="tabular">
                    <strong>
                      {fmtPct(c.currentFraudDetectionPct)} → {fmtPct(c.candidateFraudDetectionPct)}
                    </strong>
                    <div className="meta-muted">
                      {c.currentFraudDetected}/{c.confirmedFraudCount} → {c.candidateFraudDetected}/
                      {c.confirmedFraudCount}
                    </div>
                  </td>
                  <td className="tabular">
                    <strong>
                      {fmtPct(c.currentLegitChallengePct)} → {fmtPct(c.candidateLegitChallengePct)}
                    </strong>
                    <div className="meta-muted">
                      {c.currentLegitChallenged}/{c.confirmedLegitCount} →{" "}
                      {c.candidateLegitChallenged}/{c.confirmedLegitCount} (
                      {c.legitChallengeDeltaPct !== null
                        ? `${c.legitChallengeDeltaPct >= 0 ? "+" : ""}${c.legitChallengeDeltaPct.toFixed(1)}pp`
                        : "—"}
                      )
                    </div>
                  </td>
                  <td>
                    {c.status === "PASS" && <span className="badge badge-green">PASS</span>}
                    {c.status === "BREACH_LEGIT_CHALLENGE" && (
                      <span className="badge badge-red">BREACH: LEGIT CHALLENGE</span>
                    )}
                    {c.status === "INSUFFICIENT_MATURITY" && (
                      <span className="badge badge-amber">HOLD: IMMATURE OUTCOMES</span>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void openDrillDown(
                          c.linkedEventIds.length > 0
                            ? `${c.cohortLabel} — Triggering Events (${c.linkedEventIds.length})`
                            : `${c.cohortLabel} — All Events (${c.totalEvents})`,
                          c.linkedEventIds.length > 0
                            ? { eventIds: c.linkedEventIds }
                            : { cohort: c.cohort }
                        )
                      }
                      data-testid={`inspect-cohort-${c.cohort}`}
                    >
                      {c.linkedEventIds.length > 0
                        ? `Inspect ${c.linkedEventIds.length}`
                        : `Inspect ${c.totalEvents}`}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Underlying Event Evidence Drill-Down */}
      {drillTitle && (
        <section className="card stack-md" data-testid="event-drilldown-panel">
          <div className="row-between">
            <div>
              <div className="eyebrow">Frozen Event Evidence Drill-Down</div>
              <h3 className="card-title" style={{ marginTop: 2 }}>
                {drillTitle}
              </h3>
            </div>
            <button type="button" className="btn btn-sm" onClick={() => setDrillTitle(null)}>
              Close Drill-Down
            </button>
          </div>

          {drillLoading ? (
            <div className="meta-muted">Loading frozen event records...</div>
          ) : (
            <div
              className="table-scroll"
              role="region"
              aria-label="Underlying frozen events"
              tabIndex={0}
            >
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Event & Visitor</th>
                    <th>Cohort</th>
                    <th>Scores (Cur → Cand)</th>
                    <th>Effective Outcome (As of Cutoff)</th>
                    <th>Signals & Outcome Audit Trail</th>
                  </tr>
                </thead>
                <tbody>
                  {drillEvents.map((ev) => (
                    <tr key={ev.eventId}>
                      <td>
                        <div className="mono" style={{ fontWeight: 600 }}>
                          {ev.eventId}
                        </div>
                        <div className="meta-muted mono">{ev.visitorId}</div>
                        <div className="meta-muted">{ev.occurredAt}</div>
                      </td>
                      <td>
                        <div>{ev.cohortLabel}</div>
                        {ev.amountUsd > 0 && (
                          <div className="meta-muted tabular">${ev.amountUsd.toFixed(0)} USD</div>
                        )}
                      </td>
                      <td className="mono tabular">
                        <strong>
                          {ev.currentScore} → {ev.candidateScore}
                        </strong>
                        <div className="meta-muted">
                          {ev.currentChallenged ? "Challenged" : "Allowed"} →{" "}
                          {ev.candidateChallenged ? "Challenged" : "Allowed"}
                        </div>
                      </td>
                      <td>
                        <span
                          className={`badge ${
                            ev.effectiveOutcome === "CONFIRMED_FRAUD"
                              ? "badge-red"
                              : ev.effectiveOutcome === "CONFIRMED_LEGITIMATE"
                                ? "badge-green"
                                : "badge-amber"
                          }`}
                        >
                          {ev.effectiveOutcome}
                        </span>
                        {ev.hasReversedDispute && (
                          <div style={{ marginTop: 4 }}>
                            <span className="badge badge-blue">Reversed Dispute</span>
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="meta-muted">
                          VPN: {ev.signals.vpn ? "Yes" : "No"} · Tampering:{" "}
                          {ev.signals.tampering ? "Yes" : "No"} · Device Age:{" "}
                          {ev.signals.deviceAgeDays}d · Velocity24h: {ev.signals.velocity24h}
                        </div>
                        {ev.outcomeHistory.map((h) => (
                          <div key={h.seq} style={{ fontSize: 12, marginTop: 3 }}>
                            <span className="mono">#{h.seq}</span> [{h.outcomeStatus}]{" "}
                            {h.recordedAt.slice(0, 10)}: {h.reason}
                          </div>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Visually Separated Simulator & Append-Only Outcome Correction Controls */}
      <section className="simulator-zone" data-testid="fraud-simulator-zone">
        <div className="row-between">
          <div className="row">
            <span className="simulator-tag">Simulated Outcome Feed · Demo Controls Only</span>
            <strong>Append-Only Reversed Dispute & New Snapshot Re-Evaluation</strong>
          </div>
          <span className="meta-muted mono">
            Latest outcome seq #{data.latestOutcomeSeq} · {data.reversedDisputeCount} reversal(s)
          </span>
        </div>

        <p className="meta-muted" style={{ margin: 0 }}>
          Seeded dispute reversal <span className="mono">ev_pf_031</span> was recorded on{" "}
          <span className="mono">2026-12-04</span> (after <span className="mono">rev_pf_held_01</span>
          ’s <span className="mono">2026-12-01</span> cutoff). Appending corrections never mutates
          earlier frozen reviews—a new review created with a later cutoff picks up the reversal
          cleanly.
        </p>

        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleAppendDisputeReversal()}
            disabled={busy}
            data-testid="append-reversal-btn"
          >
            Append Reversed Dispute (ev_pf_003: Fraud → Legit)
          </button>
          <button
            type="button"
            className="btn btn-dark btn-sm"
            onClick={() => void handleCreateNewPaymentReview()}
            disabled={busy}
            data-testid="create-new-review-btn"
          >
            Create New Frozen Payment Review (Cutoff 2026-12-09)
          </button>
        </div>

        {data.allOutcomesTail.length > 0 && (
          <div className="card-subtle stack-sm">
            <div className="eyebrow">Append-Only Outcome Corrections Log</div>
            {data.allOutcomesTail.map((o) => (
              <div key={o.seq} style={{ fontSize: 12.5 }}>
                <span className="mono">seq #{o.seq}</span> (supersedes{" "}
                <span className="mono">#{o.supersedesSeq}</span>) ·{" "}
                <strong className="mono">{o.eventId}</strong> →{" "}
                <span className="badge badge-blue">{o.outcomeStatus}</span> ·{" "}
                <span className="mono">{o.recordedAt}</span> — {o.reason}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
