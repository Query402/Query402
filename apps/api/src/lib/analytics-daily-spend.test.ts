import { afterEach, describe, expect, it } from "vitest";
import type { PaymentAttempt, UsageEvent } from "@query402/shared";
import { buildDailySettledSpendByNetwork, usdToMicroUsd } from "./analytics-daily-spend.js";
import { getDetailedAnalytics } from "./analytics-service.js";
import { createInMemoryStorageRepository } from "./storage/memory.js";
import { createSqliteStorageRepository } from "./storage/sqlite/repository.js";
import {
  buildTestPaymentAttempt,
  createTempAnalyticsDbPath,
  resetAnalyticsStore
} from "../test/storage-test-helpers.js";

function payment(overrides: Partial<PaymentAttempt> = {}): PaymentAttempt {
  return buildTestPaymentAttempt({
    id: `pay_${Math.random().toString(36).slice(2)}`,
    network: "stellar:testnet",
    amountUsd: 0.01,
    status: "settled",
    createdAt: "2026-12-21T12:00:00.000Z",
    ...overrides
  });
}

describe("buildDailySettledSpendByNetwork", () => {
  it("splits attempts into bounded UTC day buckets at midnight", () => {
    const aggregate = buildDailySettledSpendByNetwork([
      payment({
        id: "pay_before_midnight",
        transactionHash: "tx_before",
        createdAt: "2026-12-20T23:59:59.999Z",
        amountUsd: 0.25
      }),
      payment({
        id: "pay_at_midnight",
        transactionHash: "tx_at",
        createdAt: "2026-12-21T00:00:00.000Z",
        amountUsd: 0.5
      })
    ]);

    expect(aggregate.window).toEqual({ from: "2026-12-20", to: "2026-12-21", dayCount: 2 });
    expect(aggregate.days.map((day) => day.day)).toEqual(["2026-12-20", "2026-12-21"]);
    expect(aggregate.days[0].networks[0]).toEqual({
      network: "stellar:testnet",
      settledCount: 1,
      amountMicroUsd: "250000",
      amountUsd: 0.25
    });
    expect(aggregate.days[1].amountMicroUsd).toBe("500000");
  });

  it("uses exact integer micro-USD for fractional prices", () => {
    const aggregate = buildDailySettledSpendByNetwork([
      payment({ id: "pay_1", transactionHash: "tx_1", amountUsd: 0.1 }),
      payment({ id: "pay_2", transactionHash: "tx_2", amountUsd: 0.2 }),
      payment({ id: "pay_3", transactionHash: "tx_3", amountUsd: 0.000001 })
    ]);

    expect(usdToMicroUsd(0.1)).toBe(100000n);
    expect(aggregate.totals.amountMicroUsd).toBe("300001");
    expect(aggregate.totals.amountUsd).toBe(0.300001);
    expect(aggregate.days[0].amountUsd).toBe(0.300001);
  });

  it("counts duplicate settled transaction references once", () => {
    const aggregate = buildDailySettledSpendByNetwork([
      payment({
        id: "pay_a",
        transactionHash: "tx_duplicate",
        amountUsd: 0.02,
        createdAt: "2026-12-21T10:00:00.000Z"
      }),
      payment({
        id: "pay_b",
        transactionHash: "tx_duplicate",
        amountUsd: 0.02,
        createdAt: "2026-12-21T11:00:00.000Z"
      }),
      payment({ id: "pay_c", transactionHash: "tx_other", amountUsd: 0.03 })
    ]);

    expect(aggregate.totals.settledCount).toBe(2);
    expect(aggregate.totals.amountMicroUsd).toBe("50000");
    expect(aggregate.duplicateTransactionReferences).toEqual({
      duplicateSettledCount: 1,
      policy: "first-wins-by-transaction-hash"
    });
  });

  it("keeps verified, failed and demo counts out of settled spend", () => {
    const aggregate = buildDailySettledSpendByNetwork([
      payment({
        id: "pay_settled",
        transactionHash: "tx_settled",
        status: "settled",
        amountUsd: 0.01
      }),
      payment({
        id: "pay_verified",
        transactionHash: "tx_verified",
        status: "verified",
        amountUsd: 0.02
      }),
      payment({ id: "pay_failed", status: "failed", amountUsd: 0.03 }),
      payment({ id: "pay_demo", status: "demo-paid", amountUsd: 0.04 })
    ]);

    expect(aggregate.totals).toEqual({
      settledCount: 1,
      amountMicroUsd: "10000",
      amountUsd: 0.01,
      verifiedCount: 1,
      failedCount: 1,
      demoPaidCount: 1
    });
    expect(aggregate.days[0].nonSettledCounts).toEqual({
      verified: 1,
      failed: 1,
      demoPaid: 1
    });
  });

  it("groups tested networks in separate buckets per day", () => {
    const aggregate = buildDailySettledSpendByNetwork([
      payment({
        id: "pay_test",
        transactionHash: "tx_1",
        network: "stellar:testnet",
        amountUsd: 0.01
      }),
      payment({
        id: "pay_pub",
        transactionHash: "tx_2",
        network: "stellar:pubnet",
        amountUsd: 0.02
      }),
      payment({
        id: "pay_test2",
        transactionHash: "tx_3",
        network: "stellar:testnet",
        amountUsd: 0.03
      })
    ]);

    expect(aggregate.days[0].networks).toEqual([
      { network: "stellar:pubnet", settledCount: 1, amountMicroUsd: "20000", amountUsd: 0.02 },
      { network: "stellar:testnet", settledCount: 2, amountMicroUsd: "40000", amountUsd: 0.04 }
    ]);
  });

  it("emits explicit zero buckets for days without activity inside a range", () => {
    const aggregate = buildDailySettledSpendByNetwork(
      [
        payment({ id: "pay_mid", transactionHash: "tx_mid", createdAt: "2026-12-21T09:15:00.000Z" })
      ],
      { from: "2026-12-20", to: "2026-12-22" }
    );

    expect(aggregate.window).toEqual({ from: "2026-12-20", to: "2026-12-22", dayCount: 3 });
    expect(aggregate.days.map((day) => day.day)).toEqual([
      "2026-12-20",
      "2026-12-21",
      "2026-12-22"
    ]);
    expect(aggregate.days[0]).toMatchObject({
      networks: [],
      settledCount: 0,
      amountMicroUsd: "0",
      amountUsd: 0
    });
    expect(aggregate.days[2].networks).toEqual([]);
    expect(aggregate.days[1].settledCount).toBe(1);
  });

  it("returns no day buckets for empty data without an explicit range", () => {
    const aggregate = buildDailySettledSpendByNetwork([]);

    expect(aggregate.days).toEqual([]);
    expect(aggregate.window).toEqual({ from: "", to: "", dayCount: 0 });
    expect(aggregate.totals.settledCount).toBe(0);
    expect(aggregate.totals.amountMicroUsd).toBe("0");
  });

  it("returns zero-filled days for empty data with an explicit range", () => {
    const aggregate = buildDailySettledSpendByNetwork([], {
      from: "2026-12-20",
      to: "2026-12-21"
    });

    expect(aggregate.window.dayCount).toBe(2);
    expect(aggregate.days.every((day) => day.networks.length === 0)).toBe(true);
  });

  it("bounds long windows to the most recent maxDays days", () => {
    const aggregate = buildDailySettledSpendByNetwork(
      [payment({ id: "pay_1", transactionHash: "tx_1", createdAt: "2026-12-10T00:00:00.000Z" })],
      { from: "2026-12-01", to: "2026-12-10", maxDays: 3 }
    );

    expect(aggregate.window).toEqual({ from: "2026-12-08", to: "2026-12-10", dayCount: 3 });
    expect(aggregate.days.map((day) => day.day)).toEqual([
      "2026-12-08",
      "2026-12-09",
      "2026-12-10"
    ]);
  });

  it("rejects invalid explicit day arguments and reversed ranges", () => {
    expect(() => buildDailySettledSpendByNetwork([], { from: "2026-13-01" })).toThrow(
      /valid UTC day/
    );
    expect(() =>
      buildDailySettledSpendByNetwork([], { from: "2026-12-22", to: "2026-12-21" })
    ).toThrow(/on or after/);
  });
});

describe("detailed analytics daily settled spend aggregate", () => {
  it("includes the typed aggregate in detailed analytics", () => {
    const usage: UsageEvent[] = [];
    const payments = [
      payment({
        id: "pay_detailed_1",
        transactionHash: "tx_detailed_1",
        amountUsd: 0.01,
        createdAt: "2026-12-21T12:00:00.000Z"
      })
    ];

    const result = getDetailedAnalytics(usage, payments);

    expect(result.dailySettledSpendByNetwork.totals.settledCount).toBe(1);
    expect(result.dailySettledSpendByNetwork.totals.amountMicroUsd).toBe("10000");
    expect(result.dailySettledSpendByNetwork.days[0].day).toBe("2026-12-21");
  });
});

describe("daily settled spend backend parity", () => {
  let dbPath = createTempAnalyticsDbPath();

  afterEach(async () => {
    await resetAnalyticsStore(dbPath);
    dbPath = createTempAnalyticsDbPath();
  });

  it("returns identical aggregates from memory and sqlite repositories", async () => {
    const payments = [
      payment({
        id: "pay_parity_1",
        transactionHash: "tx_parity_1",
        amountUsd: 0.1,
        createdAt: "2026-12-20T23:59:59.000Z"
      }),
      payment({
        id: "pay_parity_2",
        transactionHash: "tx_parity_2",
        amountUsd: 0.2,
        createdAt: "2026-12-21T00:00:00.000Z"
      }),
      payment({
        id: "pay_parity_verified",
        transactionHash: "tx_parity_v",
        status: "verified",
        amountUsd: 0.3,
        createdAt: "2026-12-21T01:00:00.000Z"
      })
    ];

    const memory = createInMemoryStorageRepository();
    const sqlite = createSqliteStorageRepository(dbPath);
    for (const item of payments) {
      await memory.savePaymentAttempt(item);
      await sqlite.savePaymentAttempt(item);
    }

    const options = { from: "2026-12-19", to: "2026-12-22" };
    const memoryAggregate = await memory.getDailySettledSpend(options);
    const sqliteAggregate = await sqlite.getDailySettledSpend(options);

    expect(sqliteAggregate).toEqual(memoryAggregate);
    expect(sqliteAggregate.window.dayCount).toBe(4);
    expect(sqliteAggregate.totals.amountMicroUsd).toBe("300000");
    expect(sqliteAggregate.duplicateTransactionReferences.duplicateSettledCount).toBe(0);

    memory.close();
    sqlite.close();
  });
});
