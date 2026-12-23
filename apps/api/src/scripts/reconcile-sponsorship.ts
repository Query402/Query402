import { pathToFileURL } from "node:url";
import { reconcileExpiredReservations } from "../lib/sponsorship/reconcile.js";
import { closeSponsorshipDb } from "../lib/sponsorship/store.js";

interface CliOptions {
  apply: boolean;
  now?: Date;
  json: boolean;
}

function printUsage(): void {
  console.log(`Usage: reconcile-sponsorship [options]

Frees abandoned sponsorship reservations (debited but never settled or
released) once they expire. Confirmed charges and active reservations are
kept. Defaults to a dry run.

Options:
  --dry-run       Report what would be freed without writing (default)
  --apply         Free expired reservations and credit the budgets
  --now <iso>     Reference time for expiry checks (default: current time)
  --json          Print the full report as JSON
  --help          Show this help message

Database: SPONSORSHIP_DB_PATH (default apps/api/data/sponsorship.db)
`);
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { apply: false, json: false };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--dry-run":
        options.apply = false;
        break;
      case "--apply":
        options.apply = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--now": {
        const value = argv[i + 1];
        const parsed = value ? new Date(value) : new Date(Number.NaN);
        if (Number.isNaN(parsed.getTime())) {
          throw new Error(`--now requires a valid ISO timestamp, received: ${value ?? ""}`);
        }
        options.now = parsed;
        i += 1;
        break;
      }
      case "--help":
      case "-h":
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
}

function main(): void {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    printUsage();
    process.exit(2);
  }

  try {
    const report = reconcileExpiredReservations({ apply: options.apply, now: options.now });

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const verb = report.mode === "apply" ? "Freed" : "Would free";
      console.log(`Sponsorship reconciliation (${report.mode}) at ${report.now}`);
      console.log(
        `${verb} ${report.freedCount} abandoned reservation(s), $${report.freedAmountUsd}`
      );
      console.log(
        `Preserved ${report.preservedConfirmed} confirmed charge(s) and ${report.preservedActive} active reservation(s)`
      );
      for (const window of report.windows) {
        console.log(
          `Window ${window.windowStart}: global spent $${window.globalSpentUsd}, freed $${window.freedAmountUsd}`
        );
      }
      for (const item of report.freed) {
        console.log(
          `  - grant ${item.grantId} wallet ${item.wallet} $${item.amountUsd} reserved ${item.reservedAt} expired ${item.expiresAt}`
        );
      }
    }
  } catch (error) {
    console.error(
      `Sponsorship reconciliation failed: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exitCode = 1;
  } finally {
    closeSponsorshipDb();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main();
}
