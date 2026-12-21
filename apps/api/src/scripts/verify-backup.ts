import {
  formatBackupVerification,
  verifyAnalyticsBackup
} from "../lib/storage/sqlite/backup-verify.js";
const args = process.argv.slice(2);
const json = args.includes("--json");
const paths = args.filter((arg) => arg !== "--json");
if (paths.length !== 1 || args.some((arg) => arg.startsWith("--") && arg !== "--json")) {
  console.error("Usage: verify-backup <backup-path> [--json]");
  process.exit(1);
}
const verification = verifyAnalyticsBackup(paths[0]);
console.log(json ? JSON.stringify(verification, null, 2) : formatBackupVerification(verification));
process.exit(verification.exitCode);
