// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.22 release gate, the field sequence on the real path. Owners: lane deep1022-withheld-fable owns these witnesses, the runner's
// source rule (memory/memory-revocation.ts tick, io-budget.ts withoutSource); the revoke marker owns the windows; the harness owns the
// collector and its latch. W-SECRET-CONTROL pins who reads a reply that holds a credential (MAIN-RULING r238, Sean 2026-12-09 and
// 2026-12-16): the owner in his own direct chat reads it as written; the stored strict text and every other reader get it masked.
//
// Real server (the verification fixture, scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude
// driver over the fake CLI process, the owner's transcript read, the store file and the server's own log. The field log of 1.0.21
// (memory and relay lines only, never chat text) reads, for 27 hours:
//   [memory] revocation job: BG_DEFERRED; trying again                       (105 times)
//   [memory] fence recovery tier=0 thread=X refused=none parts=0 omitted=N cause=checking
//   turn dispatch recall=withheld thread=X                                    (19 withheld against 12 full)
// and the owner read "Murage left remembered details out of this reply." under every reply, in a brand-new chat too.
// (The held-back replies of the same report have another cause, the turn's secret latch; not changed on this branch.)
// What W-REPLAY reproduces on base: the runner refused on every write and the all-chat windows of a revoke in ANOTHER chat left open.
// What it does not: on this fixture the owner's own turn still reads recall=full with the windows open (its lines postdate nothing the
// window covers), so the turn-level fields are a regression guard here; window -> "left out" note is fence-pending-turn-api.test.ts T3.
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VerificationServer } from "../scripts/control-murage.ts";
import { LEFT_OUT_NOTE } from "./memory/fence-recovery.ts";
import { PENDING_ALL_THREADS } from "./memory/lineage-types.ts";
import { REPLY_WITHHELD } from "./owner-display.ts";
import { launchMemoryVerificationServer, waitForMemoryFixtureWindow } from "./testing/memory-verification-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const importUrl = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
const FIXTURE_VALUE = "FIXTURESECRET" + "123456";
const KEY_LINE = `Here is the key you asked for: api_key=${FIXTURE_VALUE}`;
const HARMLESS = "I made it to the harbour town.";
const HELD_NOTE = "Memory wasn't ready";
const DEFERRED_LINE = "[memory] revocation job: BG_DEFERRED; trying again";

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
function store<T>(read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return read(db); } finally { db.close(); }
}
const storedRows = (threadId: string): any[] => store(db => (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId) as { json: string }[]).map(row => JSON.parse(String(row.json))));
const openWindows = () => store(db => Number(db.prepare("SELECT (SELECT count(*) FROM memory_deny_pending) + (SELECT count(*) FROM memory_deny_pending_scope) AS n").get()!.n));
const shown = (row: any): string => JSON.stringify([row.text ?? "", row.tool ?? "", row.card ?? ""]);
const serverLog = () => readFileSync(fixture.info.logPath, "utf8");
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
const engineReplies = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "text" && m.actorKind !== "murage");
/** A brand-new chat: a new bot of that engine instance and its own thread. */
async function newChat(name: string, instanceId: string) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** One owner line in that chat; waits for `replies` new engine replies and still rows. `log` is the server log of this turn only. */
async function ownerTurn(bot: { id: string; threadId: string }, replies: number, line = "Fixture owner line: where did you get to?") {
  const seeded = new Set((await transcript(bot.threadId)).map(m => m.id));
  const logFrom = serverLog().length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line })).status).toBe(202);
  let last = -1, still = 0;
  const ended = await poll(async () => {
    const rows = (await transcript(bot.threadId)).filter(m => !seeded.has(m.id));
    still = rows.length === last ? still + 1 : 0; last = rows.length;
    return engineReplies(rows).length >= replies && still >= 4 ? rows : null;
  }, 90_000);
  const read = ended ?? (await transcript(bot.threadId)).filter(m => !seeded.has(m.id));
  return { bot, read, stored: storedRows(bot.threadId).filter(m => !seeded.has(m.id)), ended: ended !== null, log: serverLog().slice(logFrom) };
}
const freshChatTurn = async (name: string, instanceId: string, replies: number) => ownerTurn(await newChat(name, instanceId), replies);
const diag = (read: any[]) => `rows ${JSON.stringify(read.map(m => [m.role, m.kind, m.memoryNote ?? "", shown(m).slice(0, 110)]))}`;
const dispatchLines = (log: string) => log.split("\n").flatMap(line => line.match(/turn dispatch recall=\w+/)?.[0] ?? []);
const checkingLines = (log: string) => log.split("\n").filter(line => /\[memory\] fence recovery .* cause=checking/.test(line)).length;

describe("1.0.22 deep withheld, real path: the field log sequence replayed", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const claude = (replies: unknown) => ({ driver: "claudeAgent", displayName: "Claude fixture", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_TEXT_ONLY: "1", FAKE_CLAUDE_REPLIES: JSON.stringify(replies) } });
    const instances = { plain: claude([HARMLESS, HARMLESS]), keyonly: claude([[`${HARMLESS} ${KEY_LINE}`]]) };
    // The field trigger, in the server process: a memory worker slice (io-budget source "memory-worker") wakes the runner (every commit
    // does: revoke-commit.ts and the commit bus call wakeIfStarted). The slice's deferral (ioBudget.deferCurrentSlice) was deleted with
    // the helper pacing (q1025-nopace), so the wake from inside the worker slice is the whole trigger.
    // In the same step two revokes of lines of ANOTHER chat commit. A single Forget writes its rows at its commit and owes the runner
    // nothing (DESIGN-REVOKE-SIMPLE-1026, revoke-commit.ts commitRevokeIn): no job left, no window. The revoke that still opens the
    // all-chat window and leaves it to the runner is a fold bulk (revoke-commit.ts activateBulkRevoke), so that is the one this sequence
    // needs; it is opened, filled and activated by the production functions. The wake's microtask and the runner's deadline timer keep the
    // slice's store. Every module is the server's own instance; the stand-in is the slice's state, never the runner or the gate.
    fixture = await launchMemoryVerificationServer(process.env, undefined, {
      readyTimeoutMs: 60_000,
      env: { MURAGE_MEMORY_MODEL_DIR: resolve(process.env.MURAGE_MEMORY_MODEL_DIR ?? ".planning/memory-evidence/model") },
      instrumentationSource: `
      ${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
      const {MemoryWorkerController}=await import(${importUrl("server/memory/worker-controller.ts")});
      const runtimeStatus=MemoryWorkerController.prototype.status;
      MemoryWorkerController.prototype.status=function(){return {...runtimeStatus.call(this), modelWarm:this.modelWarm};};
      const gate=path.join(process.env.MURAGE_DATA_DIR,'deep1022-background-revoke');
      const watch=setInterval(async()=>{
        if(!fs.existsSync(gate))return;
        fs.rmSync(gate);
        try{
          const {ioBudget}=await import(${importUrl("server/io-budget.ts")});
          const {database}=await import(${importUrl("server/database.ts")});
          const {activateBulkRevoke,commitRevoke,openBulkRevoke}=await import(${importUrl("server/memory/revoke-commit.ts")});
          const {wakeIfStarted,memoryRevocationIdle}=await import(${importUrl("server/memory/memory-revocation.ts")});
          // the runner has ended whatever the first turn queued (a runner already ticking keeps the store it was started in)
          await memoryRevocationIdle();
          // one synchronous step: the worker slice's commit wake is queued first (its microtask keeps the slice's store), then the revoke commits
          ioBudget.withSource('memory-worker',()=>{wakeIfStarted();});
          const db=database();
          db.exec('BEGIN IMMEDIATE');
          let revokeId, single;
          const line=id=>({kind:'line',threadId:'deep1022-another-chat',messageIds:[id],cause:'forget'});
          const owed=id=>({state:db.prepare('SELECT state FROM memory_revoke_jobs WHERE revoke_id=?').get(id)?.state,windows:Number(db.prepare('SELECT (SELECT count(*) FROM memory_deny_pending WHERE revoke_id=?1)+(SELECT count(*) FROM memory_deny_pending_scope WHERE revoke_id=?1) AS n').get(id).n)});
          try{
            single=owed(commitRevoke(db,line('deep1022-single'),{inline:false}));
            revokeId=openBulkRevoke(db,'fold',false);
            commitRevoke(db,line('deep1022-line'),{inline:false,into:revokeId});
            activateBulkRevoke(db,revokeId);
            db.exec('COMMIT');
          }
          catch(error){db.exec('ROLLBACK');throw error;}
          const pending=db.prepare('SELECT 1 FROM memory_deny_pending WHERE revoke_id=? AND thread_id=?').get(revokeId, ${JSON.stringify(PENDING_ALL_THREADS)});
          fs.writeFileSync(gate+'.pending', String(!!pending));
          fs.writeFileSync(gate+'.single', JSON.stringify(single));
          fs.writeFileSync(gate+'.done','ok');
        }catch(error){fs.writeFileSync(gate+'.done','failed: '+String(error&&error.stack||error));}
      },100);
      watch.unref();
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 90_000);
  afterAll(async () => { await fixture?.close(); });

  it("W-REPLAY a revoke in another chat, woken from a background slice, holds neither a chat with history nor a brand-new chat: the runner walks it, both owner turns get full recall and no left-out note", async () => {
    // the owner's chat as it was before the revoke: one turn, so its engine session and its lines predate the revoke's commit
    const chat = await newChat("Chat with history", "plain");
    await waitForMemoryFixtureWindow();
    expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    expect(await poll(async () => {
      const { model, runtime } = (await api("GET", "/api/memory/status")).body;
      return runtime?.ready && runtime.modelWarm && model?.state === "ready" ? true : null;
    }, 25_000), "the pinned model is ready in the memory helper").toBe(true);
    const first = await ownerTurn(chat, 1);
    expect(first.ended, diag(first.read)).toBe(true);
    expect(dispatchLines(first.log), first.log.split("\n").filter(line => line.includes("turn dispatch recall=") || line.includes("[memory] recall")).join("\n")).toEqual(["turn dispatch recall=full"]);
    const gate = join(fixture.info.dataDir, "deep1022-background-revoke");
    writeFileSync(gate, "go");
    expect(await poll(() => existsSync(`${gate}.done`) ? readFileSync(`${gate}.done`, "utf8") : null, 20_000)).toBe("ok");
    expect(readFileSync(`${gate}.pending`, "utf8"), "the committed revoke opened the all-chat window").toBe("true");
    expect(JSON.parse(readFileSync(`${gate}.single`, "utf8")), "a single Forget is finished at its commit and opens no window").toEqual({ state: "done", windows: 0 });
    // the runner's part: with nothing else wrong it walks the revoke in well under a second; fifteen seconds of its retries on base
    await poll(() => openWindows() === 0 ? true : null, 15_000);
    const windowsBeforeTurn = openWindows();
    const again = await ownerTurn(chat, 1, "Fixture owner line: and after that?");
    const fresh = await freshChatTurn("Fresh chat after a background revoke", "plain", 1);
    expect(again.ended && fresh.ended, `${diag(again.read)} ${diag(fresh.read)}`).toBe(true);
    const notes = (rows: any[]) => rows.filter(m => m.memoryNote).map(m => String(m.tool?.name ?? m.text ?? "")).filter(note => note.includes(LEFT_OUT_NOTE) || note.includes(HELD_NOTE)).length;
    // base (435d038d9c + revoke-ioerr + withheld-compaction): the runner ticks as the background slice, the server's own background gate
    // refuses its writes (BG_DEFERRED, trying again), the '*' windows of a revoke in another chat stand, and the owner's next turn in
    // his own chat is dispatched without its memory and says so (the field lines, in the field order)
    expect({
      deferredRetries: serverLog().split("\n").filter(line => line.includes(DEFERRED_LINE)).length, windowsBeforeTurn,
      history: { dispatch: dispatchLines(again.log), checking: checkingLines(again.log), leftOutNotes: notes(again.read) },
      fresh: { dispatch: dispatchLines(fresh.log), checking: checkingLines(fresh.log), leftOutNotes: notes(fresh.read) },
    }, `${diag(again.read)} ${diag(fresh.read)}`).toEqual({ deferredRetries: 0, windowsBeforeTurn: 0,
      history: { dispatch: ["turn dispatch recall=full"], checking: 0, leftOutNotes: 0 }, fresh: { dispatch: ["turn dispatch recall=full"], checking: 0, leftOutNotes: 0 } });
    for (const turn of [again, fresh]) {
      expect(engineReplies(turn.read).map(m => String(m.text ?? ""))).toEqual([HARMLESS]);
      expect([...turn.read, ...turn.stored].map(shown).join("\n")).not.toContain(REPLY_WITHHELD);
    }
  }, 240_000);
});

// W-SECRET-CONTROL has its own server: a scripted chat app (testing/telegram-fetch-preload.mjs) and the prompt log stay out of W-REPLAY's.
// The bot's room share quote, recall, hand-off and push are redactbuild-cross-1026.test.ts W-CROSS; the readers here are the rest of r238's list.
describe("a reply that holds a credential: the owner's own direct chat shows it, the stored text and every other reader mask it", () => {
  const door = { "x-murage-door-token": String(process.env.MURAGE_TEST_DOOR_TOKEN) };
  const wait = { timeout: 40_000, interval: 200 };
  const lines = (file: string): any[] => existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  /** What one reader was handed: the value itself, the reply with the value masked in place, the reply held back whole, or no reply. */
  const seen = (text: string) => text.includes(FIXTURE_VALUE) ? "THE VALUE" : text.includes(HARMLESS) && text.includes("«redacted") ? "masked in place" : text.includes(REPLY_WITHHELD) ? "held back whole" : "no reply";
  const read = async (path: string, as: Record<string, string>) => {
    const res = await fetch(`${fixture.info.url}${path}`, { headers: as });
    const text = await res.text();
    expect(res.status, `${path} ${text.slice(0, 200)}`).toBe(200);
    return text;
  };
  const installationKey = () => ({ authorization: `Bearer ${readFileSync(join(fixture.info.dataDir, "mcp-access.token"), "utf8").trim()}` });
  let own: Awaited<ReturnType<typeof ownerTurn>>;

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const claude = (reply: string[]) => ({ driver: "claudeAgent", displayName: "Claude fixture", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_TEXT_ONLY: "1", FAKE_CLAUDE_REPLIES: JSON.stringify([reply, reply, reply]) } });
    const instances = { keyonly: claude([`${HARMLESS} ${KEY_LINE}`]), listener: claude(["Noted."]) };
    fixture = await launchMemoryVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, dumpLog: true, instrumentationSource: `
      ${POWER_BLOCK_UNWRAP_SOURCE}
      process.env.FAKE_TELEGRAM_DIR=process.env.MURAGE_DATA_DIR; await import(${importUrl("server/testing/telegram-fetch-preload.mjs")});
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    own = await freshChatTurn("A reply with a credential", "keyonly", 1);
  }, 180_000);
  afterAll(async () => { await fixture?.close(); });

  it("W-SECRET-CONTROL the stored text, a phone without the owner's proof, a key holder and the exports never get the value; the owner's own direct chat reads it as written", async () => {
    expect(own.ended, diag(own.read)).toBe(true);
    const thread = own.bot.threadId;
    // the stored row: its text, and every other field but the owner's own view of it (store.ts ownerText, read by ownerOnlyTranscript only)
    const row = engineReplies(own.stored).at(-1);
    expect(String(row?.text)).toContain("«redacted");
    expect(seen(JSON.stringify({ ...row, ownerText: undefined })), "stored row").toBe("masked in place");
    expect(store(db => (db.prepare("SELECT text FROM messages WHERE thread_id=?").all(thread) as { text: string }[]).map(line => String(line.text)).join("\n").includes(FIXTURE_VALUE)), "stored text column").toBe(false);
    // the door with no owner proof: a phone that shares or asks (it may be given no row of the owner's chat at all, never the value)
    expect((await read(`/api/threads/${thread}/messages?limit=200`, door)).includes(FIXTURE_VALUE), "phone door").toBe(false);
    expect(seen(await read(`/api/threads/${thread}/messages?limit=200`, installationKey())), "installation key").toBe("held back whole");
    for (const format of ["json", "markdown"]) expect(seen(await read(`/api/threads/${thread}/export?format=${format}`, headers)), `${format} export`).toBe("masked in place");
    // MAIN-RULING r238: the owner's own direct chat shows the owner's own value
    expect(String(engineReplies(own.read).at(-1)?.text ?? ""), diag(own.read)).toBe(`${HARMLESS} ${KEY_LINE}`);
  }, 180_000);

  it("W-SECRET-ROOM in a room with another bot the other member's engine is handed the reply masked, and a key holder never gets the value", async () => {
    const teller = await newChat("Room teller", "keyonly"), listener = await newChat("Room listener", "listener");
    const created = await api("POST", "/api/groups", { name: "Fixture room", memberIds: [teller.id, listener.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: teller.id } } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const room = created.body.group as { id: string; threadId: string };
    const say = async (text: string, replies: number) => {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text })).status).toBeLessThan(300);
      await expect.poll(async () => engineReplies(await transcript(room.threadId)).length, wait).toBeGreaterThanOrEqual(replies);
    };
    await say("Fixture room line: where did you get to?", 1);
    await say("@Room listener LISTENTAG what did you hear?", 2);
    const heard = lines(fixture.fixtureDumpLogPath).findLast(dump => JSON.stringify(dump).includes("LISTENTAG"));
    expect(heard, "the other member's turn reached its engine").toBeTruthy();
    expect(seen(JSON.stringify(withTurnSecrets(heard))), "the other member's engine").toBe("masked in place");
    const keyRoom = JSON.parse(await read(`/api/threads/${room.threadId}/messages?limit=200`, installationKey())).messages as any[];
    expect(keyRoom.some(m => JSON.stringify(m).includes(FIXTURE_VALUE)), "key holder in the room, any row").toBe(false);
    expect(seen(String(engineReplies(keyRoom)[0]?.text)), "key holder in the room").toBe("held back whole");
    expect(JSON.stringify(engineReplies(storedRows(room.threadId)).map(row => row.text)).includes(FIXTURE_VALUE), "stored room rows").toBe(false);
  }, 180_000);

  it("W-SECRET-CHANNEL a chat app never gets the value, for a guest and for the owner's own linked account", async () => {
    const bot = await newChat("Channel bot", "keyonly");
    const ok = async (method: string, path: string, body?: unknown) => { const res = await api(method, path, body); expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBeLessThan(300); return res.body; };
    await ok("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace" });
    const deliver = (id: number, text: string) => {
      const path = join(fixture.info.dataDir, "updates.json");
      writeFileSync(`${path}.tmp`, JSON.stringify([{ update_id: id, message: { message_id: id, date: 1, text, from: { id: 7, is_bot: false }, chat: { id: 7, type: "private" } } }]));
      renameSync(`${path}.tmp`, path);
    };
    await ok("PATCH", "/api/config", { telegram: { botToken: "123:" + "a".repeat(30) } });
    deliver(1, `/pair ${(await ok("POST", "/api/telegram/pair", { targetBotId: bot.id })).code}`);
    await expect.poll(async () => (await api("GET", "/api/telegram/status")).body?.paired, wait).toBe(true);
    const sent = () => lines(join(fixture.info.dataDir, "sent.jsonl")).map(line => String(line.text ?? ""));
    for (const [id, as] of [[2, "person"], [3, "owner"]] as const) {
      const [binding] = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings;
      await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as });
      const before = sent().length;
      deliver(id, `Fixture ${as} line: where did you get to?`);
      await expect.poll(() => seen(sent().slice(before).join("\n")), { ...wait, message: `the ${as} got an answer` }).not.toBe("no reply");
      expect(seen(sent().slice(before).join("\n")), `chat app, ${as}`).toBe("held back whole");
    }
  }, 180_000);
});
