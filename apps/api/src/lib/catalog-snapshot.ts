import type { Provenance, QueryMode, SourceType } from "@query402/shared";
import {
  priceUsdToUnits,
  ProviderCatalogConflictError,
  unitsToUsdString,
  validateProviderCatalog
} from "./pricing.js";

export const CATALOG_SNAPSHOT_SCHEMA_VERSION = 1;

const QUERY_MODES: readonly QueryMode[] = ["search", "news", "scrape"];
const SOURCE_TYPES: readonly SourceType[] = ["live", "deterministic-fallback", "unavailable"];
const PROVENANCES: readonly Provenance[] = ["mock", "fallback", "live", "unknown"];

const DISPLAY_FIELDS = ["name", "description"] as const;
const METADATA_FIELDS = [
  "enabled",
  "sourceType",
  "provenance",
  "latencyEstimateMs",
  "qualityScore"
] as const;

/** Normalized provider entry from a local configuration snapshot. */
export interface CatalogSnapshotProvider {
  id: string;
  name: string | null;
  description: string | null;
  category: QueryMode;
  priceUsd: number;
  /** Exact catalog price in integer micro-USD. */
  priceUnits: number;
  enabled: boolean;
  sourceType: SourceType | null;
  provenance: Provenance | null;
  latencyEstimateMs: number | null;
  qualityScore: number | null;
}

export interface CatalogSnapshot {
  /** Human label for the snapshot (usually the file path). */
  label: string;
  providers: CatalogSnapshotProvider[];
}

export class CatalogSnapshotValidationError extends Error {
  readonly code = "invalid_catalog_snapshot" as const;

  constructor(
    readonly label: string,
    readonly issues: string[]
  ) {
    super(`Invalid catalog snapshot "${label}": ${issues.join("; ")}`);
    this.name = "CatalogSnapshotValidationError";
  }
}

export interface CatalogSnapshotProviderSummary {
  id: string;
  name: string | null;
  category: QueryMode;
  priceUsd: number;
  priceLabel: string;
  enabled: boolean;
}

export interface CatalogModeChange {
  id: string;
  from: QueryMode;
  to: QueryMode;
}

export interface CatalogPriceChange {
  id: string;
  fromUsd: number;
  toUsd: number;
  fromLabel: string;
  toLabel: string;
  /** Signed delta in integer micro-USD (candidate - baseline). */
  deltaUnits: number;
  deltaLabel: string;
  direction: "increase" | "decrease";
}

export interface CatalogDisplayChange {
  id: string;
  field: (typeof DISPLAY_FIELDS)[number];
  from: string | null;
  to: string | null;
}

export interface CatalogMetadataChange {
  id: string;
  field: (typeof METADATA_FIELDS)[number];
  from: string | number | boolean | null;
  to: string | number | boolean | null;
}

export interface CatalogSnapshotComparison {
  schemaVersion: typeof CATALOG_SNAPSHOT_SCHEMA_VERSION;
  baseline: { label: string; providerCount: number };
  candidate: { label: string; providerCount: number };
  added: CatalogSnapshotProviderSummary[];
  removed: CatalogSnapshotProviderSummary[];
  modeChanges: CatalogModeChange[];
  priceChanges: CatalogPriceChange[];
  displayChanges: CatalogDisplayChange[];
  metadataChanges: CatalogMetadataChange[];
  summary: {
    added: number;
    removed: number;
    modeChanges: number;
    priceChanges: number;
    displayChanges: number;
    metadataChanges: number;
  };
  changed: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Code-unit ordering keeps output independent of locale/ICU data. */
function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value);
}

function readOptionalString(
  raw: Record<string, unknown>,
  field: string,
  at: string,
  issues: string[]
): string | null {
  const value = raw[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    issues.push(`${at} field "${field}" must be a string when present`);
    return null;
  }
  return value;
}

function readOptionalNumber(
  raw: Record<string, unknown>,
  field: string,
  at: string,
  issues: string[]
): number | null {
  const value = raw[field];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    issues.push(`${at} field "${field}" must be a non-negative finite number when present`);
    return null;
  }
  return value;
}

function extractProviderEntries(raw: unknown, issues: string[]): unknown[] {
  if (Array.isArray(raw)) {
    return raw;
  }
  if (isRecord(raw) && Array.isArray(raw.providers)) {
    return raw.providers;
  }
  issues.push('snapshot must be a JSON array of providers or an object with a "providers" array');
  return [];
}

function parseProviderEntry(
  raw: unknown,
  index: number,
  issues: string[]
): CatalogSnapshotProvider | null {
  const position = `providers[${index}]`;
  if (!isRecord(raw)) {
    issues.push(`${position} must be an object`);
    return null;
  }

  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const at = id ? `${position} ("${id}")` : position;
  let valid = true;

  if (!id) {
    issues.push(`${at} must define a non-empty string "id"`);
    valid = false;
  }

  const category = raw.category;
  if (!isOneOf(category, QUERY_MODES)) {
    issues.push(
      `${at} has unsupported category ${JSON.stringify(category ?? null)}; expected one of ${QUERY_MODES.join(", ")}`
    );
    valid = false;
  }

  let priceUnits = Number.NaN;
  let priceUsd: number | null = null;
  if (typeof raw.priceUsd !== "number" || !Number.isFinite(raw.priceUsd) || raw.priceUsd < 0) {
    issues.push(`${at} must define a non-negative numeric "priceUsd"`);
    valid = false;
  } else {
    priceUsd = raw.priceUsd;
    try {
      priceUnits = priceUsdToUnits(priceUsd);
    } catch {
      issues.push(`${at} priceUsd ${priceUsd} is outside the safe integer micro-USD range`);
      valid = false;
    }
    if (Number.isFinite(priceUnits) && priceUnits === 0) {
      issues.push(
        `${at} priceUsd must be greater than zero; zero-priced providers cannot build an x402 challenge`
      );
      valid = false;
    }
  }

  const name = readOptionalString(raw, "name", at, issues);
  const description = readOptionalString(raw, "description", at, issues);
  const latencyEstimateMs = readOptionalNumber(raw, "latencyEstimateMs", at, issues);
  const qualityScore = readOptionalNumber(raw, "qualityScore", at, issues);

  let enabled = true;
  if (raw.enabled !== undefined && raw.enabled !== null) {
    if (typeof raw.enabled !== "boolean") {
      issues.push(`${at} field "enabled" must be a boolean when present`);
      valid = false;
    } else {
      enabled = raw.enabled;
    }
  }

  let sourceType: SourceType | null = null;
  if (raw.sourceType !== undefined && raw.sourceType !== null) {
    if (!isOneOf(raw.sourceType, SOURCE_TYPES)) {
      issues.push(
        `${at} has unsupported sourceType ${JSON.stringify(raw.sourceType)}; expected one of ${SOURCE_TYPES.join(", ")}`
      );
      valid = false;
    } else {
      sourceType = raw.sourceType;
    }
  }

  let provenance: Provenance | null = null;
  if (raw.provenance !== undefined && raw.provenance !== null) {
    if (!isOneOf(raw.provenance, PROVENANCES)) {
      issues.push(
        `${at} has unsupported provenance ${JSON.stringify(raw.provenance)}; expected one of ${PROVENANCES.join(", ")}`
      );
      valid = false;
    } else {
      provenance = raw.provenance;
    }
  }

  if (!valid || priceUsd === null || !isOneOf(category, QUERY_MODES)) {
    return null;
  }

  return {
    id,
    name,
    description,
    category,
    priceUsd,
    priceUnits,
    enabled,
    sourceType,
    provenance,
    latencyEstimateMs,
    qualityScore
  };
}

/**
 * Parse and validate a local snapshot with the same catalog rules the API
 * applies before publishing providers: unique stable IDs, a supported mode,
 * and a price that converts to a positive safe integer micro-USD amount.
 */
export function parseCatalogSnapshot(raw: unknown, label = "snapshot"): CatalogSnapshot {
  const issues: string[] = [];
  const entries = extractProviderEntries(raw, issues);
  const providers: CatalogSnapshotProvider[] = [];

  entries.forEach((entry, index) => {
    const provider = parseProviderEntry(entry, index, issues);
    if (provider) {
      providers.push(provider);
    }
  });

  if (issues.length === 0) {
    try {
      validateProviderCatalog(providers.map((provider) => ({ id: provider.id })));
    } catch (error) {
      if (error instanceof ProviderCatalogConflictError) {
        for (const id of error.providerIds) {
          issues.push(`duplicate provider id "${id}"`);
        }
      } else {
        throw error;
      }
    }
  }

  if (issues.length > 0) {
    throw new CatalogSnapshotValidationError(label, issues);
  }

  return {
    label,
    providers: [...providers].sort((a, b) => compareIds(a.id, b.id))
  };
}

function toSummary(provider: CatalogSnapshotProvider): CatalogSnapshotProviderSummary {
  return {
    id: provider.id,
    name: provider.name,
    category: provider.category,
    priceUsd: provider.priceUsd,
    priceLabel: unitsToUsdString(provider.priceUnits),
    enabled: provider.enabled
  };
}

function formatDeltaLabel(deltaUnits: number): string {
  const sign = deltaUnits > 0 ? "+" : "-";
  return `${sign}${unitsToUsdString(Math.abs(deltaUnits))}`;
}

function metadataValue(
  provider: CatalogSnapshotProvider,
  field: (typeof METADATA_FIELDS)[number]
): string | number | boolean | null {
  return provider[field];
}

function valuesDiffer(a: unknown, b: unknown): boolean {
  return a !== b;
}

/**
 * Compare two validated snapshots. Providers are matched by stable ID, so the
 * result never depends on array positions or display names.
 */
export function compareCatalogSnapshots(
  baseline: CatalogSnapshot,
  candidate: CatalogSnapshot
): CatalogSnapshotComparison {
  const baselineById = new Map(baseline.providers.map((provider) => [provider.id, provider]));
  const candidateById = new Map(candidate.providers.map((provider) => [provider.id, provider]));

  const added: CatalogSnapshotProviderSummary[] = [];
  const removed: CatalogSnapshotProviderSummary[] = [];
  const modeChanges: CatalogModeChange[] = [];
  const priceChanges: CatalogPriceChange[] = [];
  const displayChanges: CatalogDisplayChange[] = [];
  const metadataChanges: CatalogMetadataChange[] = [];

  for (const provider of candidate.providers) {
    if (!baselineById.has(provider.id)) {
      added.push(toSummary(provider));
    }
  }

  for (const provider of baseline.providers) {
    const next = candidateById.get(provider.id);
    if (!next) {
      removed.push(toSummary(provider));
      continue;
    }

    if (provider.category !== next.category) {
      modeChanges.push({ id: provider.id, from: provider.category, to: next.category });
    }

    if (provider.priceUnits !== next.priceUnits) {
      const deltaUnits = next.priceUnits - provider.priceUnits;
      priceChanges.push({
        id: provider.id,
        fromUsd: provider.priceUsd,
        toUsd: next.priceUsd,
        fromLabel: unitsToUsdString(provider.priceUnits),
        toLabel: unitsToUsdString(next.priceUnits),
        deltaUnits,
        deltaLabel: formatDeltaLabel(deltaUnits),
        direction: deltaUnits > 0 ? "increase" : "decrease"
      });
    }

    for (const field of DISPLAY_FIELDS) {
      if (valuesDiffer(provider[field], next[field])) {
        displayChanges.push({ id: provider.id, field, from: provider[field], to: next[field] });
      }
    }

    for (const field of METADATA_FIELDS) {
      const before = metadataValue(provider, field);
      const after = metadataValue(next, field);
      if (valuesDiffer(before, after)) {
        metadataChanges.push({ id: provider.id, field, from: before, to: after });
      }
    }
  }

  const sortById = <T extends { id: string }>(entries: T[]): T[] =>
    entries.sort((a, b) => compareIds(a.id, b.id));

  const sortByIdAndField = <T extends { id: string; field: string }>(entries: T[]): T[] =>
    entries.sort((a, b) => {
      const byId = compareIds(a.id, b.id);
      return byId !== 0 ? byId : compareIds(a.field, b.field);
    });

  sortById(added);
  sortById(removed);
  sortById(modeChanges);
  sortById(priceChanges);
  sortByIdAndField(displayChanges);
  sortByIdAndField(metadataChanges);

  const summary = {
    added: added.length,
    removed: removed.length,
    modeChanges: modeChanges.length,
    priceChanges: priceChanges.length,
    displayChanges: displayChanges.length,
    metadataChanges: metadataChanges.length
  };

  return {
    schemaVersion: CATALOG_SNAPSHOT_SCHEMA_VERSION,
    baseline: { label: baseline.label, providerCount: baseline.providers.length },
    candidate: { label: candidate.label, providerCount: candidate.providers.length },
    added,
    removed,
    modeChanges,
    priceChanges,
    displayChanges,
    metadataChanges,
    summary,
    changed: Object.values(summary).some((count) => count > 0)
  };
}

function quoteName(name: string | null): string {
  return name === null ? "(unnamed)" : JSON.stringify(name);
}

function pushEmpty(lines: string[], label: string): void {
  lines.push(`${label} (0)`);
  lines.push("  (none)");
}

function formatValue(value: string | number | boolean | null): string {
  if (value === null) return "unknown";
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

/** Render a readable, deterministic summary of a comparison. */
export function formatCatalogComparisonSummary(comparison: CatalogSnapshotComparison): string {
  const lines: string[] = [];
  lines.push("Catalog snapshot comparison");
  lines.push(
    `  baseline: ${comparison.baseline.label} (${comparison.baseline.providerCount} provider(s))`
  );
  lines.push(
    `  candidate: ${comparison.candidate.label} (${comparison.candidate.providerCount} provider(s))`
  );
  lines.push("");

  if (comparison.added.length === 0) {
    pushEmpty(lines, "Added");
  } else {
    lines.push(`Added (${comparison.added.length})`);
    for (const entry of comparison.added) {
      lines.push(
        `  + ${entry.id}: ${quoteName(entry.name)} (${entry.category}) ${entry.priceLabel}`
      );
    }
  }

  if (comparison.removed.length === 0) {
    pushEmpty(lines, "Removed");
  } else {
    lines.push(`Removed (${comparison.removed.length})`);
    for (const entry of comparison.removed) {
      lines.push(
        `  - ${entry.id}: ${quoteName(entry.name)} (${entry.category}) ${entry.priceLabel}`
      );
    }
  }

  if (comparison.modeChanges.length === 0) {
    pushEmpty(lines, "Mode changes");
  } else {
    lines.push(`Mode changes (${comparison.modeChanges.length})`);
    for (const change of comparison.modeChanges) {
      lines.push(`  ~ ${change.id}: ${change.from} -> ${change.to}`);
    }
  }

  if (comparison.priceChanges.length === 0) {
    pushEmpty(lines, "Price changes");
  } else {
    lines.push(`Price changes (${comparison.priceChanges.length})`);
    for (const change of comparison.priceChanges) {
      lines.push(
        `  ~ ${change.id}: ${change.fromLabel} -> ${change.toLabel} (${change.deltaLabel}, ${change.deltaUnits} micro-USD)`
      );
    }
  }

  if (comparison.displayChanges.length === 0) {
    pushEmpty(lines, "Display-only changes");
  } else {
    lines.push(`Display-only changes (${comparison.displayChanges.length})`);
    for (const change of comparison.displayChanges) {
      lines.push(
        `  ~ ${change.id} ${change.field}: ${formatValue(change.from)} -> ${formatValue(change.to)}`
      );
    }
  }

  if (comparison.metadataChanges.length === 0) {
    pushEmpty(lines, "Metadata changes");
  } else {
    lines.push(`Metadata changes (${comparison.metadataChanges.length})`);
    for (const change of comparison.metadataChanges) {
      lines.push(
        `  ~ ${change.id} ${change.field}: ${formatValue(change.from)} -> ${formatValue(change.to)}`
      );
    }
  }

  lines.push("");
  lines.push(
    `Result: ${comparison.changed ? "differences found" : "no differences"} (added ${comparison.summary.added}, removed ${comparison.summary.removed}, mode ${comparison.summary.modeChanges}, price ${comparison.summary.priceChanges}, display ${comparison.summary.displayChanges}, metadata ${comparison.summary.metadataChanges})`
  );

  return `${lines.join("\n")}\n`;
}

/** Deterministic JSON projection of a comparison (stable key and array order). */
export function serializeCatalogComparison(comparison: CatalogSnapshotComparison): string {
  return `${JSON.stringify(comparison, null, 2)}\n`;
}
