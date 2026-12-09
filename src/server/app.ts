import express, { type Express, type NextFunction, type Request, type Response } from "express";
import fs from "node:fs";
import path from "node:path";
import type {
  FraudUseCase,
  OutcomeStatus,
  SdkAdapterMode,
  SdkTrafficProfile
} from "../shared/types.js";
import { FingerprintWorkbenchStore, HttpError } from "./db.js";

export function createApp(store: FingerprintWorkbenchStore, clientDistDir?: string): Express {
  const app = express();
  app.use(express.json({ limit: "4mb" }));

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      dbPath: store.dbPath,
      counts: store.getDbVerificationCounts(),
      prototypeNotice:
        "Independent Fingerprint-inspired local prototype using synthetic data and local SQLite WAL storage."
    });
  });

  app.post("/api/reset", (_req, res) => {
    store.resetDemo();
    res.json({
      ok: true,
      fraudScore: store.getFraudScoreWorkbench(),
      sdkReadiness: store.getSdkReadinessPayload(),
      agentReceipts: store.getAgentWorkbench()
    });
  });

  // =========================================================================
  // Workflow 1: Fraud Score Release Review
  // =========================================================================

  app.get("/api/fraud-reviews", (_req, res) => {
    res.json(store.getFraudScoreWorkbench());
  });

  app.get("/api/fraud-reviews/:reviewId/events", (req, res) => {
    const cohort = typeof req.query.cohort === "string" ? req.query.cohort : undefined;
    const outcome = typeof req.query.outcome === "string" ? req.query.outcome : undefined;
    const eventIdsRaw = typeof req.query.eventIds === "string" ? req.query.eventIds : undefined;
    const onlyChallenged = req.query.onlyChallenged === "true";
    const eventIds = eventIdsRaw
      ? eventIdsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const events = store.getFraudReviewEvents(String(req.params.reviewId), {
      cohort,
      outcome,
      eventIds,
      onlyChallengedByCandidate: onlyChallenged
    });
    res.json({ events });
  });

  app.post("/api/fraud-reviews/:reviewId/verify", (req, res) => {
    const check = store.verifyFraudReviewReproducibility(String(req.params.reviewId));
    res.json(check);
  });

  app.post("/api/fraud-reviews/:reviewId/approve", (req, res) => {
    const body = req.body as { reviewerName?: string };
    const review = store.approveFraudReview(
      String(req.params.reviewId),
      body.reviewerName ?? "Elena Vance (Senior Fraud Analyst)"
    );
    res.json({
      review,
      workbench: store.getFraudScoreWorkbench()
    });
  });

  app.post("/api/fraud-outcomes/correction", (req, res) => {
    const body = req.body as {
      eventId?: string;
      outcomeStatus?: OutcomeStatus;
      source?: string;
      reason?: string;
      recordedAt?: string;
    };
    if (!body.eventId || !body.outcomeStatus || !body.reason) {
      throw new HttpError(
        400,
        "INVALID_OUTCOME_CORRECTION",
        "eventId, outcomeStatus, and reason are required."
      );
    }
    const result = store.appendOutcomeCorrection({
      eventId: body.eventId,
      outcomeStatus: body.outcomeStatus,
      source: body.source,
      reason: body.reason,
      recordedAt: body.recordedAt
    });
    res.json(result);
  });

  app.post("/api/fraud-reviews", (req, res) => {
    const body = req.body as {
      useCase?: FraudUseCase;
      title?: string;
      candidateThreshold?: number;
      outcomeCutoff?: string;
    };
    const result = store.createNewFraudReview({
      useCase: body.useCase ?? "payment_fraud",
      title: body.title,
      candidateThreshold: body.candidateThreshold,
      outcomeCutoff: body.outcomeCutoff
    });
    res.json(result);
  });

  // =========================================================================
  // Workflow 2: SDK Upgrade Readiness (Commercial JS Agent v3 -> v4)
  // =========================================================================

  app.get("/api/sdk-readiness", (_req, res) => {
    res.json(store.getSdkReadinessPayload());
  });

  app.post("/api/sdk-readiness/adapter-mode", (req, res) => {
    const body = req.body as { mode?: "v4_broken" | "v4_corrected" };
    if (body.mode !== "v4_broken" && body.mode !== "v4_corrected") {
      throw new HttpError(400, "INVALID_ADAPTER_MODE", "mode must be v4_broken or v4_corrected.");
    }
    res.json(store.setActiveV4AdapterMode(body.mode));
  });

  app.post("/api/sdk-readiness/runs", (req, res) => {
    const body = req.body as {
      trafficProfile?: SdkTrafficProfile;
      v4AdapterMode?: "v4_broken" | "v4_corrected";
    };
    const run = store.startSdkRehearsalRun({
      trafficProfile: body.trafficProfile ?? "v4_candidate",
      v4AdapterMode: body.v4AdapterMode ?? "v4_broken"
    });
    res.json(run);
  });

  // Mock Fingerprint Identification API v3 & v4 (driven directly by the browser SDK adapter!)
  app.post("/api/mock-fp/v3/identify", (req, res) => {
    const body = req.body as { linkedId?: string | null; tag?: Record<string, unknown> | null };
    res.json(store.mockFpIdentifyV3(body));
  });

  app.post("/api/mock-fp/v4/identify", (req, res) => {
    const body = req.body as {
      linkedId?: string | null;
      tags?: Record<string, unknown> | null;
      tag?: Record<string, unknown> | null;
    };
    res.json(store.mockFpIdentifyV4(body));
  });

  app.get("/api/mock-fp/v3/events/:requestId", (req, res) => {
    const ev = store.getMockFpEventV3(String(req.params.requestId));
    if (!ev) throw new HttpError(404, "EVENT_NOT_FOUND", "v3 mock event not found.");
    res.json(ev);
  });

  app.get("/api/mock-fp/v4/events/:eventId", (req, res) => {
    const ev = store.getMockFpEventV4(String(req.params.eventId));
    if (!ev) throw new HttpError(404, "EVENT_NOT_FOUND", "v4 mock event not found.");
    res.json(ev);
  });

  // Sample Storefront Backend Checkout + Downstream Review Queue Consumer
  app.post("/api/storefront/sdk-checkout", (req, res) => {
    const body = req.body as {
      runId?: string;
      journeyLabel?: string;
      adapterMode?: SdkAdapterMode;
      checkoutSessionId?: string;
      expectedCartTotalUsd?: number;
      fpRawResponse?: Record<string, unknown>;
    };
    if (
      !body.runId ||
      !body.journeyLabel ||
      !body.adapterMode ||
      !body.checkoutSessionId ||
      typeof body.expectedCartTotalUsd !== "number" ||
      !body.fpRawResponse
    ) {
      throw new HttpError(400, "INVALID_SDK_CHECKOUT", "Missing required SDK checkout parameters.");
    }
    const result = store.recordSdkCheckoutAndIngest({
      runId: body.runId,
      journeyLabel: body.journeyLabel,
      adapterMode: body.adapterMode,
      checkoutSessionId: body.checkoutSessionId,
      expectedCartTotalUsd: body.expectedCartTotalUsd,
      fpRawResponse: body.fpRawResponse
    });
    // Checkout intentionally returns HTTP 200 even when v4 downstream correlation fails!
    res.status(200).json({
      ...result,
      readiness: store.getSdkReadinessPayload()
    });
  });

  // =========================================================================
  // Workflow 3: Agent Action Receipts (AP2-Informed Local Proof of Concept)
  // =========================================================================

  app.get("/api/agent-receipts", (_req, res) => {
    res.json(store.getAgentWorkbench());
  });

  app.post("/api/agent-receipts/approve", (req, res) => {
    const body = req.body as { ttlMinutes?: number };
    res.json(store.signCustomerCartApproval({ ttlMinutes: body.ttlMinutes }));
  });

  app.post("/api/agent-receipts/mutate-cart", (req, res) => {
    const body = req.body as { mode?: "price_increase" | "add_warranty" | "reset_cart" };
    if (
      body.mode !== "price_increase" &&
      body.mode !== "add_warranty" &&
      body.mode !== "reset_cart"
    ) {
      throw new HttpError(400, "INVALID_MUTATION_MODE", "Invalid cart mutation mode.");
    }
    res.json(store.mutateAgentCart(body.mode));
  });

  app.post("/api/agent-receipts/advance-clock", (req, res) => {
    const body = req.body as { minutes?: number };
    const minutes = typeof body.minutes === "number" ? body.minutes : 15;
    res.json(store.advanceAgentClockMinutes(minutes));
  });

  app.post("/api/agent-receipts/revoke", (req, res) => {
    const body = req.body as { approvalId?: string };
    res.json(store.revokeAgentApproval(body.approvalId));
  });

  app.post("/api/agent-receipts/checkout", (req, res) => {
    const body = req.body as { approvalId?: string | null; overrideSignatureB64?: string };
    const result = store.submitAgentCheckout({
      approvalId: body.approvalId,
      overrideSignatureB64: body.overrideSignatureB64
    });
    res.status(result.httpStatus).json(result);
  });

  // Serve built React static client in production
  if (clientDistDir && fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get(/^\/(?!api\/).*/, (_req, res) => {
      res.sendFile(path.join(clientDistDir, "index.html"));
    });
  }

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({
        error: err.code,
        message: err.message,
        details: err.details ?? null
      });
      return;
    }
    console.error("Unhandled server error:", err);
    res.status(500).json({
      error: "INTERNAL_ERROR",
      message: err instanceof Error ? err.message : "Unexpected server error"
    });
  });

  return app;
}
