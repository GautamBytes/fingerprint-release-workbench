import type {
  CartItem,
  EventSignals,
  FraudUseCase,
  OutcomeStatus,
  ReleaseCriteria,
  SyntheticAgentIdentity
} from "../shared/types.js";

export interface SeedFraudEvent {
  eventId: string;
  useCase: FraudUseCase;
  cohort: string;
  cohortLabel: string;
  occurredAt: string;
  visitorId: string;
  customerHandle: string;
  amountUsd: number;
  currentModelVersion: string;
  currentScore: number;
  candidateModelVersion: string;
  candidateScore: number;
  signals: EventSignals;
}

export interface SeedOutcomeEvent {
  eventId: string;
  outcomeStatus: OutcomeStatus;
  recordedAt: string;
  source: string;
  reason: string;
  /** References an earlier outcome on the same eventId if this is a correction */
  isCorrection?: boolean;
}

export const DEFAULT_RELEASE_CRITERIA: ReleaseCriteria = {
  maxLegitChallengeRatePct: 8.0,
  maxLegitChallengeDeltaPct: 3.0,
  minOutcomeCoveragePct: 75.0,
  minFraudDetectionGainPct: 0.0
};

export const FROZEN_CUTOFF_ISO = "2026-12-01T00:00:00Z";

export const COHORT_LABELS: Record<string, string> = {
  desktop_web_us: "Desktop Web · US",
  android_mobile_web: "Android Mobile Web",
  ios_app_mobile: "iOS App / Mobile Safari",
  desktop_web_eu_new_checkout: "Desktop Web · EU New Checkout"
};

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

function makePaymentFraudFixtures(): {
  events: SeedFraudEvent[];
  outcomes: SeedOutcomeEvent[];
} {
  const events: SeedFraudEvent[] = [];
  const outcomes: SeedOutcomeEvent[] = [];
  let idx = 1;

  const pushEvent = (params: {
    cohort: string;
    dayOffset: number;
    amountUsd: number;
    currentScore: number;
    candidateScore: number;
    outcome: OutcomeStatus;
    outcomeRecordedAt: string;
    outcomeSource: string;
    outcomeReason: string;
    signals: EventSignals;
    reversal?: {
      outcomeStatus: OutcomeStatus;
      recordedAt: string;
      source: string;
      reason: string;
    };
  }) => {
    const eventId = `ev_pf_${pad3(idx)}`;
    const day = 10 + (params.dayOffset % 20);
    const hour = 8 + (idx % 12);
    const occurredAt = `2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String((idx * 7) % 60).padStart(2, "0")}:00Z`;
    events.push({
      eventId,
      useCase: "payment_fraud",
      cohort: params.cohort,
      cohortLabel: COHORT_LABELS[params.cohort],
      occurredAt,
      visitorId: `vis_ns_${pad3(idx + 100)}`,
      customerHandle: `buyer_${pad3(idx)}@northstar-demo.local`,
      amountUsd: params.amountUsd,
      currentModelVersion: "fs-pf-v2.1",
      currentScore: params.currentScore,
      candidateModelVersion: "fs-pf-v2.4",
      candidateScore: params.candidateScore,
      signals: params.signals
    });
    outcomes.push({
      eventId,
      outcomeStatus: params.outcome,
      recordedAt: params.outcomeRecordedAt,
      source: params.outcomeSource,
      reason: params.outcomeReason
    });
    if (params.reversal) {
      outcomes.push({
        eventId,
        outcomeStatus: params.reversal.outcomeStatus,
        recordedAt: params.reversal.recordedAt,
        source: params.reversal.source,
        reason: params.reversal.reason,
        isCorrection: true
      });
    }
    idx += 1;
  };

  // 1. desktop_web_us (30 events: 8 FRAUD, 21 LEGIT, 1 PENDING) -> coverage 29/30 = 96.7%
  // Current (thr 70): fraud 6/8 (75.0%), legit challenged 4/21 (19.0%)
  // Candidate (thr 70): fraud 8/8 (100.0%), legit challenged 1/21 (4.8%)
  for (let i = 0; i < 8; i++) {
    const cur = i < 6 ? 78 + (i % 4) * 4 : 58 + i;
    const cand = 84 + (i % 5) * 3;
    pushEvent({
      cohort: "desktop_web_us",
      dayOffset: i,
      amountUsd: 320 + i * 45,
      currentScore: cur,
      candidateScore: cand,
      outcome: "CONFIRMED_FRAUD",
      outcomeRecordedAt: `2026-11-${String(18 + (i % 8)).padStart(2, "0")}T12:00:00Z`,
      outcomeSource: "chargeback_feed",
      outcomeReason: "Issuer confirmed unauthorized card-not-present transaction (reason 10.4).",
      signals: {
        vpn: i % 2 === 0,
        tampering: true,
        incognito: true,
        suspectScore: 42 + i * 3,
        deviceAgeDays: 1,
        velocity24h: 6 + (i % 4),
        botDetected: false
      }
    });
  }
  for (let i = 0; i < 21; i++) {
    const cur = i < 4 ? 73 + i * 2 : 18 + (i % 15) * 3;
    const cand = i === 0 ? 74 : 15 + (i % 14) * 3;
    pushEvent({
      cohort: "desktop_web_us",
      dayOffset: i % 10,
      amountUsd: 95 + (i % 6) * 42,
      currentScore: cur,
      candidateScore: cand,
      outcome: "CONFIRMED_LEGITIMATE",
      outcomeRecordedAt: `2026-11-${String(19 + (i % 9)).padStart(2, "0")}T15:00:00Z`,
      outcomeSource: "settlement_verified",
      outcomeReason: "Order delivered and settled past 14-day dispute window with verified cardholder.",
      signals: {
        vpn: i < 6, // Legitimate desktop VPN buyers improved by candidate model
        tampering: false,
        incognito: i % 5 === 0,
        suspectScore: i < 4 ? 18 : 6,
        deviceAgeDays: 45 + i * 4,
        velocity24h: 1,
        botDetected: false
      }
    });
  }
  pushEvent({
    cohort: "desktop_web_us",
    dayOffset: 18,
    amountUsd: 289,
    currentScore: 44,
    candidateScore: 41,
    outcome: "PENDING",
    outcomeRecordedAt: "2026-11-29T18:00:00Z",
    outcomeSource: "settlement_window",
    outcomeReason: "Awaiting card network settlement maturity.",
    signals: {
      vpn: false,
      tampering: false,
      incognito: false,
      suspectScore: 8,
      deviceAgeDays: 19,
      velocity24h: 1,
      botDetected: false
    }
  });

  // 2. android_mobile_web (25 events: 6 FRAUD, 18 LEGIT, 1 PENDING) -> coverage 24/25 = 96.0%
  // Includes SEEDED REVERSED DISPUTE on event #31 (ev_pf_031):
  //   v1: CONFIRMED_FRAUD on 2026-11-20T10:00:00Z (active at Dec 1 frozen cutoff)
  //   v2: CONFIRMED_LEGITIMATE representment won on 2026-12-04T16:00:00Z (after Dec 1 cutoff -> affects new review, leaves frozen review reproducible!)
  // Current: fraud 4/6 (66.7%), legit challenged 3/18 (16.7%)
  // Candidate: fraud 6/6 (100.0%), legit challenged 1/18 (5.6%)
  for (let i = 0; i < 6; i++) {
    const cur = i < 4 ? 76 + i * 4 : 60 + i * 2;
    const cand = 82 + i * 2;
    pushEvent({
      cohort: "android_mobile_web",
      dayOffset: 2 + i,
      amountUsd: 210 + i * 55,
      currentScore: cur,
      candidateScore: cand,
      outcome: "CONFIRMED_FRAUD",
      outcomeRecordedAt: `2026-11-${String(20 + i).padStart(2, "0")}T10:00:00Z`,
      outcomeSource: "chargeback_feed",
      outcomeReason:
        i === 0
          ? "Initial issuer dispute filed (friendly-fraud claim later contested via representment)."
          : "Confirmed stolen card tested across mobile web checkout.",
      signals: {
        vpn: i % 2 === 1,
        tampering: i !== 0,
        incognito: true,
        suspectScore: i === 0 ? 29 : 48 + i * 3,
        deviceAgeDays: i === 0 ? 14 : 0,
        velocity24h: i === 0 ? 2 : 7 + i,
        botDetected: false
      },
      reversal:
        i === 0
          ? {
              outcomeStatus: "CONFIRMED_LEGITIMATE",
              recordedAt: "2026-12-04T16:00:00Z",
              source: "dispute_representment_won",
              reason:
                "Reversed dispute (append-only correction): carrier delivery signature and AVS match won representment; buyer confirmed purchase."
            }
          : undefined
    });
  }
  for (let i = 0; i < 18; i++) {
    const cur = i < 3 ? 72 + i * 3 : 16 + (i % 12) * 3;
    const cand = i === 0 ? 73 : 14 + (i % 12) * 3;
    pushEvent({
      cohort: "android_mobile_web",
      dayOffset: 1 + (i % 10),
      amountUsd: 78 + (i % 5) * 36,
      currentScore: cur,
      candidateScore: cand,
      outcome: "CONFIRMED_LEGITIMATE",
      outcomeRecordedAt: `2026-11-${String(20 + (i % 8)).padStart(2, "0")}T14:30:00Z`,
      outcomeSource: "settlement_verified",
      outcomeReason: "Settled order with no dispute.",
      signals: {
        vpn: i < 4,
        tampering: false,
        incognito: false,
        suspectScore: i < 3 ? 16 : 5,
        deviceAgeDays: 30 + i * 5,
        velocity24h: 1,
        botDetected: false
      }
    });
  }
  pushEvent({
    cohort: "android_mobile_web",
    dayOffset: 19,
    amountUsd: 149,
    currentScore: 31,
    candidateScore: 28,
    outcome: "PENDING",
    outcomeRecordedAt: "2026-11-30T09:00:00Z",
    outcomeSource: "settlement_window",
    outcomeReason: "Within dispute observation window.",
    signals: {
      vpn: false,
      tampering: false,
      incognito: false,
      suspectScore: 6,
      deviceAgeDays: 12,
      velocity24h: 1,
      botDetected: false
    }
  });

  // 3. ios_app_mobile (25 events: 4 FRAUD, 20 LEGIT, 1 PENDING) -> coverage 24/25 = 96.0%
  // *** REGRESSION COHORT ***
  // Current: fraud 3/4 (75.0%), legit challenged 1/20 (5.0%)
  // Candidate: fraud 4/4 (100.0%), legit challenged 5/20 (25.0%, +20.0pp -> BREACH!)
  for (let i = 0; i < 4; i++) {
    const cur = i < 3 ? 79 + i * 4 : 62;
    const cand = 86 + i * 3;
    pushEvent({
      cohort: "ios_app_mobile",
      dayOffset: 4 + i,
      amountUsd: 410 + i * 60,
      currentScore: cur,
      candidateScore: cand,
      outcome: "CONFIRMED_FRAUD",
      outcomeRecordedAt: `2026-11-${String(21 + i).padStart(2, "0")}T11:15:00Z`,
      outcomeSource: "chargeback_feed",
      outcomeReason: "Confirmed fraud ring checkout via spoofed mobile session.",
      signals: {
        vpn: true,
        tampering: true,
        incognito: false,
        suspectScore: 54 + i * 2,
        deviceAgeDays: 0,
        velocity24h: 8 + i,
        botDetected: false
      }
    });
  }
  for (let i = 0; i < 20; i++) {
    // 5 legitimate iOS users (i = 0..4) using iCloud Private Relay / carrier IP churn get over-scored by candidate v2.4!
    const cur = i === 0 ? 72 : 20 + (i % 10) * 3;
    const cand = i < 5 ? 76 + i * 3 : 19 + (i % 10) * 3;
    pushEvent({
      cohort: "ios_app_mobile",
      dayOffset: 3 + (i % 11),
      amountUsd: 129 + (i % 7) * 30,
      currentScore: cur,
      candidateScore: cand,
      outcome: "CONFIRMED_LEGITIMATE",
      outcomeRecordedAt: `2026-11-${String(21 + (i % 7)).padStart(2, "0")}T16:20:00Z`,
      outcomeSource: "settlement_verified",
      outcomeReason:
        i < 5
          ? "Confirmed returning iOS buyer using Apple iCloud Private Relay; over-weighted by fs-pf-v2.4 mobile relay feature."
          : "Confirmed legitimate iOS app checkout.",
      signals: {
        vpn: i < 5,
        tampering: false,
        incognito: false,
        suspectScore: i < 5 ? 21 : 4,
        deviceAgeDays: 90 + i * 6,
        velocity24h: 1,
        botDetected: false
      }
    });
  }
  pushEvent({
    cohort: "ios_app_mobile",
    dayOffset: 19,
    amountUsd: 249,
    currentScore: 34,
    candidateScore: 51,
    outcome: "PENDING",
    outcomeRecordedAt: "2026-11-30T11:00:00Z",
    outcomeSource: "settlement_window",
    outcomeReason: "Recent mobile order awaiting settlement window.",
    signals: {
      vpn: true,
      tampering: false,
      incognito: false,
      suspectScore: 15,
      deviceAgeDays: 22,
      velocity24h: 1,
      botDetected: false
    }
  });

  // 4. desktop_web_eu_new_checkout (20 events: 2 FRAUD, 6 LEGIT, 10 PENDING, 2 UNKNOWN)
  // *** INSUFFICIENT MATURITY COHORT *** -> coverage 8/20 = 40.0% (< 75% min!)
  // Pending & Unknown are NEVER counted as legitimate!
  for (let i = 0; i < 2; i++) {
    pushEvent({
      cohort: "desktop_web_eu_new_checkout",
      dayOffset: 15 + i,
      amountUsd: 520 + i * 80,
      currentScore: i === 0 ? 74 : 61,
      candidateScore: 85 + i * 4,
      outcome: "CONFIRMED_FRAUD",
      outcomeRecordedAt: `2026-11-${String(28 + i).padStart(2, "0")}T13:00:00Z`,
      outcomeSource: "issuer_early_alert",
      outcomeReason: "Early issuer fraud alert on new EU checkout flow.",
      signals: {
        vpn: true,
        tampering: true,
        incognito: true,
        suspectScore: 50 + i * 4,
        deviceAgeDays: 0,
        velocity24h: 5 + i,
        botDetected: false
      }
    });
  }
  for (let i = 0; i < 6; i++) {
    pushEvent({
      cohort: "desktop_web_eu_new_checkout",
      dayOffset: 15 + (i % 4),
      amountUsd: 165 + i * 24,
      currentScore: i === 0 ? 73 : 22 + i * 4,
      candidateScore: 19 + i * 4,
      outcome: "CONFIRMED_LEGITIMATE",
      outcomeRecordedAt: `2026-11-${String(27 + (i % 3)).padStart(2, "0")}T17:00:00Z`,
      outcomeSource: "3ds_verified_settled",
      outcomeReason: "3DS2-authenticated EU checkout settled cleanly.",
      signals: {
        vpn: i === 0,
        tampering: false,
        incognito: false,
        suspectScore: 9,
        deviceAgeDays: 35 + i * 3,
        velocity24h: 1,
        botDetected: false
      }
    });
  }
  for (let i = 0; i < 10; i++) {
    pushEvent({
      cohort: "desktop_web_eu_new_checkout",
      dayOffset: 17 + (i % 3),
      amountUsd: 199 + i * 19,
      currentScore: 30 + (i % 5) * 8,
      candidateScore: 46 + (i % 6) * 9,
      outcome: "PENDING",
      outcomeRecordedAt: "2026-11-30T19:00:00Z",
      outcomeSource: "chargeback_window_open",
      outcomeReason: "EU SEPA / card chargeback maturity window (30 days) still open; outcome not yet observable.",
      signals: {
        vpn: i % 3 === 0,
        tampering: false,
        incognito: i % 4 === 0,
        suspectScore: 14 + (i % 5) * 4,
        deviceAgeDays: 5 + i,
        velocity24h: 1,
        botDetected: false
      }
    });
  }
  for (let i = 0; i < 2; i++) {
    pushEvent({
      cohort: "desktop_web_eu_new_checkout",
      dayOffset: 18 + i,
      amountUsd: 240 + i * 35,
      currentScore: 76 + i * 3,
      candidateScore: 81 + i * 2,
      outcome: "UNKNOWN",
      outcomeRecordedAt: "2026-11-30T20:00:00Z",
      outcomeSource: "abandoned_after_challenge",
      outcomeReason: "User abandoned after challenge; true fraud vs legitimate label cannot be confirmed.",
      signals: {
        vpn: true,
        tampering: false,
        incognito: true,
        suspectScore: 31 + i * 4,
        deviceAgeDays: 2,
        velocity24h: 3,
        botDetected: false
      }
    });
  }

  return { events, outcomes };
}

function makeAccountTakeoverFixtures(): {
  events: SeedFraudEvent[];
  outcomes: SeedOutcomeEvent[];
} {
  const events: SeedFraudEvent[] = [];
  const outcomes: SeedOutcomeEvent[] = [];
  let idx = 1;

  const pushEvent = (params: {
    cohort: string;
    dayOffset: number;
    currentScore: number;
    candidateScore: number;
    outcome: OutcomeStatus;
    outcomeRecordedAt: string;
    outcomeSource: string;
    outcomeReason: string;
    signals: EventSignals;
  }) => {
    const eventId = `ev_ato_${pad3(idx)}`;
    const day = 11 + (params.dayOffset % 17);
    const hour = 7 + (idx % 14);
    const occurredAt = `2026-11-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String((idx * 11) % 60).padStart(2, "0")}:00Z`;
    events.push({
      eventId,
      useCase: "account_takeover",
      cohort: params.cohort,
      cohortLabel: COHORT_LABELS[params.cohort],
      occurredAt,
      visitorId: `vis_ato_${pad3(idx + 300)}`,
      customerHandle: `member_${pad3(idx)}@northstar-demo.local`,
      amountUsd: 0,
      currentModelVersion: "fs-ato-v1.8",
      currentScore: params.currentScore,
      candidateModelVersion: "fs-ato-v2.0",
      candidateScore: params.candidateScore,
      signals: params.signals
    });
    outcomes.push({
      eventId,
      outcomeStatus: params.outcome,
      recordedAt: params.outcomeRecordedAt,
      source: params.outcomeSource,
      reason: params.outcomeReason
    });
    idx += 1;
  };

  // 3 cohorts x 20 events = 60 ATO login events (all >= 90% mature, threshold = 65)
  // Every cohort passes cleanly -> READY_FOR_APPROVAL!
  const cohorts = ["desktop_web_us", "ios_app_mobile", "android_mobile_web"] as const;
  for (let c = 0; c < cohorts.length; c++) {
    const cohort = cohorts[c];
    // 5 confirmed ATO per cohort (15 total): Current catches 11/15 (73.3%), Candidate catches 14/15 (93.3%)
    for (let i = 0; i < 5; i++) {
      const curCaught = i < 4 && !(c === 2 && i === 3); // 4 + 4 + 3 = 11
      const candCaught = !(c === 2 && i === 4); // 5 + 5 + 4 = 14
      pushEvent({
        cohort,
        dayOffset: i + c * 2,
        currentScore: curCaught ? 72 + i * 4 : 52 + i * 2,
        candidateScore: candCaught ? 78 + i * 4 : 59,
        outcome: "CONFIRMED_FRAUD",
        outcomeRecordedAt: `2026-11-${String(19 + i).padStart(2, "0")}T10:30:00Z`,
        outcomeSource: "ato_incident_confirmed",
        outcomeReason: "Account owner reported unauthorized password reset & login from credential-stuffing device.",
        signals: {
          vpn: true,
          tampering: true,
          incognito: true,
          suspectScore: 52 + i * 3,
          deviceAgeDays: 0,
          velocity24h: 11 + i,
          botDetected: i % 2 === 0
        }
      });
    }
    // 14 confirmed legitimate logins per cohort (42 total):
    // Current challenges 1/14 (7.1%) in each cohort; Candidate challenges 1/14 (7.1%) in desktop, 0/14 in iOS, 1/14 (7.1%) in Android -> 2/42 (4.8%) overall, every cohort <= 8.0% and delta <= 0!
    for (let i = 0; i < 14; i++) {
      const curChallenged = i === 0;
      const candChallenged = i === 0 && cohort !== "ios_app_mobile";
      pushEvent({
        cohort,
        dayOffset: i % 12,
        currentScore: curChallenged ? 68 : 14 + (i % 10) * 3,
        candidateScore: candChallenged ? 67 : 12 + (i % 10) * 3,
        outcome: "CONFIRMED_LEGITIMATE",
        outcomeRecordedAt: `2026-11-${String(21 + (i % 7)).padStart(2, "0")}T14:00:00Z`,
        outcomeSource: "mfa_verified_owner",
        outcomeReason: "Verified account owner login with passkey / MFA confirmation.",
        signals: {
          vpn: i < 2,
          tampering: false,
          incognito: false,
          suspectScore: i === 0 ? 15 : 4,
          deviceAgeDays: 80 + i * 8,
          velocity24h: 1,
          botDetected: false
        }
      });
    }
    // 1 pending login per cohort -> 19/20 = 95.0% coverage
    pushEvent({
      cohort,
      dayOffset: 16,
      currentScore: 28,
      candidateScore: 25,
      outcome: "PENDING",
      outcomeRecordedAt: "2026-11-30T15:00:00Z",
      outcomeSource: "support_triage_open",
      outcomeReason: "Awaiting customer confirmation on login alert email.",
      signals: {
        vpn: false,
        tampering: false,
        incognito: false,
        suspectScore: 9,
        deviceAgeDays: 18,
        velocity24h: 2,
        botDetected: false
      }
    });
  }

  return { events, outcomes };
}

export function buildSeedFraudDataset(): {
  events: SeedFraudEvent[];
  outcomes: SeedOutcomeEvent[];
} {
  const pf = makePaymentFraudFixtures();
  const ato = makeAccountTakeoverFixtures();
  return {
    events: [...pf.events, ...ato.events],
    outcomes: [...pf.outcomes, ...ato.outcomes]
  };
}

// =============================================================================
// Workflow 2: SDK v3 -> v4 Migration Field Mapping Reference
// Derived from:
//   https://docs.fingerprint.com/reference/js-agent-get-function#tag-deprecated
//   https://docs.fingerprint.com/reference/migrating-from-server-api-v3-to-v4
// =============================================================================

export const V3_TO_V4_SCHEMA_DIFF = [
  {
    concept: "Browser agent initialization",
    v3Shape: "FingerprintJS.load({ apiKey })",
    v4Shape: "Fingerprint.start({ apiKey })",
    impact: "Client bootstrap entry point changes in JS Agent v4."
  },
  {
    concept: "Browser `get()` response IDs",
    v3Shape: "{ requestId, visitorId, visitorFound, confidence }",
    v4Shape: "{ event_id, visitor_id, visitor_found, confidence }",
    impact: "Client checkout callers must forward `event_id` (not `requestId`) to the backend."
  },
  {
    concept: "Browser `get()` metadata (`tag` vs `tags`)",
    v3Shape: "fp.get({ linkedId, tag: { ... } })",
    v4Shape: "fp.get({ linkedId, tags: { ... } }) (`tag` deprecated but still accepted & returned)",
    impact: "v4 still returns deprecated `tag` metadata in Server API/webhooks (with `tags` taking precedence), so migrating to `tags` removes deprecation risk while keeping backward compatibility."
  },
  {
    concept: "Server API / Webhook event structure",
    v3Shape: "GET /events/{requestId} -> products.identification.data.{requestId, visitorId, linkedId, tag}",
    v4Shape: "GET /v4/events/{event_id} -> { event_id, linked_id, tags, identification: { visitor_id, ... } }",
    impact: "v3-only downstream consumers reading `products.identification.data.requestId` / `visitorId` fail to correlate v4 events (which place visitor ID at `identification.visitor_id`) even when checkout returns HTTP 200 and metadata is present."
  }
];

// =============================================================================
// Workflow 3: Agent Action Receipts (Northstar Goods Mock Storefront)
// =============================================================================

export const AGENT_MERCHANT_ID = "northstar-goods.local";
export const AGENT_MERCHANT_NAME = "Northstar Goods";
export const AGENT_CHECKOUT_ID = "chk_ns_2026_8841";
export const AGENT_BASE_CLOCK_ISO = "2026-12-09T14:00:00Z";

export const SEED_AGENT_IDENTITY: SyntheticAgentIdentity = {
  agentId: "agent_comet_shopper_01",
  agentName: "Comet Personal Shopping Agent",
  provider: "Synthetic Agentic Browser Runtime",
  verificationStatus: "VERIFIED_AI_AGENT",
  botCategory: "ai_assistant",
  visitorId: "vis_ai_agent_9f41a2",
  eventId: "1796824800000.ai8841",
  confidenceScore: 0.995,
  perAgentRule: "ALLOW_BROWSING · REQUIRE_SIGNED_CART_APPROVAL_AT_CHECKOUT",
  ipLocation: "San Francisco, US (Verified Agent ASN)"
};

export const SEED_AGENT_CART: CartItem[] = [
  {
    sku: "NS-CAM-240",
    title: "Northstar Compact Travel Camera",
    qty: 1,
    unitPriceCents: 24900
  },
  {
    sku: "NS-CHG-065",
    title: "65W GaN USB-C Travel Charger",
    qty: 1,
    unitPriceCents: 3900
  }
];
