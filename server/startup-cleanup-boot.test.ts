// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The real server, spawned as the app spawns it, with a pending conversation deletion on disk. The window gives a silent server a limit and then
// gives up: a deletion that has to read a large engine history must never stand between the start and the first /api/health. The slow engine
// folder is planted (MURAGE_TEST_ENGINE_JOB_HOLD_MS holds every engine job on a timer), so the first test fails on any build that waits for it.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const BOT = "f25024c1-a18e-4251-acf1-0c1713d9b6d9", THREAD = "2e9018ee-1f45-46be-8ed1-7a02fc022807";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** How long the planted job holds, and well inside it the bound the server must answer by: a start that waits for one job cannot pass. */
const JOB_HOLD_MS = 60_000, HEALTH_BOUND_MS = 45_000;

const children: ChildProcess[] = [], homes: string[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await waitForExit(child, { signal: "SIGKILL" });
  for (const home of homes.splice(0)) await removeTempDir(home);
});

function plantedHome(): { home: string; data: string; desk: string; journal: string } {
  const home = mkdtempSync(join(tmpdir(), "murage-startup-cleanup-"));
  homes.push(home);
  const data = join(home, ".murage"), desk = join(data, "workspaces", BOT, "threads", THREAD);
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "note.md"), "x");
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  const journal = join(data, "pending-deletions.json");
  writeFileSync(journal, JSON.stringify([{ id: "9b1c7c6e-6a3f-4a55-8a11-0f4e6c1d2b3a", createdAt: Date.now() - 86_400_000, threadIds: [THREAD], desks: [{ botId: BOT, threadId: THREAD }], botIds: [], engineSessions: {}, engineHomes: [], attachments: [], artifactBlobs: [], leftovers: [] }]));
  return { home, data, desk, journal };
}

async function boot(home: string, env: Record<string, string> = {}): Promise<{ child: ChildProcess; base: string; healthMs: Promise<number> }> {
  const port = await freePortBlock([0, 1], 19_599, 200);
  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let log = "";
  child.stdout!.on("data", chunk => (log += chunk));
  child.stderr!.on("data", chunk => (log += chunk));
  const healthMs = (async () => {
    while (Date.now() - started < JOB_HOLD_MS * 2) {
      try { if ((await fetch(`${base}/api/health`)).ok) return Date.now() - started; } catch { /* not up yet */ }
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}:\n${log.slice(-2000)}`);
      await sleep(50);
    }
    throw new Error(`server never came up:\n${log.slice(-2000)}`);
  })();
  return { child, base, healthMs };
}

const journalled = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Array<{ lastTriedAt?: number; attachments?: string[]; deferredAttachments?: string[] }>;

it("answers /api/health while every engine job is held, with the deletion still pending", async () => {
  const { home, journal, desk } = plantedHome();
  const { healthMs } = await boot(home, { MURAGE_TEST_ENGINE_JOB_HOLD_MS: String(JOB_HOLD_MS) });
  expect(await healthMs).toBeLessThan(HEALTH_BOUND_MS);
  expect(journalled(journal)).toHaveLength(1);
  expect(existsSync(desk)).toBe(true);
}, JOB_HOLD_MS * 2 + 30_000);

// ASTRA :12915 (MAIN-RULING 2026-12-01T22:44:32Z :12921): the answer to "Try again now" through the real route. The start pass's engine
// job is held, so the record is still pending when the owner presses; the answer names the next start or Try again now, never "keeps trying".
it("Try again now through POST /api/deletions/retry answers with the next start or Try again now", async () => {
  const { home, journal } = plantedHome();
  const { base, healthMs } = await boot(home, { MURAGE_TEST_ENGINE_JOB_HOLD_MS: "20000", MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" });
  await healthMs;
  expect(journalled(journal), "the start pass is still on it").toHaveLength(1);
  const proof = await (await fetch(`${base}/api/desktop-secret`)).json() as { secret: string };
  const pressed = await fetch(`${base}/api/deletions/retry`, { method: "POST", headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } });
  expect(pressed.status).toBe(200);
  const body = await pressed.json() as { result: { started: number; line: string } };
  expect(body.result.started, "the press tried the pending deletion").toBe(1);
  expect(body.result.line).toBe("Nothing changed yet. A folder in use is cleared at the next start, or press Try again now once it is closed.");
}, 150_000);

it("finishes the pending deletion after the port opens, with no restart", async () => {
  const { home, journal, desk } = plantedHome();
  const { healthMs } = await boot(home);
  await healthMs;
  const deadline = Date.now() + 90_000;
  while (journalled(journal).length && Date.now() < deadline) await sleep(100);
  expect(journalled(journal)).toEqual([]);
  expect(existsSync(desk)).toBe(false);
}, 150_000);

it("a kill in the middle of the pass loses nothing: the next start finishes the record", async () => {
  const { home, journal, desk } = plantedHome();
  const first = await boot(home, { MURAGE_TEST_ENGINE_JOB_HOLD_MS: "30000" });
  await first.healthMs;
  const deadline = Date.now() + 90_000;
  while (!journalled(journal)[0]?.lastTriedAt && Date.now() < deadline) await sleep(100);
  expect(journalled(journal)[0]?.lastTriedAt, "the pass began").toBeGreaterThan(0);
  await waitForExit(first.child, { signal: "SIGKILL" });
  expect(existsSync(desk)).toBe(true);

  const second = await boot(home);
  await second.healthMs;
  const end = Date.now() + 90_000;
  while (journalled(journal).length && Date.now() < end) await sleep(100);
  expect(journalled(journal)).toEqual([]);
  expect(existsSync(desk)).toBe(false);
}, 300_000);

// delsimple (MAIN-RULING 2026-12-01T17:54:40Z, "nothing in between"): a file a delete had to keep, because the attachment-name index could
// not yet vouch for it, is decided by the next start's pass, never by the index completing in this process. Hold backfill until the
// first pass moves the file into deferredAttachments in its journal, then let the same process finish indexing.
it("a kept attachment stays until the next start, even once the attachment index completes in this process", async () => {
  const { home, data, journal } = plantedHome();
  const first = await boot(home);
  await first.healthMs;
  const settled = Date.now() + 90_000;
  while (journalled(journal).length && Date.now() < settled) await sleep(100);
  await waitForExit(first.child, { signal: "SIGTERM", graceMs: 20_000 });

  const OTHER = "6c0f1d2e-3b4a-4c5d-8e6f-7a8b9c0d1e2f", FILE = "0d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a.png";
  const db = new DatabaseSync(join(data, "messages.db"));
  const put = db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', 'x', '{\"text\":\"x\"}')");
  db.exec("BEGIN");
  for (let i = 0; i < 6_000; i++) put.run(OTHER, `m${i}`, i);
  db.exec("COMMIT");
  db.prepare("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES ('attachment_name', 0, 0, 0)").run();
  db.close();
  mkdirSync(join(data, "attachments"), { recursive: true });
  const file = join(data, "attachments", FILE);
  writeFileSync(file, "x");
  writeFileSync(journal, JSON.stringify([{ id: "3f6b2a1c-9d8e-4f7a-b6c5-d4e3f2a1b0c9", createdAt: Date.now() - 86_400_000, threadIds: [THREAD], desks: [], botIds: [], engineSessions: {}, engineHomes: [], attachments: [FILE], artifactBlobs: [], leftovers: [] }]));
  const indexDone = () => {
    const read = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try { return (read.prepare("SELECT done FROM transcript_index_state WHERE name = 'attachment_name'").get() as { done: number } | undefined)?.done === 1; }
    finally { read.close(); }
  };

  const ready = join(home, "attachment-backfill-ready");
  const hold = join(home, "hold-attachment-backfill.mjs");
  writeFileSync(hold, `
    import { existsSync } from "node:fs";
    import { registerHooks } from "node:module";
    const allowBackfill = new Promise(resolve => {
      const wake = setInterval(() => {
        if (existsSync(${JSON.stringify(ready)})) { clearInterval(wake); resolve(); }
      }, 50);
      wake.unref();
    });
    globalThis.fixtureAllowAttachmentBackfill = allowBackfill;
    registerHooks({ load(url, context, next) {
      const result = next(url, context);
      if (!url.endsWith("/server/index.ts")) return result;
      const source = String(result.source), call = "holdTranscriptBackfillUntil(startupWritesReady());";
      if (source.split(call).length !== 2) throw new Error("Attachment backfill setup moved");
      return { ...result, source: source.replace(call,
        "holdTranscriptBackfillUntil(Promise.all([startupWritesReady(), Reflect.get(globalThis, 'fixtureAllowAttachmentBackfill')]).then(() => {}));") };
    } });
  `);
  const second = await boot(home, { NODE_OPTIONS: `--import=${pathToFileURL(hold).href}` });
  await second.healthMs;
  const passed = Date.now() + 90_000;
  let pending = journalled(journal);
  while (pending.length && !pending[0]?.deferredAttachments?.length && Date.now() < passed) {
    await sleep(50);
    pending = journalled(journal);
  }
  expect(pending[0]?.deferredAttachments, `the start pass kept the file: attachmentIndexDone=${indexDone()} exists=${existsSync(file)} pending=${pending.length}`).toEqual([FILE]);
  writeFileSync(ready, "ready");
  const indexed = Date.now() + 240_000;
  while (!indexDone() && Date.now() < indexed) await sleep(200);
  expect(indexDone(), "the attachment-name index completed in this process").toBe(true);
  await sleep(5_000);
  expect(existsSync(file), "nothing in between: the completed index does not remove the file").toBe(true);
  expect(journalled(journal)).toHaveLength(1);
  await waitForExit(second.child, { signal: "SIGTERM", graceMs: 20_000 });

  const third = await boot(home);
  await third.healthMs;
  const end = Date.now() + 90_000;
  while (journalled(journal).length && Date.now() < end) await sleep(100);
  expect(journalled(journal), "the next start finishes it").toEqual([]);
  expect(existsSync(file)).toBe(false);
}, 540_000);
