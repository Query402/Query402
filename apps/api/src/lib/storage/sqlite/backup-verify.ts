import fs from "node:fs";
import Database from "better-sqlite3";
import { EXPECTED_TABLES } from "./inspect.js";
import { MIGRATIONS } from "./migrations.js";

export type BackupVerificationStatus = "ok" | "missing" | "unsupported-schema" | "unreadable";

export interface TableSummary {
  rows: number;
  earliestCreatedAt: string | null;
  latestCreatedAt: string | null;
}

export interface BackupVerification {
  status: BackupVerificationStatus;
  exitCode: number;
  expectedVersion: number;
  observedVersion: number | null;
  missingTables: string[];
  usageEvents: TableSummary | null;
  paymentAttempts: TableSummary | null;
  detail: string;
}

const REQUIRED_COLUMNS: Record<string, string[]> = {
  usage_events: ["id", "created_at"],
  payment_attempts: ["id", "created_at"],
  idempotency_keys: ["key", "expires_at"],
  schema_migrations: ["version", "applied_at"]
};

function base(
  status: BackupVerificationStatus,
  exitCode: number,
  detail: string,
  extra: Partial<BackupVerification> = {}
): BackupVerification {
  return {
    status,
    exitCode,
    expectedVersion: MIGRATIONS.at(-1)?.version ?? 0,
    observedVersion: null,
    missingTables: [],
    usageEvents: null,
    paymentAttempts: null,
    detail,
    ...extra
  };
}

function summarize(
  database: Database.Database,
  table: "usage_events" | "payment_attempts"
): TableSummary {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS rows, MIN(created_at) AS earliest, MAX(created_at) AS latest FROM ${table}`
    )
    .get() as { rows: number; earliest: string | null; latest: string | null };
  return { rows: row.rows, earliestCreatedAt: row.earliest, latestCreatedAt: row.latest };
}

/** Verify an explicitly supplied analytics backup copy; never migrates or writes to it. */
export function verifyAnalyticsBackup(dbPath: string): BackupVerification {
  if (!fs.existsSync(dbPath)) {
    return base("missing", 2, "Backup file does not exist; check the supplied path.");
  }
  let database: Database.Database | undefined;
  try {
    database = new Database(dbPath, { readonly: true, fileMustExist: true });
    const integrity = database.pragma("quick_check", { simple: true }) as string;
    if (integrity !== "ok") {
      return base(
        "unreadable",
        4,
        "SQLite quick_check did not return ok; treat the copy as corrupt."
      );
    }
    const tables = (
      database
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .all() as { name: string }[]
    ).map((row) => row.name);
    const missingTables = EXPECTED_TABLES.filter((table) => !tables.includes(table));
    if (missingTables.length > 0) {
      return base(
        "unsupported-schema",
        3,
        `Missing required table(s): ${missingTables.join(", ")}.`,
        {
          missingTables
        }
      );
    }
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
      const present = (
        database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
      ).map((row) => row.name);
      const missingColumns = columns.filter((column) => !present.includes(column));
      if (missingColumns.length > 0) {
        return base(
          "unsupported-schema",
          3,
          `Table ${table} is missing required column(s): ${missingColumns.join(", ")}.`
        );
      }
    }
    const versionRow = database
      .prepare(`SELECT MAX(version) AS version FROM schema_migrations`)
      .get() as { version: number | null };
    const observedVersion = versionRow.version ?? 0;
    const expectedVersion = MIGRATIONS.at(-1)?.version ?? 0;
    if (observedVersion !== expectedVersion) {
      return base(
        "unsupported-schema",
        3,
        observedVersion < expectedVersion
          ? `Backup schema version ${observedVersion} is older than supported version ${expectedVersion}; restore only with a matching release or migrate a copy, never this input in place.`
          : `Backup schema version ${observedVersion} is newer than supported version ${expectedVersion}; upgrade Query402 before restoring.`,
        { observedVersion }
      );
    }
    return base("ok", 0, "Backup is readable and matches the supported analytics schema.", {
      observedVersion,
      usageEvents: summarize(database, "usage_events"),
      paymentAttempts: summarize(database, "payment_attempts")
    });
  } catch {
    return base("unreadable", 4, "Backup could not be read as a SQLite database.");
  } finally {
    database?.close();
  }
}

export function formatBackupVerification(verification: BackupVerification): string {
  const lines = [
    `status: ${verification.status}`,
    `schema version: observed ${verification.observedVersion ?? "unknown"}, expected ${verification.expectedVersion}`,
    verification.detail
  ];
  for (const [label, summary] of [
    ["usage_events", verification.usageEvents],
    ["payment_attempts", verification.paymentAttempts]
  ] as const) {
    if (summary) {
      lines.push(
        `${label}: ${summary.rows} row(s), time span ${summary.earliestCreatedAt ?? "none"} to ${summary.latestCreatedAt ?? "none"}`
      );
    }
  }
  return lines.join("\n");
}
