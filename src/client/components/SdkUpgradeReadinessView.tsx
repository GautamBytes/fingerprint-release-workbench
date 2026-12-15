import "./sdkReview.css";
import { useState } from "react";
import type {
  SdkAdapterMode,
  SdkReadinessPayload,
  SdkReviewQueueItem,
  SdkTrafficProfile
} from "../../shared/types";
import { api } from "../api";
import { runBrowserSdkIdentification } from "../sdk/fingerprintAdapter";

interface Props {
  data: SdkReadinessPayload;
  onUpdated: (next: SdkReadinessPayload) => void;
}

function formatVerdictLabel(verdict: SdkReadinessPayload["overallVerdict"]): string {
  switch (verdict) {
    case "NEEDS_RERUN":
      return "Needs Rerun";
    case "IN_PROGRESS":
      return "In Progress";
    case "UPGRADE_READY":
      return "Upgrade Ready";
    case "UPGRADE_BLOCKED":
      return "Upgrade Blocked";
    case "BASELINE_ONLY":
      return "Baseline Only";
    default:
      return "Not Run";
  }
}

export function SdkUpgradeReadinessView({ data, onUpdated }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedQueueId, setSelectedQueueId] = useState<string | null>(null);
  const [lastTraceLog, setLastTraceLog] = useState<string[]>([]);

  const selectedItem: SdkReviewQueueItem | null =
    data.reviewQueue.find((q) => q.queueId === selectedQueueId) ?? data.reviewQueue[0] ?? null;

  async function switchAdapter(mode: "v4_broken" | "v4_corrected") {
    setBusy(true);
    setError(null);
    try {
      const updated = await api.setV4AdapterMode(mode);
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not complete this rehearsal. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function executeRealBrowserRehearsal(trafficProfile: SdkTrafficProfile) {
    setBusy(true);
    setError(null);
    setLastTraceLog([]);
    const v4Mode = data.activeV4AdapterMode;
    const logs: string[] = [];

    try {
      // Starting a new run immediately clears any previous pass to IN_PROGRESS
      const started = await api.startSdkRun({ trafficProfile, v4AdapterMode: v4Mode });
      onUpdated(started.readiness);
      const { runId } = started;
      logs.push(`Started rehearsal run ${runId} (${trafficProfile}, selected adapter: ${v4Mode}).`);

      const journeys: Array<{
        label: string;
        adapterMode: SdkAdapterMode;
        sessionId: string;
        customerId: string;
        cartTotalUsd: number;
      }> =
        trafficProfile === "v3_baseline"
          ? [
              {
                label: "Northstar Checkout · JS Agent v3 Baseline",
                adapterMode: "v3_baseline",
                sessionId: `chk_v3_${Date.now().toString().slice(-4)}`,
                customerId: "cust_maya_lin_01",
                cartTotalUsd: 288
              }
            ]
          : trafficProfile === "v4_candidate"
            ? [
                {
                  label: `Northstar Checkout · JS Agent v4 (${v4Mode === "v4_broken" ? "Legacy v3 Consumer" : "Dual v3/v4 Consumer"})`,
                  adapterMode: v4Mode,
                  sessionId: `chk_v4_${Date.now().toString().slice(-4)}`,
                  customerId: "cust_maya_lin_01",
                  cartTotalUsd: 288
                }
              ]
            : [
                {
                  label: "Mixed Rollout [1/2] · Legacy Browser on v3",
                  adapterMode: "v3_baseline",
                  sessionId: `chk_mix_v3_${Date.now().toString().slice(-4)}`,
                  customerId: "cust_maya_lin_01",
                  cartTotalUsd: 249
                },
                {
                  label: `Mixed Rollout [2/2] · Upgraded Browser on v4 (${v4Mode === "v4_broken" ? "Legacy v3 Consumer" : "Dual v3/v4 Consumer"})`,
                  adapterMode: v4Mode,
                  sessionId: `chk_mix_v4_${Date.now().toString().slice(-4)}`,
                  customerId: "cust_alex_chen_02",
                  cartTotalUsd: 318
                }
              ];

      let latestReadiness = started.readiness;
      let latestQueueId: string | null = null;

      for (const j of journeys) {
        const sdkResult = await runBrowserSdkIdentification(j.adapterMode, {
          checkoutSessionId: j.sessionId,
          customerId: j.customerId,
          cartTotalUsd: j.cartTotalUsd,
          merchantFlow: "northstar_checkout"
        });
        logs.push(
          `Browser get(): ${sdkResult.sdkInitCall} -> ${sdkResult.fpEndpointCalled} (returned lean client IDs)`
        );

        const checkoutRes = await api.submitSdkStorefrontCheckout({
          runId,
          journeyLabel: j.label,
          adapterMode: j.adapterMode,
          checkoutSessionId: j.sessionId,
          expectedCartTotalUsd: j.cartTotalUsd,
          fpRawResponse: sdkResult.fpResponse as unknown as Record<string, unknown>
        });

        logs.push(
          `Backend: POST /api/storefront/sdk-checkout -> HTTP ${checkoutRes.checkoutHttpStatus} (${checkoutRes.orderConfirmationRef}) | Server API -> Review Queue: ${checkoutRes.queueItem.correlationStatus}`
        );
        latestReadiness = checkoutRes.readiness;
        latestQueueId = checkoutRes.queueItem.queueId;
      }

      onUpdated(latestReadiness);
      setLastTraceLog(logs);
      if (latestQueueId) setSelectedQueueId(latestQueueId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not complete this rehearsal. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const verdictBadgeClass =
    data.overallVerdict === "UPGRADE_READY"
      ? "badge-green"
      : data.overallVerdict === "UPGRADE_BLOCKED"
        ? "badge-red"
        : data.overallVerdict === "NEEDS_RERUN" || data.overallVerdict === "IN_PROGRESS"
          ? "badge-amber"
          : data.overallVerdict === "BASELINE_ONLY"
            ? "badge-blue"
            : "badge-neutral";

  const dual = data.activeV4AdapterMode === "v4_corrected";
  const rerun = data.overallVerdict === "NEEDS_RERUN";
  const blocked = data.overallVerdict === "UPGRADE_BLOCKED";
  const ready = data.overallVerdict === "UPGRADE_READY";
  const run = data.runs.find((r) =>
    data.overallVerdict === "BASELINE_ONLY"
      ? r.verdict === "BASELINE_PASS"
      : r.trafficProfile !== "v3_baseline" &&
        r.adapterEpoch === data.activeAdapterEpoch &&
        r.v4AdapterMode === data.activeV4AdapterMode &&
        r.verdict !== "IN_PROGRESS"
  );
  const rows =
    data.overallVerdict === "IN_PROGRESS" ? [] : rerun ? data.historicalRun?.items : run?.items;
  const stage = data.overallVerdict === "NOT_RUN" ? 0 : data.overallVerdict === "BASELINE_ONLY" ? 1 : 2;
  const headline = {
    NOT_RUN: "Can the queue still identify the shopper?",
    IN_PROGRESS: "Checking the browser and review queue…",
    BASELINE_ONLY: "The v3 checkout reached the queue",
    NEEDS_RERUN: "Adapter changed. Test it with both versions.",
    UPGRADE_BLOCKED: "Checkout succeeded. The review queue lost the match.",
    UPGRADE_READY: "Every checkout matched its review event"
  }[data.overallVerdict];
  const note = {
    NOT_RUN: "Start with v3, then test the same $288 cart on v4.",
    IN_PROGRESS: "Waiting for the local storefront to finish.",
    BASELINE_ONLY: "Now run v4 with the same consumer and compare the event IDs.",
    NEEDS_RERUN: "The previous result is preserved below. Only a new run can clear this release.",
    UPGRADE_BLOCKED: dual
      ? "Inspect the mismatched fields before running another checkout."
      : "The consumer still looks for a nested requestId. The v4 event supplies event_id at the top level.",
    UPGRADE_READY: "The consumer read the shopper, session and cart total from every event in this run."
  }[data.overallVerdict];

  return (
    <div className="sdk-screen">
      <div className="row-between">
        <div>
          <h2 className="section-title">SDK upgrade readiness</h2>
          <p className="section-sub">Rehearse the v3 to v4 migration on a local storefront.</p>
        </div>
        <div className="sdk-toggle" role="group" aria-label="Review queue adapter">
          <button
            type="button"
            aria-pressed={!dual}
            disabled={busy}
            onClick={() => void switchAdapter("v4_broken")}
            data-testid="select-v4-broken-btn"
          >
            Legacy v3 only
          </button>
          <button
            type="button"
            aria-pressed={dual}
            disabled={busy}
            onClick={() => void switchAdapter("v4_corrected")}
            data-testid="select-v4-corrected-btn"
          >
            Dual v3 + v4
          </button>
        </div>
      </div>
      <section className="card sdk-summary">
        <div className="row-between" data-testid="sdk-verdict-banner" role="status">
          <div>
            <span className={`badge ${verdictBadgeClass}`} data-testid="sdk-overall-verdict">
              {formatVerdictLabel(data.overallVerdict)}
            </span>
            <h3>{headline}</h3>
            <p className="section-sub">{note}</p>
          </div>
          {blocked && !dual && (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="quick-fix-adapter-btn"
              disabled={busy}
              onClick={() => void switchAdapter("v4_corrected")}
            >
              Use corrected adapter →
            </button>
          )}
        </div>
        {error && (
          <p role="alert" className="callout callout-red">
            {error}
          </p>
        )}
        <div className="sdk-runner" data-testid="sdk-rehearsal-controls">
          <button
            className={stage === 0 ? "btn btn-primary" : "btn"}
            disabled={busy}
            data-testid="run-v3-baseline-btn"
            onClick={() => void executeRealBrowserRehearsal("v3_baseline")}
          >
            Run v3 baseline
          </button>
          <button
            className={stage === 1 ? "btn btn-primary" : "btn"}
            disabled={busy}
            data-testid="run-v4-candidate-btn"
            onClick={() => void executeRealBrowserRehearsal("v4_candidate")}
          >
            Test v4
          </button>
          <button
            className={stage === 2 && !blocked && !ready ? "btn btn-primary" : "btn"}
            disabled={busy}
            data-testid="run-mixed-traffic-btn"
            onClick={() => void executeRealBrowserRehearsal("mixed_rollout")}
          >
            Run mixed traffic
          </button>
        </div>
        {rerun && data.historicalRun && (
          <div className="sdk-past" data-testid="sdk-historical-evidence">
            Historical only · {data.historicalRun.v4AdapterMode === "v4_broken" ? "Legacy" : "Dual"}{" "}
            adapter · {data.historicalRun.correlatedCount} of {data.historicalRun.totalJourneys} matched
          </div>
        )}
        <div key={data.overallVerdict + run?.runId} className="sdk-journeys">
          {(!busy && rows?.length ? rows : [null]).map((item) => (
            <div className="sdk-flow" key={item?.queueId ?? "placeholder"}>
              <div>
                <small>Browser agent</small>
                <b>{item ? item.sdkVersion + " · $" + item.expectedCartTotalUsd : "v3 or v4"}</b>
                <code>{item?.checkoutSessionId ?? "Session ID"}</code>
              </div>
              <div className={item?.checkoutHttpStatus === 200 ? "sdk-ok" : ""}>
                <small>Storefront checkout</small>
                <b>{item ? "HTTP " + item.checkoutHttpStatus : "Awaiting checkout"}</b>
                <code>{item?.fpEventId ?? "Server event ID"}</code>
              </div>
              <div
                className={item ? (item.correlationStatus === "CORRELATED" ? "sdk-ok" : "sdk-lost") : ""}
              >
                <small>Review queue</small>
                <b>
                  {item
                    ? item.correlationStatus === "CORRELATED"
                      ? "Matched"
                      : "Correlation failed"
                    : "Awaiting event"}
                </b>
                <code>{item?.consumerEventId ?? (item ? "Event ID missing" : "Consumer event ID")}</code>
              </div>
            </div>
          ))}
        </div>
        <div className="sdk-mapping">
          <span>
            v3 event <code>products.identification.data.requestId</code>
          </span>
          <span>
            v4 event <code>event_id</code>
          </span>
          <span>
            v4 cart <code>tags.cartTotalUsd</code>
          </span>
        </div>
      </section>
      <details className="sdk-details">
        <summary>
          Checkout history · {data.reviewQueue.length} events across {data.runs.length} runs
        </summary>
        <p>{data.verdictReason}</p>
        {lastTraceLog.length > 0 && data.runs.length > 0 && (
          <pre className="code-block" data-testid="sdk-trace-log">
            {lastTraceLog.join("\n")}
          </pre>
        )}
        {/* Downstream Review Queue Table */}
        <section className="card stack-md">
          <div className="row-between">
            <div>
              <h3 className="card-title">
                Observed Downstream Review Queue ({data.reviewQueue.length} event
                {data.reviewQueue.length === 1 ? "" : "s"})
              </h3>
              <p className="section-sub">
                Every row is persisted in SQLite after a real browser checkout journey completes.
              </p>
            </div>
          </div>

          {data.reviewQueue.length === 0 ? (
            <div className="card-subtle meta-muted">Run a checkout to see its event history.</div>
          ) : (
            <div
              className="table-scroll"
              role="region"
              aria-label="Observed downstream review queue"
              tabIndex={0}
            >
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Journey & SDK</th>
                    <th>Checkout HTTP</th>
                    <th>Mock FP Event ID</th>
                    <th>Consumer Correlated ID</th>
                    <th>Checkout Context (Session & Total)</th>
                    <th>Correlation</th>
                    <th>Trace</th>
                  </tr>
                </thead>
                <tbody>
                  {data.reviewQueue.map((item) => (
                    <tr
                      key={item.queueId}
                      className={item.correlationStatus === "CORRELATION_FAILED" ? "row-highlight" : ""}
                      data-testid={`queue-row-${item.sdkVersion}-${item.adapterMode}`}
                    >
                      <td>
                        <div style={{ fontWeight: 600 }}>{item.journeyLabel}</div>
                        <div className="row" style={{ marginTop: 4 }}>
                          <span className="badge badge-neutral mono">{item.sdkVersion}</span>
                          <span className="meta-muted mono">{item.adapterMode}</span>
                        </div>
                      </td>
                      <td>
                        <span className="badge badge-green mono">HTTP {item.checkoutHttpStatus}</span>
                      </td>
                      <td className="mono">
                        <div>{item.fpEventId}</div>
                        <div className="meta-muted">{item.fpVisitorId}</div>
                      </td>
                      <td className="mono">
                        {item.consumerEventId ?? (
                          <span style={{ color: "var(--red)", fontWeight: 600 }}>null (lost)</span>
                        )}
                        <div className="meta-muted">linked: {item.consumerLinkedId ?? "null"}</div>
                      </td>
                      <td className="mono">
                        {item.consumerCheckoutSessionId ? (
                          <>
                            <div>{item.consumerCheckoutSessionId}</div>
                            <div className="meta-muted">
                              ${item.consumerCartTotalUsd} USD (expected ${item.expectedCartTotalUsd})
                            </div>
                          </>
                        ) : (
                          <span style={{ color: "var(--red)", fontWeight: 600 }}>
                            Missing in consumer (expected {item.checkoutSessionId} · $
                            {item.expectedCartTotalUsd})
                          </span>
                        )}
                      </td>
                      <td>
                        {item.correlationStatus === "CORRELATED" ? (
                          <span className="badge badge-green">CORRELATED</span>
                        ) : (
                          <span className="badge badge-red">CORRELATION FAILED</span>
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            setSelectedQueueId(item.queueId);
                            const inspector =
                              document.querySelector<HTMLDetailsElement>(".sdk-inspector");
                            if (inspector) {
                              inspector.open = true;
                              inspector.scrollIntoView({ block: "start" });
                            }
                          }}
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </details>
      {selectedItem && (
        <details className="sdk-details sdk-inspector">
          <summary>
            Inspect payloads · {selectedItem.sdkVersion} · {selectedItem.checkoutSessionId}
          </summary>
          <section className="card stack-md" data-testid="sdk-payload-inspector">
            <div className="row-between">
              <div>
                <div className="eyebrow">
                  Observed Event Correlation Trace · Browser get() vs Server API / Webhook
                </div>
                <h3 className="card-title" style={{ marginTop: 2 }}>
                  {selectedItem.journeyLabel} ({selectedItem.fpEventId})
                </h3>
              </div>
              <span
                className={`badge ${
                  selectedItem.correlationStatus === "CORRELATED" ? "badge-green" : "badge-red"
                }`}
              >
                {selectedItem.correlationStatus.replace(/_/g, " ")}
              </span>
            </div>

            {selectedItem.discrepancies.length > 0 && (
              <div className="stack-sm" data-testid="sdk-discrepancies">
                <div className="eyebrow">
                  Exact Broken Field Mappings ({selectedItem.discrepancies.length})
                </div>
                {selectedItem.discrepancies.map((d, idx) => (
                  <div key={`${d.code}_${idx}`} className="callout callout-red">
                    <div style={{ fontWeight: 700 }}>
                      [{d.layer}] {d.code}
                    </div>
                    <div style={{ marginTop: 3 }}>{d.detail}</div>
                    <div className="meta-muted mono" style={{ marginTop: 4 }}>
                      Consumer expected: {d.fieldExpectedByConsumer} · v4 Server API / Webhook emitted:{" "}
                      {d.fieldEmittedByV4}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="grid-3">
              <div className="stack-sm">
                <div className="eyebrow">
                  1. Browser Agent `get()` Response ({selectedItem.sdkVersion})
                </div>
                {selectedItem.browserGetPayload ? (
                  <pre className="code-block">
                    {JSON.stringify(selectedItem.browserGetPayload, null, 2)}
                  </pre>
                ) : (
                  <div
                    className="card-subtle meta-muted"
                    data-testid="legacy-browser-payload-unavailable"
                  >
                    Unavailable for legacy prior-schema rehearsal row (captured before browser{" "}
                    <span className="mono">get()</span> payload persistence was added).
                  </div>
                )}
              </div>
              <div className="stack-sm">
                <div className="eyebrow">
                  2. Downstream Server API / Webhook ({selectedItem.sdkVersion})
                </div>
                <pre className="code-block">{JSON.stringify(selectedItem.fpServerPayload, null, 2)}</pre>
              </div>
              <div className="stack-sm">
                <div className="eyebrow">3. Review Queue Consumer Parse Result</div>
                <pre className="code-block">{JSON.stringify(selectedItem.consumerPayload, null, 2)}</pre>
              </div>
            </div>
          </section>
        </details>
      )}
      <details className="sdk-details">
        <summary>Field mapping reference</summary>
        <section className="card stack-sm">
          <div className="eyebrow">Public Migration Guide Reference & Mock Field Notes</div>
          <h3 className="card-title">JS Agent / Server API v3 → v4 Field Mapping</h3>
          <p className="meta-muted" style={{ margin: 0 }}>
            Fixture shapes distinguish the lean browser <span className="mono">get()</span> response
            (top-level <span className="mono">visitor_id</span>) from the downstream Server API v4 event (
            <span className="mono">identification.visitor_id</span>, no duplicate top-level{" "}
            <span className="mono">visitor_id</span>) per{" "}
            <span className="mono">
              docs.fingerprint.com/reference/js-agent-get-function#tag-deprecated
            </span>
            ,{" "}
            <span className="mono">
              docs.fingerprint.com/reference/migrating-from-server-api-v3-to-v4
            </span>
            , and <span className="mono">docs.fingerprint.com/reference/server-api-get-event</span>.
            Mock-only diagnostic fields (<span className="mono">_mockApiVersion</span>,{" "}
            <span className="mono">_mockDeprecationNotes</span>) are prefixed with{" "}
            <span className="mono">_mock</span>.
          </p>
          <div
            className="table-scroll"
            role="region"
            aria-label="v3 to v4 schema differences"
            tabIndex={0}
          >
            <table className="data-table">
              <thead>
                <tr>
                  <th>Concept</th>
                  <th>v3 Shape</th>
                  <th>v4 Shape</th>
                  <th>Migration Impact</th>
                </tr>
              </thead>
              <tbody>
                {data.v3ToV4SchemaDiff.map((row) => (
                  <tr key={row.concept}>
                    <td style={{ fontWeight: 600 }}>{row.concept}</td>
                    <td className="mono">{row.v3Shape}</td>
                    <td className="mono">{row.v4Shape}</td>
                    <td className="meta-muted">{row.impact}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </details>
    </div>
  );
}
