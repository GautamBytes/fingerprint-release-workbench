import type {
  MockFpV3BrowserGetResponse,
  MockFpV4BrowserGetResponse,
  SdkAdapterMode
} from "../../shared/types";

/**
 * Local Browser SDK Adapter simulating Fingerprint commercial JS Agent v3 vs v4.
 * Runs in the real browser, invokes the local mock Fingerprint identification endpoints,
 * and returns the lean browser `get()` response (distinct from the downstream Server API
 * / webhook payload fetched by the backend).
 *
 * Derived from:
 * - https://docs.fingerprint.com/reference/js-agent-get-function#tag-deprecated
 * - https://docs.fingerprint.com/reference/migrating-from-server-api-v3-to-v4
 */

export interface StorefrontCheckoutContext {
  checkoutSessionId: string;
  customerId: string;
  cartTotalUsd: number;
  merchantFlow: string;
}

export interface BrowserSdkRunOutcome {
  adapterMode: SdkAdapterMode;
  sdkInitCall: string;
  sdkGetCall: string;
  fpEndpointCalled: string;
  fpResponse: MockFpV3BrowserGetResponse | MockFpV4BrowserGetResponse;
}

/** Local mock of JS Agent v3 (`FingerprintJS.load`) */
async function loadMockV3Agent() {
  return {
    async get(options: { linkedId: string; tag: Record<string, unknown> }) {
      const res = await fetch("/api/mock-fp/v3/identify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options)
      });
      return (await res.json()) as MockFpV3BrowserGetResponse;
    }
  };
}

/** Local mock of JS Agent v4 (`Fingerprint.start`) */
async function startMockV4Agent() {
  return {
    async get(options: {
      linkedId: string;
      tags?: Record<string, unknown>;
      /** Deprecated in v4 in favor of `tags`, but still accepted & returned in Server API/webhooks */
      tag?: Record<string, unknown>;
    }) {
      const res = await fetch("/api/mock-fp/v4/identify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(options)
      });
      return (await res.json()) as MockFpV4BrowserGetResponse;
    }
  };
}

export async function runBrowserSdkIdentification(
  adapterMode: SdkAdapterMode,
  ctx: StorefrontCheckoutContext
): Promise<BrowserSdkRunOutcome> {
  const metadata = {
    checkoutSessionId: ctx.checkoutSessionId,
    cartTotalUsd: ctx.cartTotalUsd,
    merchantFlow: ctx.merchantFlow
  };

  if (adapterMode === "v3_baseline") {
    const agent = await loadMockV3Agent();
    const fpResponse = await agent.get({
      linkedId: ctx.customerId,
      tag: metadata
    });
    return {
      adapterMode,
      sdkInitCall: "FingerprintJS.load({ apiKey: 'pk_local_v3' })",
      sdkGetCall: "fp.get({ linkedId, tag: { checkoutSessionId, cartTotalUsd, merchantFlow } })",
      fpEndpointCalled: "POST /api/mock-fp/v3/identify",
      fpResponse
    };
  }

  if (adapterMode === "v4_broken") {
    // Realistic v3->v4 rollout failure:
    // Browser upgraded to v4 `start()` and sends metadata (still using deprecated `tag`,
    // which v4 accepts and returns on Server API v4 / webhook under `tags`),
    // BUT the downstream review queue consumer still reads v3 nested paths
    // (`products.identification.data.requestId`, `visitorId`, `linkedId`, `tag`).
    const agent = await startMockV4Agent();
    const fpResponse = await agent.get({
      linkedId: ctx.customerId,
      tag: metadata
    });
    return {
      adapterMode,
      sdkInitCall: "Fingerprint.start({ apiKey: 'pk_local_v4' })",
      sdkGetCall:
        "fp.get({ linkedId, tag: { checkoutSessionId, cartTotalUsd } })  // deprecated `tag` still preserved by v4",
      fpEndpointCalled: "POST /api/mock-fp/v4/identify",
      fpResponse
    };
  }

  // v4_corrected: uses recommended v4 `tags` option and feeds dual-version v3/v4 consumer
  const agent = await startMockV4Agent();
  const fpResponse = await agent.get({
    linkedId: ctx.customerId,
    tags: metadata
  });
  return {
    adapterMode,
    sdkInitCall: "Fingerprint.start({ apiKey: 'pk_local_v4' })",
    sdkGetCall: "fp.get({ linkedId, tags: { checkoutSessionId, cartTotalUsd, merchantFlow } })",
    fpEndpointCalled: "POST /api/mock-fp/v4/identify",
    fpResponse
  };
}
