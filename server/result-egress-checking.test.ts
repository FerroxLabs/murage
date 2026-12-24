// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// REPLY-WITHHELD-CONTRACT C1, C2, C6, R1, R10 (lanes/release103/REPLY-WITHHELD-CONTRACT.md): the result gate tells shown, withheld and
// checking apart. Only a real mark produces "Reply withheld: it used something you deleted or changed"; every unknown (a pending revoke
// window, a thread whose lineage is not ready, a line with no lineage row, an unreadable deny table, an unproven check, an exception on the
// walk) produces the checking line, and nothing of the reply reaches a bot either way. Cases S0, S3, S5, S6, S7, S9, S12, S13, S15, S26.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { doorEgress, storedRowsVerdict, botViewer } from "./bot-read.ts";
import { configureBotEgress } from "./bot-egress.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { receiptResultShown } from "./handoff-boundary.ts";
import { closeMessageDb } from "./message-db.ts";
import { denyLookup } from "./memory/deny-read.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { addTurnParents, closeTurnLineage, openTurnLineage } from "./memory/lineage-write.ts";
import { drainRevokeMarker, INLINE_REVOCATION } from "./memory/memory-revocation.ts";
import { capturedMessageVerdict, copyOriginVerdict } from "./memory/replay-lineage.ts";
import { activateBulkRevoke, commitRevoke, openBulkRevoke } from "./memory/revoke-commit.ts";
import { WritetimeFixture } from "./memory/testing/writetime-fixture.ts";
import { configureStatusRoster, outboundWords } from "./murage-status.ts";
import { configureResultEgress, releaseAskReply, releaseStoredResult, writetimeLinesShown, type ResultEgressDeps } from "./result-egress.ts";
import { WorkerText } from "./released-text.ts";
import { ROOM_REPLY_CHECKING, ROOM_REPLY_WITHHELD } from "./room-context.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const WORDS = "RBA cash rate 3.60 percent since 2026-02-18 (DELEGATED_WORDS_77)";
const WITHHELD = `[${ROOM_REPLY_WITHHELD}]`;
const CHECKING = `[${ROOM_REPLY_CHECKING}]`;
let inlineMs: number;

beforeEach(() => {
  closeMessageDb(); closeDatabase();
  removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  inlineMs = INLINE_REVOCATION.ms;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  INLINE_REVOCATION.ms = inlineMs;
  configureResultEgress(undefined); configureBotEgress(undefined); configureStatusRoster(undefined);
  closeMessageDb(); closeDatabase(); vi.restoreAllMocks();
});

/** The gate as index.ts wires it: the write-time lookup, the door and the verdict-carrying copy and capture checks. */
function world() {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const leader = store.createBot({ name: "Leader", section: "Research" }, { seedMessages: false });
  const worker = store.createBot({ name: "Researcher A", section: "Research" }, { seedMessages: false });
  const deps: ResultEgressDeps = {
    message: (thread, id) => store.messageById(thread, id), authorize: () => ({ ok: true }),
    copyOriginWithheld: copy => copyOriginVerdict(LineageAllowance.tool(), copy),
    capturedMessageWithheld: (thread, id) => capturedMessageVerdict(LineageAllowance.tool(), thread, id),
    messageSourceForgotten: () => false, messageMadeWithMemory: () => false, partitionAllowed: () => true, ownUnsharedWork: () => true,
    withheldLine: WITHHELD, checkingLine: CHECKING,
    linesShown: writetimeLinesShown(database), doorShown: doorEgress(database),
  };
  configureResultEgress(deps);
  configureStatusRoster(name => store.bots.some(bot => bot.name === name));
  /** The worker's reply, written inside its own turn, so it has a lineage row like any reply a delegated turn writes. */
  const reply = (text = WORDS, parents: Parameters<typeof addTurnParents>[1] = [], midTurn?: () => void) => {
    const turn = openTurnLineage(database(), { threadId: worker.threadId, turnId: `turn-${Math.random().toString(36).slice(2)}` });
    if (parents.length) addTurnParents(turn, parents);
    midTurn?.();
    const message = store.appendMessage(worker.threadId, { role: "bot", kind: "text", text });
    closeTurnLineage(turn);
    return message;
  };
  const release = (messageId: string, notOwnerAudience = false) => releaseStoredResult({ requestId: "owner-ask", origin: { threadId: worker.threadId, messageIds: [messageId] } },
    worker.id, leader.threadId, { fromBotId: leader.id }, notOwnerAudience, new WorkerText(WORDS), deps);
  const verdictOf = (messageId: string) => denyLookup(database(), { threadId: worker.threadId, lines: [{ messageId, author: "generated" }] }, { audience: { owner: true, scopeIds: [] } }, { ownerOwnChat: true }).get(messageId);
  return { store, leader, worker, deps, reply, release, verdictOf };
}

/** A policy bump with its marker held back, as a fresh install has it while the team it just created is talking. */
function openPendingWindow() {
  INLINE_REVOCATION.ms = 0;
  // the owner regenerated a reply in some other conversation; under 1.0.25 that opened an install-wide "checking" window, and under
  // DESIGN-REVOKE-SIMPLE-1026 P2 it opens none, so a reply written after it reads shown
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const other = store.bots.find(bot => bot.name === "Elsewhere") ?? store.createBot({ name: "Elsewhere", section: "Other" }, { seedMessages: false });
  const line = store.appendMessage(other.threadId, { role: "bot", kind: "text", text: "an earlier answer the owner regenerated" });
  commitRevoke(database(), { kind: "line", threadId: other.threadId, messageIds: [line.id], cause: "regenerate" });
}

it("S0: a fresh reply with no marks is released with its words and its copy link", () => {
  const { reply, release, worker } = world();
  const message = reply();
  const released = release(message.id);
  expect(released.kind).toBe("text");
  if (released.kind === "text") { expect(outboundWords(released.text)).toBe(WORDS); expect(released.copyOf).toEqual({ threadId: worker.threadId, messageIds: [message.id] }); }
});

it("S1 at the gate (SIMPLE P2): a reply written while another chat's revoke commits reads shown with its words and copy link, never checking", () => {
  const { reply, release, verdictOf, worker } = world();
  // the owner's action lands while the worker's turn runs (its prompt was built first); DESIGN-REVOKE-SIMPLE-1026 P2: nothing reads checking
  const message = reply(WORDS, [], openPendingWindow);
  expect(verdictOf(message.id)).toEqual({ state: "shown" });
  const released = release(message.id);
  expect(released.kind).toBe("text");
  if (released.kind === "text") { expect(outboundWords(released.text)).toBe(WORDS); expect(released.copyOf).toEqual({ threadId: worker.threadId, messageIds: [message.id] }); }
});

it("S3 (S1, SEAN-RULED :20686 (D)): forgetting the line a reply in another chat carried in withholds that line, and the derived reply stays shown", () => {
  const { store, leader, reply, release } = world();
  const source = store.appendMessage(leader.threadId, { role: "user", kind: "text", text: "my private plan" });
  // the leader's own answer to that line, in the same chat: the forget's range row covers it (TARGETS: the line and the rest of its chat)
  const leaderTurn = openTurnLineage(database(), { threadId: leader.threadId, turnId: "leader-turn" });
  const answer = store.appendMessage(leader.threadId, { role: "bot", kind: "text", text: "the plan, summarised" });
  closeTurnLineage(leaderTurn);
  const message = reply(WORDS, [{ kind: "line", threadId: leader.threadId, messageId: source.id }]);
  expect(release(message.id).kind).toBe("text");
  const leaderVerdict = () => denyLookup(database(), { threadId: leader.threadId, lines: [{ messageId: answer.id, author: "generated" }] }, { audience: null }).get(answer.id)?.state;
  expect(leaderVerdict()).toBe("shown");
  commitRevoke(database(), { kind: "line", threadId: leader.threadId, messageIds: [source.id], cause: "forget" });
  // P1: the rest of the forgotten line's own chat reads withheld for every reader, inside the request
  expect(leaderVerdict()).toBe("withheld");
  // S1: the reply derived from it through a carried prompt is not chased
  const released = release(message.id);
  expect(released.kind).toBe("text");
  if (released.kind === "text") expect(outboundWords(released.text)).toBe(WORDS);
});

it("S4 at the gate: a reply judged while the lineage certificate is not ready reads checking, and shown once it is", () => {
  const { reply, release } = world();
  const message = reply();
  const f = new WritetimeFixture(database());
  f.cert(false);
  const held = release(message.id);
  expect(held.kind).toBe("checking");
  f.cert(true);
  expect(release(message.id).kind).toBe("text");
});

it("S5: a generated row with no lineage row reads checking (never deleted-or-changed)", () => {
  const { reply, release } = world();
  reply(); // an earlier reply keeps line lineage live on this file
  const message = reply();
  // a line write whose lineage savepoint failed leaves the message with no row (lineage-write.ts lineageRow: "a write that fails leaves no row")
  expect(database().prepare("DELETE FROM memory_line_lineage WHERE message_id=?").run(message.id).changes).toBe(1);
  const released = release(message.id);
  expect(released.kind).toBe("checking");
  if (released.kind === "checking") expect(outboundWords(released.line)).toBe(CHECKING);
});

it("S6 (SIMPLE P2): a not-owner audience gets the words of a reply written while another chat's revoke commits, never the checking line", () => {
  const { reply, release } = world();
  // the owner's action lands while the worker's turn runs (its prompt was built first); P2: no window reads checking
  const message = reply(WORDS, [], openPendingWindow);
  const released = release(message.id, true);
  expect(released.kind).toBe("text");
  if (released.kind === "text") expect(outboundWords(released.text)).toBe(WORDS);
});

it("S7: a deny table the lookup cannot read makes the reply checking, not withheld", () => {
  const { reply, release } = world();
  const message = reply();
  database().exec("ALTER TABLE memory_deny_pending RENAME TO memory_deny_pending_gone");
  try {
    const released = release(message.id);
    expect(released.kind).toBe("checking");
  } finally { database().exec("ALTER TABLE memory_deny_pending_gone RENAME TO memory_deny_pending"); }
});

// the receipt gate alone (receiptResultShown); the route row, through checkDelegationRoute, is delegation-nohold.test.ts S9
// RULING 2 (MAIN, q1026-portmem r3): a bot read keeps the strict rule, so this row keeps the base's expected text (f9c2abe61a). Under
// DESIGN-REVOKE-SIMPLE-1026 P2 a revoke of another chat's line opens no window (S6), so the unproven state here is the window that still
// exists: an open bulk (a U2 seed) holds '*' until its activation.
it("S9: wait_delegation and check_delegation answer a reply written under an open revoke window with the bot-visible not-ready line (never held, NOHOLD-DELEGATION.md), and with its words once the window closes", () => {
  const { reply, release } = world();
  let bulk = 0;
  const message = reply(WORDS, [], () => {
    INLINE_REVOCATION.ms = 0;
    const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
    const other = store.bots.find(bot => bot.name === "Elsewhere") ?? store.createBot({ name: "Elsewhere", section: "Other" }, { seedMessages: false });
    const line = store.appendMessage(other.threadId, { role: "bot", kind: "text", text: "an earlier answer the owner hid" });
    bulk = openBulkRevoke(database(), "seed", false);
    commitRevoke(database(), { kind: "line", threadId: other.threadId, messageIds: [line.id], cause: "hide" }, { into: bulk });
  });
  const shown = receiptResultShown(release(message.id), { copyOf: { threadId: "t", messageIds: [message.id] } });
  expect(shown.reason).toBeUndefined();
  // 19168bfc93: a checking result answers with the bot-visible reply_not_ready line, never the internal placeholder
  expect(outboundWords(shown.result)).toBe("That reply isn't ready to share yet. Ask again in a minute.");
  expect(outboundWords(shown.result)).not.toContain(WORDS);
  activateBulkRevoke(database(), bulk);
  drainRevokeMarker(database());
  expect(outboundWords(receiptResultShown(release(message.id), {}).result)).toBe(WORDS);
});

it("S12: a walked row left flagged withheldFromBots \"checking\" on disk is judged live (no note, R2): shown when clean; one flagged true reads withheld", () => {
  const { store, worker, reply, release } = world();
  const message = reply();
  store.patchMessage(worker.threadId, message.id, { withheldFromBots: "checking" });
  expect(release(message.id).kind).toBe("text");
  store.patchMessage(worker.threadId, message.id, { withheldFromBots: true });
  expect(release(message.id).kind).toBe("withheld");
});

it("S13 (SIMPLE P2): the reader door answers shown, shown again for a reply written while another chat's revoke commits, and withheld on a mark", () => {
  const { leader, worker, reply } = world();
  const message = reply();
  const door = doorEgress(database);
  expect(door(leader.id, worker.threadId, [message.id], false)).toBe("shown");
  expect(storedRowsVerdict(database(), botViewer(leader.id), worker.threadId, [message.id], { audience: { owner: true, scopeIds: [] }, ownerOwnChat: true })).toBe("shown");
  // the owner's action lands while the worker's turn runs (its prompt was built first); P2: no window reads checking
  const later = reply(WORDS, [], openPendingWindow);
  expect(door(leader.id, worker.threadId, [later.id], false)).toBe("shown");
  // a real mark (the reply itself revoked, say regenerated) reads withheld inside the request (P1), and still after a drain; the owner's note alone is never the door's judge (rule 15b)
  commitRevoke(database(), { kind: "line", threadId: worker.threadId, messageIds: [message.id], cause: "regenerate" });
  expect(door(leader.id, worker.threadId, [message.id], false)).toBe("withheld");
  drainRevokeMarker(database());
  expect(door(leader.id, worker.threadId, [message.id], false)).toBe("withheld");
});

it("S15 (SIMPLE P2): an ask inside a live turn gets the words of a reply written while another chat's revoke commits, never checking or withheld", () => {
  const { leader, worker, reply, deps } = world();
  // the owner's action lands while the worker's turn runs (its prompt was built first); P2: no window reads checking
  const message = reply(WORDS, [], openPendingWindow);
  const answer = releaseAskReply({ requestId: "owner-ask", origin: { threadId: worker.threadId, messageIds: [message.id] } }, worker.id, leader.threadId, { fromBotId: leader.id }, false, new WorkerText(WORDS), deps);
  expect(answer).toMatchObject({ ok: true });
  if (answer.ok) { expect(answer).not.toMatchObject({ withheld: true }); expect(outboundWords(answer.text)).toBe(WORDS); }
});

it("S26: an exception inside the walk reads checking; a copy that cycles back to itself reads withheld", () => {
  const { store, leader, worker, reply, deps } = world();
  const message = reply();
  const throwing: ResultEgressDeps = { ...deps, capturedMessageWithheld: () => { throw new Error("lookup failed"); } };
  const errored = releaseStoredResult({ requestId: "owner-ask", origin: { threadId: worker.threadId, messageIds: [message.id] } }, worker.id, leader.threadId, { fromBotId: leader.id }, false, new WorkerText(WORDS), throwing);
  expect(errored.kind).toBe("checking");
  // a read that throws inside the walk itself is an unknown too, and the owner's own conversation still keeps the words (C3)
  const unreadable: ResultEgressDeps = { ...deps, message: () => { throw new Error("read failed"); } };
  const walkFailed = releaseStoredResult({ requestId: "owner-ask", origin: { threadId: worker.threadId, messageIds: [message.id] } }, worker.id, leader.threadId, { fromBotId: leader.id }, false, new WorkerText(WORDS), unreadable);
  expect(walkFailed.kind).toBe("checking");
  expect(walkFailed.kind === "checking" && walkFailed.held ? outboundWords(walkFailed.held.text) : "").toContain(WORDS);
  const copy = store.appendMessage(leader.threadId, { role: "bot", kind: "text", text: WORDS, copyOf: { threadId: worker.threadId, messageIds: [message.id] } });
  store.patchMessage(worker.threadId, message.id, { copyOf: { threadId: leader.threadId, messageIds: [copy.id] } });
  const cycled = releaseStoredResult({ requestId: "owner-ask", origin: { threadId: leader.threadId, messageIds: [copy.id] } }, worker.id, leader.threadId, { fromBotId: leader.id }, false, new WorkerText(WORDS), deps);
  expect(cycled.kind).toBe("withheld");
});
