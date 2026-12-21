import fs from "node:fs";
import Database from "better-sqlite3";
import { MIGRATIONS } from "./migrations.js";

export const EXPECTED_TABLES = [
  "schema_migrations",
  "usage_events",
  "payment_attempts",
  "idempotency_keys"
] as const;

export type MigrationInspectionStatus =
  "current" | "missing" | "fresh" | "pending" | "unsupported-newer" | "inconsistent" | "unreadable";

export interface MigrationInspection {
  status: MigrationInspectionStatus;
  exitCode: number;
  supportedVersions: number[];
  observedVersions: number[];
  pendingVersions: number[];
  unsupportedVersions: number[];
  presentTables: string[];
  missingTables: string[];
  remediation: string[];
}

const EXIT_CODES: Record<MigrationInspectionStatus, number> = {
  current: 0,
  missing: 2,
  fresh: 3,
  pending: 3,
  "unsupported-newer": 4,
  inconsistent: 5,
  unreadable: 5
};

function result(
  status: MigrationInspectionStatus,
  supportedVersions: number[],
  observedVersions: number[],
  presentTables: string[],
  remediation: string[]
): MigrationInspection {
  const observed = new Set(observedVersions);
  return {
    status,
    exitCode: EXIT_CODES[status],
    supportedVersions,
    observedVersions,
    pendingVersions: supportedVersions.filter((version) => !observed.has(version)),
    unsupportedVersions: observedVersions.filter((version) => !supportedVersions.includes(version)),
    presentTables,
    missingTables: EXPECTED_TABLES.filter((table) => !presentTables.includes(table)),
    remediation
  };
}

/** Inspect migration state without creating, migrating, or modifying the file. */
export function inspectMigrationState(
  dbPath: string,
  migrations: readonly { version: number }[] = MIGRATIONS
): MigrationInspection {
  const supportedVersions = migrations.map((migration) => migration.version).sort((a, b) => a - b);
  if (!fs.existsSync(dbPath)) {
    return result(
      "missing",
      supportedVersions,
      [],
      [],
      [
        "Confirm the database path is correct.",
        "Restore a backup to that path, or start the API once to create and migrate a new database."
      ]
    );
  }

  let database: Database.Database | undefined;
  try {
    database = new Database(dbPath, { readonly: true, fileMustExist: true });
    const tables = (
      database
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
        .all() as { name: string }[]
    ).map((row) => row.name);
    const presentTables = EXPECTED_TABLES.filter((table) => tables.includes(table));

    if (tables.length === 0) {
      return result(
        "fresh",
        supportedVersions,
        [],
        [],
        [
          "This is an empty database; no migrations have run.",
          "Start the API to apply the supported migration sequence, or restore a backup instead."
        ]
      );
    }
    if (!tables.includes("schema_migrations")) {
      return result("inconsistent", supportedVersions, [], presentTables, [
        "The schema_migrations table is missing, so applied versions cannot be verified.",
        "Restore a known-good backup; do not run migrations against this file until it is understood."
      ]);
    }

    const rows = database
      .prepare(`SELECT version FROM schema_migrations ORDER BY version`)
      .all() as { version: unknown }[];
    const observedVersions = rows.map((row) => row.version);
    if (
      observedVersions.some(
        (version) => typeof version !== "number" || !Number.isSafeInteger(version) || version < 1
      )
    ) {
      return result("inconsistent", supportedVersions, [], presentTables, [
        "schema_migrations contains a non-integer or invalid version.",
        "Restore a known-good backup; do not edit migration records by hand."
      ]);
    }
    const observed = observedVersions as number[];
    const unsupported = observed.filter((version) => !supportedVersions.includes(version));
    if (unsupported.length > 0) {
      return result("unsupported-newer", supportedVersions, observed, presentTables, [
        `This database records unsupported migration version(s): ${unsupported.join(", ")}.`,
        "Upgrade Query402 to a release that supports those versions, or restore a backup taken before the upgrade."
      ]);
    }
    const missingTables = EXPECTED_TABLES.filter((table) => !presentTables.includes(table));
    if (observed.length > 0 && missingTables.length > 0) {
      return result("inconsistent", supportedVersions, observed, presentTables, [
        `Migration records exist but expected table(s) are missing: ${missingTables.join(", ")}.`,
        "Restore a known-good backup; running migrations may not repair a partially deleted schema."
      ]);
    }
    const pending = supportedVersions.filter((version) => !observed.includes(version));
    if (pending.length > 0) {
      return result("pending", supportedVersions, observed, presentTables, [
        `Pending migration version(s): ${pending.join(", ")}.`,
        "Back up the file, then start the API to apply pending migrations."
      ]);
    }
    return result("current", supportedVersions, observed, presentTables, [
      "No action needed; the database matches the supported migration sequence."
    ]);
  } catch {
    return result(
      "unreadable",
      supportedVersions,
      [],
      [],
      [
        "The file could not be read as a SQLite database.",
        "Check file permissions and that the path points to a database file, then restore a backup if it is corrupt."
      ]
    );
  } finally {
    database?.close();
  }
}

export function formatMigrationInspection(inspection: MigrationInspection): string {
  const lines = [
    `status: ${inspection.status}`,
    `supported versions: ${inspection.supportedVersions.join(", ") || "none"}`,
    `observed versions: ${inspection.observedVersions.join(", ") || "none"}`,
    `pending versions: ${inspection.pendingVersions.join(", ") || "none"}`,
    `unsupported versions: ${inspection.unsupportedVersions.join(", ") || "none"}`,
    `missing tables: ${inspection.missingTables.join(", ") || "none"}`,
    "remediation:",
    ...inspection.remediation.map((hint, index) => `  ${index + 1}. ${hint}`)
  ];
  return lines.join("\n");
}
