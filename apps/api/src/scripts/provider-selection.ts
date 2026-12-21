import type { QueryMode } from "@query402/shared";
import { usdStringToUnits } from "../lib/pricing.js";
import {
  buildProviderSelectionReport,
  formatProviderSelectionReport
} from "../lib/provider-selection.js";

const workload: Partial<Record<QueryMode, number>> = {};
let maxPriceUnits: number | undefined;
let maxLatencyMs: number | undefined;
let json = false;
const args = process.argv.slice(2);
try {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const value = () => {
      const next = args[++i];
      if (next === undefined) throw new Error(`${arg} requires a value`);
      return next;
    };
    if (arg === "--json") json = true;
    else if (arg === "--search" || arg === "--news" || arg === "--scrape")
      workload[arg.slice(2) as QueryMode] = Number(value());
    else if (arg === "--max-price-usd") maxPriceUnits = usdStringToUnits(value());
    else if (arg === "--max-latency-ms") maxLatencyMs = Number(value());
    else throw new Error(`Unknown argument: ${arg}`);
  }
  const report = buildProviderSelectionReport({ workload, maxPriceUnits, maxLatencyMs });
  console.log(json ? JSON.stringify(report, null, 2) : formatProviderSelectionReport(report));
  process.exit(report.uncoveredModes.length > 0 ? 2 : 0);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(
    "Usage: provider-selection --search N --news N --scrape N [--max-price-usd 0.02] [--max-latency-ms 1200] [--json]"
  );
  process.exit(1);
}
