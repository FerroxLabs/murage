// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H282 fixture: the real server spawned as the app spawns it, a bot's private Codex scope from the real builder and a Codex running in it,
// so a Delete leaves that scope owed (deletion-removed-truth-boot.test.ts, EnginesSettings.retry-boot.dom.test.ts).
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { removeTempDir, waitForExit } from "./cleanup.ts";
import { buildScope, type ScopeFixture } from "./engine-scope-fixture.ts";
import { freePortBlock } from "./ports.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./platform-fixtures.ts";
import { sameFolder } from "../engine-plan-core.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
export const PAIR = { what: "Codex's own copy of this conversation", where: "Murage's private Codex folder for this bot" };
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Server { child: ChildProcess; base: string; secret: string; stderr: () => string; out: () => string }
const running: Server[] = [];
const homes: string[] = [];
const codexes: ChildProcess[] = [];
/** Ends every Codex, server and home this module started (the caller's afterEach). */
export async function cleanupWorlds(): Promise<void> {
  for (const codex of codexes.splice(0)) if (codex.exitCode === null && codex.signalCode === null) await waitForExit(codex, { signal: "SIGKILL" });
  for (const server of running.splice(0)) await stopFixtureServer(server.child);
  for (const home of homes.splice(0)) await removeTempDir(home);
}

/** One start of the app over `home`, with the engine-exclusion helper of this checkout. */
export async function boot(home: string): Promise<Server> {
  const port = await freePortBlock([0, 1]);
  const secret = randomBytes(32).toString("hex");
  let stderr = "", stdout = "";
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_DEV_DESKTOP_SECRET: secret,
    },
    stdio: process.platform === "win32" ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", chunk => (stdout = (stdout + chunk).slice(-16_000)));
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const server = { child, base: `http://127.0.0.1:${port}`, secret, stderr: () => stderr, out: () => stdout };
  running.push(server);
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`${server.base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr.slice(-2000)}`);
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr.slice(-2000)}`);
    await sleep(150);
  }
  return server;
}
export async function stop(server: Server): Promise<void> {
  running.splice(running.indexOf(server), 1);
  await stopFixtureServer(server.child);
}

export async function api(server: Server, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": server.secret, ...(body ? { "content-type": "application/json" } : {}) };
  const res = await fetch(`${server.base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export function world(): { home: string; data: string; owner: string } {
  const home = mkdtempSync(join(tmpdir(), "murage-removedtruth-"));
  homes.push(home);
  const data = join(home, ".murage"), owner = join(home, ".codex");
  mkdirSync(data, { recursive: true });
  mkdirSync(owner, { recursive: true });
  chmodSync(FAKE_CLAUDE, 0o755);
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy" }, config: { cli: FAKE_CLAUDE } } } }));
  return { home, data, owner };
}

/** A Codex running in `scope` until `release()` (killed by its own pid). */
async function codexIn(home: string, scope: ScopeFixture): Promise<{ release: () => Promise<void> }> {
  const program = join(home, "bin", process.platform === "win32" ? "codex.exe" : "codex");
  if (!existsSync(program)) { mkdirSync(dirname(program), { recursive: true }); copyFileSync(process.execPath, program); chmodSync(program, 0o755); }
  // as Murage starts it in a private scope: its arguments name the scope (engine-closed.ts namesScope)
  const codex = spawn(program, ["-e", "process.send('ready'); setInterval(() => {}, 1000)", "--", "-C", scope.home], {
    env: { ...fixturePlatformEnv(), HOME: home, CODEX_HOME: scope.home }, stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
  });
  codexes.push(codex);
  const [message] = await once(codex, "message", { signal: AbortSignal.timeout(10_000) });
  expect(message).toBe("ready");
  return { release: async () => { await waitForExit(codex, { signal: "SIGKILL" }); } };
}

/** A bot with two conversations and its private Codex scope holding both, a Codex running in it; the owner deletes the second one
 * (DELETE route), so the record stays owed on the scope. */
export async function deletedWithScope(server: Server, w: { home: string; data: string; owner: string }, name: string): Promise<{ botId: string; threadId: string; scope: ScopeFixture; recordId: string; release: () => Promise<void> }> {
  const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
  const created = await api(server, "POST", "/api/bots", { name, modelSelection, requireAvailableModel: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  const task = await api(server, "POST", `/api/bots/${bot.id}/tasks`, {});
  expect(task.status, JSON.stringify(task.body)).toBe(201);
  const threadId = task.body.task.threadId as string;
  const folder = join(w.data, "workspaces", bot.id, "threads", threadId), otherFolder = join(w.data, "workspaces", bot.id, "threads", bot.threadId);
  mkdirSync(folder, { recursive: true });
  mkdirSync(otherFolder, { recursive: true });
  const scope = buildScope(join(w.data, "native"), "codex", bot.id, w.owner, folder, otherFolder);
  const { release } = await codexIn(w.home, scope);
  const before = new Set(pending(w.data).map((entry) => entry.id));
  const deleted = await api(server, "DELETE", `/api/bots/${bot.id}/tasks/${threadId}?nextThreadId=${bot.threadId}`);
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  const record = pending(w.data).find((entry) => !before.has(entry.id));
  expect(record, `the first attempt must leave the record owed on the scope (else this row proves nothing): ${JSON.stringify(deleted.body).slice(0, 800)} gone=${scope.gone.map((file) => existsSync(file))} codex=${codexes.at(-1)?.exitCode}/${codexes.at(-1)?.pid} ${server.stderr().slice(-800)}`).toBeDefined();
  expect(owedOn(record!, scope.home), JSON.stringify(record!.owed)).toBeDefined();
  expect(scope.gone.map((file) => existsSync(file)), "the first attempt touched the scope while its Codex ran").toEqual(scope.gone.map(() => true));
  return { botId: bot.id, threadId, scope, recordId: record!.id, release };
}

/** The real journal the server keeps (pending-deletions.json). */
export function pending(data: string): Array<{ id: string; owed?: { items?: Array<{ engine: string; code: string; home?: string; dismissedAt?: number }> } }> {
  const file = join(data, "pending-deletions.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}
export const owedOn = (entry: ReturnType<typeof pending>[number], home: string) =>
  entry.owed?.items?.find((item) => item.engine === "codex" && item.home?.startsWith("codex\0") && sameFolder(item.home.slice("codex\0".length), home))?.code;
/** The conversation in the scope, every file of it byte for byte and its rows in Codex's state database: the "untouched" check. */
export const snapshot = (scope: ScopeFixture) => {
  const db = new DatabaseSync(join(scope.home, "state_1.sqlite"), { readOnly: true });
  try { return [...scope.gone.map((file) => existsSync(file) ? readFileSync(file, "utf8") : null), ...(db.prepare("SELECT id FROM threads ORDER BY id").all() as Array<{ id: string }>).map((row) => row.id)]; } finally { db.close(); }
};
export const loginGeneration = (scope: ScopeFixture) => mkdirSync(join(scope.home, "login-g1"));
export const codexLine = async (server: Server) => ((await api(server, "GET", "/api/deletions/owed")).body.notices as Array<{ id: string; tryAgain: boolean }>).find((notice) => notice.id === "owed:codex");

