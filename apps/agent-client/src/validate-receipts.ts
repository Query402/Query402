/**
 * Offline receipt collection CLI (Issue #381).
 *
 * Usage:
 *   npm run validate:receipts --workspace @query402/agent-client -- <dir> [--json] [--limit <n>] [--max-bytes <n>]
 *
 * Validates saved receipt JSON files without appending to transcripts,
 * submitting queries, or loading wallet configuration.
 */
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_RECEIPT_FILE_BYTES,
  DEFAULT_MAX_RECEIPT_FILES,
  validateReceiptCollection,
  type ReceiptCollectionReport
} from "./receipt-collection.js";

export interface ValidateReceiptsIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const defaultIo: ValidateReceiptsIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line)
};

function usageLines(): string[] {
  return [
    "Usage: validate-receipts <directory> [--json] [--limit <n>] [--max-bytes <n>]",
    "",
    "Options:",
    "  --json             Print the machine-readable JSON report",
    `  --limit <n>        Maximum JSON files to validate (default ${DEFAULT_MAX_RECEIPT_FILES})`,
    `  --max-bytes <n>    Maximum bytes per receipt file (default ${DEFAULT_MAX_RECEIPT_FILE_BYTES})`,
    "  --help, -h         Show this help and exit",
    "",
    "Exit code is 0 when every file is valid and the listing is complete, 1 otherwise."
  ];
}

function parsePositiveIntArg(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function formatHumanReport(report: ReceiptCollectionReport): string[] {
  const lines = [
    `Receipt collection check: ${report.directory}`,
    `Reference time: ${report.referenceTime}`,
    `Validated ${report.totals.validated} of ${report.totals.discovered} file(s)` +
      (report.truncated ? " (truncated by --limit)" : ""),
    `Valid: ${report.totals.valid} · Invalid: ${report.totals.invalid} · Duplicate references: ${report.totals.duplicateReferences}`
  ];

  for (const outcome of report.outcomes) {
    const detail = outcome.ok
      ? "valid"
      : `${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ""}`;
    lines.push(`  ${outcome.file}: ${detail}`);
  }

  for (const duplicate of report.duplicatePaymentReferences) {
    lines.push(
      `Duplicate payment reference ${duplicate.paymentReference}: ${duplicate.files.join(", ")}`
    );
  }

  lines.push(report.ok ? "OK" : "FAILED");
  return lines;
}

export function runValidateReceiptsCli(argv: string[], io: ValidateReceiptsIo = defaultIo): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    for (const line of usageLines()) {
      io.stdout(line);
    }
    return 0;
  }

  let directory: string | undefined;
  let json = false;
  let maxFiles: number | undefined;
  let maxFileBytes: number | undefined;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--limit" || arg === "--max-bytes") {
      const value = argv[index + 1];
      const parsed = parsePositiveIntArg(value);
      if (parsed === null) {
        io.stderr(`Invalid value for ${arg}: expected a positive integer`);
        return 1;
      }
      if (arg === "--limit") {
        maxFiles = parsed;
      } else {
        maxFileBytes = parsed;
      }
      index++;
      continue;
    }
    if (arg.startsWith("--")) {
      io.stderr(`Unknown option: ${arg}`);
      return 1;
    }
    if (directory !== undefined) {
      io.stderr("Provide exactly one receipt directory");
      return 1;
    }
    directory = arg;
  }

  if (!directory) {
    for (const line of usageLines()) {
      io.stderr(line);
    }
    return 1;
  }

  try {
    if (!fs.statSync(directory).isDirectory()) {
      io.stderr(`Not a directory: ${directory}`);
      return 1;
    }
  } catch {
    io.stderr(`Directory not readable: ${directory}`);
    return 1;
  }

  let report: ReceiptCollectionReport;
  try {
    report = validateReceiptCollection({ directory, maxFiles, maxFileBytes });
  } catch {
    io.stderr(`Failed to read directory: ${directory}`);
    return 1;
  }

  if (json) {
    io.stdout(JSON.stringify(report, null, 2));
  } else {
    for (const line of formatHumanReport(report)) {
      io.stdout(line);
    }
  }

  return report.ok ? 0 : 1;
}

const isMainModule = process.argv[1] === fileURLToPath(import.meta.url);
if (isMainModule) {
  process.exit(runValidateReceiptsCli(process.argv.slice(2)));
}
