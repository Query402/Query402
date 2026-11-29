import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { migrateLegacyJsonToSqlite, parseLegacyDbJson } from "../migrate-json.js";
import { createSqliteStorageRepository } from "./repository.js";
import { closeAnalyticsDb, getAnalyticsDb, runInAnalyticsTransaction } from "./store.js";
import { MAX_PAYMENT_ATTEMPTS, MAX_USAGE_EVENTS } from "../constants.js";
import { paymentAttemptToRow, usageEventToRow } from "../serialization.js";
import {
  buildLegacyDbFixture,
  buildTestPaymentAttempt,
  buildTestUsageEvent,
  createTempAnalyticsDbPath,
  createTempJsonPath,
  resetAnalyticsStore
} from "../../../test/storage-test-helpers.js";

describe("SqliteStorageRepository", () => {
  let dbPath = createTempAnalyticsDbPath();

  afterEach(async () => {
    await resetAnalyticsStore(dbPath);
    dbPath = createTempAnalyticsDbPath();
  });

  it("starts empty on a new database file", async () => {
    const repository = createSqliteStorageRepository(dbPath);
    const summary = await repository.getAnalyticsSummary();

    expect(summary.totalQueries).toBe(0);
    expect(summary.totalSpendUsd).toBe(0);
    expect(fs.existsSync(dbPath)).toBe(true);
    repository.close();
  });

  it("persists records across repository restarts", async () => {
    const payment = buildTestPaymentAttempt({ id: "pay_restart_1" });
    const usage = buildTestUsageEvent({ id: "use_restart_1" });

    const writer = createSqliteStorageRepository(dbPath);
    await writer.persistPaymentAndUsage({ payment, usage });
    writer.close();

    const reader = createSqliteStorageRepository(dbPath);
    const usageEvents = await reader.getUsageEvents();
    const payments = await reader.getPaymentAttempts();

    expect(usageEvents).toHaveLength(1);
    expect(payments).toHaveLength(1);
    expect(usageEvents[0]?.id).toBe("use_restart_1");
    expect(payments[0]?.id).toBe("pay_restart_1");
    reader.close();
  });

  it("keeps all concurrent writes without losing records", async () => {
    const repository = createSqliteStorageRepository(dbPath);

    const writes = Array.from({ length: 50 }, (_, index) =>
      repository.persistPaymentAndUsage({
        payment: buildTestPaymentAttempt({ id: `pay_race_${index}` }),
        usage: buildTestUsageEvent({ id: `use_race_${index}` })
      })
    );

    await Promise.all(writes);

    expect(await repository.getUsageEvents()).toHaveLength(50);
    expect(await repository.getPaymentAttempts()).toHaveLength(50);
    repository.close();
  });

  it("rolls back failed atomic payment+usage transactions", () => {
    const payment = buildTestPaymentAttempt({ id: "pay_rollback_1" });
    const usage = buildTestUsageEvent({ id: "use_rollback_1" });

    expect(() =>
      runInAnalyticsTransaction(dbPath, (database) => {
        database
          .prepare(
            `
          INSERT INTO payment_attempts (
            id, endpoint, provider_id, amount_usd, network, payer_public_key,
            pay_to_address, facilitator_url, status, transaction_hash, error,
            created_at, sponsorship_grant_id, policy_decision, payment_source, sponsor_public_key
          ) VALUES (
            @id, @endpoint, @provider_id, @amount_usd, @network, @payer_public_key,
            @pay_to_address, @facilitator_url, @status, @transaction_hash, @error,
            @created_at, @sponsorship_grant_id, @policy_decision, @payment_source, @sponsor_public_key
          )
        `
          )
          .run(paymentAttemptToRow(payment));
        database
          .prepare(
            `
          INSERT INTO usage_events (
            id, mode, endpoint, provider_id, query_or_url, price_usd, network,
            payment_status, payment_tx_hash, facilitator_url, payer_public_key,
            trace_id, created_at, latency_ms, sponsorship_grant_id, policy_decision,
            payment_source, sponsor_public_key
          ) VALUES (
            @id, @mode, @endpoint, @provider_id, @query_or_url, @price_usd, @network,
            @payment_status, @payment_tx_hash, @facilitator_url, @payer_public_key,
            @trace_id, @created_at, @latency_ms, @sponsorship_grant_id, @policy_decision,
            @payment_source, @sponsor_public_key
          )
        `
          )
          .run(usageEventToRow(usage));
        throw new Error("forced rollback");
      })
    ).toThrow("forced rollback");

    const database = getAnalyticsDb(dbPath);
    const usageCount = (
      database.prepare(`SELECT COUNT(*) AS count FROM usage_events`).get() as { count: number }
    ).count;
    const paymentCount = (
      database.prepare(`SELECT COUNT(*) AS count FROM payment_attempts`).get() as { count: number }
    ).count;

    expect(usageCount).toBe(0);
    expect(paymentCount).toBe(0);
    closeAnalyticsDb();
  });

  it("enforces unique payment transaction hashes", async () => {
    const repository = createSqliteStorageRepository(dbPath);
    const sharedHash = "tx_unique_hash_1";

    await repository.persistPaymentAndUsage({
      payment: buildTestPaymentAttempt({ id: "pay_unique_1", transactionHash: sharedHash }),
      usage: buildTestUsageEvent({ id: "use_unique_1" })
    });

    await expect(
      repository.persistPaymentAndUsage({
        payment: buildTestPaymentAttempt({ id: "pay_unique_2", transactionHash: sharedHash }),
        usage: buildTestUsageEvent({ id: "use_unique_2" })
      })
    ).rejects.toThrow();

    expect(await repository.getPaymentAttempts()).toHaveLength(1);
    expect(await repository.getUsageEvents()).toHaveLength(1);
    repository.close();
  });

  it("filters usage and payments to the requested date interval", async () => {
    const repository = createSqliteStorageRepository(dbPath);

    const entries = [
      { suffix: "before", createdAt: "2024-01-01T00:00:00.000Z" },
      { suffix: "in_range", createdAt: "2024-01-02T12:00:00.000Z" },
      { suffix: "after", createdAt: "2024-01-05T00:00:00.000Z" }
    ];

    for (const entry of entries) {
      await repository.persistPaymentAndUsage({
        payment: buildTestPaymentAttempt({
          id: `pay_${entry.suffix}`,
          createdAt: entry.createdAt
        }),
        usage: buildTestUsageEvent({ id: `use_${entry.suffix}`, createdAt: entry.createdAt })
      });
    }

    const range = {
      startDate: new Date("2024-01-02T00:00:00.000Z"),
      endDate: new Date("2024-01-03T23:59:59.999Z")
    };

    const usage = await repository.getUsageEvents(range);
    const payments = await repository.getPaymentAttempts(range);
    const summary = await repository.getAnalyticsSummary(range);

    expect(usage.map((event) => event.id)).toEqual(["use_in_range"]);
    expect(payments.map((payment) => payment.id)).toEqual(["pay_in_range"]);
    expect(summary.totalQueries).toBe(1);
    expect(summary.recentTransactions.map((payment) => payment.id)).toEqual(["pay_in_range"]);
    repository.close();
  });

  it("trims usage and payment history to configured bounds", async () => {
    const repository = createSqliteStorageRepository(dbPath);

    for (let index = 0; index < MAX_USAGE_EVENTS + 3; index += 1) {
      await repository.saveUsageEvent(buildTestUsageEvent({ id: `use_trim_${index}` }));
    }

    for (let index = 0; index < MAX_PAYMENT_ATTEMPTS + 3; index += 1) {
      await repository.savePaymentAttempt(buildTestPaymentAttempt({ id: `pay_trim_${index}` }));
    }

    expect(await repository.getUsageEvents()).toHaveLength(MAX_USAGE_EVENTS);
    expect(await repository.getPaymentAttempts()).toHaveLength(MAX_PAYMENT_ATTEMPTS);
    repository.close();
  });
});

describe("legacy db.json migration", () => {
  let sourcePath = createTempJsonPath();
  let targetPath = createTempAnalyticsDbPath();

  afterEach(async () => {
    if (fs.existsSync(sourcePath)) {
      fs.rmSync(sourcePath, { force: true });
    }

    for (const archived of fs
      .readdirSync("/tmp")
      .filter((name) => name.startsWith("query402-legacy-"))) {
      fs.rmSync(`/tmp/${archived}`, { force: true });
    }

    await resetAnalyticsStore(targetPath);
    sourcePath = createTempJsonPath();
    targetPath = createTempAnalyticsDbPath();
  });

  it("parses and migrates the legacy db.json fixture shape", async () => {
    const fixture = buildLegacyDbFixture();
    fs.writeFileSync(sourcePath, JSON.stringify(fixture, null, 2));

    const parsed = parseLegacyDbJson(JSON.stringify(fixture));
    expect(parsed.usage).toHaveLength(1);
    expect(parsed.payments).toHaveLength(1);

    const result = migrateLegacyJsonToSqlite({ sourcePath, targetPath });
    expect(result.usageInserted).toBe(1);
    expect(result.paymentsInserted).toBe(1);

    const repository = createSqliteStorageRepository(targetPath);
    expect(await repository.getUsageEvents()).toHaveLength(1);
    expect(await repository.getPaymentAttempts()).toHaveLength(1);
    repository.close();
  });

  it("skips duplicate ids when merging migrated records", () => {
    const fixture = buildLegacyDbFixture();
    fs.writeFileSync(sourcePath, JSON.stringify(fixture, null, 2));

    const first = migrateLegacyJsonToSqlite({ sourcePath, targetPath });
    const second = migrateLegacyJsonToSqlite({ sourcePath, targetPath });

    expect(first.usageInserted).toBe(1);
    expect(second.usageInserted).toBe(0);
    expect(second.usageSkipped).toBe(1);
    expect(second.paymentsSkipped).toBe(1);
  });
});
