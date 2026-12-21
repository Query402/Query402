import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { verifyAnalyticsBackup } from "./backup-verify.js";
import { inspectMigrationState } from "./inspect.js";
import { MIGRATIONS } from "./migrations.js";
import { applyMigrations } from "./store.js";

describe("read-only database inspection and backup verification", () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      fs.rmSync(directory, { recursive: true, force: true });
  });
  function dbPath(name = "test.db"): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "query402-inspect-"));
    directories.push(directory);
    return path.join(directory, name);
  }
  function create(file: string, versions: number[]): void {
    const database = new Database(file);
    applyMigrations(
      database,
      MIGRATIONS.filter((migration) => versions.includes(migration.version))
    );
    database.close();
  }

  it("distinguishes missing, fresh, outdated, current and newer without writes", () => {
    const missing = dbPath("missing.db");
    expect(inspectMigrationState(missing)).toMatchObject({ status: "missing", exitCode: 2 });
    expect(fs.existsSync(missing)).toBe(false);

    const fresh = dbPath("fresh.db");
    new Database(fresh).close();
    const freshBefore = fs.readFileSync(fresh);
    expect(inspectMigrationState(fresh)).toMatchObject({ status: "fresh", exitCode: 3 });
    expect(fs.readFileSync(fresh).equals(freshBefore)).toBe(true);

    const outdated = dbPath("outdated.db");
    create(outdated, [1, 2]);
    const outdatedBefore = fs.readFileSync(outdated);
    expect(inspectMigrationState(outdated)).toMatchObject({
      status: "pending",
      pendingVersions: [3, 4],
      exitCode: 3
    });
    expect(fs.readFileSync(outdated).equals(outdatedBefore)).toBe(true);

    const current = dbPath("current.db");
    create(current, [1, 2, 3, 4]);
    expect(inspectMigrationState(current)).toMatchObject({ status: "current", exitCode: 0 });

    const newer = dbPath("newer.db");
    create(newer, [1, 2, 3, 4]);
    const database = new Database(newer);
    database.prepare(`INSERT INTO schema_migrations VALUES (99, '2026-01-01')`).run();
    database.close();
    expect(inspectMigrationState(newer)).toMatchObject({
      status: "unsupported-newer",
      unsupportedVersions: [99],
      exitCode: 4
    });
  });

  it("reports unreadable files", () => {
    const file = dbPath("bad.db");
    fs.writeFileSync(file, "not sqlite");
    expect(inspectMigrationState(file)).toMatchObject({ status: "unreadable", exitCode: 5 });
    expect(verifyAnalyticsBackup(file)).toMatchObject({ status: "unreadable", exitCode: 4 });
  });

  it("verifies current and empty backups with totals and time span, unchanged", () => {
    const file = dbPath("backup.db");
    create(file, [1, 2, 3, 4]);
    let verification = verifyAnalyticsBackup(file);
    expect(verification).toMatchObject({
      status: "ok",
      exitCode: 0,
      usageEvents: { rows: 0, earliestCreatedAt: null, latestCreatedAt: null }
    });

    const database = new Database(file);
    database
      .prepare(
        `INSERT INTO usage_events (id, mode, endpoint, provider_id, query_or_url, price_usd, network, payment_status, trace_id, created_at, latency_ms)
         VALUES ('u1','search','/x','search.basic','',0.01,'test','paid','t1','2026-01-01T00:00:00Z',10),
                ('u2','news','/y','news.fast','',0.015,'test','paid','t2','2026-01-02T00:00:00Z',20)`
      )
      .run();
    database
      .prepare(
        `INSERT INTO payment_attempts (id, endpoint, provider_id, amount_usd, network, pay_to_address, facilitator_url, status, created_at)
         VALUES ('p1','/x','search.basic',0.01,'test','addr','url','settled','2026-01-01T12:00:00Z')`
      )
      .run();
    database.close();
    const before = fs.readFileSync(file);
    verification = verifyAnalyticsBackup(file);
    expect(verification.usageEvents).toEqual({
      rows: 2,
      earliestCreatedAt: "2026-01-01T00:00:00Z",
      latestCreatedAt: "2026-01-02T00:00:00Z"
    });
    expect(verification.paymentAttempts?.rows).toBe(1);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it("distinguishes missing backup and missing tables", () => {
    expect(verifyAnalyticsBackup(dbPath("nope.db"))).toMatchObject({
      status: "missing",
      exitCode: 2
    });
    const file = dbPath("partial.db");
    const database = new Database(file);
    database.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT)`);
    database.close();
    expect(verifyAnalyticsBackup(file)).toMatchObject({
      status: "unsupported-schema",
      exitCode: 3,
      missingTables: ["usage_events", "payment_attempts", "idempotency_keys"]
    });
  });
});
