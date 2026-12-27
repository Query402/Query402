import { formatReconciliationReport } from "../lib/storage/reconcile.js";

interface ReconcileCliOptions {
  json: boolean;
  help: boolean;
  storage?: "sqlite" | "memory";
  dbPath?: string;
  windowMs?: number;
  maxExamples?: number;
}

const HELP = `Usage: npm run reconcile:analytics -- [options]

Read-only diagnostic that matches usage events to payment attempts by paymentId
inside a bounded time window. It never writes to storage.

Options:
  --json                    Emit the report as JSON
  --window-ms <ms>          Matching window in milliseconds (default: 300000)
  --window-minutes <min>    Matching window in minutes
  --max-examples <count>    Examples retained per issue category (default: 3)
  --storage <sqlite|memory> Override ANALYTICS_STORAGE for this run
  --db-path <path>          Override ANALYTICS_DB_PATH for this run
  --help                    Show this help
`;

function readValue(argv: string[], index: number, flag: string): { value: string; next: number } {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return { value, next: index + 1 };
}

function parseNonNegativeInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  return parsed;
}

export function parseReconcileArgs(argv: string[]): ReconcileCliOptions {
  const options: ReconcileCliOptions = { json: false, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;

    if (arg === "--json") {
      options.json = true;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    const [flag, inlineValue] = arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];

    if (flag === "--storage") {
      const result = inlineValue ?? readValue(argv, index, flag).value;
      if (!inlineValue) index += 1;
      if (result !== "sqlite" && result !== "memory") {
        throw new Error("--storage must be sqlite or memory");
      }
      options.storage = result;
      continue;
    }

    if (flag === "--db-path") {
      const result = inlineValue ?? readValue(argv, index, flag).value;
      if (!inlineValue) index += 1;
      if (!result) {
        throw new Error("--db-path must not be empty");
      }
      options.dbPath = result;
      continue;
    }

    if (flag === "--window-ms") {
      const result = inlineValue ?? readValue(argv, index, flag).value;
      if (!inlineValue) index += 1;
      options.windowMs = parseNonNegativeInt(result, flag);
      continue;
    }

    if (flag === "--window-minutes") {
      const result = inlineValue ?? readValue(argv, index, flag).value;
      if (!inlineValue) index += 1;
      options.windowMs = parseNonNegativeInt(result, flag) * 60_000;
      continue;
    }

    if (flag === "--max-examples") {
      const result = inlineValue ?? readValue(argv, index, flag).value;
      if (!inlineValue) index += 1;
      options.maxExamples = parseNonNegativeInt(result, flag);
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

async function main(): Promise<void> {
  const options = parseReconcileArgs(process.argv.slice(2));

  if (options.help) {
    process.stdout.write(HELP);
    return;
  }

  if (options.storage) {
    process.env.ANALYTICS_STORAGE = options.storage;
  }
  if (options.dbPath) {
    process.env.ANALYTICS_DB_PATH = options.dbPath;
  }

  const { getStorageRepository, closeStorageRepository } = await import("../lib/storage/index.js");

  try {
    const report = await getStorageRepository().getReconciliationReport({
      windowMs: options.windowMs,
      maxExamples: options.maxExamples
    });
    process.stdout.write(`${formatReconciliationReport(report, options.json ? "json" : "text")}\n`);
  } finally {
    closeStorageRepository();
  }
}

main().catch((error) => {
  process.stderr.write(`reconcile: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
