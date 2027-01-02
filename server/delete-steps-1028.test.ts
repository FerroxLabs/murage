// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every step of a delete says whether it is done, and the saved record of the delete goes only when all are. Every row goes through the real
// server: the DELETE the app sends, Try again now, the next start.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { chatDeletionNote, deletionNote } from "../src/lib/deletion-notes.ts";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { ADDON_VERSION } from "./engine-exclusion.ts";
import { recordOwnerDeletion } from "./owner-deletions.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { keepOut } from "./testing/keep-out.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { denyFixtureRead } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { desktopHeaders, healthOk, startServer, waitExited } from "./testing/strict-fs.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const NOW = Date.now() - 3_600_000;
const task = (threadId: string) => ({ threadId, title: `Fixture ${threadId}`, createdAt: NOW, resumeCursors: {} });
const at = (...parts: string[]) => join(DATA_DIR, ...parts);
useOutsideStoreFixture();
beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); });
afterEach(() => closeDatabase());

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
// Windows mode bits do not deny these operations. Refuse just this path in the child and require proof it was attempted.
function denial(file: string, method: "readFileSync" | "rmSync" | "lstatSync" = "readFileSync", probeRead = false) {
  const arm = at("fixture-deny"), hit = at("fixture-denied");
  const hook = process.platform !== "win32" ? "" : `
    import { syncBuiltinESMExports } from "node:module";
    const arm = ${JSON.stringify(arm)}, hit = ${JSON.stringify(hit)}, method = "${method}";
    function install() {
      const original = fs[method];
      fs[method] = (path, ...args) => {
        if (path === ${JSON.stringify(file)} && fs.existsSync(arm)) {
          fs.writeFileSync(hit, method);
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }
        return original(path, ...args);
      };
      syncBuiltinESMExports();
      if (${probeRead}) {
        try { fs.readFileSync(${JSON.stringify(file)}); } catch (error) { fs.writeFileSync(arm + ".ready", error.code); }
      } else fs.writeFileSync(arm + ".ready", "");
    }
    // The Windows server installs its guarded rmSync at startup, before Delete can run.
    if (fs.existsSync(arm)) install();
    else fs.watchFile(arm, { interval: 20, persistent: false }, stat => {
      if (!stat.size) return;
      fs.unwatchFile(arm);
      install();
    });`;
  return { hook, async block(beforeBoot = false) {
    if (!hook) {
      if (method === "rmSync") return keepOut(join(file, "kept"), 0o500);
      if (method === "lstatSync") return keepOut(dirname(file), 0o400);
      return denyFixtureRead(file);
    }
    put(arm, "go");
    if (probeRead) await expect.poll(() => existsSync(arm + ".ready") && readFileSync(arm + ".ready", "utf8")).toBe("EACCES");
    else if (!beforeBoot) await expect.poll(() => existsSync(arm + ".ready")).toBe(true);
    return () => { rmSync(arm); expect(existsSync(hit) && readFileSync(hit, "utf8")).toBe(method); };
  } };
}

const bot = (id: string, name: string, chats: string[]) => ({ id, name, threadId: chats[0], section: "Ops", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, tasks: chats.map(task) });
/** Two bots, Finch and Wren, and a room; one owner line in every chat but `empty`. */
async function home(seed: (db: DatabaseSync) => void = () => {}, empty: string[] = []) {
  const db = database();
  for (const chat of ["finch-main", "finch-old", "wren-main", "room-main"]) if (!empty.includes(chat)) db.prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)")
    .run(chat, `m-${chat}`, NOW, `Hello ${chat}`, JSON.stringify({ id: `m-${chat}`, role: "user", kind: "text", text: `Hello ${chat}`, at: NOW }));
  seed(db);
  closeDatabase(); await stopWalMaintenance();
  put(at("config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  // a stand-in for the native helper that finds no engine open: no delete here waits for an engine's folder
  put(at("fixture-helper.cjs"), `module.exports={version:()=>${ADDON_VERSION},lock:()=>true,processes:()=>[process.pid,process.ppid].map(pid=>({pid,ppid:0,mine:true,start:1,exe:process.execPath,argv:["node","server"]})),renameNoReplace:()=>2,fullSync:()=>{},writers:()=>({writers:[],unreadable:[]})};`);
  put(at("bots.json"), JSON.stringify([bot("finch", "Finch", ["finch-main", "finch-old"]), bot("wren", "Wren", ["wren-main"])]));
  put(at("groups.json"), JSON.stringify([{ id: "room", name: "Room", threadId: "room-main", memberIds: ["finch", "wren"], defaultResponder: { kind: "member", botId: "finch" }, bulletin: "", unread: false, createdAt: NOW, tasks: [task("room-main")] }]));
}
type Call = (method: string, path: string) => Promise<{ status: number; body: any }>;
async function onServer<T>(use: (call: Call, output: () => string) => Promise<T>, env: Record<string, string> = {}): Promise<T> {
  const start = async () => {
    const port = await freePortBlock([0, 1], 21_961, 2_000);
    return { port, run: startServer(dirname(DATA_DIR), port, { NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: at("fixture-helper.cjs"), MURAGE_DATA_DIR: DATA_DIR, ...env,
      NODE_OPTIONS: [env.NODE_OPTIONS, `--import=${new URL("./testing/idle-load-preload.mjs", import.meta.url).href}`].filter(Boolean).join(" ") }) };
  };
  let { port, run } = await start(), up = await healthOk(port, run, 150_000);
  // another test's server took the port between the look and the start: this server never ran, so it starts on another one
  for (let left = 3; !up && left > 0 && run.exited() !== undefined && run.out().includes("EADDRINUSE"); left--) { ({ port, run } = await start()); up = await healthOk(port, run, 150_000); }
  try {
    expect(up, run.out().slice(-4000)).toBe(true);
    const headers = await desktopHeaders(port);
    return await use(async (method, path) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers }); return { status: response.status, body: await response.json() }; }, run.out);
  } finally {
    run.child.kill("SIGTERM");
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
  }
}
/** Read or change messages.db beside the running server. */
function sql<T>(use: (db: DatabaseSync) => T): T { const db = new DatabaseSync(at("messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); return use(db); } finally { db.close(); } }
const count = (query: string) => sql(db => Number(db.prepare(query).get()!.n));
const rows = (chat: string) => count(`SELECT count(*) AS n FROM messages WHERE thread_id='${chat}'`);
const pending = () => existsSync(at("pending-deletions.json")) ? (JSON.parse(readFileSync(at("pending-deletions.json"), "utf8")) as Array<{ threadIds: string[] }>).filter(entry => entry.threadIds.length).length : 0;
/** Used when a fixture keeps a fault in place and the journal must retain what is owed. */
const waiting = () => pending() > 0 && (JSON.parse(readFileSync(at("pending-deletions.json"), "utf8")) as Array<{ threadIds: string[]; owed?: unknown }>).some(entry => entry.threadIds.length && !entry.owed);
const waitForOwedJournal = async (ms: number) => { for (const end = Date.now() + ms; waiting() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 100)); };
const waitForDeletionBootPass = async (_call: Call, output: () => string) =>
  expect.poll(() => output().includes("conversation deletion: start-up pass tried"), { timeout: 45_000 }).toBe(true);
const listed = async (call: Call) => (await call("GET", "/api/bots?messages=0")).body.bots.map((item: any) => [item.id, item.tasks.map((chat: any) => chat.threadId)]);

/** Makes the server's saves of `file` fail while `fixture-arm` is there (only those a `when` text is missing from, if given). */
function failingSave(file: string, when = "") {
  const hook = at("fixture-hook.mjs");
  put(hook, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (from, to) => { if (to === ${JSON.stringify(at(file))} && fs.existsSync(${JSON.stringify(at("fixture-arm"))}) && !(${JSON.stringify(when)} && fs.readFileSync(from, "utf8").includes(${JSON.stringify(when)}))) throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" }); return rename(from, to); };
syncBuiltinESMExports();`);
  return { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` };
}
const decided = (threadId: string, botId: string) => JSON.stringify({ at: new Date(NOW).toISOString(), threadId, botId, tool: "Bash", summary: `Hello ${threadId}`, decision: "allowed", source: "owner" }) + "\n";
const OWED = { what: "Removed; finishing cleanup", where: "local memory; Murage retries automatically" };

it("the saved list of unfinished deletions never says a listed bot is deleted", { timeout: 120_000 }, async () => {
  await home(db => { for (const key of ["finch-gone", "robin-main", "bot:robin"]) recordOwnerDeletion(db, key); });
  put(at("workspaces", "finch", "MEMORY.md"), "fixture\n");
  // both stay unfinished: what the decision log says of their chats cannot be removed
  put(at("decisions.ndjson"), decided("finch-gone", "finch") + decided("robin-main", "robin"));
  put(at("pending-deletions.json"), JSON.stringify([["finch-gone", "finch"], ["robin-main", "robin"]].map(([threadId, botId], i) => ({ id: `1b3f5a1e-6c1d-4a0b-9b52-0d9a8f7c6e5${i}`, createdAt: NOW, threadIds: [threadId], botIds: [botId], engineHomes: [], attachments: [], artifactBlobs: [], leftovers: [], desks: [{ botId, threadId }] }))));
  const env = failingSave("decisions.ndjson");
  writeFileSync(at("fixture-arm"), "");
  await onServer(async () => waitForOwedJournal(4_000), env);
  const kept = (JSON.parse(readFileSync(at("pending-deletions.json"), "utf8")) as Array<{ threadIds: string[]; botIds?: string[] }>).filter(entry => entry.threadIds.length);
  expect(kept.map(entry => [entry.threadIds, entry.botIds])).toEqual([[["finch-gone"], []], [["robin-main"], ["robin"]]]);
  expect(existsSync(at("workspaces", "finch", "MEMORY.md"))).toBe(true);
});

it.each(["restart", "try again"] as const)("a deleted bot's chat whose words the database refused to remove stays owed (%s)", { timeout: 120_000 }, async how => {
  await home();
  await onServer(async call => {
    sql(db => db.exec("CREATE TRIGGER fixture_fault BEFORE DELETE ON messages WHEN old.thread_id='finch-old' BEGIN SELECT RAISE(ABORT,'fixture fault'); END"));
    const answer = await call("DELETE", "/api/bots/finch");
    sql(db => db.exec("DROP TRIGGER fixture_fault"));
    expect({ status: answer.status, rows: [rows("finch-main"), rows("finch-old")] }, `setup: one chat's words are still there ${JSON.stringify(answer.body)}`).toEqual({ status: 200, rows: [0, 1] });
    expect.soft(pending(), "still owed").toBe(1);
    expect.soft(answer.body.leftovers).toContainEqual(OWED);
    if (how === "try again") await call("POST", "/api/deletions/retry");
  });
  if (how === "restart") await onServer(waitForDeletionBootPass);
  expect({ rows: rows("finch-old"), pending: pending() }).toEqual({ rows: 0, pending: 0 });
});

it.each([["routines", "restart"], ["routines", "try again"], ["learning", "restart"], ["learning", "try again"], ["calls", "restart"], ["calls", "try again"]] as const)("a deleted bot's %s that could not be removed stay owed (%s)", { timeout: 120_000 }, async (what, how) => {
  await home();
  put(at("routines.json"), JSON.stringify({ version: 1, runs: [], routines: [{ id: "digest-finch", botId: "finch", name: "Digest", prompt: "Check the mail.", target: "bot", runOn: "ember", enabled: true,
    schedule: { type: "once", at: NOW + 86_400_000 }, durationMinutes: 30, nextRunAt: NOW + 86_400_000, createdAt: NOW, updatedAt: NOW }] }));
  const locked = at("learning-local", "finch", "kept");
  put(join(locked, "notes.txt"), "fixture\n");
  const removal = denial(dirname(locked), "rmSync");
  const env = what === "learning" && removal.hook ? preload(removal.hook) : failingSave("routines.json", "digest-finch");
  const left = () => what === "routines" ? readFileSync(at("routines.json"), "utf8").includes("digest-finch") : what === "learning" ? existsSync(join(locked, "notes.txt"))
    : count("SELECT count(*) AS n FROM bot_call_settings WHERE key LIKE '%finch%'") > 0;
  await onServer(async call => {
    if (what === "routines") writeFileSync(at("fixture-arm"), "");
    const unlock = what === "learning" ? await removal.block() : undefined;
    if (what === "calls") sql(db => db.exec("INSERT OR REPLACE INTO bot_call_settings(key,value) VALUES('enabled:finch','1'); CREATE TRIGGER fixture_fault BEFORE DELETE ON bot_call_settings BEGIN SELECT RAISE(ABORT,'fixture fault'); END"));
    const answer = await call("DELETE", "/api/bots/finch").finally(unlock);
    if (what === "routines") rmSync(at("fixture-arm"));
    if (what === "calls") sql(db => db.exec("DROP TRIGGER fixture_fault"));
    expect({ status: answer.status, listed: (await listed(call)).length, left: left() }, "setup: the bot is gone, this is not").toEqual({ status: 200, listed: 1, left: true });
    expect.soft(pending(), "still owed").toBe(1);
    if (how === "try again") await call("POST", "/api/deletions/retry");
  }, env);
  if (how === "restart") await onServer(waitForDeletionBootPass);
  expect({ left: left(), pending: pending() }).toEqual({ left: false, pending: 0 });
});

it.each(["restart", "try again"] as const)("a decision log that cannot be read keeps the delete owed and its lines unshown (%s)", { timeout: 120_000 }, async how => {
  await home();
  const log = at("decisions.ndjson");
  put(log, decided("finch-old", "finch") + decided("wren-main", "wren"));
  const read = denial(log);
  const shown = async (call: Call) => (await call("GET", "/api/decisions")).body.decisions.map((row: any) => row.summary);
  await onServer(async call => {
    const allowRead = await read.block();
    const answer = await call("DELETE", "/api/bots/finch/tasks/finch-old").finally(allowRead);
    expect({ status: answer.status, rows: rows("finch-old") }).toEqual({ status: 200, rows: 0 });
    expect.soft(pending(), "still owed").toBe(1);
    expect.soft(await shown(call)).toEqual(["Hello wren-main"]);
    if (how === "try again") await call("POST", "/api/deletions/retry");
  }, read.hook ? preload(read.hook) : undefined);
  if (how === "restart") await onServer(waitForDeletionBootPass);
  expect({ summary: readFileSync(log, "utf8").includes("Hello finch-old"), pending: pending() }).toEqual({ summary: false, pending: 0 });
});

const resultsFile = () => at("delegation-receipts.json");
const resultFor = (sourceThreadId: string) => ({ id: sourceThreadId, sourceThreadId, toBotId: "wren", toBotName: "Wren", status: "done", result: `Hello ${sourceThreadId}`, finishedAt: NOW });
const deleteOld = (call: Call) => call("DELETE", "/api/bots/finch/tasks/finch-old");

// Join the running server's boot pass before inspecting its replies or running its next sweep.
function afterBoot(fault = "", sweep = false) {
  return preload(`
    ${fault}
    fs.watchFile(mark + ".go", { interval: 20, persistent: false }, async stat => {
      if (!stat.size) return;
      fs.unwatchFile(mark + ".go");
      const { joinBootSettle, resettleStranded } = await import(${JSON.stringify(new URL("./delegations.ts", import.meta.url).href)});
      const boot = joinBootSettle(() => { throw new Error("no boot pass"); });
      if (!boot) throw new Error("boot held");
      await boot.job;
      if (${sweep}) resettleStranded();
      fs.writeFileSync(mark + ".done", "");
    });`);
}
async function runPass() {
  put(at("fixture-mark.go"), "go");
  await expect.poll(() => existsSync(at("fixture-mark.done")), { timeout: 20_000 }).toBe(true);
}

it("receipt file: a read lock during Delete cannot restore a result on sweep", { timeout: 120_000 }, async () => {
  await home();
  const file = resultsFile(), kept = resultFor("wren-main");
  put(file, JSON.stringify([resultFor("finch-old"), kept]));
  // Delete can replace the loaded receipt without reading it. Probe the read denial in the server first.
  const read = denial(file, "readFileSync", true);
  await onServer(async call => {
    const allowRead = await read.block();
    if (!read.hook) expect(() => readFileSync(file)).toThrow(expect.objectContaining({ code: "EACCES" }));
    const answer = await deleteOld(call).finally(allowRead);
    expect([answer.status, rows("finch-old")]).toEqual([200, 0]);
    await runPass();
    expect([JSON.parse(readFileSync(file, "utf8")), pending()]).toEqual([[kept], 0]);
  }, afterBoot(read.hook, true));
});

it("receipt file: a torn reply cannot repopulate a deleted chat still listed at boot", { timeout: 120_000 }, async () => {
  await home(db => recordOwnerDeletion(db, "finch-old"), ["finch-old"]);
  const bytes = JSON.stringify([{ ...resultFor("finch-old"), reply: { text: "previous answer" } }]).slice(0, -1);
  put(resultsFile(), bytes);
  const env = afterBoot(`
    DatabaseSync.prototype.prepare = function(query) {
      if (query.includes("transcript_index_state") && new Error().stack.includes("cleanThreadSetAside")) {
        fs.writeFileSync(mark, "");
        throw new Error("cleanup unavailable");
      }
      return prepare.call(this, query);
    };`);
  await onServer(async call => {
    await runPass();
    expect([existsSync(at("fixture-mark")), (await listed(call))[0]]).toEqual([true, ["finch", ["finch-main", "finch-old"]]]);
    expect([rows("finch-old"), readFileSync(resultsFile(), "utf8")]).toEqual([0, bytes]);
  }, env);
  rmSync(at("fixture-mark.go"));
  rmSync(at("fixture-mark.done"));
  await onServer(async call => {
    await runPass();
    expect([(await listed(call))[0], rows("finch-old")]).toEqual([["finch", ["finch-main"]], 0]);
  }, afterBoot());
});

it("receipt file: Delete finishes without hard links", { timeout: 120_000 }, async () => {
  await home();
  const file = resultsFile(), kept = resultFor("wren-main");
  put(file, JSON.stringify([kept, null, resultFor("finch-old")]));
  const env = preload(`
    import { syncBuiltinESMExports } from "node:module";
    const link = fs.linkSync;
    fs.linkSync = (from, to) => { if (from === ${JSON.stringify(file)}) throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); return link(from, to); };
    syncBuiltinESMExports();`);
  await onServer(async call => {
    const answer = await deleteOld(call);
    expect([answer.status, rows("finch-old"), pending(), JSON.parse(readFileSync(file, "utf8"))]).toEqual([200, 0, 0, [kept]]);
  }, env);
});

it("receipt file: no kept copy or promise in chat after Delete", { timeout: 120_000 }, async () => {
  await home();
  const file = resultsFile(), bytes = JSON.stringify([resultFor("finch-old")]).slice(0, -1);
  put(file, bytes);
  await onServer(async call => {
    const answer = await deleteOld(call);
    const copies = readdirSync(DATA_DIR).filter(name => name.startsWith("delegation-receipts.json.corrupt-"));
    expect([answer.status, rows("finch-old"), pending()]).toEqual([200, 0, 0]);
    expect([chatDeletionNote(deletionNote(answer.body)), copies, readFileSync(file, "utf8")]).toEqual([null, [], bytes]);
    expect((await call("POST", "/api/deletions/retry")).body.result.leftovers).toEqual([]);
  });
});

it.each(["read", "save", "expired"] as const)("receipt file: unchanged after an unavailable %s result", { timeout: 120_000 }, async fault => {
  await home();
  const file = resultsFile(), gone = resultFor("finch-old");
  if (fault === "expired") gone.finishedAt -= 49 * 3_600_000;
  const bytes = JSON.stringify([gone, resultFor("wren-main")]);
  put(file, bytes);
  const read = denial(file);
  let allowRead = fault === "read" ? await read.block(true) : undefined;
  await onServer(async call => {
    if (fault === "save") put(at("fixture-arm"), "");
    const answer = await deleteOld(call);
    allowRead?.(); allowRead = undefined;
    expect([answer.status, rows("finch-old"), pending(), readFileSync(file, "utf8")]).toEqual([200, 0, 0, bytes]);
    if (answer.body.leftovers?.length) {
      expect(answer.body.leftovers).toEqual([OWED]);
      await expect.poll(async () => (await call("GET", "/api/deletions/owed?cleanup=1")).body.cleanup, { timeout: 12_000 })
        .toEqual({ memory: false, search: false });
    } else {
      expect(deletionNote(answer.body)).toBeNull();
    }
    const replay = await deleteOld(call);
    expect([replay.status, rows("finch-old"), pending(), readFileSync(file, "utf8"), deletionNote(replay.body)]).toEqual([200, 0, 0, bytes, null]);
  }, allowRead && read.hook ? preload(read.hook) : failingSave("delegation-receipts.json")).finally(() => allowRead?.());
});

it("opening a deleted chat that could not leave the list does not bring its old transcript back", { timeout: 120_000 }, async () => {
  await home(() => {}, ["finch-old", "finch-main"]);
  await onServer(async call => {
    // as a start leaves it that could not take the deleted chat off the list: listed, on record, no messages, its old file still there
    sql(db => recordOwnerDeletion(db, "finch-old"));
    for (const chat of ["finch-old", "finch-main"]) put(at(`messages-${chat}.json`), JSON.stringify([{ id: `old-${chat}`, role: "user", kind: "text", text: `Hello again ${chat}`, at: NOW }]));
    expect((await listed(call))[0]).toEqual(["finch", ["finch-main", "finch-old"]]);
    const words = async (chat: string) => ((await call("GET", `/api/threads/${chat}/messages?limit=100`)).body.messages ?? []).map((row: any) => row.text);
    expect.soft(await words("finch-old")).toEqual([]);
    expect(await words("finch-main")).toEqual(["Hello again finch-main"]);
  });
  expect(rows("finch-old")).toBe(0);
});

it("a refused first send keeps its failed thread deletion owed even without messages", { timeout: 120_000 }, async () => {
  await home(undefined, ["finch-old"]);
  const sends = () => count("SELECT count(*) AS n FROM owner_sends WHERE thread_id='finch-old' AND text='held words'");
  await onServer(async call => {
    sql(db => db.exec(`INSERT INTO owner_sends(kind,owner_id,thread_id,send_id,queue_id,fingerprint,text,status,created_at,updated_at)
      VALUES ('bot','finch','finch-old','fixture-send','fixture-queue','digest','held words','refused',1,2);
      CREATE TRIGGER fixture_fault BEFORE DELETE ON owner_sends WHEN old.thread_id='finch-old' BEGIN SELECT RAISE(ABORT,'fixture fault'); END`));
    const answer = await call("DELETE", "/api/bots/finch");
    sql(db => db.exec("DROP TRIGGER fixture_fault"));
    expect([answer.status, sends(), rows("finch-old"), (await listed(call)).length]).toEqual([200, 1, 0, 1]);
    expect([pending(), answer.body.leftovers]).toEqual([1, expect.arrayContaining([OWED])]);
    await call("POST", "/api/deletions/retry");
  });
  expect([pending(), sends(), rows("wren-main")]).toEqual([0, 0, 1]);
});

it("an unreachable learning parent keeps the bot cleanup owed", { timeout: 120_000 }, async () => {
  await home();
  const root = at("learning-local"), note = join(root, "finch", "note");
  put(note, "lesson");
  put(join(root, "wren", "note"), "kept");
  const lookup = denial(dirname(note), "lstatSync");
  await onServer(async call => {
    // The earlier lesson sweep can list the parent, but looking up the deleted bot fails with EACCES.
    const unlock = await lookup.block();
    const answer = await call("DELETE", "/api/bots/finch").finally(unlock);
    expect([answer.status, existsSync(note), (await listed(call)).length, answer.body.warning]).toEqual([200, true, 1, undefined]);
    expect([pending(), answer.body.leftovers]).toEqual([1, expect.arrayContaining([OWED])]);
  }, lookup.hook ? preload(lookup.hook) : undefined);
  await onServer(waitForDeletionBootPass);
  expect([pending(), existsSync(note), readFileSync(join(root, "wren", "note"), "utf8")]).toEqual([0, false, "kept"]);
});

it("unreadable schedules and watches go only with their own bot", { timeout: 120_000 }, async () => {
  await home();
  const file = at("routines.json");
  const kept = { id: "digest", botId: "wren", prompt: "Keep me", name: "Other", schedule: { type: "future" } };
  put(file, JSON.stringify({ version: 1, runs: [], routines: [kept, { ...kept, botId: "finch", name: "Private", prompt: "Old prompt" },
    { ...kept, id: "watch", botId: "finch", name: "Watching", schedule: { type: "once", at: NOW + 86_400_000 }, watch: {} }] }));
  await onServer(async call => {
    const names = async () => (await call("GET", "/api/routines")).body.unloadable.map((row: any) => row.name);
    expect(await names()).toEqual(["Other", "Private", "Watching"]);
    expect((await call("DELETE", "/api/bots/finch")).status).toBe(200);
    expect([await names(), JSON.parse(readFileSync(file, "utf8")).routines, pending()]).toEqual([["Other"], [kept], 0]);
  });
});

function preload(source: string) {
  const hook = at("fixture-start.mjs");
  put(hook, `import fs from "node:fs"; import { DatabaseSync } from "node:sqlite";
    const mark = ${JSON.stringify(at("fixture-mark"))};
    const prepare = DatabaseSync.prototype.prepare;
    ${source}`);
  return { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` };
}

it("a failed artifact table lookup preserves a kept chat's shared file", { timeout: 120_000 }, async () => {
  await home();
  const hash = "a".repeat(64), file = at("artifact-files", hash + ".txt");
  put(file, "shared");
  const env = preload(`
    let checking = false;
    DatabaseSync.prototype.prepare = function(query) {
      const statement = prepare.call(this, query);
      if (query.startsWith("DELETE FROM artifacts WHERE thread_id")) checking = true;
      if (checking && query.includes("FROM sqlite_master") && query.includes("name=?")) {
        const get = statement.get.bind(statement);
        statement.get = (...args) => {
          if (args[0] === "artifacts") { fs.writeFileSync(mark, ""); throw new Error("schema unavailable"); }
          return get(...args);
        };
      }
      return statement;
    };`);
  await onServer(async call => {
    sql(db => {
      for (const [bot, thread] of [["finch", "finch-old"], ["wren", "wren-main"]]) db.prepare(`INSERT INTO artifacts(id,name,kind,mime,bytes,sha256,extension,created_at,bot_id,thread_id,run_id,source_root,relative_path,source_fingerprint)
        VALUES(?,'shared.txt','text','text/plain',6,?,'.txt',1,?,?,'run','root','shared.txt','fixture')`).run(bot, hash, bot, thread);
    });
    const answer = await call("DELETE", "/api/bots/finch/tasks/finch-old");
    expect([existsSync(at("fixture-mark")), count("SELECT count(*) AS n FROM artifacts WHERE thread_id='wren-main'"), rows("finch-old")]).toEqual([true, 1, 0]);
    expect([existsSync(file), pending(), Boolean(answer.body.failed?.length || answer.body.leftovers?.length)]).toEqual([true, 1, true]);
  }, env);
  await onServer(waitForDeletionBootPass);
  expect([readFileSync(file, "utf8"), pending()]).toEqual(["shared", 0]);
});

it("Try again cannot finish a delete while the engine is retiring", { timeout: 120_000 }, async () => {
  await home();
  const driver = new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href;
  const builtIn = new URL("./drivers/builtIn.ts", import.meta.url).href;
  const file = at("decisions.ndjson"), read = denial(file);
  const env = preload(`
    ${read.hook}
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(builtIn)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(driver)});
    const driver = makeLateTerminalDriver();
    BUILT_IN_DRIVERS.push({ ...driver, async create(input) {
      const instance = await driver.create(input);
      instance.adapter.resetSession = async id => {
        if (id !== "finch-old") return;
        fs.writeFileSync(mark, "");
        while (!fs.existsSync(mark + ".done")) await new Promise(resolve => setTimeout(resolve, 20));
      };
      return instance;
    } });`);
  put(at("config.json"), JSON.stringify({ instances: { fixture: { driver: "fakeLateTerminal" } } }));
  put(file, decided("finch-old", "finch") + decided("wren-main", "wren"));
  await onServer(async call => {
    const allowRead = await read.block();
    const deleting = call("DELETE", "/api/bots/finch/tasks/finch-old");
    try {
      await expect.poll(() => existsSync(at("fixture-mark")), { timeout: 20_000 }).toBe(true);
      const retry = await call("POST", "/api/deletions/retry");
      expect([retry.status, retry.body.started, pending()]).toEqual([200, 0, 1]);
      expect(retry.body.result.line).toContain("still in progress");
    } finally {
      put(at("fixture-mark.done"), "");
      await deleting.finally(allowRead);
    }
    expect([(await deleting).status, pending()]).toEqual([200, 1]);
  }, env);
  await onServer(waitForDeletionBootPass);
  expect([pending(), readFileSync(file, "utf8").includes("Hello finch-old")]).toEqual([0, false]);
});

it("a failed commit proof read keeps the journal until the next start", { timeout: 120_000 }, async () => {
  await home(db => db.exec("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-finch','bot','finch','[]',0)"));
  const env = preload(`
    DatabaseSync.prototype.prepare = function(query) {
      if (query.includes("FROM owner_deleted_threads") && new Error().stack.includes("ConversationDeletions.unlisted")) {
        fs.writeFileSync(mark, "");
        throw new Error("proof unavailable");
      }
      return prepare.call(this, query);
    };`);
  await onServer(async call => {
    sql(db => db.exec("CREATE TRIGGER fixture_fault BEFORE INSERT ON memory_deny WHEN new.kind='scope' BEGIN SELECT RAISE(ABORT,'fixture fault'); END"));
    const answer = await call("DELETE", "/api/bots/finch");
    sql(db => db.exec("DROP TRIGGER fixture_fault"));
    expect([existsSync(at("fixture-mark")), (await listed(call)).length, rows("finch-old"), Boolean(answer.body.warning)]).toEqual([true, 1, 1, true]);
    expect(pending()).toBe(1);
    expect((await call("POST", "/api/deletions/retry")).body.started).toBe(0);
    expect([pending(), rows("finch-old")]).toEqual([1, 1]);
  }, env);
  await onServer(waitForDeletionBootPass);
  expect([pending(), rows("finch-old"), rows("finch-main"), rows("wren-main")]).toEqual([0, 0, 0, 1]);
});
