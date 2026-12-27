import type { QueryMode } from "@query402/shared";

/** Rendered whenever the catalog does not publish a value. */
export const UNKNOWN_VALUE = "unknown";
export const DEFAULT_COMPARISON_LIMIT = 5;
export const MAX_COMPARISON_LIMIT = 10;

const QUERY_MODES: readonly QueryMode[] = ["search", "news", "scrape"];
const SOURCE_LABELS: Record<string, string> = {
  live: "Live data",
  "deterministic-fallback": "Deterministic fallback",
  unavailable: "Unavailable"
};
const PROVENANCE_LABELS: Record<string, string> = {
  live: "Live results",
  fallback: "Fallback results",
  mock: "Mock results",
  unknown: "Unknown provenance"
};

/**
 * Catalog entry as received from the API. Fields are intentionally loose: a
 * comparison must be able to show "unknown" instead of assuming a value when
 * metadata is missing or malformed.
 */
export interface ProviderComparisonInput {
  id?: unknown;
  name?: unknown;
  category?: unknown;
  priceUsd?: unknown;
  description?: unknown;
  latencyEstimateMs?: unknown;
  qualityScore?: unknown;
  sourceType?: unknown;
  provenance?: unknown;
  enabled?: unknown;
  slaBadge?: unknown;
  slaBadges?: unknown;
}

export interface ProviderComparisonFeature {
  id: "data-source" | "provenance" | "payment" | "latency" | "quality";
  label: string;
  known: boolean;
}

export interface ProviderComparisonRow {
  id: string;
  name: string | null;
  nameLabel: string;
  mode: QueryMode;
  priceUsd: number | null;
  priceLabel: string;
  enabled: boolean | null;
  enabledLabel: string;
  sourceType: string | null;
  sourceLabel: string;
  provenance: string | null;
  provenanceLabel: string;
  latencyEstimateMs: number | null;
  latencyLabel: string;
  qualityScore: number | null;
  qualityLabel: string;
  reliabilityBand: string | null;
  reliabilityLabel: string;
  paymentMode: string | null;
  paymentLabel: string;
  features: ProviderComparisonFeature[];
  unknownFields: string[];
}

export type ProviderComparisonSkipReason = "missing-id" | "unknown-mode";

export interface ProviderComparisonResult {
  mode: QueryMode;
  limit: number;
  totalMatching: number;
  truncated: boolean;
  rows: ProviderComparisonRow[];
  skipped: Array<{ index: number; reason: ProviderComparisonSkipReason }>;
  unknownRowCount: number;
}

export interface BuildProviderComparisonOptions {
  limit?: number;
  /** Keeps the provider currently in the query form visible inside the bound. */
  selectedProviderId?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readNonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readMode(value: unknown): QueryMode | null {
  return typeof value === "string" && (QUERY_MODES as readonly string[]).includes(value)
    ? (value as QueryMode)
    : null;
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Exact catalog price label: never rounds a real price to "unknown" or zero. */
export function formatProviderPrice(priceUsd: number): string {
  const trimmed = priceUsd.toFixed(6).replace(/\.?0+$/, "");
  return `$${trimmed}`;
}

export function comparisonOptionId(providerId: string): string {
  return `provider-compare-option-${providerId.replace(/[^a-zA-Z0-9_.:-]/g, "-")}`;
}

interface ReliabilityIndicators {
  band: string | null;
  label: string | null;
  paymentMode: string | null;
}

function readReliability(provider: ProviderComparisonInput): ReliabilityIndicators {
  const badge = isRecord(provider.slaBadge) ? provider.slaBadge : null;
  const badges = isRecord(provider.slaBadges) ? provider.slaBadges : null;

  // Reliability uses the dashboard summary when published; payment mode uses
  // the canonical per-provider badge, which is never a blanket "x402".
  return {
    band:
      readNonEmptyString(badges?.reliabilityBand) ??
      readNonEmptyString(badge?.reliabilityBand) ??
      null,
    label: readNonEmptyString(badges?.reliabilityLabel) ?? null,
    paymentMode:
      readNonEmptyString(badge?.paymentMode) ?? readNonEmptyString(badges?.paymentMode) ?? null
  };
}

function buildRow(
  id: string,
  mode: QueryMode,
  provider: ProviderComparisonInput
): ProviderComparisonRow {
  const name = readNonEmptyString(provider.name);
  const priceUsd = readNonNegativeNumber(provider.priceUsd);
  const latencyEstimateMs = readNonNegativeNumber(provider.latencyEstimateMs);
  const qualityScore = readNonNegativeNumber(provider.qualityScore);
  const sourceType = readNonEmptyString(provider.sourceType);
  const provenance = readNonEmptyString(provider.provenance);
  const enabled = typeof provider.enabled === "boolean" ? provider.enabled : null;
  const reliability = readReliability(provider);

  const sourceLabel = (sourceType && SOURCE_LABELS[sourceType]) ?? UNKNOWN_VALUE;
  const provenanceLabel = (provenance && PROVENANCE_LABELS[provenance]) ?? UNKNOWN_VALUE;
  const paymentLabel = reliability.paymentMode ?? UNKNOWN_VALUE;
  const latencyLabel = latencyEstimateMs === null ? UNKNOWN_VALUE : `${latencyEstimateMs}ms`;
  const qualityLabel = qualityScore === null ? UNKNOWN_VALUE : `Q${qualityScore}`;
  const reliabilityLabel = reliability.label ?? reliability.band ?? UNKNOWN_VALUE;

  const unknownFields: string[] = [];
  if (name === null) unknownFields.push("name");
  if (priceUsd === null) unknownFields.push("priceUsd");
  if (sourceType === null) unknownFields.push("sourceType");
  if (provenance === null) unknownFields.push("provenance");
  if (enabled === null) unknownFields.push("enabled");
  if (latencyEstimateMs === null) unknownFields.push("latencyEstimateMs");
  if (qualityScore === null) unknownFields.push("qualityScore");
  if (reliability.band === null && reliability.label === null) unknownFields.push("reliability");
  if (reliability.paymentMode === null) unknownFields.push("paymentMode");
  unknownFields.sort(compareIds);

  return {
    id,
    name,
    nameLabel: name ?? UNKNOWN_VALUE,
    mode,
    priceUsd,
    priceLabel: priceUsd === null ? UNKNOWN_VALUE : formatProviderPrice(priceUsd),
    enabled,
    enabledLabel: enabled === null ? UNKNOWN_VALUE : enabled ? "Enabled" : "Disabled",
    sourceType,
    sourceLabel,
    provenance,
    provenanceLabel,
    latencyEstimateMs,
    latencyLabel,
    qualityScore,
    qualityLabel,
    reliabilityBand: reliability.band,
    reliabilityLabel,
    paymentMode: reliability.paymentMode,
    paymentLabel,
    features: [
      { id: "data-source", label: sourceLabel, known: sourceType !== null },
      { id: "provenance", label: provenanceLabel, known: provenance !== null },
      { id: "payment", label: paymentLabel, known: reliability.paymentMode !== null },
      { id: "latency", label: latencyLabel, known: latencyEstimateMs !== null },
      { id: "quality", label: qualityLabel, known: qualityScore !== null }
    ],
    unknownFields
  };
}

function clampLimit(limit: number | undefined): number {
  const value = limit ?? DEFAULT_COMPARISON_LIMIT;
  if (!Number.isFinite(value)) return DEFAULT_COMPARISON_LIMIT;
  return Math.min(Math.max(Math.trunc(value), 1), MAX_COMPARISON_LIMIT);
}

function compareRows(a: ProviderComparisonRow, b: ProviderComparisonRow): number {
  if (a.priceUsd !== b.priceUsd) {
    if (a.priceUsd === null) return 1;
    if (b.priceUsd === null) return -1;
    return a.priceUsd - b.priceUsd;
  }
  return compareIds(a.id, b.id);
}

/**
 * Bounded, deterministic comparison of the providers that support `mode`.
 * Entries without a usable id or mode are reported in `skipped` instead of
 * being dropped silently.
 */
export function buildProviderComparison(
  providers: readonly ProviderComparisonInput[],
  mode: QueryMode,
  options: BuildProviderComparisonOptions = {}
): ProviderComparisonResult {
  const limit = clampLimit(options.limit);
  const skipped: Array<{ index: number; reason: ProviderComparisonSkipReason }> = [];
  const matching: ProviderComparisonRow[] = [];

  providers.forEach((provider, index) => {
    if (!isRecord(provider)) {
      skipped.push({ index, reason: "missing-id" });
      return;
    }

    const id = readNonEmptyString(provider.id);
    if (!id) {
      skipped.push({ index, reason: "missing-id" });
      return;
    }

    const category = readMode(provider.category);
    if (category === null) {
      skipped.push({ index, reason: "unknown-mode" });
      return;
    }
    if (category !== mode) {
      return;
    }

    matching.push(buildRow(id, category, provider));
  });

  matching.sort(compareRows);

  const rows = matching.slice(0, limit);
  const selectedId = options.selectedProviderId ?? null;
  if (selectedId && !rows.some((row) => row.id === selectedId)) {
    const pinned = matching.find((row) => row.id === selectedId);
    if (pinned) {
      if (rows.length < limit) {
        rows.push(pinned);
      } else {
        rows[rows.length - 1] = pinned;
      }
      rows.sort(compareRows);
    }
  }

  return {
    mode,
    limit,
    totalMatching: matching.length,
    truncated: matching.length > rows.length,
    rows,
    skipped,
    unknownRowCount: rows.filter((row) => row.unknownFields.length > 0).length
  };
}

export interface ProviderSelectionReconciliation {
  selectedProviderId: string | null;
  changed: boolean;
  reason: "kept" | "default" | "first-available" | "none";
}

export function isSelectableProvider(provider: ProviderComparisonInput, mode: QueryMode): boolean {
  if (!isRecord(provider)) return false;
  if (!readNonEmptyString(provider.id)) return false;
  if (readMode(provider.category) !== mode) return false;
  return provider.enabled !== false;
}

/**
 * Keep the current selection when it still supports the mode; otherwise fall
 * back to the mode default, then to the first selectable provider.
 */
export function reconcileProviderSelection(input: {
  providers: readonly ProviderComparisonInput[];
  mode: QueryMode;
  selectedProviderId: string | null;
  defaultProviderId?: string | null;
}): ProviderSelectionReconciliation {
  // An empty catalog carries no information yet (for example before the first
  // load), so it must not invalidate the current selection.
  if (input.providers.length === 0) {
    return { selectedProviderId: input.selectedProviderId, changed: false, reason: "kept" };
  }

  const selectableIds = input.providers
    .filter((provider) => isSelectableProvider(provider, input.mode))
    .map((provider) => readNonEmptyString(provider.id)!);

  const current = input.selectedProviderId;
  if (current && selectableIds.includes(current)) {
    return { selectedProviderId: current, changed: false, reason: "kept" };
  }

  const fallbackDefault = input.defaultProviderId ?? null;
  if (fallbackDefault && selectableIds.includes(fallbackDefault)) {
    return {
      selectedProviderId: fallbackDefault,
      changed: fallbackDefault !== current,
      reason: "default"
    };
  }

  if (selectableIds.length > 0) {
    return {
      selectedProviderId: selectableIds[0],
      changed: selectableIds[0] !== current,
      reason: "first-available"
    };
  }

  return { selectedProviderId: null, changed: current !== null, reason: "none" };
}

export function resolveComparisonFocus(
  rows: readonly ProviderComparisonRow[],
  focusedProviderId: string | null,
  preferredProviderId?: string | null
): string | null {
  if (focusedProviderId && rows.some((row) => row.id === focusedProviderId)) {
    return focusedProviderId;
  }
  if (preferredProviderId && rows.some((row) => row.id === preferredProviderId)) {
    return preferredProviderId;
  }
  return rows.length > 0 ? rows[0].id : null;
}

export type ProviderComparisonAction = "none" | "transfer" | "clear";

export interface ProviderComparisonKeyResult {
  focusedProviderId: string | null;
  action: ProviderComparisonAction;
}

/**
 * Keyboard contract for the comparison listbox: arrows/Home/End move the
 * focused option, Enter or Space transfers the focused provider into the query
 * form, Escape clears the focus. No key ever starts a paid query.
 */
export function handleProviderComparisonKey(input: {
  rows: readonly ProviderComparisonRow[];
  focusedProviderId: string | null;
  key: string;
}): ProviderComparisonKeyResult {
  const { rows, key } = input;

  if (rows.length === 0) {
    return { focusedProviderId: null, action: key === "Escape" ? "clear" : "none" };
  }

  const currentIndex = input.focusedProviderId
    ? rows.findIndex((row) => row.id === input.focusedProviderId)
    : -1;
  const index = currentIndex === -1 ? 0 : currentIndex;

  switch (key) {
    case "ArrowDown":
      return { focusedProviderId: rows[Math.min(index + 1, rows.length - 1)].id, action: "none" };
    case "ArrowUp":
      return { focusedProviderId: rows[Math.max(index - 1, 0)].id, action: "none" };
    case "Home":
      return { focusedProviderId: rows[0].id, action: "none" };
    case "End":
      return { focusedProviderId: rows[rows.length - 1].id, action: "none" };
    case "Enter":
    case " ":
      return { focusedProviderId: rows[index].id, action: "transfer" };
    case "Escape":
      return { focusedProviderId: null, action: "clear" };
    default:
      return { focusedProviderId: rows[index].id, action: "none" };
  }
}

export interface ProviderSelectionTransfer {
  providerId: string;
  mode: QueryMode;
  /** Explicit contract: a transfer only fills the form, it never pays. */
  submitsQuery: false;
}

/**
 * Move a comparison row into the existing query form. The caller only applies
 * the selection; nothing here dispatches a query or a payment.
 */
export function transferProviderSelection(input: {
  rows: readonly ProviderComparisonRow[];
  mode: QueryMode;
  providerId: string;
  onSelect: (providerId: string) => void;
}): ProviderSelectionTransfer {
  const row = input.rows.find((candidate) => candidate.id === input.providerId);
  if (!row) {
    throw new Error(`Provider "${input.providerId}" is not part of the ${input.mode} comparison`);
  }
  if (row.enabled === false) {
    throw new Error(`Provider "${input.providerId}" is disabled and cannot be selected`);
  }

  input.onSelect(row.id);

  return { providerId: row.id, mode: input.mode, submitsQuery: false };
}
