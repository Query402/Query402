import { existsSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { PaymentAttempt, UsageEvent } from "@query402/shared";
import { createInMemoryStorageRepository } from "./memory.js";
import { buildReconciliationReport, formatReconciliationReport } from "./reconcile.js";
import { createSqliteStorageRepository } from "./sqlite/repository.js";
import {
  buildTestPaymentAttempt,
  buildTestUsageEvent,
  createTempAnalyticsDbPath,
  resetAnalyticsStore
} from "../../test/storage-test-helpers.js";

const BASE_TIME = "2026-01-01T12:00:00.000Z";

function payment(overrides: Partial<PaymentAttempt> = {}): PaymentAttempt {
  return buildTestPaymentAttempt({
    createdAt: BASE_TIME,
    providerId: "search.basic",
    network: "stellar:testnet",
    ...overrides
  });
}

function usage(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return buildTestUsageEvent({
    createdAt: BASE_TIME,
    providerId: "search.basic",
    network: "stellar:testnet",
    ...overrides
  });
}

function issueDataset() {
  return {
    payments: [
      payment({ id: "pay_match" }),
      payment({ id: "pay_duplicate" }),
      payment({ id: "pay_conflict" }),
      payment({ id: "pay_orphan" })
    ],
    usage: [
      usage({ id: "use_match", paymentId: "pay_match" }),
      usage({ id: "use_duplicate_a", paymentId: "pay_duplicate" }),
      usage({ id: "use_duplicate_b", paymentId: "pay_duplicate" }),
      usage({
        id: "use_conflict",
        paymentId: "pay_conflict",
        providerId: "news.fast",
        network: "stellar:mainnet"
      }),
      usage({ id: "use_missing", paymentId: "pay_absent" }),
      usage({ id: "use_legacy" })
    ]
  };
}

describe("reconciliation diagnostic", () => {
  let dbPath = createTempAnalyticsDbPath();

  afterEach(async () => {
    await resetAnalyticsStore(dbPath);
    dbPath = createTempAnalyticsDbPath();
  });

  it("classifies orphaned rows, duplicate links, legacy rows and conflicts", () => {
    const dataset = issueDataset();
    const report = buildReconciliationReport({
      usageEvents: dataset.usage,
      paymentAttempts: dataset.payments
    });

    expect(report.counts).toEqual({
      usageEvents: 6,
      paymentAttempts: 4,
      matched: 1,
      missingPaymentAttempts: 1,
      multipleUsageRows: 2,
      conflictingProviderOrNetwork: 1,
      unlinkedLegacyRows: 1,
      orphanedPaymentAttempts: 1
    });

    expect(report.examples.map((example) => example.category)).toEqual(
      expect.arrayContaining([
        "missing_payment_attempt",
        "multiple_usage_rows",
        "conflicting_values",
        "unlinked_legacy",
        "orphaned_payment_attempt"
      ])
    );
  });

  it("honors the bounded time window on both sides of the boundary", () => {
    const windowMs = 1_000;
    const inside = buildReconciliationReport({
      usageEvents: [usage({ id: "use_inside", paymentId: "pay_inside", createdAt: BASE_TIME })],
      paymentAttempts: [
        payment({
          id: "pay_inside",
          createdAt: new Date(Date.parse(BASE_TIME) + windowMs).toISOString()
        })
      ],
      options: { windowMs }
    });
    const outside = buildReconciliationReport({
      usageEvents: [usage({ id: "use_outside", paymentId: "pay_outside", createdAt: BASE_TIME })],
      paymentAttempts: [
        payment({
          id: "pay_outside",
          createdAt: new Date(Date.parse(BASE_TIME) + windowMs + 1).toISOString()
        })
      ],
      options: { windowMs }
    });

    expect(inside.counts.matched).toBe(1);
    expect(inside.counts.missingPaymentAttempts).toBe(0);
    expect(outside.counts.matched).toBe(0);
    expect(outside.counts.missingPaymentAttempts).toBe(1);
    expect(outside.examples[0]?.reason).toBe("payment attempt outside time window");
  });

  it("limits examples per category", () => {
    const report = buildReconciliationReport({
      usageEvents: [
        usage({ id: "use_dup_a", paymentId: "pay_dup" }),
        usage({ id: "use_dup_b", paymentId: "pay_dup" }),
        usage({ id: "use_dup_c", paymentId: "pay_dup" })
      ],
      paymentAttempts: [payment({ id: "pay_dup" })],
      options: { maxExamples: 1 }
    });

    expect(report.counts.multipleUsageRows).toBe(3);
    expect(
      report.examples.filter((example) => example.category === "multiple_usage_rows")
    ).toHaveLength(1);
  });

  it("redacts payment details and query text from examples and output", () => {
    const sensitivePayment = payment({
      id: "pay_sensitive",
      payerPublicKey: "SENSITIVE_PAYER_KEY",
      transactionHash: "SENSITIVE_TX_HASH",
      error: "SENSITIVE_ERROR",
      facilitatorResult: { secret: "SENSITIVE_FACILITATOR_RESULT" }
    });
    const sensitiveUsage = usage({
      id: "use_sensitive",
      paymentId: "pay_sensitive",
      queryOrUrl: "SENSITIVE_QUERY_TEXT",
      payerPublicKey: "SENSITIVE_PAYER_KEY",
      paymentTxHash: "SENSITIVE_TX_HASH"
    });

    const report = buildReconciliationReport({
      usageEvents: [sensitiveUsage, usage({ id: "use_legacy_sensitive" })],
      paymentAttempts: [sensitivePayment, payment({ id: "pay_sensitive_orphan" })]
    });
    const serialized = JSON.stringify(report);
    const text = formatReconciliationReport(report);
    const json = formatReconciliationReport(report, "json");

    for (const value of [serialized, text, json]) {
      expect(value).not.toContain("SENSITIVE");
    }

    for (const example of report.examples) {
      expect(Object.keys(example).sort()).toEqual(expect.arrayContaining(["category", "reason"]));
      expect(example).not.toHaveProperty("queryOrUrl");
      expect(example).not.toHaveProperty("payerPublicKey");
      expect(example).not.toHaveProperty("transactionHash");
      expect(example).not.toHaveProperty("facilitatorResult");
    }
  });

  it("does not create a missing database when reporting", async () => {
    const missing = dbPath + ".missing";
    const repository = createSqliteStorageRepository(missing);
    try {
      await expect(repository.getReconciliationReport()).rejects.toThrow();
      expect(existsSync(missing)).toBe(false);
    } finally {
      repository.close();
    }
  });

  it("returns identical reports from memory and SQLite and never mutates records", async () => {
    const dataset = issueDataset();
    const memory = createInMemoryStorageRepository();
    const sqlite = createSqliteStorageRepository(dbPath);

    try {
      for (const record of dataset.payments) {
        await memory.savePaymentAttempt(record);
        await sqlite.savePaymentAttempt(record);
      }
      for (const record of dataset.usage) {
        await memory.saveUsageEvent(record);
        await sqlite.saveUsageEvent(record);
      }

      const memoryUsageBefore = await memory.getUsageEvents();
      const memoryPaymentsBefore = await memory.getPaymentAttempts();
      const sqliteUsageBefore = await sqlite.getUsageEvents();
      const sqlitePaymentsBefore = await sqlite.getPaymentAttempts();

      const memoryReport = await memory.getReconciliationReport({ windowMs: 60_000 });
      const sqliteReport = await sqlite.getReconciliationReport({ windowMs: 60_000 });

      expect(sqliteReport).toEqual(memoryReport);

      expect(await memory.getUsageEvents()).toEqual(memoryUsageBefore);
      expect(await memory.getPaymentAttempts()).toEqual(memoryPaymentsBefore);
      expect(await sqlite.getUsageEvents()).toEqual(sqliteUsageBefore);
      expect(await sqlite.getPaymentAttempts()).toEqual(sqlitePaymentsBefore);
    } finally {
      memory.close();
      sqlite.close();
    }
  });

  it("round-trips paymentId through SQLite so new rows match", async () => {
    const repository = createSqliteStorageRepository(dbPath);
    const linkedPayment = payment({ id: "pay_round_trip" });
    const linkedUsage = usage({ id: "use_round_trip", paymentId: "pay_round_trip" });

    try {
      await repository.persistPaymentAndUsage({
        payment: linkedPayment,
        usage: linkedUsage
      });

      const storedUsage = await repository.getUsageEvents();
      expect(storedUsage[0]?.paymentId).toBe("pay_round_trip");

      const report = await repository.getReconciliationReport();
      expect(report.counts.matched).toBe(1);
      expect(report.counts.unlinkedLegacyRows).toBe(0);
    } finally {
      repository.close();
    }
  });
});
