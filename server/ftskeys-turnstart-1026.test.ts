// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-ftskeys H289e, MAIN-RULING r176 addendum 2 (:44184) and away hb r659: the real same-engine turn start while the first start of
// this build runs its index pass over a large Fuigo index. The real server, spawned as the app spawns it, with one Fuigo instance (the
// fake ACP engine) whose FUIGO_HOME holds the index. A bot's first turn runs on the first boot; the server stops; an earlier build's
// index (rows of a deleted chat gone, its words still in reused pages, a large table of the engine's own) is put in that home and the
// mark is removed, as on the first start after an update; the server starts again and the owner sends a turn to the bot at once.
// Measured: when the turn reaches the engine (its session/prompt) against when the pass record leaves the real journal
// (pending-deletions.json). The pass holds the Fuigo instance for its one record (one file), so a turn that arrives during the VACUUM
// waits at the gate (instance-holds.ts admit) until that file's rewrite and the worker exit are done; it is never lost or refused.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const CUSTOM_HOST = new URL("./drivers/acp/custom.ts", import.meta.url).href;
const OFFTHREAD = new URL("./engine-history-offthread.ts", import.meta.url).href;
const WAITING = "Waiting while Murage finishes deleting a conversation."; // harness/instance-holds.ts WAITING_NOTE, the existing line
const SAID = ["vbrolqentix", "kzumarfoldy", "qespintrovu", "hgaldurmexo"];
const instrumentation = `
process.env.NODE_ENV = 'test'; globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
const { customAcpSupport } = await import(${JSON.stringify(CUSTOM_HOST)}); customAcpSupport.fluxReach = () => "elsewhere";
const fs = await import('node:fs');
const path = await import('node:path');
const dataDir = process.env.MURAGE_DATA_DIR;
const fuigoHome = path.join(dataDir, 'fixture-fuigo-home');
fs.mkdirSync(fuigoHome, { recursive: true }); fs.writeFileSync(path.join(fuigoHome, 'auth.json'), '{}');
const file = path.join(dataDir, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
cfg.instances.fuigoshape = { driver: 'fuigoAgent', displayName: 'Fuigo shape', config: { cli: ${JSON.stringify(FAKE_ACP)} },
  environment: { FUIGO_HOME: fuigoHome, FAKE_ACP_RPC_FULL_LOG: path.join(dataDir, 'fuigo.rpc'), FAKE_ACP_MCP_READY: '1',
    FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized', FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_PROMPT_SCOPE: '1' } };
fs.writeFileSync(file, JSON.stringify(cfg));
// the executor's own step reports: every finished vacuumIfFree step of an execute job, one line per run, by home
const { Worker } = await import('node:worker_threads');
const { engineHistoryTestHooks } = await import(${JSON.stringify(OFFTHREAD)});
engineHistoryTestHooks.createWorker = (workerPath) => {
  const worker = new Worker(workerPath); const post = worker.postMessage.bind(worker); let plans = null;
  worker.postMessage = (job) => { plans = job && job.kind === 'execute' ? job.plans : null; return post(job); };
  worker.on('message', (message) => {
    const step = plans && message && message.type === 'step' ? plans[message.key]?.steps?.[message.index] : undefined;
    if (step && step.k === 'vacuumIfFree') fs.appendFileSync(path.join(dataDir, 'vacuum-runs.log'), String(message.key).split('\\0').pop() + '\\n');
  });
  return worker;
};
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
};
const prompts = () => {
  const file = join(fixture.info.dataDir, "fuigo.rpc");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.method === "session/prompt").length : 0;
};
const passRecords = () => {
  const file = join(fixture.info.dataDir, "pending-deletions.json");
  try { return (JSON.parse(readFileSync(file, "utf8")) as Array<{ indexPass?: boolean }>).filter((entry) => entry.indexPass).length; } catch { return 0; }
};
const vacuumRuns = (home: string) => { const file = join(fixture.info.dataDir, "vacuum-runs.log"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line === home).length : 0; };
const waitingLines = async (threadId: string) => JSON.stringify((await api("GET", `/api/threads/${threadId}/messages`)).body ?? null).split(WAITING).length - 1;
const fileHas = (file: string, text: string) => [file, `${file}-wal`].some((name) => existsSync(name) && readFileSync(name).includes(text));

/** An earlier build's Fuigo index: the deleted chat's rows gone, its words in pages still in use, plus a large table of the engine's own. */
function plantIndex(file: string, megabytes: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE session_docs (session_id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated_at INTEGER NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL);
    CREATE VIRTUAL TABLE session_docs_fts USING fts5(title, content, content='session_docs', content_rowid='rowid');
    CREATE TRIGGER session_docs_ai AFTER INSERT ON session_docs BEGIN INSERT INTO session_docs_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content); END;
    CREATE TRIGGER session_docs_ad AFTER DELETE ON session_docs BEGIN INSERT INTO session_docs_fts(session_docs_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content); END;
    CREATE TRIGGER session_docs_au AFTER UPDATE ON session_docs BEGIN INSERT INTO session_docs_fts(session_docs_fts, rowid, title, content) VALUES ('delete', old.rowid, old.title, old.content); INSERT INTO session_docs_fts(rowid, title, content) VALUES (new.rowid, new.title, new.content); END;`);
  const add = db.prepare("INSERT INTO session_docs(session_id, cwd, updated_at, title, content, content_hash) VALUES (?,?,?,?,?,?)");
  add.run("old-gone-01", "/fixture/deleted", 1, "zzqqgone", "start", "h");
  add.run("old-kept-02", "/fixture/other", 1, "zzqqkept", "start xkeptresidue", "h");
  const grow = db.prepare("UPDATE session_docs SET content = content || ' ' || ? WHERE session_id = ?");
  SAID.forEach((word, k) => { grow.run(`line ${word}`, "old-gone-01"); grow.run(`keptline${k} stays`, "old-kept-02"); });
  db.exec("INSERT INTO session_docs_fts(session_docs_fts) VALUES('optimize')");
  db.prepare("DELETE FROM session_docs WHERE session_id = ?").run("old-gone-01");
  db.exec("INSERT INTO session_docs_fts(session_docs_fts) VALUES('optimize')");
  for (let k = 0; k < 4000 && Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count) > 0; k++) add.run(`old-kept-fill-${k}`, "/fixture/other", 1, "kept", `kept filler ${k}`, "h");
  db.exec("CREATE TABLE engine_cache(v TEXT)");
  const cache = db.prepare("INSERT INTO engine_cache VALUES (?)");
  const filler = "kept text ".repeat(2000);
  db.exec("BEGIN"); for (let k = 0; k < megabytes * 50; k++) cache.run(`${filler}${k}`); db.exec("COMMIT");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("H289e real turn start during the start index pass on a large Fuigo index", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("M-TURN1: an owner turn sent as the server starts its index pass over a large Fuigo index reaches the engine with the existing waiting line at most once, the words go, and the next start completes the pass with no second VACUUM", async () => {
    const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "fuigoshape");
    expect(instance).toBeTruthy();
    const created = await api("POST", "/api/bots", { name: "Index pass bot", modelSelection: { instanceId: "fuigoshape", model: instance.models?.options?.[0]?.id || instance.models?.default || "fixture-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id).tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "first turn before the update", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(prompts, { timeout: 60_000 }).toBe(1);
    await expect.poll(busy, { timeout: 60_000 }).toBe(false);
    const dataDir = fixture.info.dataDir;
    // baseline: the same restart and turn with no pass owed (no index, mark written), so the engine's own start is not counted as the wait
    await fixture.restart();
    const plainSent = Date.now();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "turn after a plain restart", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(prompts, { timeout: 120_000, interval: 10 }).toBe(2);
    const plainWait = Date.now() - plainSent;
    await expect.poll(busy, { timeout: 60_000 }).toBe(false);

    // the update: an earlier build's index in the instance's home, and no mark yet
    await fixture.stop();
    const index = join(dataDir, "fixture-fuigo-home", "sessions", "session_search.sqlite");
    plantIndex(index, Number(process.env.FTSKEYS_INDEX_MB ?? 400));
    rmSync(join(dataDir, "engine-index-pass-1026"), { force: true }); // no mark: the first start of this build
    const size = statSync(index).size;
    expect(size).toBeGreaterThan(300_000_000); // control: a large index
    expect(SAID.filter((word) => fileHas(index, word)).length).toBeGreaterThan(2); // control: the words are in the file

    await fixture.restart();
    const up = Date.now();
    let passSeen = 0, reached = 0, clean = 0;
    const watch = setInterval(() => {
      if (!passSeen && passRecords()) passSeen = Date.now();
      if (!reached && prompts() >= 3) reached = Date.now();
    }, 10);
    const cleanWatch = setInterval(() => { if (!clean && !SAID.some((word) => fileHas(index, word))) clean = Date.now(); }, 100);
    const sent = Date.now();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "first turn after the update", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(() => { const n = prompts(); if (n >= 3 && !reached) reached = Date.now(); return n; }, { timeout: 120_000, interval: 10 }).toBe(3);
    await expect.poll(() => clean, { timeout: 120_000, interval: 100 }).toBeGreaterThan(0); // the pass rewrote the file
    clearInterval(watch); clearInterval(cleanWatch);
    const journal = (() => { try { return JSON.parse(readFileSync(join(dataDir, "pending-deletions.json"), "utf8")) as any[]; } catch { return []; } })()
      .filter((entry) => entry.indexPass).map((entry) => ({ homes: entry.engineHomes.map((home: any) => home.engine), owed: entry.owed ?? null, reasons: entry.homeReasons ?? null, tried: entry.lastTriedAt ?? null }));
    const serverLines = readFileSync(fixture.info.logPath, "utf8").split("\n").filter((text) => /conversation deletion|engine history/.test(text)).slice(0, 20);
    console.log(`M-TURN1 index=${size}B passQueuedAt=+${passSeen ? passSeen - up : -1}ms turnSentAt=+${sent - up}ms turnReachedEngineAt=+${reached - up}ms wordsGoneAt=+${clean - up}ms turnWait=${reached - sent}ms turnReachedBeforeRewriteEnd=${reached < clean}`);
    console.log(`M-TURN1 journal ${JSON.stringify(journal)}`);
    for (const text of serverLines) console.log(`M-TURN1 server ${text}`);
    const home = join(dataDir, "fixture-fuigo-home");
    console.log(`M-TURN1 baseline plainRestartTurnWait=${plainWait}ms (no pass owed) vacuumRunsAfterTurn=${vacuumRuns(home)} waitingLines=${await waitingLines(bot.threadId)}`);
    // MAIN-RULER r177 (:44234 and addendum): the turn reached the engine and was not refused; the existing waiting line at most once;
    // the words are gone; after the turn the retry (the next start) completes the record with no second rewrite of the file
    expect(reached).toBeGreaterThan(0);
    await expect.poll(busy, { timeout: 60_000 }).toBe(false);
    expect(await waitingLines(bot.threadId)).toBeLessThanOrEqual(1);
    expect(SAID.filter((word) => fileHas(index, word))).toEqual([]);
    expect(vacuumRuns(home)).toBe(1);
    await fixture.restart();
    // the retry: the start-up pass of this start has tried the owed record
    await expect.poll(() => readFileSync(fixture.info.logPath, "utf8").includes("start-up pass tried"), { timeout: 120_000, interval: 100 }).toBe(true);
    expect(vacuumRuns(home)).toBe(1); // exactly one VACUUM of the file across the first attempt and the retry
    expect(passRecords()).toBe(0); // the retry completed the record
    expect(SAID.filter((word) => fileHas(index, word))).toEqual([]);
  }, 600_000);
});
