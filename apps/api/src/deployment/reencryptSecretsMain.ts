import fs from "node:fs";
import path from "node:path";

import { envString } from "../config/env";
import { sessionSecretPath } from "../config/sessionSecret";
import { deploymentSessionSecret, describeResult, reencryptSecrets } from "./reencryptSecrets";

// Entry point of the secrets re-encryption command (reencryptSecrets.ts). Run it inside the app container with the
// deployment's processes stopped, the old secret on standard input:
//   docker compose run --rm -T --no-deps tracyhill-rp node --import tsx apps/api/src/deployment/reencryptSecretsMain.ts --from-stdin [--apply]
// The old secret never travels as an argument, which every user of the machine can read; the new one is the
// deployment's own, read as the app reads it and never created here.
const args = process.argv.slice(2);
const dbIndex = args.indexOf("--db");
const dbArg = dbIndex >= 0 ? args[dbIndex + 1] : undefined;

if (args.includes("--help") || !args.includes("--from-stdin") || (dbIndex >= 0 && (!dbArg || dbArg.startsWith("--")))) {
  console.log([
    "Re-encrypt the stored secrets of a database that came from a deployment with another session secret",
    "(run inside the app container while its processes are stopped; the old secret on standard input):",
    "  --from-stdin   read the old session secret from standard input (its first line)",
    "  --apply        write; without it the command only counts what it would change",
    "  --db <path>    the database file (default: DB_FILE, or data/v2/tracyhill-rp-v2.sqlite)",
  ].join("\n"));
  process.exit(args.includes("--help") ? 0 : 1);
}

try {
  const dbFile = path.resolve(dbArg ?? envString("DB_FILE", path.resolve(process.cwd(), "data/v2/tracyhill-rp-v2.sqlite")));
  const fromSecret = (fs.readFileSync(0, "utf-8").split(/\r?\n/)[0] ?? "").trim();
  if (!fromSecret) throw new Error("No old secret on standard input.");
  const toSecret = deploymentSessionSecret(process.env, sessionSecretPath());
  const result = reencryptSecrets({ dbFile, fromSecret, toSecret, apply: args.includes("--apply") });
  for (const line of describeResult(result, dbFile)) console.log(line);
} catch (err) {
  console.error(`[reencrypt-secrets] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
