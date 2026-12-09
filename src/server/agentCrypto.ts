import crypto from "node:crypto";
import type { CartDiffEntry, CartItem, SignedApprovalPayload } from "../shared/types.js";

export function formatUsdCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function computeCartTotalCents(items: CartItem[]): number {
  return items.reduce((sum, item) => sum + item.qty * item.unitPriceCents, 0);
}

export function canonicalizeCart(items: CartItem[]): CartItem[] {
  return [...items]
    .map((item) => ({
      sku: item.sku,
      title: item.title,
      qty: item.qty,
      unitPriceCents: item.unitPriceCents
    }))
    .sort((a, b) => a.sku.localeCompare(b.sku));
}

export function computeCartHash(items: CartItem[], currency: "USD" = "USD"): string {
  const canonical = canonicalizeCart(items);
  const totalCents = computeCartTotalCents(canonical);
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ currency, totalCents, items: canonical }))
    .digest("hex");
}

export function canonicalizeApprovalPayload(payload: SignedApprovalPayload): string {
  const normalized: SignedApprovalPayload = {
    protocol: payload.protocol,
    approvalId: payload.approvalId,
    checkoutId: payload.checkoutId,
    agentId: payload.agentId,
    merchantId: payload.merchantId,
    customerId: payload.customerId,
    customerName: payload.customerName,
    currency: payload.currency,
    totalCents: payload.totalCents,
    maxSpendCents: payload.maxSpendCents,
    cartHash: payload.cartHash,
    items: canonicalizeCart(payload.items),
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    singleUseNonce: payload.singleUseNonce
  };
  return JSON.stringify(normalized);
}

export function generateLocalEd25519Keypair(): {
  publicKeyPem: string;
  privateKeyPem: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  };
}

export function signApprovalPayload(payload: SignedApprovalPayload, privateKeyPem: string): string {
  const message = Buffer.from(canonicalizeApprovalPayload(payload), "utf8");
  const signature = crypto.sign(null, message, privateKeyPem);
  return signature.toString("base64");
}

export function verifyApprovalSignature(
  payload: SignedApprovalPayload,
  signatureB64: string,
  publicKeyPem: string
): boolean {
  try {
    const message = Buffer.from(canonicalizeApprovalPayload(payload), "utf8");
    const sigBuf = Buffer.from(signatureB64, "base64");
    return crypto.verify(null, message, publicKeyPem, sigBuf);
  } catch {
    return false;
  }
}

export function computeCartDiff(approvedItems: CartItem[], currentItems: CartItem[]): CartDiffEntry[] {
  const diffs: CartDiffEntry[] = [];
  const approvedMap = new Map(approvedItems.map((it) => [it.sku, it]));
  const currentMap = new Map(currentItems.map((it) => [it.sku, it]));

  const allSkus = Array.from(new Set([...approvedMap.keys(), ...currentMap.keys()])).sort();
  for (const sku of allSkus) {
    const prev = approvedMap.get(sku);
    const curr = currentMap.get(sku);
    if (!prev && curr) {
      diffs.push({
        kind: "ITEM_ADDED",
        sku,
        title: curr.title,
        approvedValue: "Not in approved cart",
        currentValue: `${curr.qty} × ${formatUsdCents(curr.unitPriceCents)}`
      });
    } else if (prev && !curr) {
      diffs.push({
        kind: "ITEM_REMOVED",
        sku,
        title: prev.title,
        approvedValue: `${prev.qty} × ${formatUsdCents(prev.unitPriceCents)}`,
        currentValue: "Removed from cart"
      });
    } else if (prev && curr) {
      if (prev.unitPriceCents !== curr.unitPriceCents) {
        diffs.push({
          kind: "PRICE_CHANGED",
          sku,
          title: curr.title,
          approvedValue: formatUsdCents(prev.unitPriceCents),
          currentValue: formatUsdCents(curr.unitPriceCents)
        });
      }
      if (prev.qty !== curr.qty) {
        diffs.push({
          kind: "QTY_CHANGED",
          sku,
          title: curr.title,
          approvedValue: `Qty ${prev.qty}`,
          currentValue: `Qty ${curr.qty}`
        });
      }
    }
  }

  const prevTotal = computeCartTotalCents(approvedItems);
  const currTotal = computeCartTotalCents(currentItems);
  if (prevTotal !== currTotal) {
    diffs.push({
      kind: "TOTAL_CHANGED",
      sku: null,
      title: "Checkout Total",
      approvedValue: `${formatUsdCents(prevTotal)} USD`,
      currentValue: `${formatUsdCents(currTotal)} USD`
    });
  }

  return diffs;
}
