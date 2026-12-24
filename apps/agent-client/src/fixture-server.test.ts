import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { USDC_TESTNET_ADDRESS, convertToTokenAmount } from "@x402/stellar";
import {
  ChallengeMismatchError,
  QuoteBindError,
  runPaidQuery,
  startPaidQueryFixtureServer,
  type PaidQueryFixtureServer
} from "./client.js";
import { FIXTURE_NETWORK, FIXTURE_PAY_TO } from "./fixture-state.js";
import { runFixtureCheckSuite } from "./fixture-runner.js";

const mockWallet = () => ({
  address: FIXTURE_PAY_TO,
  signAuthEntry: async () => ({})
});

const mockHeaders = async () => ({
  "PAYMENT-SIGNATURE": "fixture-signed-header"
});

describe("Local paid-query fixture server integration", () => {
  let server: PaidQueryFixtureServer;

  beforeEach(async () => {
    server = await startPaidQueryFixtureServer();
  });

  afterEach(async () => {
    await server.close();
  });

  function clientDeps(extra: Record<string, unknown> = {}) {
    return {
      apiBaseUrl: server.baseUrl,
      demoMode: false,
      expectedNetwork: FIXTURE_NETWORK,
      expectedAsset: USDC_TESTNET_ADDRESS,
      maxPriceUsd: 0.05,
      createWallet: mockWallet,
      createPaymentHeaders: mockHeaders,
      ...extra
    };
  }

  it("drives search, news, and scrape through challenge -> approval -> settlement -> result and deduplicates replays", async () => {
    const searchRes = await runPaidQuery(
      { mode: "search", provider: "search.basic", query: "stellar x402" },
      clientDeps()
    );
    expect(searchRes.ok).toBe(true);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.result.priceUsd).toBe(0.01);
    expect(searchRes.body.payment.evidence.status).toBe("settled");

    const transitionsAfterFirst = server.state.getTransitions().map((t) => t.to);
    expect(transitionsAfterFirst).toEqual([
      "unpaid_challenged",
      "approved",
      "settled",
      "result_delivered"
    ]);

    // Repeating the identical query reuses the deterministic Idempotency-Key without re-settling
    const replayRes = await runPaidQuery(
      { mode: "search", provider: "search.basic", query: "stellar x402" },
      clientDeps()
    );
    expect(replayRes.ok).toBe(true);
    expect(replayRes.id).toBe(searchRes.id);
    const settledCount = server.state.getTransitions().filter((t) => t.to === "settled").length;
    expect(settledCount).toBe(1);

    // Repeatable reset clears all sessions and transitions
    server.reset();
    expect(server.state.getTransitions()).toHaveLength(0);

    const scrapeRes = await runPaidQuery(
      { mode: "scrape", provider: "scrape.page", url: "https://developers.stellar.org" },
      clientDeps()
    );
    expect(scrapeRes.ok).toBe(true);
    expect(scrapeRes.body.result.priceUsd).toBe(0.03);
  });

  it("models explicit challenge, approval, settlement, and result endpoints with out-of-order guards", async () => {
    const chRes = await fetch(`${server.baseUrl}/x402/fixture/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "news", provider: "news.fast", queryOrUrl: "soroban" })
    });
    expect(chRes.status).toBe(402);
    expect(chRes.headers.get("payment-required")).toBeTruthy();
    const { sessionId } = (await chRes.json()) as { sessionId: string };

    // Settling or reading result before approval is rejected with 409
    const prematureSettle = await fetch(`${server.baseUrl}/x402/fixture/settle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId })
    });
    expect(prematureSettle.status).toBe(409);

    const prematureResult = await fetch(`${server.baseUrl}/x402/fixture/result/${sessionId}`);
    expect(prematureResult.status).toBe(409);

    const apprRes = await fetch(`${server.baseUrl}/x402/fixture/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId })
    });
    expect(apprRes.status).toBe(200);

    const settleRes = await fetch(`${server.baseUrl}/x402/fixture/settle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId })
    });
    expect(settleRes.status).toBe(200);

    const resultRes = await fetch(`${server.baseUrl}/x402/fixture/result/${sessionId}`);
    expect(resultRes.status).toBe(200);
    const body = (await resultRes.json()) as { result: { providerId: string } };
    expect(body.result.providerId).toBe("news.fast");
  });

  it("handles approval declines, settlement declines, expired challenges, and amount mismatches safely", async () => {
    server.reset({
      declineApproval: { status: 403, errorCode: "unauthorized", message: "Allowance denied" }
    });
    const declinedApproval = await runPaidQuery(
      { mode: "search", provider: "search.basic", query: "denied" },
      clientDeps()
    );
    expect(declinedApproval.ok).toBe(false);
    expect(declinedApproval.status).toBe(403);
    expect(declinedApproval.body.errorCode).toBe("unauthorized");

    server.reset({
      declineSettlement: {
        status: 402,
        errorCode: "payment_failed",
        message: "Facilitator rejected"
      }
    });
    const declinedSettle = await runPaidQuery(
      { mode: "search", provider: "search.basic", query: "bad sig" },
      clientDeps()
    );
    expect(declinedSettle.ok).toBe(false);
    expect(declinedSettle.status).toBe(402);
    expect(declinedSettle.body.errorCode).toBe("payment_failed");

    let signerCalled = false;
    server.reset({
      challengeOverrides: { amount: convertToTokenAmount("0.2500000") }
    });
    await expect(
      runPaidQuery(
        { mode: "search", provider: "search.basic", query: "overpriced" },
        clientDeps({
          createPaymentHeaders: async () => {
            signerCalled = true;
            return { "PAYMENT-SIGNATURE": "never" };
          }
        })
      )
    ).rejects.toBeInstanceOf(ChallengeMismatchError);
    expect(signerCalled).toBe(false);

    server.reset({
      challengeOverrides: { expiresAt: "2020-01-01T00:00:00.000Z" }
    });
    await expect(
      runPaidQuery({ mode: "search", provider: "search.basic", query: "expired" }, clientDeps())
    ).rejects.toBeInstanceOf(QuoteBindError);
  });

  it("supports transient retry recovery across 429 and 503 responses", async () => {
    server.reset({
      failPaidAttemptsBeforeSuccess: 2,
      transientStatus: 429,
      transientErrorCode: "rate_limited"
    });

    const first = await runPaidQuery(
      { mode: "news", provider: "news.fast", query: "retryable news" },
      clientDeps()
    );
    expect(first.ok).toBe(false);
    expect(first.status).toBe(429);
    expect(first.body.errorCode).toBe("rate_limited");

    const second = await runPaidQuery(
      { mode: "news", provider: "news.fast", query: "retryable news" },
      clientDeps()
    );
    expect(second.ok).toBe(false);
    expect(second.status).toBe(429);

    const third = await runPaidQuery(
      { mode: "news", provider: "news.fast", query: "retryable news" },
      clientDeps()
    );
    expect(third.ok).toBe(true);
    expect(third.status).toBe(200);
    expect(third.id).toBe(first.id);
    const retryTransitions = server.state.getTransitions().filter((t) => t.to === "retry_required");
    expect(retryTransitions).toHaveLength(2);
  });

  it("handles delayed stage responses with AbortSignal timeouts and succeeds within deadline", async () => {
    server.reset({ delaysMs: { result: 180 } });

    await expect(
      runPaidQuery(
        {
          mode: "search",
          provider: "search.basic",
          query: "slow query",
          signal: AbortSignal.timeout(40)
        },
        clientDeps()
      )
    ).rejects.toThrow();

    server.reset({ delaysMs: { challenge: 20, settle: 20, result: 20 } });
    const okRes = await runPaidQuery(
      {
        mode: "search",
        provider: "search.basic",
        query: "bounded delay",
        signal: AbortSignal.timeout(2000)
      },
      clientDeps()
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe(200);
  });

  it("runs the integrated fixture-check suite across all scenarios", async () => {
    const summary = await runFixtureCheckSuite("all");
    expect(summary.ok).toBe(true);
    expect(summary.network).toBe("stellar:testnet");
    expect(summary.scenarios.map((s) => s.scenario)).toEqual([
      "happy",
      "decline",
      "retry",
      "delayed"
    ]);
  });
});
