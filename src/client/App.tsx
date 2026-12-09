import { useCallback, useEffect, useState } from "react";
import type {
  AgentWorkbenchPayload,
  FraudScoreWorkbenchPayload,
  SdkReadinessPayload
} from "../shared/types";
import { api } from "./api";
import { AgentReceiptsView } from "./components/AgentReceiptsView";
import { FraudScoreReviewView } from "./components/FraudScoreReviewView";
import { SdkUpgradeReadinessView } from "./components/SdkUpgradeReadinessView";

type ActiveTab = "fraud" | "sdk" | "agent";

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("fraud");
  const [fraudData, setFraudData] = useState<FraudScoreWorkbenchPayload | null>(null);
  const [sdkData, setSdkData] = useState<SdkReadinessPayload | null>(null);
  const [agentData, setAgentData] = useState<AgentWorkbenchPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [resetting, setResetting] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [f, s, a] = await Promise.all([
        api.getFraudReviews(),
        api.getSdkReadiness(),
        api.getAgentWorkbench()
      ]);
      setFraudData(f);
      setSdkData(s);
      setAgentData(a);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleResetDemo() {
    setResetting(true);
    setBanner(null);
    try {
      const res = await api.resetDemo();
      setFraudData(res.fraudScore);
      setSdkData(res.sdkReadiness);
      setAgentData(res.agentReceipts);
      setBanner("Demo reset cleanly to deterministic seed state in local SQLite WAL.");
    } finally {
      setResetting(false);
    }
  }

  const pfReview = fraudData?.reviews.find((r) => r.reviewId === "rev_pf_held_01") ?? null;
  const atoReview = fraudData?.reviews.find((r) => r.reviewId === "rev_ato_pass_01") ?? null;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-row">
            <div className="brand">
              <div className="brand-mark" aria-hidden="true">
                fr
              </div>
              <div>
                <h1 className="brand-title">Fingerprint Release Workbench</h1>
                <p className="brand-sub">
                  Shared Synthetic Storefront: <strong>Northstar Goods</strong>{" "}
                  <span className="mono">(northstar-goods.local)</span>
                </p>
              </div>
            </div>

            <div className="topbar-actions">
              <span className="badge badge-orange">Independent Local Prototype</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleResetDemo()}
                disabled={resetting}
                data-testid="reset-demo-btn"
              >
                {resetting ? "Resetting..." : "Reset Demo"}
              </button>
            </div>
          </div>

          <div className="prototype-banner">
            <span>
              <strong>Independent Fingerprint-inspired prototype:</strong> Uses synthetic events,
              local mock APIs, and SQLite WAL. Not affiliated with Fingerprint; zero live calls,
              real device collection, or payment processing.
            </span>
            <span className="meta-muted mono">SQLite WAL · Local Ed25519 · Offline</span>
          </div>

          <nav className="tabs-row" aria-label="Workbench demos">
            <button
              type="button"
              className={`tab-btn ${activeTab === "fraud" ? "active" : ""}`}
              onClick={() => setActiveTab("fraud")}
              data-testid="tab-fraud"
            >
              <span className="row" style={{ gap: 8 }}>
                <span className="tab-index">1</span>
                <span>Fraud Score Release Review</span>
              </span>
              {pfReview && (
                <span className="badge badge-amber">
                  PF {pfReview.verdict} · ATO{" "}
                  {atoReview?.verdict === "APPROVED" ? "APPROVED FOR PROMOTION" : "READY"}
                </span>
              )}
            </button>

            <button
              type="button"
              className={`tab-btn ${activeTab === "sdk" ? "active" : ""}`}
              onClick={() => setActiveTab("sdk")}
              data-testid="tab-sdk"
            >
              <span className="row" style={{ gap: 8 }}>
                <span className="tab-index">2</span>
                <span>SDK Upgrade Readiness</span>
              </span>
              {sdkData && (
                <span
                  className={`badge ${
                    sdkData.overallVerdict === "UPGRADE_READY"
                      ? "badge-green"
                      : sdkData.overallVerdict === "UPGRADE_BLOCKED"
                        ? "badge-red"
                        : sdkData.overallVerdict === "NEEDS_RERUN" ||
                            sdkData.overallVerdict === "IN_PROGRESS"
                          ? "badge-amber"
                          : "badge-neutral"
                  }`}
                  data-testid="tab-sdk-badge"
                >
                  {sdkData.overallVerdict === "NEEDS_RERUN"
                    ? "Needs Rerun"
                    : sdkData.overallVerdict === "IN_PROGRESS"
                      ? "In Progress"
                      : sdkData.overallVerdict.replace(/_/g, " ")}
                </span>
              )}
            </button>

            <button
              type="button"
              className={`tab-btn ${activeTab === "agent" ? "active" : ""}`}
              onClick={() => setActiveTab("agent")}
              data-testid="tab-agent"
            >
              <span className="row" style={{ gap: 8 }}>
                <span className="tab-index">3</span>
                <span>Agent Action Receipts</span>
              </span>
              {agentData && (
                <span
                  className={`badge ${
                    agentData.orders.length > 0
                      ? "badge-green"
                      : agentData.activeApproval?.status === "ACTIVE"
                        ? "badge-blue"
                        : "badge-neutral"
                  }`}
                >
                  {agentData.orders.length > 0
                    ? `${agentData.orders.length} Order Persisted`
                    : agentData.activeApproval
                      ? agentData.activeApproval.status
                      : "Awaiting Approval"}
                </span>
              )}
            </button>
          </nav>
        </div>
      </header>

      <main className="main-content">
        {banner && (
          <div className="callout callout-blue row-between" role="status">
            <span>{banner}</span>
            <button type="button" className="btn btn-sm" onClick={() => setBanner(null)}>
              Dismiss
            </button>
          </div>
        )}

        {loading || !fraudData || !sdkData || !agentData ? (
          <div className="card">Loading local workbench...</div>
        ) : (
          <>
            {activeTab === "fraud" && (
              <FraudScoreReviewView data={fraudData} onUpdated={setFraudData} />
            )}
            {activeTab === "sdk" && (
              <SdkUpgradeReadinessView data={sdkData} onUpdated={setSdkData} />
            )}
            {activeTab === "agent" && (
              <AgentReceiptsView data={agentData} onUpdated={setAgentData} />
            )}
          </>
        )}
      </main>
    </div>
  );
}
