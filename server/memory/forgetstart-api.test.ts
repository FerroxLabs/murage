// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner forgets a memory, and Murage stops (a crash, the power) before the bots' notebooks are cleaned: the entry is gone from the page, so the
// owner has nothing left to press. The next start finishes the notebooks before any bot can take a turn. The real server on a real data folder with
// two bots, the owner's own route, a real SIGKILL at the named point (server/testing/forgetstart-preload.mjs) and a real restart.
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { backup, DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { Store } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited, type Run } from "../testing/strict-fs.ts";
import { ensureWorkspace } from "../workspace.ts";
import { withoutForgottenLines } from "./import.ts";
import { crashSignal } from "../testing/forget-crash.ts";
import { forgottenLineKeys } from "./line-keys.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { keepLineForgetRequester, owedBotLines } from "./restore.ts";
import { storeAnchorMessage } from "./testing/anchor-message.ts";

const PRELOAD = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "forgetstart-preload.mjs")).href;
const TEMPLATE = `${DATA_DIR}-forgetstart-template`, OTHER = "The fern sits by the window.";
const LINES = [1, 2].map(n => `Fixture owner note ${n}: the gate code lives in the blue binder on shelf ${n}.`);
type Bot = { id: string; threadId: string };
let bots: Bot[] = [], record = "", run: Run | undefined, port = 0, headers: Record<string, string> = {};

const notebook = (bot: Bot) => join(DATA_DIR, "workspaces", bot.id, "MEMORY.md");
function setBlocked(bot: Bot, blocked: boolean) {
  const file = notebook(bot);
  if (process.platform !== "win32") return chmodSync(dirname(file), blocked ? 0o500 : 0o700);
  // Windows ignores read-only on a directory. Prove the readable file itself refuses replacement.
  chmodSync(file, blocked ? 0o444 : 0o600);
  if (blocked) {
    const probe = file + ".probe";
    writeFileSync(probe, readFileSync(file), { flag: "wx" });
    try { expect(() => renameSync(probe, file)).toThrow(); }
    finally { rmSync(probe, { force: true }); }
  }
}
const topic = (bot: Bot) => join(DATA_DIR, "workspaces", bot.id, "memory", "binders.md");
const files = () => bots.flatMap(bot => [notebook(bot), topic(bot)]);
/** For each notebook file, which of the two lines it still holds. */
const held = (list = files()) => list.map(file => LINES.map((line, n) => readFileSync(file, "utf8").split("\n").includes(line) ? n + 1 : 0).filter(Boolean));
const marks = () => {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true, timeout: 15_000 });
  try { return (db.prepare("SELECT DISTINCT reason FROM memory_tombstones WHERE target_type='import' AND reason LIKE 'notebook-%' ORDER BY reason").all() as Array<{ reason: string }>).map(row => row.reason); }
  finally { db.close(); }
};
async function start(env: Record<string, string> = {}) {
  port = await freePortBlock([0, 1], 21_400, 200);
  run = startServer(dirname(DATA_DIR), port, { MURAGE_DATA_DIR: DATA_DIR, ...env });
  expect(await healthOk(port, run, 150_000), run.out().slice(-4000)).toBe(true);
  headers = await desktopHeaders(port);
}
async function stop() {
  if (!run) return;
  const old = run; run = undefined;
  if (old.exited() === undefined) old.child.kill("SIGTERM");
  expect(await waitExited(old), old.out().slice(-4000)).toBe(true);
}
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const forget = (more: object = {}) => api("POST", "/api/memory/action", { action: "forget", kind: "record", id: record, ...more });
/** The owner's Forget in a server that is stopped at `at`; what it leaves is the state the next start finds. */
async function stoppedForget(at: "saved" | "notebook", more: object = {}) {
  await start({ FORGETSTART_AT: at, NODE_OPTIONS: `--import ${PRELOAD}` });
  await forget(more).catch(() => undefined);
  const old = run!; run = undefined;
  await waitExited(old);
  expect({ signal: crashSignal(old.child.signalCode, old.child.exitCode, old.out()), said: old.out().includes(`FORGETSTART-STOPPED ${at}`) }).toEqual({ signal: "SIGKILL", said: true });
  expect(marks(), "the pass is owed, in the Forget's own commit").toEqual(["notebook-pending"]);
}

beforeAll(async () => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  bots = ["Fixture One", "Fixture Two"].map(name => { const bot = store.createBot({ name, section: "Home" }, { seedMessages: false }); return { id: bot.id, threadId: bot.threadId }; });
  reconcileMemoryRoster(store);
  database().exec("UPDATE memory_meta SET mode='active'");
  storeAnchorMessage(database(), bots[1]!.threadId, "m-forgetstart", "An earlier fixture message.", "user");
  closeDatabase();
  await start();
  const saved = (await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-forgetstart-1", text: LINES[0] })).body.record;
  record = saved.id;
  expect((await api("POST", "/api/memory/action", { action: "correct", id: record, version: saved.version, text: LINES[1] })).status).toBe(200);
  await stop();
  for (const bot of bots) {
    ensureWorkspace(bot.id);
    writeFileSync(notebook(bot), `# Notes\n${LINES[0]}\n${LINES[1]}\n${OTHER}\n`);
    writeFileSync(topic(bot), `# Binders\n${LINES[1]}\n${OTHER}\n`);
  }
  closeDatabase(); cpSync(DATA_DIR, TEMPLATE, { recursive: true });
}, 300_000);
async function resetFixture() {
  for (const bot of bots) if (existsSync(notebook(bot))) setBlocked(bot, false);
  await stop(); closeDatabase(); removeTempDirSync(DATA_DIR); cpSync(TEMPLATE, DATA_DIR, { recursive: true });
}
afterEach(resetFixture);
afterAll(() => { removeTempDirSync(TEMPLATE); });

it("notebook restart 1", async () => {
  const [free, stuck] = bots as [Bot, Bot];
  await start();
  setBlocked(stuck, true);
  expect((await forget()).status).toBe(503);
  expect({ files: held([notebook(free), notebook(stuck)]), marks: marks() }).toEqual({ files: [[], [1, 2]], marks: ["notebook-pending"] });
  const save = async (name: string, bot = free) => {
    const path = `/api/bots/${bot.id}/${name}`, loaded = (await api("GET", path)).body;
    return api("PUT", path, { text: `${loaded.text.trimEnd()}\n${LINES[1]}\n`, [name === "memory" ? "baseRevision" : "expectedRevision"]: loaded.revision });
  };
  for (const name of ["memory", "general-notes"]) {
    expect.soft((await save(name)).status, name).toBe(200);
    const saved = await save(name, stuck);
    expect.soft({ status: saved.status, code: saved.body.code }, name).toEqual({ status: 409, code: "memory_busy" });
  }
  expect.soft(held([notebook(free)])).toEqual([[2]]);
  expect.soft(await waiting()).toEqual([stuck.id]);
  await stop();
  setBlocked(stuck, false);
  await start();
  expect(held()).toEqual([[2], [], [], []]);
  expect(await waiting()).toEqual([]);
  for (const name of ["memory", "general-notes"]) expect((await save(name)).status).toBe(200);
  await stop();
  await start();
  expect(held()).toEqual([[2], [], [], []]);
  expect((await api("GET", `/api/bots/${free.id}/general-notes`)).body.text).toContain(LINES[1]);
}, 300_000);

it("notebook restart 3", async () => {
  const first = "4217. Garden shelf", second = "6382. Garden shelf";
  for (const mode of ["live", "restart"]) {
    await start();
    const saved = await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-shelf", text: first });
    expect(saved.status).toBe(200);
    const id = saved.body.record.id;
    for (const bot of bots) writeFileSync(notebook(bot), `${first}\n${second}\n${OTHER}\n`);
    if (mode === "restart") {
      await stop();
      await stoppedForget("saved", { id });
      await start();
    } else expect((await forget({ id })).status).toBe(200);
    expect.soft(bots.map(bot => readFileSync(notebook(bot), "utf8")), mode).toEqual(bots.map(() => `${second}\n${OTHER}\n`));
    if (mode === "live") await resetFixture();
  }
}, 300_000);

it("notebook restart 4", async () => {
  const bot = bots[0]!;
  for (const path of [join(DATA_DIR, "bots.json"), notebook(bot)]) {
    await stoppedForget("saved");
    const aside = join(DATA_DIR, "aside");
    renameSync(path, aside);
    await start();
    const during = marks();
    await stop();
    renameSync(aside, path);
    await start();
    const shapes = await api("GET", `/api/bots/${bot.id}/shapes`), prompt = JSON.stringify(shapes.body);
    expect(shapes.status).toBe(200);
    expect(prompt).toContain(OTHER);
    expect.soft({ during, files: held(), given: LINES.filter(line => prompt.includes(line)), after: marks() }, path)
      .toEqual({ during: ["notebook-pending"], files: [[], [], [], []], given: [], after: ["notebook-complete"] });
    if (path.endsWith("bots.json")) await resetFixture();
  }
}, 300_000);

it("notebook restart 5", async () => {
  await stoppedForget("saved");
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    for (const bot of bots) keepLineForgetRequester(db, forgottenLineKeys(OTHER), bot.id, true);
    expect(owedBotLines(db).size).toBe(2);
  } finally { db.close(); }
  await start({ FORGETSTART_AT: "busy", NODE_OPTIONS: `--import ${PRELOAD}` });
  expect(run!.out()).toContain("FORGETSTART-BUSY");
  await stop();
  const read = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try {
    expect({ owed: owedBotLines(read).size, marks: marks(), files: held(), other: files().filter(file => readFileSync(file, "utf8").includes(OTHER)) })
      .toEqual({ owed: 1, marks: ["notebook-complete"], files: [[], [], [], []], other: [] });
  } finally { read.close(); }
}, 300_000);

it("stopped between the save and the notebooks: the start cleans every notebook before it answers", async () => {
  await stoppedForget("saved");
  expect(held(), "nothing was cleaned yet").toEqual([[1, 2], [2], [1, 2], [2]]);
  await start();
  expect({ held: held(), marks: marks() }).toEqual({ held: [[], [], [], []], marks: ["notebook-complete"] });
  for (const file of files()) expect(readFileSync(file, "utf8")).toContain(OTHER);
}, 300_000);

it("stopped in the middle of the notebooks, one bot begun and one not: the start cleans the rest", async () => {
  await stoppedForget("notebook");
  expect(held([notebook(bots[0]!), notebook(bots[1]!)]).map(lines => lines.length).sort(), "one notebook was cleaned, one was not").toEqual([0, 2]);
  await start();
  expect({ held: held(), marks: marks() }).toEqual({ held: [[], [], [], []], marks: ["notebook-complete"] });
}, 300_000);

it.each([1, 2])("notebook edits from version %i", async revision => {
  await stoppedForget("saved", { revision });
  await start();
  expect({ held: held(), marks: marks() }).toEqual({ held: revision === 1 ? [[], [], [], []] : [[1], [], [1], []], marks: ["notebook-complete"] });
  for (const file of files()) expect(readFileSync(file, "utf8")).toContain(OTHER);
}, 300_000);

it("nothing owed: the owner's same words, written again after a finished Forget, stay, and the start touches no notebook", async () => {
  await start();
  expect((await forget()).status).toBe(200);
  expect({ held: held(), marks: marks() }).toEqual({ held: [[], [], [], []], marks: ["notebook-complete"] });
  const loaded = (await api("GET", `/api/bots/${bots[0]!.id}/memory`)).body;
  expect((await api("PUT", `/api/bots/${bots[0]!.id}/memory`, { text: `${loaded.text.trimEnd()}\n${LINES[1]}\n`, baseRevision: loaded.revision })).status).toBe(200);
  await stop();
  // every file and folder of the notebooks: the inode, the times (a rewrite or a rename changes one of them) and the bytes
  const look = () => Object.fromEntries((readdirSync(join(DATA_DIR, "workspaces"), { recursive: true }) as string[]).sort().map(name => {
    const path = join(DATA_DIR, "workspaces", name), stat = statSync(path, { bigint: true });
    return [name, `${stat.ino} ${stat.mtimeNs} ${stat.ctimeNs} ${stat.isFile() ? readFileSync(path, "utf8") : ""}`];
  }));
  const before = look();
  await start();
  expect(held()).toEqual([[2], [], [], []]);
  expect(look()).toEqual(before);
}, 300_000);

it("a notebook that cannot be written at the start: Murage starts, nothing of the bot's chat is lost and the forgotten line is not put before the bot; the next start that can write it does the rest", async () => {
  const [free, stuck] = bots as [Bot, Bot];
  await stoppedForget("saved");
  setBlocked(stuck, true);
  await start();
  expect({ held: held([notebook(free), topic(free), notebook(stuck)]), marks: marks() }).toEqual({ held: [[], [], [1, 2]], marks: ["notebook-pending"] });
  const chat = (await api("GET", `/api/threads/${stuck.threadId}/messages?limit=30`)).body.messages as Array<{ text?: string }>;
  expect(chat.map(message => message.text)).toEqual(["An earlier fixture message."]);
  // what the bot is given to read of its notebook at a turn (Settings > the bot's instructions show the same text)
  const shapes = await api("GET", `/api/bots/${stuck.id}/shapes`), given = JSON.stringify(shapes.body);
  expect(shapes.status, given).toBe(200);
  expect({ other: given.includes(OTHER), forgotten: LINES.filter(line => given.includes(line)) }).toEqual({ other: true, forgotten: [] });
  await stop();
  setBlocked(stuck, false);
  await start();
  expect({ held: held(), marks: marks() }).toEqual({ held: [[], [], [], []], marks: ["notebook-complete"] });
}, 300_000);

const waiting = async () => (await api("GET", "/api/memory/status")).body.forget.bots.map((bot: Bot) => bot.id);
const retry = () => api("POST", "/api/memory/action", { action: "forget-retry" });

it("notebook restart 16", async () => {
  const copy = DATA_DIR + "-rescue-2026-01-02T00-00-00-000Z", stuck = bots[1]!;
  mkdirSync(copy);
  try {
    const saved = join(copy, "messages.db");
    // A forced stop can leave the corrected record in the WAL.
    const source = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      expect(source.prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(record)?.text).toBe(LINES[1]);
      await backup(source, saved);
    } finally { source.close(); }
    expect(readFileSync(saved).includes(LINES[1]!)).toBe(true);
    await start({ MURAGE_MEMCORE: "0" });
    setBlocked(stuck, true);
    expect((await forget()).status).toBe(503);
    expect(marks()).toEqual(["notebook-pending"]);
    const state = async () => (await api("GET", "/api/memory/status")).body.forget;
    const pending = { finished: false, pending: expect.arrayContaining(["rescue-copy"]) };
    await expect.poll(async () => (await state()).pending.includes("derived"), { timeout: 60_000 }).toBe(false);
    expect.soft(await state()).toMatchObject(pending);
    setBlocked(stuck, false);
    const retried = await retry();
    expect(retried.status).toBe(200);
    expect(held()).toEqual([[], [], [], []]);
    expect.soft(retried.body.forget).toMatchObject(pending);
    expect.soft(await state()).toMatchObject(pending);
    await stop();
    await start({ MURAGE_MEMCORE: "0" });
    expect.soft(await state()).toMatchObject(pending);
    expect(readFileSync(saved).includes(LINES[1]!)).toBe(true);
    removeTempDirSync(copy);
    const released = (await retry()).body.forget;
    expect(released.pending).not.toContain("rescue-copy");
    expect(released.finished).toBe(true);
  } finally { if (existsSync(copy)) removeTempDirSync(copy); }
}, 300_000);

it("notebook restart 7", async () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const idle = store.createBot({ name: "Fixture Three", section: "Home" }, { seedMessages: false });
  closeDatabase();
  await stoppedForget("saved");
  await start();
  expect(existsSync(notebook(idle))).toBe(false);
  expect({ files: held(), marks: marks(), waiting: await waiting() }).toEqual({ files: [[], [], [], []], marks: ["notebook-complete"], waiting: [] });
}, 300_000);

it("notebook restart 8", async () => {
  const bot = bots[0]!, path = notebook(bot), aside = join(DATA_DIR, "aside");
  await stoppedForget("saved");
  renameSync(path, aside);
  await start();
  expect(marks()).toEqual(["notebook-pending"]);
  expect.soft((await forget()).status).toBe(503);
  expect.soft(await waiting()).toEqual([bot.id]);
  expect.soft((await retry()).body.forget.bots.map((row: Bot) => row.id)).toEqual([bot.id]);
  renameSync(aside, path);
  const given = JSON.stringify((await api("GET", `/api/bots/${bot.id}/shapes`)).body);
  expect.soft(LINES.filter(line => given.includes(line))).toEqual([]);
  expect((await retry()).status).toBe(200);
  expect({ files: held(), marks: marks(), waiting: await waiting() }).toEqual({ files: [[], [], [], []], marks: ["notebook-complete"], waiting: [] });
}, 300_000);

it("notebook restart 9", async () => {
  const bot = bots[0]!;
  await stoppedForget("saved");
  renameSync(notebook(bot), join(DATA_DIR, "aside"));
  await start();
  expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
  await stop();
  await start();
  expect({ marks: marks(), waiting: await waiting() }).toEqual({ marks: ["notebook-complete"], waiting: [] });
}, 300_000);

it("notebook restart 10", async () => {
  const bot = bots[1]!, path = notebook(bot), aside = join(DATA_DIR, "aside");
  const env = { MURAGE_MEMCORE: "1" };
  await start({ ...env, FORGETSTART_AT: "core", NODE_OPTIONS: `--import ${PRELOAD}` });
  const saved = await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-window", text: OTHER });
  expect(saved.status).toBe(200);
  const noteId = saved.body.note.noteId;
  await api("POST", "/api/memory/action", { action: "notes-forget", noteIds: [noteId] }).catch(() => undefined);
  const old = run!; run = undefined;
  expect(await waitExited(old), old.out().slice(-800)).toBe(true);
  expect(old.out()).toContain("FORGETSTART-STOPPED core");
  expect(files().every(file => readFileSync(file, "utf8").includes(OTHER))).toBe(true);
  renameSync(path, aside);
  await start(env);
  expect((await api("POST", "/api/memory/action", { action: "notes-list" })).body.notes.map((note: any) => note.noteId)).not.toContain(noteId);
  expect.soft(readFileSync(notebook(bots[0]!), "utf8")).not.toContain(OTHER);
  expect.soft(await waiting()).toEqual([bot.id]);
  renameSync(aside, path);
  expect((await retry()).status).toBe(200);
  expect(files().filter(file => readFileSync(file, "utf8").includes(OTHER))).toEqual([]);
  expect(await waiting()).toEqual([]);
}, 300_000);

it("notebook restart 11", async () => {
  const long = "4217. Garden shelf", other = "6382. Garden shelf";
  await start({ MURAGE_MEMCORE: "1" });
  const saved = await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-shelf-core", text: long });
  const noteId = saved.body.note.noteId;
  for (const bot of bots) writeFileSync(notebook(bot), [long, other, OTHER].join("\n"));
  expect((await api("POST", "/api/memory/action", { action: "notes-forget", noteIds: [noteId] })).body.notes).toBe(1);
  for (const bot of bots) expect(readFileSync(notebook(bot), "utf8")).toBe([other, OTHER].join("\n"));
}, 300_000);

it("notebook restart 12", async () => {
  const line = "Garden shelf beside the window", input = [`1. ${line}`, `123) ${line}`, `- ${line}`, `1234. ${line}`, `21 ${line}`, `Near ${line}`].join("\n");
  const expected = input.split("\n").slice(3).join("\n");
  await start();
  const saved = await api("POST", "/api/memory/action", { action: "remember", actionId: "fixture-list", text: `1. ${line}` });
  for (const bot of bots) writeFileSync(notebook(bot), input);
  await stop();
  await stoppedForget("saved", { id: saved.body.record.id });
  await start();
  await stop();
  expect.soft(withoutForgottenLines(database(), input)).toBe(expected);
  for (const bot of bots) expect.soft(readFileSync(notebook(bot), "utf8")).toBe(expected);
}, 300_000);

it("notebook restart waits through an unavailable run marker", async () => {
  await stoppedForget("saved");
  const block = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    block.exec("CREATE TRIGGER pause_run BEFORE INSERT ON transcript_index_state WHEN NEW.name GLOB 'notebook_run:*' BEGIN SELECT RAISE(ABORT,'busy'); END");
  } finally { block.close(); }
  await start();
  expect((await api("GET", "/api/memory/status")).body.forget).toMatchObject({ finished: false, all: true });
  expect(marks()).toEqual(["notebook-pending"]);
  const resume = new DatabaseSync(join(DATA_DIR, "messages.db"), { timeout: 15000 });
  try { resume.exec("DROP TRIGGER pause_run"); } finally { resume.close(); }
  await retry();
  expect((await api("GET", "/api/memory/status")).body.forget.all).toBe(false);
  expect(held()).toEqual([[], [], [], []]);
}, 300_000);

it("notebook restart 13", async () => {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    db.prepare("INSERT INTO memory_tombstones VALUES('fixture-old','import','fixture-old',NULL,?,0,'notebook-pending',1)").run(forgottenLineKeys(OTHER)[0]!);
    db.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,0,1,1)").run("forgotten_requester_1026:" + JSON.stringify(["line", forgottenLineKeys(LINES[0]!)[0], bots[0]!.id]));
  } finally { db.close(); }
  await start();
  const status = (await api("GET", "/api/memory/status")).body.forget;
  expect.soft(status.pending).toContain("notebook-review");
  expect.soft((await retry()).body.forget.pending).toContain("notebook-review");
  expect(held()).toEqual([[1, 2], [2], [1, 2], [2]]);
  for (const file of files()) expect(readFileSync(file, "utf8")).toContain(OTHER);
  const review = (closeNotebookReview: unknown) => api("POST", "/api/memory/action", { action: "forget-retry", closeNotebookReview });
  expect((await review("true")).body.forget.pending).toContain("notebook-review");
  expect((await review(true)).body.forget.pending).not.toContain("notebook-review");
  await stop(); await start();
  expect((await api("GET", "/api/memory/status")).body.forget.pending).not.toContain("notebook-review");
  expect(held()).toEqual([[1, 2], [2], [1, 2], [2]]);
  for (const file of files()) expect(readFileSync(file, "utf8")).toContain(OTHER);
}, 300_000);

it("notebook restart 14", async () => {
  const bot = bots[0]!, path = topic(bot), aside = join(DATA_DIR, "aside");
  await stoppedForget("saved");
  renameSync(path, aside);
  await start();
  expect(await waiting()).toEqual([bot.id]);
  expect(marks()).toEqual(["notebook-pending"]);
  renameSync(aside, path);
  await retry();
  expect(held()).toEqual([[], [], [], []]);
  expect(await waiting()).toEqual([]);
}, 300_000);

it("notebook restart 15", async () => {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const idle = store.createBot({ name: "Fixture Four", section: "Home" }, { seedMessages: false });
  closeDatabase();
  await start();
  const saved = await api("PUT", `/api/bots/${idle.id}/memory`, { text: OTHER, baseRevision: "earlier" });
  expect(saved.status).toBe(409);
  expect(existsSync(notebook(idle))).toBe(false);
  expect((await forget()).status).toBe(200);
  expect(await waiting()).toEqual([]);
}, 300_000);

it("notebook steps 1", async () => {
  await start({ FORGETSTART_AT: "yield", NODE_OPTIONS: `--import ${PRELOAD}` });
  const server = run!;
  expect((await forget()).status).toBe(200);
  expect(held()).toEqual([[], [], [], []]);
  await stop();
  expect(server.out()).toContain("FORGETSTART-YIELD 1");
}, 300_000);
