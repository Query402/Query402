import type Database from "better-sqlite3";
import {
  accumulateUsageIntoRollup,
  buildPreservedPaymentAttemptFromUsage,
  createEmptyRetentionRollup,
  DEFAULT_RETENTION_JOB_NAME,
  type AnalyticsRetentionCheckpoint,
  type RetentionCursor,
  type UsageRetentionRollup
} from "../retention.js";
import { paymentAttemptToRow, rowToUsageEvent } from "../serialization.js";

interface CheckpointRow {
  job_name: string;
  cutoff_iso: string;
  cursor_created_at: string | null;
  cursor_id: string | null;
  pruned_rows: number;
  batches_completed: number;
  completed: number;
  updated_at: string;
}

export function readSqliteRetentionRollup(database: Database.Database): UsageRetentionRollup {
  const row = database
    .prepare(`SELECT rollup_json FROM analytics_retention_rollups WHERE id = 1`)
    .get() as { rollup_json: string } | undefined;

  if (!row) {
    return createEmptyRetentionRollup();
  }

  const parsed = JSON.parse(row.rollup_json) as UsageRetentionRollup;
  return parsed;
}

function writeSqliteRetentionRollup(
  database: Database.Database,
  rollup: UsageRetentionRollup,
  updatedAt: string
): void {
  database
    .prepare(
      `INSERT INTO analytics_retention_rollups (id, rollup_json, updated_at)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         rollup_json = excluded.rollup_json,
         updated_at = excluded.updated_at`
    )
    .run(JSON.stringify(rollup), updatedAt);
}

export function readSqliteRetentionCheckpoint(
  database: Database.Database,
  jobName = DEFAULT_RETENTION_JOB_NAME
): AnalyticsRetentionCheckpoint | null {
  const row = database
    .prepare(`SELECT * FROM analytics_retention_checkpoints WHERE job_name = ?`)
    .get(jobName) as CheckpointRow | undefined;

  if (!row) {
    return null;
  }

  return {
    jobName: row.job_name,
    cutoffIso: row.cutoff_iso,
    cursor:
      row.cursor_created_at && row.cursor_id
        ? { createdAt: row.cursor_created_at, id: row.cursor_id }
        : null,
    prunedRows: Number(row.pruned_rows),
    batchesCompleted: Number(row.batches_completed),
    completed: row.completed === 1,
    updatedAt: row.updated_at
  };
}

const UPSERT_CHECKPOINT = `
INSERT INTO analytics_retention_checkpoints (
  job_name, cutoff_iso, cursor_created_at, cursor_id,
  pruned_rows, batches_completed, completed, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(job_name) DO UPDATE SET
  cutoff_iso = excluded.cutoff_iso,
  cursor_created_at = excluded.cursor_created_at,
  cursor_id = excluded.cursor_id,
  pruned_rows = excluded.pruned_rows,
  batches_completed = excluded.batches_completed,
  completed = excluded.completed,
  updated_at = excluded.updated_at
`;

const INSERT_PRESERVED_PAYMENT = `
INSERT OR IGNORE INTO payment_attempts (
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

export function countRemainingExpiredUsageRows(
  database: Database.Database,
  cutoffIso: string
): number {
  const row = database
    .prepare(`SELECT COUNT(*) AS total FROM usage_events WHERE created_at < ?`)
    .get(cutoffIso) as { total: number };
  return Number(row.total);
}

export function executeSqliteRetentionBatch(
  database: Database.Database,
  input: {
    jobName: string;
    cutoffIso: string;
    batchSize: number;
    cursor: RetentionCursor | null;
    priorPrunedRows: number;
    priorBatchesCompleted: number;
  }
): {
  batchPruned: number;
  preservedEvidence: number;
  nextCursor: RetentionCursor | null;
  checkpoint: AnalyticsRetentionCheckpoint;
} {
  const nowIso = new Date().toISOString();
  const rows = input.cursor
    ? (database
        .prepare(
          `SELECT * FROM usage_events
           WHERE created_at < ?
             AND (created_at > ? OR (created_at = ? AND id > ?))
           ORDER BY created_at ASC, id ASC
           LIMIT ?`
        )
        .all(
          input.cutoffIso,
          input.cursor.createdAt,
          input.cursor.createdAt,
          input.cursor.id,
          input.batchSize
        ) as Record<string, unknown>[])
    : (database
        .prepare(
          `SELECT * FROM usage_events
           WHERE created_at < ?
           ORDER BY created_at ASC, id ASC
           LIMIT ?`
        )
        .all(input.cutoffIso, input.batchSize) as Record<string, unknown>[]);

  if (rows.length === 0) {
    const checkpoint: AnalyticsRetentionCheckpoint = {
      jobName: input.jobName,
      cutoffIso: input.cutoffIso,
      cursor: null,
      prunedRows: input.priorPrunedRows,
      batchesCompleted: input.priorBatchesCompleted,
      completed: true,
      updatedAt: nowIso
    };
    database
      .prepare(UPSERT_CHECKPOINT)
      .run(
        input.jobName,
        input.cutoffIso,
        null,
        null,
        checkpoint.prunedRows,
        checkpoint.batchesCompleted,
        1,
        nowIso
      );
    return { batchPruned: 0, preservedEvidence: 0, nextCursor: null, checkpoint };
  }

  const events = rows.map(rowToUsageEvent);
  let preservedEvidence = 0;
  const checkById = database.prepare(`SELECT 1 FROM payment_attempts WHERE id = ?`);
  const checkByTx = database.prepare(`SELECT 1 FROM payment_attempts WHERE transaction_hash = ?`);
  const insertPreserved = database.prepare(INSERT_PRESERVED_PAYMENT);

  for (const event of events) {
    const hasId = event.paymentId ? Boolean(checkById.get(event.paymentId)) : false;
    const hasTx = event.paymentTxHash ? Boolean(checkByTx.get(event.paymentTxHash)) : false;
    if (!hasId && !hasTx) {
      const synth = buildPreservedPaymentAttemptFromUsage(event);
      if (synth) {
        const res = insertPreserved.run(paymentAttemptToRow(synth));
        if (res.changes > 0) {
          preservedEvidence += 1;
        }
      }
    }
  }

  const updatedRollup = accumulateUsageIntoRollup(readSqliteRetentionRollup(database), events);
  writeSqliteRetentionRollup(database, updatedRollup, nowIso);

  const placeholders = events.map(() => "?").join(", ");
  database
    .prepare(`DELETE FROM usage_events WHERE id IN (${placeholders})`)
    .run(...events.map((e) => e.id));

  const last = events[events.length - 1]!;
  const candidateCursor: RetentionCursor = { createdAt: last.createdAt, id: last.id };
  const remainingAfter = database
    .prepare(
      `SELECT 1 FROM usage_events
       WHERE created_at < ?
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`
    )
    .get(input.cutoffIso, candidateCursor.createdAt, candidateCursor.createdAt, candidateCursor.id);

  const completed = !remainingAfter;
  const nextCursor = completed ? null : candidateCursor;
  const prunedRows = input.priorPrunedRows + events.length;
  const batchesCompleted = input.priorBatchesCompleted + 1;
  const checkpoint: AnalyticsRetentionCheckpoint = {
    jobName: input.jobName,
    cutoffIso: input.cutoffIso,
    cursor: nextCursor,
    prunedRows,
    batchesCompleted,
    completed,
    updatedAt: nowIso
  };

  database
    .prepare(UPSERT_CHECKPOINT)
    .run(
      input.jobName,
      input.cutoffIso,
      nextCursor?.createdAt ?? null,
      nextCursor?.id ?? null,
      prunedRows,
      batchesCompleted,
      completed ? 1 : 0,
      nowIso
    );

  return { batchPruned: events.length, preservedEvidence, nextCursor, checkpoint };
}
