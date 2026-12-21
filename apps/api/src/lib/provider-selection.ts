import type { ProviderDefinition, QueryMode } from "@query402/shared";
import {
  priceUsdToUnits,
  providers,
  unitsToUsdString,
  validateProviderCatalog
} from "./pricing.js";

export const MAX_WORKLOAD_PER_MODE = 1_000_000;
const MODES: QueryMode[] = ["search", "news", "scrape"];

export interface ProviderSelectionInput {
  workload: Partial<Record<QueryMode, number>>;
  maxPriceUnits?: number;
  maxLatencyMs?: number;
}

export interface RankedProvider {
  providerId: string;
  priceUnits: number;
  priceUsd: string;
  latencyEstimateMs: number;
  qualityScore: number;
  projectedCostUnits: number;
  projectedCostUsd: string;
}

export interface ExcludedProvider {
  providerId: string;
  reasons: string[];
}

export interface ModeSelection {
  mode: QueryMode;
  count: number;
  ranked: RankedProvider[];
  selectedProviderId: string | null;
  projectedCostUnits: number | null;
  projectedCostUsd: string | null;
  excluded: ExcludedProvider[];
}

export interface ProviderSelectionReport {
  modes: ModeSelection[];
  uncoveredModes: QueryMode[];
  totalProjectedCostUnits: number;
  totalProjectedCostUsd: string;
  constraints: { maxPriceUnits: number | null; maxLatencyMs: number | null };
}

function validateInput(input: ProviderSelectionInput): Record<QueryMode, number> {
  const workload = { search: 0, news: 0, scrape: 0 } as Record<QueryMode, number>;
  for (const [mode, count] of Object.entries(input.workload)) {
    if (!MODES.includes(mode as QueryMode)) throw new Error(`Unknown mode: ${mode}`);
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_WORKLOAD_PER_MODE) {
      throw new Error(
        `Workload count for ${mode} must be an integer between 0 and ${MAX_WORKLOAD_PER_MODE}`
      );
    }
    workload[mode as QueryMode] = count;
  }
  if (MODES.every((mode) => workload[mode] === 0)) {
    throw new Error("Workload must include at least one query");
  }
  if (
    input.maxPriceUnits !== undefined &&
    (!Number.isSafeInteger(input.maxPriceUnits) || input.maxPriceUnits < 0)
  ) {
    throw new Error("Price ceiling must be a non-negative integer number of USD units");
  }
  if (
    input.maxLatencyMs !== undefined &&
    (!Number.isSafeInteger(input.maxLatencyMs) || input.maxLatencyMs < 0)
  ) {
    throw new Error("Latency ceiling must be a non-negative integer number of milliseconds");
  }
  return workload;
}

function validateCatalog(catalog: readonly ProviderDefinition[]): void {
  validateProviderCatalog(catalog);
  for (const provider of catalog) {
    if (!provider.id || !MODES.includes(provider.category)) {
      throw new Error(`Invalid catalog entry: ${provider.id || "(missing id)"}`);
    }
    if (!Number.isFinite(provider.priceUsd) || provider.priceUsd < 0) {
      throw new Error(`Provider ${provider.id} has an invalid price`);
    }
    priceUsdToUnits(provider.priceUsd);
    if (!Number.isSafeInteger(provider.latencyEstimateMs) || provider.latencyEstimateMs < 0) {
      throw new Error(`Provider ${provider.id} has an invalid latency estimate`);
    }
    if (!Number.isFinite(provider.qualityScore) || typeof provider.enabled !== "boolean") {
      throw new Error(`Provider ${provider.id} has invalid catalog fields`);
    }
  }
}

/** Rank catalog providers against a local workload; executes nothing and changes no routing. */
export function buildProviderSelectionReport(
  input: ProviderSelectionInput,
  catalog: readonly ProviderDefinition[] = providers
): ProviderSelectionReport {
  const workload = validateInput(input);
  validateCatalog(catalog);

  const modes = MODES.filter((mode) => workload[mode] > 0).map((mode): ModeSelection => {
    const ranked: RankedProvider[] = [];
    const excluded: ExcludedProvider[] = [];
    for (const provider of catalog.filter((entry) => entry.category === mode)) {
      const priceUnits = priceUsdToUnits(provider.priceUsd);
      const reasons: string[] = [];
      if (!provider.enabled) reasons.push("disabled");
      if (input.maxPriceUnits !== undefined && priceUnits > input.maxPriceUnits) {
        reasons.push(
          `price ${unitsToUsdString(priceUnits)} exceeds ceiling ${unitsToUsdString(input.maxPriceUnits)}`
        );
      }
      if (input.maxLatencyMs !== undefined && provider.latencyEstimateMs > input.maxLatencyMs) {
        reasons.push(
          `estimated latency ${provider.latencyEstimateMs}ms exceeds ceiling ${input.maxLatencyMs}ms`
        );
      }
      if (reasons.length > 0) {
        excluded.push({ providerId: provider.id, reasons });
        continue;
      }
      const projectedCostUnits = priceUnits * workload[mode];
      if (!Number.isSafeInteger(projectedCostUnits)) {
        throw new Error(`Projected cost for ${provider.id} exceeds the safe integer range`);
      }
      ranked.push({
        providerId: provider.id,
        priceUnits,
        priceUsd: unitsToUsdString(priceUnits),
        latencyEstimateMs: provider.latencyEstimateMs,
        qualityScore: provider.qualityScore,
        projectedCostUnits,
        projectedCostUsd: unitsToUsdString(projectedCostUnits)
      });
    }
    ranked.sort(
      (a, b) =>
        a.priceUnits - b.priceUnits ||
        a.latencyEstimateMs - b.latencyEstimateMs ||
        b.qualityScore - a.qualityScore ||
        a.providerId.localeCompare(b.providerId)
    );
    excluded.sort((a, b) => a.providerId.localeCompare(b.providerId));
    const selected = ranked[0] ?? null;
    return {
      mode,
      count: workload[mode],
      ranked,
      selectedProviderId: selected?.providerId ?? null,
      projectedCostUnits: selected?.projectedCostUnits ?? null,
      projectedCostUsd: selected?.projectedCostUsd ?? null,
      excluded
    };
  });

  const totalProjectedCostUnits = modes.reduce(
    (sum, mode) => sum + (mode.projectedCostUnits ?? 0),
    0
  );
  if (!Number.isSafeInteger(totalProjectedCostUnits)) {
    throw new Error("Total projected cost exceeds the safe integer range");
  }
  return {
    modes,
    uncoveredModes: modes.filter((mode) => !mode.selectedProviderId).map((mode) => mode.mode),
    totalProjectedCostUnits,
    totalProjectedCostUsd: unitsToUsdString(totalProjectedCostUnits),
    constraints: {
      maxPriceUnits: input.maxPriceUnits ?? null,
      maxLatencyMs: input.maxLatencyMs ?? null
    }
  };
}

export function formatProviderSelectionReport(report: ProviderSelectionReport): string {
  const lines: string[] = [];
  for (const mode of report.modes) {
    lines.push(`${mode.mode}: ${mode.count} quer${mode.count === 1 ? "y" : "ies"}`);
    if (mode.ranked.length === 0) lines.push("  no eligible provider (uncovered)");
    mode.ranked.forEach((provider, index) => {
      lines.push(
        `  ${index + 1}. ${provider.providerId} — ${provider.priceUsd}/query, ~${provider.latencyEstimateMs}ms, projected ${provider.projectedCostUsd}`
      );
    });
    for (const excluded of mode.excluded) {
      lines.push(`  excluded ${excluded.providerId}: ${excluded.reasons.join("; ")}`);
    }
  }
  lines.push(`total projected cost (covered modes): ${report.totalProjectedCostUsd}`);
  lines.push(`uncovered modes: ${report.uncoveredModes.join(", ") || "none"}`);
  return lines.join("\n");
}
