import { describe, expect, it } from "vitest";
import {
  CatalogSnapshotValidationError,
  compareCatalogSnapshots,
  formatCatalogComparisonSummary,
  parseCatalogSnapshot,
  serializeCatalogComparison
} from "./catalog-snapshot.js";

type RawProvider = Record<string, unknown>;

function provider(overrides: RawProvider = {}): RawProvider {
  return {
    id: "search.basic",
    name: "Basic Search",
    category: "search",
    priceUsd: 0.01,
    description: "Fast, broad web signal retrieval.",
    latencyEstimateMs: 700,
    qualityScore: 75,
    sourceType: "deterministic-fallback",
    provenance: "mock",
    enabled: true,
    ...overrides
  };
}

function snapshot(providers: RawProvider[], label = "snapshot") {
  return parseCatalogSnapshot({ providers }, label);
}

describe("parseCatalogSnapshot", () => {
  it("accepts a bare array and the catalog object shape", () => {
    const fromArray = parseCatalogSnapshot([provider()], "array");
    const fromCatalog = parseCatalogSnapshot({ providers: [provider()] }, "catalog");

    expect(fromArray.providers.map((entry) => entry.id)).toEqual(["search.basic"]);
    expect(fromCatalog.providers.map((entry) => entry.id)).toEqual(["search.basic"]);
  });

  it("normalizes providers into id order regardless of input ordering", () => {
    const parsed = snapshot([
      provider({ id: "zeta.provider" }),
      provider({ id: "alpha.provider" })
    ]);

    expect(parsed.providers.map((entry) => entry.id)).toEqual(["alpha.provider", "zeta.provider"]);
  });

  it("converts prices to exact integer micro-USD units", () => {
    const parsed = snapshot([provider({ priceUsd: 0.010001 })]);

    expect(parsed.providers[0].priceUnits).toBe(10001);
  });

  it("rejects duplicate provider ids using catalog conflict rules", () => {
    let error: unknown;
    try {
      snapshot([provider({ id: "search.basic" }), provider({ id: "search.basic" })]);
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(CatalogSnapshotValidationError);
    const validationError = error as CatalogSnapshotValidationError;
    expect(validationError.code).toBe("invalid_catalog_snapshot");
    expect(validationError.issues).toEqual(['duplicate provider id "search.basic"']);
  });

  it("reports every duplicate id in sorted order", () => {
    expect(() =>
      snapshot([
        provider({ id: "zeta.provider" }),
        provider({ id: "alpha.provider" }),
        provider({ id: "zeta.provider" }),
        provider({ id: "alpha.provider" })
      ])
    ).toThrow(/"alpha.provider"; duplicate provider id "zeta.provider"/);
  });

  it("rejects unknown categories", () => {
    expect(() => snapshot([provider({ category: "video" })])).toThrow(
      /unsupported category "video"; expected one of search, news, scrape/
    );
  });

  it("rejects missing and malformed prices", () => {
    expect(() => snapshot([provider({ priceUsd: undefined })])).toThrow(
      /must define a non-negative numeric "priceUsd"/
    );
    expect(() => snapshot([provider({ priceUsd: Number.NaN })])).toThrow(
      /must define a non-negative numeric "priceUsd"/
    );
    expect(() => snapshot([provider({ priceUsd: -0.01 })])).toThrow(
      /must define a non-negative numeric "priceUsd"/
    );
  });

  it("rejects zero prices and unsafe prices with catalog pricing rules", () => {
    expect(() => snapshot([provider({ priceUsd: 0 })])).toThrow(
      /zero-priced providers cannot build an x402 challenge/
    );
    expect(() => snapshot([provider({ priceUsd: Number.MAX_SAFE_INTEGER })])).toThrow(
      /outside the safe integer micro-USD range/
    );
  });

  it("rejects a snapshot that is not a provider list", () => {
    expect(() => parseCatalogSnapshot({ providers: {} }, "broken.json")).toThrow(
      CatalogSnapshotValidationError
    );
    expect(() => parseCatalogSnapshot("nope", "broken.json")).toThrow(
      /must be a JSON array of providers or an object with a "providers" array/
    );
  });

  it("labels validation failures with the snapshot name", () => {
    try {
      parseCatalogSnapshot([provider({ id: "" })], "baseline.json");
      throw new Error("expected validation to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(CatalogSnapshotValidationError);
      expect((error as CatalogSnapshotValidationError).label).toBe("baseline.json");
    }
  });
});

describe("compareCatalogSnapshots", () => {
  it("matches providers by id rather than array position", () => {
    const baseline = snapshot([
      provider({ id: "search.basic", priceUsd: 0.01 }),
      provider({ id: "search.pro", priceUsd: 0.02 })
    ]);
    const candidate = snapshot([
      provider({ id: "search.pro", priceUsd: 0.02 }),
      provider({ id: "search.basic", priceUsd: 0.01 })
    ]);

    const comparison = compareCatalogSnapshots(baseline, candidate);

    expect(comparison.changed).toBe(false);
    expect(comparison.priceChanges).toEqual([]);
    expect(comparison.added).toEqual([]);
    expect(comparison.removed).toEqual([]);
  });

  it("produces byte-identical output regardless of provider ordering", () => {
    const entries = [
      provider({ id: "search.basic", priceUsd: 0.02 }),
      provider({ id: "search.pro", priceUsd: 0.01 }),
      provider({ id: "news.fast", category: "news", priceUsd: 0.015 })
    ];

    const forward = compareCatalogSnapshots(
      snapshot(entries, "baseline"),
      snapshot(entries, "candidate")
    );
    const reversed = compareCatalogSnapshots(
      snapshot([...entries].reverse(), "baseline"),
      snapshot([...entries].reverse(), "candidate")
    );

    expect(serializeCatalogComparison(forward)).toBe(serializeCatalogComparison(reversed));
  });

  it("reports a one-unit price change exactly", () => {
    const baseline = snapshot([provider({ priceUsd: 0.01 })], "baseline");
    const candidate = snapshot([provider({ priceUsd: 0.010001 })], "candidate");

    const comparison = compareCatalogSnapshots(baseline, candidate);

    expect(comparison.summary.priceChanges).toBe(1);
    expect(comparison.priceChanges).toEqual([
      {
        id: "search.basic",
        fromUsd: 0.01,
        toUsd: 0.010001,
        fromLabel: "$0.01",
        toLabel: "$0.010001",
        deltaUnits: 1,
        deltaLabel: "+$0.000001",
        direction: "increase"
      }
    ]);
    expect(comparison.modeChanges).toEqual([]);
    expect(comparison.displayChanges).toEqual([]);
    expect(comparison.changed).toBe(true);
  });

  it("reports a one-unit decrease exactly", () => {
    const comparison = compareCatalogSnapshots(
      snapshot([provider({ priceUsd: 0.010001 })], "baseline"),
      snapshot([provider({ priceUsd: 0.01 })], "candidate")
    );

    expect(comparison.priceChanges[0]).toMatchObject({
      deltaUnits: -1,
      deltaLabel: "-$0.000001",
      direction: "decrease"
    });
  });

  it("reports removed providers", () => {
    const comparison = compareCatalogSnapshots(
      snapshot([provider({ id: "search.basic" }), provider({ id: "search.pro" })], "baseline"),
      snapshot([provider({ id: "search.basic" })], "candidate")
    );

    expect(comparison.removed).toEqual([
      {
        id: "search.pro",
        name: "Basic Search",
        category: "search",
        priceUsd: 0.01,
        priceLabel: "$0.01",
        enabled: true
      }
    ]);
    expect(comparison.summary.removed).toBe(1);
    expect(comparison.summary.priceChanges).toBe(0);
  });

  it("reports added providers", () => {
    const comparison = compareCatalogSnapshots(
      snapshot([], "baseline"),
      snapshot([provider({ id: "search.alpha" })], "candidate")
    );

    expect(comparison.added.map((entry) => entry.id)).toEqual(["search.alpha"]);
    expect(comparison.changed).toBe(true);
  });

  it("reports mode changes independently from prices", () => {
    const comparison = compareCatalogSnapshots(
      snapshot([provider({ id: "news.fast", category: "news", priceUsd: 0.015 })], "baseline"),
      snapshot([provider({ id: "news.fast", category: "search", priceUsd: 0.015 })], "candidate")
    );

    expect(comparison.modeChanges).toEqual([{ id: "news.fast", from: "news", to: "search" }]);
    expect(comparison.priceChanges).toEqual([]);
    expect(comparison.summary.modeChanges).toBe(1);
  });

  it("reports display-only edits separately from price and mode changes", () => {
    const comparison = compareCatalogSnapshots(
      snapshot([provider({ name: "Pro Search", description: "old copy" })], "baseline"),
      snapshot([provider({ name: "Pro Search v2", description: "new copy" })], "candidate")
    );

    expect(comparison.displayChanges).toEqual([
      { id: "search.basic", field: "description", from: "old copy", to: "new copy" },
      { id: "search.basic", field: "name", from: "Pro Search", to: "Pro Search v2" }
    ]);
    expect(comparison.priceChanges).toEqual([]);
    expect(comparison.modeChanges).toEqual([]);
    expect(comparison.metadataChanges).toEqual([]);
    expect(comparison.summary.displayChanges).toBe(2);
  });

  it("reports non-display metadata edits in their own bucket", () => {
    const comparison = compareCatalogSnapshots(
      snapshot([provider({ enabled: true, latencyEstimateMs: 700 })], "baseline"),
      snapshot([provider({ enabled: false, latencyEstimateMs: 900 })], "candidate")
    );

    expect(comparison.metadataChanges).toEqual([
      { id: "search.basic", field: "enabled", from: true, to: false },
      { id: "search.basic", field: "latencyEstimateMs", from: 700, to: 900 }
    ]);
    expect(comparison.displayChanges).toEqual([]);
  });

  it("reports no differences for identical snapshots", () => {
    const comparison = compareCatalogSnapshots(
      snapshot([provider()], "baseline"),
      snapshot([provider()], "candidate")
    );

    expect(comparison.changed).toBe(false);
    expect(comparison.summary).toEqual({
      added: 0,
      removed: 0,
      modeChanges: 0,
      priceChanges: 0,
      displayChanges: 0,
      metadataChanges: 0
    });
    expect(formatCatalogComparisonSummary(comparison)).toContain("Result: no differences");
  });

  it("renders a readable summary with each change bucket", () => {
    const comparison = compareCatalogSnapshots(
      snapshot(
        [
          provider({ id: "search.basic", priceUsd: 0.01 }),
          provider({ id: "news.fast", category: "news", priceUsd: 0.015 }),
          provider({ id: "scrape.page", category: "scrape", priceUsd: 0.02 })
        ],
        "baseline.json"
      ),
      snapshot(
        [
          provider({ id: "search.basic", priceUsd: 0.010001 }),
          provider({ id: "news.fast", category: "search", priceUsd: 0.015 }),
          provider({ id: "search.alpha", name: "Alpha Search" })
        ],
        "candidate.json"
      )
    );

    const summary = formatCatalogComparisonSummary(comparison);

    expect(summary).toContain("baseline: baseline.json (3 provider(s))");
    expect(summary).toContain("Added (1)");
    expect(summary).toContain('+ search.alpha: "Alpha Search" (search) $0.01');
    expect(summary).toContain("Removed (1)");
    expect(summary).toContain('- scrape.page: "Basic Search" (scrape) $0.02');
    expect(summary).toContain("Mode changes (1)");
    expect(summary).toContain("~ news.fast: news -> search");
    expect(summary).toContain("Price changes (1)");
    expect(summary).toContain("~ search.basic: $0.01 -> $0.010001 (+$0.000001, 1 micro-USD)");
    expect(summary).toContain("Display-only changes (0)");
    expect(summary).toContain("Result: differences found");
  });
});
