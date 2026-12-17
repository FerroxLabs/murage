// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H243 rollback (Astra on 81a5692d80, MAIN :23555; owner q1026-revokestorm; the full H100 gate is q1026-downgrade's; OPEN NO-OWNER none).
// The room isolation proof (memory/session-proof.ts roomOnly) adds no schema object: 1.0.25 validates every memory_* object by exact text
// and sets memory aside on one it does not know. This checkout's server turns memory on and keeps a fact, stops, and the REAL 1.0.25
// server (its own tree: ROLLBACK_1025_OLD_BUILD, or extracted from git history into a .rollback-1025-old* directory here so this checkout's node_modules
// resolve) opens the folder: its Memory list still shows the fact and it never sets memory aside. Its own downgrade check then passes on a
// copy (past its own checkpoint rows, which it refuses on its own folder too), and this checkout's server opens the folder again with the fact.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

/** v1.0.25 as the public repository has it (the H100 gate's pin), then as this hub has it; the first one in history is extracted. */
const OLD_RELEASES = ["ffc62f8bb92da768cc1da8b4727a16497d9ccfa8", "685e4130ed"];
const OLD_RELEASE = OLD_RELEASES.find(sha => spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: resolve(dirname(fileURLToPath(import.meta.url)), "..") }).status === 0) ?? OLD_RELEASES.join(" or ");
const NEW_TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OLD_PATHS = ["server", "shared", "src", "scripts", "electron", "native", "testing", "package.json", "bot-library", "skills-library", "library", "skills", "tsconfig.json"];
const FACT = "The rollback shed key is under the blue pot.";
let root = "", extracted: string | undefined;
const started: ChildProcess[] = [];
const data = () => join(root, ".murage");
afterAll(async () => {
  for (const child of started) if (child.exitCode === null) await waitForExit(child, { signal: "SIGKILL" });
  if (root) await removeTempDir(root);
  if (extracted) rmSync(extracted, { recursive: true, force: true });
});

/** 1.0.25's tree: ROLLBACK_1025_OLD_BUILD, else extracted from this clone's history; neither fails, never skips. */
function oldTree(): string {
  const given = process.env.ROLLBACK_1025_OLD_BUILD;
  if (given) return resolve(given);
  const dir = extracted = join(NEW_TREE, `.rollback-1025-old-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const tar = spawnSync("git", ["archive", OLD_RELEASE, ...OLD_PATHS.filter(path => spawnSync("git", ["cat-file", "-e", `${OLD_RELEASE}:${path}`], { cwd: NEW_TREE }).status === 0)], { cwd: NEW_TREE, maxBuffer: 1 << 30 });
  if (tar.status !== 0) throw new Error(`set ROLLBACK_1025_OLD_BUILD or run with ${OLD_RELEASE} in git history: ${String(tar.stderr).slice(0, 400)}`);
  if (spawnSync("tar", ["-x", "-C", dir], { input: tar.stdout }).status !== 0) throw new Error(`extracting ${OLD_RELEASE} failed`);
  return dir;
}

/** One fixture engine per tree: each tree's own fake ACP CLI. */
const config = (tree: string) => JSON.stringify({ defaultModel: { instanceId: "fixture", model: "fake-acp-model" }, instances: {
  fixture: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_READY: "1" }, config: { cli: join(tree, "server/testing/fake-acp-cli.ts"), fullAuto: false } },
} });

type Server = { child: ChildProcess; base: string; headers: Record<string, string>; out: () => string };
async function boot(tree: string): Promise<Server> {
  writeFileSync(join(data(), "config.json"), config(tree));
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`;
  let output = "";
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(tree, "server/testing/fake-engine-server-preload.mjs")).href, join(tree, "server/index.ts")], {
    cwd: tree, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, NODE_ENV: "test", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_ACP_POOL: "1" },
  });
  started.push(child);
  child.stdout?.on("data", bytes => { output += bytes; }); child.stderr?.on("data", bytes => { output += bytes; });
  for (const deadline = Date.now() + 120_000; ;) {
    try { if ((await fetch(base + "/api/health")).ok) break; } catch { /* starting */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`setup: the server in ${tree} did not start:\n${output.slice(-6000)}`);
    await new Promise(r => setTimeout(r, 150));
  }
  const proof = await (await fetch(base + "/api/desktop-secret")).json() as { secret: string };
  return { child, base, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }, out: () => output };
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
  if (!existsSync(join(old, "server/index.ts"))) throw new Error(`setup: ${old} holds no ${OLD_RELEASE} tree`);
  root = realpathSync(mkdtempSync(join(tmpdir(), "h243-rollback-")));
  mkdirSync(data(), { recursive: true }); mkdirSync(join(root, ".fuigo")); writeFileSync(join(root, ".fuigo/auth.json"), "{}");
  const mine = await boot(NEW_TREE);
  for (const [step, body] of [["memory on", { action: "configure", mode: "active" }], ["remember", { action: "remember", actionId: "h243-rollback-fact", text: FACT }]] as const) {
    const got = await memory(mine, body);
    if (got.status !== 200) throw new Error(`setup ${step}: ${got.status} ${JSON.stringify(got.body).slice(0, 600)}`);
  }
  if (!(await listed(mine)).includes(FACT)) throw new Error("setup: this server does not list the kept fact");
  await waitForExit(mine.child, { signal: "SIGTERM" });
  const back = await boot(old);
  const shown = await listed(back);
  const aside = back.out().split("\n").filter(line => line.includes("memory set aside"));
  await waitForExit(back.child, { signal: "SIGTERM" });
  const check = preflight(old);
  const again = await boot(NEW_TREE);
  const reopened = (await listed(again)).includes(FACT);
  await waitForExit(again.child, { signal: "SIGTERM" });
  expect({ aside, kept: shown.includes(FACT), check, reopened }, back.out().slice(-3000)).toEqual({ aside: [], kept: true, check: "passes", reopened: true });
}, 300_000);
