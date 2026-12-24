import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PaymentAttempt, UsageEvent } from "@query402/shared";
import { parseRetentionArgs } from "../../commands/retention.js";
import { createInMemoryStorageRepository } from "./memory.js";
import { formatRetentionReport } from "./retention.js";
import { createSqliteStorageRepository } from "./sqlite/repository.js";
import { closeAnalyticsDb } from "./sqlite/store.js";
import type { StorageRepository } from "./types.js";

function makeFixturePair(input: {
  index: number;
  createdAt: string;
  mode: "search" | "news" | "scrape";
  priceUsd: number;
  status: "settled" | "demo-paid" | "failed";
  usedFallback?: boolean;
}): { payment: PaymentAttempt; usage: UsageEvent } {
  const paymentId = `pay_fix_${String(input.index).padStart(3, "0")}`;
  const usageId = `use_fix_${String(input.index).padStart(3, "0")}`;
  const txHash = input.status === "settled" ? `tx_stellar_testnet_${input.index}` : undefined;

  const payment: PaymentAttempt = {
    id: paymentId,
    endpoint: `/x402/${input.mode}`,
    providerId: `${input.mode}-primary`,
    amountUsd: input.priceUsd,
    network: "stellar:testnet",
    asset: "USDC",
    amount: String(Math.round(input.priceUsd * 10_000_000)),
    evidenceKind: input.status === "demo-paid" ? "demo" : input.status,
    payToAddress: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    facilitatorUrl: "https://channels.openzeppelin.com/x402/testnet",
    status: input.status,
    transactionHash: txHash,
    createdAt: input.createdAt,
    paymentSource: "wallet"
  };

  const usage: UsageEvent = {
    id: usageId,
    mode: input.mode,
    endpoint: `/x402/${input.mode}`,
    providerId: `${input.mode}-primary`,
    queryOrUrl: input.mode === "scrape" ? "https://example.com" : `query-${input.index}`,
    priceUsd: input.priceUsd,
    network: "stellar:testnet",
    paymentStatus: input.status,
    paymentKind: input.status === "demo-paid" ? "demo" : input.status,
    paymentTxHash: txHash,
    asset: "USDC",
    payToAddress: payment.payToAddress,
    facilitatorUrl: payment.facilitatorUrl,
    traceId: `trace_${input.index}`,
    paymentId,
    createdAt: input.createdAt,
    latencyMs: 220,
    execution: {
      providerId: `${input.mode}-primary`,
      source: input.usedFallback ? "deterministic-fallback" : "live",
      usedFallback: Boolean(input.usedFallback),
      fallbackReason: input.usedFallback ? "timeout" : undefined,
      latencyEstimateMs: 200,
      observedDurationMs: 220,
      circuitBreakerState: input.usedFallback ? "open" : "closed"
    }
  };

  return { payment, usage };
}

describe("resumable analytics retention job", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    closeAnalyticsDb();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    delete process.env.QUERY402_DATA_DIR;
  });

  function openRepo(kind: "sqlite" | "memory"): StorageRepository {
    if (kind === "memory") {
      return createInMemoryStorageRepository();
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "query402-retention-"));
    tempDirs.push(dir);
    process.env.QUERY402_DATA_DIR = dir;
    return createSqliteStorageRepository(path.join(dir, "analytics.db"));
  }

  for (const kind of ["sqlite", "memory"] as const) {
    describe(`${kind} backend`, () => {
      it("resumes after interrupted cleanup while preserving active records, settlement evidence, and aggregate totals", async () => {
        const repo = openRepo(kind);
        const cutoff = "2026-09-01T00:00:00.000Z";

        // 5 expired fixtures across categories + statuses
        const expired = [
          makeFixturePair({
            index: 1,
            createdAt: "2026-06-01T10:00:00.000Z",
            mode: "search",
            priceUsd: 0.01,
            status: "settled"
          }),
          makeFixturePair({
            index: 2,
            createdAt: "2026-06-01T10:00:00.000Z",
            mode: "news",
            priceUsd: 0.02,
            status: "demo-paid",
            usedFallback: true
          }),
          makeFixturePair({
            index: 3,
            createdAt: "2026-07-10T12:00:00.000Z",
            mode: "scrape",
            priceUsd: 0.05,
            status: "settled"
          }),
          makeFixturePair({
            index: 4,
            createdAt: "2026-08-05T08:00:00.000Z",
            mode: "search",
            priceUsd: 0.015,
            status: "failed"
          }),
          makeFixturePair({
            index: 5,
            createdAt: "2026-08-20T18:30:00.000Z",
            mode: "news",
            priceUsd: 0.025,
            status: "settled"
          })
        ];
        // 2 active fixtures (>= cutoff)
        const active = [
          makeFixturePair({
            index: 6,
            createdAt: "2026-09-01T00:00:00.000Z",
            mode: "search",
            priceUsd: 0.03,
            status: "settled"
          }),
          makeFixturePair({
            index: 7,
            createdAt: "2026-10-15T14:00:00.000Z",
            mode: "scrape",
            priceUsd: 0.04,
            status: "demo-paid"
          })
        ];

        for (const pair of [...expired, ...active]) {
          await repo.persistPaymentAndUsage(pair);
        }

        // Also insert an unlinked legacy settled usage row with settlement tx hash
        await repo.saveUsageEvent({
          id: "use_legacy_unlinked",
          mode: "search",
          endpoint: "/x402/search",
          providerId: "search-primary",
          queryOrUrl: "legacy-settled-query",
          priceUsd: 0.01,
          network: "stellar:testnet",
          paymentStatus: "settled",
          paymentKind: "settled",
          paymentTxHash: "tx_legacy_unlinked_evidence",
          traceId: "trace_legacy",
          createdAt: "2026-05-15T00:00:00.000Z",
          latencyMs: 180
        });

        const summaryBefore = await repo.getAnalyticsSummary();

        // Simulate interruption after committing batch 1 (batchSize = 2)
        await expect(
          repo.runAnalyticsRetention({
            cutoff,
            batchSize: 2,
            onBatchComplete: ({ batchNumber }) => {
              if (batchNumber === 1) {
                throw new Error("simulated_worker_interruption");
              }
            }
          })
        ).rejects.toThrow("simulated_worker_interruption");

        const savedCheckpoint = await repo.getRetentionCheckpoint();
        expect(savedCheckpoint).not.toBeNull();
        expect(savedCheckpoint?.completed).toBe(false);
        expect(savedCheckpoint?.prunedRows).toBe(2);
        expect(savedCheckpoint?.cursor).not.toBeNull();

        // Summary totals must remain exact even mid-job!
        const summaryMid = await repo.getAnalyticsSummary();
        expect(summaryMid.totalQueries).toBe(summaryBefore.totalQueries);
        expect(summaryMid.totalSpendUsd).toBe(summaryBefore.totalSpendUsd);
        expect(summaryMid.settledSpendUsd).toBe(summaryBefore.settledSpendUsd);

        // Resume remaining batches to completion
        const resumed = await repo.runAnalyticsRetention({ cutoff, batchSize: 2 });
        expect(resumed.resumedFromCursor).toEqual(savedCheckpoint?.cursor);
        expect(resumed.prunedCount).toBe(4);
        expect(resumed.batchesRun).toBe(2);
        expect(resumed.completed).toBe(true);
        expect(resumed.remainingExpiredCount).toBe(0);

        // Only the 2 active usage records remain in usage_events
        const remainingUsage = await repo.getUsageEvents();
        expect(remainingUsage.map((u) => u.id).sort()).toEqual(["use_fix_006", "use_fix_007"]);

        // Settlement evidence (including synthesized unlinked legacy tx) is preserved
        const paymentsAfter = await repo.getPaymentAttempts();
        const txHashes = new Set(paymentsAfter.map((p) => p.transactionHash).filter(Boolean));
        expect(txHashes.has("tx_stellar_testnet_1")).toBe(true);
        expect(txHashes.has("tx_stellar_testnet_3")).toBe(true);
        expect(txHashes.has("tx_stellar_testnet_5")).toBe(true);
        expect(txHashes.has("tx_stellar_testnet_6")).toBe(true);
        expect(txHashes.has("tx_legacy_unlinked_evidence")).toBe(true);

        const digestAfter = await repo.getSettlementDigest();
        expect(digestAfter.totalPaidRuns).toBe(5);
        expect(digestAfter.withPaymentEvidence).toBe(5);

        // Aggregate totals in getAnalyticsSummary are preserved identically
        const summaryAfter = await repo.getAnalyticsSummary();
        expect(summaryAfter.totalQueries).toBe(summaryBefore.totalQueries);
        expect(summaryAfter.totalSpendUsd).toBe(summaryBefore.totalSpendUsd);
        expect(summaryAfter.settledSpendUsd).toBe(summaryBefore.settledSpendUsd);
        expect(summaryAfter.demoSpendUsd).toBe(summaryBefore.demoSpendUsd);
        expect(summaryAfter.failedSpendUsd).toBe(summaryBefore.failedSpendUsd);
        expect(summaryAfter.spendByCategory).toEqual(summaryBefore.spendByCategory);
        expect(summaryAfter.settledSpendByCategory).toEqual(summaryBefore.settledSpendByCategory);
        expect(summaryAfter.demoSpendByCategory).toEqual(summaryBefore.demoSpendByCategory);
        expect(summaryAfter.executionSummary).toEqual(summaryBefore.executionSummary);

        // Repeated execution is a safe idempotent no-op
        const repeat = await repo.runAnalyticsRetention({ cutoff, batchSize: 2 });
        expect(repeat.prunedCount).toBe(0);
        expect(repeat.batchesRun).toBe(0);
        expect(repeat.completed).toBe(true);
        expect(repeat.resumedFromCursor).toBeNull();
        expect((await repo.getUsageEvents()).length).toBe(2);
        expect((await repo.getAnalyticsSummary()).totalQueries).toBe(summaryBefore.totalQueries);
      });

      it("supports bounded maxBatches windows and rejects invalid retention options", async () => {
        const repo = openRepo(kind);
        for (let i = 1; i <= 5; i += 1) {
          await repo.persistPaymentAndUsage(
            makeFixturePair({
              index: i,
              createdAt: `2026-01-0${i}T00:00:00.000Z`,
              mode: "search",
              priceUsd: 0.01,
              status: "settled"
            })
          );
        }

        const firstSlice = await repo.runAnalyticsRetention({
          cutoff: "2026-03-01T00:00:00.000Z",
          batchSize: 2,
          maxBatches: 1
        });
        expect(firstSlice.prunedCount).toBe(2);
        expect(firstSlice.completed).toBe(false);
        expect(firstSlice.remainingExpiredCount).toBe(3);
        expect(formatRetentionReport(firstSlice)).toContain("Completed: no");

        await expect(repo.runAnalyticsRetention({ cutoff: "not-a-date" })).rejects.toThrow(
          "cutoff must be a valid ISO-8601 timestamp or Date"
        );
        await expect(
          repo.runAnalyticsRetention({ cutoff: "2026-03-01T00:00:00.000Z", batchSize: 0 })
        ).rejects.toThrow("batchSize must be an integer");
      });
    });
  }

  it("parses retention CLI flags deterministically", () => {
    const parsed = parseRetentionArgs([
      "--json",
      "--retention-days",
      "60",
      "--batch-size=50",
      "--max-batches",
      "3",
      "--storage",
      "sqlite"
    ]);
    expect(parsed).toEqual({
      json: true,
      help: false,
      retentionDays: 60,
      batchSize: 50,
      maxBatches: 3,
      storage: "sqlite"
    });
  });
});
