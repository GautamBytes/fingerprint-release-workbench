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
  const [busy, setBusy] = useState(false);
  const [selectedQueueId, setSelectedQueueId] = useState<string | null>(null);
  const [lastTraceLog, setLastTraceLog] = useState<string[]>([]);

  const selectedItem: SdkReviewQueueItem | null =
    data.reviewQueue.find((q) => q.queueId === selectedQueueId) ?? data.reviewQueue[0] ?? null;

  async function switchAdapter(mode: "v4_broken" | "v4_corrected") {
    setBusy(true);
    try {
      const updated = await api.setV4AdapterMode(mode);
      onUpdated(updated);
    } finally {
      setBusy(false);
    }
  }

  async function executeRealBrowserRehearsal(
    trafficProfile: SdkTrafficProfile,
    overrideV4Mode?: "v4_broken" | "v4_corrected"
  ) {
    setBusy(true);
    const v4Mode = overrideV4Mode ?? data.activeV4AdapterMode;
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
        // 1. REAL browser SDK adapter execution -> calls local Mock Fingerprint API v3 or v4
        const sdkResult = await runBrowserSdkIdentification(j.adapterMode, {
          checkoutSessionId: j.sessionId,
          customerId: j.customerId,
          cartTotalUsd: j.cartTotalUsd,
          merchantFlow: "northstar_checkout"
        });
        logs.push(
          `Browser get(): ${sdkResult.sdkInitCall} -> ${sdkResult.fpEndpointCalled} (returned lean client IDs)`
        );

        // 2. REAL browser POST to storefront checkout backend -> fetches Server API / webhook event -> downstream review queue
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

  const verdictCalloutClass =
    data.overallVerdict === "UPGRADE_READY"
      ? "callout-green"
      : data.overallVerdict === "UPGRADE_BLOCKED"
        ? "callout-red"
        : data.overallVerdict === "NEEDS_RERUN" || data.overallVerdict === "IN_PROGRESS"
          ? "callout-amber"
          : "callout-blue";

  const latestRun = data.runs[0] ?? null;

  return (
    <div className="stack-lg">
      {/* Readiness Verdict Card (Scoped Strictly to Active Adapter & Observed DB Rows) */}
      <section className="card stack-md">
        <div className="row-between">
          <div>
            <div className="eyebrow">Commercial JS Agent v3 → v4 Migration Rehearsal</div>
            <h2 className="section-title" style={{ marginTop: 4 }}>
              SDK Upgrade Readiness
            </h2>
            <p className="section-sub">
              Drives the live browser through the local SDK adapter, Mock Fingerprint API (v3/v4),
              Northstar checkout backend, and persisted SQLite downstream review queue. Verdict is
              scoped to the currently selected adapter.
            </p>
          </div>
          <span className={`badge ${verdictBadgeClass}`} data-testid="sdk-overall-verdict">
            Verdict: {formatVerdictLabel(data.overallVerdict)}
          </span>
        </div>

        <div className={`callout ${verdictCalloutClass} row-between`} data-testid="sdk-verdict-banner">
          <div style={{ flex: "1 1 360px" }}>
            <strong>Observed Readiness ({formatVerdictLabel(data.overallVerdict)}):</strong>{" "}
            {data.verdictReason}
          </div>
          {data.overallVerdict === "UPGRADE_BLOCKED" && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => void switchAdapter("v4_corrected")}
              disabled={busy}
              data-testid="quick-fix-adapter-btn"
            >
              Switch to Corrected v4 Adapter
            </button>
          )}
        </div>

        {data.historicalRun && data.overallVerdict === "NEEDS_RERUN" && (
          <div className="card-subtle row-between" data-testid="sdk-historical-evidence">
            <div className="meta-muted">
              <strong>Historical Evidence (Previous Adapter):</strong> Run{" "}
              <span className="mono">{data.historicalRun.runId}</span> (
              <span className="mono">{data.historicalRun.v4AdapterMode}</span> ·{" "}
              {data.historicalRun.trafficProfile.replace(/_/g, " ")}) finished with{" "}
              <strong>{data.historicalRun.verdict.replace(/_/g, " ")}</strong> (
              {data.historicalRun.correlatedCount}/{data.historicalRun.totalJourneys} correlated).
              It does not satisfy readiness for{" "}
              <span className="mono">{data.activeV4AdapterMode}</span>.
            </div>
            <span className="badge badge-neutral">Historical Only</span>
          </div>
        )}

        <div className="kpi-strip">
          <div className="kpi-box">
            <div className="eyebrow">Selected v4 Adapter</div>
            <div className="kpi-value" style={{ fontSize: 16 }}>
              {data.activeV4AdapterMode === "v4_broken"
                ? "Broken v4 (Legacy Consumer)"
                : "Corrected v4 (Dual Consumer)"}
            </div>
            <div className="kpi-sub">
              {data.activeV4AdapterMode === "v4_broken"
                ? "v3-only consumer reads legacy nested paths"
                : "Uses v4 `tags` + dual v3/v4 consumer"}
            </div>
          </div>
          <div className="kpi-box">
            <div className="eyebrow">Rehearsal Runs</div>
            <div className="kpi-value tabular">{data.runs.length}</div>
            <div className="kpi-sub">
              Latest: {latestRun ? `${latestRun.v4AdapterMode} (${latestRun.trafficProfile.replace(/_/g, " ")})` : "None yet"}
            </div>
          </div>
          <div className="kpi-box">
            <div className="eyebrow">Checkout HTTP 200</div>
            <div className="kpi-value tabular">
              {data.reviewQueue.filter((q) => q.checkoutHttpStatus === 200).length}/
              {data.reviewQueue.length}
            </div>
            <div className="kpi-sub">Checkout passes even on broken v4</div>
          </div>
          <div className="kpi-box">
            <div className="eyebrow">Review Queue Correlation</div>
            <div className="kpi-value tabular">
              {data.reviewQueue.filter((q) => q.correlationStatus === "CORRELATED").length} ok ·{" "}
              {data.reviewQueue.filter((q) => q.correlationStatus === "CORRELATION_FAILED").length}{" "}
              broken
            </div>
            <div className="kpi-sub">Persisted in SQLite review queue</div>
          </div>
        </div>
      </section>

      {/* Clearly Separated Browser Rehearsal & Adapter Controls */}
      <section className="simulator-zone" data-testid="sdk-rehearsal-controls">
        <div className="row-between">
          <div className="row">
            <span className="simulator-tag">Live Browser Rehearsal · Demo Controls</span>
            <strong>Northstar Storefront Checkout Runner</strong>
          </div>
          <div className="row">
            <button
              type="button"
              className={`btn btn-sm ${data.activeV4AdapterMode === "v4_broken" ? "btn-dark" : ""}`}
              onClick={() => void switchAdapter("v4_broken")}
              disabled={busy}
              data-testid="select-v4-broken-btn"
            >
              Adapter: v4 Broken (Legacy Consumer)
            </button>
            <button
              type="button"
              className={`btn btn-sm ${
                data.activeV4AdapterMode === "v4_corrected" ? "btn-dark" : ""
              }`}
              onClick={() => void switchAdapter("v4_corrected")}
              disabled={busy}
              data-testid="select-v4-corrected-btn"
            >
              Adapter: v4 Corrected (Dual v3/v4)
            </button>
          </div>
        </div>

        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void executeRealBrowserRehearsal("v3_baseline")}
            disabled={busy}
            data-testid="run-v3-baseline-btn"
          >
            1. Run v3 Baseline Checkout
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void executeRealBrowserRehearsal("v4_candidate")}
            disabled={busy}
            data-testid="run-v4-candidate-btn"
          >
            2. Run v4 Candidate Checkout (
            {data.activeV4AdapterMode === "v4_broken" ? "Broken" : "Corrected"})
          </button>
          <button
            type="button"
            className="btn btn-dark btn-sm"
            onClick={() => void executeRealBrowserRehearsal("mixed_rollout")}
            disabled={busy}
            data-testid="run-mixed-traffic-btn"
          >
            3. Run Mixed v3 + v4 Traffic (2 Checkouts)
          </button>
        </div>

        {lastTraceLog.length > 0 && (
          <pre className="code-block" data-testid="sdk-trace-log">
            {lastTraceLog.join("\n")}
          </pre>
        )}
      </section>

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
          <div className="card-subtle meta-muted">
            No browser journeys executed yet. Run <strong>1. Run v3 Baseline Checkout</strong> or{" "}
            <strong>2. Run v4 Candidate Checkout</strong> above to populate observed events.
          </div>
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
                    className={
                      item.correlationStatus === "CORRELATION_FAILED" ? "row-highlight" : ""
                    }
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
                      <div className="meta-muted">
                        linked: {item.consumerLinkedId ?? "null"}
                      </div>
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
                        onClick={() => setSelectedQueueId(item.queueId)}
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

      {/* Exact Broken Field Mapping & Distinct Browser vs Server API Payload Inspector */}
      {selectedItem && (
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
                    Consumer expected: {d.fieldExpectedByConsumer} · v4 Server API / Webhook
                    emitted: {d.fieldEmittedByV4}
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
                <div className="card-subtle meta-muted" data-testid="legacy-browser-payload-unavailable">
                  Unavailable for legacy prior-schema rehearsal row (captured before browser{" "}
                  <span className="mono">get()</span> payload persistence was added).
                </div>
              )}
            </div>
            <div className="stack-sm">
              <div className="eyebrow">
                2. Downstream Server API / Webhook ({selectedItem.sdkVersion})
              </div>
              <pre className="code-block">
                {JSON.stringify(selectedItem.fpServerPayload, null, 2)}
              </pre>
            </div>
            <div className="stack-sm">
              <div className="eyebrow">3. Review Queue Consumer Parse Result</div>
              <pre className="code-block">
                {JSON.stringify(selectedItem.consumerPayload, null, 2)}
              </pre>
            </div>
          </div>
        </section>
      )}

      {/* v3 -> v4 Migration Reference Table */}
      <section className="card stack-sm">
        <div className="eyebrow">Public Migration Guide Reference & Mock Field Notes</div>
        <h3 className="card-title">JS Agent / Server API v3 → v4 Field Mapping</h3>
        <p className="meta-muted" style={{ margin: 0 }}>
          Fixture shapes distinguish the lean browser <span className="mono">get()</span> response
          (top-level <span className="mono">visitor_id</span>) from the downstream Server API v4
          event (<span className="mono">identification.visitor_id</span>, no duplicate top-level{" "}
          <span className="mono">visitor_id</span>) per{" "}
          <span className="mono">docs.fingerprint.com/reference/js-agent-get-function#tag-deprecated</span>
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
    </div>
  );
}
