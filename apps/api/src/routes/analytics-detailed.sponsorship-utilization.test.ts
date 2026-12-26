import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyApiTestEnv, resetApiTestStorage } from "../test/api-test-helpers.js";
import { buildTestPaymentAttempt } from "../test/storage-test-helpers.js";

describe.each(["sqlite", "memory"] as const)(
  "GET /x402/analytics/detailed sponsorship utilization (%s)",
  (backend) => {
    let paths: { analyticsDbPath: string; sponsorshipDbPath: string };

    beforeEach(() => {
      vi.resetModules();
      paths = applyApiTestEnv({ ANALYTICS_STORAGE: backend });
    });

    afterEach(async () => {
      await resetApiTestStorage(paths.analyticsDbPath, paths.sponsorshipDbPath);
    });

    async function seed() {
      const { savePaymentAttempt } = await import("../lib/persistence.js");
      await savePaymentAttempt(
        buildTestPaymentAttempt({
          id: "pay_sp_1",
          createdAt: "2026-12-22T08:00:00.000Z",
          paymentSource: "sponsored",
          sponsorshipGrantId: "grant_1",
          asset: "USDC",
          amountUsd: 0.02,
          status: "settled",
          transactionHash: "tx_sp_1",
          payerPublicKey: "GWALLETROUTE10000000000000000000000000000000000000000001"
        })
      );
      await savePaymentAttempt(
        buildTestPaymentAttempt({
          id: "pay_sp_2",
          createdAt: "2026-12-22T14:00:00.000Z",
          paymentSource: "sponsored",
          sponsorshipGrantId: "grant_2",
          asset: "USDC",
          amountUsd: 0.01,
          status: "failed",
          payerPublicKey: "GWALLETROUTE10000000000000000000000000000000000000000001"
        })
      );
      await savePaymentAttempt(
        buildTestPaymentAttempt({
          id: "pay_sp_3",
          createdAt: "2026-12-22T20:00:00.000Z",
          paymentSource: "sponsored",
          sponsorshipGrantId: "grant_3",
          asset: "XLM",
          amountUsd: 0.5,
          status: "verified",
          payerPublicKey: "GWALLETROUTE20000000000000000000000000000000000000000002"
        })
      );
    }

    async function mountProtected() {
      const { protectedRouter } = await import("../routes/protected.js");
      const app = express();
      app.use(protectedRouter);
      return app;
    }

    it("includes sponsorshipUtilization on /x402/analytics/detailed and supports partial-period window filtering", async () => {
      await seed();
      const app = await mountProtected();

      const full = await request(app).get("/x402/analytics/detailed");
      expect(full.status).toBe(200);
      expect(full.body.sponsorshipUtilization.totalsByCurrency).toHaveLength(2);
      expect(full.body.sponsorshipUtilization.exportRows).toHaveLength(4);

      const partial = await request(app).get(
        "/x402/analytics/detailed?from=2026-12-22T07:00:00.000Z&to=2026-12-22T15:00:00.000Z"
      );
      expect(partial.status).toBe(200);
      expect(partial.body.sponsorshipUtilization.window.partialPeriod).toBe(true);
      expect(partial.body.sponsorshipUtilization.totalsByCurrency).toEqual([
        expect.objectContaining({
          currency: "USDC",
          reservedCount: 2,
          reservedMicroUnits: "30000",
          settledMicroUnits: "20000",
          releasedMicroUnits: "10000",
          netUtilizedMicroUnits: "20000"
        })
      ]);
    });

    it("returns 400 with a structured error for invalid sponsorship utilization windows", async () => {
      const app = await mountProtected();
      const reversed = await request(app).get(
        "/x402/analytics/detailed?from=2026-12-23&to=2026-12-22"
      );
      expect(reversed.status).toBe(400);
      expect(reversed.body).toEqual({
        error: "Invalid sponsorship utilization window",
        message: "from must be on or before to"
      });

      const malformed = await request(app).get(
        "/x402/analytics/sponsorship-utilization.csv?from=bad-date"
      );
      expect(malformed.status).toBe(400);
      expect(malformed.body.error).toBe("Invalid sponsorship utilization window");
    });

    it("exports sponsorship utilization CSV from /x402/analytics/sponsorship-utilization.csv", async () => {
      await seed();
      const app = await mountProtected();

      const res = await request(app).get(
        "/x402/analytics/sponsorship-utilization.csv?from=2026-12-22&to=2026-12-22"
      );
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toContain("text/csv");
      expect(res.headers["content-disposition"]).toContain("query402-sponsorship-utilization.csv");
      expect(res.text).toContain("budget_id,scope,wallet_key,currency");
      expect(res.text).toContain("global,global,,USDC,2,30000,0.03,1,20000,0.02,1,10000,0.01");
      expect(res.text).toContain("global,global,,XLM,1,500000,0.5,0,0,0,0,0,0");
    });

    it("remains behind the x402 payment gate in the full app", async () => {
      await seed();
      const { app } = await import("../app.js");
      const response = await request(app).get("/x402/analytics/sponsorship-utilization.csv");
      expect(response.status).toBe(402);
    });
  }
);
