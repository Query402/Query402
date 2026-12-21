import type { ProviderDefinition } from "@query402/shared";
import { describe, expect, it } from "vitest";
import { buildProviderSelectionReport } from "./provider-selection.js";

function provider(overrides: Partial<ProviderDefinition>): ProviderDefinition {
  return {
    id: "search.a",
    name: "A",
    category: "search",
    priceUsd: 0.02,
    description: "",
    latencyEstimateMs: 1000,
    qualityScore: 80,
    sourceType: "live",
    enabled: true,
    slaBadge: {
      latencyBand: "standard",
      reliabilityBand: "live",
      paymentMode: "x402",
      badgeCopy: ""
    },
    slaBadges: {
      latencyBand: "standard",
      latencyLabel: "",
      reliabilityBand: "live",
      reliabilityLabel: "",
      paymentMode: "x402",
      paymentLabel: ""
    },
    ...overrides
  };
}

describe("provider selection report", () => {
  it("ranks deterministically, applies exact ceilings and explains exclusions", () => {
    const catalog = [
      provider({ id: "search.b", latencyEstimateMs: 900 }),
      provider({ id: "search.a", latencyEstimateMs: 900 }),
      provider({ id: "search.disabled", priceUsd: 0.01, enabled: false }),
      provider({ id: "search.pricey", priceUsd: 0.03 }),
      provider({ id: "search.slow", priceUsd: 0.01, latencyEstimateMs: 2000 })
    ];
    const report = buildProviderSelectionReport(
      { workload: { search: 100 }, maxPriceUnits: 20_000, maxLatencyMs: 1000 },
      catalog
    );
    expect(report.modes[0].ranked.map((entry) => entry.providerId)).toEqual([
      "search.a",
      "search.b"
    ]);
    expect(report.modes[0].selectedProviderId).toBe("search.a");
    expect(report.totalProjectedCostUnits).toBe(2_000_000);
    expect(report.totalProjectedCostUsd).toBe("$2");
    expect(report.modes[0].excluded).toEqual([
      { providerId: "search.disabled", reasons: ["disabled"] },
      { providerId: "search.pricey", reasons: ["price $0.03 exceeds ceiling $0.02"] },
      { providerId: "search.slow", reasons: ["estimated latency 2000ms exceeds ceiling 1000ms"] }
    ]);
  });

  it("reports uncovered modes and exact projected costs", () => {
    const report = buildProviderSelectionReport({ workload: { search: 3, scrape: 2 } }, [
      provider({ priceUsd: 0.015 })
    ]);
    expect(report.uncoveredModes).toEqual(["scrape"]);
    expect(report.modes[0].projectedCostUnits).toBe(45_000);
    expect(report.totalProjectedCostUsd).toBe("$0.045");
  });

  it("rejects unbounded workloads and duplicate catalog snapshots", () => {
    expect(() => buildProviderSelectionReport({ workload: { search: 1_000_001 } })).toThrow();
    expect(() =>
      buildProviderSelectionReport({ workload: { search: 1 } }, [provider({}), provider({})])
    ).toThrow(/duplicate/);
  });
});
