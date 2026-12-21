import type { PaidQueryResponse } from "../types.js";

export type ComparisonSlot = "a" | "b";

export interface ComparisonSelection {
  aId: string | null;
  bId: string | null;
}

export interface ComparisonSource {
  /** Normalized result URL used as the identity key. */
  url: string;
  title: string;
  /** 1-based position in the original result list (first occurrence). */
  rank: number;
}

export interface ComparisonSnapshot {
  id: string;
  traceId: string;
  mode: string;
  providerId: string;
  providerName: string;
  priceUsd: number | null;
  latencyMs: number | null;
  timestamp: string | null;
  source: string;
  usedFallback: boolean;
  fallbackReason: string | null;
  circuitBreakerState: string | null;
  sources: ComparisonSource[];
  duplicateUrlCount: number;
  missingUrlCount: number;
}

export interface FallbackBadge {
  state: "live" | "fallback" | "unavailable";
  label: string;
  reason: string | null;
}

export interface SourceRankChange {
  url: string;
  titleA: string;
  titleB: string;
  rankA: number;
  rankB: number;
  /** rankB - rankA. Negative means the source moved up in B. */
  delta: number;
  direction: "up" | "down" | "same";
}

export interface QueryComparison {
  a: ComparisonSnapshot;
  b: ComparisonSnapshot;
  sharedSources: SourceRankChange[];
  uniqueToA: ComparisonSource[];
  uniqueToB: ComparisonSource[];
  rankChanges: SourceRankChange[];
  latencyDeltaMs: number | null;
  priceDeltaUsd: number | null;
  fallbackA: FallbackBadge;
  fallbackB: FallbackBadge;
}

export const MAX_RETAINED_RESULTS = 8;

/**
 * Normalize a result URL for source-coverage comparison: lowercase scheme and
 * host, drop default ports, drop fragments and trailing slashes. Invalid or
 * empty values return null so missing metadata never becomes a fake match.
 */
export function normalizeResultUrl(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    const protocol = url.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") {
      return null;
    }
    url.protocol = protocol;
    url.hostname = url.hostname.toLowerCase();
    if (
      (protocol === "http:" && url.port === "80") ||
      (protocol === "https:" && url.port === "443")
    ) {
      url.port = "";
    }
    url.hash = "";
    const pathname = url.pathname.replace(/\/+$/, "");
    url.pathname = pathname || "/";
    return url.toString();
  } catch {
    return null;
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function buildSources(items: unknown): {
  sources: ComparisonSource[];
  duplicateUrlCount: number;
  missingUrlCount: number;
} {
  if (!Array.isArray(items)) {
    return { sources: [], duplicateUrlCount: 0, missingUrlCount: 0 };
  }

  const seen = new Set<string>();
  const sources: ComparisonSource[] = [];
  let duplicateUrlCount = 0;
  let missingUrlCount = 0;

  items.forEach((item, index) => {
    const record =
      item !== null && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const url = normalizeResultUrl(record.url);
    if (!url) {
      missingUrlCount++;
      return;
    }
    if (seen.has(url)) {
      duplicateUrlCount++;
      return;
    }
    seen.add(url);
    const rawTitle = typeof record.title === "string" ? record.title.trim() : "";
    sources.push({
      url,
      title: rawTitle || url,
      rank: index + 1
    });
  });

  return { sources, duplicateUrlCount, missingUrlCount };
}

/**
 * Capture an in-memory comparison snapshot from a completed response.
 * No network call or payment is made: this only projects the response payload.
 */
export function createComparisonSnapshot(
  response: PaidQueryResponse,
  options: { id?: string; sequence?: number } = {}
): ComparisonSnapshot {
  const raw = (response ?? {}) as unknown as Record<string, unknown>;
  const result = (raw.result ?? {}) as Record<string, unknown>;
  const execution = (result.execution ?? {}) as Record<string, unknown>;
  const traceId = stringOrNull(result.traceId) ?? stringOrNull(raw.traceId) ?? "";
  const providerId = stringOrNull(result.providerId) ?? "unknown";
  const providerName = stringOrNull(result.providerName) ?? providerId;
  const source = stringOrNull(result.source) ?? "unavailable";
  const fallbackReason = stringOrNull(execution.fallbackReason);
  const usedFallback =
    typeof execution.usedFallback === "boolean" ? execution.usedFallback : source !== "live";
  const { sources, duplicateUrlCount, missingUrlCount } = buildSources(result.items);
  const fallbackId =
    options.id ??
    `result-${options.sequence ?? 1}-${traceId || stringOrNull(result.timestamp) || "trace"}`;

  return {
    id: fallbackId,
    traceId,
    mode: stringOrNull(result.mode) ?? "unknown",
    providerId,
    providerName,
    priceUsd: numberOrNull(result.priceUsd),
    latencyMs: numberOrNull(result.latencyMs),
    timestamp: stringOrNull(result.timestamp),
    source,
    usedFallback,
    fallbackReason,
    circuitBreakerState: stringOrNull(execution.circuitBreakerState),
    sources,
    duplicateUrlCount,
    missingUrlCount
  };
}

export function fallbackBadgeFor(snapshot: ComparisonSnapshot): FallbackBadge {
  if (snapshot.source === "live" && !snapshot.usedFallback) {
    return { state: "live", label: "Live", reason: null };
  }
  if (snapshot.source === "unavailable") {
    return {
      state: "unavailable",
      label: "Unavailable",
      reason: snapshot.fallbackReason
    };
  }
  return {
    state: "fallback",
    label: snapshot.fallbackReason ? `Fallback · ${snapshot.fallbackReason}` : "Fallback",
    reason: snapshot.fallbackReason
  };
}

function rankChangeOf(sourceA: ComparisonSource, sourceB: ComparisonSource): SourceRankChange {
  const delta = sourceB.rank - sourceA.rank;
  return {
    url: sourceA.url,
    titleA: sourceA.title,
    titleB: sourceB.title,
    rankA: sourceA.rank,
    rankB: sourceB.rank,
    delta,
    direction: delta < 0 ? "up" : delta > 0 ? "down" : "same"
  };
}

/** Compare two snapshots using normalized result URLs for source coverage. */
export function compareSnapshots(a: ComparisonSnapshot, b: ComparisonSnapshot): QueryComparison {
  const sourcesA = new Map(a.sources.map((source) => [source.url, source]));
  const sourcesB = new Map(b.sources.map((source) => [source.url, source]));

  const sharedSources: SourceRankChange[] = [];
  for (const sourceA of a.sources) {
    const sourceB = sourcesB.get(sourceA.url);
    if (sourceB) {
      sharedSources.push(rankChangeOf(sourceA, sourceB));
    }
  }

  const uniqueToA = a.sources.filter((source) => !sourcesB.has(source.url));
  const uniqueToB = b.sources.filter((source) => !sourcesA.has(source.url));

  return {
    a,
    b,
    sharedSources,
    uniqueToA,
    uniqueToB,
    rankChanges: sharedSources,
    latencyDeltaMs: a.latencyMs !== null && b.latencyMs !== null ? b.latencyMs - a.latencyMs : null,
    priceDeltaUsd:
      a.priceUsd !== null && b.priceUsd !== null ? roundUsd(b.priceUsd - a.priceUsd) : null,
    fallbackA: fallbackBadgeFor(a),
    fallbackB: fallbackBadgeFor(b)
  };
}

/**
 * In-memory store for explicitly selected completed results. Retained data is
 * never sent anywhere, and resetSession() discards everything on session
 * changes without rerunning any paid call.
 */
export class QueryComparisonStore {
  private entries: ComparisonSnapshot[] = [];
  private selection: ComparisonSelection = { aId: null, bId: null };
  private sequence = 0;

  retain(response: PaidQueryResponse): ComparisonSnapshot {
    this.sequence++;
    const snapshot = createComparisonSnapshot(response, {
      id: `result-${this.sequence}`,
      sequence: this.sequence
    });
    this.entries = [...this.entries, snapshot].slice(-MAX_RETAINED_RESULTS);
    return snapshot;
  }

  get results(): ComparisonSnapshot[] {
    return [...this.entries];
  }

  get selected(): ComparisonSelection {
    return { ...this.selection };
  }

  select(slot: ComparisonSlot, id: string): boolean {
    if (!this.entries.some((entry) => entry.id === id)) {
      return false;
    }
    const otherKey = slot === "a" ? "bId" : "aId";
    if (this.selection[otherKey] === id) {
      this.selection[otherKey] = null;
    }
    this.selection[slot === "a" ? "aId" : "bId"] = id;
    return true;
  }

  clearComparison(): void {
    this.selection = { aId: null, bId: null };
  }

  resetSession(): void {
    this.entries = [];
    this.selection = { aId: null, bId: null };
    this.sequence = 0;
  }

  get comparison(): QueryComparison | null {
    const a = this.entries.find((entry) => entry.id === this.selection.aId);
    const b = this.entries.find((entry) => entry.id === this.selection.bId);
    if (!a || !b) {
      return null;
    }
    return compareSnapshots(a, b);
  }
}
