import { useState } from "react";
import type { AgentWorkbenchPayload, CartDiffEntry } from "../../shared/types";
import { api, type AgentCheckoutResponse } from "../api";

interface Props {
  data: AgentWorkbenchPayload;
  onUpdated: (next: AgentWorkbenchPayload) => void;
}

function fmtUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function AgentReceiptsView({ data, onUpdated }: Props) {
  const [busy, setBusy] = useState(false);
  const [lastDecision, setLastDecision] = useState<{
    tone: "green" | "amber" | "red" | "blue";
    title: string;
    detail: string;
    diff: CartDiffEntry[];
    concurrentSummary?: string;
  } | null>(null);

  async function handleSignApproval() {
    setBusy(true);
    setLastDecision(null);
    try {
      const next = await api.signAgentApproval(10);
      onUpdated(next);
      const ap = next.activeApproval;
      setLastDecision({
        tone: "blue",
        title: `Customer Signed Approval ${ap?.approvalId}`,
        detail: `Local Ed25519 signature bound to ${next.agentIdentity.agentId}, ${next.merchantId}, exact cart hash ${ap?.payload.cartHash.slice(0, 12)}, total ${fmtUsd(ap?.payload.totalCents ?? 0)} USD, expires ${ap?.payload.expiresAt}.`,
        diff: []
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleMutateCart(mode: "price_increase" | "add_warranty" | "reset_cart") {
    setBusy(true);
    setLastDecision(null);
    try {
      const next = await api.mutateAgentCart(mode);
      onUpdated(next);
      setLastDecision({
        tone: "amber",
        title:
          mode === "reset_cart"
            ? "Cart Restored to Initial Items"
            : "Cart Mutated After Approval (Simulated Drift / Prompt Injection)",
        detail:
          mode === "reset_cart"
            ? `Cart reset to ${fmtUsd(next.currentCart.totalCents)} USD.`
            : `Live cart total is now ${fmtUsd(next.currentCart.totalCents)} USD (hash ${next.currentCart.cartHash.slice(0, 12)}). Submit checkout to verify that the mismatch blocks payment and demands fresh approval.`,
        diff: []
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleAdvanceClock() {
    setBusy(true);
    setLastDecision(null);
    try {
      const next = await api.advanceAgentClock(15);
      onUpdated(next);
      setLastDecision({
        tone: "amber",
        title: "Simulated Clock Advanced +15 Minutes",
        detail: `Merchant clock is now ${next.simulatedClockIso}. Any earlier 10-minute approval is now expired.`,
        diff: []
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeApproval() {
    setBusy(true);
    setLastDecision(null);
    try {
      const next = await api.revokeAgentApproval(data.activeApproval?.approvalId);
      onUpdated(next);
      setLastDecision({
        tone: "red",
        title: `Customer Revoked Approval ${data.activeApproval?.approvalId ?? ""}`,
        detail: "Revocation recorded in SQLite. Any checkout attempt using this approval will be blocked with zero orders created.",
        diff: []
      });
    } finally {
      setBusy(false);
    }
  }

  function applyCheckoutResult(res: AgentCheckoutResponse, concurrentSummary?: string) {
    onUpdated(res.workbench);
    const tone =
      res.httpStatus === 200
        ? "green"
        : res.decision === "REAPPROVAL_REQUIRED_CART_MUTATED"
          ? "amber"
          : "red";
    setLastDecision({
      tone,
      title: `[HTTP ${res.httpStatus}] ${res.decision.replace(/_/g, " ")}`,
      detail: res.reason,
      diff: res.receipt.cartDiff,
      concurrentSummary
    });
  }

  async function handleSingleCheckout() {
    setBusy(true);
    setLastDecision(null);
    try {
      const res = await api.submitAgentCheckoutRaw(data.activeApproval?.approvalId);
      applyCheckoutResult(res);
    } finally {
      setBusy(false);
    }
  }

  async function handleConcurrentCheckoutRetries() {
    setBusy(true);
    setLastDecision(null);
    try {
      // Fire TWO truly concurrent HTTP POST checkout requests for the exact same checkout + approval!
      const [resA, resB] = await Promise.all([
        api.submitAgentCheckoutRaw(data.activeApproval?.approvalId),
        api.submitAgentCheckoutRaw(data.activeApproval?.approvalId)
      ]);
      const latest = resB.workbench.receipts.length >= resA.workbench.receipts.length ? resB : resA;
      const orderIds = [resA.order?.orderId ?? "none", resB.order?.orderId ?? "none"];
      const sameOrder =
        resA.httpStatus === 200 &&
        resB.httpStatus === 200 &&
        resA.order?.orderId !== undefined &&
        resA.order?.orderId === resB.order?.orderId;
      const summary = sameOrder
        ? `Concurrent retry check passed: Request #1 (HTTP ${resA.httpStatus}, ${resA.decision}) & Request #2 (HTTP ${resB.httpStatus}, ${resB.decision}) both resolved to the EXACT same order ${orderIds[0]}. Total persisted orders in SQLite: ${latest.workbench.orders.length}.`
        : `Concurrent results: Req #1 HTTP ${resA.httpStatus} (${resA.decision}, order ${orderIds[0]}) · Req #2 HTTP ${resB.httpStatus} (${resB.decision}, order ${orderIds[1]}) · Persisted orders: ${latest.workbench.orders.length}.`;

      applyCheckoutResult(latest, summary);
    } finally {
      setBusy(false);
    }
  }

  const active = data.activeApproval;
  const persistedOrder = data.orders[0] ?? null;
  const cartDrifted =
    active !== null &&
    active.status === "ACTIVE" &&
    active.payload.cartHash !== data.currentCart.cartHash;

  return (
    <div className="stack-lg">
      {/* Header & Three Evidence Panels Together */}
      <section className="card stack-md">
        <div className="row-between">
          <div>
            <div className="eyebrow">
              Merchant Operations Review · AP2-Informed Local Proof of Concept
            </div>
            <h2 className="section-title" style={{ marginTop: 4 }}>
              Agent Action Receipts — {data.merchantName}
            </h2>
            <p className="section-sub">
              Combines three distinct pieces of evidence on one screen: synthetic agent identity,
              customer’s signed single-checkout approval, and the merchant’s atomic decision
              receipt.
            </p>
          </div>
          <div className="row">
            <span className="badge badge-neutral mono">Checkout {data.checkoutId}</span>
            <span className="badge badge-neutral mono">Clock {data.simulatedClockIso}</span>
            <span
              className={`badge ${data.orders.length > 0 ? "badge-green" : "badge-neutral"}`}
              data-testid="persisted-orders-badge"
            >
              Persisted Orders: {data.orders.length}
            </span>
          </div>
        </div>

        {/* Decision Feedback Banner + Exact Cart Diff */}
        {lastDecision && (
          <div
            className={`callout callout-${lastDecision.tone} stack-sm`}
            role="status"
            data-testid="agent-decision-banner"
          >
            <div className="row-between">
              <strong>{lastDecision.title}</strong>
              <button type="button" className="btn btn-sm" onClick={() => setLastDecision(null)}>
                Dismiss
              </button>
            </div>
            <div>{lastDecision.detail}</div>
            {lastDecision.concurrentSummary && (
              <div
                style={{ fontWeight: 600, marginTop: 4 }}
                data-testid="concurrent-retry-summary"
              >
                {lastDecision.concurrentSummary}
              </div>
            )}
            {lastDecision.diff.length > 0 && (
              <div className="table-scroll" style={{ marginTop: 6 }} data-testid="cart-diff-table">
                <table className="data-table" style={{ minWidth: 480 }}>
                  <thead>
                    <tr>
                      <th>Change</th>
                      <th>Item</th>
                      <th>Customer Approved</th>
                      <th>Current Live Cart</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lastDecision.diff.map((d, idx) => (
                      <tr key={`${d.kind}_${idx}`}>
                        <td>
                          <span className="badge badge-amber">{d.kind.replace(/_/g, " ")}</span>
                        </td>
                        <td style={{ fontWeight: 600 }}>
                          {d.title} {d.sku ? <span className="meta-muted mono">({d.sku})</span> : ""}
                        </td>
                        <td className="mono">{d.approvedValue}</td>
                        <td className="mono" style={{ color: "var(--red)", fontWeight: 600 }}>
                          {d.currentValue}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* THREE DISTINCT EVIDENCE PANELS SIDE-BY-SIDE */}
        <div className="grid-3">
          {/* Evidence 1: Synthetic Agent Identity Result */}
          <div className="card-subtle stack-sm" data-testid="evidence-agent-identity">
            <div className="row-between">
              <span className="eyebrow">1. Synthetic Agent Identity</span>
              <span className="badge badge-blue">{data.agentIdentity.verificationStatus}</span>
            </div>
            <strong style={{ fontSize: 15 }}>{data.agentIdentity.agentName}</strong>
            <div className="meta-muted">{data.agentIdentity.provider}</div>
            <div className="stack-sm" style={{ fontSize: 12.5, marginTop: 4 }}>
              <div>
                <strong>Agent ID:</strong> <span className="mono">{data.agentIdentity.agentId}</span>
              </div>
              <div>
                <strong>Visitor / Event:</strong>{" "}
                <span className="mono">
                  {data.agentIdentity.visitorId} · {data.agentIdentity.eventId}
                </span>
              </div>
              <div>
                <strong>Confidence:</strong>{" "}
                <span className="mono">{data.agentIdentity.confidenceScore}</span> ·{" "}
                {data.agentIdentity.botCategory}
              </div>
              <div>
                <strong>Per-Agent Rule:</strong>{" "}
                <span className="mono">{data.agentIdentity.perAgentRule}</span>
              </div>
            </div>
          </div>

          {/* Evidence 2: Customer's Signed Local Approval (AP2-Informed) */}
          <div
            className={
              active?.status === "ACTIVE" && !cartDrifted
                ? "card-orange-tint stack-sm"
                : "card-subtle stack-sm"
            }
            data-testid="evidence-customer-approval"
          >
            <div className="row-between">
              <span className="eyebrow">2. Signed Customer Approval</span>
              {active ? (
                <span
                  className={`badge ${
                    active.status === "ACTIVE"
                      ? cartDrifted
                        ? "badge-amber"
                        : "badge-green"
                      : active.status === "CONSUMED"
                        ? "badge-blue"
                        : "badge-red"
                  }`}
                  data-testid="approval-status-badge"
                >
                  {cartDrifted ? "STALE (CART CHANGED)" : active.status}
                </span>
              ) : (
                <span className="badge badge-neutral">NONE SIGNED</span>
              )}
            </div>

            {active ? (
              <div className="stack-sm" style={{ fontSize: 12.5 }}>
                <div>
                  <strong>Approval ID:</strong>{" "}
                  <span className="mono">{active.approvalId}</span> ·{" "}
                  <span className="badge badge-green">
                    {active.signatureAlgorithm} {active.signatureValid ? "Valid" : "Invalid"}
                  </span>
                </div>
                <div>
                  <strong>Bound Scope:</strong>{" "}
                  <span className="mono">
                    {active.payload.merchantId} · {active.payload.checkoutId}
                  </span>
                </div>
                <div>
                  <strong>Bound Total & Cap:</strong>{" "}
                  <strong className="mono tabular">
                    {fmtUsd(active.payload.totalCents)} {active.payload.currency}
                  </strong>
                </div>
                <div>
                  <strong>Bound Cart Hash:</strong>{" "}
                  <span className="mono">{active.payload.cartHash.slice(0, 16)}…</span>
                </div>
                <div>
                  <strong>Expiry:</strong> <span className="mono">{active.payload.expiresAt}</span>
                </div>
                {active.revokedAt && (
                  <div style={{ color: "var(--red)", fontWeight: 600 }}>
                    Revoked at <span className="mono">{active.revokedAt}</span>
                  </div>
                )}
                {active.consumedByOrderId && (
                  <div style={{ color: "var(--green)", fontWeight: 600 }}>
                    Consumed atomically by <span className="mono">{active.consumedByOrderId}</span>
                  </div>
                )}
              </div>
            ) : (
              <div className="meta-muted">
                No signed customer approval yet. Approve the current cart below to issue a local
                Ed25519-signed approval bound to this exact cart, merchant, agent, total, and
                expiry.
              </div>
            )}
          </div>

          {/* Evidence 3: Merchant Decision & Persisted Order */}
          <div className="card-subtle stack-sm" data-testid="evidence-merchant-decision">
            <div className="row-between">
              <span className="eyebrow">3. Merchant Decision & Order</span>
              {persistedOrder ? (
                <span className="badge badge-green">ORDER PERSISTED</span>
              ) : (
                <span className="badge badge-neutral">0 ORDERS CREATED</span>
              )}
            </div>

            {persistedOrder ? (
              <div className="stack-sm" style={{ fontSize: 12.5 }} data-testid="persisted-order-card">
                <div>
                  <strong>Order ID:</strong>{" "}
                  <strong className="mono">{persistedOrder.orderId}</strong>
                </div>
                <div>
                  <strong>Settled Total:</strong>{" "}
                  <strong className="mono tabular">
                    {fmtUsd(persistedOrder.totalCents)} {persistedOrder.currency}
                  </strong>
                </div>
                <div>
                  <strong>Consumed Approval:</strong>{" "}
                  <span className="mono">{persistedOrder.approvalId}</span>
                </div>
                <div>
                  <strong>Receipt Hash:</strong>{" "}
                  <span className="mono">{persistedOrder.receiptHash.slice(0, 16)}…</span>
                </div>
                <div className="meta-muted">
                  Persisted in SQLite <span className="mono">agent_orders</span> (strictly 1 order
                  per checkout).
                </div>
              </div>
            ) : (
              <div className="stack-sm" style={{ fontSize: 12.5 }}>
                <div>
                  <strong>Live Cart Total:</strong>{" "}
                  <strong className="mono tabular">
                    {fmtUsd(data.currentCart.totalCents)} USD
                  </strong>
                </div>
                <div>
                  <strong>Live Cart Hash:</strong>{" "}
                  <span className="mono">{data.currentCart.cartHash.slice(0, 16)}…</span>
                </div>
                <div className="meta-muted">
                  {cartDrifted
                    ? "Cart hash no longer matches the signed approval — checkout will block and require fresh approval."
                    : "Ready to verify customer approval and execute single-use atomic checkout."}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Live Storefront Cart + Customer / Agent Actions */}
        <div className="stack-sm">
          <div className="row-between">
            <h3 className="card-title">
              Current Mock Storefront Cart ({fmtUsd(data.currentCart.totalCents)} USD)
            </h3>
            <div className="row">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleSignApproval()}
                disabled={busy || Boolean(persistedOrder)}
                data-testid="sign-approval-btn"
              >
                {active ? "Customer: Re-Approve Current Cart (Ed25519)" : "Customer: Approve Cart (Sign Ed25519)"}
              </button>
              <button
                type="button"
                className="btn btn-dark btn-sm"
                onClick={() => void handleSingleCheckout()}
                disabled={busy}
                data-testid="submit-agent-checkout-btn"
              >
                Agent: Submit Checkout
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleConcurrentCheckoutRetries()}
                disabled={busy}
                data-testid="submit-concurrent-checkout-btn"
              >
                Submit 2 Concurrent Retries (Atomic Test)
              </button>
              {active && active.status === "ACTIVE" && (
                <button
                  type="button"
                  className="btn btn-danger-outline btn-sm"
                  onClick={() => void handleRevokeApproval()}
                  disabled={busy}
                  data-testid="revoke-approval-btn"
                >
                  Revoke Approval
                </button>
              )}
            </div>
          </div>

          <div
            className="table-scroll"
            role="region"
            aria-label="Current storefront cart items"
            tabIndex={0}
          >
            <table className="data-table" style={{ minWidth: 520 }}>
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Item</th>
                  <th>Qty</th>
                  <th>Unit Price</th>
                  <th>Line Total</th>
                </tr>
              </thead>
              <tbody>
                {data.currentCart.items.map((item) => (
                  <tr key={item.sku}>
                    <td className="mono">{item.sku}</td>
                    <td style={{ fontWeight: 600 }}>{item.title}</td>
                    <td className="mono tabular">{item.qty}</td>
                    <td className="mono tabular">{fmtUsd(item.unitPriceCents)}</td>
                    <td className="mono tabular">{fmtUsd(item.qty * item.unitPriceCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Clearly Separated Simulator Controls */}
      <section className="simulator-zone" data-testid="agent-simulator-zone">
        <div className="row-between">
          <div className="row">
            <span className="simulator-tag">Simulated Storefront Mutators · Demo Controls Only</span>
            <strong>Test Post-Approval Drift, Expiry & Revocation</strong>
          </div>
          <span className="meta-muted">Zero live payments · Local SQLite WAL + Ed25519</span>
        </div>

        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleMutateCart("price_increase")}
            disabled={busy || Boolean(persistedOrder)}
            data-testid="mutate-price-btn"
          >
            Mutate Cart: Bump Camera Price (+$30)
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleMutateCart("add_warranty")}
            disabled={busy || Boolean(persistedOrder)}
            data-testid="mutate-add-item-btn"
          >
            Mutate Cart: Inject Unapproved Add-On (+$45)
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleAdvanceClock()}
            disabled={busy}
            data-testid="advance-clock-btn"
          >
            Advance Simulated Clock (+15 min → Expire)
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void handleMutateCart("reset_cart")}
            disabled={busy || Boolean(persistedOrder)}
            data-testid="restore-cart-btn"
          >
            Restore Original Cart
          </button>
        </div>
      </section>

      {/* Append-Only Merchant Decision Receipts Log */}
      <section className="card stack-md">
        <div className="row-between">
          <div>
            <h3 className="card-title">
              Persisted Merchant Decision Receipts ({data.receipts.length})
            </h3>
            <p className="section-sub">
              Append-only audit trail recording every allowed, blocked, mutated, expired, revoked,
              and idempotent checkout attempt.
            </p>
          </div>
        </div>

        {data.receipts.length === 0 ? (
          <div className="card-subtle meta-muted">
            No checkout decisions recorded yet. Approve the cart and test a mutation, expiry,
            revocation, or concurrent atomic checkout above.
          </div>
        ) : (
          <div
            className="table-scroll"
            role="region"
            aria-label="Merchant decision receipts log"
            tabIndex={0}
          >
            <table className="data-table">
              <thead>
                <tr>
                  <th>Receipt ID</th>
                  <th>Approval</th>
                  <th>Decision & HTTP</th>
                  <th>Order ID</th>
                  <th>Reason & Diff</th>
                </tr>
              </thead>
              <tbody>
                {data.receipts.map((r) => (
                  <tr key={r.receiptId}>
                    <td className="mono">
                      <div>{r.receiptId}</div>
                      <div className="meta-muted">{r.recordedAt}</div>
                    </td>
                    <td className="mono">{r.approvalId ?? "—"}</td>
                    <td>
                      <span
                        className={`badge ${
                          r.httpStatus === 200
                            ? "badge-green"
                            : r.decision === "REAPPROVAL_REQUIRED_CART_MUTATED"
                              ? "badge-amber"
                              : "badge-red"
                        }`}
                      >
                        {r.decision.replace(/_/g, " ")}
                      </span>
                      <div className="meta-muted mono" style={{ marginTop: 3 }}>
                        HTTP {r.httpStatus}
                        {r.idempotentReplay ? " · idempotent retry" : ""}
                      </div>
                    </td>
                    <td className="mono">
                      {r.orderId ? <strong>{r.orderId}</strong> : <span className="meta-muted">none (0 created)</span>}
                    </td>
                    <td>
                      <div>{r.reason}</div>
                      {r.cartDiff.length > 0 && (
                        <div className="meta-muted" style={{ marginTop: 3 }}>
                          Diff:{" "}
                          {r.cartDiff
                            .map((d) => `${d.title} (${d.approvedValue} → ${d.currentValue})`)
                            .join(" · ")}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
