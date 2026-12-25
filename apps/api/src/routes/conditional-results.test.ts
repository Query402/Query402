import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyApiTestEnv, resetApiTestStorage } from "../test/api-test-helpers.js";

describe("GET /api/results/:traceId conditional result retrieval (#414)", () => {
  let analyticsDbPath: string;
  let sponsorshipDbPath: string;

  beforeEach(() => {
    ({ analyticsDbPath, sponsorshipDbPath } = applyApiTestEnv());
  });

  afterEach(async () => {
    await resetApiTestStorage(analyticsDbPath, sponsorshipDbPath);
    vi.restoreAllMocks();
  });

  async function createTestApp() {
    const { publicRouter } = await import("../routes/public.js");
    const { createX402Middleware } = await import("../lib/x402.js");
    const { protectedRouter } = await import("../routes/protected.js");
    const conditional = await import("../lib/conditional-results.js");
    const app = express();
    app.use(publicRouter);
    app.use(createX402Middleware());
    app.use(protectedRouter);
    return { app, conditional };
  }

  it("stores a versioned result on paid query and returns 304 when unchanged", async () => {
    const { app, conditional } = await createTestApp();
    const payer = "GOWNER_WALLET_FIXTURE_1";

    const paidRes = await request(app)
      .get("/x402/search")
      .query({ provider: "search.basic", q: "stellar conditional get" })
      .set("x-query402-demo-paid", "true")
      .set("payment-response", "demo_tx_cond_1")
      .set("x-demo-payer", payer);

    expect(paidRes.status).toBe(200);
    const traceId = paidRes.body.traceId as string;
    const initialEtag = paidRes.headers["etag"];
    expect(typeof traceId).toBe("string");
    expect(initialEtag).toMatch(/^"v1-[0-9a-f]{32}"$/);
    expect(paidRes.headers[conditional.RESULT_VERSION_HEADER]).toBe("1");

    // Full read by authorized owner
    const readRes = await request(app)
      .get(`/api/results/${traceId}`)
      .set("x-query402-payer", payer);

    expect(readRes.status).toBe(200);
    expect(readRes.headers["etag"]).toBe(initialEtag);
    expect(readRes.headers[conditional.RESULT_VERSION_HEADER]).toBe("1");
    expect(readRes.headers["cache-control"]).toBe(conditional.PRIVATE_RESULT_CACHE_CONTROL);
    expect(readRes.headers["vary"]).toBe(conditional.PRIVATE_RESULT_VARY);
    expect(readRes.body).toMatchObject({
      traceId,
      version: 1,
      etag: initialEtag,
      data: { traceId }
    });

    // Unchanged conditional read (strong ETag) -> 304 Not Modified
    const unchangedRes = await request(app)
      .get(`/api/results/${traceId}`)
      .set("x-query402-payer", payer)
      .set("If-None-Match", initialEtag);

    expect(unchangedRes.status).toBe(304);
    expect(unchangedRes.text).toBe("");
    expect(unchangedRes.headers["etag"]).toBe(initialEtag);
    expect(unchangedRes.headers["cache-control"]).toBe(conditional.PRIVATE_RESULT_CACHE_CONTROL);
    expect(unchangedRes.headers["vary"]).toBe(conditional.PRIVATE_RESULT_VARY);

    // Unchanged conditional read (weak ETag via Authorization Bearer) -> 304
    const weakUnchangedRes = await request(app)
      .get(`/api/results/${traceId}`)
      .set("Authorization", `Bearer ${payer}`)
      .set("If-None-Match", `W/${initialEtag}`);

    expect(weakUnchangedRes.status).toBe(304);
  });

  it("returns 200 with incremented version and new ETag when result changes", async () => {
    const { app, conditional } = await createTestApp();
    const payer = "GOWNER_WALLET_FIXTURE_2";
    const traceId = "trace-version-bump-1";

    const v1 = conditional.saveVersionedQueryResult({
      traceId,
      ownerKey: payer,
      payload: { traceId, items: [{ title: "Initial result" }] }
    });
    expect(v1.version).toBe(1);

    // Advance result to version 2
    const v2 = conditional.saveVersionedQueryResult({
      traceId,
      ownerKey: payer,
      payload: { traceId, items: [{ title: "Updated result" }] }
    });
    expect(v2.version).toBe(2);
    expect(v2.etag).not.toBe(v1.etag);

    // Conditional read with stale v1 ETag -> 200 with v2 payload
    const changedRes = await request(app)
      .get(`/api/results/${traceId}`)
      .set("x-query402-payer", payer)
      .set("If-None-Match", v1.etag);

    expect(changedRes.status).toBe(200);
    expect(changedRes.headers["etag"]).toBe(v2.etag);
    expect(changedRes.headers[conditional.RESULT_VERSION_HEADER]).toBe("2");
    expect(changedRes.headers["cache-control"]).toBe(conditional.PRIVATE_RESULT_CACHE_CONTROL);
    expect(changedRes.body).toMatchObject({
      traceId,
      version: 2,
      etag: v2.etag,
      data: { traceId, items: [{ title: "Updated result" }] }
    });

    // Conditional read with new v2 ETag -> 304 Not Modified
    const freshRes = await request(app)
      .get(`/api/results/${traceId}`)
      .set("x-query402-payer", payer)
      .set("If-None-Match", v2.etag);

    expect(freshRes.status).toBe(304);
  });

  it("rejects unauthorized callers before ETag evaluation and prevents shared caching", async () => {
    const { app, conditional } = await createTestApp();
    const owner = "GOWNER_WALLET_FIXTURE_3";
    const intruder = "GINTRUDER_WALLET_FIXTURE";
    const traceId = "trace-auth-guard-1";

    const saved = conditional.saveVersionedQueryResult({
      traceId,
      ownerKey: owner,
      payload: { traceId, secret: "owner-only" }
    });

    // Missing authorization -> 401
    const unauthRes = await request(app)
      .get(`/api/results/${traceId}`)
      .set("If-None-Match", saved.etag);

    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers["cache-control"]).toBe("no-store");
    expect(unauthRes.body.errorCode).toBe("unauthorized");

    // Different payer even with matching ETag -> 403 (must NOT return 304)
    const forbiddenRes = await request(app)
      .get(`/api/results/${traceId}`)
      .set("x-query402-payer", intruder)
      .set("If-None-Match", saved.etag);

    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.headers["cache-control"]).toBe("no-store");
    expect(forbiddenRes.body.errorCode).toBe("forbidden");

    // Unknown traceId -> 404
    const notFoundRes = await request(app)
      .get("/api/results/nonexistent-trace-id")
      .set("x-query402-payer", owner);

    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers["cache-control"]).toBe("no-store");
    expect(notFoundRes.body.errorCode).toBe("result_not_found");
  });
});
