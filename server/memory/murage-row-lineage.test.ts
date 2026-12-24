// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.3 lifecycle card (Sean's 1.0.2 logs, Claude engine): a routine's card patched to Completed in a thread with an open owner turn was
// attached to that turn (message-db.ts: every generated row while a turn runs), so a pending window on the owner turn's parents opened an
// inherit revoke with the owner's turn as its child at the card's old position: the owner's prompt read "checking", the dispatch was refused
// with MEMORY_CONTEXT_REVOKED, the re-dispatch too, and the owner's session was reset. A row Murage writes is never a turn's engine output:
// it gets only the refs of what it quotes, and no write makes another actor's open turn its inherit child. The real writers (message-db.ts
// appendMessage / updateMessage on the app's database) with the real lineage and revoke code.
import { serviceQueueFixture } from '../testing/service-queue-fixture.ts';
import { serviceQueue } from '../narrow-denials.ts';
import { EmailSendService } from '../email/send-service.ts';
import { EmailStore } from '../email/email-store.ts';
import { FluxEmailClient } from '../email/flux-email-client.ts';
import { FakeFlux } from '../testing/fake-flux-email.ts';
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { appendMessage, closeMessageDb, readMessage, updateMessage } from "../message-db.ts";
import type { Message } from "../store.ts";
import { denyLookup, refsLookup } from "./deny-read.ts";
import { addTurnParents, bindProviderTurn, closeTurnLineage, memberTurnId, openTurnLineage, writeSessionLineage } from "./lineage-write.ts";
import { type TurnLineage } from "./lineage-types.ts";
import { lineOf } from "./revoke-marker.ts";
import { CONTENT, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { murageLine } from "../murage-line.ts";
import { openFixtureApproval } from "../testing/approval-card.ts";
import { imageOutputRow } from "../output-publication.ts";
import { commitRevoke } from "./revoke-commit.ts";
import { BrowserExtensionApprovals } from "../browser-extension-approvals.ts";
import { cancelPeerApprovalsFor, requestEventLimitApproval, requestPeerApproval, type ApprovalBus } from "../peer-approval.ts";
import { mirrorExchange, mirrorReply, type CommsBus } from "../comms-visibility.ts";
import { released } from "../testing/released.ts";
import { createOutputPublisher } from "../output-publication.ts";
import { Store, type BotRecord } from "../store.ts";
import { ensureTaskWorkspace } from "../workspace.ts";
import { randomUUID } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";

const P = "parent-conversation", E = "routine-run-thread";
const owner = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", text: id, at: Date.now(), ...extra });
const card = (status: "running" | "completed", extra: Partial<Message> = {}, summary?: string): Message => ({
  id: "card", role: "bot", kind: "routine.run", at: Date.now(), text: status === "running" ? "Running" : "Completed",
  routineRun: { runId: "run-1", routineId: "routine-1", routineName: "Daily check", status, executionThreadId: E, ...(summary ? { summary } : {}) }, ...extra,
});

let opened: TurnLineage[] = [];
const rowIds = new Map<string,string>();
const rowId = (thread:string,id:string) => rowIds.get(`${thread}:${id}`) ?? id;
function reset(): void { closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); }
// The app's database is built once per file, not once per test: its schema and every table the writers create on first use (messages and
// their search index, the write revision, hand-offs, project settings, ...) cost a fully synced commit each, and on a loaded machine the
// first test spent seconds there. Each test starts from a copy of that built, certified file.
const TEMPLATE = `${DATA_DIR}.murage-row-lineage.db`;
beforeAll(() => {
  reset();
  new WritetimeFixture(database()).cert(true);
  appendMessage("warm-up", owner("w1"));
  appendMessage("warm-up", { ...card("running"), parentId: "w1" });
  updateMessage("warm-up", { ...card("completed", {}, "done"), parentId: "w1" });
  appendMessage("warm-up", { id: "w2", role: "bot", kind: "activity", at: Date.now(), parentId: "card", tool: { name: "Read", ok: true } });
  // (the fixture's room scopes carry audience '{}'; the app writes an array, and reopening a file checks that shape)
  database().exec("UPDATE memory_scopes SET audience='[]' WHERE json_type(audience)<>'array'");
  rmSync(TEMPLATE, { force: true });
  database().prepare("VACUUM INTO ?").run(TEMPLATE);
  reset();
});
afterAll(() => { reset(); rmSync(TEMPLATE, { force: true }); });
beforeEach(() => { reset(); opened = []; rowIds.clear(); copyFileSync(TEMPLATE, join(DATA_DIR, "messages.db")); });
afterEach(() => { for (const turn of opened) closeTurnLineage(turn); opened = []; });

const lsnOf = (thread: string, id: string) => lineOf(database(), thread, id)!.lsn;
const tx = (work: () => void) => { database().exec("BEGIN IMMEDIATE"); try { work(); database().exec("COMMIT"); } catch (error) { database().exec("ROLLBACK"); throw error; } };
/** The owner turn's parent is a line of another conversation whose revoke is in flight (the window the lineage backfill's walk holds). */
function pendingParent(): number {
  appendMessage(P, owner("p1"));
  return pendingWindow();
}
/** The revoke of p1 (already written) starts walking now. */
function pendingWindow(): number {
  const R = 50;
  database().prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'line',?,?,?,'mark','','active')").run(R, JSON.stringify({ kind: "line", cause: "forget" }), lsnOf(P, "p1"), lsnOf(P, "p1"));
  database().prepare("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES(?,?,?)").run(P, lsnOf(P, "p1"), R);
  return R;
}
/** The owner turn, opened when its prompt is built, running in session claude/s-own and handed p1. */
function ownerTurn(T: string, shape: "direct" | "room" | "late handback"): TurnLineage {
  const turn = openTurnLineage(database(), { threadId: T, turnId: shape === "late handback" ? "t-1" : memberTurnId("bot-a") });
  opened.push(turn);
  if (shape === "room") opened.push(openTurnLineage(database(), { threadId: T, turnId: memberTurnId("bot-b") }));
  // late handback: the turn id came back first and the prompt was written later; a line landed in between
  if (shape === "late handback") appendMessage(T, owner("u2", { parentId: "card" }));
  // the session the turn resumes, then what the turn is handed (a frame, a lookup: addTurnParents)
  tx(() => writeSessionLineage(database(), { threadId: T, driverInstance: "claude", nativeSession: "s-own" }, turn));
  addTurnParents(turn, [{ kind: "line", threadId: P, messageId: "p1" }]);
  return turn;
}
const sessionRow = (T: string) => database().prepare("SELECT first_lsn AS f,last_lsn AS l FROM memory_session_lineage WHERE thread_id=? AND native_session='s-own'").get(T) as { f: number; l: number };
const count = (sql: string, ...args: string[]) => Number((database().prepare(sql).get(...args) as { n: number }).n);
/** What a refusal reads: the owner's prompt (its thread read up to its head) and the reset of its session. */
function expectOwnerTurnUntouched(T: string, turn: TurnLineage, session: { f: number; l: number }): void {
  expect(refsLookup(database(), [{ kind: "prefix", threadId: T, headLsn: turn.turnLsn }], CONTENT), "the owner's prompt still reads shown: no refusal").toEqual({ state: "shown" });
  expect(count("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id=? AND since_lsn<=?", T, String(turn.turnLsn)), "no hold on the owner's prompt").toBe(0);
  expect(count("SELECT count(*) AS n FROM memory_deny_session WHERE thread_id=?", T), "no deny_session").toBe(0);
  expect(sessionRow(T), "the card did not advance the owner's session").toEqual(session);
}

describe("a row Murage writes is never attached to an open turn", () => {
  for (const shape of ["direct", "room", "late handback"] as const) it(`${shape}: a routine completing while the owner's turn waits on a pending window is no refusal and no deny_session`, () => {
    const T = `lifecycle-${shape.replace(" ", "-")}`;
    pendingParent();
    appendMessage(E, owner("e1"));
    appendMessage(T, owner("u1"));
    const from = shape === "room" ? { from: { botId: "bot-a", name: "A", color: "#000" } } : {};
    appendMessage(T, { ...card("running", from), parentId: "u1" }); // the card the routine's creation posted
    const turn = ownerTurn(T, shape);
    const session = sessionRow(T);
    updateMessage(T, { ...card("completed", from, "All good"), parentId: "u1" }); // syncRoutineRunToSource: the card turned Completed
    // Murage's own status line, posted while the turn runs (no member named in a room: before, every open turn of the thread merged)
    appendMessage(T, { id: "status", role: "bot", kind: "text", text: "Queued", at: Date.now(), actorKind: "murage", murage: { kind: "status" }, parentId: shape === "late handback" ? "u2" : "card" });
    expectOwnerTurnUntouched(T, turn, session);
    expect(count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE kind='inherit'"), "no inherit revoke opened").toBe(0);
    expect(count("SELECT count(*) AS n FROM memory_revoke_jobs WHERE revoke_id<>50"), "no revoke of any kind").toBe(0);
  });

  // Shown controls kept from base 620e89e7a7 :153 / :174 / :197 (MAIN-RULING :22476 term 1, :22652 (3)): a Murage line with no producing
  // turn rests on no turn's inputs, so a committed forget of another chat's line hides nothing of it. Each forgets p1 first (the real
  // commitRevoke) so the shown read is judged with a deny fact in the file.
  const forgetP1 = () => { appendMessage(P, owner("p1")); commitRevoke(database(), { kind: "line", threadId: P, messageIds: ["p1"], cause: "forget" }); };
  const generatedState = (thread: string, id: string) => denyLookup(database(), { threadId: thread, lines: [{ messageId: id, author: "generated" }] }, CONTENT).get(id)?.state;
  it("a voice replay (no producing turn) in a thread of its own reads shown after another chat's line is forgotten", () => {
    forgetP1();
    expect(generatedState(P, "p1"), "the forget is in force").toBe("withheld");
    const R2 = "voice-replay";
    appendMessage(R2, owner("q1"));
    appendMessage(R2, murageLine({ id: "replay", role: "bot", kind: "text", text: "Replayed.", at: Date.now(), artifactIds: ["a2"], parentId: "q1", turnId: undefined }));
    expect(generatedState(R2, "replay")).toBe("shown");
  });
  it("a generated image row with no producing turn reads shown after another chat's line is forgotten", () => {
    forgetP1();
    expect(generatedState(P, "p1"), "the forget is in force").toBe("withheld");
    const image = { role: "bot" as const, kind: "text" as const, text: "Generated image", attachments: [{ kind: "image" as const, path: "/a/i.png", mime: "image/png" }] };
    const R2 = "image-no-turn";
    appendMessage(R2, owner("q1"));
    appendMessage(R2, { id: "img2", at: Date.now(), parentId: "q1", ...imageOutputRow(image, undefined) });
    expect(generatedState(R2, "img2")).toBe("shown");
  });
  for (const kind of ["activity", "options"] as const) it(`an image approval ${kind === "options" ? "card" : "line"} with no producing turn reads shown after another chat's line is forgotten`, () => {
    forgetP1();
    expect(generatedState(P, "p1"), "the forget is in force").toBe("withheld");
    const prompt = "A portrait of the owner's dog Biscuit";
    const row: Omit<Message, "id" | "at"> = kind === "options"
      ? { role: "bot", kind, card: { title: "Approve image generation", subtitle: "One image", held: prompt, options: ["Allow", "Deny"], requestId: "image-1", tool: "generate_image" } }
      : { role: "bot", kind, tool: { name: "Making an image without asking (level)", ok: true, imageRecord: { summary: "1 image", prompt } } };
    const R2 = `image-approval-${kind}-no-turn`;
    appendMessage(R2, owner("q1"));
    appendMessage(R2, openFixtureApproval(database(), R2, { id: "ask2", at: Date.now(), parentId: "q1", ...murageLine({ ...row, turnId: undefined }) }));
    expect(generatedState(R2, "ask2")).toBe("shown");
  });

  // The browser approval card's summary carries the model's words (typed text, an address it chose). The real approvals class writes it
  // through the real message database; it names the turn running now (turnOf, the server's own turn state), so revoking that turn's inputs
  // withholds it, and it never becomes the turn's output or advances the turn's session. With no turn running it rests on none.
  for (const running of [false]) it(`a browser approval card quoting the model is ${running ? "withheld when its turn's inputs are revoked" : "shown when no turn is running"}`, async () => {
    const T = `browser-approval-${running ? "turn" : "none"}`;
    pendingParent();
    appendMessage(T, owner("u1"));
    const turn = ownerTurn(T, "direct");
    bindProviderTurn(turn, "prov-b");
    const session = sessionRow(T);
    const transcript = realStore(['bcard']);
    const producer = serviceQueueFixture(transcript,{persisted:true});producer.queue(serviceQueue('browser'));
    const bus = {store:transcript,authorityFor:producer.authorityFor,broadcast:()=>{}} as unknown as ApprovalBus;
    const approvals = new BrowserExtensionApprovals(bus, { turnOf: thread => (running && thread === T ? "prov-b" : undefined) });
    void approvals.ask({ bot: { id: "bot-a", name: "Mira", color: "blue" }, threadId: T, bindingId: "binding", generation: 1, digest: "a".repeat(64), summary: "Type \"the owner's dog Biscuit\" into the search box", waitMs: 1000 });
    await vi.waitFor(()=>{if(!readMessage(T,rowId(T,'bcard')))throw new Error('browser approval not presented');});
    const state = stateOf(T,'bcard');
    expect(state).toBe("shown");
    expect(sessionRow(T), "Murage's card never advances the turn's session").toEqual(session);
    approvals.cancelBinding("binding");
  });

  // The other writers that carry a bot's or model's words each name the producing turn the same way (turnOf: the server's own turn state), and
  // each is run for real against the real message database: revoking the turn's inputs withholds the row; with no turn running it rests on none.
  /** A store whose appends go to the real message database, with the ids the test names. */
  const realStore = (ids: string[]) => {
    const last = new Map<string, string>();
    const written = (thread: string, row: Omit<Message, "id" | "at">, stableId?:string) => { const alias=ids.shift() ?? randomUUID(); const id=stableId??alias; rowIds.set(`${thread}:${alias}`,id); const message = { id, at: Date.now(), parentId: last.get(thread) ?? "u1", ...row } as Message; appendMessage(thread, message); last.set(thread, message.id); return message; };
    return { appendMessage: written, messageById: readMessage, patchMessage: (thread:string,id:string,patch:Partial<Message>) => {const row=readMessage(thread,id);if(!row)return null;const next={...row,...patch};updateMessage(thread,next);return next;}, patchGroup: () => undefined, groupByThread: () => undefined, group: () => undefined, bot: () => undefined } as never;
  };
  const turnInThread = (T: string, window = true) => { if (window) pendingParent(); else appendMessage(P, owner("p1")); appendMessage(T, owner("u1")); const turn = ownerTurn(T, "direct"); bindProviderTurn(turn, `prov-${T}`); return { turn, session: sessionRow(T) }; };
  const stateOf = (thread: string, id: string) => {id=rowId(thread,id);return denyLookup(database(), { threadId: thread, lines: [{ messageId: id, author: "generated" }] }, CONTENT).get(id)?.state;};
  const bot = (id: string): BotRecord => ({ id, name: "Mira", color: "blue", threadId: "unused", alwaysAllow: [] }) as unknown as BotRecord;

  for (const running of [false]) it(`a peer-approval card quoting the bot's message and an event-limit card are ${running ? "withheld when the turn's inputs are revoked" : "shown when no turn is running"}`, async () => {
    const T = `peer-approval-${running ? "turn" : "none"}`;
    const { session } = turnInThread(T);
    const transcript=realStore(['pcard','lcard']);const producer=serviceQueueFixture(transcript,{persisted:true});producer.queue(serviceQueue('peer'));producer.queue(serviceQueue('event-limit'));
    const bus = { store: transcript,authorityFor:producer.authorityFor, broadcast: () => {}, turnOf: (thread: string) => (running && thread === T ? `prov-${T}` : undefined) } as unknown as ApprovalBus;
    void requestPeerApproval(bus, bot("bot-a"), { ...bot("bot-t"), name: "Target" }, "Tell them the owner's dog is Biscuit", "ask_bot", T);
    void requestEventLimitApproval(bus, bot("bot-a"), "handoff", 3, "ev-1", T, "Target");
    await vi.waitFor(()=>{if(!readMessage(T,rowId(T,'pcard'))||!readMessage(T,rowId(T,'lcard')))throw new Error('peer approvals not presented');});
    expect(stateOf(T, "pcard")).toBe("shown");
    expect(stateOf(T, "lcard")).toBe("shown");
    expect(sessionRow(T), "Murage's cards never advance the turn's session").toEqual(session);
    cancelPeerApprovalsFor("bot-a");
  });

  for (const running of [false]) it(`an email approval preserves its source lineage with ${running ? "a producing turn" : "no producing turn"}`, async () => {
    const T = `email-approval-${running ? "turn" : "none"}`;
    const { session } = turnInThread(T);
    const transcript = realStore(["email-card"]);
    const producer = serviceQueueFixture(transcript, { persisted: true });
    const emails = new EmailStore(database());
    emails.insertBinding({ botId: "bot-a", inboxId: "ibx_fixture", address: "bot@example.invalid", username: "bot", displayName: "Bot", emailKeyRef: "fixture", fluxAccountId: null, state: "active", step: null, opId: null, opStartedAt: null, policy: "ask", failure: null, updatedAt: Date.now() });
    const fake = new FakeFlux();
    const client = new FluxEmailClient({ fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test", credentials: { account: () => null, owner: () => null, bot: () => null }, timeoutMs: 100 });
    const send = new EmailSendService({ store: emails, client, installId: "fixture", authorityFor: (thread, bot) => producer.authorityFor(thread, bot, { turnId: running ? `prov-${T}` : undefined }) });
    producer.queue(send.approvalQueue());
    const result = await send.submit({ botId: "bot-a", generation: 1, threadId: T, draft: { kind: "send", to: ["recipient@example.invalid"], cc: [], subject: "Private source", text: "Words derived from the revoked parent", attachments: [], replyTo: null } });
    expect(result.status).toBe("accepted");
    expect(stateOf(T, "email-card")).toBe("shown");
    expect(sessionRow(T), "the card never advances the owner's session").toEqual(session);
  });

  // The room copy of a bot's message is the sender's bot row naming its source row by copyOf (LINEAGE-DESIGN-S6 rule 6): the sender's
  // "Messaged" row, the sending turn's engine row, written before the copy (an immediate send) or when the hand-off was queued.
  for (const running of [false]) it(`a bot's message mirrored into the room is ${running ? "withheld when its sending turn's inputs are revoked" : "shown when no turn is running"}`, () => {
    const T = `comms-${running ? "turn" : "none"}`, CH = `${T}-room`;
    const { session } = turnInThread(T);
    // with no turn running the message is sent from a conversation no turn is open in
    const source = running ? T : `${T}-quiet`;
    if (!running) appendMessage(source, owner("u1"));
    const store = realStore(["chip", "mirror"]);
    const bus = { store, broadcast: () => {}, turnOf: (thread: string) => (running && thread === T ? `prov-${T}` : undefined) } as unknown as CommsBus;
    // the source row and the room copy are written first; the target-side chip needs the full audience store, which this test does not build
    try { mirrorExchange(bus, bot("bot-a"), { ...bot("bot-t"), name: "Target" }, "Tell them the owner's dog is Biscuit", { id: "g", threadId: CH } as never, source); } catch (error) { expect(String(error)).toContain("HUMAN_TASK_UNAVAILABLE"); }
    expect(readMessage(CH, "mirror")?.copyOf).toEqual({ threadId: source, messageIds: ["chip"] });
    expect(stateOf(CH, "mirror")).toBe("shown");
    // the source row is the sending turn's own line; the copy adds nothing to its session
    if (running) expect(sessionRow(T).l).toBe(lsnOf(T, "chip"));
    else expect(sessionRow(T)).toEqual(session);
  });

  // A hand-off queued by a turn can start after that turn ended, after 16 later provider turns or after a restart: its source row was written when it
  // was queued, so the room copy rests on the turn that sent the message, never on the turn running in the source thread when the copy is written.
  for (const shape of ["no turn ran", "the item predates the field"] as const) it(`a queued hand-off's room copy: ${shape}`, () => {
    const T = `queued-${shape.replace(/\W+/g, "-")}`, CH = `${T}-room`;
    turnInThread(T);
    const source = shape === "no turn ran" ? `${T}-quiet` : T;
    if (shape === "no turn ran") appendMessage(source, owner("u1"));
    const store = realStore(["source", "queued"]);
    // queue time: the sender's Messaged row (delegations.ts queueDelegation)
    const sent = store as unknown as { appendMessage(thread: string, row: Omit<Message, "id" | "at">): Message };
    const sourceId = shape === "the item predates the field" ? undefined
      : sent.appendMessage(source, { role: "bot", kind: "activity", tool: { name: "Messaged @Target" }, from: { botId: "bot-a", name: "Mira", color: "blue" }, ...(shape === "no turn ran" ? {} : { turnId: `prov-${T}` }) }).id;
    const bus = { store, broadcast: () => {}, turnOf: (thread: string) => (thread === T ? "prov-later" : undefined) } as unknown as CommsBus;
    try { mirrorExchange(bus, bot("bot-a"), { ...bot("bot-t"), name: "Target" }, "Tell them the owner's dog is Biscuit", { id: "g", threadId: CH } as never, source, undefined, "question", { sourceMessageId: sourceId }); } catch (error) { expect(String(error)).toContain("HUMAN_TASK_UNAVAILABLE"); }
    if (shape === "the item predates the field") {
      // the legacy item: Murage's withheld line in the room, never the message
      const line = readMessage(CH, "queued");
      expect(JSON.stringify(line)).not.toContain("Biscuit");
      expect(line?.murage?.status?.key).toBe("withheld");
      return;
    }
    expect(readMessage(CH, "queued")?.copyOf).toEqual({ threadId: source, messageIds: [sourceId] });
    expect(stateOf(CH, "queued")).toBe("shown");
  });

  for (const running of [false]) it(`a reply copy mirrored into the room is ${running ? "withheld when the replying turn's original is revoked" : "shown when its original rests on no turn"}`, () => {
    const T = `reply-${running ? "turn" : "none"}`, CH = `${T}-room`;
    turnInThread(T);
    // the original reply, written by the producing turn (in its thread), or by no turn (in a thread with none open); the copy is mirrored from it
    const home = running ? T : `${T}-worker`;
    if (!running) appendMessage(home, owner("w1"));
    appendMessage(home, { id: "orig", role: "bot", kind: "text", text: "The owner's dog is Biscuit", at: Date.now(), parentId: running ? "u1" : "w1", ...(running ? { turnId: `prov-${T}` } : {}) });
    const session = sessionRow(T);
    const copyOf = { threadId: home, messageIds: ["orig"] };
    const store = Object.assign(realStore(["copy"]) as object, { messageById: (thread: string, id: string) => (thread === home && id === "orig" ? { id, turnId: running ? `prov-${T}` : undefined } : undefined) });
    mirrorReply({ store, broadcast: () => {} } as unknown as CommsBus, { ...bot("bot-t"), name: "Target" }, released("The owner's dog is Biscuit", copyOf), { id: "g", threadId: CH } as never, copyOf);
    expect(stateOf(CH, "copy")).toBe("shown");
    expect(sessionRow(T), "the reply copy never advances the turn's session").toEqual(session);
  });

  // The output cards a recovery writes after a restart name the turn the receipt recorded when the file was saved (the capability's own turn
  // state is gone with the process); a receipt that recorded none has its card withheld.
  for (const recorded of [false]) it(`a saved-file card written by recovery after a restart is ${recorded ? "withheld when its recorded turn's inputs are revoked" : "withheld because no turn was recorded"}`, async () => {
    const dataStore = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
    const owned = dataStore.createBot();
    const T = owned.threadId;
    const { session } = turnInThread(T, false);
    const workspace = ensureTaskWorkspace(owned.id, T);
    const scope = { botId: owned.id, botName: owned.name, threadId: T, workspaceRoot: workspace };
    // the first run saves the file, but the card cannot be written then (the transcript is unavailable)
    const down = Object.assign(Object.create(dataStore) as Store, { appendMessage: () => { throw new Error("transcript unavailable"); } });
    const first = createOutputPublisher({ dataDir: DATA_DIR, database, store: down, artifactScopes: () => [scope] });
    expect(first.beforeDispatch({ botId: owned.id, threadId: T, runId: randomUUID(), workspaceRoot: realpathSync(workspace), managed: true })).toBe(true);
    mkdirSync(join(workspace, "outputs"), { recursive: true });
    writeFileSync(join(workspace, "outputs", "dog-Biscuit-notes.md"), "notes");
    await first.publishTerminalOutputs({ type: "turn.completed", ok: true, threadId: T, eventId: randomUUID(), ...(recorded ? { turnId: `prov-${T}` } : {}) } as never);
    // the restart: a new publisher over the same database, and a capability state that knows no turn
    const cards: Message[] = [];
    const landing = Object.assign(Object.create(dataStore) as Store, { appendMessage: (thread: string, row: Omit<Message, "id" | "at">) => { pendingWindow(); const message = { id: randomUUID(), at: Date.now(), parentId: "u1", ...row } as Message; appendMessage(thread, message); cards.push(message); return message; } });
    const second = createOutputPublisher({ dataDir: DATA_DIR, database, store: landing, artifactScopes: () => [scope], turnOfRun: () => undefined });
    await second.resumePending();   // async on int/1.0.3 (the recheck after the awaited attachment step)
    const card = cards.find(message => message.text?.startsWith("Saved file"));
    if (!recorded) { expect(card, "no recorded turn: the card is withheld, not shown unattributed").toBeUndefined(); return; }
    expect(card?.turnId).toBe(`prov-${T}`);
    expect(sessionRow(T), "Murage's card never advances the turn's session").toEqual(session);
  });

  for (const running of [false]) it(`the saved-file card naming the bot's file is ${running ? "withheld when its turn's inputs are revoked" : "shown when no turn can be named"}`, async () => {
    const dataStore = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
    const owned = dataStore.createBot();
    const T = owned.threadId;
    const { session } = turnInThread(T, false);
    const workspace = ensureTaskWorkspace(owned.id, T);
    const scope = { botId: owned.id, botName: owned.name, threadId: T, workspaceRoot: workspace };
    // the revoke's walk holds a pending window on the parent while the card is written (opened as the card lands: the store's own append would drain it before it is read)
    const cards: Message[] = [];
    const windowed = Object.assign(Object.create(dataStore) as Store, { appendMessage: (thread: string, row: Omit<Message, "id" | "at">) => { if (row.text?.startsWith("Saved file")) pendingWindow(); const message = { id: randomUUID(), at: Date.now(), parentId: "u1", ...row } as Message; appendMessage(thread, message); cards.push(message); return message; } });
    const publisher = createOutputPublisher({ dataDir: DATA_DIR, database, store: windowed, artifactScopes: () => [scope], turnOfRun: () => (running ? `prov-${T}` : undefined) });
    expect(publisher.beforeDispatch({ botId: owned.id, threadId: T, runId: randomUUID(), workspaceRoot: realpathSync(workspace), managed: true })).toBe(true);
    mkdirSync(join(workspace, "outputs"), { recursive: true });
    writeFileSync(join(workspace, "outputs", "dog-Biscuit-notes.md"), "notes");
    await publisher.publishTerminalOutputs({ type: "turn.completed", ok: true, threadId: T, eventId: randomUUID() } as never);
    const card = cards.find(message => message.text?.startsWith("Saved file"));
    expect(card?.turnId).toBe(running ? `prov-${T}` : undefined);
    expect(stateOf(T, card!.id)).toBe("shown");
    expect(sessionRow(T), "Murage's card never advances the turn's session").toEqual(session);
  });

  it("a lifecycle card that quotes content forgotten in another chat stays shown to the owner (S1); the owner's turn is untouched", () => {
    const T = "lifecycle-quotes-revoked";
    appendMessage(E, owner("e1"));
    appendMessage(E, { id: "e2", role: "bot", kind: "text", text: "secret", at: Date.now(), parentId: "e1", turnId: "run-turn" });
    new WritetimeFixture(database()).denyLine(E, lsnOf(E, "e2"), 77); // the run's reply was forgotten (its job is gone)
    appendMessage(T, owner("u1"));
    appendMessage(T, { ...card("running"), parentId: "u1" });
    const turn = ownerTurn(T, "direct");
    const session = sessionRow(T);
    updateMessage(T, { ...card("completed", {}, "secret"), parentId: "u1" });
    expectOwnerTurnUntouched(T, turn, session);
    // S1 (DESIGN-REVOKE-SIMPLE-1026 :31-33, MAIN-RULING :21374 (2)): the card is a line of chat T whose lineage carries the run's chat E as a
    // prefix (message-db.ts lineRefs); its writer (routine-run-card.ts writeRoutineRunCard) stores no copyOf, so the reply forgotten in E is
    // not chased and the card stays shown to the owner (content reader)
    expect(denyLookup(database(), { threadId: T, lines: [{ messageId: "card", author: "generated" }] }, CONTENT).get("card")?.state, "the card quoting a reply forgotten in another chat stays shown").toBe("shown");
    expectOwnerTurnUntouched(T, turn, session);
    expect(denyLookup(database(), { threadId: T, lines: [{ messageId: "u1", author: "owner" }] }, CONTENT).get("u1")?.state).toBe("shown");
  });

  // The same bot's earlier turn (never closed: a dispatch supersedes it) and the newer one its next dispatch opened, both open while the
  // newer prompt is built. A late line of the earlier turn used to merge the two (runningTurnFor over every open turn of the member) and so
  // made the newer turn an inherit child at the older turn's position: its prompt read "checking" and the dispatch was refused.
  /** bot-a's earlier turn (provider turn prov-1, handed p1, its reply r0 written) and its newer turn (prov-2, session s-own); then the
   * forget of p1 starts walking. */
  function twoTurns(T: string): { older: TurnLineage; newer: TurnLineage } {
    appendMessage(P, owner("p1"));
    appendMessage(T, owner("u1"));
    const older = openTurnLineage(database(), { threadId: T, turnId: memberTurnId("bot-a") });
    opened.push(older);
    addTurnParents(older, [{ kind: "line", threadId: P, messageId: "p1" }]);
    bindProviderTurn(older, "prov-1");
    appendMessage(T, { id: "r0", role: "bot", kind: "text", text: "earlier reply", at: Date.now(), parentId: "u1", turnId: "prov-1" });
    appendMessage(T, owner("u2", { parentId: "r0" }));
    const newer = openTurnLineage(database(), { threadId: T, turnId: memberTurnId("bot-a") });
    opened.push(newer);
    tx(() => writeSessionLineage(database(), { threadId: T, driverInstance: "claude", nativeSession: "s-own" }, newer));
    bindProviderTurn(newer, "prov-2");
    pendingWindow(); // the forget of p1 starts walking while both turns are open
    return { older, newer };
  }
  const turnCarries = (T: string) => [...new Set(database().prepare("SELECT c.child_ref AS ref FROM memory_lineage_carry c JOIN memory_thread_no k ON k.no=c.child_thread_no WHERE k.thread_id=? AND c.child_kind=1").all(T).map(row => String((row as { ref: string }).ref)))].sort();
  const promptShown = (T: string, turn: TurnLineage) => refsLookup(database(), [{ kind: "prefix", threadId: T, headLsn: turn.turnLsn }], CONTENT);

  it("a line no turn id names, written while the same bot has two open turns, is attached to neither (no merge of the bot's open turns)", () => {
    const T = "two-turns-unnamed";
    const { newer } = twoTurns(T);
    const before = turnCarries(T);
    const session = sessionRow(T);
    appendMessage(T, { id: "unnamed", role: "bot", kind: "activity", at: Date.now(), parentId: "u2", tool: { name: "error: provider stop is unconfirmed", ok: false } });
    expect(turnCarries(T)).toEqual(before);
    expect(promptShown(T, newer)).toEqual({ state: "shown" });
    expect(count("SELECT count(*) AS n FROM memory_deny_pending WHERE thread_id=? AND since_lsn<=?", T, String(newer.turnLsn))).toBe(0);
    expect(sessionRow(T)).toEqual(session);
  });

  // The "Saved file" card (output-publication.ts) is written after turn.completed, while the bot's turn lineage is still open, with no turn
  // id: unmarked, writerTurnFor attached it to the member's one open turn and moved that turn's session past the reply, so a later hold
  // marked the session and the next dispatch read MEMORY_CONTEXT_REVOKED or reset. Marked, it is Murage's line and advances nothing.
  for (const marked of [true, false]) it(`a "Saved file" row written after turn.completed ${marked ? "does not advance" : "unmarked would advance"} the turn's session`, () => {
    const T = `saved-file-${marked ? "marked" : "unmarked"}`;
    appendMessage(T, owner("u1"));
    const turn = openTurnLineage(database(), { threadId: T, turnId: memberTurnId("bot-a") });
    opened.push(turn);
    tx(() => writeSessionLineage(database(), { threadId: T, driverInstance: "claude", nativeSession: "s-own" }, turn));
    bindProviderTurn(turn, "prov-1");
    appendMessage(T, { id: "r1", role: "bot", kind: "text", text: "done", at: Date.now(), parentId: "u1", turnId: "prov-1" });
    const session = sessionRow(T);
    expect(session.l, "the reply advanced its own session").toBe(lsnOf(T, "r1"));
    // turn.completed has been folded; the publication finishes afterwards and announces the saved file
    const row = { id: "saved", role: "bot" as const, kind: "text" as const, text: "Saved file: report.md", artifactIds: ["a1"], at: Date.now(), parentId: "r1" };
    appendMessage(T, marked ? murageLine(row) : row);
    if (marked) expect(sessionRow(T), "the saved-file row advanced no session").toEqual(session);
    else expect(sessionRow(T).l, "the unmarked row is taken for the turn's engine output").toBe(lsnOf(T, "saved"));
  });
});
