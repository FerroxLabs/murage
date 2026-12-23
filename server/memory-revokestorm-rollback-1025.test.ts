// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H243 rollback (Astra on 81a5692d80, MAIN :23555; owner q1026-revokestorm; the full H100 gate is q1026-downgrade's; OPEN NO-OWNER none).
// The room isolation proof (memory/session-proof.ts roomOnly) adds no schema object: 1.0.25 validates every memory_* object by exact text
// and sets memory aside on one it does not know. This checkout's server turns memory on and keeps a fact, stops, and the REAL 1.0.25
// server (685e4130ed with its own node_modules: MURAGE_R25_ROOT, or .r25 beside this tree) first refuses the folder straight (memory format 16,
// MAIN-RULING :33312) without coming up or writing a row or a memory object; after the owner's step back (this build's memory-downgrade --to 15,
// MAIN-RULING :34188 / :34103 (4)) it opens the folder: its Memory list still shows the fact and it never sets memory aside. Its own downgrade
// check then passes on a copy (past its own checkpoint rows, which it refuses on its own folder too), and this checkout's server opens the folder again with the fact.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { stepBackToR25 } from "./testing/step-back-to-r25.ts";

const NEW_TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FACT = "The rollback shed key is under the blue pot.";
let root = "";
const started: ChildProcess[] = [];
const data = () => join(root, ".murage");
afterAll(async () => {
  for (const child of started) if (child.exitCode === null) await waitForExit(child, { signal: "SIGKILL" });
  if (root) await removeTempDir(root);
});

/** 1.0.25 (685e4130ed) with its own node_modules: MURAGE_R25_ROOT, or .r25 beside this tree; none is a setup failure, never a skip. */
function oldTree(): string {
  const dir = process.env.MURAGE_R25_ROOT || join(NEW_TREE, ".r25");
  if (!existsSync(join(dir, "server", "index.ts")) || !existsSync(join(dir, "node_modules")) || JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version !== "1.0.25")
    throw new Error(`setup: set MURAGE_R25_ROOT to a 1.0.25 (685e4130ed) tree with node_modules (looked at ${dir})`);
  return dir;
}

/** One fixture engine per tree: each tree's own fake ACP CLI. */
const config = (tree: string) => JSON.stringify({ defaultModel: { instanceId: "fixture", model: "fake-acp-model" }, instances: {
  fixture: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_READY: "1" }, config: { cli: join(tree, "server/testing/fake-acp-cli.ts"), fullAuto: false } },
} });

type Server = { child: ChildProcess; base: string; headers: Record<string, string>; out: () => string };
async function spawnServer(tree: string) {
  writeFileSync(join(data(), "config.json"), config(tree));
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(tree, "server/testing/fake-engine-server-preload.mjs")).href, join(tree, "server/index.ts")], {
    cwd: tree, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NODE_ENV: "test", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_ACP_POOL: "1" },
  });
  started.push(child);
  child.stdout?.on("data", bytes => { output += bytes; }); child.stderr?.on("data", bytes => { output += bytes; });
  return { child, base, out: () => output };
}
async function boot(tree: string): Promise<Server> {
  const { child, base, out } = await spawnServer(tree);
  for (const deadline = Date.now() + 120_000; ;) {
    try { if ((await fetch(base + "/api/health")).ok) break; } catch { /* starting */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`setup: the server in ${tree} did not start:\n${out().slice(-6000)}`);
    await new Promise(r => setTimeout(r, 150));
  }
  const proof = await (await fetch(base + "/api/desktop-secret")).json() as { secret: string };
  return { child, base, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }, out };
}
/** A start that must refuse: whether it ever answered health, its exit code (null: still running at the deadline) and its output. */
async function refusedStart(tree: string) {
  const { child, base, out } = await spawnServer(tree);
  let served = false;
  for (const deadline = Date.now() + 120_000; child.exitCode === null && Date.now() < deadline;) {
    try { if ((await fetch(base + "/api/health")).ok) served = true; } catch { /* not listening */ }
    await new Promise(r => setTimeout(r, 150));
  }
  const code = child.exitCode;
  if (code === null) await waitForExit(child, { signal: "SIGKILL" });
  return { served, exited: code !== null && code !== 0, out: out() };
}
/** Every file in the data folder and the hash of its bytes. */
function bytesOf(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) { const path = join(entry.parentPath, entry.name); files[path.slice(dir.length + 1)] = createHash("sha256").update(readFileSync(path)).digest("hex"); }
  return files;
}
const changed = (before: Record<string, string>, after: Record<string, string>) => Object.keys({ ...before, ...after }).filter(key => before[key] !== after[key]).sort();
/** The chat database as SQLite reads it (its WAL included): every schema object with its SQL, and every table's rows, hashed per table. */
function rowsOf(file: string): Record<string, string> {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hash = (rows: unknown[]) => createHash("sha256").update(JSON.stringify(rows, (_, v) => typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)).digest("hex");
    const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as { type: string; name: string; sql: string | null }[];
    const found: Record<string, string> = {};
    for (const object of objects) found[`${object.type} ${object.name}`] = object.sql ?? "(automatic)";
    for (const { name } of objects.filter(o => o.type === "table")) found[`rows ${name}`] = hash(db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY 1`).all());
    return found;
  } finally { db.close(); }
}
const memory = async (server: Server, body: Record<string, unknown>) => {
  const response = await fetch(server.base + "/api/memory/action", { method: "POST", headers: { ...server.headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
/** 1.0.25's own step back (its recovery command) on a copy without its own checkpoint rows: it refuses any schema object it does not know. */
function preflight(old: string): string {
  const copy = join(root, "downgrade-copy"); cpSync(data(), copy, { recursive: true });
  const emptied = spawnSync(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
    for (const t of ["memory_checkpoint_exclusions", "memory_checkpoint_publications", "memory_checkpoint_members", "memory_checkpoint_heads"])
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t)) db.exec("DELETE FROM " + t); db.close();`, join(copy, "messages.db")], { encoding: "utf8", timeout: 60_000 });
  if (emptied.status !== 0) throw new Error(`setup emptying the checkpoint tables: ${emptied.stderr.slice(-800)}`);
  const check = spawnSync(process.execPath, [join(old, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", copy, "--to", "13"], { cwd: old, encoding: "utf8", env: { PATH: process.env.PATH, HOME: root, NODE_ENV: "test" }, timeout: 120_000 });
  return check.status === 0 && /"ok":\s*true/.test(check.stdout) ? "passes" : `refuses ${(check.stdout + check.stderr).slice(-400)}`;
}
const listed = async (server: Server) => JSON.stringify((await memory(server, { action: "list" })).body?.records ?? null);

it.skipIf(process.platform === "win32")("H243 rollback: a folder this server wrote with memory on opens on the real 1.0.25 with its memory, passes its downgrade check and opens here again", async () => {
  const old = oldTree();
  root = realpathSync(mkdtempSync(join(tmpdir(), "h243-rollback-")));
  mkdirSync(data(), { recursive: true }); mkdirSync(join(root, ".fuigo")); writeFileSync(join(root, ".fuigo/auth.json"), "{}");
  const mine = await boot(NEW_TREE);
  for (const [step, body] of [["memory on", { action: "configure", mode: "active" }], ["remember", { action: "remember", actionId: "h243-rollback-fact", text: FACT }]] as const) {
    const got = await memory(mine, body);
    if (got.status !== 200) throw new Error(`setup ${step}: ${got.status} ${JSON.stringify(got.body).slice(0, 600)}`);
  }
  if (!(await listed(mine)).includes(FACT)) throw new Error("setup: this server does not list the kept fact");
  await waitForExit(mine.child, { signal: "SIGTERM" });
  // Straight on the folder this build wrote (memory format 16), 1.0.25 refuses by design: it never comes up and writes nothing.
  writeFileSync(join(data(), "config.json"), config(old));
  const before = bytesOf(data()), rowsBefore = rowsOf(join(data(), "messages.db"));
  const straight = await refusedStart(old);
  expect({ served: straight.served, exited: straight.exited, newer: straight.out.includes("MEMORY_SCHEMA_NEWER"), listening: straight.out.includes("murage server on ") }, straight.out.slice(-3000))
    .toEqual({ served: false, exited: true, newer: true, listening: false });
  // Nothing written: no row of any table, no memory object (the folder stays at format 16) and no file beyond 1.0.25's own settings and status. The two approval card triggers are the
  // only schema change: 1.0.25 puts its own version of them on every open, refused or not, and this build puts its own back (asserted below).
  const after = bytesOf(data()), rowsRefused = rowsOf(join(data(), "messages.db"));
  expect(changed(rowsBefore, rowsRefused), `the refused start wrote nothing else (files it rewrote: ${changed(before, after).join(", ")})`).toEqual(["trigger approval_card_insert", "trigger approval_card_update"]);
  expect(changed(before, after).filter(file => !/^((bots|browser-modes|config|memory-upgrade-(counts|overall|status))\.json|env\/owner-env\.[0-9a-f]+|messages\.db-(wal|shm))$/.test(file)), "the refused start wrote no other file (only its own settings and memory upgrade status)").toEqual([]);
  // The owner's step back (this build's recovery command, --to 15); then 1.0.25 starts on the folder.
  stepBackToR25(data());
  const starting = boot(old);
  await expect(starting, "1.0.25 starts on the stepped-back folder").resolves.toMatchObject({ base: expect.any(String) });
  const back = await starting;
  const shown = await listed(back);
  const aside = back.out().split("\n").filter(line => line.includes("memory set aside"));
  await waitForExit(back.child, { signal: "SIGTERM" });
  const check = preflight(old);
  const again = await boot(NEW_TREE);
  const reopened = (await listed(again)).includes(FACT);
  await waitForExit(again.child, { signal: "SIGTERM" });
  expect({ aside, kept: shown.includes(FACT), check, reopened }, back.out().slice(-3000)).toEqual({ aside: [], kept: true, check: "passes", reopened: true });
  const approval = (found: Record<string, string>) => Object.entries(found).filter(([key]) => key.startsWith("trigger approval_card_"));
  expect(approval(rowsOf(join(data(), "messages.db"))), "this build's start puts its approval card triggers back").toEqual(approval(rowsBefore));
}, 300_000);
