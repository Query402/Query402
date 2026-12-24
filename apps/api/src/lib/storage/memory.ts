import type {
  AnalyticsSummary,
  DailySettledSpendByNetwork,
  PaymentAttempt,
  SettlementDigest,
  UsageEvent
} from "@query402/shared";
import { buildDailySettledSpendByNetwork } from "../analytics-daily-spend.js";
import { MAX_PAYMENT_ATTEMPTS, MAX_USAGE_EVENTS } from "./constants.js";
import { buildReconciliationReport } from "./reconcile.js";
import {
  accumulateUsageIntoRollup,
  buildPreservedPaymentAttemptFromUsage,
  createEmptyRetentionRollup,
  DEFAULT_RETENTION_JOB_NAME,
  mergeRetentionRollupIntoSummary,
  normalizeRetentionOptions,
  resolveResumeCursor,
  type AnalyticsRetentionCheckpoint,
  type AnalyticsRetentionOptions,
  type AnalyticsRetentionResult,
  type UsageRetentionRollup
} from "./retention.js";
import { buildAnalyticsSummary } from "./serialization.js";
import type {
  AnalyticsQueryOptions,
  DailySettledSpendQueryOptions,
  IdempotencyAcquireResult,
  PaginationOptions,
  PaymentAttemptRange,
  PaymentUsagePair,
  ReconciliationOptions,
  ReconciliationReport,
  StorageRepository,
  UsagePaginationOptions
} from "./types.js";

const PENDING_STATUS_CODE = 0;

function trimNewest<T>(items: T[], max: number): T[] {
  return items.slice(0, max);
}

function buildSettlementDigest(payments: PaymentAttempt[]): SettlementDigest {
  const settledPayments = payments.filter((payment) => payment.status === "settled");
  const settledAmountByAssetNetwork = settledPayments.reduce<Record<string, number>>(
    (acc, payment) => {
      const key =
        payment.asset && payment.network ? `${payment.asset}:${payment.network}` : payment.network;
      acc[key] = (acc[key] ?? 0) + payment.amountUsd;
      return acc;
    },
    {}
  );

  const withPaymentEvidence = settledPayments.filter((payment) => {
    return Boolean(payment.transactionHash || payment.facilitatorResult || payment.evidenceKind);
  }).length;

  const latestPaymentTimestamp = settledPayments.reduce<string | null>((latest, payment) => {
    if (!latest || payment.createdAt > latest) {
      return payment.createdAt;
    }
    return latest;
  }, null);

  return {
    totalPaidRuns: settledPayments.length,
    totalSettledAmountUsd: Number(
      settledPayments.reduce((sum, payment) => sum + payment.amountUsd, 0).toFixed(6)
    ),
    settledAmountByAssetNetwork,
    withPaymentEvidence,
    missingPaymentEvidence: settledPayments.length - withPaymentEvidence,
    latestPaymentTimestamp,
    generatedAt: new Date().toISOString()
  };
}

export class InMemoryStorageRepository implements StorageRepository {
  private usage: UsageEvent[] = [];
  private payments: PaymentAttempt[] = [];
  private idempotency = new Map<
    string,
    { requestHash: string; responseJson: string; statusCode: number; expiresAt: string }
  >();
  private retentionCheckpoints = new Map<string, AnalyticsRetentionCheckpoint>();
  private retentionRollup: UsageRetentionRollup = createEmptyRetentionRollup();
  private writeChain: Promise<void> = Promise.resolve();

  isAvailable(): boolean {
    return true;
  }

  close(): void {
    this.usage = [];
    this.payments = [];
    this.idempotency.clear();
    this.retentionCheckpoints.clear();
    this.retentionRollup = createEmptyRetentionRollup();
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.writeChain.then(operation);
    this.writeChain = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  async saveUsageEvent(event: UsageEvent): Promise<void> {
    await this.enqueue(async () => {
      this.usage.unshift(event);
      this.usage = trimNewest(this.usage, MAX_USAGE_EVENTS);
    });
  }

  async savePaymentAttempt(payment: PaymentAttempt): Promise<void> {
    await this.enqueue(async () => {
      this.payments.unshift(payment);
      this.payments = trimNewest(this.payments, MAX_PAYMENT_ATTEMPTS);
    });
  }

  async persistPaymentAndUsage(pair: PaymentUsagePair): Promise<void> {
    await this.enqueue(async () => {
      this.payments.unshift(pair.payment);
      this.payments = trimNewest(this.payments, MAX_PAYMENT_ATTEMPTS);
      this.usage.unshift(pair.usage);
      this.usage = trimNewest(this.usage, MAX_USAGE_EVENTS);
    });
  }

  async getUsageEvents(options?: UsagePaginationOptions): Promise<UsageEvent[]> {
    const records = [...this.usage].sort((a, b) => {
      if (a.createdAt !== b.createdAt) {
        return a.createdAt > b.createdAt ? -1 : 1;
      }
      if (a.id === b.id) {
        return 0;
      }
      return a.id > b.id ? -1 : 1;
    });
    const cursor = options?.cursor;
    const filteredRecords = cursor
      ? records.filter(
          (event) =>
            event.createdAt < cursor.createdAt ||
            (event.createdAt === cursor.createdAt && event.id < cursor.id)
        )
      : records;
    const offset = cursor ? 0 : (options?.offset ?? 0);
    const limit = options?.limit ?? this.usage.length;
    return filteredRecords.slice(offset, offset + limit);
  }

  async getPaymentAttempts(options?: PaginationOptions): Promise<PaymentAttempt[]> {
    const offset = options?.offset ?? 0;
    const limit = options?.limit ?? this.payments.length;
    return this.payments.slice(offset, offset + limit);
  }

  async getPaymentAttemptsInRange(range: PaymentAttemptRange): Promise<PaymentAttempt[]> {
    return this.payments
      .filter((payment) => payment.createdAt >= range.since && payment.createdAt <= range.until)
      .sort(
        (a, b) =>
          (a.createdAt === b.createdAt ? 0 : a.createdAt < b.createdAt ? 1 : -1) ||
          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
      )
      .slice(0, range.limit);
  }

  async getAnalyticsSummary(options?: AnalyticsQueryOptions): Promise<AnalyticsSummary> {
    const base = buildAnalyticsSummary(this.usage, this.payments, options);
    return mergeRetentionRollupIntoSummary(base, this.retentionRollup);
  }

  async getDailySettledSpend(
    options?: DailySettledSpendQueryOptions
  ): Promise<DailySettledSpendByNetwork> {
    return buildDailySettledSpendByNetwork(this.payments, options);
  }

  async getSettlementDigest(): Promise<SettlementDigest> {
    return buildSettlementDigest(this.payments);
  }

  async getReconciliationReport(options?: ReconciliationOptions): Promise<ReconciliationReport> {
    return buildReconciliationReport({
      usageEvents: this.usage,
      paymentAttempts: this.payments,
      options
    });
  }

  async getRetentionCheckpoint(
    jobName = DEFAULT_RETENTION_JOB_NAME
  ): Promise<AnalyticsRetentionCheckpoint | null> {
    const existing = this.retentionCheckpoints.get(jobName);
    return existing
      ? { ...existing, cursor: existing.cursor ? { ...existing.cursor } : null }
      : null;
  }

  async runAnalyticsRetention(
    options: AnalyticsRetentionOptions = {}
  ): Promise<AnalyticsRetentionResult> {
    const cfg = normalizeRetentionOptions(options);
    const existing = this.retentionCheckpoints.get(cfg.jobName) ?? null;
    const resumedFromCursor = resolveResumeCursor(existing, cfg.cutoffIso);
    let cursor = resumedFromCursor;
    let totalPruned =
      existing && !existing.completed && existing.cutoffIso === cfg.cutoffIso
        ? existing.prunedRows
        : 0;
    let batchesCompleted =
      existing && !existing.completed && existing.cutoffIso === cfg.cutoffIso
        ? existing.batchesCompleted
        : 0;
    let prunedThisRun = 0;
    let preservedThisRun = 0;
    let batchesRun = 0;

    while (cfg.maxBatches === null || batchesRun < cfg.maxBatches) {
      const batchResult = await this.enqueue(() => {
        const candidates = [...this.usage]
          .filter((u) => {
            if (u.createdAt >= cfg.cutoffIso) return false;
            if (!cursor) return true;
            return (
              u.createdAt > cursor.createdAt ||
              (u.createdAt === cursor.createdAt && u.id > cursor.id)
            );
          })
          .sort((a, b) =>
            a.createdAt !== b.createdAt
              ? a.createdAt < b.createdAt
                ? -1
                : 1
              : a.id < b.id
                ? -1
                : a.id > b.id
                  ? 1
                  : 0
          );

        const batch = candidates.slice(0, cfg.batchSize);
        if (batch.length === 0) {
          const doneCheckpoint: AnalyticsRetentionCheckpoint = {
            jobName: cfg.jobName,
            cutoffIso: cfg.cutoffIso,
            cursor: null,
            prunedRows: totalPruned,
            batchesCompleted,
            completed: true,
            updatedAt: new Date().toISOString()
          };
          this.retentionCheckpoints.set(cfg.jobName, doneCheckpoint);
          return { batch, preserved: 0, checkpoint: doneCheckpoint, remaining: 0 };
        }

        let preserved = 0;
        for (const u of batch) {
          const hasLinked =
            (u.paymentId && this.payments.some((p) => p.id === u.paymentId)) ||
            (u.paymentTxHash && this.payments.some((p) => p.transactionHash === u.paymentTxHash));
          if (!hasLinked) {
            const synth = buildPreservedPaymentAttemptFromUsage(u);
            if (synth) {
              this.payments.unshift(synth);
              preserved += 1;
            }
          }
        }

        this.retentionRollup = accumulateUsageIntoRollup(this.retentionRollup, batch);
        const batchIds = new Set(batch.map((u) => u.id));
        this.usage = this.usage.filter((u) => !batchIds.has(u.id));

        const last = batch[batch.length - 1]!;
        cursor = { createdAt: last.createdAt, id: last.id };
        totalPruned += batch.length;
        batchesCompleted += 1;
        const remaining = candidates.length - batch.length;
        const completed = remaining === 0;
        const checkpoint: AnalyticsRetentionCheckpoint = {
          jobName: cfg.jobName,
          cutoffIso: cfg.cutoffIso,
          cursor: completed ? null : cursor,
          prunedRows: totalPruned,
          batchesCompleted,
          completed,
          updatedAt: new Date().toISOString()
        };
        this.retentionCheckpoints.set(cfg.jobName, checkpoint);
        return { batch, preserved, checkpoint, remaining };
      });

      if (batchResult.batch.length === 0) {
        return {
          jobName: cfg.jobName,
          cutoffIso: cfg.cutoffIso,
          batchSize: cfg.batchSize,
          batchesRun,
          prunedCount: prunedThisRun,
          preservedEvidenceCount: preservedThisRun,
          remainingExpiredCount: 0,
          resumedFromCursor,
          checkpoint: batchResult.checkpoint,
          completed: true
        };
      }

      batchesRun += 1;
      prunedThisRun += batchResult.batch.length;
      preservedThisRun += batchResult.preserved;

      if (options.onBatchComplete) {
        await options.onBatchComplete({
          batchNumber: batchesRun,
          batchPrunedCount: batchResult.batch.length,
          totalPrunedCount: prunedThisRun,
          preservedEvidenceCount: preservedThisRun,
          checkpoint: batchResult.checkpoint
        });
      }

      if (batchResult.checkpoint.completed) {
        break;
      }
    }

    const finalCheckpoint = (await this.getRetentionCheckpoint(cfg.jobName))!;
    const remainingExpiredCount = this.usage.filter((u) => u.createdAt < cfg.cutoffIso).length;
    return {
      jobName: cfg.jobName,
      cutoffIso: cfg.cutoffIso,
      batchSize: cfg.batchSize,
      batchesRun,
      prunedCount: prunedThisRun,
      preservedEvidenceCount: preservedThisRun,
      remainingExpiredCount,
      resumedFromCursor,
      checkpoint: finalCheckpoint,
      completed: remainingExpiredCount === 0
    };
  }

  private purgeExpiredIdempotency(key: string): void {
    const record = this.idempotency.get(key);
    if (!record) {
      return;
    }

    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      this.idempotency.delete(key);
    }
  }

  async acquireIdempotencyLock(
    key: string,
    requestHash: string,
    ttlSeconds: number
  ): Promise<IdempotencyAcquireResult> {
    return this.enqueue(() => {
      this.purgeExpiredIdempotency(key);
      const existing = this.idempotency.get(key);

      if (existing) {
        if (existing.requestHash !== requestHash) {
          return { state: "in_progress" as const };
        }

        if (existing.statusCode > PENDING_STATUS_CODE) {
          return {
            state: "cached" as const,
            statusCode: existing.statusCode,
            body: JSON.parse(existing.responseJson) as unknown
          };
        }

        return { state: "in_progress" as const };
      }

      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      this.idempotency.set(key, {
        requestHash,
        responseJson: "{}",
        statusCode: PENDING_STATUS_CODE,
        expiresAt
      });

      return { state: "acquired" as const };
    });
  }

  async releaseIdempotencyLock(key: string): Promise<void> {
    await this.enqueue(async () => {
      const existing = this.idempotency.get(key);
      if (existing?.statusCode === PENDING_STATUS_CODE) {
        this.idempotency.delete(key);
      }
    });
  }

  async cacheIdempotencyResponse(
    key: string,
    requestHash: string,
    statusCode: number,
    body: unknown,
    ttlSeconds: number
  ): Promise<void> {
    await this.enqueue(async () => {
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      this.idempotency.set(key, {
        requestHash,
        responseJson: JSON.stringify(body),
        statusCode,
        expiresAt
      });
    });
  }

  async getCachedIdempotencyResponse(
    key: string,
    requestHash: string
  ): Promise<
    { hit: true; statusCode: number; body: unknown } | { hit: false; conflict?: boolean }
  > {
    return this.enqueue(() => {
      this.purgeExpiredIdempotency(key);
      const record = this.idempotency.get(key);

      if (!record) {
        return { hit: false as const };
      }

      if (record.requestHash !== requestHash) {
        return { hit: false as const, conflict: true };
      }

      if (record.statusCode <= PENDING_STATUS_CODE) {
        return { hit: false as const };
      }

      return {
        hit: true as const,
        statusCode: record.statusCode,
        body: JSON.parse(record.responseJson) as unknown
      };
    });
  }
}

export function createInMemoryStorageRepository(): InMemoryStorageRepository {
  return new InMemoryStorageRepository();
}
