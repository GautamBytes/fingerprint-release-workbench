import "./agent-receipts.css";
import { useState } from "react";
import type { AgentWorkbenchPayload, AgentCheckoutDecisionCode } from "../../shared/types";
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
  const [results, setResults] = useState<AgentCheckoutResponse[]>([]);
  const [error, setError] = useState("");
  const active = data.activeApproval;
  const persistedOrder = data.orders[0];
  const signed = active?.payload;
  const cart = data.currentCart;
  const cartDrifted = active?.status === "ACTIVE" && signed?.cartHash !== cart.cartHash;
  const delta = signed ? cart.totalCents - signed.totalCents : 0;
  const hasWarranty = cart.items.some((item) => item.sku === "NS-WAR-045");
  const sameOrder =
    results.length === 2 && !!results[0].order && results[0].order.orderId === results[1].order?.orderId;
  const last = results.find((r) => r.httpStatus !== 200) ?? results.at(-1);
  const expired =
    active?.status === "ACTIVE" && Date.parse(active.payload.expiresAt) <= Date.parse(data.simulatedClockIso);
  const labels: Record<AgentCheckoutDecisionCode, string> = {
    REAPPROVAL_REQUIRED_CART_MUTATED: "Blocked · Cart changed",
    BLOCKED_APPROVAL_EXPIRED: "Blocked · Approval expired",
    BLOCKED_APPROVAL_REVOKED: "Blocked · Approval revoked",
    BLOCKED_NO_APPROVAL: "Blocked · Approval missing",
    BLOCKED_SIGNATURE_INVALID: "Blocked · Invalid signature",
    BLOCKED_APPROVAL_ALREADY_CONSUMED: "Blocked · Approval already used",
    APPROVED_ORDER_CREATED: "Order recorded",
    IDEMPOTENT_REPLAY_SAME_ORDER: "Original order returned"
  };
  const status = persistedOrder
    ? "Order recorded"
    : active?.status === "REVOKED"
      ? "Approval revoked"
      : expired || active?.status === "EXPIRED"
        ? "Approval expired"
        : cartDrifted
          ? "Cart changed"
          : active
            ? "Approval signed"
            : "Awaiting approval";

  async function run(task: () => Promise<AgentWorkbenchPayload>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setResults([]);
    try {
      onUpdated(await task());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the checkout. Refresh before trying again.");
    } finally {
      setBusy(false);
    }
  }
  function submit(concurrent: boolean) {
    return run(async () => {
      const send = () => api.submitAgentCheckoutRaw(active?.approvalId);
      const responses = concurrent ? await Promise.all([send(), send()]) : [await send()];
      setResults(responses);
      return responses.reduce((latest, r) =>
        r.workbench.receipts.length > latest.workbench.receipts.length ? r : latest
      ).workbench;
    });
  }
  return (
    <div className="ar-view">
      <div className="row-between ar-head">
        <div>
          <h2 className="section-title">Agent action receipts</h2>
          <p className="section-sub">
            {data.agentIdentity.agentName} · {data.merchantName} · Simulated checkout
          </p>
        </div>
        <div className="row ar-actions">
          <button
            className="btn btn-primary"
            data-testid="sign-approval-btn"
            disabled={busy || !!persistedOrder}
            onClick={() => run(() => api.signAgentApproval(10))}
          >
            {active ? "Approve again" : "Approve cart"}
          </button>
          <button
            className="btn btn-dark"
            data-testid="submit-agent-checkout-btn"
            disabled={busy}
            onClick={() => submit(false)}
          >
            Submit checkout
          </button>
          <button
            className="btn"
            data-testid="submit-concurrent-checkout-btn"
            disabled={busy}
            onClick={() => submit(true)}
          >
            Send 2 requests
          </button>
        </div>
      </div>
      {error && (
        <p role="alert" className="callout callout-red">
          {error}
        </p>
      )}
      <div className="ar-pair">
        <section className="ar-sheet">
          <div className="row-between">
            <h3 className="card-title">Customer cart</h3>
            <span className="ar-tag">
              {active
                ? active.signatureAlgorithm + (active.signatureValid ? " · Signed" : " · Invalid")
                : "Unsigned"}
            </span>
          </div>
          <div
            className="ar-table"
            data-testid="cart-diff-table"
            role="region"
            aria-label="Current storefront cart items"
          >
            <div className="ar-line ar-col">
              <span>Item</span>
              <span>Approved</span>
              <span>Current</span>
            </div>
            {cart.items.map((item) => {
              const prior = signed?.items.find((x) => x.sku === item.sku);
              const changed = !!signed && prior?.unitPriceCents !== item.unitPriceCents;
              return (
                <div className="ar-line" key={item.sku} data-change={changed}>
                  <span title={item.sku}>
                    {item.title.replace(" (Unapproved Add-On)", "")}
                    {item.qty > 1 && " × " + item.qty}
                  </span>
                  <span>{prior ? fmtUsd(prior.qty * prior.unitPriceCents) : signed ? "Added" : "—"}</span>
                  <b>{fmtUsd(item.qty * item.unitPriceCents)}</b>
                </div>
              );
            })}
            {signed?.items
              .filter((i) => !cart.items.some((x) => x.sku === i.sku))
              .map((item) => (
                <div className="ar-line" key={item.sku} data-change="true">
                  <span>{item.title}</span>
                  <span>{fmtUsd(item.qty * item.unitPriceCents)}</span>
                  <b>Removed</b>
                </div>
              ))}
            <div className="ar-line ar-total">
              <b>Total · USD</b>
              <b>{signed ? fmtUsd(signed.totalCents) : "—"}</b>
              <b>{fmtUsd(cart.totalCents)}</b>
            </div>
          </div>
        </section>
        <section
          className="ar-sheet ar-receipt"
          data-status={persistedOrder ? "complete" : last || cartDrifted || expired ? "warn" : "normal"}
        >
          <div className="row-between">
            <h3 className="card-title">Merchant receipt</h3>
            <span data-testid="persisted-orders-badge" className="ar-tag">
              {data.orders.length} {data.orders.length === 1 ? "order" : "orders"} saved
            </span>
          </div>
          <div
            className="ar-status"
            key={last?.receipt.receiptId ?? status}
            role="status"
            data-testid="agent-decision-banner"
          >
            <h3>{sameOrder ? "Two requests, one order" : last ? labels[last.decision] : status}</h3>
            {sameOrder && (
              <div data-testid="concurrent-retry-summary">
                Both requests returned <b className="mono">{persistedOrder?.orderId}</b>.
              </div>
            )}
            {!sameOrder && (
              <p>
                {last?.receipt.cartDiff.length || cartDrifted
                  ? (delta > 0 ? "+" : "") +
                    fmtUsd(delta) +
                    " since approval. Review the new total before approving again."
                  : persistedOrder
                    ? fmtUsd(persistedOrder.totalCents) + " recorded against this checkout."
                    : !active
                      ? "Only the customer can authorize this exact cart. The signature lasts ten minutes."
                      : active.status === "ACTIVE" && !expired
                        ? "Try changing the cart, or send two checkouts at once to test duplicate handling."
                        : "A new signature is required before checkout."}
              </p>
            )}
            {results.map((r, i) => (
              <div className="ar-response" key={r.receipt.receiptId}>
                <span>Request {i + 1}</span>
                <b>
                  {r.idempotentReplay
                    ? "Existing order"
                    : r.httpStatus === 200
                      ? "Order created"
                      : "No order created"}
                </b>
                <span className="mono">HTTP {r.httpStatus}</span>
              </div>
            ))}
          </div>
          <div className="ar-strip">
            <span>Checkout</span>
            <span className="mono">{data.checkoutId}</span>
          </div>
        </section>
      </div>
      <section className="ar-sim row" data-testid="agent-simulator-zone">
        <span className="eyebrow">Simulation</span>
        <button
          className="btn btn-sm"
          data-testid="mutate-add-item-btn"
          disabled={busy || !!persistedOrder || hasWarranty}
          onClick={() => run(() => api.mutateAgentCart("add_warranty"))}
        >
          Add warranty +$45
        </button>
        <button
          className="btn btn-sm"
          data-testid="mutate-price-btn"
          disabled={busy || !!persistedOrder}
          onClick={() => run(() => api.mutateAgentCart("price_increase"))}
        >
          Raise price +$30
        </button>
        <button
          className="btn btn-sm"
          data-testid="advance-clock-btn"
          disabled={busy}
          onClick={() => run(() => api.advanceAgentClock(15))}
        >
          Advance 15 min
        </button>
        <button
          className="btn btn-sm"
          data-testid="restore-cart-btn"
          disabled={busy || !!persistedOrder}
          onClick={() => run(() => api.mutateAgentCart("reset_cart"))}
        >
          Restore cart
        </button>
        {active?.status === "ACTIVE" && (
          <button
            className="btn btn-danger-outline btn-sm"
            data-testid="revoke-approval-btn"
            disabled={busy}
            onClick={() => run(() => api.revokeAgentApproval(active.approvalId))}
          >
            Revoke approval
          </button>
        )}
        <span className="meta-muted mono">{data.simulatedClockIso.slice(11, 16)} UTC</span>
      </section>
      <details className="ar-details">
        <summary>Agent identity, signature & order details</summary>
        <p className="meta-muted">Merchant clock · {data.simulatedClockIso}</p>
        {last && (
          <p className="mono">
            {last.decision} · {last.reason}
          </p>
        )}
        {signed && (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Item</th>
                  <th>Quantity</th>
                  <th>Unit price</th>
                </tr>
              </thead>
              <tbody>
                {cart.items.map((i) => (
                  <tr key={i.sku}>
                    <td>{i.sku}</td>
                    <td>{i.title}</td>
                    <td>{i.qty}</td>
                    <td>{fmtUsd(i.unitPriceCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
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
                  <strong>Approval ID:</strong> <span className="mono">{active.approvalId}</span> ·{" "}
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
                Ed25519-signed approval bound to this exact cart, merchant, agent, total, and expiry.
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
                  <strong>Order ID:</strong> <strong className="mono">{persistedOrder.orderId}</strong>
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
                  Persisted in SQLite <span className="mono">agent_orders</span> (strictly 1 order per
                  checkout).
                </div>
              </div>
            ) : (
              <div className="stack-sm" style={{ fontSize: 12.5 }}>
                <div>
                  <strong>Live Cart Total:</strong>{" "}
                  <strong className="mono tabular">{fmtUsd(data.currentCart.totalCents)} USD</strong>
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
      </details>
      <details className="ar-details">
        <summary>Merchant decision receipts · {data.receipts.length}</summary>
        {data.receipts.length === 0 ? (
          <div className="card-subtle meta-muted">
            No checkout decisions recorded yet. Approve the cart and test a mutation, expiry, revocation, or
            concurrent atomic checkout above.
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
                      {r.orderId ? (
                        <strong>{r.orderId}</strong>
                      ) : (
                        <span className="meta-muted">none (0 created)</span>
                      )}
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
      </details>
    </div>
  );
}
