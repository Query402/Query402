import type { ProviderCapability, ProviderDefinition, QueryMode } from "@query402/shared";
import { API_BASE_URL } from "./api.js";

export interface CatalogResponse {
  revision: string;
  updatedAt: string;
  providerCount: number;
  providers: ProviderDefinition[];
  byCategory: Record<QueryMode, ProviderDefinition[]>;
  capabilities?: ProviderCapability[];
}

interface CatalogCacheEntry {
  apiBaseUrl: string;
  revision: string;
  catalog: CatalogResponse;
}

let cachedCatalog: CatalogCacheEntry | null = null;

function normalizeApiBaseUrl(apiBaseUrl: string): string {
  return apiBaseUrl.trim().replace(/\/+$/, "");
}

/** Test helper: clear the in-memory catalog cache. */
export function resetCatalogCacheForTest(): void {
  cachedCatalog = null;
}

/** Return the cached catalog only when it belongs to the same API endpoint. */
export function getCachedCatalog(
  apiBaseUrl: string = API_BASE_URL
): { revision: string; catalog: CatalogResponse } | null {
  if (!cachedCatalog) {
    return null;
  }

  if (cachedCatalog.apiBaseUrl !== normalizeApiBaseUrl(apiBaseUrl)) {
    return null;
  }

  return { revision: cachedCatalog.revision, catalog: cachedCatalog.catalog };
}

async function readError(response: Response): Promise<Error> {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const payload = (await response.json()) as { error?: unknown; message?: unknown };
    if (typeof payload?.error === "string" && payload.error.length > 0) {
      return new Error(payload.error);
    }
    if (typeof payload?.message === "string" && payload.message.length > 0) {
      return new Error(payload.message);
    }
    return new Error(JSON.stringify(payload));
  }

  const text = await response.text();
  return new Error(text || `Catalog request failed: ${response.status}`);
}

function revisionFromResponse(catalog: CatalogResponse, response: Response): string {
  if (typeof catalog.revision === "string" && catalog.revision.length > 0) {
    return catalog.revision;
  }

  const etag = response.headers.get("etag");
  return etag ? etag.replace(/^W\//, "").replace(/^"(.*)"$/, "$1") : "";
}

export interface FetchCatalogOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Skip the conditional validator and always download the catalog. */
  force?: boolean;
}

export interface FetchCatalogResult {
  catalog: CatalogResponse;
  /** True when the server answered 304 and the cached copy was reused. */
  revalidated: boolean;
}

/**
 * Load the catalog with a conditional GET. The last catalog for this API
 * endpoint is kept in memory and reused on 304. A cache miss after a 304
 * retries unconditionally so the dashboard can recover from an evicted copy.
 */
export async function fetchCatalog(options: FetchCatalogOptions = {}): Promise<FetchCatalogResult> {
  const apiBaseUrl = normalizeApiBaseUrl(options.apiBaseUrl ?? API_BASE_URL);
  const fetchImpl = options.fetchImpl ?? fetch;

  if (cachedCatalog && cachedCatalog.apiBaseUrl !== apiBaseUrl) {
    cachedCatalog = null;
  }

  const buildHeaders = (conditional: boolean): Headers => {
    const headers = new Headers({ Accept: "application/json" });
    if (conditional && cachedCatalog?.revision) {
      headers.set("If-None-Match", `"${cachedCatalog.revision}"`);
    }
    return headers;
  };

  const url = `${apiBaseUrl}/api/catalog`;
  const conditional = !options.force && Boolean(cachedCatalog?.revision);
  let response = await fetchImpl(url, { headers: buildHeaders(conditional) });

  if (response.status === 304) {
    if (cachedCatalog && cachedCatalog.apiBaseUrl === apiBaseUrl) {
      return { catalog: cachedCatalog.catalog, revalidated: true };
    }

    // The validator outlived its cached body (for example after a cache reset).
    response = await fetchImpl(url, { headers: buildHeaders(false) });
  }

  if (!response.ok) {
    throw await readError(response);
  }

  const catalog = (await response.json()) as CatalogResponse;
  const revision = revisionFromResponse(catalog, response);
  cachedCatalog = { apiBaseUrl, revision, catalog };

  return { catalog, revalidated: false };
}
