import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_MIGRATION_PREVIEW_EXAMPLES,
  migrateLegacyJsonToSqlite,
  previewLegacyJsonMigration
} from "./migrate-json.js";
import { createSqliteStorageRepository } from "./sqlite/repository.js";
import {
  buildLegacyDbFixture,
  buildTestPaymentAttempt,
  buildTestUsageEvent,
  createTempAnalyticsDbPath,
  createTempJsonPath,
  resetAnalyticsStore
} from "../../test/storage-test-helpers.js";

function minimalUsage(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    mode: "search",
    endpoint: "/x402/search",
    providerId: "search.basic",
    queryOrUrl: "legacy query",
    priceUsd: 0.01,
    network: "stellar:testnet",
    paymentStatus: "settled",
    traceId: `trace_${id}`,
    createdAt: "2026-12-21T12:00:00.000Z",
    latencyMs: 100,
    ...overrides
  };
}

function minimalPayment(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    endpoint: "/x402/search",
    providerId: "search.basic",
    amountUsd: 0.01,
    network: "stellar:testnet",
    payToAddress: `G${"C".repeat(55)}`,
    facilitatorUrl: "https://channels.openzeppelin.com/x402/testnet",
    status: "settled",
    transactionHash: `tx_${id}`,
    createdAt: "2026-12-21T12:00:00.000Z",
    ...overrides
  };
}

describe("legacy migration preview", () => {
  let sourcePath = createTempJsonPath();
  let targetPath = createTempAnalyticsDbPath();

  afterEach(async () => {
    if (fs.existsSync(sourcePath)) {
      fs.rmSync(sourcePath, { force: true });
    }
    await resetAnalyticsStore(targetPath);
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, { force: true });
    }
    sourcePath = createTempJsonPath();
    targetPath = createTempAnalyticsDbPath();
  });

  it("handles an absent target without creating it and leaves files unchanged", () => {
    const fixture = buildLegacyDbFixture();
    fs.writeFileSync(sourcePath, JSON.stringify(fixture, null, 2));
    const sourceBefore = fs.readFileSync(sourcePath);
    const sourceStatBefore = fs.statSync(sourcePath).mtimeMs;

    const preview = previewLegacyJsonMigration({ sourcePath, targetPath });

    expect(preview.targetExists).toBe(false);
    expect(preview.usage.importable).toBe(1);
    expect(preview.payments.importable).toBe(1);
    expect(fs.existsSync(targetPath)).toBe(false);
    expect(fs.readFileSync(sourcePath)).toEqual(sourceBefore);
    expect(fs.statSync(sourcePath).mtimeMs).toBe(sourceStatBefore);
  });

  it("classifies malformed records, source duplicates and missing optional fields", () => {
    const fixture = buildLegacyDbFixture();
    const payload = {
      usage: [
        fixture.usage[0],
        minimalUsage("use_missing_optional"), // missing optional fields is importable
        minimalUsage("use_missing_required", { endpoint: undefined }), // invalid
        minimalUsage("use_legacy_1"), // duplicate source id
        "not-an-object"
      ],
      payments: [
        fixture.payments[0],
        minimalPayment("pay_missing_optional", { transactionHash: undefined }),
        minimalPayment("pay_bad", { amountUsd: "not-a-number" }),
        minimalPayment("pay_legacy_1"), // duplicate source id
        minimalPayment("pay_dup_tx", { transactionHash: "tx_legacy_1" }) // duplicate source tx hash
      ]
    };
    fs.writeFileSync(sourcePath, JSON.stringify(payload));

    const preview = previewLegacyJsonMigration({ sourcePath, targetPath });

    expect(preview.usage.total).toBe(5);
    expect(preview.usage.importable).toBe(2);
    expect(preview.usage.invalid).toBe(2);
    expect(preview.usage.duplicate).toBe(1);
    expect(preview.usage.byReason).toMatchObject({
      importable: 2,
      invalid_usage_record: 2,
      duplicate_source_usage_id: 1
    });

    expect(preview.payments.total).toBe(5);
    expect(preview.payments.importable).toBe(2);
    expect(preview.payments.invalid).toBe(1);
    expect(preview.payments.duplicate).toBe(2);
    expect(preview.payments.byReason).toMatchObject({
      importable: 2,
      invalid_payment_record: 1,
      duplicate_source_payment_id: 1,
      duplicate_source_transaction_hash: 1
    });

    expect(preview.totals).toEqual({
      total: 10,
      importable: 4,
      skipped: 6,
      duplicate: 3,
      invalid: 3
    });

    const codes = [
      ...preview.usage.examples.map((example) => example.reasonCode),
      ...preview.payments.examples.map((example) => example.reasonCode)
    ];
    expect(codes).toContain("invalid_usage_record");
    expect(codes).toContain("duplicate_source_usage_id");
    expect(codes).toContain("invalid_payment_record");
    expect(codes).toContain("duplicate_source_transaction_hash");
  });

  it("checks duplicates against an existing target read-only without changing it", async () => {
    const repository = createSqliteStorageRepository(targetPath);
    await repository.saveUsageEvent(buildTestUsageEvent({ id: "use_existing" }));
    await repository.savePaymentAttempt(
      buildTestPaymentAttempt({ id: "pay_existing", transactionHash: "tx_existing" })
    );
    repository.close();

    const targetBefore = fs.readFileSync(targetPath);
    fs.writeFileSync(
      sourcePath,
      JSON.stringify({
        usage: [
          minimalUsage("use_existing"),
          minimalUsage("use_new"),
          minimalUsage("use_new") // duplicate source id
        ],
        payments: [
          minimalPayment("pay_existing", { transactionHash: "tx_new_a" }),
          minimalPayment("pay_new", { transactionHash: "tx_existing" }),
          minimalPayment("pay_ok", { transactionHash: "tx_ok" })
        ]
      })
    );

    const preview = previewLegacyJsonMigration({ sourcePath, targetPath });

    expect(preview.targetExists).toBe(true);
    expect(preview.usage.byReason).toMatchObject({
      importable: 1,
      existing_target_usage_id: 1,
      duplicate_source_usage_id: 1
    });
    expect(preview.payments.byReason).toMatchObject({
      importable: 1,
      existing_target_payment_id: 1,
      existing_target_transaction_hash: 1
    });
    expect(fs.readFileSync(targetPath)).toEqual(targetBefore);
  });

  it("bounds example output", () => {
    fs.writeFileSync(
      sourcePath,
      JSON.stringify({
        usage: Array.from({ length: MAX_MIGRATION_PREVIEW_EXAMPLES + 10 }, (_, index) => ({
          id: `use_bad_${index}`
        })),
        payments: []
      })
    );

    const preview = previewLegacyJsonMigration({ sourcePath, targetPath });

    expect(preview.usage.invalid).toBe(MAX_MIGRATION_PREVIEW_EXAMPLES + 10);
    expect(preview.usage.examples).toHaveLength(MAX_MIGRATION_PREVIEW_EXAMPLES);
    expect(preview.usage.examplesTruncated).toBe(true);
  });

  it("preview totals match an actual import into a disposable database", async () => {
    const fixture = buildLegacyDbFixture();
    fs.writeFileSync(
      sourcePath,
      JSON.stringify({
        usage: [
          fixture.usage[0],
          minimalUsage("use_new", { paymentId: "pay_new" }),
          minimalUsage("use_new"),
          { id: "use_invalid" }
        ],
        payments: [
          fixture.payments[0],
          minimalPayment("pay_new", { transactionHash: "tx_new" }),
          minimalPayment("pay_dup_tx", { transactionHash: "tx_legacy_1" }),
          { id: "pay_invalid" }
        ]
      })
    );

    const preview = previewLegacyJsonMigration({ sourcePath, targetPath });
    expect(fs.existsSync(targetPath)).toBe(false);

    const result = migrateLegacyJsonToSqlite({ sourcePath, targetPath });

    expect(result.usageInserted).toBe(preview.usage.importable);
    expect(result.paymentsInserted).toBe(preview.payments.importable);
    expect(result.usageSkipped).toBe(preview.usage.skipped);
    expect(result.paymentsSkipped).toBe(preview.payments.skipped);
    expect(preview.usage.importable).toBe(2);
    expect(preview.payments.importable).toBe(2);

    const repository = createSqliteStorageRepository(targetPath);
    const usage = await repository.getUsageEvents();
    expect(usage).toHaveLength(preview.usage.importable);
    expect(usage.find((row) => row.id === "use_new")?.paymentId).toBe("pay_new");
    expect(await repository.getPaymentAttempts()).toHaveLength(preview.payments.importable);
    repository.close();

    const afterPreview = previewLegacyJsonMigration({ sourcePath, targetPath });
    expect(afterPreview.targetExists).toBe(true);
    expect(afterPreview.totals.importable).toBe(0);
    expect(afterPreview.usage.byReason.importable).toBe(0);
    expect(afterPreview.payments.byReason.importable).toBe(0);
  });

  it("rejects malformed top-level documents", () => {
    fs.writeFileSync(sourcePath, JSON.stringify({ usage: "not-an-array", payments: [] }));

    expect(() => previewLegacyJsonMigration({ sourcePath, targetPath })).toThrow(
      /Invalid legacy db\.json shape/
    );
    expect(fs.existsSync(targetPath)).toBe(false);
  });
});
