// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-h122-transcript r12 (r11 NEXT.md items 1 and 2, witnesses for code already fixed). Owners: lane q1026-h122-transcript owns these
// witnesses and the server side (index.ts /api/threads/:t/messages/:m/original sender gate, store.ts insertMessageBefore withTurnSender);
// the owner-mask original is q1024-maskfix's (owner-maskfix-1024.test.ts MF-ORIG), the hosted-tool split is the ACP driver's
// (drivers/acp/core.ts flushAssistantText beforeItemId, acp.test.ts hosted-ok), both unchanged; rulings = MAIN.
//
// Real server (scripts/control-murage.ts), real door contexts (the profile proof or not), real engines over fixture CLIs:
// - TS-ORIGINAL: the owner's "show original" of a reply is that reply's turn content: a door is answered 404 for a reply written in the
//   other door's turn (as for a row with no original), its own reply and the desktop read it as before.
// - TS-HOSTED-INSERT: the ACP engine (the real fuigoAgent driver over fake-acp-cli.ts) streams text, a hosted web search row, more text;
//   the text before the row is saved IN FRONT of the row (index.ts item.completed beforeItemId -> store.insertMessageBefore). The saved
//   row answers the signed door's turn, so the unsigned door is not handed it; the signed door and the desktop are.
import { chmodSync, existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { bindOwnerText } from "./transcript-page.ts";
import { recordForgetRefs } from "./forget-refs.ts";
import { neutralizeRestoredSends, SendStore } from "./send-store.ts";
import { sendFingerprint } from "./send-idempotency.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { fixtureDisplayReply } from "./testing/display-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const WS = mkdtempSync(join(tmpdir(), "sender-original-ws-"));
// owner-maskfix-1024.test.ts (3): a tool prints a labelled key and the reply repeats it bare; the row keeps the reply as written
// (ownerText.raw), which the owner's "show original" reads back. Generated fixture value, assembled at run time.
const LONG24 = "Hy3Pz8Qa" + "5Rc1Vb6M" + "n2Ks7Lx4";
const KEY_TOOL_OUT = `checked the notes: the line \`token: ${LONG24}\` is still there, unchanged.\n`;
const KEY_BARE = `I checked: the key is ${LONG24} and the line is still there, unchanged.`;
const keyTurns = Array.from({ length: 6 }, () => [["tool", KEY_TOOL_OUT], ["text", KEY_BARE]]);
// fake-acp-cli.ts fuigo-retry:disc-hosted-ok: "Let me search." streams, a hosted web_search row (ws-1) runs, "Here is what I found."
const LEAD = "Let me search.", AFTER = "Here is what I found.";
// the same turn as a fuigo-script (fake-acp-cli.ts runFuigoScript): lead-in, hosted row, then held at HOSTED_GATE before the text that
// follows and response_completed (where the driver saves the lead-in in front of the row: drivers/acp/core.ts flushAssistantText)
const HOSTED_GATE = join(WS, "hosted-held.gate");
const chunkStep = (text: string, at = 0) => ({ at, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, meta: { streamStartMs: 1 } });
const HELD_SCRIPT = [
  chunkStep(LEAD, 0),
  { at: 50, update: { sessionUpdate: "tool_call", toolCallId: "ws-1", title: "web_search", kind: "fetch", status: "in_progress" }, meta: { streamStartMs: 1, backend: true } },
  { at: 100, update: { sessionUpdate: "tool_call_update", toolCallId: "ws-1", status: "completed", rawOutput: "ok" }, meta: { streamStartMs: 1, backend: true } },
  { ...chunkStep(AFTER, 0), gate: HOSTED_GATE },
  { gate: HOSTED_GATE, at: 100, notify: { method: "_fuigo/session_notification", params: { update: { sessionUpdate: "response_completed", stop_reason: "end_turn" }, _meta: {} } } },
  { gate: HOSTED_GATE, at: 300, result: { stopReason: "end_turn" } },
];

// A reply fence is released only at turn end. Ask through the live turn's ask_user route instead.
const ASK_GATE = join(WS, "ask.gate");
const ASK = { questions: [{ question: "Where should the launch note go?", options: [{ label: "Email" }, { label: "Slack" }], multiSelect: false }] };
const askTurns = [[["gate", ASK_GATE], ["text", "Posting to Email."]]];
// r14: a room member whose turn writes no text, so the owner line stays the room's newest words (what a restore fences)
const quietTurns = Array.from({ length: 16 }, () => [["tool", "nothing to say"]]);

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const token = () => String(process.env.MURAGE_TEST_DOOR_TOKEN);
// a door request without the profile proof (the unsigned context) and a paired device with it (the signed context)
const unsigned = () => ({ "x-murage-companion": "1", "x-murage-door-token": token(), "x-murage-companion-token": token() });
const signed = () => ({ ...unsigned(), "x-murage-paired-profile": token() });
const api = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const history = async (headers: Record<string, string>, threadId: string): Promise<any[]> =>
  ((await api(headers, "GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
async function connectDesktop() {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}
/** The sender context the server stored on a message (message JSON senderSubject), read from the fixture's own database. */
function storedSubject(threadId: string, id: string): string | undefined {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
  try { return JSON.parse((db.prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(threadId, id) as { json: string } | undefined)?.json ?? "{}").senderSubject; }
  finally { db.close(); }
}
/** The card as the server stored it (its own request id; the wire shows the display handle), read from the fixture's database. */
function storedCard(threadId: string, id: string): { requestId: string } {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
  try { return JSON.parse((db.prepare("SELECT json FROM messages WHERE thread_id=? AND id=?").get(threadId, id) as { json: string } | undefined)?.json ?? "{}").card ?? {}; }
  finally { db.close(); }
}
async function createBot(instanceId: string, model: string) {
  const created = await api(desktop, "POST", "/api/bots", { name: `Fixture ${instanceId}`, modelSelection: { instanceId, model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api(desktop, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** Send as `headers` (the Help send, noSteer) and wait, on the desktop's read, for the question and every row `done` asks for under it. */
async function turn(headers: Record<string, string>, bot: { id: string; threadId: string }, text: string, done: (rows: any[], question: any) => boolean) {
  const sent = await api(headers, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, noSteer: true });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  const rows = await poll(async () => {
    const all = await history(desktop, bot.threadId);
    const question = all.find(m => m.role === "user" && m.text === text);
    return question && done(all, question) ? { all, question } : null;
  }, 90_000);
  expect(rows, `committed ${text}`).not.toBeNull();
  await new Promise(r => setTimeout(r, 1500)); // the turn's trailing patches
  return rows!;
}

describe("q1026-h122-transcript r12: /original and the hosted-tool split answer only the sender context's reader", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755); chmodSync(FAKE_ACP, 0o755);
    const listedMounts = { FAKE_ACP_MCP_LIST: "all:ready" };
    const instances = {
      keybare: { driver: "claudeAgent", displayName: "Claude fixture keybare", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(keyTurns) } },
      hosted: { driver: "fuigoAgent", displayName: "Fuigo fixture hosted", config: { cli: FAKE_ACP }, environment: { ...listedMounts, FAKE_ACP_MODE: "fuigo-retry:disc-hosted-ok" } },
      // r13: hosted-ok as a script held after the hosted row (HOSTED_GATE) until another context's steer line is the active leaf
      hostedheld: { driver: "fuigoAgent", displayName: "Fuigo fixture hosted held", config: { cli: FAKE_ACP }, environment: { ...listedMounts, FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_RETRY_DISCARD: "1", FAKE_ACP_INTERJECT: "fallback", FAKE_ACP_SCRIPT_FILE: join(WS, "held.json"), FAKE_ACP_PROMPT_DUMP: join(WS, "hosted-prompt") } },
      asker: { driver: "claudeAgent", displayName: "Claude fixture asker", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_DUMP_LOG: join(WS, "asker-log"), FAKE_CLAUDE_SCRIPT: JSON.stringify([...askTurns, [["text", "Kept brief."]]]), FAKE_CLAUDE_SCRIPT_STATE: join(WS, "asker.turn") } },
      quiet: { driver: "claudeAgent", displayName: "Claude fixture quiet", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(quietTurns), FAKE_CLAUDE_SCRIPT_STATE: join(WS, "quiet.turn") } },
    };
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const {DatabaseSync} = await import('node:sqlite'), prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function(sql, ...rest) {
        if (sql.startsWith("SELECT name FROM transcript_index_state WHERE name >=") && fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, "read-fault"))) throw Error("fixture read failure");
        return prepare.call(this, sql, ...rest);
      };
      fs.mkdirSync(path.join(process.env.HOME,'.fuigo'),{recursive:true}); fs.writeFileSync(path.join(process.env.HOME,'.fuigo','auth.json'),'{}');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await connectDesktop();
  }, 90_000);
  afterAll(async () => { await fixture?.close(); await removeTempDir(WS); });

  // r11 NEXT item 2 (/original, index.ts sender gate on ownerOriginalOf): on the bot's own direct thread each door asks for the original of its own reply and of the other door's.
  it("TS-ORIGINAL: only the sending door and desktop can read a stored original", async () => {
    const bot = await createBot("keybare", "claude-sonnet-5");
    // the reply: the turn's text row after its question (the tool row sits between them)
    const reply = (rows: any[], question: any) => rows.slice(rows.indexOf(question) + 1).find(m => m.role === "bot" && m.kind === "text" && String(m.text ?? "").startsWith("I checked"));
    const u = await turn(unsigned(), bot, "Unsigned door: check the key line", (rows, q) => Boolean(reply(rows, q)));
    const s = await turn(signed(), bot, "Signed door: check the key line", (rows, q) => Boolean(reply(rows, q)));
    const replies = { unsigned: reply(u.all, u.question).id as string, signed: reply(s.all, s.question).id as string };
    const original = async (headers: Record<string, string>, id: string) => {
      const got = await api(headers, "GET", `/api/threads/${bot.threadId}/messages/${id}/original`);
      return { status: got.status, keyBack: String(got.body?.text ?? "").includes(LONG24) };
    };
    const read = async (headers: Record<string, string>) => ({ ofUnsigned: await original(headers, replies.unsigned), ofSigned: await original(headers, replies.signed) });
    const readers = async () => ({ unsigned: await read(unsigned()), signed: await read(signed()), desktop: await read(desktop) });
    const yes = { status: 200, keyBack: true }, no = { status: 404, keyBack: false };
    expect(await readers()).toEqual({ unsigned: { ofUnsigned: no, ofSigned: no }, signed: { ofUnsigned: no, ofSigned: no }, desktop: { ofUnsigned: no, ofSigned: no } });

    // Older replies kept the original beside the masked text. Preserve the real turns' sender subjects and reload the thread.
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      const shown = KEY_BARE.replace(LONG24, "[redacted]");
      const view = { text: shown, of: bindOwnerText(shown), raw: KEY_BARE };
      const stored = db.prepare(`UPDATE messages SET text=?, json=json_set(json, '$.text', ?, '$.ownerMasked', json('true'), '$.ownerText', json(?))
        WHERE thread_id=? AND id IN (?, ?)`);
      expect(stored.run(shown, shown, JSON.stringify(view), bot.threadId, replies.unsigned, replies.signed).changes).toBe(2);
    } finally { db.close(); }
    await fixture.restart();
    await connectDesktop();
    expect(await readers()).toEqual({ unsigned: { ofUnsigned: yes, ofSigned: no }, signed: { ofUnsigned: no, ofSigned: yes }, desktop: { ofUnsigned: yes, ofSigned: yes } });
  }, 240_000);

  // r11 NEXT item 1 (store.ts insertMessageBefore takes the sender context of the row it is parented on): the signed door's turn on the
  // ACP engine; the lead-in text is saved in front of the hosted row (the row's parent becomes the lead-in: the insert path ran).
  it("TS-HOSTED-INSERT: text saved in front of a hosted tool row is the signed door's turn: withheld from the unsigned door, read by the signed door and the desktop", async () => {
    const instance = (await api(desktop, "GET", "/api/instances")).body?.instances?.find((entry: any) => entry.instanceId === "hosted");
    expect(instance, "hosted instance").toBeTruthy();
    const bot = await createBot("hosted", instance.models?.options?.[0]?.id || instance.models?.default || "fake-acp-model");
    const text = (rows: any[], words: string) => rows.find(m => m.role === "bot" && m.kind === "text" && String(m.text ?? "") === words);
    const s = await turn(signed(), bot, "Signed door: search the web for me", rows => Boolean(text(rows, LEAD) && text(rows, AFTER)));
    const lead = text(s.all, LEAD), hostedRow = s.all.find(m => m.kind === "activity" && m.parentId === lead.id);
    const sees = async (headers: Record<string, string>) => { const got = (await history(headers, bot.threadId)).map(m => m.id as string); return { question: got.includes(s.question.id), lead: got.includes(lead.id) }; };
    expect({
      // the insert path: the lead-in hangs off the question and the hosted row was moved under it (store.insertMessageBefore)
      insertedInFront: { leadParent: lead.parentId === s.question.id, hostedRowUnderLead: Boolean(hostedRow) },
      unsigned: await sees(unsigned()), signed: await sees(signed()), desktop: await sees(desktop),
    }).toEqual({ insertedInFront: { leadParent: true, hostedRowUnderLead: true },
      unsigned: { question: false, lead: false }, signed: { question: true, lead: true }, desktop: { question: true, lead: true } });
  }, 240_000);

  // A concurrent call still appends a foreign leaf while ordinary cross-sender messages must wait in the queue.
  async function callLeaf(bot: { id: string; threadId: string }, headers: Record<string, string>, said: string) {
    const note = await api(headers, "POST", `/api/bots/${bot.id}/call-note`, { threadId: bot.threadId, log: [{ said, outcome: "answered" }] });
    expect(note.body).toEqual({ ok: true, written: true });
    const rows = await history(desktop, bot.threadId);
    const line = rows.find(m => m.role === "user" && m.text === said);
    expect(line).toBeTruthy();
    const status = rows.find(m => m.parentId === line.id);
    expect(status).toBeTruthy();
    return { line, status };
  }

  // r13 (r12 Opus self-review High, store.ts:4656 withTurnSender(threadId, message, target.parentId)): the lead-in is saved after another
  // context's row became the active leaf. The signed door's turn is held after the hosted row; the unsigned door's call note (its own
  // context) is then the thread's leaf; on release the lead-in is saved in front of the row and still answers the signed door's turn.
  it("TS-HOSTED-INSERT-LEAF: the lead-in saved while the unsigned door's call note is the leaf keeps the signed turn's context", async () => {
    writeFileSync(join(WS, "held.json"), JSON.stringify(HELD_SCRIPT));
    const bot = await createBot("hostedheld", "fake-acp-model");
    const question = "Signed door: search the web, held";
    const sent = await api(signed(), "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: question, typedStop: false }); // not isolated: a later line may steer in
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    const rowShown = await poll(async () => (await history(desktop, bot.threadId)).find(m => m.kind === "activity") ?? null, 90_000);
    expect(rowShown, "hosted row before the gate").toBeTruthy();
    const steerText = "Unsigned door: and the weather";
    const steer = await api(unsigned(), "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: steerText, typedStop: false });
    expect(steer.status, JSON.stringify(steer.body)).toBeLessThan(300);
    const { line: words, status: steerLine } = await callLeaf(bot, unsigned(), "Unsigned door: held note");
    const heldPage = { messages: await history(desktop, bot.threadId), activeLeafId: (await api(desktop, "GET", `/api/threads/${bot.threadId}/open-cards`)).body?.activeLeafId };
    const textOf = (rows: any[], words: string) => rows.find(m => m.role === "bot" && m.kind === "text" && String(m.text ?? "") === words);
    const leadBefore = Boolean(textOf(heldPage.messages, LEAD));
    writeFileSync(join(WS, "held.json"), JSON.stringify([chunkStep("Sunny today."), ...HELD_SCRIPT.slice(-2)]));
    writeFileSync(HOSTED_GATE, "go");
    const done = await poll(async () => { const all = await history(desktop, bot.threadId); return textOf(all, LEAD) && textOf(all, AFTER) ? all : null; }, 90_000);
    expect(done, "lead-in and following text saved").not.toBeNull();
    await new Promise(r => setTimeout(r, 1500));
    const all = await history(desktop, bot.threadId);
    const q = all.find(m => m.role === "user" && m.text === question), lead = textOf(all, LEAD), hostedRow = all.find(m => m.kind === "activity");
    const sees = async (headers: Record<string, string>) => { const got = (await history(headers, bot.threadId)).map(m => m.id as string); return { lead: got.includes(lead.id), steer: got.includes(steerLine.id), words: got.includes(words.id) }; };
    expect({
      // the trigger: while held, the lead-in was not yet saved and the unsigned door's call note was the thread's active leaf
      delivery: await drained(bot.threadId, steer.body.queued, steerText, "Sunny today.", "hosted-prompt"),
      held: { queued: steer.body.queued, leadSaved: leadBefore, leafIsSteer: heldPage.activeLeafId === steerLine.id },
      insertedInFront: { leadParent: lead.parentId === q.id, hostedRowUnderLead: hostedRow?.parentId === lead.id },
      unsigned: await sees(unsigned()), signed: await sees(signed()), desktop: await sees(desktop),
    }).toEqual({ delivery: [true, [1, 1], [1, 1], [0, 0]], held: { queued: true, leadSaved: false, leafIsSteer: true }, insertedInFront: { leadParent: true, hostedRowUnderLead: true },
      unsigned: { lead: false, steer: true, words: true }, signed: { lead: true, steer: false, words: false }, desktop: { lead: true, steer: true, words: true } });
  }, 240_000);

  // r13 (r12 NEXT item 1, index.ts send-actions resend: the replacement keeps row.senderSubject): the signed door's refused chip, written
  // as the server writes one (owner-actions-busy-queue-1025-api.test.ts W-S5-AGAIN) with the sender context the server itself stored for
  // that door's earlier send, is pressed through POST /api/bots/:id/send-actions; the replacement line is the signed door's words.
  it("TS-SEND-AGAIN: Send again on the signed door's refused chip writes a line withheld from the unsigned door", async () => {
    const bot = await createBot("keybare", "claude-sonnet-5");
    const first = "Signed door: first words";
    await turn(signed(), bot, first, (rows, q) => rows.some(m => m.parentId === q.id && m.role === "bot"));
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    const text = "Signed door: words sent again", sendId = "sender-again-send-01";
    let receipt, subject;
    try {
      // the signed door's own line, as the server stored it (message JSON senderSubject)
      subject = JSON.parse((db.prepare("SELECT json FROM messages WHERE thread_id=? AND role='user' AND text=?").get(bot.threadId, first) as { json: string } | undefined)?.json ?? "{}").senderSubject as string | undefined;
      const sends = new SendStore(() => db);
      const row = sends.accept({ kind: "bot", ownerId: bot.id, threadId: bot.threadId, sendId, text, fingerprint: sendFingerprint(text), status: "refused", notice: "refused", origin: "companion", ...(subject ? { senderSubject: subject } : {}) }).row;
      receipt = sends.attemptFor(row)!;
      sends.attempts()!.flushEffects(bot.threadId, sends.bindingFor(row)!.generation, () => {});
    } finally { db.close(); }
    const action = { contract: 1, kind: "resend", actionId: "sender-again-press", replacementSendId: "sender-again-replacement", threadId: bot.threadId, sendId,
      attemptId: receipt.attemptId, receiptRevision: receipt.revision, bindingEpoch: receipt.bindingEpoch, confirmDuplicate: false };
    const pressed = await api(desktop, "POST", `/api/bots/${bot.id}/send-actions`, action);
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const line = await poll(async () => (await history(desktop, bot.threadId)).find(m => m.role === "user" && m.text === text) ?? null, 90_000);
    expect(line, "the replacement line").toBeTruthy();
    await new Promise(r => setTimeout(r, 1500));
    const sees = async (headers: Record<string, string>) => (await history(headers, bot.threadId)).some(m => m.id === line.id);
    // chipCarriesContext: the chip holds the context the server stored for the signed door's line (the fixture's precondition)
    expect({ chipCarriesContext: typeof subject === "string" && subject.length > 0, unsigned: await sees(unsigned()), signed: await sees(signed()), desktop: await sees(desktop) })
      .toEqual({ chipCarriesContext: true, unsigned: false, signed: true, desktop: true });
  }, 240_000);

  // r14 (r13 NEXT item 1a, index.ts answerAsSendReply -> wireReceipt(receipt, viewer)): the unsigned door's turn asks a question
  // (answerAsSend card) and stays live; the signed door's line steers into it and is the thread's leaf; the unsigned door answers through
  // POST /api/threads/:t/respond, steered into the turn that asked (index.ts admitDirectSend answerTurnLive). The receipt carries the
  // answer's line, parented on the leaf: it must name no row of the signed door's (relinked to the nearest row the door may read).
  it("TS-ANSWER-RECEIPT: the unsigned door's answer-as-send receipt, written under the signed door's leaf, names no withheld id", async () => {
    const bot = await createBot("asker", "claude-sonnet-5");
    const cardOf = (rows: any[]) => rows.find(m => m.kind === "options" && m.card?.answerAsSend === true);
    const asked = await api(unsigned(), "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Unsigned door: where should the note go?", typedStop: false });
    expect(asked.status, JSON.stringify(asked.body)).toBeLessThan(300);
    const log = join(WS, "asker-log");
    await expect.poll(() => existsSync(log), { timeout: 60_000 }).toBe(true);
    const turn = JSON.parse(readFileSync(log, "utf8").trim());
    const question = await fetch(`${fixture.info.url}/api/internal/ask-user`, { method: "POST",
      headers: { authorization: `Bearer ${turn.credFile.content.agents.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(ASK) });
    expect(question.status).toBe(201);
    const card = await poll(async () => cardOf(await history(desktop, bot.threadId)) ?? null, 60_000);
    expect(card, "the question card while the turn is live").toBeTruthy();
    const { line: words, status: signedLine } = await callLeaf(bot, signed(), "Signed door: held note");
    const leaf = (await api(desktop, "GET", `/api/threads/${bot.threadId}/open-cards`)).body?.activeLeafId;
    const answered = await api(unsigned(), "POST", `/api/threads/${bot.threadId}/respond`,
      fixtureDisplayReply(join(fixture.info.dataDir, "messages.db"), { requestId: storedCard(bot.threadId, card.id).requestId, behavior: "answer", answers: [{ id: "q1", selected: ["Email"] }] }));
    const signedText = "Signed door: and keep it short";
    const steer = await api(signed(), "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: signedText, typedStop: false });
    expect(steer.status, JSON.stringify(steer.body)).toBeLessThan(300);
    writeFileSync(ASK_GATE, "go");
    const wire = JSON.stringify(answered.body ?? null);
    // the signed door's rows: its line (withheld from the unsigned door: TS-DOORS), read on the desktop when the answer was written
    const withheld = [words.id, signedLine.id] as string[];
    expect({
      // the trigger: the signed door's line is the leaf when the answer is written, and the receipt carries the answer's line
      delivery: await drained(bot.threadId, steer.body.queued, signedText, "Kept brief.", "asker-log"),
      queued: steer.body.queued, leafIsSigned: leaf === signedLine.id, status: answered.status, outcome: answered.body?.outcome, receiptLine: typeof answered.body?.message?.id === "string",
      namesWithheld: withheld.filter(id => wire.includes(id)),
    }, wire).toEqual({ delivery: [true, [1, 1], [0, 0], [1, 1]], queued: true, leafIsSigned: true, status: 200, outcome: "answered", receiptLine: true, namesWithheld: [] });
  }, 240_000);

  // r14 (r13 NEXT item 1b, send-store.ts recoveredSteerLine via index.ts recoverOwnerSendsAtBoot appendReceipt): the signed door's send
  // was dispatched (the engine may have taken it) and the process ended before its line was written. The next start writes the line
  // (words, not confirmed) from the ledger row: it is the signed door's words, withheld from the unsigned door.
  it("TS-RECOVERED-STEER: the line crash recovery writes for the signed door's dispatched send is withheld from the unsigned door", async () => {
    const bot = await createBot("keybare", "claude-sonnet-5");
    const first = await turn(signed(), bot, "Signed door: before the crash", (rows, q) => rows.some(m => m.parentId === q.id && m.role === "bot"));
    const subject = storedSubject(bot.threadId, first.question.id);
    const text = "Signed door: words the engine may have taken";
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      // the ledger row as the bot send route leaves it at dispatch (accept with the request's sender context, then the dispatch marker)
      const sends = new SendStore(() => db);
      const row = sends.accept({ kind: "bot", ownerId: bot.id, threadId: bot.threadId, sendId: "sender-recovered-send-01", text, fingerprint: sendFingerprint(text), origin: "companion", ...(subject ? { senderSubject: subject } : {}) }).row;
      sends.markDispatched(row.seq);
    } finally { db.close(); }
    await fixture.restart();
    await connectDesktop();
    const line = await poll(async () => (await history(desktop, bot.threadId)).find(m => m.role === "user" && m.text === text) ?? null, 60_000);
    expect(line, "the recovered line").toBeTruthy();
    const sees = async (headers: Record<string, string>) => (await history(headers, bot.threadId)).some(m => m.id === line.id);
    // lineCarriesContext: the signed door's own line holds a sender context (the fixture's precondition); recovered: written by recovery
    expect({ lineCarriesContext: typeof subject === "string" && subject.length > 0, recovered: line.steerUnconfirmed === true, unsigned: await sees(unsigned()), signed: await sees(signed()), desktop: await sees(desktop) })
      .toEqual({ lineCarriesContext: true, recovered: true, unsigned: false, signed: true, desktop: true });
  }, 240_000);

  // r14 (r13 NEXT item 1c, restore-fanout.ts holdFencedFanouts senderSubject): the signed door's room line, whose member turns a restore
  // never created (the restore fence: a done owner_send root marked restored_fanout, no child turn), comes back at the next start as one
  // restore-held chip; the owner's Send again on it (POST /api/groups/:id/send-actions, the desktop pressing) writes the replacement
  // line in the chip's context, the signed door's: withheld from the unsigned door.
  it.each(["clean", "before", "after", "request", "unreadable", "direct", "quote", "held", "failed"] as const)("TS-RESTORE-CHIP %s: Send again respects the original sender and Forget", async mode => {
    const reply = mode === "quote" || mode === "held";
    const direct = mode === "direct" || mode === "failed" || reply;
    const member = await createBot(direct ? "keybare" : "quiet", "claude-sonnet-5");
    const created = direct ? { status: 201, body: { group: member } } : await api(desktop, "POST", "/api/groups", { name: "Fixture restore room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const room = created.body.group as { id: string; threadId: string };
    const path = `/api/${direct ? "bots" : "groups"}/${room.id}`;
    const text = "Signed door: words for the room";
    const posted = await api(signed(), "POST", path + "/messages", { text, sendId: "sender-restore-room-send-01" });
    expect(posted.status, JSON.stringify(posted.body)).toBeLessThan(300);
    const line = await poll(async () => (await history(desktop, room.threadId)).find(m => m.role === "user" && m.text === text) ?? null, 60_000);
    expect(line, "the signed door's room line").toBeTruthy();
    const settled = await poll(async () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try { return (db.prepare("SELECT COUNT(*) AS n FROM room_requests WHERE group_id=? AND state IN ('queued','running','waiting_owner','waiting_bot')").get(room.id) as { n: number }).n === 0 || null; } finally { db.close(); } }, 60_000);
    expect(settled, "room work settled").toBeTruthy();
    if (direct) await expect.poll(async () => (await api(desktop, "GET", "/api/bots")).body.bots.find((bot: any) => bot.id === member.id)?.busy, { timeout: 30_000 }).toBe(false);
    const subject = storedSubject(room.threadId, line.id);
    const fault = join(fixture.info.dataDir, "read-fault");
    const ref = { kind: "message" as const, threadId: room.threadId, id: line.id };
    await fixture.stop();
    let rootId = "direct-retry-" + mode;
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      if (mode === "before" || direct) recordForgetRefs(db, [ref]);
      if (mode === "held" || mode === "failed") recordForgetRefs(db, [{ kind: "send", threadId: room.threadId, id: "q:" + rootId }]);
      if (mode === "unreadable") writeFileSync(fault, "");
      if (direct) {
        const sends = new SendStore(() => db);
        const words = reply ? "Keep this reply" : text;
        const { row } = sends.accept({ kind: "bot", ownerId: member.id, threadId: member.threadId, text: words, queueId: rootId,
          ...(reply ? { replyToId: line.id, prompt: text + words } : { fromLine: line.id }), fingerprint: sendFingerprint(words, reply ? line.id : undefined), origin: "desktop" });
        if (mode === "failed") sends.settle(row.seq, "failed");
        if (mode === "held") sends.holdForgottenWaiting(row.seq);
        neutralizeRestoredSends(db);
      } else {
        // the restore fence (room-requests.ts prepareProjectTablesForRestore on a childless done root): the root is marked restored_fanout
        // and its member turns were never created
        rootId = (db.prepare("SELECT id FROM room_requests WHERE group_id=? AND verb='owner_send' ORDER BY created_at DESC LIMIT 1").get(room.id) as { id: string }).id;
        db.prepare("DELETE FROM room_requests WHERE root_id=? AND id<>?").run(rootId, rootId);
        db.prepare("UPDATE room_requests SET state='done', outcome_note='restored_fanout', result_message_id=?, refusal=NULL WHERE id=?").run(line.id, rootId);
      }
    } finally { db.close(); }
    await fixture.restart();
    await connectDesktop();
    const db2 = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    let chip, receipt;
    try { const sends = new SendStore(() => db2); chip = sends.byQueueId(room.id, rootId); receipt = chip && sends.attemptFor(chip); } finally { db2.close(); }
    expect.soft({ restoreHeld: chip?.restoreHeld, status: chip?.status, receipt: Boolean(receipt) }, "the restore-held chip").toEqual({ restoreHeld: true, status: "refused", receipt: true });
    const action = { contract: 1, kind: "resend", actionId: `sender-restore-press-${mode}`, replacementSendId: `sender-restore-replacement-${mode}`, threadId: room.threadId, sendId: chip!.sendId,
      attemptId: receipt!.attemptId, receiptRevision: receipt!.revision, bindingEpoch: receipt!.bindingEpoch, confirmDuplicate: false,
      ...(chip!.restoreGen ? { restoreGen: chip!.restoreGen } : {}) }; // the chip presents the restore's token (ask-turn-state.ts)
    if (mode === "after" || mode === "request") {
      const writer = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try { recordForgetRefs(writer, [mode === "after" ? ref : { kind: "request", threadId: room.threadId, id: rootId }]); }
      finally { writer.close(); }
    }
    const pending = (await api(desktop, "GET", "/api/bots?messages=0")).body?.pendingSends?.[room.threadId];
    const pressed = await api(desktop, "POST", path + "/send-actions", action);
    if (mode === "unreadable") {
      const door = await api(signed(), "GET", "/api/bots?messages=0");
      expect({ status: door.status, shown: door.body?.pendingSends?.[room.threadId]?.some((item: any) => item.text === text) ?? false })
        .toEqual({ status: 200, shown: false });
    }
    if (mode !== "clean") {
      rmSync(fault, { force: true });
      const read = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        const kept = reply ? "Keep this reply" : mode === "unreadable" ? text : "";
        expect({ press: [pressed.status, pressed.body?.code], queued: !!read.prepare("SELECT 1 FROM owner_sends WHERE thread_id=? AND send_id=?").get(room.threadId, action.replacementSendId),
          chips: pending?.map((row: any) => [row.state, row.text, row.noticeDetail, row.replyToId, row.forgetUnreadable]), source: chip!.existingMessageId,
          saved: chip!.text, quote: chip!.replyToId, prompt: chip!.prompt }).toEqual({ press: [409, "forget_held"], queued: false,
          chips: [["refused", kept, "forgotten", undefined, mode === "unreadable" ? true : undefined]],
          source: reply ? null : line.id, saved: mode === "after" || mode === "request" ? text : kept, quote: null, prompt: null });
        if (mode === "unreadable" || reply) {
          const again = await api(desktop, "POST", path + "/send-actions", { ...action, actionId: action.actionId + "-later" });
          expect([again.status, again.body?.code]).toEqual([409, "forget_held"]);
        }
      } finally { read.close(); }
      return;
    }
    expect(pressed.status, JSON.stringify(pressed.body)).toBe(202);
    const again = await poll(async () => (await history(desktop, room.threadId)).find(m => m.role === "user" && m.text === text && m.id !== line.id) ?? null, 60_000);
    expect(again, "the replacement line").toBeTruthy();
    await new Promise(r => setTimeout(r, 1500));
    const sees = async (headers: Record<string, string>) => (await history(headers, room.threadId)).some(m => m.id === again.id);
    // lineCarriesContext: the signed door's room line holds a sender context (the fixture's precondition)
    expect({ lineCarriesContext: typeof subject === "string" && subject.length > 0, unsigned: await sees(unsigned()), signed: await sees(signed()), desktop: await sees(desktop) })
      .toEqual({ lineCarriesContext: true, unsigned: false, signed: true, desktop: true });
  }, 300_000);
});

async function drained(threadId: string, queued: boolean, text: string, answer: string, log: string) {
  const count = async (headers: Record<string, string>) => {
    const rows = await history(headers, threadId);
    return [rows.filter(m => m.role === "user" && m.text === text).length, rows.filter(m => m.role === "bot" && m.text === answer).length];
  };
  if (queued) await poll(async () => (await count(desktop))[1] === 1, 65000);
  const input = readFileSync(join(WS, log), "utf8").trim().split("\n").at(-1)!;
  return [input.includes(text), await count(desktop), await count(unsigned()), await count(signed())];
}
