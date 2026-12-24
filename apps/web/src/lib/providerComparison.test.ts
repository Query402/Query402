import test, { describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_COMPARISON_LIMIT,
  MAX_COMPARISON_LIMIT,
  UNKNOWN_VALUE,
  buildProviderComparison,
  comparisonOptionId,
  formatProviderPrice,
  handleProviderComparisonKey,
  isSelectableProvider,
  reconcileProviderSelection,
  resolveComparisonFocus,
  transferProviderSelection,
  type ProviderComparisonInput
} from "./providerComparison.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function searchProvider(overrides: ProviderComparisonInput = {}): ProviderComparisonInput {
  return {
    id: "search.basic",
    name: "Basic Search",
    category: "search",
    priceUsd: 0.01,
    latencyEstimateMs: 700,
    qualityScore: 75,
    sourceType: "deterministic-fallback",
    provenance: "mock",
    enabled: true,
    slaBadge: {
      latencyBand: "fast",
      reliabilityBand: "demo",
      paymentMode: "demo",
      badgeCopy: "Fast response · Demo provider · Demo payment"
    },
    slaBadges: {
      latencyBand: "fast",
      latencyLabel: "Fast response",
      reliabilityBand: "fallback",
      reliabilityLabel: "Fallback cached",
      paymentMode: "x402",
      paymentLabel: "Pay-per-query (x402)"
    },
    ...overrides
  };
}

describe("buildProviderComparison", () => {
  test("only includes providers that support the selected mode", () => {
    const comparison = buildProviderComparison(
      [
        searchProvider(),
        searchProvider({ id: "news.fast", name: "Fast News", category: "news", priceUsd: 0.015 }),
        searchProvider({ id: "scrape.page", category: "scrape", priceUsd: 0.02 })
      ],
      "search"
    );

    assert.deepEqual(
      comparison.rows.map((row) => row.id),
      ["search.basic"]
    );
    assert.equal(comparison.totalMatching, 1);
    assert.equal(comparison.truncated, false);
  });

  test("publishes prices, features, and reliability indicators", () => {
    const [row] = buildProviderComparison([searchProvider()], "search").rows;

    assert.equal(row.priceLabel, "$0.01");
    assert.equal(row.sourceLabel, "Deterministic fallback");
    assert.equal(row.provenanceLabel, "Mock results");
    assert.equal(row.reliabilityLabel, "Fallback cached");
    assert.equal(row.reliabilityBand, "fallback");
    assert.equal(row.paymentLabel, "demo");
    assert.deepEqual(
      row.features.map((feature) => [feature.id, feature.label, feature.known]),
      [
        ["data-source", "Deterministic fallback", true],
        ["provenance", "Mock results", true],
        ["payment", "demo", true],
        ["latency", "700ms", true],
        ["quality", "Q75", true]
      ]
    );
    assert.deepEqual(row.unknownFields, []);
  });

  test("shows explicit unknown values when metadata is missing", () => {
    const comparison = buildProviderComparison(
      [{ id: "search.mystery", category: "search" }],
      "search"
    );
    const [row] = comparison.rows;

    assert.equal(row.nameLabel, UNKNOWN_VALUE);
    assert.equal(row.priceLabel, UNKNOWN_VALUE);
    assert.equal(row.sourceLabel, UNKNOWN_VALUE);
    assert.equal(row.provenanceLabel, UNKNOWN_VALUE);
    assert.equal(row.enabledLabel, UNKNOWN_VALUE);
    assert.equal(row.latencyLabel, UNKNOWN_VALUE);
    assert.equal(row.qualityLabel, UNKNOWN_VALUE);
    assert.equal(row.reliabilityLabel, UNKNOWN_VALUE);
    assert.equal(row.paymentLabel, UNKNOWN_VALUE);
    assert.equal(row.priceUsd, null);
    assert.deepEqual(row.unknownFields, [
      "enabled",
      "latencyEstimateMs",
      "name",
      "paymentMode",
      "priceUsd",
      "provenance",
      "qualityScore",
      "reliability",
      "sourceType"
    ]);
    assert.equal(comparison.unknownRowCount, 1);
    assert.ok(row.features.every((feature) => feature.known === false));
  });

  test("never invents a price from malformed metadata", () => {
    const [row] = buildProviderComparison(
      [searchProvider({ priceUsd: Number.NaN, qualityScore: -1 })],
      "search"
    ).rows;

    assert.equal(row.priceUsd, null);
    assert.equal(row.priceLabel, UNKNOWN_VALUE);
    assert.equal(row.qualityScore, null);
    assert.equal(row.qualityLabel, UNKNOWN_VALUE);
  });

  test("sorts by price with unknown prices last, then by stable id", () => {
    const comparison = buildProviderComparison(
      [
        searchProvider({ id: "search.zeta", priceUsd: 0.05 }),
        searchProvider({ id: "search.unknown", priceUsd: undefined }),
        searchProvider({ id: "search.alpha", priceUsd: 0.01 })
      ],
      "search"
    );

    assert.deepEqual(
      comparison.rows.map((row) => row.id),
      ["search.alpha", "search.zeta", "search.unknown"]
    );
  });

  test("bounds the comparison and keeps the selected provider visible", () => {
    const providers = Array.from({ length: 8 }, (_, index) =>
      searchProvider({ id: `search.p${index}`, priceUsd: 0.01 + index / 1000 })
    );

    const bounded = buildProviderComparison(providers, "search");
    assert.equal(bounded.rows.length, DEFAULT_COMPARISON_LIMIT);
    assert.equal(bounded.totalMatching, 8);
    assert.equal(bounded.truncated, true);

    const pinned = buildProviderComparison(providers, "search", {
      selectedProviderId: "search.p7"
    });
    assert.equal(pinned.rows.length, DEFAULT_COMPARISON_LIMIT);
    assert.ok(pinned.rows.some((row) => row.id === "search.p7"));
    assert.equal(pinned.truncated, true);

    const oversized = buildProviderComparison(providers, "search", { limit: 500 });
    assert.equal(oversized.limit, MAX_COMPARISON_LIMIT);
    assert.equal(oversized.rows.length, 8);
  });

  test("reports entries it cannot compare instead of dropping them silently", () => {
    const comparison = buildProviderComparison(
      [
        searchProvider(),
        { name: "No id", category: "search", priceUsd: 0.01 },
        { id: "search.nomode", name: "No mode", priceUsd: 0.01 }
      ],
      "search"
    );

    assert.deepEqual(comparison.skipped, [
      { index: 1, reason: "missing-id" },
      { index: 2, reason: "unknown-mode" }
    ]);
    assert.equal(comparison.rows.length, 1);
  });
});

describe("formatProviderPrice", () => {
  test("keeps exact catalog precision", () => {
    assert.equal(formatProviderPrice(0.05), "$0.05");
    assert.equal(formatProviderPrice(0.015), "$0.015");
    assert.equal(formatProviderPrice(0.010001), "$0.010001");
    assert.equal(formatProviderPrice(100), "$100");
    assert.equal(formatProviderPrice(0), "$0");
  });
});

describe("reconcileProviderSelection", () => {
  const providers = [
    searchProvider({ id: "search.basic", priceUsd: 0.01 }),
    searchProvider({ id: "search.pro", priceUsd: 0.02 }),
    searchProvider({ id: "news.fast", category: "news", priceUsd: 0.015 })
  ];

  test("keeps a selection that still supports the mode", () => {
    const result = reconcileProviderSelection({
      providers,
      mode: "search",
      selectedProviderId: "search.pro",
      defaultProviderId: "search.basic"
    });

    assert.deepEqual(result, {
      selectedProviderId: "search.pro",
      changed: false,
      reason: "kept"
    });
  });

  test("falls back to the mode default when the selected provider is removed", () => {
    const result = reconcileProviderSelection({
      providers,
      mode: "search",
      selectedProviderId: "search.retired",
      defaultProviderId: "search.basic"
    });

    assert.deepEqual(result, {
      selectedProviderId: "search.basic",
      changed: true,
      reason: "default"
    });
  });

  test("falls back to the first selectable provider when no default exists", () => {
    const result = reconcileProviderSelection({
      providers,
      mode: "search",
      selectedProviderId: "search.retired"
    });

    assert.deepEqual(result, {
      selectedProviderId: "search.basic",
      changed: true,
      reason: "first-available"
    });
  });

  test("reconciles when the selected mode changes", () => {
    const result = reconcileProviderSelection({
      providers,
      mode: "news",
      selectedProviderId: "search.basic",
      defaultProviderId: "news.fast"
    });

    assert.deepEqual(result, {
      selectedProviderId: "news.fast",
      changed: true,
      reason: "default"
    });
  });

  test("keeps the current selection while the catalog is empty", () => {
    const result = reconcileProviderSelection({
      providers: [],
      mode: "search",
      selectedProviderId: "search.basic",
      defaultProviderId: "search.basic"
    });

    assert.deepEqual(result, {
      selectedProviderId: "search.basic",
      changed: false,
      reason: "kept"
    });
  });

  test("never keeps a disabled provider and clears the selection when nothing matches", () => {
    assert.equal(isSelectableProvider(searchProvider({ enabled: false }), "search"), false);

    const disabledOnly = reconcileProviderSelection({
      providers: [searchProvider({ enabled: false })],
      mode: "search",
      selectedProviderId: "search.basic"
    });
    assert.deepEqual(disabledOnly, {
      selectedProviderId: null,
      changed: true,
      reason: "none"
    });
  });
});

describe("handleProviderComparisonKey", () => {
  const rows = buildProviderComparison(
    [
      searchProvider({ id: "search.a", priceUsd: 0.01 }),
      searchProvider({ id: "search.b", priceUsd: 0.02 }),
      searchProvider({ id: "search.c", priceUsd: 0.03 })
    ],
    "search"
  ).rows;

  test("moves focus with arrows and Home/End", () => {
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.a", key: "ArrowDown" }),
      {
        focusedProviderId: "search.b",
        action: "none"
      }
    );
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.b", key: "ArrowUp" }),
      {
        focusedProviderId: "search.a",
        action: "none"
      }
    );
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.b", key: "Home" }),
      {
        focusedProviderId: "search.a",
        action: "none"
      }
    );
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.b", key: "End" }),
      {
        focusedProviderId: "search.c",
        action: "none"
      }
    );
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.c", key: "ArrowDown" }),
      {
        focusedProviderId: "search.c",
        action: "none"
      }
    );
  });

  test("transfers on Enter or Space and clears on Escape", () => {
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.b", key: "Enter" }),
      {
        focusedProviderId: "search.b",
        action: "transfer"
      }
    );
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.b", key: " " }),
      {
        focusedProviderId: "search.b",
        action: "transfer"
      }
    );
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: "search.b", key: "Escape" }),
      {
        focusedProviderId: null,
        action: "clear"
      }
    );
  });

  test("starts at the first row when focus is not set", () => {
    assert.deepEqual(
      handleProviderComparisonKey({ rows, focusedProviderId: null, key: "ArrowDown" }),
      {
        focusedProviderId: "search.b",
        action: "none"
      }
    );
    assert.deepEqual(
      handleProviderComparisonKey({ rows: [], focusedProviderId: null, key: "Enter" }),
      {
        focusedProviderId: null,
        action: "none"
      }
    );
  });
});

describe("resolveComparisonFocus", () => {
  const rows = buildProviderComparison(
    [searchProvider({ id: "search.a" }), searchProvider({ id: "search.b", priceUsd: 0.02 })],
    "search"
  ).rows;

  test("keeps focus, then prefers the form selection, then the first row", () => {
    assert.equal(resolveComparisonFocus(rows, "search.b", "search.a"), "search.b");
    assert.equal(resolveComparisonFocus(rows, "search.removed", "search.b"), "search.b");
    assert.equal(resolveComparisonFocus(rows, null, null), "search.a");
    assert.equal(resolveComparisonFocus([], null, null), null);
  });
});

describe("transferProviderSelection", () => {
  test("fills the form selection without executing a query", () => {
    const rows = buildProviderComparison(
      [
        searchProvider({ id: "search.basic" }),
        searchProvider({ id: "search.pro", priceUsd: 0.02 })
      ],
      "search"
    ).rows;

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("a provider transfer must never issue a network request");
    }) as typeof fetch;

    const selected: string[] = [];
    const transfer = transferProviderSelection({
      rows,
      mode: "search",
      providerId: "search.pro",
      onSelect: (providerId) => selected.push(providerId)
    });

    assert.deepEqual(selected, ["search.pro"]);
    assert.deepEqual(transfer, {
      providerId: "search.pro",
      mode: "search",
      submitsQuery: false
    });
    assert.equal(fetchCalls, 0);
  });

  test("refuses a provider outside the comparison", () => {
    const rows = buildProviderComparison([searchProvider()], "search").rows;

    assert.throws(
      () =>
        transferProviderSelection({
          rows,
          mode: "search",
          providerId: "search.removed",
          onSelect: () => {
            throw new Error("must not be called");
          }
        }),
      /not part of the search comparison/
    );
  });

  test("refuses a disabled provider", () => {
    const rows = buildProviderComparison(
      [searchProvider(), searchProvider({ id: "search.off", enabled: false })],
      "search"
    ).rows;

    assert.throws(
      () =>
        transferProviderSelection({
          rows,
          mode: "search",
          providerId: "search.off",
          onSelect: () => {
            throw new Error("must not be called");
          }
        }),
      /is disabled and cannot be selected/
    );
  });

  test("builds stable DOM ids for option elements", () => {
    assert.equal(comparisonOptionId("search.basic"), "provider-compare-option-search.basic");
    assert.equal(comparisonOptionId("search:weird id"), "provider-compare-option-search:weird-id");
  });
});

describe("ControlDeckPage integration", () => {
  const pageSource = readFileSync(new URL("../pages/ControlDeckPage.tsx", import.meta.url), "utf8");

  test("renders the provider comparison panel", () => {
    assert.match(
      pageSource,
      /import ProviderComparisonPanel from "\.\.\/components\/ProviderComparisonPanel\.js"/
    );
    assert.match(pageSource, /<ProviderComparisonPanel/);
  });

  test("the transfer handler only updates the form selection", () => {
    const handler = /function handleTransferProvider\([\s\S]*?\n {2}\}/.exec(pageSource);
    assert.ok(handler, "handleTransferProvider must exist");
    assert.match(handler![0], /transferProviderSelection\(/);
    assert.doesNotMatch(handler![0], /runPaidQuery/);
    assert.doesNotMatch(handler![0], /runWalletPaidQuery|runSponsoredPaidQuery/);
  });
});
