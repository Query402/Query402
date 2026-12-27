import { readFile, stat } from "node:fs/promises";
import {
  SettlementDigestInputError,
  compareSettlementDigests,
  formatSettlementDigestComparison,
  parseSettlementDigestInput
} from "../lib/storage/serialization.js";
import { MAX_SETTLEMENT_DIGEST_INPUT_BYTES } from "../lib/storage/types.js";

const USAGE = `Usage: npm run compare:settlement-digest -- <baseline.json> <candidate.json> [--json]

Compares two saved SettlementDigest JSON captures offline. Exits 0 when the
captures are comparable, 1 when they target incompatible networks, and 2 when
an input is missing, oversized, or malformed.`;

function parseArgs(argv: string[]): { baselinePath: string; candidatePath: string; json: boolean } {
  const json = argv.includes("--json");
  const paths = argv.filter((argument) => argument !== "--json");
  if (paths.length !== 2) {
    throw new SettlementDigestInputError(USAGE);
  }
  return { baselinePath: paths[0], candidatePath: paths[1], json };
}

async function readBounded(path: string, label: string): Promise<string> {
  let fileStat;
  try {
    fileStat = await stat(path);
  } catch {
    throw new SettlementDigestInputError(`${label} file not found: ${path}`);
  }
  if (!fileStat.isFile()) {
    throw new SettlementDigestInputError(`${label} is not a regular file: ${path}`);
  }
  if (fileStat.size > MAX_SETTLEMENT_DIGEST_INPUT_BYTES) {
    throw new SettlementDigestInputError(
      `${label} exceeds the ${MAX_SETTLEMENT_DIGEST_INPUT_BYTES}-byte input limit`
    );
  }
  return readFile(path, "utf8");
}

async function main(): Promise<number> {
  const { baselinePath, candidatePath, json } = parseArgs(process.argv.slice(2));
  const baseline = parseSettlementDigestInput(
    await readBounded(baselinePath, "baseline"),
    "baseline"
  );
  const candidate = parseSettlementDigestInput(
    await readBounded(candidatePath, "candidate"),
    "candidate"
  );

  const result = compareSettlementDigests(baseline, candidate);
  process.stdout.write(
    json ? `${JSON.stringify(result, null, 2)}\n` : `${formatSettlementDigestComparison(result)}\n`
  );

  return result.comparable ? 0 : 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof SettlementDigestInputError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      process.stderr.write(`Unexpected settlement digest comparison failure: ${String(error)}\n`);
    }
    process.exitCode = 2;
  });
