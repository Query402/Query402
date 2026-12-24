import { readFileSync } from "node:fs";
import { runPaidQuery } from "./client.js";
import { compareFixtureFiles, exitCodeFor, formatJson, formatText } from "./challenge-diff.js";
import type { PaidQueryProgressEvent } from "./client.js";
import { formatBatchPreview, previewBatch } from "./preview.js";
import { formatTranscriptSummary, summarizeTranscriptFile } from "./transcript-summary.js";
import {
  formatFixtureCheckSummary,
  isFixtureCheckScenario,
  runFixtureCheckSuite
} from "./fixture-runner.js";

export type QueryMode = "search" | "news" | "scrape";

export interface SummaryInput {
  mode: QueryMode;
  provider: string;
  isDemoMode: boolean;
  status: number;
  priceUsd?: string | number;
  asset?: string;
  traceId?: string;
  evidenceId?: string;
  latencyMs?: number;
}

/** Formats the post-query summary table. Pure function — safe to unit-test directly. */
export function formatSummary(input: SummaryInput): string {
  const rows: [string, string][] = [
    ["Mode", input.mode],
    ["Provider", input.provider],
    ["Status", String(input.status)],
    ["Client", input.isDemoMode ? "demo" : "real"],
    ["Price (USD)", input.priceUsd != null ? String(input.priceUsd) : "n/a"],
    ["Asset", input.asset ?? "n/a"],
    ["Trace ID", input.traceId ?? "unavailable"],
    ["Evidence ID", input.evidenceId ?? "unavailable"]
  ];
  if (input.latencyMs != null) {
    rows.push(["Latency", `${input.latencyMs}ms`]);
  }
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  const body = rows.map(([label, value]) => `  ${label.padEnd(labelWidth)}  ${value}`).join("\n");
  const divider = "=".repeat(labelWidth + 4 + 20);
  return `\n=== Query402 Paid Query Summary ===\n${body}\n${divider}`;
}

function usage() {
  console.log("Usage:");
  console.log('  npm run cli -- search "latest soroban updates" --provider search.basic');
  console.log('  npm run cli -- news "stablecoin micropayments" --provider news.fast');
  console.log('  npm run cli -- scrape "https://example.com" --provider scrape.page');
  console.log("  npm run cli -- compare-challenges <left.json> <right.json> [--json]");
  console.log("  npm run cli -- transcript-summary <receipts.jsonl> [--json]");
  console.log(
    "  npm run cli -- preview --catalog <catalog.json> --batch <batch.json> [--limit USD] [--json]"
  );
  console.log(
    "  npm run cli -- fixture-check [--scenario all|happy|decline|retry|delayed] [--json]"
  );
  console.log("Options:");
  console.log("  --help, -h         Show this help and exit");
  console.log("  --provider <id>    Provider ID (default: search.basic / news.fast / scrape.page)");
  console.log("  --receipt, --json  Output JSON (query receipt, transcript summary, or preview)");
  console.log("  --progress         Show safe lifecycle timing on stderr");
  console.log("Preview inputs are local JSON files; preview never calls the API or wallet.");
  console.log(
    'Catalog JSON: {"providers":[{"id":"search.basic","category":"search","priceUsd":0.01}]}'
  );
  console.log('Batch JSON: [{"provider":"search.basic","mode":"search","count":2}]');
  console.log("");
  console.log("Payment safety (env):");
  console.log("  X402_MAX_PRICE_USD  Max price per query the CLI will sign (default 0.05)");
  console.log("  X402_ASSET          Expected settlement asset (default USDC)");
  console.log("  STELLAR_NETWORK     Expected network (default stellar:testnet)");
  console.log("");
  console.log("  The 402 challenge is checked against these before any payment is signed.");
  console.log("  A mismatching provider, network, asset, or amount aborts without signing.");
  console.log("");
  console.log("compare-challenges reads two local fixtures and never signs or pays.");
  console.log("  Exit 0: equivalent, 1: they differ, 2: an input is invalid.");
}

function readArg(flag: string, args: string[]) {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  return args[index + 1];
}

function hasFlag(flag: string, args: string[]) {
  return args.includes(flag);
}

export function redactInput(input: string): string {
  if (input.length <= 50) return input;
  return input.slice(0, 47) + "...";
}

export function buildReceipt(input: {
  mode: QueryMode;
  provider: string;
  term: string;
  price?: string | number;
  traceId?: string;
}) {
  return {
    command: input.mode,
    provider: input.provider,
    input: redactInput(input.term),
    price: input.price ?? null,
    traceId: input.traceId ?? null
  };
}

export function formatProgressEvent(event: PaidQueryProgressEvent): string {
  if (event.type === "outcome") {
    return `[progress] run ${event.outcome} in ${event.elapsedMs}ms`;
  }
  if (event.status === "started") {
    return `[progress] ${event.stage} started`;
  }
  return `[progress] ${event.stage} ${event.status} in ${event.elapsedMs}ms`;
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
}

async function main() {
  const args = process.argv.slice(2);
  const modeArg = args[0];
  const term = args[1];
  const receiptMode = hasFlag("--receipt", args) || hasFlag("--json", args);

  if (hasFlag("--help", args) || hasFlag("-h", args)) {
    usage();
    process.exit(0);
  }

  if (hasFlag("--version", args) || hasFlag("-V", args)) {
    console.log("query402-agent-client/0.1.0");
    process.exit(0);
  }

  if (modeArg === "compare-challenges") {
    const files = args.slice(1).filter((arg) => !arg.startsWith("--"));
    if (files.length !== 2) {
      console.error("compare-challenges needs exactly two fixture files.\n");
      usage();
      process.exit(2);
    }
    const result = compareFixtureFiles(files[0], files[1]);
    process.stdout.write(hasFlag("--json", args) ? formatJson(result) : formatText(result));
    process.exit(exitCodeFor(result));
  }

  if (modeArg === "transcript-summary") {
    const transcriptPath = term && !term.startsWith("--") ? term : readArg("--input", args);
    if (!transcriptPath) {
      throw new Error("Usage: transcript-summary <receipts.jsonl> [--json]");
    }
    const summary = await summarizeTranscriptFile(transcriptPath);
    console.log(receiptMode ? JSON.stringify(summary, null, 2) : formatTranscriptSummary(summary));
    return;
  }

  if (modeArg === "preview") {
    const catalogPath = readArg("--catalog", args);
    const batchPath = readArg("--batch", args);
    if (!catalogPath || !batchPath) {
      throw new Error("Usage: preview --catalog <catalog.json> --batch <batch.json> [--limit USD]");
    }
    const preview = previewBatch(
      readJsonFile(catalogPath),
      readJsonFile(batchPath),
      readArg("--limit", args)
    );
    console.log(receiptMode ? JSON.stringify(preview, null, 2) : formatBatchPreview(preview));
    if (preview.invalidRows > 0) process.exitCode = 1;
    return;
  }

  if (modeArg === "fixture-check") {
    const scenarioArg = readArg("--scenario", args) ?? "all";
    if (!isFixtureCheckScenario(scenarioArg)) {
      console.error(
        `Unknown --scenario "${scenarioArg}". Expected all|happy|decline|retry|delayed.`
      );
      process.exit(2);
    }
    const summary = await runFixtureCheckSuite(scenarioArg);
    console.log(
      receiptMode ? JSON.stringify(summary, null, 2) : formatFixtureCheckSummary(summary)
    );
    if (!summary.ok) process.exit(1);
    return;
  }

  if (!modeArg || !["search", "news", "scrape"].includes(modeArg)) {
    usage();
    process.exit(1);
  }

  const mode = modeArg as QueryMode;

  if (!term || term.startsWith("--")) {
    if (mode === "scrape") {
      console.error("Missing URL for scrape mode.\n");
    } else {
      console.error(`Missing query for ${mode} mode.\n`);
    }
    usage();
    process.exit(1);
  }

  const provider =
    readArg("--provider", args) ??
    (mode === "search" ? "search.basic" : mode === "news" ? "news.fast" : "scrape.page");

  const start = Date.now();
  const result = await runPaidQuery(
    {
      mode,
      provider,
      query: mode === "scrape" ? undefined : term,
      url: mode === "scrape" ? term : undefined
    },
    hasFlag("--progress", args)
      ? {
          observer: (event) => {
            console.error(formatProgressEvent(event));
          }
        }
      : {}
  );
  const latencyMs = Date.now() - start;

  const payload = result.body as Record<string, unknown>;
  const resultBlock = (payload?.result ?? (payload?.body as Record<string, unknown>)?.result) as
    Record<string, unknown> | undefined;
  const evidenceBlock = (payload?.payment as Record<string, unknown>)?.evidence as
    Record<string, unknown> | undefined;

  if (receiptMode) {
    console.log(
      JSON.stringify(
        buildReceipt({
          mode,
          provider,
          term,
          price: resultBlock?.priceUsd as string | number | undefined,
          traceId: resultBlock?.traceId as string | undefined
        }),
        null,
        2
      )
    );
    return;
  }

  console.log(
    formatSummary({
      mode,
      provider,
      isDemoMode: result.isDemoMode,
      status: result.status,
      priceUsd: resultBlock?.priceUsd as string | number | undefined,
      asset: (evidenceBlock?.proofLinks as Record<string, string> | undefined)?.asset,
      traceId: resultBlock?.traceId as string | undefined,
      evidenceId: (evidenceBlock?.id ?? evidenceBlock?.evidenceId) as string | undefined,
      latencyMs
    })
  );
}

import { fileURLToPath } from "node:url";

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("CLI request failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
