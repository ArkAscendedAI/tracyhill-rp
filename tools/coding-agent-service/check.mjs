// Syntax check every module (the service is plain ESM JavaScript, like the runner).
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
const SKIP = new Set(["node_modules", "data", "certs"]);
const files = [];
const walk = (dir) => { for (const name of readdirSync(dir)) { const p = join(dir, name); if (statSync(p).isDirectory()) { if (!SKIP.has(name)) walk(p); } else if (p.endsWith(".js") || p.endsWith(".mjs")) files.push(p); } };
walk(new URL(".", import.meta.url).pathname);
for (const file of files) execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
console.log(`coding-agent-service: ${files.length} files parse`);
