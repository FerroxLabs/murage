// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 H201 W11 (q1026-cardtwice; design q1026-cardtwiceds DESIGN.md). Owners: lane q1026-cardtwice owns this witness and the failover's
// send in server/index.ts (resendFailover passes fromLine); the limit failover itself stays with the limit failover owners.
//
// A typed send meets the engine's limit with a usable backup: Murage runs the stopped line again on the backup from where it is in the chat,
// never as a second copy of the owner's line, and the backup is handed it once. Real server, real routes, in-process fixture engines.
import { displayedLimitOptionIndex } from "./testing/approval-card.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const askDir = () => join(fixture.info.dataDir, "ask");
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const shape = (all: any[]) => JSON.stringify(all.map(m => [m.role, m.tool?.name ?? null, String(m.text ?? "").slice(0, 60)]));
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
/** One row per turn the fixture engines were handed (both engines write the same dump), one chat. */
const turns = (threadId: string): any[] => { try { return readFileSync(join(askDir(), "dump.jsonl"), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(r => r.threadId === threadId && !r.steer); } catch { return []; } };
const settle = (ms = 1500) => new Promise(resolve => setTimeout(resolve, ms));
const count = (hay: string, needle: string) => hay.split(needle).length - 1;
async function refreshHeaders() {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}

describe.skipIf(process.platform === "win32")("1.0.26 H201 W11: a line a limit failover runs again on the backup is one owner line", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-ask-driver.ts")).href)});
      const { makeLateTerminalDriver } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-late-terminal-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver()); {
        const late = makeLateTerminalDriver(), create = late.create;
        // This backup runs on this computer, so Murage can name what its queue waits for.
        late.create = async input => { const made = await create(input); if (input.instanceId === "approval-p") made.models = { ...made.models, options: made.models.options.map(row => ({ ...row, localPlace: "here" })) }; return made; };
        BUILT_IN_DRIVERS.push(late);
      }
      const { OwnerLimitContinuations } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/owner-limit-continuation.ts")).href)});
      const { insertRecord } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/decision/records.ts")).href)});
      const { database } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/database.ts")).href)});
      const capture = OwnerLimitContinuations.prototype.capture;
      OwnerLimitContinuations.prototype.capture = function(snapshot, facts) {
        const ticket = capture.call(this, snapshot, facts);
        fs.appendFileSync(path.join(dataDir, 'limit-captures'), JSON.stringify({ threadId: snapshot.threadId, minted: Boolean(ticket) }) + '\\n');
        // Item 2 (STORE LEVEL, no route opens a question here): when the flag is set, an owner question opens in the chat at the limit,
        // after the stopped line and with no newer owner line, through the real decision store (records.insertRecord on the server's db).
        const asked = path.join(dataDir, 'question-at-limit');
        if (fs.existsSync(asked)) {
          fs.rmSync(asked);
          const id = 'w-question-' + snapshot.threadId;
          insertRecord(database(), { id, source_kind: 'engine', service: null, thread_id: snapshot.threadId, request_key: id, request_id: id, bot_id: snapshot.botId,
            generation: null, actor_kind: 'owner', actor_via: 'desktop', level: 'ask', why: 'question',
            evidence: JSON.stringify({ action: { questions: [{ id: 'q1', header: 'Colour', question: 'Which colour?', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }], multiSelect: false, allowOther: true }] } }),
            registration_hash: id, deny_rev: '0', input_hash: id, action_hash: id, presented_action: null, chat_message_id: id, queue_kind: null, queue_ref: null,
            state: 'open', answer: null, answer_id: null, delivery: 'pending', created_at: Date.now(), settled_at: null });
        }
        return ticket;
      };
      const { SendAttemptStore } = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/send-attempt-state.ts")).href)});
      const link = SendAttemptStore.prototype.link;
      const fault = path.join(dataDir,'fail-start-once'), crash = path.join(dataDir,'kill-at-link');
      SendAttemptStore.prototype.link = function (...args) {
        // W8b kills before transfer. W9 fails after transfer, still inside the start transaction.
        if (args[3] && fs.existsSync(crash)) { fs.rmSync(crash); process.kill(process.pid, 'SIGKILL'); }
        const receipt = link.apply(this, args);
        if (args[3] && fs.existsSync(fault)) { fs.rmSync(fault); throw new Error('fixture: the from-line start failed'); }
        if (args[3]) {
          const exclusion = this.db.prepare("SELECT attempt_id FROM send_replay_exclusions WHERE thread_id=? AND message_id=?").get(receipt.threadId, receipt.messageId);
          fs.writeFileSync(path.join(dataDir, 'linked-' + receipt.attemptId), JSON.stringify(exclusion ?? null));
        }
        return receipt;
      };
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances['src-p']={driver:'fakeAsk',displayName:'Source engine',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_STEER:'1',FAKE_ASK_TOOLS:'1'}};
      cfg.instances['bk-p']={driver:'fakeAsk',displayName:'Backup engine',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_STEER:'1',FAKE_ASK_TOOLS:'1'}};
      cfg.instances['out-p']={driver:'fakeLateTerminal',displayName:'Signed-out backup',environment:{FAKE_LATE_SIGNED_OUT:path.join(dataDir,'signedout-flag'),FAKE_LATE_DUMP:path.join(dataDir,'signin-dump')}};
      cfg.instances['lim-p']={driver:'fakeLateTerminal',displayName:'Signed-out then limited',environment:{FAKE_LATE_SIGNED_OUT:path.join(dataDir,'signedout-b'),FAKE_LATE_LIMIT:path.join(dataDir,'limit-b'),FAKE_LATE_DUMP:path.join(dataDir,'signin-dump')}};
      cfg.instances['approval-p']={driver:'fakeLateTerminal',displayName:'Approval backup',environment:{FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP_FRAME:'1',FAKE_LATE_DUMP:path.join(dataDir,'approval-dump')}};
      cfg.instances['ref-p']={driver:'fakeLateTerminal',displayName:'Refusing backup',environment:{FAKE_LATE_HANDBACK:'1',FAKE_LATE_ENGINE_REFUSES:'1',FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_DUMP:path.join(dataDir,'refuse-dump')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    mkdirSync(askDir(), { recursive: true });
    await refreshHeaders();
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  it("typed send at the limit with a usable backup: one owner line, the backup handed it once, the stopped receipt keeps no line", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Fails over", modelSelection: { instanceId: "src-p", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "bk-p", model: "ask-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(join(askDir(), "limit"), "");
    const words = "limit then failover once-zebra";
    const sendId = `w11-failover-${Date.now()}-padding`;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId })).status).toBeLessThan(300);
    // the source turn meets its limit, the chat moves to the backup and the line runs there
    await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").includes("took over until it resets")), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle();
    const all = await messages(bot.threadId);
    const lines = all.filter(m => m.role === "user" && m.text === words);
    // H201: one owner line before and after the failover's re-run
    expect(lines.length, shape(all)).toBe(1);
    expect(turns(bot.threadId).length, shape(all)).toBe(2);
    const backup = turns(bot.threadId)[1]!;
    expect(count(String(backup.text), "once-zebra"), String(backup.text).slice(-600)).toBe(1);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const attempts = db.prepare("SELECT attempt_id, send_id, phase, message_id FROM send_attempts WHERE thread_id=?").all(bot.threadId) as Array<{ attempt_id: string; send_id: string; phase: string; message_id: string | null }>;
      expect(attempts.find(a => a.send_id === sendId), JSON.stringify(attempts)).toMatchObject({ phase: "terminal", message_id: null });
      expect(attempts.filter(a => a.message_id === lines[0].id).length, JSON.stringify(attempts)).toBe(1);
      // W16 (failover variant): the stopped attempt was never submitted, so the line had a replay exclusion. It moves with the line to the
      // attempt that holds it now, which ran and settled it; none is left behind on the stopped attempt to hide the line from later replay.
      const exclusions = db.prepare("SELECT attempt_id FROM send_replay_exclusions WHERE thread_id=? AND message_id=?").all(bot.threadId, lines[0].id) as Array<{ attempt_id: string }>;
      expect(exclusions.map(x => x.attempt_id), JSON.stringify({ attempts, exclusions })).toEqual([]);
    } finally { db.close(); }
    await settle(4000); // Let the fixture publish capture, then give recall a cue without repeating the full line.
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "What did I ask about zebra before this reply?" })).status).toBe(202);
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(3);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const next = String(turns(bot.threadId).at(-1)?.text);
    const [context, conversation] = next.split("</remembered-context>");
    expect(context).toContain("<remembered-context>");
    expect(count(conversation ?? "", words)).toBe(1);
    const sources = context.split("\n").filter(line => line.includes("source)") && line.includes(words));
    expect(sources.length || count(context, words), context.slice(-1200)).toBe(1);
    await fixture.restart();
    await refreshHeaders();
    await settle();
    expect(turns(bot.threadId)).toHaveLength(3);
    expect((await messages(bot.threadId)).filter(m => m.role === "user" && m.text === words).map(m => m.id)).toEqual([lines[0].id]);
  }, 120000);

  // W13 (chain): the limit failover's re-run lands on a backup that is signed out, then the owner signs in. Murage re-runs a line once: the
  // sign-in runs nothing more, the chat keeps one owner line and the backup's ordinary sign-in error line (DESIGN change 4, one shared fence).
  it("W13: failover to a signed-out backup, then sign in: one owner line, the backup handed it once, no second re-run", async () => {
    const signedOut = join(fixture.info.dataDir, "signedout-flag");
    const handed = (threadId: string) => { const file = join(fixture.info.dataDir, "signin-dump"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(r => r.threadId === threadId && !r.prompt && !r.tool).length : 0; };
    const bot = (await api("POST", "/api/bots", { name: "Chains", modelSelection: { instanceId: "src-p", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "out-p", model: "late-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(join(askDir(), "limit"), "");
    writeFileSync(signedOut, "");
    const words = "limit then signed-out backup once-quokka";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId: `w13-chain-${Date.now()}-padding` })).status).toBeLessThan(300);
    // setup: the source met its limit and the signed-out backup was handed the line once and stopped needing sign-in
    await expect.poll(() => handed(bot.threadId), { timeout: 30000 }).toBe(1);
    await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").startsWith("error:")), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle(500);
    rmSync(signedOut);
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "out-p", signedIn: true })).status).toBeLessThan(300);
    await settle(4000);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const all = await messages(bot.threadId);
    // H201: one owner line, and the line was run again once in total (on the backup), not a second time by the sign-in
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
    expect(handed(bot.threadId), shape(all)).toBe(1);
    expect(all.filter(m => String(m.tool?.name ?? "").includes("needs you to sign in")), shape(all)).toHaveLength(1);
  }, 120000);

  // W16 (exclusion transfer): the failover's re-run K lands on a backup that refuses before anything is submitted, so K ends not_submitted
  // too. The line is still unsent, so it keeps ONE replay exclusion, and it moves with the line to K, the attempt that holds the line now
  // (send-attempt-state.ts link fromLine); the stopped attempt keeps neither the line nor its exclusion.
  it("W16: failover onto a backup that refuses before submission: one owner line, its one replay exclusion names the attempt holding it", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Refused backup", modelSelection: { instanceId: "src-p", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "ref-p", model: "late-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(join(askDir(), "limit"), "");
    const words = "limit then refusing backup once-okapi";
    const sendId = `w16-refused-${Date.now()}-padding`;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId })).status).toBeLessThan(300);
    // setup: the source met its limit (one source turn) and the failover's re-run ended on the refusing backup
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBe(1);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const attemptsOf = () => db.prepare("SELECT attempt_id, send_id, phase, delivery, message_id FROM send_attempts WHERE thread_id=?").all(bot.threadId) as Array<{ attempt_id: string; send_id: string; phase: string; delivery: string; message_id: string | null }>;
      await expect.poll(() => attemptsOf().length > 1 && attemptsOf().every(a => a.phase === "terminal"), { timeout: 30000 }).toBe(true);
      await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
      await settle();
      const all = await messages(bot.threadId);
      const lines = all.filter(m => m.role === "user" && m.text === words);
      const attempts = attemptsOf();
      const exclusions = db.prepare("SELECT attempt_id, message_id, reason FROM send_replay_exclusions WHERE thread_id=?").all(bot.threadId) as Array<{ attempt_id: string; message_id: string; reason: string }>;
      const state = JSON.stringify({ attempts, exclusions, shape: shape(all) });
      // H201: one owner line
      expect(lines.length, state).toBe(1);
      const holder = attempts.filter(a => a.message_id === lines[0].id);
      // setup: K holds the line and was never submitted (the backup refused before its write); the stopped attempt gave the line up
      expect(holder.map(a => a.delivery), state).toEqual(["not_submitted"]);
      expect(attempts.find(a => a.send_id === sendId), state).toMatchObject({ phase: "terminal", message_id: null });
      // W16: the line's one exclusion names the attempt that holds the line, not the stopped attempt that gave it up
      expect(exclusions.filter(x => x.message_id === lines[0].id).map(x => x.attempt_id), state).toEqual([holder[0]!.attempt_id]);
      // Terminal settlement can recreate a missing exclusion. Check its owner at the transfer as well.
      const linked = readFileSync(join(fixture.info.dataDir, "linked-" + holder[0]!.attempt_id), "utf8");
      expect(JSON.parse(linked)).toEqual({ attempt_id: holder[0]!.attempt_id });
    } finally { db.close(); }
  }, 120000);

  const chat = async (botId: string, threadId: string) => (await api("GET", `/api/bots/${botId}/tasks`)).body.tasks.find((task: any) => task.threadId === threadId);
  async function movedToBackup(name: string) {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "src-p", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "bk-p", model: "ask-1" }, routines: false })).status).toBe(200);
    for (const file of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), file), { force: true });
    writeFileSync(join(askDir(), "limit"), "");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `limit for ${name}`, sendId: `moved-${Date.now()}-padding-padding` })).status).toBeLessThan(300);
    await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").includes("took over until it resets")), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle();
    expect((await chat(bot.id, bot.threadId)).modelSelection).toMatchObject({ instanceId: "bk-p" });
    return bot;
  }

  it("an idle chat stops naming the backup once the limit has reset", async () => {
    const moved = await movedToBackup("Idle after reset");
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      const row = (db.prepare("SELECT value FROM limit_failover_rows").all() as Array<{ value: string }>).map(r => JSON.parse(r.value)).find(r => r.threadId === moved.threadId);
      expect(row).toMatchObject({ state: "applied" });
      db.prepare("UPDATE limit_failover_rows SET value=? WHERE row_id=?").run(JSON.stringify({ ...row, resetsAt: Date.now() - 1 }), row.rowId);
    } finally { db.close(); }
    await expect.poll(async () => (await chat(moved.id, moved.threadId)).modelSelection ?? null, { timeout: 45000 }).toBeNull();
    expect(turns(moved.threadId), "no message was sent to get there").toHaveLength(2);
  }, 120000);

  // W9 (failFromLine, steer-queue.ts drain): the failover's re-run K cannot leave waiting (its one transaction fails). Nothing runs, ever: K
  // ends failed naming the line, the chat keeps one owner line, and the owner's next line still runs (the rows behind K drain).
  it("W9: a from-line start that fails runs nothing, now or later; one owner line; the next line still runs", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Start fails", modelSelection: { instanceId: "src-p", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "bk-p", model: "ask-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(join(askDir(), "limit"), "");
    writeFileSync(join(fixture.info.dataDir, "fail-start-once"), "");
    const words = "limit then start fails once-tapir";
    const sendId = `w9-startfail-${Date.now()}-padding`;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId })).status).toBeLessThan(300);
    // setup: the source turn met its limit
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle(3000);
    let all = await messages(bot.threadId);
    // H201: one owner line, and the line was never run again (the source turn is the only turn handed out)
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
    expect(turns(bot.threadId).length, shape(all)).toBe(1);
    // nothing closed under this line: a start that failed on its own never claims Murage closed while it ran
    expect(all.filter(m => m.tool?.name === TURN_INTERRUPTED_NOTE), shape(all)).toEqual([]);
    // guard: the fault was used by K's start (the failover did try to run the line again from where it is)
    expect(existsSync(join(fixture.info.dataDir, "fail-start-once")), shape(all)).toBe(false);
    const lineId = all.find(m => m.role === "user" && m.text === words).id;
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const failed = db.prepare("SELECT s.status,s.message_id,a.phase,a.terminal_outcome FROM owner_sends s JOIN send_attempts a ON a.thread_id=s.thread_id AND a.send_id=s.send_id WHERE s.thread_id=? AND s.send_id<>?").all(bot.threadId, sendId);
      expect(failed).toEqual([{ status: "failed", message_id: lineId, phase: "terminal", terminal_outcome: "failed" }]);
      const original = db.prepare(`SELECT a.send_id FROM send_attempts a JOIN send_replay_exclusions e
        ON e.attempt_id=a.attempt_id AND e.thread_id=a.thread_id AND e.message_id=a.message_id
        WHERE a.thread_id=? AND a.message_id=?`).all(bot.threadId, lineId);
      expect(original).toEqual([{ send_id: sendId }]);
    } finally { db.close(); }
    expect((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[bot.threadId] ?? []).toEqual([]);
    // the rows behind K drain: the owner's next line runs once, and the stopped line is still never run again
    rmSync(join(askDir(), "limit"), { force: true });
    const next = "after the failed start next-ibis";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: next, sendId: `w9-next-${Date.now()}-padding` })).status).toBeLessThan(300);
    await expect.poll(() => turns(bot.threadId).some(t => String(t.text).includes("next-ibis")), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle();
    all = await messages(bot.threadId);
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
    expect(turns(bot.threadId).length, shape(all)).toBe(2);
  }, 120000);

  // W13 chain B: the sign-in's re-run K meets the engine's limit while a usable backup is set. Murage re-runs a line once (DESIGN change 4,
  // the shared fence, index.ts runTurn onFailover): K is never failed over, so the backup is never handed the line; one owner line.
  it("W13 chain B: sign-in re-run, then the limit with a backup: one owner line, the line run again once, the backup never handed it", async () => {
    const signedOut = join(fixture.info.dataDir, "signedout-b");
    const handed = (threadId: string) => { const file = join(fixture.info.dataDir, "signin-dump"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(r => r.threadId === threadId && !r.prompt && !r.tool).length : 0; };
    const bot = (await api("POST", "/api/bots", { name: "Chain B", modelSelection: { instanceId: "lim-p", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "bk-p", model: "ask-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(signedOut, "");
    const words = "signed out then limit once-pangolin";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId: `w13b-chain-${Date.now()}-padding` })).status).toBeLessThan(300);
    // setup: the engine was handed the line once and stopped needing sign-in
    await expect.poll(() => handed(bot.threadId), { timeout: 30000 }).toBe(1);
    await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").startsWith("error:")), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle(500);
    writeFileSync(join(fixture.info.dataDir, "limit-b"), "");
    rmSync(signedOut);
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "lim-p", signedIn: true })).status).toBeLessThan(300);
    // setup: the sign-in's re-run reached the engine and met its limit (the limit file is used)
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "limit-b")), { timeout: 30000 }).toBe(false);
    await settle(4000);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const all = await messages(bot.threadId);
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
    // the line was run again once in total (by the sign-in); the limit did not hand it to the backup as a second re-run
    expect(turns(bot.threadId).length, shape(all)).toBe(0);
    expect(handed(bot.threadId), shape(all)).toBe(2);
    expect(all.filter(m => String(m.tool?.name ?? "").startsWith("error:")), shape(all)).toHaveLength(2);
  }, 120000);

  // W13 chain B, no-limits owner: on an owner "no limits" level a turn at its limit may be CONTINUED on the backup (the owner continuation,
  // index.ts runTurn limitTurns.begin onFailover -> firstHop and the transfer gates), a path the plain limit outcome never takes. Murage's
  // re-run of a line is still never moved to the backup: one owner line, the backup never handed it.
  it("W13 chain B (no-limits owner): sign-in re-run, then the limit with a backup: one owner line, the backup never handed it", async () => {
    const signedOut = join(fixture.info.dataDir, "signedout-b");
    const handed = (threadId: string) => { const file = join(fixture.info.dataDir, "signin-dump"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(r => r.threadId === threadId && !r.prompt && !r.tool).length : 0; };
    const bot = (await api("POST", "/api/bots", { name: "Chain B unlimited", modelSelection: { instanceId: "lim-p", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await raiseLevel((m, p, b) => api(m, p, b), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "bk-p", model: "ask-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(signedOut, "");
    const words = "signed out then limit unlimited once-axolotl";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId: `w13c-chain-${Date.now()}-padding` })).status).toBeLessThan(300);
    // setup: the engine was handed the line once and stopped needing sign-in
    await expect.poll(() => handed(bot.threadId), { timeout: 30000 }).toBe(1);
    await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").startsWith("error:")), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle(500);
    writeFileSync(join(fixture.info.dataDir, "limit-b"), "");
    rmSync(signedOut);
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "lim-p", signedIn: true })).status).toBeLessThan(300);
    // setup: the sign-in's re-run reached the engine and met its limit (the limit file is used)
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "limit-b")), { timeout: 30000 }).toBe(false);
    await settle(4000);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const all = await messages(bot.threadId);
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
    expect(turns(bot.threadId).length, shape(all)).toBe(0);
    expect(handed(bot.threadId), shape(all)).toBe(2);
    expect(all.filter(m => String(m.tool?.name ?? "").startsWith("error:")), shape(all)).toHaveLength(2);
    const captured = readFileSync(join(fixture.info.dataDir, "limit-captures"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line) as { threadId: string; minted: boolean }).filter(row => row.threadId === bot.threadId);
    expect(captured.map(row => row.minted)).toEqual([true, false]);
  }, 120000);

  it.each(["current", "isolated", "stopped", "restart current", "restart isolated", "restart policy", "restart model", "restart stopped"])("W12 %s card approval: an accepted backup re-run waits alone under its own approval", async state => {
    const stale = state.endsWith("stopped"), isolated = state.endsWith("isolated");
    const source = { instanceId: "src-p", model: "ask-1" };
    const created = await api("POST", "/api/bots", { name: `Approval ${state}`, modelSelection: source });
    const bot = created.body.bot as { id: string; threadId: string };
    expect(created.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const other = (await api("POST", "/api/bots", { name: `Approval room partner ${state}`, modelSelection: source })).body.bot;
    const room = await api("POST", "/api/groups", { name: `Approval room ${state}`, memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    const dir = askDir();
    for (const file of ["hold", "live", "release"]) rmSync(join(dir, file), { force: true });
    writeFileSync(join(dir, "limit"), "");
    const words = `backup line (${state})`;
    const next = `other owner line (${state})`;
    const send = (text: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    expect((await send(words)).status).toBe(202);
    const card = async () => (await messages(bot.threadId)).find(m => m.card?.tool === "murage_limit_offer")?.card;
    await expect.poll(async () => Boolean(await card()), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const offer = await card();
    const index = displayedLimitOptionIndex(offer, "approval-p");
    writeFileSync(join(dir, "hold"), "");
    const roomThread = room.body.group.threadId as string;
    expect((await api("POST", `/api/groups/${room.body.group.id}/messages`, { text: "hold the bot in its room" })).status).toBeLessThan(300);
    await expect.poll(() => existsSync(join(dir, "live")), { timeout: 30000 }).toBe(true);
    expect(turns(roomThread)).toHaveLength(1);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    const application = () => db.prepare("SELECT state, epoch, json_extract(value,'$.sendId') AS id FROM owner_limit_applications WHERE thread_id=?").get(bot.threadId) as { state: string; id: string; epoch: number } | undefined;
    const backupPrompts = () => {
      const dump = join(fixture.info.dataDir, "approval-dump");
      return existsSync(dump) ? readFileSync(dump, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(row => row.threadId === bot.threadId && row.prompt === true) : [];
    };
    try {
      const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: offer.requestHandle, limitOptionIndex: index });
      expect(answered, JSON.stringify(answered.body)).toMatchObject({ status: 200, body: { outcome: "switched" } });
      const id = application()?.id;
      expect(id).toBeTruthy();
      const sendRow = () => db.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, id!)?.status;
      await expect.poll(sendRow, { timeout: 30000 }).toBe("queued");
      expect(application()?.state).toBe("pending");
      // A 1.0.25 drain lacks the approval ID. Only the fenced start may take this line.
      expect(db.prepare("SELECT message_id FROM send_attempts WHERE thread_id=? AND send_id=?").get(bot.threadId, id!)?.message_id).toBeNull();
      expect(backupPrompts()).toHaveLength(0);
      if (stale) {
        expect(await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).toMatchObject({ status: 200, body: { ok: true } });
      } else if (isolated) {
        expect((await send(next)).body).toMatchObject({ queued: true });
      }
      if (state.startsWith("restart")) {
        const changed = state === "restart model", policy = state === "restart policy";
        if (changed || policy) {
          const patch = changed ? { modelSelection: { instanceId: "bk-p", model: "ask-1" } } : { autoApprove: true };
          const result = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, patch);
          expect(result.status, JSON.stringify(result.body)).toBe(200);
        }
        const child = fixture.child;
        const exited = new Promise(resolve => child.once("exit", resolve));
        expect(child.kill("SIGKILL")).toBe(true);
        await exited;
        writeFileSync(join(dir, "release"), "");
        await fixture.restart();
        await refreshHeaders();
        const active = db.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND status IN ('queued','dispatched','started')");
        await expect.poll(() => active.get(bot.threadId), { timeout: 30000 }).toBeUndefined();
        const all = await messages(bot.threadId);
        expect(turns(bot.threadId), shape(all)).toHaveLength(1);
        expect(backupPrompts(), shape(all)).toHaveLength(stale || changed || policy ? 0 : isolated ? 2 : 1);
        expect(application()?.state).toBe(stale || changed || policy ? "pending" : "submitted");
        expect(all.filter(m => m.role === "user" && m.text === words), shape(all)).toHaveLength(1);
        if (stale) expect(sendRow()).toBe("refused");
        if (isolated) {
          const requests = backupPrompts().map((row: { frame: string }) => row.frame.split("[Now reply to the user's latest message:]").at(-1));
          expect(requests).toEqual([expect.stringContaining(words), expect.stringContaining(next)]);
          expect(requests[0]).not.toContain(next);
        }
        return;
      }
      writeFileSync(join(dir, "release"), "");
      await expect.poll(() => ["started", "failed", "cancelled", "refused"].includes(String(sendRow())), { timeout: 30000 }).toBe(true);
      await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
      if (stale) {
        expect(application()?.state).toBe("pending");
        expect(db.prepare("SELECT epoch FROM owner_limit_epochs WHERE thread_id=?").get(bot.threadId)?.epoch).toBeGreaterThan(application()!.epoch);
        expect(backupPrompts()).toHaveLength(0);
      } else {
        await settle();
        const all = await messages(bot.threadId);
        expect(all.filter(m => m.role === "user" && m.text === words), shape(all)).toHaveLength(1);
        if (isolated) {
          // The adjacent owner's send gets its own request.
          expect(backupPrompts()).toHaveLength(2);
          const currentInput = (row: { frame: string }) => row.frame.split("[Now reply to the user's latest message:]").at(-1);
          expect(backupPrompts().map(currentInput)).toEqual([expect.stringContaining(words), expect.stringContaining(next)]);
          expect(currentInput(backupPrompts()[0])).not.toContain(next);
        } else {
          expect(backupPrompts()).toHaveLength(1);
        }
        expect(application()?.state).toBe("submitted");
      }
    } finally { db.close(); writeFileSync(join(dir, "release"), ""); }
  }, 120000);

  // W8b (DESIGN failure path b): the server is killed inside the failover re-run's start, between its dispatched marker and the line's link.
  // The start is one transaction, so nothing of it survives: after the restart the line is still the one owner line and it runs at most once.
  it("W8b: killed between the start's marker and the line's link, restarted: one owner line, the line run again at most once", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Crashes", modelSelection: { instanceId: "src-p", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "bk-p", model: "ask-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(join(askDir(), "limit"), "");
    writeFileSync(join(fixture.info.dataDir, "kill-at-link"), "");
    const words = "limit then killed at link once-narwhal";
    const child = fixture.child;
    const exited = new Promise(resolve => child.once("exit", () => resolve(true)));
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId: `w8b-crash-${Date.now()}-padding` })).status).toBeLessThan(300);
    // the server dies at the link (a build without the one-transaction start never reaches it and keeps running)
    if (await Promise.race([exited, settle(15000).then(() => false)])) {
      await fixture.restart();
      await refreshHeaders();
    }
    await settle(4000);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const all = await messages(bot.threadId);
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
    // guard: the crash happened at the link (its file is used)
    expect(existsSync(join(fixture.info.dataDir, "kill-at-link")), shape(all)).toBe(false);
    // The marker transaction rolled back, so the waiting row gives the backup one prompt at boot.
    expect(turns(bot.threadId).length, shape(all)).toBe(2);
  }, 120000);

  // Item 2 (MAIN r3; STORE LEVEL): the failover runs the stopped line again with replayed:true (server/index.ts resendFailover), so the
  // re-run is never an owner reply: an owner question that opened after the stopped line, with no newer owner line, is not answered by
  // it, and the backup is still handed the line. No route opens a question in this window, so the fixture opens it through the decision
  // store (records.insertRecord) at the limit capture. Mutant: drop replayed:true at resendFailover.
  it("item 2: the failover's re-run never answers an owner question opened after the stopped line", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Asks at limit", modelSelection: { instanceId: "src-p", model: "ask-1" } })).body.bot as { id: string; threadId: string };
    expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "bk-p", model: "ask-1" }, routines: false })).status).toBe(200);
    for (const name of ["hold", "live", "release", "limit"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(join(askDir(), "limit"), "");
    writeFileSync(join(fixture.info.dataDir, "question-at-limit"), "");
    const words = "limit then failover question-okapi";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words, sendId: `w-item2-${Date.now()}-padding` })).status).toBeLessThan(300);
    await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").includes("took over until it resets")), { timeout: 30000 }).toBe(true);
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await settle();
    const all = await messages(bot.threadId);
    expect(existsSync(join(fixture.info.dataDir, "question-at-limit")), "the limit capture opened the question").toBe(false);
    // the backup is handed the stopped line (it ran, it did not go into the question)
    expect(turns(bot.threadId).map(t => count(String(t.text), "question-okapi")), shape(all)).toEqual([1, 1]);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const question = db.prepare("SELECT state, answer, answer_id FROM approval_records WHERE id=?").get(`w-question-${bot.threadId}`);
      expect(question, "the re-run line answered nothing").toEqual({ state: "open", answer: null, answer_id: null });
    } finally { db.close(); }
    expect(all.filter(m => m.role === "user" && m.text === words).length, shape(all)).toBe(1);
  }, 120000);
});
