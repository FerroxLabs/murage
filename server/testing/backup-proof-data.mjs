// The whole owner data of one installation, and every difference between two
// readings of it. Default strict: a difference passes only when it is named
// below with the reason the app makes it. Nothing here reads the app's own
// comparison or restore code.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// SQLite's own side files, only beside their database.
const sidecar = (name, all) => /\.db-(?:wal|shm|journal)$/.test(name) && all.includes(name.replace(/-\w+$/, ""));
const text = value => JSON.stringify(value, (_key, v) => typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? `x${Buffer.from(v).toString("hex")}` : v);

export function files(root, relative = "", into = []) {
  for (const entry of fs.readdirSync(join(root, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files(root, name, into);
    else into.push(name);
  }
  return into.sort();
}

function database(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const quote = name => `"${name.replaceAll('"', '""')}"`;
    const tables = db.prepare("SELECT name, wr FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return Object.fromEntries(tables.map(({ name, wr }) => {
      const keys = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(name).map(column => column.name);
      const rows = db.prepare(`SELECT ${wr ? "" : 'rowid AS "(rowid)", '}* FROM ${quote(name)}`).all();
      // A rowid is how other records point at a row, so a renumbered row is a change.
      return [name, Object.fromEntries(rows.map(row => [text(keys.length ? keys.map(key => row[key]) : [row["(rowid)"]]), { ...row }]))];
    }));
  } finally { db.close(); }
}

const branch = value => value && typeof value === "object" && !Array.isArray(value);
const nameOf = row => row && typeof row === "object" ? row.id ?? row.threadId : undefined;
const byId = value => Array.isArray(value) && value.length && value.every(row => typeof nameOf(row) === "string") && new Set(value.map(nameOf)).size === value.length
  ? Object.fromEntries(value.map(row => [nameOf(row), byIds(row)])) : byIds(value);
function byIds(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, byId(child)]));
}

/** Every routine run, whether it is still in routines.json or already in its journal (a later line replaces an earlier one). */
function routineRuns(root) {
  const runs = {}, journal = join(root, "events", "routine-runs");
  try { for (const run of JSON.parse(fs.readFileSync(join(root, "routines.json"))).runs ?? []) runs[run.id] = run; } catch { /* its own entry shows it */ }
  for (const name of fs.existsSync(journal) ? fs.readdirSync(journal).sort() : [])
    for (const line of fs.readFileSync(join(journal, name), "utf8").split("\n").filter(Boolean)) {
      const row = JSON.parse(line), add = ({ $c: _commit, ...run }) => { if (run.id) runs[run.id] = run; };
      if (row.$del) delete runs[row.$del]; else add(row);
      for (const run of row.$runs ?? []) add(run);
    }
  return runs;
}

/** Everything in the folder: every table row, every JSON record, the digest of every other file. Read with Murage stopped. */
export function ownerData(root) {
  const data = {}, all = files(root);
  for (const name of all) {
    if (sidecar(name, all) || name.startsWith("events/routine-runs/")) continue;
    const file = join(root, name), bytes = fs.readFileSync(file);
    if (name.endsWith(".db") && bytes.subarray(0, 15).toString() === "SQLite format 3") data[name] = database(file);
    else if (/^[^/]+\.json$/.test(name)) { try { data[name] = byId(JSON.parse(bytes)); } catch { data[name] = "sha256 " + createHash("sha256").update(bytes).digest("hex"); } }
    else if (name.endsWith(".jsonl")) data[name] = Object.fromEntries(bytes.toString().split("\n").filter(Boolean).map((line, index) => [`line ${index + 1}`, line]));
    else data[name] = "sha256 " + createHash("sha256").update(bytes).digest("hex");
  }
  if (data["routines.json"]?.runs) delete data["routines.json"].runs;
  data["routine runs"] = routineRuns(root);
  if (branch(data["bots.json"])) data["order of bots"] = Object.keys(data["bots.json"]);
  return data;
}

/** One line per difference: "lost|added|changed <file> > <table or record> > <row> > <field>[: before -> after]". */
export function differences(before, after, path = [], out = []) {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const here = [...path, key], where = here.join(" > ");
    if (!Object.hasOwn(after, key)) out.push("lost " + where);
    else if (!Object.hasOwn(before, key)) out.push("added " + where);
    else if (branch(before[key]) && branch(after[key])) differences(before[key], after[key], here, out);
    else if (text(before[key]) !== text(after[key])) out.push(`changed ${where}: ${String(text(before[key])).slice(0, 80)} -> ${String(text(after[key])).slice(0, 80)}`);
  }
  return out;
}
