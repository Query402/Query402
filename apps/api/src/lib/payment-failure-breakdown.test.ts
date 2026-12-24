import { afterEach, describe, expect, it } from "vitest";
import type { PaymentAttempt } from "@query402/shared";
import {
  DEFAULT_FAILURE_WINDOW_HOURS,
  FAILURE_SAMPLE_LIMIT,
  LOW_SAMPLE_THRESHOLD,
  buildPaymentFailureBreakdown,
  failureWindow
} from "./payment-failure-breakdown.js";
import { createInMemoryStorageRepository } from "./storage/memory.js";
import { createSqliteStorageRepository } from "./storage/sqlite/repository.js";
import type { StorageRepository } from "./storage/types.js";
import {
  buildTestPaymentAttempt,
  createTempAnalyticsDbPath,
  resetAnalyticsStore
} from "../test/storage-test-helpers.js";

const NOW = new Date("2026-07-10T12:00:00.000Z");
const WINDOW = failureWindow(24, NOW);

let counter = 0;
function attempt(overrides: Partial<PaymentAttempt> = {}): PaymentAttempt {
  counter += 1;
  return buildTestPaymentAttempt({
    id: `pay_${String(counter).padStart(4, "0")}`,
    createdAt: "2026-07-10T06:00:00.000Z",
    paymentSource: "wallet",
    ...overrides
  });
}

function failed(overrides: Partial<PaymentAttempt> = {}): PaymentAttempt {
  return attempt({ status: "failed", ...overrides });
}

function group(
  breakdown: ReturnType<typeof buildPaymentFailureBreakdown>,
  provider: string,
  source: string,
  section: "live" | "demo" = "live"
) {
  return breakdown[section].groups.find((g) => g.provider === provider && g.source === source);
}

describe("failureWindow", () => {
  it("ends at now and starts the given hours earlier", () => {
    expect(failureWindow(24, NOW)).toEqual({
      since: "2026-07-09T12:00:00.000Z",
      until: "2026-07-10T12:00:00.000Z"
    });
    expect(failureWindow(1, NOW).since).toBe("2026-07-10T11:00:00.000Z");
    expect(DEFAULT_FAILURE_WINDOW_HOURS).toBe(24);
  });
});

describe("buildPaymentFailureBreakdown", () => {
  it("is an empty, explicit result for an empty interval: null rates, no groups, not truncated", () => {
    const result = buildPaymentFailureBreakdown([], WINDOW);

    expect(result.window).toEqual(WINDOW);
    expect(result.truncated).toBe(false);
    expect(result.sampleLimit).toBe(FAILURE_SAMPLE_LIMIT);
    expect(result.live).toEqual({ attempts: 0, failures: 0, failureRate: null, groups: [] });
    expect(result.demo).toEqual({ attempts: 0, failures: 0, failureRate: null, groups: [] });
  });

  it("reports sample size and failure rate per provider and source", () => {
    const attempts = [
      attempt(),
      attempt(),
      failed({ errorCode: "payment_failed" }),
      attempt({ providerId: "news.fast" }),
      failed({ providerId: "news.fast", errorCode: "provider_error" }),
      failed({ providerId: "news.fast", errorCode: "provider_error" }),
      attempt({ providerId: "news.fast", paymentSource: "sponsored" })
    ];
    const result = buildPaymentFailureBreakdown(attempts, WINDOW);

    expect(group(result, "search.basic", "wallet")).toMatchObject({
      attempts: 3,
      failures: 1,
      failureRate: 0.3333
    });
    expect(group(result, "news.fast", "wallet")).toMatchObject({
      attempts: 3,
      failures: 2,
      failureRate: 0.6667
    });
    expect(group(result, "news.fast", "sponsored")).toMatchObject({
      attempts: 1,
      failures: 0,
      failureRate: 0
    });
    expect(result.live).toMatchObject({ attempts: 7, failures: 3, failureRate: 0.4286 });
  });

  it("counts verified and settled attempts as successes, not failures", () => {
    const result = buildPaymentFailureBreakdown(
      [attempt({ status: "verified" }), attempt({ status: "settled" }), failed()],
      WINDOW
    );
    expect(result.live).toMatchObject({ attempts: 3, failures: 1 });
  });

  describe("error codes", () => {
    it("counts each known code and always reports every code, so none is missing", () => {
      const result = buildPaymentFailureBreakdown(
        [
          failed({ errorCode: "payment_failed" }),
          failed({ errorCode: "payment_failed" }),
          failed({ errorCode: "rate_limited" })
        ],
        WINDOW
      );
      const codes = group(result, "search.basic", "wallet")!.errorCodes;

      expect(codes).toMatchObject({ payment_failed: 2, rate_limited: 1, unknown: 0 });
      expect(Object.keys(codes).sort()).toEqual(
        [
          "internal_error",
          "payment_failed",
          "payment_invalid",
          "payment_required",
          "provider_error",
          "rate_limited",
          "unauthorized",
          "unknown",
          "validation_error"
        ].sort()
      );
    });

    it("puts a missing code and a code this build does not know into the explicit unknown bucket", () => {
      const result = buildPaymentFailureBreakdown(
        [
          failed(),
          failed({ errorCode: undefined }),
          failed({ errorCode: "facilitator_exploded" as never }),
          failed({ errorCode: "" as never }),
          failed({ errorCode: "payment_failed" })
        ],
        WINDOW
      );
      const codes = group(result, "search.basic", "wallet")!.errorCodes;

      expect(codes.unknown).toBe(4);
      expect(codes.payment_failed).toBe(1);
      expect(Object.values(codes).reduce((a, b) => a + b, 0)).toBe(5);
    });

    it("only counts codes for failed attempts", () => {
      const result = buildPaymentFailureBreakdown(
        [attempt({ errorCode: "payment_failed" })],
        WINDOW
      );
      expect(group(result, "search.basic", "wallet")!.errorCodes.payment_failed).toBe(0);
    });

    it("never reads or outputs the free-text error, facilitator result, payer key or hash", () => {
      const secret = "SECRET-FACILITATOR-TEXT";
      const result = buildPaymentFailureBreakdown(
        [
          failed({
            error: secret,
            facilitatorResult: { detail: secret },
            payerPublicKey: `G${"S".repeat(55)}`,
            transactionHash: "f".repeat(64),
            errorCode: "payment_failed"
          })
        ],
        WINDOW
      );
      const text = JSON.stringify(result);

      expect(text).not.toContain(secret);
      expect(text).not.toContain("SSSSSS");
      expect(text).not.toContain("ffffffff");
      expect(group(result, "search.basic", "wallet")!.errorCodes.payment_failed).toBe(1);
    });
  });

  describe("payment sources", () => {
    it("groups attempts saved before paymentSource existed under legacy", () => {
      const result = buildPaymentFailureBreakdown(
        [attempt({ paymentSource: undefined }), failed({ paymentSource: undefined }), attempt()],
        WINDOW
      );
      expect(group(result, "search.basic", "legacy")).toMatchObject({ attempts: 2, failures: 1 });
      expect(group(result, "search.basic", "wallet")).toMatchObject({ attempts: 1, failures: 0 });
    });

    it("treats an unrecognised source as legacy rather than echoing it", () => {
      const result = buildPaymentFailureBreakdown(
        [failed({ paymentSource: "<script>" as never })],
        WINDOW
      );
      expect(result.live.groups.map((g) => g.source)).toEqual(["legacy"]);
      expect(JSON.stringify(result)).not.toContain("script");
    });

    it("keeps sponsored and wallet separate", () => {
      const result = buildPaymentFailureBreakdown(
        [failed({ paymentSource: "sponsored" }), failed({ paymentSource: "wallet" })],
        WINDOW
      );
      expect(result.live.groups.map((g) => g.source).sort()).toEqual(["sponsored", "wallet"]);
    });
  });

  describe("demo traffic", () => {
    it("is reported in its own section and never counted in the live rates", () => {
      const attempts = [
        attempt(),
        failed(),
        attempt({ status: "demo-paid", paymentSource: "demo" }),
        attempt({ status: "demo-paid", paymentSource: undefined }),
        failed({ paymentSource: "demo" }),
        failed({ evidenceKind: "demo", paymentSource: undefined })
      ];
      const result = buildPaymentFailureBreakdown(attempts, WINDOW);

      expect(result.live).toMatchObject({ attempts: 2, failures: 1, failureRate: 0.5 });
      expect(result.demo).toMatchObject({ attempts: 4, failures: 2, failureRate: 0.5 });
      expect(group(result, "search.basic", "demo", "demo")).toMatchObject({
        attempts: 2,
        failures: 1
      });
      expect(result.live.groups.every((g) => g.source !== "demo")).toBe(true);
    });
  });

  describe("low samples and ordering", () => {
    it("flags groups below the sample threshold and not those at it", () => {
      const few = Array.from({ length: LOW_SAMPLE_THRESHOLD - 1 }, () =>
        attempt({ providerId: "few" })
      );
      const enough = Array.from({ length: LOW_SAMPLE_THRESHOLD }, () =>
        attempt({ providerId: "enough" })
      );
      const result = buildPaymentFailureBreakdown([...few, ...enough], WINDOW);

      expect(group(result, "few", "wallet")!.lowSample).toBe(true);
      expect(group(result, "enough", "wallet")!.lowSample).toBe(false);
      expect(result.lowSampleThreshold).toBe(LOW_SAMPLE_THRESHOLD);
    });

    it("lists the groups with the most failures first, then by name, whatever the input order", () => {
      const attempts = [
        attempt({ providerId: "b.one" }),
        failed({ providerId: "a.one" }),
        failed({ providerId: "c.one" }),
        failed({ providerId: "c.one" })
      ];
      const forward = buildPaymentFailureBreakdown(attempts, WINDOW);
      const backward = buildPaymentFailureBreakdown([...attempts].reverse(), WINDOW);

      expect(forward.live.groups.map((g) => g.provider)).toEqual(["c.one", "a.one", "b.one"]);
      expect(JSON.stringify(forward)).toBe(JSON.stringify(backward));
    });
  });

  it("names a provider id that is not a plain identifier as unknown", () => {
    const result = buildPaymentFailureBreakdown(
      [failed({ providerId: "has spaces & <b>" })],
      WINDOW
    );
    expect(result.live.groups.map((g) => g.provider)).toEqual(["unknown"]);
  });

  it("says when the window filled the sample limit and older attempts were not counted", () => {
    const full = Array.from({ length: FAILURE_SAMPLE_LIMIT }, () => attempt());
    expect(buildPaymentFailureBreakdown(full, WINDOW).truncated).toBe(true);
    expect(buildPaymentFailureBreakdown(full.slice(1), WINDOW).truncated).toBe(false);
  });
});

describe("backend parity", () => {
  let dbPath = createTempAnalyticsDbPath();
  const repos: StorageRepository[] = [];

  afterEach(async () => {
    for (const repo of repos.splice(0)) repo.close();
    await resetAnalyticsStore(dbPath);
    dbPath = createTempAnalyticsDbPath();
  });

  async function filled(
    attempts: PaymentAttempt[]
  ): Promise<[StorageRepository, StorageRepository]> {
    const memory = createInMemoryStorageRepository();
    const sqlite = createSqliteStorageRepository(dbPath);
    repos.push(memory, sqlite);
    for (const payment of attempts) {
      await memory.savePaymentAttempt(payment);
      await sqlite.savePaymentAttempt(payment);
    }
    return [memory, sqlite];
  }

  const mixed = (): PaymentAttempt[] => [
    attempt({ createdAt: "2026-07-10T11:00:00.000Z" }),
    failed({ createdAt: "2026-07-10T10:00:00.000Z", errorCode: "payment_failed" }),
    failed({
      createdAt: "2026-07-10T09:00:00.000Z",
      providerId: "news.fast",
      errorCode: "provider_error"
    }),
    failed({ createdAt: "2026-07-10T08:00:00.000Z", paymentSource: undefined }),
    attempt({ createdAt: "2026-07-10T07:00:00.000Z", status: "demo-paid", paymentSource: "demo" }),
    failed({
      createdAt: "2026-07-10T06:00:00.000Z",
      paymentSource: "sponsored",
      errorCode: "mystery" as never
    }),
    // outside the 24 h window
    failed({ createdAt: "2026-07-01T06:00:00.000Z" }),
    attempt({ createdAt: "2026-07-11T06:00:00.000Z" })
  ];

  it("returns the same attempts, in the same order, from both backends", async () => {
    const [memory, sqlite] = await filled(mixed());
    const range = { ...WINDOW, limit: FAILURE_SAMPLE_LIMIT };

    const fromMemory = await memory.getPaymentAttemptsInRange(range);
    const fromSqlite = await sqlite.getPaymentAttemptsInRange(range);

    expect(fromMemory).toHaveLength(6);
    expect(fromSqlite.map((p) => p.id)).toEqual(fromMemory.map((p) => p.id));
  });

  it("builds an identical breakdown from both backends", async () => {
    const [memory, sqlite] = await filled(mixed());
    const range = { ...WINDOW, limit: FAILURE_SAMPLE_LIMIT };

    const a = buildPaymentFailureBreakdown(await memory.getPaymentAttemptsInRange(range), WINDOW);
    const b = buildPaymentFailureBreakdown(await sqlite.getPaymentAttemptsInRange(range), WINDOW);

    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(a.live.failures).toBe(4);
    expect(group(a, "search.basic", "sponsored")!.errorCodes.unknown).toBe(1);
  });

  it("treats both ends of the interval as inclusive on both backends", async () => {
    const edge = [
      attempt({ id: "pay_edge_since", createdAt: WINDOW.since }),
      attempt({ id: "pay_edge_until", createdAt: WINDOW.until }),
      attempt({ id: "pay_before", createdAt: "2026-07-09T11:59:59.999Z" }),
      attempt({ id: "pay_after", createdAt: "2026-07-10T12:00:00.001Z" })
    ];
    const [memory, sqlite] = await filled(edge);
    const range = { ...WINDOW, limit: 10 };

    for (const repo of [memory, sqlite]) {
      const ids = (await repo.getPaymentAttemptsInRange(range)).map((p) => p.id).sort();
      expect(ids).toEqual(["pay_edge_since", "pay_edge_until"]);
    }
  });

  it("is empty on both backends for an empty interval", async () => {
    const [memory, sqlite] = await filled(mixed());
    const range = {
      since: "2030-01-01T00:00:00.000Z",
      until: "2030-01-02T00:00:00.000Z",
      limit: 10
    };

    expect(await memory.getPaymentAttemptsInRange(range)).toEqual([]);
    expect(await sqlite.getPaymentAttemptsInRange(range)).toEqual([]);
    expect(buildPaymentFailureBreakdown([], WINDOW).live.failureRate).toBeNull();
  });

  it("keeps the newest attempts when the limit cuts the window, the same on both backends", async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      attempt({
        id: `pay_many_${String(i).padStart(2, "0")}`,
        createdAt: `2026-07-10T0${i % 10}:00:00.000Z`
      })
    );
    const [memory, sqlite] = await filled(many);
    const range = { ...WINDOW, limit: 5 };

    const a = (await memory.getPaymentAttemptsInRange(range)).map((p) => p.id);
    const b = (await sqlite.getPaymentAttemptsInRange(range)).map((p) => p.id);

    expect(a).toHaveLength(5);
    expect(b).toEqual(a);
  });

  it("orders attempts with the same timestamp by id, the same on both backends", async () => {
    const same = ["pay_c", "pay_a", "pay_b"].map((id) =>
      attempt({ id, createdAt: "2026-07-10T05:00:00.000Z" })
    );
    const [memory, sqlite] = await filled(same);
    const range = { ...WINDOW, limit: 10 };

    expect((await memory.getPaymentAttemptsInRange(range)).map((p) => p.id)).toEqual([
      "pay_c",
      "pay_b",
      "pay_a"
    ]);
    expect((await sqlite.getPaymentAttemptsInRange(range)).map((p) => p.id)).toEqual([
      "pay_c",
      "pay_b",
      "pay_a"
    ]);
  });

  it("reads legacy rows without a payment source or error code", async () => {
    const [memory, sqlite] = await filled([
      failed({ paymentSource: undefined, errorCode: undefined })
    ]);
    const range = { ...WINDOW, limit: 10 };

    for (const repo of [memory, sqlite]) {
      const result = buildPaymentFailureBreakdown(
        await repo.getPaymentAttemptsInRange(range),
        WINDOW
      );
      expect(group(result, "search.basic", "legacy")).toMatchObject({ failures: 1 });
      expect(group(result, "search.basic", "legacy")!.errorCodes.unknown).toBe(1);
    }
  });
});
