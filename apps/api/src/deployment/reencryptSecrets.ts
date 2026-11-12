import fs from "node:fs";

import Database from "better-sqlite3";

import { readStoredSessionSecret } from "../config/sessionSecret";
import { decryptValueWith, deriveEncryptionKey, encryptedValuePattern, encryptValueWith } from "../lib/crypto";

// Moving a database to a deployment with another session secret: a backup restored into a new install, or one
// deployment's data copied to another. Every value the app stores encrypted (provider and custom-endpoint keys, the
// secrets in Server settings, authenticator secrets) is under the old secret, so the new deployment reads each as
// missing. This command re-encrypts them under the deployment's own secret. It finds them by their form in every text
// column of every table, inside stored JSON too, so a secret stored in a new place is carried without a change here.
// A value neither secret opens is counted and left as it is. Run it while the deployment's processes are stopped: the
// API and the worker read Server settings once, at start.

/** What one column held. */
export type ColumnCount = { table: string; column: string; moved: number; already: number; unreadable: number };

export type ReencryptResult = {
  /** The old secret is the deployment's own: nothing to move, nothing read or written. */
  sameSecret: boolean;
  applied: boolean;
  columns: ColumnCount[];
  moved: number;
  already: number;
  unreadable: number;
};

type Cell = { table: string; column: string; where: string; identity: unknown[]; next: string | null; moved: number; already: number; unreadable: number };

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function opens(key: Buffer, token: string): string | null {
  try {
    return decryptValueWith(key, token);
  } catch {
    return null;
  }
}

/** Every text cell holding an encrypted value, with what re-encrypting it would give. */
function scan(sqlite: Database.Database, fromKey: Buffer, toKey: Buffer): Cell[] {
  const cells: Cell[] = [];
  // Ordinary tables only: a virtual table's rows and its shadow tables are the index of an ordinary table, which its
  // triggers keep in step when that table changes.
  const tables = sqlite.prepare("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").all() as Array<{ name: string; wr: number }>;
  for (const table of tables) {
    const columns = sqlite.prepare("SELECT name, pk FROM pragma_table_info(?)").all(table.name) as Array<{ name: string; pk: number }>;
    if (columns.length === 0) continue;
    // A row is found again by its rowid, or by its primary key in a table without one.
    const identity = table.wr ? columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk).map((column) => quote(column.name)) : ["rowid"];
    if (identity.length === 0) continue;
    const where = identity.map((expression) => `${expression} IS ?`).join(" AND ");
    const select = `SELECT ${identity.map((expression, i) => `${expression} AS i${i}`).join(", ")}, ${columns.map((column, i) => `${quote(column.name)} AS c${i}`).join(", ")}`
      + ` FROM ${quote(table.name)} WHERE ${columns.map((column) => `${quote(column.name)} LIKE '%enc:%'`).join(" OR ")}`;
    for (const row of sqlite.prepare(select).iterate() as Iterable<Record<string, unknown>>) {
      const ids = identity.map((_, i) => row[`i${i}`]);
      columns.forEach((column, i) => {
        const value = row[`c${i}`];
        if (typeof value !== "string" || !value.includes("enc:")) return;
        const cell: Cell = { table: table.name, column: column.name, where, identity: ids, next: null, moved: 0, already: 0, unreadable: 0 };
        const next = value.replace(encryptedValuePattern(), (token) => {
          const plain = opens(fromKey, token);
          if (plain !== null) {
            cell.moved++;
            return encryptValueWith(toKey, plain);
          }
          if (opens(toKey, token) !== null) cell.already++;
          else cell.unreadable++;
          return token;
        });
        if (cell.moved + cell.already + cell.unreadable === 0) return;
        if (cell.moved > 0) cell.next = next;
        cells.push(cell);
      });
    }
  }
  return cells;
}

function count(cells: Cell[]): Pick<ReencryptResult, "columns" | "moved" | "already" | "unreadable"> {
  const byColumn = new Map<string, ColumnCount>();
  for (const cell of cells) {
    const key = `${cell.table}\u0000${cell.column}`;
    const entry = byColumn.get(key) ?? { table: cell.table, column: cell.column, moved: 0, already: 0, unreadable: 0 };
    entry.moved += cell.moved;
    entry.already += cell.already;
    entry.unreadable += cell.unreadable;
    byColumn.set(key, entry);
  }
  const columns = [...byColumn.values()].sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  const sum = (field: "moved" | "already" | "unreadable") => columns.reduce((total, column) => total + column[field], 0);
  return { columns, moved: sum("moved"), already: sum("already"), unreadable: sum("unreadable") };
}

/**
 * Re-encrypts the database's stored secrets from one session secret to another. A preview (apply false) opens the file
 * read-only and only counts. An apply writes in one transaction and checks, before it commits, that every value it
 * moved now opens under the new secret and that nothing else changed its count.
 */
export function reencryptSecrets(options: { dbFile: string; fromSecret: string; toSecret: string; apply: boolean }): ReencryptResult {
  if (!options.fromSecret.trim() || !options.toSecret.trim()) throw new Error("Both secrets are needed.");
  if (!fs.existsSync(options.dbFile)) throw new Error(`database file not found: ${options.dbFile}`);
  if (options.fromSecret === options.toSecret) return { sameSecret: true, applied: false, columns: [], moved: 0, already: 0, unreadable: 0 };
  const fromKey = deriveEncryptionKey(options.fromSecret);
  const toKey = deriveEncryptionKey(options.toSecret);
  const sqlite = new Database(options.dbFile, { readonly: !options.apply, fileMustExist: true });
  try {
    sqlite.pragma("busy_timeout = 10000");
    if (!options.apply) return { sameSecret: false, applied: false, ...count(scan(sqlite, fromKey, toKey)) };
    const write = sqlite.transaction(() => {
      const cells = scan(sqlite, fromKey, toKey);
      const before = count(cells);
      for (const cell of cells) {
        if (cell.next === null) continue;
        const changed = sqlite.prepare(`UPDATE ${quote(cell.table)} SET ${quote(cell.column)} = ? WHERE ${cell.where}`).run(cell.next, ...cell.identity).changes;
        if (changed !== 1) throw new Error(`${cell.table}.${cell.column}: the update changed ${changed} rows instead of one`);
      }
      const after = count(scan(sqlite, fromKey, toKey));
      if (after.moved !== 0 || after.already !== before.moved + before.already || after.unreadable !== before.unreadable) {
        throw new Error(`the check after writing found ${after.moved} values still under the old secret, ${after.already} under the new one (expected ${before.moved + before.already}) and ${after.unreadable} unreadable (expected ${before.unreadable}); nothing was written`);
      }
      return before;
    });
    return { sameSecret: false, applied: true, ...write.immediate() };
  } finally {
    sqlite.close();
  }
}

/**
 * The deployment's own session secret, as the app reads it (an operator's SESSION_SECRET, otherwise the stored
 * data/v2/session.secret), without ever creating one: a deployment that has none has nothing to re-encrypt for.
 */
export function deploymentSessionSecret(env: NodeJS.ProcessEnv, storedFile: string): string {
  const configured = env.SESSION_SECRET?.trim();
  if (configured) return configured;
  const stored = readStoredSessionSecret(storedFile);
  if (stored) return stored;
  throw new Error(`This deployment has no session secret yet (no SESSION_SECRET, no ${storedFile}): start it once, or set SESSION_SECRET.`);
}

/** The lines the command prints: counts only, never a secret or a value. */
export function describeResult(result: ReencryptResult, dbFile: string): string[] {
  if (result.sameSecret) return ["The old secret is this deployment's own: nothing to re-encrypt."];
  const lines = [result.applied ? `Re-encrypted the stored secrets in ${dbFile} for this deployment's secret.` : `Preview of ${dbFile} (nothing written; add --apply to write):`];
  const moved = result.applied ? "re-encrypted" : "to re-encrypt";
  for (const column of result.columns) {
    lines.push(`  ${column.table}.${column.column}: ${column.moved} ${moved}, ${column.already} already under this deployment's secret, ${column.unreadable} opened by neither secret`);
  }
  lines.push(`Total: ${result.moved} ${moved}, ${result.already} already under this deployment's secret, ${result.unreadable} opened by neither secret (left as they are).`);
  return lines;
}
