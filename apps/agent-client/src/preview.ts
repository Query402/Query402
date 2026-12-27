import { z } from "zod";
import type { QueryMode } from "./cli.js";

export const MAX_PREVIEW_ROWS = 500;
const MAX_PREVIEW_COUNT = 10_000;
const USD_SCALE = 10_000_000n;

const catalogProviderSchema = z.object({
  id: z.string().min(1),
  category: z.enum(["search", "news", "scrape"]),
  priceUsd: z.number().positive(),
  enabled: z.boolean().optional()
});

const catalogSchema = z.object({
  providers: z.array(catalogProviderSchema).max(5_000)
});

export interface PreviewRow {
  row: number;
  provider: string | null;
  mode: QueryMode | null;
  count: number | null;
  unitPriceUsd: string | null;
  lineTotalUsd: string | null;
  cumulativeUsd: string;
  error: string | null;
  exceedsLimit: boolean;
}

export interface BatchPreview {
  limitUsd: string | null;
  totalQuotedUsd: string;
  firstOverLimitRow: number | null;
  validRows: number;
  invalidRows: number;
  rows: PreviewRow[];
}

function toUsdUnits(value: number | string, label: string): bigint {
  const source = String(value);
  const match = /^([+]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(source);
  if (!match || source.length > 128) {
    throw new Error(`${label} must be a non-negative decimal amount`);
  }
  const exponent = Number(match[4] ?? "0");
  const fraction = match[3] ?? "";
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 100) {
    throw new Error(`${label} is outside the supported range`);
  }

  const digits = BigInt(`${match[2]}${fraction}`);
  const scale = 7 + exponent - fraction.length;
  if (scale >= 0) return digits * 10n ** BigInt(scale);
  const divisor = 10n ** BigInt(-scale);
  return (digits + divisor / 2n) / divisor;
}

function formatUsd(units: bigint): string {
  const whole = units / USD_SCALE;
  const fraction = (units % USD_SCALE).toString().padStart(7, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function validMode(value: unknown): value is QueryMode {
  return value === "search" || value === "news" || value === "scrape";
}

export function previewBatch(
  catalogInput: unknown,
  batchInput: unknown,
  spendingLimit?: number | string
): BatchPreview {
  const catalogResult = catalogSchema.safeParse(catalogInput);
  if (!catalogResult.success) {
    throw new Error(`Invalid provider catalog: ${catalogResult.error.message}`);
  }
  if (!Array.isArray(batchInput)) {
    throw new Error("Batch input must be a JSON array");
  }
  if (batchInput.length > MAX_PREVIEW_ROWS) {
    throw new Error(`Batch exceeds the ${MAX_PREVIEW_ROWS}-row limit`);
  }
  const limitUnits =
    spendingLimit === undefined ? null : toUsdUnits(spendingLimit, "Spending limit");
  const providers = new Map<string, z.infer<typeof catalogProviderSchema>>();
  for (const provider of catalogResult.data.providers) {
    if (providers.has(provider.id)) {
      throw new Error(`Provider catalog contains duplicate ID "${provider.id}"`);
    }
    providers.set(provider.id, provider);
  }

  let cumulative = 0n;
  let firstOverLimitRow: number | null = null;
  let validRows = 0;
  const rows: PreviewRow[] = batchInput.map((input, index) => {
    const rowNumber = index + 1;
    const row =
      input && typeof input === "object" && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {};
    const providerId = typeof row.provider === "string" ? row.provider : null;
    const mode = validMode(row.mode) ? row.mode : null;
    const count =
      typeof row.count === "number" && Number.isSafeInteger(row.count) ? row.count : null;
    let error: string | null = null;

    if (!providerId) error = "provider must be a non-empty string";
    else if (!mode) error = "mode must be search, news, or scrape";
    else if (count === null || count < 1 || count > MAX_PREVIEW_COUNT) {
      error = `count must be an integer from 1 to ${MAX_PREVIEW_COUNT}`;
    }

    const provider = providerId ? providers.get(providerId) : undefined;
    if (!error && !provider) error = `provider "${providerId}" is not in the saved catalog`;
    if (!error && provider?.enabled === false) {
      error = `provider "${providerId}" is unavailable`;
    }
    if (!error && provider && mode !== provider.category) {
      error = `provider "${providerId}" does not support ${mode} mode`;
    }

    if (error || !provider || count === null) {
      return {
        row: rowNumber,
        provider: providerId,
        mode,
        count,
        unitPriceUsd: null,
        lineTotalUsd: null,
        cumulativeUsd: formatUsd(cumulative),
        error: error ?? "invalid row",
        exceedsLimit: limitUnits !== null && cumulative > limitUnits
      };
    }

    let unitPrice: bigint;
    try {
      unitPrice = toUsdUnits(provider.priceUsd.toFixed(7), `Price for "${provider.id}"`);
    } catch {
      return {
        row: rowNumber,
        provider: providerId,
        mode,
        count,
        unitPriceUsd: null,
        lineTotalUsd: null,
        cumulativeUsd: formatUsd(cumulative),
        error: `price for "${provider.id}" cannot be represented`,
        exceedsLimit: limitUnits !== null && cumulative > limitUnits
      };
    }
    if (unitPrice === 0n) {
      return {
        row: rowNumber,
        provider: providerId,
        mode,
        count,
        unitPriceUsd: null,
        lineTotalUsd: null,
        cumulativeUsd: formatUsd(cumulative),
        error: `price for "${provider.id}" rounds to zero at 7 decimal places`,
        exceedsLimit: limitUnits !== null && cumulative > limitUnits
      };
    }
    const lineTotal = unitPrice * BigInt(count);
    cumulative += lineTotal;
    validRows += 1;
    const exceedsLimit = limitUnits !== null && cumulative > limitUnits;
    if (exceedsLimit && firstOverLimitRow === null) firstOverLimitRow = rowNumber;

    return {
      row: rowNumber,
      provider: providerId,
      mode,
      count,
      unitPriceUsd: formatUsd(unitPrice),
      lineTotalUsd: formatUsd(lineTotal),
      cumulativeUsd: formatUsd(cumulative),
      error: null,
      exceedsLimit
    };
  });

  return {
    limitUsd: limitUnits === null ? null : formatUsd(limitUnits),
    totalQuotedUsd: formatUsd(cumulative),
    firstOverLimitRow,
    validRows,
    invalidRows: rows.length - validRows,
    rows
  };
}

export function formatBatchPreview(preview: BatchPreview): string {
  const lines = [
    "Query402 Offline Batch Cost Preview",
    `Total quoted: $${preview.totalQuotedUsd}`,
    `Valid rows: ${preview.validRows}`,
    `Invalid rows: ${preview.invalidRows}`,
    `Spending limit: ${preview.limitUsd === null ? "not set" : `$${preview.limitUsd}`}`,
    `First row over limit: ${preview.firstOverLimitRow ?? "none"}`,
    "",
    "Row | Mode | Provider | Count | Unit USD | Line USD | Cumulative USD | Result"
  ];

  for (const row of preview.rows) {
    lines.push(
      `${row.row} | ${row.mode ?? "?"} | ${row.provider ?? "?"} | ${row.count ?? "?"} | ${row.unitPriceUsd ?? "n/a"} | ${row.lineTotalUsd ?? "n/a"} | ${row.cumulativeUsd} | ${row.error ?? (row.exceedsLimit ? "over limit" : "ok")}`
    );
  }

  return lines.join("\n");
}
