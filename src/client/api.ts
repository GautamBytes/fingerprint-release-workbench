import type {
  AgentCheckoutDecisionCode,
  AgentDecisionReceiptRecord,
  AgentOrderRecord,
  AgentWorkbenchPayload,
  FraudOutcomeRecord,
  FraudScoreEventRow,
  FraudScoreReviewRecord,
  FraudScoreWorkbenchPayload,
  FraudUseCase,
  OutcomeStatus,
  ReproducibilityCheckResult,
  SdkAdapterMode,
  SdkReadinessPayload,
  SdkReviewQueueItem,
  SdkTrafficProfile
} from "../shared/types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {})
    }
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(data.error ?? "REQUEST_FAILED"),
      String(data.message ?? data.reason ?? `HTTP ${res.status}`),
      data
    );
  }
  return data as T;
}

export interface AgentCheckoutResponse {
  httpStatus: number;
  decision: AgentCheckoutDecisionCode;
  reason: string;
  idempotentReplay: boolean;
  order: AgentOrderRecord | null;
  receipt: AgentDecisionReceiptRecord;
  workbench: AgentWorkbenchPayload;
}

export const api = {
  resetDemo(): Promise<{
    ok: boolean;
    fraudScore: FraudScoreWorkbenchPayload;
    sdkReadiness: SdkReadinessPayload;
    agentReceipts: AgentWorkbenchPayload;
  }> {
    return requestJson("/api/reset", { method: "POST" });
  },

  // Workflow 1: Fraud Score Release Review
  getFraudReviews(): Promise<FraudScoreWorkbenchPayload> {
    return requestJson("/api/fraud-reviews");
  },

  getFraudReviewEvents(
    reviewId: string,
    params?: { cohort?: string; outcome?: string; eventIds?: string[]; onlyChallenged?: boolean }
  ): Promise<{ events: FraudScoreEventRow[] }> {
    const qs = new URLSearchParams();
    if (params?.cohort) qs.set("cohort", params.cohort);
    if (params?.outcome) qs.set("outcome", params.outcome);
    if (params?.eventIds && params.eventIds.length > 0) qs.set("eventIds", params.eventIds.join(","));
    if (params?.onlyChallenged) qs.set("onlyChallenged", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson(`/api/fraud-reviews/${encodeURIComponent(reviewId)}/events${suffix}`);
  },

  verifyFraudReview(reviewId: string): Promise<ReproducibilityCheckResult> {
    return requestJson(`/api/fraud-reviews/${encodeURIComponent(reviewId)}/verify`, {
      method: "POST"
    });
  },

  approveFraudReview(
    reviewId: string,
    reviewerName: string
  ): Promise<{ review: FraudScoreReviewRecord; workbench: FraudScoreWorkbenchPayload }> {
    return requestJson(`/api/fraud-reviews/${encodeURIComponent(reviewId)}/approve`, {
      method: "POST",
      body: JSON.stringify({ reviewerName })
    });
  },

  appendOutcomeCorrection(input: {
    eventId: string;
    outcomeStatus: OutcomeStatus;
    source?: string;
    reason: string;
    recordedAt?: string;
  }): Promise<{ appended: FraudOutcomeRecord; workbench: FraudScoreWorkbenchPayload }> {
    return requestJson("/api/fraud-outcomes/correction", {
      method: "POST",
      body: JSON.stringify(input)
    });
  },

  createNewFraudReview(input: {
    useCase: FraudUseCase;
    title?: string;
    candidateThreshold?: number;
    outcomeCutoff?: string;
  }): Promise<{ review: FraudScoreReviewRecord; workbench: FraudScoreWorkbenchPayload }> {
    return requestJson("/api/fraud-reviews", {
      method: "POST",
      body: JSON.stringify(input)
    });
  },

  // Workflow 2: SDK Upgrade Readiness
  getSdkReadiness(): Promise<SdkReadinessPayload> {
    return requestJson("/api/sdk-readiness");
  },

  setV4AdapterMode(mode: "v4_broken" | "v4_corrected"): Promise<SdkReadinessPayload> {
    return requestJson("/api/sdk-readiness/adapter-mode", {
      method: "POST",
      body: JSON.stringify({ mode })
    });
  },

  startSdkRun(input: {
    trafficProfile: SdkTrafficProfile;
    v4AdapterMode: "v4_broken" | "v4_corrected";
  }): Promise<{ runId: string; readiness: SdkReadinessPayload }> {
    return requestJson("/api/sdk-readiness/runs", {
      method: "POST",
      body: JSON.stringify(input)
    });
  },

  submitSdkStorefrontCheckout(input: {
    runId: string;
    journeyLabel: string;
    adapterMode: SdkAdapterMode;
    checkoutSessionId: string;
    expectedCartTotalUsd: number;
    fpRawResponse: Record<string, unknown>;
  }): Promise<{
    checkoutHttpStatus: number;
    orderConfirmationRef: string;
    queueItem: SdkReviewQueueItem;
    readiness: SdkReadinessPayload;
  }> {
    return requestJson("/api/storefront/sdk-checkout", {
      method: "POST",
      body: JSON.stringify(input)
    });
  },

  // Workflow 3: Agent Action Receipts
  getAgentWorkbench(): Promise<AgentWorkbenchPayload> {
    return requestJson("/api/agent-receipts");
  },

  signAgentApproval(ttlMinutes = 10): Promise<AgentWorkbenchPayload> {
    return requestJson("/api/agent-receipts/approve", {
      method: "POST",
      body: JSON.stringify({ ttlMinutes })
    });
  },

  mutateAgentCart(
    mode: "price_increase" | "add_warranty" | "reset_cart"
  ): Promise<AgentWorkbenchPayload> {
    return requestJson("/api/agent-receipts/mutate-cart", {
      method: "POST",
      body: JSON.stringify({ mode })
    });
  },

  advanceAgentClock(minutes: number): Promise<AgentWorkbenchPayload> {
    return requestJson("/api/agent-receipts/advance-clock", {
      method: "POST",
      body: JSON.stringify({ minutes })
    });
  },

  revokeAgentApproval(approvalId?: string): Promise<AgentWorkbenchPayload> {
    return requestJson("/api/agent-receipts/revoke", {
      method: "POST",
      body: JSON.stringify({ approvalId })
    });
  },

  async submitAgentCheckoutRaw(approvalId?: string | null): Promise<AgentCheckoutResponse> {
    const res = await fetch("/api/agent-receipts/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approvalId: approvalId ?? undefined })
    });
    return (await res.json()) as AgentCheckoutResponse;
  }
};
