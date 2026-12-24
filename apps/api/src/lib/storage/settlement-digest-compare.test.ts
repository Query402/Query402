import { describe, expect, it } from "vitest";
import type { SettlementDigest } from "@query402/shared";
import {
  SettlementDigestInputError,
  compareSettlementDigests,
  formatSettlementDigestComparison,
  parseSettlementDigestInput
} from "./serialization.js";
import { MAX_SETTLEMENT_DIGEST_INPUT_BYTES } from "./types.js";

function digest(overrides: Partial<SettlementDigest> = {}): SettlementDigest {
  return {
    totalPaidRuns: 2,
    totalSettledAmountUsd: 0.03,
    settledAmountByAssetNetwork: {
      "USDC:stellar:testnet": 0.02,
      "XLM:stellar:testnet": 0.01
    },
    withPaymentEvidence: 1,
    missingPaymentEvidence: 1,
    latestPaymentTimestamp: "2026-06-30T12:00:00.000Z",
    generatedAt: "2026-06-30T12:30:00.000Z",
    ...overrides
  };
}

describe("parseSettlementDigestInput", () => {
  it("accepts JSON text and normalizes group ordering and timestamps", () => {
    const parsed = parseSettlementDigestInput(
      JSON.stringify(
        digest({
          settledAmountByAssetNetwork: {
            "XLM:stellar:testnet": 0.01,
            "USDC:stellar:testnet": 0.02
          },
          generatedAt: "2026-06-30T12:30:00Z"
        })
      )
    );

    expect(Object.keys(parsed.settledAmountByAssetNetwork)).toEqual([
      "USDC:stellar:testnet",
      "XLM:stellar:testnet"
    ]);
    expect(parsed.generatedAt).toBe("2026-06-30T12:30:00.000Z");
  });

  it("rejects malformed, negative and inconsistent digests", () => {
    expect(() => parseSettlementDigestInput("{")).toThrow(SettlementDigestInputError);
    expect(() => parseSettlementDigestInput("[]")).toThrow(/must be a JSON object/);
    expect(() => parseSettlementDigestInput(digest({ totalPaidRuns: -1 }))).toThrow(
      /non-negative integer/
    );
    expect(() =>
      parseSettlementDigestInput(
        digest({ totalPaidRuns: 5, withPaymentEvidence: 1, missingPaymentEvidence: 1 })
      )
    ).toThrow(/must equal/);
    expect(() => parseSettlementDigestInput(digest({ generatedAt: "not-a-date" }))).toThrow(
      /ISO-8601/
    );
    expect(() =>
      parseSettlementDigestInput(
        digest({ settledAmountByAssetNetwork: { "USDC:stellar:testnet": Number.NaN } })
      )
    ).toThrow(/non-negative number/);
  });

  it("rejects oversized inputs before parsing", () => {
    const oversized = "x".repeat(MAX_SETTLEMENT_DIGEST_INPUT_BYTES + 1);
    expect(() => parseSettlementDigestInput(oversized)).toThrow(/input limit/);
  });
});

describe("compareSettlementDigests", () => {
  it("handles an empty baseline", () => {
    const empty = digest({
      totalPaidRuns: 0,
      totalSettledAmountUsd: 0,
      settledAmountByAssetNetwork: {},
      withPaymentEvidence: 0,
      missingPaymentEvidence: 0,
      latestPaymentTimestamp: null
    });
    const result = compareSettlementDigests(empty, digest());

    expect(result.comparable).toBe(true);
    expect(result.totalPaidRunsDelta).toBe(2);
    expect(result.totalSettledAmountUsdDelta).toBe(0.03);
    expect(result.newGroups).toEqual(["USDC:stellar:testnet", "XLM:stellar:testnet"]);
    expect(result.missingGroups).toEqual([]);
    expect(result.assetNetworkDeltas).toEqual([
      {
        key: "USDC:stellar:testnet",
        asset: "USDC",
        network: "stellar:testnet",
        baselineUsd: 0,
        candidateUsd: 0.02,
        deltaUsd: 0.02
      },
      {
        key: "XLM:stellar:testnet",
        asset: "XLM",
        network: "stellar:testnet",
        baselineUsd: 0,
        candidateUsd: 0.01,
        deltaUsd: 0.01
      }
    ]);
  });

  it("computes exact asset and network deltas", () => {
    const result = compareSettlementDigests(
      digest(),
      digest({
        totalPaidRuns: 3,
        totalSettledAmountUsd: 0.05,
        settledAmountByAssetNetwork: {
          "USDC:stellar:testnet": 0.04,
          "XLM:stellar:testnet": 0.01
        },
        withPaymentEvidence: 2,
        missingPaymentEvidence: 1
      })
    );

    const usdc = result.assetNetworkDeltas.find((delta) => delta.key === "USDC:stellar:testnet");
    expect(usdc).toMatchObject({
      asset: "USDC",
      network: "stellar:testnet",
      baselineUsd: 0.02,
      candidateUsd: 0.04,
      deltaUsd: 0.02
    });
    expect(result.totalSettledAmountUsdDelta).toBe(0.02);
    expect(result.evidenceCoverage).toEqual({
      baselineWithEvidence: 1,
      baselineMissingEvidence: 1,
      candidateWithEvidence: 2,
      candidateMissingEvidence: 1,
      withEvidenceDelta: 1,
      missingEvidenceDelta: 0
    });
  });

  it("identifies newly appearing and missing groups", () => {
    const result = compareSettlementDigests(
      digest(),
      digest({
        totalPaidRuns: 2,
        totalSettledAmountUsd: 0.02,
        settledAmountByAssetNetwork: {
          "USDC:stellar:testnet": 0.02,
          "USDC:stellar:pubnet": 0.02
        },
        withPaymentEvidence: 2,
        missingPaymentEvidence: 0
      })
    );

    expect(result.newGroups).toEqual(["USDC:stellar:pubnet"]);
    expect(result.missingGroups).toEqual(["XLM:stellar:testnet"]);
  });

  it("distinguishes incompatible network sets from valid comparisons", () => {
    const result = compareSettlementDigests(
      digest(),
      digest({
        settledAmountByAssetNetwork: { "USDC:stellar:pubnet": 0.03 },
        generatedAt: "2026-06-30T12:40:00.000Z"
      })
    );

    expect(result.comparable).toBe(false);
    expect(result.incompatibilityReason).toMatch(/different networks/);
    expect(result.warnings.some((warning) => /Incompatible captures/.test(warning))).toBe(true);
  });

  it("flags reversed timestamps explicitly", () => {
    const result = compareSettlementDigests(
      digest({ generatedAt: "2026-06-30T12:40:00.000Z" }),
      digest({ generatedAt: "2026-06-30T12:30:00.000Z" })
    );

    expect(result.timestampsReversed).toBe(true);
    expect(result.warnings.some((warning) => /older than the baseline/.test(warning))).toBe(true);
  });

  it("detects counter decreases without treating them as negative spending", () => {
    const result = compareSettlementDigests(
      digest({
        totalPaidRuns: 5,
        totalSettledAmountUsd: 0.1,
        withPaymentEvidence: 4,
        missingPaymentEvidence: 1,
        settledAmountByAssetNetwork: { "USDC:stellar:testnet": 0.1 }
      }),
      digest({
        totalPaidRuns: 2,
        totalSettledAmountUsd: 0.03,
        withPaymentEvidence: 1,
        missingPaymentEvidence: 1,
        settledAmountByAssetNetwork: { "USDC:stellar:testnet": 0.03 }
      })
    );

    expect(result.counterDecreases.map((decrease) => decrease.counter)).toEqual([
      "totalPaidRuns",
      "totalSettledAmountUsd",
      "withPaymentEvidence"
    ]);
    expect(result.totalPaidRunsDelta).toBe(-3);
    expect(result.totalSettledAmountUsdDelta).toBe(-0.07);
    expect(
      result.warnings.filter((warning) => /not negative spending/.test(warning)).length
    ).toBeGreaterThanOrEqual(3);
    expect(
      result.warnings.some((warning) =>
        /Settled amount for USDC:stellar:testnet decreased/.test(warning)
      )
    ).toBe(true);
  });

  it("reports missing evidence coverage explicitly", () => {
    const result = compareSettlementDigests(
      digest({ withPaymentEvidence: 2, missingPaymentEvidence: 0 }),
      digest({ withPaymentEvidence: 1, missingPaymentEvidence: 1 })
    );

    expect(result.evidenceCoverage.withEvidenceDelta).toBe(-1);
    expect(result.evidenceCoverage.missingEvidenceDelta).toBe(1);
    expect(
      result.counterDecreases.some((decrease) => decrease.counter === "withPaymentEvidence")
    ).toBe(true);
  });

  it("handles network-only group keys without inventing an asset", () => {
    const result = compareSettlementDigests(
      digest({
        totalPaidRuns: 1,
        totalSettledAmountUsd: 0.01,
        settledAmountByAssetNetwork: { "stellar:testnet": 0.01 },
        withPaymentEvidence: 1,
        missingPaymentEvidence: 0
      }),
      digest({
        totalPaidRuns: 1,
        totalSettledAmountUsd: 0.02,
        settledAmountByAssetNetwork: { "stellar:testnet": 0.02 },
        withPaymentEvidence: 1,
        missingPaymentEvidence: 0
      })
    );

    expect(result.comparable).toBe(true);
    expect(result.assetNetworkDeltas[0]).toMatchObject({
      key: "stellar:testnet",
      asset: null,
      network: "stellar:testnet",
      deltaUsd: 0.01
    });
  });

  it("produces deterministic text output", () => {
    const baseline = digest({
      settledAmountByAssetNetwork: {
        "XLM:stellar:testnet": 0.01,
        "USDC:stellar:testnet": 0.02
      }
    });
    const candidate = digest({
      totalPaidRuns: 3,
      totalSettledAmountUsd: 0.05,
      settledAmountByAssetNetwork: {
        "XLM:stellar:testnet": 0.01,
        "USDC:stellar:testnet": 0.04
      },
      withPaymentEvidence: 2,
      missingPaymentEvidence: 1
    });

    const first = formatSettlementDigestComparison(compareSettlementDigests(baseline, candidate));
    const second = formatSettlementDigestComparison(compareSettlementDigests(baseline, candidate));
    expect(first).toBe(second);
    expect(first).toContain("Settlement digest comparison");
    expect(first).toContain("USDC:stellar:testnet: 0.020000 -> 0.040000 (delta +0.020000)");
  });

  it("produces JSON output that round-trips deterministically", () => {
    const result = compareSettlementDigests(digest(), digest());
    const json = JSON.stringify(result, null, 2);
    expect(JSON.parse(json)).toEqual(result);
    expect(json).toBe(JSON.stringify(JSON.parse(json), null, 2));
  });
});
