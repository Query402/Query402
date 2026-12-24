import { pathToFileURL } from "node:url";
import { formatRetentionReport } from "../lib/storage/retention.js";

export interface RetentionCliOptions {
  json: boolean;
  help: boolean;
  storage?: "sqlite" | "memory";
  dbPath?: string;
  retentionDays?: number;
  cutoff?: string;
  batchSize?: number;
  maxBatches?: number;
  jobName?: string;
}

const HELP = `Usage: npm run retention --workspace @query402/api -- [options]

Prune expired usage rows in bounded resumable batches with a persisted checkpoint
while preserving settlement evidence and aggregate analytics totals.

Options:
  --json                    Emit the retention result as JSON
  --retention-days <days>   Retention window in days (default: 90)
  --cutoff <iso>            Explicit UTC ISO-8601 cutoff timestamp
  --batch-size <count>      Rows pruned per atomic batch (1..1000, default: 100)
  --max-batches <count>     Stop after N batches and save checkpoint to resume
  --job-name <name>         Logical checkpoint key (default: usage-events-retention)
  --storage <sqlite|memory> Override ANALYTICS_STORAGE for this run
  --db-path <path>          Override ANALYTICS_DB_PATH for this run
  --help                    Show this help
`;

function readFlagValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parseRetentionArgs(argv: string[]): RetentionCliOptions {
  const options: RetentionCliOptions = { json: false, help: false };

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

    const [flag, inline] = arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const take = () => {
      if (inline !== undefined) return inline;
      const v = readFlagValue(argv, index, flag);
      index += 1;
      return v;
    };

    if (flag === "--storage") {
      const value = take();
      if (value !== "sqlite" && value !== "memory") {
        throw new Error("--storage must be sqlite or memory");
      }
      options.storage = value;
    } else if (flag === "--db-path") {
      options.dbPath = take();
    } else if (flag === "--retention-days") {
      options.retentionDays = Number(take());
    } else if (flag === "--cutoff") {
      options.cutoff = take();
    } else if (flag === "--batch-size") {
      options.batchSize = Number(take());
    } else if (flag === "--max-batches") {
      options.maxBatches = Number(take());
    } else if (flag === "--job-name") {
      options.jobName = take();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseRetentionArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  if (options.storage) process.env.ANALYTICS_STORAGE = options.storage;
  if (options.dbPath) process.env.ANALYTICS_DB_PATH = options.dbPath;

  const { getStorageRepository, closeStorageRepository } = await import("../lib/storage/index.js");
  try {
    const result = await getStorageRepository().runAnalyticsRetention({
      retentionDays: options.retentionDays,
      cutoff: options.cutoff,
      batchSize: options.batchSize,
      maxBatches: options.maxBatches,
      jobName: options.jobName
    });
    process.stdout.write(`${formatRetentionReport(result, options.json ? "json" : "text")}\n`);
  } finally {
    closeStorageRepository();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`retention: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
