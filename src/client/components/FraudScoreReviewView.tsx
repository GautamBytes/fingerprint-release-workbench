import "./fraud.css";
import { useEffect, useRef, useState } from "react";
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
  const drill = useRef<HTMLDialogElement>(null);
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

  useEffect(() => {
    if (drillTitle) drill.current?.showModal();
  }, [drillTitle]);

  async function openDrillDown(
    title: string,
    params: { cohort?: string; outcome?: string; eventIds?: string[]; onlyChallenged?: boolean }
  ) {
    setDrillLoading(true);
    setDrillEvents([]);
    setDrillTitle(title);
    try {
      const res = await api.getFraudReviewEvents(review.reviewId, params);
      setDrillEvents(res.events);
    } catch (error) {
      setDrillTitle(null);
      setFeedback({ tone: "red", text: String(error) });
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
          ? `Snapshot verified. The verdict and SHA-256 digest match the frozen record.`
          : "Reproducibility mismatch detected!"
      });
    } catch (error) {
      setFeedback({ tone: "red", text: String(error) });
    } finally {
      setBusy(false);
    }
  }

  async function handleApproveRelease() {
    setBusy(true);
    setFeedback(null);
    try {
      const res = await api.approveFraudReview(review.reviewId, "Elena Vance (Senior Fraud Analyst)");
      onUpdated(res.workbench);
      setFeedback({
        tone: "green",
        text: `Approval recorded by ${res.review.approvedBy}.`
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
        reason: "Append-only dispute reversal: issuer overturned chargeback after signed delivery proof.",
        recordedAt: "2026-12-07T14:20:00Z"
      });
      onUpdated(res.workbench);
      setFeedback({
        tone: "blue",
        text: `Dispute reversed for ev_pf_003. The original review is unchanged. Create a Dec 9 snapshot to include the new outcome.`
      });
    } catch (error) {
      setFeedback({ tone: "red", text: String(error) });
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
        text: `Dec 9 snapshot created through outcome #${res.review.maxOutcomeSeq}. Select the original snapshot to compare.`
      });
    } catch (error) {
      setFeedback({ tone: "red", text: String(error) });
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

  const payment = review.useCase === "payment_fraud";
  const held = review.verdict === "HELD";
  const approved = review.verdict === "APPROVED";

  return (
    <div className="fr-review stack-md">
      <div className="row-between">
        <div>
          <h2>Fraud score review</h2>
          <p className="section-sub">Compare models on the same {s.totalEvents} events before promotion.</p>
        </div>
        <div className="fr-switch" role="group" aria-label="Select fraud score release review">
          {data.reviews.map((r) => (
            <button
              key={r.reviewId}
              type="button"
              disabled={busy}
              aria-pressed={review.reviewId === r.reviewId}
              data-testid={`select-review-${r.reviewId}`}
              onClick={() => {
                setSelectedReviewId(r.reviewId);
                setFeedback(null);
              }}
            >
              {r.useCase === "payment_fraud" ? "Payment Fraud" : "Account Takeover"}
              {r.useCase === "payment_fraud" && data.reviews.length > 2 && (
                <small>
                  {" "}
                  · {r.outcomeCutoff.slice(5, 10)}{" "}
                  {r.reviewId.startsWith("rev_pf_held") ? "" : "#" + r.maxOutcomeSeq}
                </small>
              )}
            </button>
          ))}
        </div>
      </div>
      <section className="fr-summary card">
        <div className="row-between">
          <div className="row">
            <span className={`badge ${verdictBadgeClass}`} data-testid="review-verdict-badge">
              {held ? "HELD" : approved ? "APPROVED FOR PROMOTION" : "READY FOR APPROVAL"}
            </span>
            <strong className="mono">
              {review.currentModelVersion} → {review.candidateModelVersion}
            </strong>
            <span className="meta-muted">Threshold {review.candidateThreshold}</span>
          </div>
          <div className="row">
            <button
              className="btn"
              disabled={busy}
              data-testid="verify-reproducibility-btn"
              onClick={handleVerifyReproducibility}
            >
              Verify snapshot
            </button>
            <button
              className="btn btn-primary"
              disabled={busy || approved}
              data-testid="approve-release-btn"
              onClick={handleApproveRelease}
            >
              {approved ? "Approved for Promotion" : "Approve for Promotion"}
            </button>
          </div>
        </div>
        <div className="fr-metrics">
          <div>
            Fraud detected
            <strong>
              {fmtPct(s.currentFraudDetectionPct)} → <em>{fmtPct(s.candidateFraudDetectionPct)}</em>
            </strong>
            <small>
              {s.currentFraudDetected} → {s.candidateFraudDetected} of {s.confirmedFraudCount} confirmed
              fraud cases
            </small>
          </div>
          <div>
            Legitimate customers challenged
            <strong>
              {fmtPct(s.currentLegitChallengePct)} → <em>{fmtPct(s.candidateLegitChallengePct)}</em>
            </strong>
            <small>
              {s.currentLegitChallenged} → {s.candidateLegitChallenged} of {s.confirmedLegitCount}{" "}
              legitimate customers
            </small>
          </div>
          <div>
            Confirmed outcomes
            <strong>{fmtPct(s.outcomeCoveragePct)}</strong>
            <small>
              {s.matureCount} confirmed · {s.pendingCount} pending · {s.unknownCount} unknown
            </small>
          </div>
        </div>
      </section>
      {feedback && (
        <div
          className={`callout callout-${feedback.tone} row-between`}
          data-testid="fraud-feedback"
          role="status"
        >
          <span>{feedback.text}</span>
          <button className="btn btn-sm" onClick={() => setFeedback(null)}>
            Dismiss
          </button>
        </div>
      )}
      {approved && (
        <div className="callout callout-green" data-testid="approved-banner">
          Approved for Promotion · {review.candidateModelVersion} · {review.approvedBy} ·{" "}
          {review.approvedAt}
        </div>
      )}
      {held && (
        <div className="fr-reasons" data-testid="release-blockers">
          {s.blockers.map((b) => {
            const group = s.cohorts.find((c) => c.cohort === b.cohort);
            const breach = b.code === "COHORT_LEGIT_CHALLENGE_BREACH";
            return (
              <article className="card" key={b.code + b.cohort}>
                <div className="row-between">
                  <b>{b.cohortLabel || b.title}</b>
                  <span className={breach ? "badge badge-red" : "badge badge-amber"}>
                    {breach ? "Too many challenges" : group ? "Missing outcomes" : "Below target"}
                  </span>
                </div>
                {group ? (
                  <>
                    <h3>
                      {breach
                        ? `${fmtPct(group.currentLegitChallengePct)} → ${fmtPct(group.candidateLegitChallengePct)} challenged`
                        : `${group.matureCount} of ${group.totalEvents} outcomes confirmed`}
                    </h3>
                    <div className="fr-units" aria-hidden="true">
                      {Array.from(
                        { length: breach ? group.confirmedLegitCount : group.totalEvents },
                        (_, i) => (
                          <i
                            key={i}
                            className={
                              breach
                                ? i < group.currentLegitChallenged
                                  ? "old"
                                  : i < group.candidateLegitChallenged
                                    ? "added"
                                    : ""
                                : i < group.matureCount
                                  ? "old"
                                  : i < group.matureCount + group.pendingCount
                                    ? "pending"
                                    : ""
                            }
                          />
                        )
                      )}
                    </div>
                    <p>
                      {breach
                        ? `${group.currentLegitChallenged} → ${group.candidateLegitChallenged} of ${group.confirmedLegitCount} legitimate customers · ${review.criteria.maxLegitChallengeRatePct}% limit`
                        : `${group.pendingCount} pending · ${group.unknownCount} unknown · ${review.criteria.minOutcomeCoveragePct}% coverage required`}
                    </p>
                  </>
                ) : (
                  <p>{b.detail}</p>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void openDrillDown(b.cohortLabel || b.title, { eventIds: b.linkedEventIds })
                  }
                  data-testid={`drill-blocker-${b.cohort ?? b.code}`}
                >
                  Inspect {b.linkedEventIds.length} Linked Events
                </button>
              </article>
            );
          })}
        </div>
      )}
      <div className="fr-audit row-between">
        <span className="mono">
          Snapshot · {review.outcomeCutoff.slice(0, 10)} · {review.snapshotHash.slice(0, 12)}
        </span>
        {verifyResult && (
          <span
            className={`badge ${verifyResult.exactMatch ? "badge-green" : "badge-red"}`}
            data-testid="reproducibility-badge"
          >
            {verifyResult.exactMatch ? "Reproduced · Exact Hash Match" : "Hash Mismatch"}
          </span>
        )}
        {payment && (
          <div className="row">
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleAppendDisputeReversal}
              disabled={busy || data.allOutcomesTail.some((o) => o.eventId === "ev_pf_003")}
              data-testid="append-reversal-btn"
            >
              Reverse dispute · ev_pf_003
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleCreateNewPaymentReview}
              disabled={busy}
              data-testid="create-new-review-btn"
            >
              New Dec 9 snapshot
            </button>
          </div>
        )}
      </div>
      <details className="card fr-matrix">
        <summary>All cohorts &amp; release criteria</summary>
        <p className="section-sub">
          Maximum challenge rate {review.criteria.maxLegitChallengeRatePct}% · Maximum rise{" "}
          {review.criteria.maxLegitChallengeDeltaPct} pp · Minimum coverage{" "}
          {review.criteria.minOutcomeCoveragePct}% · Minimum fraud detection gain{" "}
          {review.criteria.minFraudDetectionGainPct} pp
        </p>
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
                        {c.currentLegitChallenged}/{c.confirmedLegitCount} → {c.candidateLegitChallenged}/
                        {c.confirmedLegitCount} (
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
      </details>
      {/* Underlying Event Evidence Drill-Down */}
      {drillTitle && (
        <dialog
          ref={drill}
          className="fr-drill"
          aria-label={drillTitle}
          data-testid="event-drilldown-panel"
          onClose={() => setDrillTitle(null)}
        >
          <div className="stack-md">
            <div className="row-between">
              <div>
                <div className="eyebrow">
                  Frozen events · {drillEvents.length} results · Threshold {review.candidateThreshold}
                </div>
                <h3 className="card-title" style={{ marginTop: 2 }}>
                  {drillTitle}
                </h3>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => drill.current?.close()}>
                Close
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
                      <th>Evidence</th>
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
                          <details>
                            <summary>View history</summary>
                            <div className="meta-muted">
                              VPN: {ev.signals.vpn ? "Yes" : "No"} · Tampering:{" "}
                              {ev.signals.tampering ? "Yes" : "No"} · Device Age: {ev.signals.deviceAgeDays}
                              d · Velocity24h: {ev.signals.velocity24h}
                            </div>
                            {ev.outcomeHistory.map((h) => (
                              <div key={h.seq} style={{ fontSize: 12, marginTop: 3 }}>
                                <span className="mono">#{h.seq}</span> [{h.outcomeStatus}]{" "}
                                {h.recordedAt.slice(0, 10)}: {h.reason}
                              </div>
                            ))}
                          </details>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </dialog>
      )}

      {/* Visually Separated Simulator & Append-Only Outcome Correction Controls */}
      <details className="card" data-testid="fraud-simulator-zone">
        <summary>Simulated outcome history</summary>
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
          ’s <span className="mono">2026-12-01</span> cutoff). Appending corrections never mutates earlier
          frozen reviews—a new review created with a later cutoff picks up the reversal cleanly.
        </p>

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
      </details>
    </div>
  );
}
