import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyApiTestEnv, resetApiTestStorage } from "../test/api-test-helpers.js";
import { buildTestPaymentAttempt } from "../test/storage-test-helpers.js";

describe.each(["sqlite", "memory"] as const)(
  "GET /x402/analytics/detailed failure breakdown (%s)",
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
      const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const old = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
      await savePaymentAttempt(
        buildTestPaymentAttempt({ id: "pay_r1", createdAt: recent, paymentSource: "wallet" })
      );
      await savePaymentAttempt(
        buildTestPaymentAttempt({
          id: "pay_r2",
          createdAt: recent,
          status: "failed",
          paymentSource: "wallet",
          errorCode: "payment_failed",
          error: "SECRET-FACILITATOR-TEXT"
        })
      );
      await savePaymentAttempt(
        buildTestPaymentAttempt({
          id: "pay_old",
          createdAt: old,
          status: "failed",
          paymentSource: "wallet"
        })
      );
    }

    async function getDetailed(query = "") {
      // The handler alone: payment gating is the x402 middleware's job and is checked below.
      const { protectedRouter } = await import("../routes/protected.js");
      const app = express();
      app.use(protectedRouter);
      return request(app).get(`/x402/analytics/detailed${query}`);
    }

    it("is still behind the payment gate in the real app: an unpaid request gets 402 and no breakdown", async () => {
      await seed();
      const { app } = await import("../app.js");
      const response = await request(app).get("/x402/analytics/detailed");

      expect(response.status).toBe(402);
      expect(JSON.stringify(response.body)).not.toContain("paymentFailures");
    });

    it("adds paymentFailures with the default 24 hour window, and keeps the existing fields", async () => {
      await seed();
      const response = await getDetailed();

      expect(response.status).toBe(200);
      expect(response.body).toHaveProperty("aggregation");
      expect(response.body).toHaveProperty("records");
      expect(response.body).toHaveProperty("pagination");
      const failures = response.body.paymentFailures;
      expect(failures.live).toMatchObject({ attempts: 2, failures: 1, failureRate: 0.5 });
      expect(failures.live.groups[0].errorCodes.payment_failed).toBe(1);
      expect(failures.truncated).toBe(false);
      const hours =
        (Date.parse(failures.window.until) - Date.parse(failures.window.since)) / 3_600_000;
      expect(hours).toBe(24);
    });

    it("a wider window includes older attempts", async () => {
      await seed();
      const response = await getDetailed("?failureWindowHours=720");
      expect(response.body.paymentFailures.live).toMatchObject({ attempts: 3, failures: 2 });
    });

    it("is an empty breakdown when nothing was recorded", async () => {
      const response = await getDetailed();
      expect(response.status).toBe(200);
      expect(response.body.paymentFailures.live).toEqual({
        attempts: 0,
        failures: 0,
        failureRate: null,
        groups: []
      });
    });

    it("never returns raw error text", async () => {
      await seed();
      const response = await getDetailed();
      expect(JSON.stringify(response.body)).not.toContain("SECRET-FACILITATOR-TEXT");
    });

    it.each(["0", "-1", "2161", "1.5", "abc", "", "1e3", "99999"])(
      "rejects failureWindowHours=%s",
      async (value) => {
        const response = await getDetailed(`?failureWindowHours=${encodeURIComponent(value)}`);
        expect(response.status).toBe(400);
        expect(response.body.error).toBe("Invalid failureWindowHours parameter");
      }
    );

    it("accepts the limits of the window", async () => {
      expect((await getDetailed("?failureWindowHours=1")).status).toBe(200);
      expect((await getDetailed("?failureWindowHours=2160")).status).toBe(200);
    });

    it("still validates limit", async () => {
      expect((await getDetailed("?limit=0")).status).toBe(400);
    });
  }
);
