import test, { describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  fetchCatalog,
  getCachedCatalog,
  resetCatalogCacheForTest,
  type CatalogResponse
} from "./catalog.js";

function catalog(revision: string, priceUsd = 0.01): CatalogResponse {
  const provider = {
    id: "search.basic",
    name: "Basic Search",
    category: "search" as const,
    priceUsd,
    description: "test",
    latencyEstimateMs: 700,
    qualityScore: 75,
    sourceType: "deterministic-fallback" as const,
    provenance: "mock" as const,
    enabled: true
  };

  return {
    revision,
    updatedAt: "2026-01-01T00:00:00.000Z",
    providerCount: 1,
    providers: [provider] as CatalogResponse["providers"],
    byCategory: {
      search: [provider] as CatalogResponse["providers"],
      news: [],
      scrape: []
    }
  };
}

interface Call {
  url: string;
  ifNoneMatch: string | null;
}

function jsonResponse(body: unknown, status = 200, etag?: string): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (etag) {
    headers.etag = etag;
  }
  return new Response(status === 304 ? null : JSON.stringify(body), { status, headers });
}

describe("fetchCatalog", () => {
  beforeEach(() => {
    resetCatalogCacheForTest();
  });

  test("sends If-None-Match and reuses the cached catalog on 304", async () => {
    const calls: Call[] = [];
    const first = catalog("rev-1");
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        ifNoneMatch: new Headers(init?.headers).get("if-none-match")
      });
      return calls.length === 1
        ? jsonResponse(first, 200, '"rev-1"')
        : jsonResponse(null, 304, '"rev-1"');
    }) as typeof fetch;

    const initial = await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl });
    const revalidated = await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl });

    assert.equal(initial.revalidated, false);
    assert.equal(revalidated.revalidated, true);
    assert.equal(revalidated.catalog, initial.catalog);
    assert.equal(calls[0]?.ifNoneMatch, null);
    assert.equal(calls[1]?.ifNoneMatch, '"rev-1"');
  });

  test("replaces the cached catalog when the revision changes", async () => {
    const calls: Call[] = [];
    const versions = [catalog("rev-1"), catalog("rev-2", 0.02), catalog("rev-2", 0.02)];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(_url),
        ifNoneMatch: new Headers(init?.headers).get("if-none-match")
      });
      const next = versions[calls.length - 1]!;
      return jsonResponse(next, 200, `"${next.revision}"`);
    }) as typeof fetch;

    await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl });
    const changed = await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl });
    await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl });

    assert.equal(changed.catalog.revision, "rev-2");
    assert.equal(changed.catalog.providers[0]?.priceUsd, 0.02);
    assert.equal(calls[1]?.ifNoneMatch, '"rev-1"');
    assert.equal(calls[2]?.ifNoneMatch, '"rev-2"');
  });

  test("retries unconditionally when a 304 arrives with no cached copy", async () => {
    const calls: Call[] = [];
    const body = catalog("rev-1");
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(_url),
        ifNoneMatch: new Headers(init?.headers).get("if-none-match")
      });
      return calls.length === 1
        ? jsonResponse(null, 304, '"rev-1"')
        : jsonResponse(body, 200, '"rev-1"');
    }) as typeof fetch;

    const result = await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl });

    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.ifNoneMatch, null);
    assert.equal(result.catalog.revision, "rev-1");
    assert.equal(result.revalidated, false);
    assert.equal(getCachedCatalog("http://api.test")?.revision, "rev-1");
  });

  test("does not send a validator across API endpoint switches", async () => {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        ifNoneMatch: new Headers(init?.headers).get("if-none-match")
      });
      const revision = String(url).includes("api-b") ? "rev-b" : "rev-a";
      return jsonResponse(catalog(revision), 200, `"${revision}"`);
    }) as typeof fetch;

    await fetchCatalog({ apiBaseUrl: "http://api-a.test", fetchImpl });
    const switched = await fetchCatalog({ apiBaseUrl: "http://api-b.test", fetchImpl });

    assert.equal(calls[1]?.ifNoneMatch, null);
    assert.equal(switched.catalog.revision, "rev-b");
    assert.equal(getCachedCatalog("http://api-a.test"), null);
    assert.equal(getCachedCatalog("http://api-b.test")?.revision, "rev-b");
  });

  test("force bypasses the conditional request", async () => {
    const calls: Call[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(_url),
        ifNoneMatch: new Headers(init?.headers).get("if-none-match")
      });
      return jsonResponse(catalog("rev-1"), 200, '"rev-1"');
    }) as typeof fetch;

    await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl });
    await fetchCatalog({ apiBaseUrl: "http://api.test", fetchImpl, force: true });

    assert.equal(calls[1]?.ifNoneMatch, null);
  });
});
