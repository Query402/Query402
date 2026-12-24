import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { PaymentAttempt, UsageEvent } from "@query402/shared";
import { z } from "zod";
import { paymentAttemptToRow, usageEventToRow } from "./serialization.js";
import { closeAnalyticsDb, getAnalyticsDb, runInAnalyticsTransaction } from "./sqlite/store.js";
import { resolveApiDataPath } from "./paths.js";

const usageEventSchema = z.object({
  paymentId: z.string().optional(),
  id: z.string().min(1),
  mode: z.enum(["search", "news", "scrape"]),
  endpoint: z.string().min(1),
  providerId: z.string().min(1),
  queryOrUrl: z.string().min(1),
  priceUsd: z.number(),
  network: z.string().min(1),
  paymentStatus: z
    .enum(["verified", "settled", "failed", "demo-paid", "paid"])
    .transform((value) => (value === "paid" ? "settled" : value)),
  paymentTxHash: z.string().optional(),
  facilitatorUrl: z.string().optional(),
  payerPublicKey: z.string().optional(),
  traceId: z.string().min(1),
  createdAt: z.string().min(1),
  latencyMs: z.number(),
  sponsorshipGrantId: z.string().optional(),
  policyDecision: z.string().optional(),
  paymentSource: z.enum(["sponsored", "wallet", "demo"]).optional(),
  sponsorPublicKey: z.string().optional()
});

const paymentAttemptSchema = z.object({
  id: z.string().min(1),
  endpoint: z.string().min(1),
  providerId: z.string().min(1),
  amountUsd: z.number(),
  network: z.string().min(1),
  payerPublicKey: z.string().optional(),
  payToAddress: z.string().min(1),
  facilitatorUrl: z.string().min(1),
  status: z.enum(["demo-paid", "verified", "settled", "failed"]),
  transactionHash: z.string().optional(),
  error: z.string().optional(),
  createdAt: z.string().min(1),
  sponsorshipGrantId: z.string().optional(),
  policyDecision: z.string().optional(),
  paymentSource: z.enum(["sponsored", "wallet", "demo"]).optional(),
  sponsorPublicKey: z.string().optional()
});

const legacyDbSchema = z.object({
  usage: z.array(usageEventSchema),
  payments: z.array(paymentAttemptSchema)
});

const legacyDbRawSchema = z.object({
  usage: z.array(z.unknown()),
  payments: z.array(z.unknown())
});

export type LegacyDbJson = z.infer<typeof legacyDbSchema>;

export const LEGACY_IMPORT_REASON_CODES = [
  "importable",
  "invalid_usage_record",
  "invalid_payment_record",
  "duplicate_source_usage_id",
  "duplicate_source_payment_id",
  "existing_target_usage_id",
  "existing_target_payment_id",
  "duplicate_source_transaction_hash",
  "existing_target_transaction_hash"
] as const;

export type LegacyImportReasonCode = (typeof LEGACY_IMPORT_REASON_CODES)[number];
export type LegacySkipReasonCode = Exclude<LegacyImportReasonCode, "importable">;
export type LegacyImportTable = "usage" | "payments";

/** Maximum number of skipped-row examples kept per table in a preview. */
export const MAX_MIGRATION_PREVIEW_EXAMPLES = 25;
const MAX_EXAMPLE_DETAIL_LENGTH = 200;

export interface LegacyMigrationPreviewExample {
  table: LegacyImportTable;
  index: number;
  id?: string;
  reasonCode: LegacySkipReasonCode;
  detail: string;
}

export interface LegacyMigrationPreviewTable {
  total: number;
  importable: number;
  skipped: number;
  duplicate: number;
  invalid: number;
  byReason: Record<LegacyImportReasonCode, number>;
  examples: LegacyMigrationPreviewExample[];
  examplesTruncated: boolean;
}

export interface LegacyMigrationPreview {
  dryRun: true;
  sourcePath: string;
  targetPath: string;
  targetExists: boolean;
  usage: LegacyMigrationPreviewTable;
  payments: LegacyMigrationPreviewTable;
  totals: {
    total: number;
    importable: number;
    skipped: number;
    duplicate: number;
    invalid: number;
  };
  examplesLimit: number;
}

export interface JsonMigrationOptions {
  sourcePath: string;
  targetPath: string;
  dryRun?: boolean;
  archiveSource?: boolean;
}

export interface JsonMigrationResult {
  sourcePath: string;
  targetPath: string;
  usageTotal: number;
  usageInserted: number;
  usageSkipped: number;
  paymentsTotal: number;
  paymentsInserted: number;
  paymentsSkipped: number;
  dryRun: boolean;
  archivedPath?: string;
  preview?: LegacyMigrationPreview;
}

const INSERT_USAGE = `
INSERT OR IGNORE INTO usage_events (
  id, mode, endpoint, provider_id, query_or_url, price_usd, network,
  payment_status, payment_kind, payment_tx_hash, asset, pay_to_address, amount,
  facilitator_url, payer_public_key, trace_id, created_at, latency_ms,
  sponsorship_grant_id, policy_decision, payment_source, sponsor_public_key, payment_id
) VALUES (
  @id, @mode, @endpoint, @provider_id, @query_or_url, @price_usd, @network,
  @payment_status, @payment_kind, @payment_tx_hash, @asset, @pay_to_address, @amount,
  @facilitator_url, @payer_public_key, @trace_id, @created_at, @latency_ms,
  @sponsorship_grant_id, @policy_decision, @payment_source, @sponsor_public_key, @payment_id
)
`;

const INSERT_PAYMENT = `
INSERT OR IGNORE INTO payment_attempts (
  id, endpoint, provider_id, amount_usd, network, asset, amount, evidence_kind,
  payer_public_key, pay_to_address, facilitator_url, status, transaction_hash,
  facilitator_result, error, created_at, sponsorship_grant_id, policy_decision,
  payment_source, sponsor_public_key
) VALUES (
  @id, @endpoint, @provider_id, @amount_usd, @network, @asset, @amount, @evidence_kind,
  @payer_public_key, @pay_to_address, @facilitator_url, @status, @transaction_hash,
  @facilitator_result, @error, @created_at, @sponsorship_grant_id, @policy_decision,
  @payment_source, @sponsor_public_key
)
`;

export function discoverLegacyDbJsonPaths(extraCandidates: string[] = []): string[] {
  const candidates = [
    ...extraCandidates,
    resolveApiDataPath("data/db.json"),
    resolveApiDataPath("apps/api/data/db.json"),
    path.resolve(process.cwd(), "apps/api/data/db.json"),
    path.resolve(process.cwd(), "data/db.json")
  ];

  const seen = new Set<string>();
  const existing: string[] = [];

  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (seen.has(normalized) || !fs.existsSync(normalized)) {
      continue;
    }

    seen.add(normalized);
    existing.push(normalized);
  }

  return existing;
}

export function parseLegacyDbJson(raw: string): LegacyDbJson {
  const parsed = legacyDbSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(`Invalid legacy db.json shape: ${parsed.error.message}`);
  }

  return parsed.data;
}

interface LegacyDbRaw {
  usage: unknown[];
  payments: unknown[];
}

/**
 * Parse the top-level legacy db.json document without validating individual
 * rows. Row-level validation is shared by preview and import so both apply the
 * same rules and classify invalid rows instead of aborting the whole run.
 */
export function parseLegacyDbRaw(raw: string): LegacyDbRaw {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid legacy db.json JSON: ${message}`);
  }

  const parsed = legacyDbRawSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`Invalid legacy db.json shape: ${parsed.error.message}`);
  }

  return parsed.data;
}

export function readLegacyDbJson(sourcePath: string): LegacyDbJson {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Legacy db.json not found: ${sourcePath}`);
  }

  const raw = fs.readFileSync(sourcePath, "utf-8");
  return parseLegacyDbJson(raw);
}

function readLegacyDbRaw(sourcePath: string): LegacyDbRaw {
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Legacy db.json not found: ${sourcePath}`);
  }

  return parseLegacyDbRaw(fs.readFileSync(sourcePath, "utf-8"));
}

interface TargetSnapshot {
  present: boolean;
  usageIds: Set<string>;
  paymentIds: Set<string>;
  transactionHashes: Set<string>;
}

/**
 * Read the existing target database without modifying it. The file is opened
 * with `readonly: true` and is never created when absent.
 */
function readTargetSnapshot(targetPath: string): TargetSnapshot {
  if (!fs.existsSync(targetPath)) {
    return {
      present: false,
      usageIds: new Set(),
      paymentIds: new Set(),
      transactionHashes: new Set()
    };
  }

  let database: Database.Database | null = null;
  try {
    database = new Database(targetPath, { readonly: true, fileMustExist: true });
    const tables = new Set(
      (
        database.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as {
          name: string;
        }[]
      ).map((row) => row.name)
    );

    const usageIds = tables.has("usage_events")
      ? new Set(
          (database.prepare(`SELECT id FROM usage_events`).all() as { id: string }[]).map(
            (row) => row.id
          )
        )
      : new Set<string>();

    const paymentIds = tables.has("payment_attempts")
      ? new Set(
          (database.prepare(`SELECT id FROM payment_attempts`).all() as { id: string }[]).map(
            (row) => row.id
          )
        )
      : new Set<string>();

    const transactionHashes = tables.has("payment_attempts")
      ? new Set(
          (
            database
              .prepare(
                `SELECT transaction_hash FROM payment_attempts WHERE transaction_hash IS NOT NULL`
              )
              .all() as { transaction_hash: string }[]
          ).map((row) => row.transaction_hash)
        )
      : new Set<string>();

    return {
      present: true,
      usageIds,
      paymentIds,
      transactionHashes
    };
  } finally {
    database?.close();
  }
}

function emptyReasonCounts(): Record<LegacyImportReasonCode, number> {
  return Object.fromEntries(LEGACY_IMPORT_REASON_CODES.map((code) => [code, 0])) as Record<
    LegacyImportReasonCode,
    number
  >;
}

function isInvalidReason(reason: LegacyImportReasonCode): boolean {
  return reason === "invalid_usage_record" || reason === "invalid_payment_record";
}

function truncateDetail(detail: string): string {
  if (detail.length <= MAX_EXAMPLE_DETAIL_LENGTH) {
    return detail;
  }
  return `${detail.slice(0, MAX_EXAMPLE_DETAIL_LENGTH - 3)}...`;
}

function formatZodIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "record"}: ${issue.message}`)
    .join("; ");
}

interface TableClassification {
  importableRecords: unknown[];
  preview: LegacyMigrationPreviewTable;
}

function recordSkip(
  table: LegacyImportTable,
  index: number,
  reasonCode: LegacySkipReasonCode,
  _detail: string,
  _id: string | undefined,
  preview: LegacyMigrationPreviewTable
): void {
  preview.skipped += 1;
  preview.byReason[reasonCode] += 1;
  if (isInvalidReason(reasonCode)) {
    preview.invalid += 1;
  } else {
    preview.duplicate += 1;
  }

  if (preview.examples.length < MAX_MIGRATION_PREVIEW_EXAMPLES) {
    preview.examples.push({
      table,
      index,
      reasonCode,
      detail: truncateDetail(isInvalidReason(reasonCode) ? "Invalid record" : "Duplicate record")
    });
  } else {
    preview.examplesTruncated = true;
  }
}

function classifyUsageRows(rows: unknown[], snapshot: TargetSnapshot): TableClassification {
  const preview: LegacyMigrationPreviewTable = {
    total: rows.length,
    importable: 0,
    skipped: 0,
    duplicate: 0,
    invalid: 0,
    byReason: emptyReasonCounts(),
    examples: [],
    examplesTruncated: false
  };
  const importableRecords: unknown[] = [];
  const seenIds = new Set<string>();

  rows.forEach((row, index) => {
    const parsed = usageEventSchema.safeParse(row);
    if (!parsed.success) {
      const rawId =
        row &&
        typeof row === "object" &&
        "id" in row &&
        typeof (row as { id: unknown }).id === "string"
          ? (row as { id: string }).id
          : undefined;
      recordSkip(
        "usage",
        index,
        "invalid_usage_record",
        formatZodIssues(parsed.error.issues),
        rawId,
        preview
      );
      return;
    }

    const id = parsed.data.id;
    if (seenIds.has(id)) {
      recordSkip(
        "usage",
        index,
        "duplicate_source_usage_id",
        `Usage id ${id} appears earlier in the source`,
        id,
        preview
      );
      return;
    }
    seenIds.add(id);

    if (snapshot.usageIds.has(id)) {
      recordSkip(
        "usage",
        index,
        "existing_target_usage_id",
        `Usage id ${id} already exists in the target`,
        id,
        preview
      );
      return;
    }

    preview.importable += 1;
    preview.byReason.importable += 1;
    importableRecords.push(parsed.data);
  });

  return { importableRecords, preview };
}

function classifyPaymentRows(rows: unknown[], snapshot: TargetSnapshot): TableClassification {
  const preview: LegacyMigrationPreviewTable = {
    total: rows.length,
    importable: 0,
    skipped: 0,
    duplicate: 0,
    invalid: 0,
    byReason: emptyReasonCounts(),
    examples: [],
    examplesTruncated: false
  };
  const importableRecords: unknown[] = [];
  const seenIds = new Set<string>();
  const seenTransactionHashes = new Set<string>();

  rows.forEach((row, index) => {
    const parsed = paymentAttemptSchema.safeParse(row);
    if (!parsed.success) {
      const rawId =
        row &&
        typeof row === "object" &&
        "id" in row &&
        typeof (row as { id: unknown }).id === "string"
          ? (row as { id: string }).id
          : undefined;
      recordSkip(
        "payments",
        index,
        "invalid_payment_record",
        formatZodIssues(parsed.error.issues),
        rawId,
        preview
      );
      return;
    }

    const id = parsed.data.id;
    if (seenIds.has(id)) {
      recordSkip(
        "payments",
        index,
        "duplicate_source_payment_id",
        `Payment id ${id} appears earlier in the source`,
        id,
        preview
      );
      return;
    }
    seenIds.add(id);

    if (snapshot.paymentIds.has(id)) {
      recordSkip(
        "payments",
        index,
        "existing_target_payment_id",
        `Payment id ${id} already exists in the target`,
        id,
        preview
      );
      return;
    }

    const transactionHash = parsed.data.transactionHash?.trim();
    if (transactionHash) {
      if (seenTransactionHashes.has(transactionHash)) {
        recordSkip(
          "payments",
          index,
          "duplicate_source_transaction_hash",
          `Transaction hash ${transactionHash} appears earlier in the source`,
          id,
          preview
        );
        return;
      }
      seenTransactionHashes.add(transactionHash);

      if (snapshot.transactionHashes.has(transactionHash)) {
        recordSkip(
          "payments",
          index,
          "existing_target_transaction_hash",
          `Transaction hash ${transactionHash} already exists in the target`,
          id,
          preview
        );
        return;
      }
    }

    preview.importable += 1;
    preview.byReason.importable += 1;
    importableRecords.push(parsed.data);
  });

  return { importableRecords, preview };
}

interface Classification {
  snapshot: TargetSnapshot;
  usage: TableClassification;
  payments: TableClassification;
}

function classifyLegacyDb(raw: LegacyDbRaw, targetPath: string): Classification {
  const snapshot = readTargetSnapshot(targetPath);
  return {
    snapshot,
    usage: classifyUsageRows(raw.usage, snapshot),
    payments: classifyPaymentRows(raw.payments, snapshot)
  };
}

function buildPreview(
  sourcePath: string,
  targetPath: string,
  raw: LegacyDbRaw,
  classification: Classification
): LegacyMigrationPreview {
  const { usage, payments, snapshot } = classification;

  return {
    dryRun: true,
    sourcePath,
    targetPath,
    targetExists: snapshot.present,
    usage: usage.preview,
    payments: payments.preview,
    totals: {
      total: raw.usage.length + raw.payments.length,
      importable: usage.preview.importable + payments.preview.importable,
      skipped: usage.preview.skipped + payments.preview.skipped,
      duplicate: usage.preview.duplicate + payments.preview.duplicate,
      invalid: usage.preview.invalid + payments.preview.invalid
    },
    examplesLimit: MAX_MIGRATION_PREVIEW_EXAMPLES
  };
}

/**
 * Preview a legacy db.json migration against a read-only target snapshot.
 * Never creates or modifies the source or target files.
 */
export function previewLegacyJsonMigration(options: {
  sourcePath: string;
  targetPath: string;
}): LegacyMigrationPreview {
  const raw = readLegacyDbRaw(options.sourcePath);
  const classification = classifyLegacyDb(raw, options.targetPath);
  return buildPreview(options.sourcePath, options.targetPath, raw, classification);
}

function insertRecords(
  database: Database.Database,
  usage: UsageEvent[],
  payments: PaymentAttempt[]
): Pick<
  JsonMigrationResult,
  "usageInserted" | "usageSkipped" | "paymentsInserted" | "paymentsSkipped"
> {
  const insertUsage = database.prepare(INSERT_USAGE);
  const insertPayment = database.prepare(INSERT_PAYMENT);

  let usageInserted = 0;
  let paymentsInserted = 0;

  for (const event of usage) {
    const result = insertUsage.run(usageEventToRow(event));
    if (result.changes === 1) {
      usageInserted += 1;
    }
  }

  for (const payment of payments) {
    const result = insertPayment.run(paymentAttemptToRow(payment));
    if (result.changes === 1) {
      paymentsInserted += 1;
    }
  }

  return {
    usageInserted,
    usageSkipped: usage.length - usageInserted,
    paymentsInserted,
    paymentsSkipped: payments.length - paymentsInserted
  };
}

export function migrateLegacyJsonToSqlite(options: JsonMigrationOptions): JsonMigrationResult {
  const raw = readLegacyDbRaw(options.sourcePath);
  const classification = classifyLegacyDb(raw, options.targetPath);

  if (options.dryRun) {
    const preview = buildPreview(options.sourcePath, options.targetPath, raw, classification);
    return {
      sourcePath: options.sourcePath,
      targetPath: options.targetPath,
      usageTotal: raw.usage.length,
      usageInserted: preview.usage.importable,
      usageSkipped: preview.usage.skipped,
      paymentsTotal: raw.payments.length,
      paymentsInserted: preview.payments.importable,
      paymentsSkipped: preview.payments.skipped,
      dryRun: true,
      preview
    };
  }

  const usage = classification.usage.importableRecords as UsageEvent[];
  const payments = classification.payments.importableRecords as PaymentAttempt[];

  try {
    const inserted = runInAnalyticsTransaction(options.targetPath, (database) =>
      insertRecords(database, usage, payments)
    );

    let archivedPath: string | undefined;
    if (options.archiveSource) {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      archivedPath = `${options.sourcePath}.migrated.${timestamp}`;
      fs.renameSync(options.sourcePath, archivedPath);
    }

    return {
      sourcePath: options.sourcePath,
      targetPath: options.targetPath,
      usageTotal: raw.usage.length,
      usageInserted: inserted.usageInserted,
      usageSkipped: raw.usage.length - inserted.usageInserted,
      paymentsTotal: raw.payments.length,
      paymentsInserted: inserted.paymentsInserted,
      paymentsSkipped: raw.payments.length - inserted.paymentsInserted,
      dryRun: false,
      archivedPath
    };
  } finally {
    closeAnalyticsDb();
  }
}

export function assertTargetDbIsEmpty(targetPath: string): void {
  if (!fs.existsSync(targetPath)) {
    return;
  }

  const database = getAnalyticsDb(targetPath);
  const usageCount = (
    database.prepare(`SELECT COUNT(*) AS count FROM usage_events`).get() as { count: number }
  ).count;
  const paymentCount = (
    database.prepare(`SELECT COUNT(*) AS count FROM payment_attempts`).get() as { count: number }
  ).count;

  closeAnalyticsDb();

  if (usageCount > 0 || paymentCount > 0) {
    throw new Error(
      `Target analytics database is not empty (${usageCount} usage, ${paymentCount} payments). ` +
        "Use --force to merge records or choose a different ANALYTICS_DB_PATH."
    );
  }
}

function formatPreviewTable(name: string, table: LegacyMigrationPreviewTable): string[] {
  const lines = [
    `${name}: ${table.importable}/${table.total} importable, ${table.skipped} skipped ` +
      `(${table.duplicate} duplicate, ${table.invalid} invalid)`
  ];

  const reasons = LEGACY_IMPORT_REASON_CODES.filter(
    (code) => code !== "importable" && table.byReason[code] > 0
  );
  if (reasons.length > 0) {
    lines.push(`  reasons: ${reasons.map((code) => `${code}=${table.byReason[code]}`).join(", ")}`);
  }
  for (const example of table.examples) {
    const idPart = example.id ? ` id=${example.id}` : "";
    lines.push(`  example[${example.index}]${idPart} ${example.reasonCode}: ${example.detail}`);
  }
  if (table.examplesTruncated) {
    lines.push(`  examples truncated at ${MAX_MIGRATION_PREVIEW_EXAMPLES}`);
  }

  return lines;
}

export function formatMigrationResult(result: JsonMigrationResult): string {
  const lines = [
    result.dryRun ? "Dry run — no changes written." : "Migration complete.",
    `Source: ${result.sourcePath}`,
    `Target: ${result.targetPath}`
  ];

  if (result.preview) {
    lines.push(
      `Target snapshot: ${result.preview.targetExists ? "existing database (read-only)" : "absent (not created)"}`
    );
    lines.push(...formatPreviewTable("Usage", result.preview.usage));
    lines.push(...formatPreviewTable("Payments", result.preview.payments));
    lines.push(
      `Totals: ${result.preview.totals.importable} importable, ${result.preview.totals.skipped} skipped ` +
        `(${result.preview.totals.duplicate} duplicate, ${result.preview.totals.invalid} invalid)`
    );
  } else {
    lines.push(
      `Usage: ${result.usageInserted}/${result.usageTotal} inserted (${result.usageSkipped} skipped)`
    );
    lines.push(
      `Payments: ${result.paymentsInserted}/${result.paymentsTotal} inserted (${result.paymentsSkipped} skipped)`
    );
  }

  if (result.archivedPath) {
    lines.push(`Archived source: ${result.archivedPath}`);
  }

  return lines.join("\n");
}
