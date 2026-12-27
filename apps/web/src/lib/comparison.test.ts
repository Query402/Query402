import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_RETAINED_RESULTS,
  QueryComparisonStore,
  compareSnapshots,
  createComparisonSnapshot,
  fallbackBadgeFor,
  normalizeResultUrl
} from "./comparison.js";
import type { PaidQueryResponse } from "../types.js";

function makeResponse(overrides: {
  traceId?: string;
  providerId?: string;
  providerName?: string;
  priceUsd?: number | null;
  latencyMs?: number | null;
  source?: string;
  usedFallback?: boolean;
  fallbackReason?: string;
  items?: unknown;
}): PaidQueryResponse {
  return {
    traceId: overrides.traceId ?? "trace-1",
    payment: {
      network: "stellar:testnet",
      facilitatorUrl: "https://facilitator.example",
      evidence: { kind: "demo", status: "demo-paid", network: "stellar:testnet" }
    },
    result: {
      mode: "search",
      providerId: overrides.providerId ?? "search.basic",
      providerName: overrides.providerName ?? "Basic Search",
      priceUsd: "priceUsd" in overrides ? overrides.priceUsd : 0.01,
      latencyMs: "latencyMs" in overrides ? overrides.latencyMs : 100,
      timestamp: "2026-06-30T12:00:00.000Z",
      traceId: overrides.traceId ?? "trace-1",
      items: (overrides.items ?? []) as PaidQueryResponse["result"]["items"],
      source: overrides.source ?? "live",
      execution: {
        providerId: overrides.providerId ?? "search.basic",
        source: overrides.source ?? "live",
        usedFallback: overrides.usedFallback ?? false,
        ...(overrides.fallbackReason ? { fallbackReason: overrides.fallbackReason } : {}),
        latencyEstimateMs: 100,
        observedDurationMs: 100
      }
    }
  } as unknown as PaidQueryResponse;
}

const item = (url: string, title: string) => ({ title, url, snippet: "", score: 1 });

describe("normalizeResultUrl", () => {
  test("normalizes case, default ports, fragments and trailing slashes", () => {
    assert.equal(
      normalizeResultUrl("  HTTPS://Example.COM:443/docs/#intro  "),
      "https://example.com/docs"
    );
    assert.equal(normalizeResultUrl("https://example.com/"), "https://example.com/");
    assert.equal(normalizeResultUrl("https://example.com/docs/"), "https://example.com/docs");
    assert.equal(normalizeResultUrl("http://example.com:80/a"), "http://example.com/a");
  });

  test("returns null for missing or non-http URLs", () => {
    assert.equal(normalizeResultUrl(undefined), null);
    assert.equal(normalizeResultUrl(""), null);
    assert.equal(normalizeResultUrl("   "), null);
    assert.equal(normalizeResultUrl("not a url"), null);
    assert.equal(normalizeResultUrl("ftp://example.com/file"), null);
  });
});

describe("compareSnapshots", () => {
  test("reports shared and unique sources with rank changes for reordered results", () => {
    const a = createComparisonSnapshot(
      makeResponse({
        traceId: "trace-a",
        latencyMs: 120,
        priceUsd: 0.01,
        items: [
          item("https://a.example/one", "One"),
          item("https://a.example/two", "Two"),
          item("https://a.example/three", "Three")
        ]
      }),
      { id: "a" }
    );
    const b = createComparisonSnapshot(
      makeResponse({
        traceId: "trace-b",
        latencyMs: 150,
        priceUsd: 0.02,
        items: [
          item("https://a.example/two", "Two"),
          item("https://a.example/one", "One"),
          item("https://b.example/four", "Four")
        ]
      }),
      { id: "b" }
    );

    const comparison = compareSnapshots(a, b);

    assert.deepEqual(
      comparison.sharedSources.map((source) => [
        source.url,
        source.rankA,
        source.rankB,
        source.delta,
        source.direction
      ]),
      [
        ["https://a.example/one", 1, 2, 1, "down"],
        ["https://a.example/two", 2, 1, -1, "up"]
      ]
    );
    assert.deepEqual(
      comparison.uniqueToA.map((source) => source.url),
      ["https://a.example/three"]
    );
    assert.deepEqual(
      comparison.uniqueToB.map((source) => source.url),
      ["https://b.example/four"]
    );
    assert.equal(comparison.latencyDeltaMs, 30);
    assert.equal(comparison.priceDeltaUsd, 0.01);
  });

  test("deduplicates repeated URLs and compares them by normalized form", () => {
    const a = createComparisonSnapshot(
      makeResponse({
        items: [
          item("https://Example.com/docs/", "Docs"),
          item("https://example.com/docs#section", "Docs again"),
          item("https://example.com:443/docs", "Docs third")
        ]
      }),
      { id: "a" }
    );
    const b = createComparisonSnapshot(
      makeResponse({
        items: [item("https://example.com/docs", "Docs B")]
      }),
      { id: "b" }
    );

    assert.equal(a.sources.length, 1);
    assert.equal(a.sources[0].rank, 1);
    assert.equal(a.duplicateUrlCount, 2);

    const comparison = compareSnapshots(a, b);
    assert.equal(comparison.sharedSources.length, 1);
    assert.equal(comparison.sharedSources[0].rankA, 1);
    assert.equal(comparison.sharedSources[0].rankB, 1);
    assert.equal(comparison.sharedSources[0].direction, "same");
    assert.deepEqual(comparison.uniqueToA, []);
    assert.deepEqual(comparison.uniqueToB, []);
  });

  test("handles missing metadata without throwing or fabricating matches", () => {
    const a = createComparisonSnapshot(
      makeResponse({
        priceUsd: null,
        latencyMs: null,
        items: [
          { title: "No URL", snippet: "", score: 1 },
          { url: "", title: "Empty URL", snippet: "", score: 1 },
          null,
          item("https://example.com/ok", "")
        ]
      }),
      { id: "a" }
    );
    const b = createComparisonSnapshot(
      makeResponse({ priceUsd: undefined, latencyMs: undefined, items: undefined }),
      { id: "b" }
    );

    assert.equal(a.missingUrlCount, 3);
    assert.equal(a.sources.length, 1);
    assert.equal(a.sources[0].title, "https://example.com/ok");
    assert.equal(a.priceUsd, null);
    assert.equal(a.latencyMs, null);
    assert.deepEqual(b.sources, []);
    assert.equal(b.duplicateUrlCount, 0);

    const comparison = compareSnapshots(a, b);
    assert.equal(comparison.sharedSources.length, 0);
    assert.equal(comparison.latencyDeltaMs, null);
    assert.equal(comparison.priceDeltaUsd, null);
    assert.equal(comparison.uniqueToA.length, 1);
  });

  test("shows clear fallback badges for live, fallback and unavailable results", () => {
    const live = createComparisonSnapshot(makeResponse({ source: "live" }), { id: "live" });
    const fallback = createComparisonSnapshot(
      makeResponse({
        source: "deterministic-fallback",
        usedFallback: true,
        fallbackReason: "timeout"
      }),
      { id: "fallback" }
    );
    const unavailable = createComparisonSnapshot(
      makeResponse({
        source: "unavailable",
        usedFallback: true,
        fallbackReason: "missing-fallback"
      }),
      { id: "unavailable" }
    );

    assert.deepEqual(fallbackBadgeFor(live), { state: "live", label: "Live", reason: null });
    assert.deepEqual(fallbackBadgeFor(fallback), {
      state: "fallback",
      label: "Fallback · timeout",
      reason: "timeout"
    });
    assert.equal(fallbackBadgeFor(unavailable).state, "unavailable");
    assert.equal(fallbackBadgeFor(unavailable).reason, "missing-fallback");

    const comparison = compareSnapshots(live, fallback);
    assert.equal(comparison.fallbackA.state, "live");
    assert.equal(comparison.fallbackB.state, "fallback");
  });
});

describe("QueryComparisonStore", () => {
  test("keeps two explicitly selected results and builds the comparison", () => {
    const store = new QueryComparisonStore();
    const first = store.retain(
      makeResponse({ traceId: "t1", items: [item("https://x.example/a", "A")] })
    );
    const second = store.retain(
      makeResponse({ traceId: "t2", items: [item("https://x.example/a", "A")] })
    );

    assert.equal(store.results.length, 2);
    assert.equal(store.comparison, null);

    assert.equal(store.select("a", first.id), true);
    assert.equal(store.select("b", second.id), true);
    assert.ok(store.comparison);
    assert.equal(store.comparison?.sharedSources.length, 1);

    // Selecting a retained id for the other slot moves it instead of duplicating.
    store.select("b", first.id);
    assert.equal(store.selected.aId, null);
    assert.equal(store.selected.bId, first.id);
    assert.equal(store.comparison, null);
  });

  test("clears the comparison but keeps retained results in memory", () => {
    const store = new QueryComparisonStore();
    const first = store.retain(makeResponse({ traceId: "t1" }));
    const second = store.retain(makeResponse({ traceId: "t2" }));
    store.select("a", first.id);
    store.select("b", second.id);
    assert.ok(store.comparison);

    store.clearComparison();
    assert.deepEqual(store.selected, { aId: null, bId: null });
    assert.equal(store.comparison, null);
    assert.equal(store.results.length, 2);
  });

  test("discards retained data on session reset without rerunning paid calls", () => {
    const store = new QueryComparisonStore();
    const first = store.retain(makeResponse({ traceId: "t1" }));
    const second = store.retain(makeResponse({ traceId: "t2" }));
    store.select("a", first.id);
    store.select("b", second.id);
    assert.ok(store.comparison);

    store.resetSession();
    assert.deepEqual(store.results, []);
    assert.deepEqual(store.selected, { aId: null, bId: null });
    assert.equal(store.comparison, null);
    assert.equal(store.select("a", first.id), false);

    const next = store.retain(makeResponse({ traceId: "t3" }));
    assert.equal(next.id, "result-1");
  });

  test("bounds the retained result list", () => {
    const store = new QueryComparisonStore();
    for (let index = 0; index < MAX_RETAINED_RESULTS + 3; index++) {
      store.retain(makeResponse({ traceId: `t${index}` }));
    }
    assert.equal(store.results.length, MAX_RETAINED_RESULTS);
    assert.equal(store.results[0].id, "result-4");
  });
});
