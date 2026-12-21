import express from "express";
import request from "supertest";
import { providerCapabilitySchema } from "@query402/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildPaidQueryFixture, buildTestUsageEvent } from "../test/storage-test-helpers.js";
import { applyApiTestEnv, resetApiTestStorage } from "../test/api-test-helpers.js";

describe("public routes", () => {
  let analyticsDbPath: string;

  beforeEach(() => {
    ({ analyticsDbPath } = applyApiTestEnv());
  });

  afterEach(async () => {
    await resetApiTestStorage(analyticsDbPath);
    vi.restoreAllMocks();
  });

  async function createPublicApp() {
    const { publicRouter } = await import("../routes/public.js");
    const app = express();
    app.use(publicRouter);
    return app;
  }

  it("returns health metadata", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-21T10:00:00.000Z"));

    try {
      const app = await createPublicApp();
      const response = await request(app).get("/health");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        ok: true,
        service: "query402-api",
        version: "0.1.0",
        nodeEnv: "test",
        network: "stellar:testnet",
        timestamp: "2026-06-21T10:00:00.000Z"
      });
      expect(typeof response.body.sponsorshipEnabled).toBe("boolean");
      expect(typeof response.body.uptimeSeconds).toBe("number");
      expect(response.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("health response includes diagnostics sub-object with safe booleans and enums only", async () => {
    const app = await createPublicApp();
    const response = await request(app).get("/health");

    expect(response.status).toBe(200);

    const { diagnostics } = response.body;
    expect(diagnostics).toBeDefined();

    // All fields are either booleans or safe enum strings — never raw secrets
    expect(typeof diagnostics.network).toBe("string");
    expect(typeof diagnostics.demoMode).toBe("boolean");
    expect(typeof diagnostics.facilitatorConfigured).toBe("boolean");
    expect(typeof diagnostics.facilitatorApiKeyConfigured).toBe("boolean");
    expect(typeof diagnostics.payToConfigured).toBe("boolean");
    expect(typeof diagnostics.sponsorshipEnabled).toBe("boolean");
    expect(typeof diagnostics.sponsorshipSigningSecretConfigured).toBe("boolean");
    expect(typeof diagnostics.anyProviderKeyConfigured).toBe("boolean");
  });

  it("health diagnostics reflects testnet network and demo mode from test env", async () => {
    const app = await createPublicApp();
    const response = await request(app).get("/health");

    expect(response.status).toBe(200);
    expect(response.body.diagnostics.network).toBe("stellar:testnet");
    expect(response.body.diagnostics.demoMode).toBe(true); // applyApiTestEnv sets DEMO_MODE=true
    expect(response.body.diagnostics.payToConfigured).toBe(true); // TEST_WALLET is set by applySponsorshipTestEnv
  });

  describe("health diagnostics — secret redaction", () => {
    it("never exposes raw secret values in health response body", async () => {
      // Set all secret-like env vars to recognisable sentinel values,
      // then confirm none of them appear anywhere in the response JSON.
      applyApiTestEnv({
        X402_FACILITATOR_API_KEY: "super-secret-facilitator-key",
        SPONSORSHIP_SIGNING_SECRET: "ultra-secret-signing-secret",
        BRAVE_API_KEY: "brave-secret-key",
        SERPAPI_API_KEY: "serpapi-secret-key",
        NEWS_API_KEY: "news-secret-key",
        GROQ_API_KEY: "groq-secret-key"
      });

      const { publicRouter } = await import("../routes/public.js");
      const app = express();
      app.use(publicRouter);

      const response = await request(app).get("/health");
      expect(response.status).toBe(200);

      const body = JSON.stringify(response.body);
      const secretValues = [
        "super-secret-facilitator-key",
        "ultra-secret-signing-secret",
        "brave-secret-key",
        "serpapi-secret-key",
        "news-secret-key",
        "groq-secret-key"
      ];

      for (const secret of secretValues) {
        expect(body).not.toContain(secret);
      }
    });

    it("reports facilitatorApiKeyConfigured=true when key is set, without leaking the value", async () => {
      applyApiTestEnv({ X402_FACILITATOR_API_KEY: "my-confidential-api-key" });

      const { publicRouter } = await import("../routes/public.js");
      const app = express();
      app.use(publicRouter);

      const response = await request(app).get("/health");
      expect(response.status).toBe(200);
      expect(response.body.diagnostics.facilitatorApiKeyConfigured).toBe(true);
      expect(JSON.stringify(response.body)).not.toContain("my-confidential-api-key");
    });

    it("reports facilitatorApiKeyConfigured=false when key is absent", async () => {
      applyApiTestEnv({ X402_FACILITATOR_API_KEY: "" });

      const { publicRouter } = await import("../routes/public.js");
      const app = express();
      app.use(publicRouter);

      const response = await request(app).get("/health");
      expect(response.status).toBe(200);
      expect(response.body.diagnostics.facilitatorApiKeyConfigured).toBe(false);
    });

    it("reports sponsorshipSigningSecretConfigured=true when secret is set, without leaking the value", async () => {
      applyApiTestEnv({ SPONSORSHIP_SIGNING_SECRET: "top-secret-signing-value" });

      const { publicRouter } = await import("../routes/public.js");
      const app = express();
      app.use(publicRouter);

      const response = await request(app).get("/health");
      expect(response.status).toBe(200);
      expect(response.body.diagnostics.sponsorshipSigningSecretConfigured).toBe(true);
      expect(JSON.stringify(response.body)).not.toContain("top-secret-signing-value");
    });

    it("reports anyProviderKeyConfigured=true when at least one provider key is set", async () => {
      applyApiTestEnv({ GROQ_API_KEY: "gsk_test_provider_key" });

      const { publicRouter } = await import("../routes/public.js");
      const app = express();
      app.use(publicRouter);

      const response = await request(app).get("/health");
      expect(response.status).toBe(200);
      expect(response.body.diagnostics.anyProviderKeyConfigured).toBe(true);
      expect(JSON.stringify(response.body)).not.toContain("gsk_test_provider_key");
    });

    it("reports anyProviderKeyConfigured=false when no provider keys are set", async () => {
      applyApiTestEnv({
        BRAVE_API_KEY: "",
        SERPAPI_API_KEY: "",
        NEWS_API_KEY: "",
        GROQ_API_KEY: ""
      });

      const { publicRouter } = await import("../routes/public.js");
      const app = express();
      app.use(publicRouter);

      const response = await request(app).get("/health");
      expect(response.status).toBe(200);
      expect(response.body.diagnostics.anyProviderKeyConfigured).toBe(false);
    });
  });

  it("returns provider catalog and category groupings", async () => {
    const app = await createPublicApp();

    const providersResponse = await request(app).get("/api/providers");
    const catalogResponse = await request(app).get("/api/catalog");

    expect(providersResponse.status).toBe(200);
    expect(
      providersResponse.body.providers.some(
        (provider: { id: string }) => provider.id === "search.basic"
      )
    ).toBe(true);

    expect(catalogResponse.status).toBe(200);
    expect(catalogResponse.body.providerCount).toBeGreaterThan(0);
    expect(catalogResponse.body.byCategory.search.length).toBeGreaterThan(0);
    expect(catalogResponse.body.byCategory.news.length).toBeGreaterThan(0);
    expect(catalogResponse.body.byCategory.scrape.length).toBeGreaterThan(0);
  });

  describe("Cache-Control: no-store on price-bearing catalog endpoints", () => {
    const priceBearingRoutes = ["/api/providers", "/api/catalog", "/api/matrix"] as const;

    for (const route of priceBearingRoutes) {
      it(`GET ${route} includes Cache-Control: no-store`, async () => {
        const app = await createPublicApp();
        const response = await request(app).get(route);

        expect(response.status).toBe(200);
        expect(
          response.headers["cache-control"],
          `route=${route} missing Cache-Control: no-store header`
        ).toBe("no-store");
      });
    }

    it("other public endpoints keep default cache behavior", async () => {
      const app = await createPublicApp();
      const healthResponse = await request(app).get("/health");
      const scenariosResponse = await request(app).get("/api/scenarios");

      expect(healthResponse.status).toBe(200);
      expect(healthResponse.headers["cache-control"]).not.toBe("no-store");
      expect(scenariosResponse.status).toBe(200);
      expect(scenariosResponse.headers["cache-control"]).not.toBe("no-store");
    });
  });

  describe("paid query fixture", () => {
    it("analytics reflects settled paid query from fixture", async () => {
      const { persistPaymentAndUsage } = await import("../lib/persistence.js");
      await persistPaymentAndUsage(buildPaidQueryFixture());

      const app = await createPublicApp();
      const analyticsResponse = await request(app).get("/api/analytics");

      expect(analyticsResponse.status).toBe(200);
      expect(analyticsResponse.body).toMatchObject({
        totalQueries: 1,
        totalSpendUsd: 0.01,
        settledSpendUsd: 0.01,
        demoSpendUsd: 0,
        spendByCategory: { search: 0.01, news: 0, scrape: 0 },
        executionSummary: {
          totalExecutions: 1,
          liveExecutions: 1,
          fallbackExecutions: 0
        }
      });
    });

    it("analytics recentUsage and recentTransactions carry fixture evidence fields", async () => {
      const { persistPaymentAndUsage } = await import("../lib/persistence.js");
      await persistPaymentAndUsage(buildPaidQueryFixture());

      const app = await createPublicApp();
      const analyticsResponse = await request(app).get("/api/analytics");

      expect(analyticsResponse.status).toBe(200);

      const { recentUsage, recentTransactions } = analyticsResponse.body;

      expect(recentUsage).toHaveLength(1);
      expect(recentUsage[0]).toMatchObject({
        id: "use_fixture_0001",
        mode: "search",
        providerId: "search.basic",
        paymentStatus: "settled",
        paymentKind: "settled",
        asset: "USDC:testnet",
        traceId: "trace_fixture_0001",
        createdAt: "2026-06-30T12:00:00.000Z"
      });

      expect(recentTransactions).toHaveLength(1);
      expect(recentTransactions[0]).toMatchObject({
        id: "pay_fixture_0001",
        providerId: "search.basic",
        amountUsd: 0.01,
        evidenceKind: "settled",
        asset: "USDC:testnet",
        status: "settled"
      });
    });

    it("fixture data is unchanged across multiple insertions into separate stores", async () => {
      const first = buildPaidQueryFixture();
      const second = buildPaidQueryFixture();

      expect(first.payment).toEqual(second.payment);
      expect(first.usage).toEqual(second.usage);
    });

    it("demo variant records correct payment markers via fixture overrides", async () => {
      const { persistPaymentAndUsage } = await import("../lib/persistence.js");
      await persistPaymentAndUsage(
        buildPaidQueryFixture({
          payment: {
            id: "pay_fixture_demo_01",
            status: "demo-paid",
            evidenceKind: "demo",
            transactionHash: undefined
          },
          usage: {
            id: "use_fixture_demo_01",
            paymentStatus: "demo-paid",
            paymentKind: "demo",
            paymentTxHash: undefined
          }
        })
      );

      const app = await createPublicApp();
      const analyticsResponse = await request(app).get("/api/analytics");

      expect(analyticsResponse.status).toBe(200);
      expect(analyticsResponse.body).toMatchObject({
        totalQueries: 1,
        demoSpendUsd: 0.01,
        settledSpendUsd: 0
      });

      const { recentUsage, recentTransactions } = analyticsResponse.body;
      expect(recentUsage[0]).toMatchObject({
        id: "use_fixture_demo_01",
        paymentStatus: "demo-paid",
        paymentKind: "demo"
      });
      expect(recentTransactions[0]).toMatchObject({
        id: "pay_fixture_demo_01",
        status: "demo-paid",
        evidenceKind: "demo"
      });
    });
  });

  it("returns safe default analytics shape for fresh storage", async () => {
    const app = await createPublicApp();

    const analyticsResponse = await request(app).get("/api/analytics");

    expect(analyticsResponse.status).toBe(200);
    expect(analyticsResponse.body).toMatchObject({
      totalQueries: 0,
      totalSpendUsd: 0,
      settledSpendUsd: 0,
      demoSpendUsd: 0,
      failedSpendUsd: 0,
      spendByCategory: {
        search: 0,
        news: 0,
        scrape: 0
      },
      executionSummary: {
        totalExecutions: 0,
        liveExecutions: 0,
        fallbackExecutions: 0,
        unavailableExecutions: 0,
        timeoutExecutions: 0,
        circuitOpenExecutions: 0
      },
      recentUsage: [],
      recentTransactions: []
    });
  });

  it("returns usage and analytics summaries from isolated sqlite storage", async () => {
    const app = await createPublicApp();
    const { persistPaymentAndUsage } = await import("../lib/persistence.js");
    const { buildTestPaymentAttempt } = await import("../test/storage-test-helpers.js");

    await persistPaymentAndUsage({
      payment: buildTestPaymentAttempt({
        id: "pay_demo_1",
        status: "demo-paid",
        paymentSource: "demo",
        amountUsd: 0.01
      }),
      usage: buildTestUsageEvent({
        id: "use_demo_1",
        queryOrUrl: "stellar x402",
        paymentStatus: "demo-paid",
        traceId: "trace_demo_1",
        createdAt: "2026-06-21T10:00:00.000Z",
        latencyMs: 12
      })
    });

    await persistPaymentAndUsage({
      payment: buildTestPaymentAttempt({
        id: "pay_settled_1",
        status: "settled",
        paymentSource: "wallet",
        amountUsd: 0.02
      }),
      usage: buildTestUsageEvent({
        id: "use_settled_1",
        queryOrUrl: "settled query",
        paymentStatus: "settled",
        traceId: "trace_settled_1",
        createdAt: "2026-06-21T11:00:00.000Z",
        latencyMs: 34
      })
    });

    const usageResponse = await request(app).get("/api/usage");
    const analyticsResponse = await request(app).get("/api/analytics");

    expect(usageResponse.status).toBe(200);
    expect(usageResponse.body.usage).toHaveLength(2);
    expect(usageResponse.body.pagination).toMatchObject({
      count: 2,
      offset: 0
    });

    expect(analyticsResponse.status).toBe(200);
    expect(analyticsResponse.body.totalQueries).toBe(2);
    expect(analyticsResponse.body.totalSpendUsd).toBe(0.02);
    expect(analyticsResponse.body.settledSpendUsd).toBe(0.01);
    expect(analyticsResponse.body.demoSpendUsd).toBe(0.01);
    expect(analyticsResponse.body.spendByCategory.search).toBe(0.02);
    expect(analyticsResponse.body.recentUsage).toHaveLength(2);
    expect(analyticsResponse.body.recentTransactions).toHaveLength(2);
  });

  it("returns capability matrix with correct shape and deterministic order", async () => {
    const app = await createPublicApp();
    const response = await request(app).get("/api/matrix");

    expect(response.status).toBe(200);
    expect(response.body.updatedAt).toEqual(expect.any(String));

    const { providers: matrix } = response.body;
    expect(Array.isArray(matrix)).toBe(true);
    expect(matrix.length).toBeGreaterThan(0);

    for (const entry of matrix) {
      const parsed = providerCapabilitySchema.safeParse(entry);
      expect(parsed.success).toBe(true);
    }

    for (let i = 1; i < matrix.length; i++) {
      const prev = matrix[i - 1];
      const curr = matrix[i];
      const catCmp = prev.category.localeCompare(curr.category);
      if (catCmp === 0) {
        expect(prev.id.localeCompare(curr.id)).toBeLessThanOrEqual(0);
      } else {
        expect(catCmp).toBeLessThan(0);
      }
    }
  });

  describe("analytics export limits and pagination (#135)", () => {
    it("returns stable over_limit_export_size error when /api/usage limit exceeds 500", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/usage?limit=501");

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: "over_limit_export_size",
        message: "Export row limit exceeds maximum allowed size of 500",
        max: 500
      });
    });

    it("returns stable over_limit_export_size error when /api/analytics recentUsageLimit exceeds 500", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/analytics?recentUsageLimit=1000");

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: "over_limit_export_size",
        message: "Export row limit exceeds maximum allowed size of 500",
        max: 500
      });
    });

    it("returns stable over_limit_export_size error when /api/analytics recentPaymentLimit exceeds 500", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/analytics?recentPaymentLimit=501");

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: "over_limit_export_size",
        message: "Export row limit exceeds maximum allowed size of 500",
        max: 500
      });
    });

    it("supports pagination parameters (limit and offset) on /api/usage", async () => {
      const app = await createPublicApp();
      const { persistPaymentAndUsage } = await import("../lib/persistence.js");
      const { buildTestPaymentAttempt, buildTestUsageEvent } =
        await import("../test/storage-test-helpers.js");

      for (let i = 1; i <= 5; i++) {
        await persistPaymentAndUsage({
          payment: buildTestPaymentAttempt({ id: `pay_page_${i}`, amountUsd: 0.01 }),
          usage: buildTestUsageEvent({
            id: `use_page_${i}`,
            createdAt: `2026-06-21T10:0${i}:00.000Z`
          })
        });
      }

      const response = await request(app).get("/api/usage?limit=2&offset=1");

      expect(response.status).toBe(200);
      expect(response.body.usage).toHaveLength(2);
      expect(response.body.pagination).toEqual({
        limit: 2,
        offset: 1,
        count: 2
      });
    });

    it("continues usage history by timestamp and id when rows are inserted or deleted", async () => {
      const app = await createPublicApp();
      const { persistPaymentAndUsage } = await import("../lib/persistence.js");
      const { getAnalyticsDb } = await import("../lib/storage/sqlite/store.js");
      const { buildTestPaymentAttempt, buildTestUsageEvent } =
        await import("../test/storage-test-helpers.js");
      const createdAt = "2026-06-21T10:00:00.000Z";

      for (const id of [
        "use_cursor_a",
        "use_cursor_b",
        "use_cursor_c",
        "use_cursor_d",
        "use_cursor_e"
      ]) {
        await persistPaymentAndUsage({
          payment: buildTestPaymentAttempt({ id: `pay_${id}` }),
          usage: buildTestUsageEvent({ id, createdAt })
        });
      }

      const firstPage = await request(app).get("/api/usage?limit=2");
      expect(firstPage.status).toBe(200);
      expect(firstPage.body.usage.map((event: { id: string }) => event.id)).toEqual([
        "use_cursor_e",
        "use_cursor_d"
      ]);
      expect(firstPage.body.pagination.nextCursor).toEqual(expect.any(String));

      await persistPaymentAndUsage({
        payment: buildTestPaymentAttempt({ id: "pay_use_cursor_z" }),
        usage: buildTestUsageEvent({ id: "use_cursor_z", createdAt: "2026-06-21T11:00:00.000Z" })
      });
      getAnalyticsDb(analyticsDbPath)
        .prepare("DELETE FROM usage_events WHERE id = ?")
        .run("use_cursor_b");

      const nextPage = await request(app).get(
        `/api/usage?limit=2&cursor=${encodeURIComponent(firstPage.body.pagination.nextCursor)}`
      );
      expect(nextPage.status).toBe(200);
      expect(nextPage.body.usage.map((event: { id: string }) => event.id)).toEqual([
        "use_cursor_c",
        "use_cursor_a"
      ]);
      expect(nextPage.body.pagination.nextCursor).toBeNull();
    });

    it("rejects malformed cursors and cursor-offset combinations", async () => {
      const app = await createPublicApp();

      const malformed = await request(app).get("/api/usage?cursor=not-a-cursor");
      const incompatible = await request(app).get(
        `/api/usage?cursor=${Buffer.from(JSON.stringify({ createdAt: "2026-06-21T10:00:00.000Z", id: "use_1" })).toString("base64url")}&offset=0`
      );

      expect(malformed.status).toBe(400);
      expect(malformed.body.error.fieldErrors.cursor).toBeDefined();
      expect(incompatible.status).toBe(400);
      expect(incompatible.body.error.fieldErrors.cursor).toBeDefined();
    });
  });

  it("returns a bounded, privacy-safe provider circuit breaker snapshot", async () => {
    const app = await createPublicApp();
    const response = await request(app).get("/api/providers/circuit-breakers");

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.body.observedAt).toEqual(expect.any(String));
    expect(response.body.providers.length).toBeGreaterThan(0);
    for (const provider of response.body.providers) {
      expect(Object.keys(provider).sort()).toEqual(["providerId", "state"]);
      expect(["closed", "open", "half-open", "unknown"]).toContain(provider.state);
    }
    expect(JSON.stringify(response.body)).not.toMatch(/url|credential|query|error/i);
  });

  describe("analytics CSV export (#333)", () => {
    it("neutralizes spreadsheet formulas and preserves benign values", async () => {
      const app = await createPublicApp();
      const { persistPaymentAndUsage } = await import("../lib/persistence.js");
      const { buildTestPaymentAttempt, buildTestUsageEvent } =
        await import("../test/storage-test-helpers.js");

      await persistPaymentAndUsage({
        payment: buildTestPaymentAttempt({ id: "pay_csv_malicious" }),
        usage: buildTestUsageEvent({
          id: "use_csv_malicious",
          providerId: "+1+1",
          endpoint: "  @SUM(A1:A2)",
          traceId: "=cmd|' /C calc'!A0",
          queryOrUrl: '=HYPERLINK("https://attacker.example")'
        })
      });
      await persistPaymentAndUsage({
        payment: buildTestPaymentAttempt({ id: "pay_csv_benign" }),
        usage: buildTestUsageEvent({
          id: "use_csv_benign",
          providerId: "search.basic",
          endpoint: "/x402/search",
          traceId: "trace_benign"
        })
      });

      const response = await request(app).get("/api/analytics/export.csv?limit=10");

      expect(response.status).toBe(200);
      expect(response.headers["content-type"]).toContain("text/csv");
      expect(response.headers["content-disposition"]).toContain("query402-analytics.csv");
      expect(response.headers["cache-control"]).toBe("no-store");

      expect(response.text).toContain("'+1+1");
      expect(response.text).toContain("'  @SUM(A1:A2)");
      expect(response.text).toContain("'=cmd|' /C calc'!A0");
      expect(response.text).toContain("search.basic");
      expect(response.text).toContain("trace_benign");
      expect(response.text).not.toContain("HYPERLINK");
    });

    it("keeps the export row limit bounded", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/analytics/export.csv?limit=501");

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: "over_limit_export_size",
        message: "Export row limit exceeds maximum allowed size of 500",
        max: 500
      });
    });
  });

  describe("invalid pagination query handling (#125)", () => {
    it("rejects non-numeric /api/usage limit with 400 validation payload", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/usage?limit=abc");

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
      expect(response.body.error.fieldErrors?.limit?.length).toBeGreaterThan(0);
    });

    it("rejects zero /api/usage limit with 400 validation payload", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/usage?limit=0");

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    it("rejects negative /api/usage offset with 400 validation payload", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/usage?offset=-1");

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    it("rejects /api/usage limit above documented maximum with 400", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/usage?limit=501");

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        error: "over_limit_export_size",
        max: 500
      });
    });

    it("rejects non-numeric /api/analytics recentUsageLimit with 400 validation payload", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/analytics?recentUsageLimit=not-a-number");

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    it("rejects zero /api/analytics recentPaymentLimit with 400 validation payload", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/analytics?recentPaymentLimit=0");

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    it("rejects negative /api/analytics recentUsageLimit with 400 validation payload", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/analytics?recentUsageLimit=-5");

      expect(response.status).toBe(400);
      expect(response.body.error).toBeDefined();
    });

    it("rejects /api/analytics recentPaymentLimit above documented maximum with 400", async () => {
      const app = await createPublicApp();
      const response = await request(app).get("/api/analytics?recentPaymentLimit=501");

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        error: "over_limit_export_size",
        max: 500
      });
    });
  });
});
