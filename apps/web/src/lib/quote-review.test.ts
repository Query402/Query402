import test, { describe, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  QuoteCheckout,
  buildQuoteContextKey,
  buildQuoteSnapshot,
  compareQuoteSnapshots,
  runWalletPaidQuery,
  toQuoteAmountBaseUnits
} from "./x402.js";
import { resetIdempotencyKeysForTest } from "./idempotency.js";
import type { WalletSessionMachine } from "./wallet/index.js";
import type { WalletState } from "./wallet/types.js";
import type { PaidQueryResponse } from "../types.js";

const NETWORK = "stellar:testnet";
const ASSET = "USDC";
const BASE = "http://localhost:3001";
const PAYER = "G" + "A".repeat(55);

function quote(priceUsd: number, overrides: Partial<{ providerId: string; network: string }> = {}) {
  return buildQuoteSnapshot({
    providerId: overrides.providerId ?? "search.basic",
    priceUsd,
    network: overrides.network ?? NETWORK,
    asset: ASSET
  });
}

function walletResponse(): PaidQueryResponse {
  return {
    traceId: "trace_review",
    payment: {
      network: NETWORK,
      facilitatorUrl: "https://facilitator.example",
      evidence: {
        kind: "settled",
        status: "settled",
        network: NETWORK,
        transactionHash: "b".repeat(64)
      }
    },
    result: {
      mode: "search",
      providerId: "search.basic",
      providerName: "Basic Search",
      priceUsd: 0.02,
      latencyMs: 5,
      timestamp: "2026-06-30T12:00:00.000Z",
      traceId: "trace_review",
      items: [],
      source: "live",
      execution: {
        providerId: "search.basic",
        source: "live",
        usedFallback: false,
        latencyEstimateMs: 5,
        observedDurationMs: 5
      }
    }
  };
}

function fakeWallet(): WalletSessionMachine {
  const state: WalletState = { status: "connected", address: PAYER };
  return {
    getState: () => state,
    getTargetNetworkPassphrase: () => "Test SDF Network ; September 2015",
    signAuthEntry: async (authEntryXdr: string) => ({
      signedAuthEntry: authEntryXdr,
      signerAddress: PAYER
    }),
    signTransaction: async (xdr: string) => ({ signedTxXdr: xdr, signerAddress: PAYER })
  } as unknown as WalletSessionMachine;
}

function paidQueryViaWallet() {
  return runWalletPaidQuery({
    apiBaseUrl: BASE,
    mode: "search",
    provider: "search.basic",
    query: "stellar",
    wallet: fakeWallet()
  });
}

describe("quote comparison", () => {
  test("detects a changed payment amount", () => {
    const comparison = compareQuoteSnapshots(quote(0.01), quote(0.02));
    assert.equal(comparison.changed, true);
    assert.deepEqual(
      comparison.differences.map((difference) => difference.field),
      ["amount"]
    );
    assert.equal(comparison.differences[0].reviewed, toQuoteAmountBaseUnits(0.01));
    assert.equal(comparison.differences[0].refreshed, toQuoteAmountBaseUnits(0.02));
  });

  test("treats equivalent amount formatting as equal", () => {
    const reviewed = quote(0.01);
    const reformatted = { ...reviewed, amountBaseUnits: `000${reviewed.amountBaseUnits}` };
    const comparison = compareQuoteSnapshots(reviewed, reformatted);

    assert.equal(comparison.changed, false);
    assert.deepEqual(comparison.differences, []);
    assert.equal(toQuoteAmountBaseUnits(0.01), toQuoteAmountBaseUnits(0.0100000));
  });

  test("detects provider and network changes", () => {
    const providerChange = compareQuoteSnapshots(quote(0.01), quote(0.01, { providerId: "search.pro" }));
    assert.deepEqual(
      providerChange.differences.map((difference) => difference.field),
      ["provider"]
    );

    const networkChange = compareQuoteSnapshots(
      quote(0.01),
      quote(0.01, { network: "stellar:pubnet" })
    );
    assert.deepEqual(
      networkChange.differences.map((difference) => difference.field),
      ["network"]
    );
  });

  test("builds a context key from form inputs and the wallet account", () => {
    const base = {
      mode: "search",
      provider: "search.basic",
      paymentMode: "wallet",
      walletAddress: PAYER,
      query: "stellar"
    };
    assert.equal(buildQuoteContextKey(base), buildQuoteContextKey({ ...base }));
    assert.notEqual(buildQuoteContextKey(base), buildQuoteContextKey({ ...base, query: "other" }));
    assert.notEqual(
      buildQuoteContextKey(base),
      buildQuoteContextKey({ ...base, walletAddress: "G" + "B".repeat(55) })
    );
  });
});

describe("QuoteCheckout", () => {
  let payCalls = 0;

  beforeEach(() => {
    payCalls = 0;
  });

  test("pays immediately when the refreshed quote is unchanged", async () => {
    const checkout = new QuoteCheckout();
    const state = await checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: async () => quote(0.01),
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });

    assert.equal(state.status, "paid");
    assert.equal(payCalls, 1);
  });

  test("requires explicit review when the amount changes", async () => {
    const checkout = new QuoteCheckout();
    const state = await checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: async () => quote(0.02),
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });

    assert.equal(state.status, "review_required");
    assert.equal(payCalls, 0);
    assert.equal(state.differences.length, 1);
    assert.equal(state.differences[0].field, "amount");
  });

  test("does not pay when the quote refresh fails", async () => {
    const checkout = new QuoteCheckout();
    const state = await checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: async () => {
        throw new Error("quote refresh unavailable");
      },
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });

    assert.equal(state.status, "failed");
    assert.equal(payCalls, 0);
    assert.match(state.error ?? "", /refresh unavailable/);
  });

  test("ignores a stale refresh response after the context changes", async () => {
    const checkout = new QuoteCheckout();
    let resolveRefresh: ((value: ReturnType<typeof quote>) => void) | null = null;
    const refresh = new Promise<ReturnType<typeof quote>>((resolve) => {
      resolveRefresh = resolve;
    });

    const pending = checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: () => refresh,
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });

    checkout.invalidate("ctx-2");
    resolveRefresh!(quote(0.02));
    const state = await pending;

    assert.equal(state.status, "invalidated");
    assert.equal(payCalls, 0);
  });

  test("ignores a stale refresh from an older checkout attempt", async () => {
    const checkout = new QuoteCheckout();
    let resolveFirst: ((value: ReturnType<typeof quote>) => void) | null = null;
    const firstRefresh = new Promise<ReturnType<typeof quote>>((resolve) => {
      resolveFirst = resolve;
    });

    const first = checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: () => firstRefresh,
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });

    const second = await checkout.start({
      quote: quote(0.02),
      contextKey: "ctx",
      refresh: async () => quote(0.02),
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });
    assert.equal(second.status, "paid");
    assert.equal(payCalls, 1);

    resolveFirst!(quote(0.03));
    const firstState = await first;
    assert.equal(firstState.status, "paid");
    assert.equal(payCalls, 1);
  });

  test("form and wallet account changes invalidate an outstanding review", async () => {
    const checkout = new QuoteCheckout();
    const reviewed = await checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: async () => quote(0.02),
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });
    assert.equal(reviewed.status, "review_required");

    assert.equal(checkout.invalidate("ctx"), false);
    assert.equal(checkout.invalidate("ctx-changed"), true);
    const confirmed = await checkout.confirm();
    assert.equal(confirmed.status, "invalidated");
    assert.equal(payCalls, 0);
  });

  test("user cancellation never pays", async () => {
    const checkout = new QuoteCheckout();
    await checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: async () => quote(0.02),
      pay: async () => {
        payCalls += 1;
        return walletResponse();
      }
    });

    const cancelled = checkout.cancel();
    assert.equal(cancelled.status, "cancelled");

    const confirmed = await checkout.confirm();
    assert.equal(confirmed.status, "cancelled");
    assert.equal(payCalls, 0);
  });

  test("pays the refreshed quote only after explicit confirmation with a mocked wallet", async () => {
    resetIdempotencyKeysForTest();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify(walletResponse()), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    try {
      const checkout = new QuoteCheckout();
      const reviewed = await checkout.start({
        quote: quote(0.01),
        contextKey: "ctx",
        refresh: async () => quote(0.02),
        pay: () => paidQueryViaWallet()
      });

      assert.equal(reviewed.status, "review_required");
      assert.equal(fetchCalls, 0, "no payment request before confirmation");

      const confirmed = await checkout.confirm();
      assert.equal(confirmed.status, "paid");
      assert.equal(confirmed.response?.result.traceId, "trace_review");
      assert.equal(fetchCalls, 1, "exactly one payment request after confirmation");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("never retries a failed payment automatically", async () => {
    const checkout = new QuoteCheckout();
    const state = await checkout.start({
      quote: quote(0.01),
      contextKey: "ctx",
      refresh: async () => quote(0.01),
      pay: async () => {
        payCalls += 1;
        throw new Error("payment rejected");
      }
    });

    assert.equal(state.status, "failed");
    assert.equal(payCalls, 1);

    const afterConfirm = await checkout.confirm();
    assert.equal(afterConfirm.status, "failed");
    assert.equal(payCalls, 1, "a failed payment must not be retried");
    assert.match(afterConfirm.error ?? "", /already attempted|payment rejected/i);
  });
});

describe("ControlDeckPage paid execution path", () => {
  const source = readFileSync(new URL("../pages/ControlDeckPage.tsx", import.meta.url), "utf8");

  test("has exactly one wallet and one sponsored execution call", () => {
    assert.equal(source.match(/runWalletPaidQuery\(/g)?.length ?? 0, 1);
    assert.equal(source.match(/runSponsoredPaidQuery\(/g)?.length ?? 0, 1);
  });

  test("retains comparison data only inside the paid execution handler", () => {
    const handlerStart = source.indexOf("async function executePaidQuery");
    const retention = source.indexOf("comparisonStoreRef.current.retain(data)");
    assert.notEqual(handlerStart, -1);
    assert.notEqual(retention, -1);
    assert.ok(retention > handlerStart);
  });
});
