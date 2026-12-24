import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { configuredDataDirectory, resolveConfinedDataPath } from "../paths.js";
import type {
  AnalyticsSummary,
  DailySettledSpendByNetwork,
  PaymentAttempt,
  SettlementDigest,
  UsageEvent
} from "@query402/shared";
import { buildDailySettledSpendByNetwork } from "../../analytics-daily-spend.js";
import { DEFAULT_RECENT_LIMIT, MAX_PAYMENT_ATTEMPTS, MAX_USAGE_EVENTS } from "../constants.js";
import { buildReconciliationReport } from "../reconcile.js";
import {
  DEFAULT_RETENTION_JOB_NAME,
  mergeRetentionRollupIntoSummary,
  normalizeRetentionOptions,
  resolveResumeCursor,
  type AnalyticsRetentionCheckpoint,
  type AnalyticsRetentionOptions,
  type AnalyticsRetentionResult
} from "../retention.js";
import {
  countRemainingExpiredUsageRows,
  executeSqliteRetentionBatch,
  readSqliteRetentionCheckpoint,
  readSqliteRetentionRollup
} from "./retention-sql.js";
import {
  buildAnalyticsSummary,
  paymentAttemptToRow,
  rowToPaymentAttempt,
  rowToUsageEvent,
  usageEventToRow
} from "../serialization.js";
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
} from "../types.js";
import { closeAnalyticsDb, getAnalyticsDb, runInAnalyticsTransaction } from "./store.js";

const PENDING_STATUS_CODE = 0;

const INSERT_USAGE = `
INSERT INTO usage_events (
  id, mode, endpoint, provider_id, query_or_url, price_usd, network,
  payment_status, payment_kind, payment_tx_hash, asset, pay_to_address, amount,
  facilitator_url, payer_public_key, trace_id, created_at, latency_ms,
  execution_source, execution_used_fallback, execution_fallback_reason,
  execution_latency_estimate_ms, execution_observed_duration_ms,
  execution_circuit_breaker_state, sponsorship_grant_id, policy_decision,
  payment_source, sponsor_public_key, price_outlier, price_outlier_reason,
  payment_id
) VALUES (
  @id, @mode, @endpoint, @provider_id, @query_or_url, @price_usd, @network,
  @payment_status, @payment_kind, @payment_tx_hash, @asset, @pay_to_address, @amount,
  @facilitator_url, @payer_public_key, @trace_id, @created_at, @latency_ms,
  @execution_source, @execution_used_fallback, @execution_fallback_reason,
  @execution_latency_estimate_ms, @execution_observed_duration_ms,
  @execution_circuit_breaker_state, @sponsorship_grant_id, @policy_decision,
  @payment_source, @sponsor_public_key, @price_outlier, @price_outlier_reason,
  @payment_id
)
`;

const INSERT_PAYMENT = `
INSERT INTO payment_attempts (
  id, endpoint, provider_id, amount_usd, network, asset, amount, evidence_kind,
  payer_public_key, pay_to_address, facilitator_url, status, transaction_hash,
  facilitator_result, error, created_at, sponsorship_grant_id, policy_decision,
  payment_source, sponsor_public_key, error_code
) VALUES (
  @id, @endpoint, @provider_id, @amount_usd, @network, @asset, @amount, @evidence_kind,
  @payer_public_key, @pay_to_address, @facilitator_url, @status, @transaction_hash,
  @facilitator_result, @error, @created_at, @sponsorship_grant_id, @policy_decision,
  @payment_source, @sponsor_public_key, @error_code
)
`;

function trimUsageEvents(database: Database.Database): void {
  database.exec(`
    DELETE FROM usage_events
    WHERE id IN (
      SELECT id FROM usage_events
      ORDER BY created_at DESC, id DESC
      LIMIT -1 OFFSET ${MAX_USAGE_EVENTS}
    );
  `);
}

function trimPaymentAttempts(database: Database.Database): void {
  database.exec(`
    DELETE FROM payment_attempts
    WHERE id IN (
      SELECT id FROM payment_attempts
      ORDER BY created_at DESC
      LIMIT -1 OFFSET ${MAX_PAYMENT_ATTEMPTS}
    );
  `);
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

function defer<T>(operation: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    setImmediate(() => {
      try {
        resolve(operation());
      } catch (error) {
        reject(error);
      }
    });
  });
}

export class SqliteStorageRepository implements StorageRepository {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly dbPath: string) {}

  isAvailable(): boolean {
    try {
      getAnalyticsDb(this.dbPath);
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    closeAnalyticsDb();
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
    await this.enqueue(() =>
      defer(() =>
        runInAnalyticsTransaction(this.dbPath, (database) => {
          database.prepare(INSERT_USAGE).run(usageEventToRow(event));
          trimUsageEvents(database);
        })
      )
    );
  }

  async savePaymentAttempt(payment: PaymentAttempt): Promise<void> {
    await this.enqueue(() =>
      defer(() =>
        runInAnalyticsTransaction(this.dbPath, (database) => {
          database.prepare(INSERT_PAYMENT).run(paymentAttemptToRow(payment));
          trimPaymentAttempts(database);
        })
      )
    );
  }

  async persistPaymentAndUsage(pair: PaymentUsagePair): Promise<void> {
    await this.enqueue(() =>
      defer(() =>
        runInAnalyticsTransaction(this.dbPath, (database) => {
          database.prepare(INSERT_PAYMENT).run(paymentAttemptToRow(pair.payment));
          database.prepare(INSERT_USAGE).run(usageEventToRow(pair.usage));
          trimPaymentAttempts(database);
          trimUsageEvents(database);
        })
      )
    );
  }

  async getUsageEvents(options?: UsagePaginationOptions): Promise<UsageEvent[]> {
    return defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      const limit = options?.limit ?? MAX_USAGE_EVENTS;
      const offset = options?.offset ?? 0;

      const rows = options?.cursor
        ? (database
            .prepare(
              `SELECT * FROM usage_events
               WHERE created_at < ? OR (created_at = ? AND id < ?)
               ORDER BY created_at DESC, id DESC
               LIMIT ?`
            )
            .all(
              options.cursor.createdAt,
              options.cursor.createdAt,
              options.cursor.id,
              limit
            ) as Record<string, unknown>[])
        : (database
            .prepare(
              `SELECT * FROM usage_events
               ORDER BY created_at DESC, id DESC
               LIMIT ? OFFSET ?`
            )
            .all(limit, offset) as Record<string, unknown>[]);

      return rows.map(rowToUsageEvent);
    });
  }

  async getPaymentAttempts(options?: PaginationOptions): Promise<PaymentAttempt[]> {
    return defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      const limit = options?.limit ?? MAX_PAYMENT_ATTEMPTS;
      const offset = options?.offset ?? 0;

      const rows = database
        .prepare(
          `SELECT * FROM payment_attempts
           ORDER BY created_at DESC
           LIMIT ? OFFSET ?`
        )
        .all(limit, offset) as Record<string, unknown>[];

      return rows.map(rowToPaymentAttempt);
    });
  }

  async getPaymentAttemptsInRange(range: PaymentAttemptRange): Promise<PaymentAttempt[]> {
    return defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      const rows = database
        .prepare(
          `SELECT * FROM payment_attempts
           WHERE created_at >= ? AND created_at <= ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(range.since, range.until, range.limit) as Record<string, unknown>[];

      return rows.map(rowToPaymentAttempt);
    });
  }

  async getAnalyticsSummary(options?: AnalyticsQueryOptions): Promise<AnalyticsSummary> {
    return defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      const recentUsageLimit = options?.recentUsageLimit ?? DEFAULT_RECENT_LIMIT;
      const recentPaymentLimit = options?.recentPaymentLimit ?? DEFAULT_RECENT_LIMIT;

      const usageRows = database
        .prepare(`SELECT * FROM usage_events ORDER BY created_at DESC`)
        .all() as Record<string, unknown>[];
      const paymentRows = database
        .prepare(
          `SELECT * FROM payment_attempts
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(recentPaymentLimit) as Record<string, unknown>[];

      const usage = usageRows.map(rowToUsageEvent);
      const payments = paymentRows.map(rowToPaymentAttempt);

      const base = buildAnalyticsSummary(usage, payments, {
        recentUsageLimit,
        recentPaymentLimit
      });
      return mergeRetentionRollupIntoSummary(base, readSqliteRetentionRollup(database));
    });
  }

  async getDailySettledSpend(
    options?: DailySettledSpendQueryOptions
  ): Promise<DailySettledSpendByNetwork> {
    return defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      const paymentRows = database
        .prepare(`SELECT * FROM payment_attempts ORDER BY created_at ASC`)
        .all() as Record<string, unknown>[];

      return buildDailySettledSpendByNetwork(paymentRows.map(rowToPaymentAttempt), options);
    });
  }

  async getSettlementDigest(): Promise<SettlementDigest> {
    return defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      const paymentRows = database
        .prepare(`SELECT * FROM payment_attempts ORDER BY created_at DESC`)
        .all() as Record<string, unknown>[];

      return buildSettlementDigest(paymentRows.map(rowToPaymentAttempt));
    });
  }

  async getReconciliationReport(options?: ReconciliationOptions): Promise<ReconciliationReport> {
    return defer(() => {
      // A diagnostic must never create a database or run startup migrations.
      if (!existsSync(configuredDataDirectory())) {
        throw new Error("Analytics data directory does not exist");
      }
      const database = new Database(resolveConfinedDataPath(this.dbPath), {
        readonly: true,
        fileMustExist: true
      });
      try {
        return database.transaction(() => {
          const usageRows = database
            .prepare(`SELECT * FROM usage_events ORDER BY created_at DESC`)
            .all() as Record<string, unknown>[];
          const paymentRows = database
            .prepare(`SELECT * FROM payment_attempts ORDER BY created_at DESC`)
            .all() as Record<string, unknown>[];

          return buildReconciliationReport({
            usageEvents: usageRows.map(rowToUsageEvent),
            paymentAttempts: paymentRows.map(rowToPaymentAttempt),
            options
          });
        })();
      } finally {
        database.close();
      }
    });
  }

  async getRetentionCheckpoint(
    jobName = DEFAULT_RETENTION_JOB_NAME
  ): Promise<AnalyticsRetentionCheckpoint | null> {
    return defer(() => readSqliteRetentionCheckpoint(getAnalyticsDb(this.dbPath), jobName));
  }

  async runAnalyticsRetention(
    options: AnalyticsRetentionOptions = {}
  ): Promise<AnalyticsRetentionResult> {
    const cfg = normalizeRetentionOptions(options);
    const existing = await this.getRetentionCheckpoint(cfg.jobName);
    const resumedFromCursor = resolveResumeCursor(existing, cfg.cutoffIso);
    const canResumeTotals = Boolean(
      existing && !existing.completed && existing.cutoffIso === cfg.cutoffIso
    );
    let cursor = resumedFromCursor;
    let totalPruned = canResumeTotals ? existing!.prunedRows : 0;
    let batchesCompleted = canResumeTotals ? existing!.batchesCompleted : 0;
    let prunedThisRun = 0;
    let preservedThisRun = 0;
    let batchesRun = 0;

    while (cfg.maxBatches === null || batchesRun < cfg.maxBatches) {
      const step = await this.enqueue(() =>
        defer(() =>
          runInAnalyticsTransaction(this.dbPath, (database) =>
            executeSqliteRetentionBatch(database, {
              jobName: cfg.jobName,
              cutoffIso: cfg.cutoffIso,
              batchSize: cfg.batchSize,
              cursor,
              priorPrunedRows: totalPruned,
              priorBatchesCompleted: batchesCompleted
            })
          )
        )
      );

      if (step.batchPruned === 0) {
        return {
          jobName: cfg.jobName,
          cutoffIso: cfg.cutoffIso,
          batchSize: cfg.batchSize,
          batchesRun,
          prunedCount: prunedThisRun,
          preservedEvidenceCount: preservedThisRun,
          remainingExpiredCount: 0,
          resumedFromCursor,
          checkpoint: step.checkpoint,
          completed: true
        };
      }

      batchesRun += 1;
      prunedThisRun += step.batchPruned;
      preservedThisRun += step.preservedEvidence;
      totalPruned = step.checkpoint.prunedRows;
      batchesCompleted = step.checkpoint.batchesCompleted;
      cursor = step.nextCursor;

      if (options.onBatchComplete) {
        await options.onBatchComplete({
          batchNumber: batchesRun,
          batchPrunedCount: step.batchPruned,
          totalPrunedCount: prunedThisRun,
          preservedEvidenceCount: preservedThisRun,
          checkpoint: step.checkpoint
        });
      }

      if (step.checkpoint.completed) {
        break;
      }
    }

    const finalState = await defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      return {
        checkpoint: readSqliteRetentionCheckpoint(database, cfg.jobName)!,
        remaining: countRemainingExpiredUsageRows(database, cfg.cutoffIso)
      };
    });

    return {
      jobName: cfg.jobName,
      cutoffIso: cfg.cutoffIso,
      batchSize: cfg.batchSize,
      batchesRun,
      prunedCount: prunedThisRun,
      preservedEvidenceCount: preservedThisRun,
      remainingExpiredCount: finalState.remaining,
      resumedFromCursor,
      checkpoint: finalState.checkpoint,
      completed: finalState.remaining === 0
    };
  }

  async acquireIdempotencyLock(
    key: string,
    requestHash: string,
    ttlSeconds: number
  ): Promise<IdempotencyAcquireResult> {
    return this.enqueue(() =>
      defer(() => {
        const database = getAnalyticsDb(this.dbPath);
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

        const existing = database
          .prepare(
            `SELECT request_hash, response_json, status_code, expires_at
             FROM idempotency_keys
             WHERE key = ?`
          )
          .get(key) as
          | {
              request_hash: string;
              response_json: string;
              status_code: number;
              expires_at: string;
            }
          | undefined;

        if (existing) {
          if (new Date(existing.expires_at).getTime() <= Date.now()) {
            database.prepare(`DELETE FROM idempotency_keys WHERE key = ?`).run(key);
          } else if (existing.request_hash !== requestHash) {
            return { state: "in_progress" as const };
          } else if (existing.status_code > PENDING_STATUS_CODE) {
            return {
              state: "cached" as const,
              statusCode: existing.status_code,
              body: JSON.parse(existing.response_json) as unknown
            };
          } else {
            return { state: "in_progress" as const };
          }
        }

        const inserted = database
          .prepare(
            `INSERT OR IGNORE INTO idempotency_keys (key, request_hash, response_json, status_code, expires_at)
             VALUES (?, ?, '{}', ?, ?)`
          )
          .run(key, requestHash, PENDING_STATUS_CODE, expiresAt);

        if (inserted.changes === 1) {
          return { state: "acquired" as const };
        }

        return { state: "in_progress" as const };
      })
    );
  }

  async releaseIdempotencyLock(key: string): Promise<void> {
    await this.enqueue(() =>
      defer(() => {
        const database = getAnalyticsDb(this.dbPath);
        database
          .prepare(`DELETE FROM idempotency_keys WHERE key = ? AND status_code = ?`)
          .run(key, PENDING_STATUS_CODE);
      })
    );
  }

  async cacheIdempotencyResponse(
    key: string,
    requestHash: string,
    statusCode: number,
    body: unknown,
    ttlSeconds: number
  ): Promise<void> {
    await this.enqueue(() =>
      defer(() => {
        const database = getAnalyticsDb(this.dbPath);
        const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

        database
          .prepare(
            `INSERT INTO idempotency_keys (key, request_hash, response_json, status_code, expires_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
               request_hash = excluded.request_hash,
               response_json = excluded.response_json,
               status_code = excluded.status_code,
               expires_at = excluded.expires_at`
          )
          .run(key, requestHash, JSON.stringify(body), statusCode, expiresAt);
      })
    );
  }

  async getCachedIdempotencyResponse(
    key: string,
    requestHash: string
  ): Promise<
    { hit: true; statusCode: number; body: unknown } | { hit: false; conflict?: boolean }
  > {
    return defer(() => {
      const database = getAnalyticsDb(this.dbPath);
      const row = database
        .prepare(
          `SELECT request_hash, response_json, status_code, expires_at
           FROM idempotency_keys
           WHERE key = ?`
        )
        .get(key) as
        | {
            request_hash: string;
            response_json: string;
            status_code: number;
            expires_at: string;
          }
        | undefined;

      if (!row) {
        return { hit: false as const };
      }

      if (new Date(row.expires_at).getTime() <= Date.now()) {
        database.prepare(`DELETE FROM idempotency_keys WHERE key = ?`).run(key);
        return { hit: false as const };
      }

      if (row.request_hash !== requestHash) {
        return { hit: false as const, conflict: true };
      }

      if (row.status_code <= PENDING_STATUS_CODE) {
        return { hit: false as const };
      }

      return {
        hit: true as const,
        statusCode: row.status_code,
        body: JSON.parse(row.response_json) as unknown
      };
    });
  }
}

export function createSqliteStorageRepository(dbPath: string): SqliteStorageRepository {
  return new SqliteStorageRepository(dbPath);
}
