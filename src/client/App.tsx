import { useCallback, useEffect, useState } from "react";
import type { AgentWorkbenchPayload, FraudScoreWorkbenchPayload, SdkReadinessPayload } from "../shared/types";
import { api } from "./api";
import { AgentReceiptsView } from "./components/AgentReceiptsView";
import { FraudScoreReviewView } from "./components/FraudScoreReviewView";
import { SdkUpgradeReadinessView } from "./components/SdkUpgradeReadinessView";

type ActiveTab = "fraud" | "sdk" | "agent";

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>(() => {
    const tab = location.hash.slice(1);
    return tab === "agent" || tab === "sdk" ? tab : "fraud";
  });
  const [fraudData, setFraudData] = useState<FraudScoreWorkbenchPayload | null>(null);
  const [sdkData, setSdkData] = useState<SdkReadinessPayload | null>(null);
  const [agentData, setAgentData] = useState<AgentWorkbenchPayload | null>(null);
  const [revision, setRevision] = useState(0);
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
    } catch {
      setBanner("Could not load the storefront. Refresh to reconnect.");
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
      setRevision((n) => n + 1);
      navigate("fraud");
    } catch {
      setBanner("Reset failed. Check the local server and try again.");
    } finally {
      setResetting(false);
    }
  }

  function navigate(id: ActiveTab) {
    setActiveTab(id);
    history.replaceState(null, "", "#" + id);
    window.scrollTo(0, 0);
  }

  return (
    <div className="app-shell">
      <header className="fp-head">
        <div>
          <h1>
            <svg
              width="30"
              height="30"
              viewBox="0 0 32 32"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M3 13C6 -1 26 -1 29 13M3 18C3 7 14 3 21 7S25 23 29 25M4 23C10 20 4 10 15 10S20 23 25 28M8 27C15 23 9 14 15 14S16 23 20 30M15 18Q16 27 13 30" />
            </svg>
            Fingerprint
          </h1>
          <nav aria-label="Workbench">
            {(["fraud", "sdk", "agent"] as const).map((id, i) => (
              <button
                key={id}
                data-testid={"tab-" + id}
                aria-current={id === activeTab ? "page" : undefined}
                onClick={() => navigate(id)}
              >
                {["Fraud scores", "SDK upgrade", "Agent receipts"][i]}
              </button>
            ))}
          </nav>
          <div className="row">
            <small>Local demo</small>
            <button
              className="btn btn-sm"
              data-testid="reset-demo-btn"
              disabled={resetting || loading}
              onClick={() => void handleResetDemo()}
            >
              {resetting ? "Resetting…" : "Reset demo"}
            </button>
          </div>
        </div>
      </header>
      <main className="main-content" key={revision}>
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
            {activeTab === "fraud" && <FraudScoreReviewView data={fraudData} onUpdated={setFraudData} />}
            {activeTab === "sdk" && <SdkUpgradeReadinessView data={sdkData} onUpdated={setSdkData} />}
            {activeTab === "agent" && <AgentReceiptsView data={agentData} onUpdated={setAgentData} />}
          </>
        )}
        <footer className="fp-foot">
          Northstar Goods · Independent prototype with synthetic events and simulated orders
        </footer>
      </main>
    </div>
  );
}
