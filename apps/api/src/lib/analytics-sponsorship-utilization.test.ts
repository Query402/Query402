import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { PaymentAttempt, SponsorshipReleaseEvent } from "@query402/shared";
import {
  buildSponsorshipUtilizationCsv,
  buildSponsorshipUtilizationReport,
  parseExactMicroUnits,
  SponsorshipUtilizationWindowError
} from "./analytics-sponsorship-utilization.js";
import { getDetailedAnalytics } from "./analytics-service.js";
import { hashPayerKey } from "./analytics-privacy.js";
import { createInMemoryStorageRepository } from "./storage/memory.js";
import { createSqliteStorageRepository } from "./storage/sqlite/repository.js";
import {
  buildTestPaymentAttempt,
  buildTestUsageEvent,
  createTempAnalyticsDbPath,
  resetAnalyticsStore
} from "../test/storage-test-helpers.js";

interface SponsorshipUtilizationFixture {
  description: string;
  window: { from: string; to: string };
  payments: PaymentAttempt[];
  releaseEvents: SponsorshipReleaseEvent[];
}

function loadFixture(
  name: "partial-period" | "mixed-currencies" | "release-events"
): SponsorshipUtilizationFixture {
  const fixtureUrl = new URL(
    `../../tests/fixtures/sponsorship-utilization/${name}.json`,
    import.meta.url
  );
  return JSON.parse(fs.readFileSync(fixtureUrl, "utf8")) as SponsorshipUtilizationFixture;
}

describe("parseExactMicroUnits", () => {
  it("parses exact decimal strings and numbers without floating point drift", () => {
    expect(parseExactMicroUnits(0.1, "0.1")).toBe(100_000n);
    expect(parseExactMicroUnits(0.2, "0.200000")).toBe(200_000n);
    expect(parseExactMicroUnits(0.000001, "0.000001")).toBe(1n);
    expect(parseExactMicroUnits(1.2345675, "1.2345675")).toBe(1_234_568n);
    expect(parseExactMicroUnits(0.3)).toBe(300_000n);
    expect(parseExactMicroUnits(-1)).toBeNull();
    expect(parseExactMicroUnits(Number.NaN)).toBeNull();
    expect(parseExactMicroUnits(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("buildSponsorshipUtilizationReport fixtures", () => {
  it("handles partial-period windows with exact millisecond boundaries", () => {
    const fixture = loadFixture("partial-period");
    const report = buildSponsorshipUtilizationReport(fixture.payments, {
      from: fixture.window.from,
      to: fixture.window.to,
      releaseEvents: fixture.releaseEvents
    });

    expect(report.window).toEqual({
      from: "2026-12-20T06:00:00.000Z",
      to: "2026-12-20T18:30:00.000Z",
      partialPeriod: true,
      durationMs: 45_000_000
    });

    expect(report.diagnostics).toMatchObject({
      includedPaymentCount: 3,
      includedReleaseEventCount: 0,
      excludedOutOfWindowCount: 2,
      excludedNonSponsoredCount: 0
    });

    // Global USDC: reserved = 0.015 + 0.025 + 0.005 = 0.045 (45_000 micros)
    // settled = 0.015 (15_000), released = 0.005 (5_000), outstanding = 0.025 (25_000), net = 0.040 (40_000)
    expect(report.totalsByCurrency).toEqual([
      {
        currency: "USDC",
        reservedCount: 3,
        reservedMicroUnits: "45000",
        reservedAmount: 0.045,
        settledCount: 1,
        settledMicroUnits: "15000",
        settledAmount: 0.015,
        releasedCount: 1,
        releasedMicroUnits: "5000",
        releasedAmount: 0.005,
        outstandingMicroUnits: "25000",
        outstandingAmount: 0.025,
        netUtilizedMicroUnits: "40000",
        netUtilizedAmount: 0.04,
        settlementRate: 0.333333
      }
    ]);

    // Global + 2 distinct wallet budgets, privacy-hashed
    expect(report.budgets).toHaveLength(3);
    expect(report.budgets[0].budgetId).toBe("global");
    const alphaHash = hashPayerKey("GWALLETALPHA00000000000000000000000000000000000000000001");
    const alphaBudget = report.budgets.find((b) => b.walletKey === alphaHash);
    expect(alphaBudget?.currencies[0]).toMatchObject({
      currency: "USDC",
      reservedMicroUnits: "40000",
      settledMicroUnits: "15000",
      releasedMicroUnits: "0",
      outstandingMicroUnits: "25000"
    });
  });

  it("segregates mixed currencies per budget without float drift", () => {
    const fixture = loadFixture("mixed-currencies");
    const report = buildSponsorshipUtilizationReport(fixture.payments, {
      from: fixture.window.from,
      to: fixture.window.to
    });

    expect(report.window.partialPeriod).toBe(false);
    expect(report.window.from).toBe("2026-12-21T00:00:00.000Z");
    expect(report.window.to).toBe("2026-12-21T23:59:59.999Z");

    const byCurrency = new Map(report.totalsByCurrency.map((c) => [c.currency, c]));
    expect([...byCurrency.keys()]).toEqual(["EURC", "USD", "USDC", "XLM"]);

    // 0.1 + 0.2 = exactly 0.3 (300_000 micro-units), never 0.30000000000000004
    expect(byCurrency.get("USDC")).toMatchObject({
      reservedCount: 2,
      reservedMicroUnits: "300000",
      reservedAmount: 0.3,
      settledCount: 2,
      settledMicroUnits: "300000",
      settledAmount: 0.3,
      releasedMicroUnits: "0",
      outstandingMicroUnits: "0",
      netUtilizedMicroUnits: "300000",
      settlementRate: 1
    });

    expect(byCurrency.get("XLM")).toMatchObject({
      reservedMicroUnits: "1250001",
      reservedAmount: 1.250001,
      settledMicroUnits: "0",
      outstandingMicroUnits: "1250001"
    });

    expect(byCurrency.get("EURC")).toMatchObject({
      reservedMicroUnits: "3333",
      releasedMicroUnits: "3333",
      netUtilizedMicroUnits: "0",
      outstandingMicroUnits: "0"
    });

    expect(byCurrency.get("USD")).toMatchObject({
      reservedMicroUnits: "125",
      settledMicroUnits: "125",
      settledAmount: 0.000125
    });
  });

  it("combines failed attempts, explicit release events, deduplication, and excludes non-sponsored rows", () => {
    const fixture = loadFixture("release-events");
    const report = buildSponsorshipUtilizationReport(fixture.payments, {
      from: fixture.window.from,
      to: fixture.window.to,
      releaseEvents: fixture.releaseEvents
    });

    expect(report.diagnostics).toEqual({
      includedPaymentCount: 3,
      includedReleaseEventCount: 1,
      excludedNonSponsoredCount: 1,
      excludedOutOfWindowCount: 1,
      skippedInvalidTimestampCount: 0,
      skippedInvalidAmountCount: 0,
      duplicateGrantSettlementCount: 1
    });

    // Reserved: 0.05 (settled) + 0.04 (verified) + 0.03 (failed) = 0.12 (120_000)
    // Settled: 0.05 (50_000) — duplicate tx_rel_dup counted once
    // Released: 0.03 (failed) + 0.015 (explicit release event) = 0.045 (45_000)
    // Outstanding: 120_000 - 50_000 - 45_000 = 25_000 (0.025)
    // Net utilized: 120_000 - 45_000 = 75_000 (0.075)
    expect(report.totalsByCurrency).toEqual([
      {
        currency: "USDC",
        reservedCount: 3,
        reservedMicroUnits: "120000",
        reservedAmount: 0.12,
        settledCount: 1,
        settledMicroUnits: "50000",
        settledAmount: 0.05,
        releasedCount: 2,
        releasedMicroUnits: "45000",
        releasedAmount: 0.045,
        outstandingMicroUnits: "25000",
        outstandingAmount: 0.025,
        netUtilizedMicroUnits: "75000",
        netUtilizedAmount: 0.075,
        settlementRate: 0.416667
      }
    ]);
  });

  it("exports an RFC 4180 CSV breakdown with formula neutralization", () => {
    const payment = buildTestPaymentAttempt({
      id: "pay_csv_formula",
      paymentSource: "sponsored",
      asset: "=CMD()",
      amountUsd: 0.02,
      amount: "0.020000",
      status: "settled",
      payerPublicKey: "GWALLETCSV0000000000000000000000000000000000000000000001",
      createdAt: "2026-12-22T10:00:00.000Z"
    });
    const report = buildSponsorshipUtilizationReport([payment], {
      from: "2026-12-22T00:00:00.000Z",
      to: "2026-12-22T23:59:59.999Z"
    });

    const csv = buildSponsorshipUtilizationCsv(report);
    const lines = csv.trim().split("\r\n");
    expect(lines).toHaveLength(3); // header + global + wallet
    expect(lines[0]).toContain("budget_id,scope,wallet_key,currency,reserved_count");
    expect(lines[1]).toContain("'=CMD()");
    expect(lines[1]).toContain(",20000,0.02,");
  });

  it("documents and enforces deterministic failure behavior on invalid windows and malformed records", () => {
    expect(() =>
      buildSponsorshipUtilizationReport([], { from: "not-a-date", to: "2026-12-22" })
    ).toThrow(SponsorshipUtilizationWindowError);

    expect(() =>
      buildSponsorshipUtilizationReport([], {
        from: "2026-12-22T10:00:00",
        to: "2026-12-22T12:00:00Z"
      })
    ).toThrow(SponsorshipUtilizationWindowError);

    expect(() =>
      buildSponsorshipUtilizationReport([], { from: "2026-12-23", to: "2026-12-22" })
    ).toThrow(SponsorshipUtilizationWindowError);

    expect(() =>
      buildSponsorshipUtilizationReport([], { from: "2025-01-01", to: "2026-12-31" })
    ).toThrow(SponsorshipUtilizationWindowError);

    // Malformed individual records do not throw; they are skipped and diagnosed.
    const report = buildSponsorshipUtilizationReport(
      [
        buildTestPaymentAttempt({
          id: "pay_bad_ts",
          paymentSource: "sponsored",
          createdAt: "invalid-timestamp"
        }),
        buildTestPaymentAttempt({
          id: "pay_bad_amt",
          paymentSource: "sponsored",
          amountUsd: -5,
          createdAt: "2026-12-22T12:00:00.000Z"
        })
      ],
      { from: "2026-12-22", to: "2026-12-22" }
    );

    expect(report.budgets).toEqual([]);
    expect(report.diagnostics.skippedInvalidTimestampCount).toBe(1);
    expect(report.diagnostics.skippedInvalidAmountCount).toBe(1);
  });

  it("integrates into getDetailedAnalytics while preserving existing callers", () => {
    const usage = [buildTestUsageEvent({ id: "use_1", paymentSource: "sponsored" })];
    const payments = [
      buildTestPaymentAttempt({
        id: "pay_1",
        paymentSource: "sponsored",
        asset: "USDC",
        amountUsd: 0.01,
        status: "settled",
        createdAt: "2026-12-22T12:00:00.000Z"
      })
    ];

    const detailed = getDetailedAnalytics(usage, payments);
    expect(detailed.sponsorshipUtilization).toBeDefined();
    expect(detailed.sponsorshipUtilization?.totalsByCurrency[0]).toMatchObject({
      currency: "USDC",
      reservedMicroUnits: "10000",
      settledMicroUnits: "10000"
    });
  });
});

describe("sponsorship utilization storage backend parity", () => {
  const tempPaths: string[] = [];

  afterEach(async () => {
    while (tempPaths.length > 0) {
      const p = tempPaths.pop();
      if (p) await resetAnalyticsStore(p);
    }
  });

  it("returns identical reports from memory and sqlite repositories", async () => {
    const dbPath = createTempAnalyticsDbPath();
    tempPaths.push(dbPath);
    const memory = createInMemoryStorageRepository();
    const sqlite = createSqliteStorageRepository(dbPath);

    const fixture = loadFixture("mixed-currencies");
    for (const payment of fixture.payments) {
      await memory.savePaymentAttempt(payment);
      await sqlite.savePaymentAttempt(payment);
    }

    const memoryReport = buildSponsorshipUtilizationReport(await memory.getPaymentAttempts(), {
      from: fixture.window.from,
      to: fixture.window.to
    });
    const sqliteReport = buildSponsorshipUtilizationReport(await sqlite.getPaymentAttempts(), {
      from: fixture.window.from,
      to: fixture.window.to
    });

    expect(sqliteReport).toEqual(memoryReport);
  });
});
