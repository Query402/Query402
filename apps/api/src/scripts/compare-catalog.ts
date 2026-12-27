import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  CatalogSnapshotValidationError,
  compareCatalogSnapshots,
  formatCatalogComparisonSummary,
  parseCatalogSnapshot,
  serializeCatalogComparison,
  type CatalogSnapshot
} from "../lib/catalog-snapshot.js";

export const EXIT_IDENTICAL = 0;
export const EXIT_DIFFERENT = 1;
export const EXIT_INVALID_INPUT = 2;

export type CatalogCompareFormat = "both" | "json" | "summary";

export interface CatalogCompareIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: CatalogCompareIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text)
};

const USAGE = `Usage: compare-catalog <baseline.json> <candidate.json> [options]

Offline comparison of two local provider configuration snapshots. Both files
must be a JSON array of providers or an object with a "providers" array. Each
provider needs a stable "id", a "category" (search, news, scrape), and a
"priceUsd" that converts to a positive safe integer micro-USD amount.

Options:
  --format <both|json|summary>  Output format (default: both)
  --help                        Show this help message

Exit codes:
  0  both snapshots are valid and identical
  1  both snapshots are valid and differ
  2  invalid input (unreadable file, invalid JSON, catalog rule violation,
     or bad arguments)

No network calls or external services are used.
`;

function write(io: CatalogCompareIo, stream: "stdout" | "stderr", text: string): void {
  io[stream](text.endsWith("\n") ? text : `${text}\n`);
}

function loadSnapshot(filePath: string): CatalogSnapshot {
  let text: string;
  try {
    text = readFileSync(path.resolve(filePath), "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read "${filePath}": ${message}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`"${filePath}" is not valid JSON: ${message}`);
  }

  return parseCatalogSnapshot(raw, filePath);
}

function parseFormat(value: string): CatalogCompareFormat {
  if (value === "both" || value === "json" || value === "summary") {
    return value;
  }
  throw new Error(`unknown --format value "${value}"; expected both, json, or summary`);
}

/**
 * Run the offline comparison CLI. Returns the process exit status so tests can
 * assert it without spawning a process.
 */
export function runCatalogCompareCli(
  argv: readonly string[],
  io: CatalogCompareIo = defaultIo
): number {
  const positional: string[] = [];
  let format: CatalogCompareFormat = "both";

  try {
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index];

      if (arg === "--help" || arg === "-h") {
        write(io, "stdout", USAGE);
        return EXIT_IDENTICAL;
      }
      if (arg === "--format") {
        const value = argv[index + 1];
        if (value === undefined) {
          throw new Error("--format requires a value");
        }
        format = parseFormat(value);
        index += 1;
        continue;
      }
      if (arg.startsWith("--format=")) {
        format = parseFormat(arg.slice("--format=".length));
        continue;
      }
      if (arg.startsWith("-")) {
        throw new Error(`unknown option "${arg}"`);
      }

      positional.push(arg);
    }

    if (positional.length !== 2) {
      throw new Error("expected exactly two snapshot paths (baseline and candidate)");
    }

    const [baselinePath, candidatePath] = positional;
    const baseline = loadSnapshot(baselinePath);
    const candidate = loadSnapshot(candidatePath);
    const comparison = compareCatalogSnapshots(baseline, candidate);

    if (format !== "json") {
      write(io, "stdout", formatCatalogComparisonSummary(comparison));
    }
    if (format === "both") {
      write(io, "stdout", "");
    }
    if (format !== "summary") {
      write(io, "stdout", serializeCatalogComparison(comparison));
    }

    return comparison.changed ? EXIT_DIFFERENT : EXIT_IDENTICAL;
  } catch (error) {
    if (error instanceof CatalogSnapshotValidationError) {
      write(io, "stderr", `compare-catalog: invalid input: ${error.label}`);
      for (const issue of error.issues) {
        write(io, "stderr", `  - ${issue}`);
      }
      return EXIT_INVALID_INPUT;
    }

    const message = error instanceof Error ? error.message : String(error);
    write(io, "stderr", `compare-catalog: invalid input: ${message}`);
    write(io, "stderr", "Run with --help for usage.");
    return EXIT_INVALID_INPUT;
  }
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  process.exitCode = runCatalogCompareCli(process.argv.slice(2));
}
