import { formatMigrationInspection, inspectMigrationState } from "../lib/storage/sqlite/inspect.js";
const args = process.argv.slice(2);
const json = args.includes("--json");
const paths = args.filter((arg) => arg !== "--json");
if (paths.length !== 1 || args.some((arg) => arg.startsWith("--") && arg !== "--json")) {
  console.error("Usage: inspect-db <database-path> [--json]");
  process.exit(1);
}
const inspection = inspectMigrationState(paths[0]);
console.log(json ? JSON.stringify(inspection, null, 2) : formatMigrationInspection(inspection));
process.exit(inspection.exitCode);
