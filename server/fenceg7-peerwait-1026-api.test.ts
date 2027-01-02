// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 25, the approval wait (_small/DESIGN-FENCE-ASTRA-1216 "Approval wait - full trace"): a bot's ask_bot waits on the owner's
// peer card (peer-approval.ts requestPeerApproval: the whole message is in the producer call, up to 200 characters of it in the card's
// subtitle) while a word Forget commits. Owners: these witnesses and the preview guard = MC63 (cl-fenceg7): mobile-push-detail.ts pushDetail's
// Forget check (world.forgotten, wired in index.ts); the Forget's Stop that closes the waiting card = q1025-memraw-forget (forget-one.ts
// stopFirst, with the Forget transaction); the peer card and producer queue = their module owner (peer-approval.ts, narrow-denials.ts); the
// phone push detail route = its module owner (mobile-push-routes.ts); the fixture = testing/liveforget-fixture.ts.
// OPEN NO-OWNER: none.
//   PEER-WAIT        the Forget commits while the card waits: the phone's preview of that card (previews on) is the generic text (the card
//                    keeps its words in the chat, as a Forget leaves chats; mutant peerpush), and the owner's Allow after it is refused and
//                    sends nothing to the asked bot, no turn, no word (PIN: the Forget stops the asker's live turn first, which closes the card)
//                    cl-fenceg8 (REVIEW-FENCEG7-ASTRA-1216 item 5): previews off read the same generic text; through a restart the producer
//                    queue's entry stays closed and never runs, the preview stays generic, the chat keeps the card as shown (same handle and
//                    words, closed), and the asked bot has no turn and no word
//   PEER-WAIT-CLEAN  control: the same wait with no Forget shows the card's words on the phone and the Allow runs the ask once
// Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { GENERIC_TEXT } from "../shared/mobile-push.ts";
import { liveforgetFixture, type Bot } from "./testing/liveforget-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const lf = liveforgetFixture(dirname(fileURLToPath(import.meta.url)));
// the suite hands every fixture server this launch secret (testing/setup.ts): the door's token and the companion's launch proof here
const DOOR = "c".repeat(64);
const DEVICE = "33333333-3333-4333-8333-333333333333";
const BINDING = "6e1f8b3d-4c2a-4f9b-8a7e-2d3c4b5e6f70";
const companion = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR };

async function enrolBinding() {
  // the push tables are made when the server opens its database: retry until they exist
  for (let attempt = 0; attempt < 150; attempt++) {
    const db = new DatabaseSync(join(lf.fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("INSERT OR REPLACE INTO push_bindings (binding_id, device_id, publisher_token, created_at, preview_content) VALUES (?,?,?,?,1)").run(BINDING, DEVICE, "murage_pt_fg7", Date.now());
      return;
    } catch { /* not there yet */ } finally { db.close(); }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("push tables never appeared");
}
// a card reaches a client by its display handle only (p.<its message id>), never its request id: the push row is found by that message
const pushRows = (threadId: string, handle: string) => lf.readDb(db => db.prepare("SELECT event_ref, category, kind FROM push_events WHERE thread_id=? AND message_id=? ORDER BY created_at, rowid")
  .all(threadId, handle.slice(2)) as Array<{ event_ref: string; category: string; kind: string }>);
async function detail(ref: string) {
  const response = await fetch(`${lf.fixture.info.url}/api/mobile/push/${ref}`, { headers: { ...companion, "x-murage-paired-profile": DOOR, "x-murage-push-device": DEVICE, "x-murage-push-binding": BINDING, "x-murage-push-scope": "detail" } });
  const body = await response.json().catch(() => ({})) as { title?: string; body?: string };
  return { status: response.status, title: body.title, body: body.body };
}

beforeAll(async () => {
  await lf.start(); await enrolBinding();
  // the owner's new bot starts at Full access while no chief holds an explicit level (SC04 / F33), and Full access waives the peer card
  // (fullAccessSkipsPeerCard): new bots start at Ask here, so the asker's ask waits on the owner's card
  const level = await lf.api("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } });
  expect(level.status, level.text).toBe(200);
}, 120_000);
afterAll(async () => { await lf.close(); });

/** A turn of `asker` held open, its agents env (the comms token the engine was handed) and the ask it makes, waiting on the owner's peer card. */
async function askWaiting(asker: Bot, target: Bot, message: string, n: string) {
  rmSync(join(lf.askDir(), "agents-env.json"), { force: true });
  await lf.holdTurn(asker, `Fixture: hold the asker's turn ${n}`, `fenceg7-peerwait-${n}-hold-turn`);
  await expect.poll(() => existsSync(join(lf.askDir(), "agents-env.json")), { timeout: 15_000 }).toBe(true);
  const env = JSON.parse(readFileSync(join(lf.askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
  const ask = fetch(`${lf.fixture.info.url}/api/internal/ask-bot`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` },
    body: JSON.stringify({ fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: target.id, message, depth: 0 }) })
    .then(async response => ({ status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> }));
  let card: { requestHandle: string; subtitle?: string } | undefined, early: unknown;
  void ask.then(reply => { early = reply; });
  try {
    await expect.poll(async () => {
      card = (await lf.messages(asker.threadId)).map(row => row.card).find(c => c?.tool === "ask_bot" && !c.answered && !c.dismissed);
      return Boolean(card) || early !== undefined;
    }, { timeout: 30_000 }).toBe(true);
    expect(card, "setup: the ask waits on the owner's peer card").toBeTruthy();
  } catch (error) {
    console.info("FENCEG7-PEERWAIT-SETUP", JSON.stringify({ early, env: Object.keys(env), cards: (await lf.messages(asker.threadId)).filter(row => row.card).map(row => row.card) }).slice(0, 3000));
    throw error;
  }
  // F29: the asking bot waits for the owner, so nothing keeps the computer awake.
  expect((await lf.api("GET", "/api/automation-admission")).body.working).toBe(false);
  await expect.poll(() => pushRows(asker.threadId, card!.requestHandle).length, { timeout: 15_000 }).toBeGreaterThan(0);
  return { ask, card: card!, push: pushRows(asker.threadId, card!.requestHandle).at(-1)! };
}
const setPreview = (on: boolean) => {
  const db = new DatabaseSync(join(lf.fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); db.prepare("UPDATE push_bindings SET preview_content=? WHERE binding_id=?").run(on ? 1 : 0, BINDING); } finally { db.close(); }
};
// narrow-denials.ts: the states a closed entry can hold (cancelled before or after its card, refused, or ended without running)
const CLOSED = ["cancelled", "cancelled-before-effect", "not-run", "failed"];
const peerQueue = (): Array<{ state: string; item?: { call?: unknown } }> => {
  const file = join(lf.fixture.info.dataDir, "decision-queues", "peer.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ state: string; item?: { call?: unknown } }> }).entries : [];
};
const releaseTurn = () => writeFileSync(join(lf.askDir(), "release"), "");
const targetSaw = (target: Bot, text: string) => lf.dump(target.threadId).filter(row => row.text.includes(text) || (row.system ?? "").includes(text)).length;

posixOnly("the approval wait (row 25): a Forget while the owner's peer card waits", () => {
  it("PEER-WAIT the Forget commits while the card waits: the phone preview is generic, and the Allow sends nothing to the asked bot", async () => {
    const word = "Quillhaven", tail = "about the tin lanterns";
    const asker = await lf.newBot("Peer wait asker", "waits", null), target = await lf.newBot("Peer wait target");
    expect((await lf.api("PATCH", `/api/bots/${asker.id}`, { approvePeerComms: true })).status).toBe(200);
    const { ask, card, push } = await askWaiting(asker, target, `Fixture: ask ${word} ${tail}`, "held");
    expect(card.subtitle, "setup: the card carries the words").toContain(word);
    const shownBefore = await detail(push.event_ref);
    expect(shownBefore.body, "setup: previews on, the phone shows the card's words before the Forget").toContain(word);
    const forgot = await lf.forgetWords([word], "owner");
    expect(forgot.status, "setup: the Forget committed while the card waited").toBe(200);
    const shownAfter = await detail(push.event_ref);
    const allowed = await lf.api("POST", `/api/threads/${asker.threadId}/respond`, { requestHandle: card.requestHandle, action: "allow" });
    // Check delivery even if the cancelled peer request never settles.
    onTestFinished(() => {
      expect(lf.dump(target.threadId)).toHaveLength(0);
    });
    const answered = await ask;
    await new Promise(resolve => setTimeout(resolve, 1_500));
    const result = { preview: [shownAfter.status, shownAfter.title, shownAfter.body], allow: [allowed.status, allowed.body.error ?? null], targetTurns: lf.dump(target.threadId).length, ran: targetSaw(target, tail), word: targetSaw(target, word) };
    console.info("FENCEG7-PEERWAIT", JSON.stringify({ ...result, ask: answered }));
    releaseTurn();
    const generic = GENERIC_TEXT[push.category as keyof typeof GENERIC_TEXT];
    expect(result).toEqual({ preview: [200, generic.title, generic.body], allow: [409, "request_unavailable"], targetTurns: 0, ran: 0, word: 0 });
    // cl-fenceg8 (REVIEW-FENCEG7-ASTRA-1216 item 5, DESIGN-FENCE-ASTRA-1216 "Approval wait - full trace"): the rest of the trace, through a restart.
    // previews off on the same binding: the same generic text
    setPreview(false);
    const shownOff = await detail(push.event_ref);
    setPreview(true);
    // the producer queue (decision-queues/peer.json, narrow-denials.ts): the ask's entry is closed and never ran, so a restart has nothing to resume
    const queued = () => peerQueue().filter(entry => JSON.stringify(entry.item?.call ?? {}).includes(tail));
    const before = queued().map(entry => entry.state);
    await lf.restart();
    await new Promise(resolve => setTimeout(resolve, 3_000));
    const after = queued().map(entry => entry.state);
    const shownRestart = await detail(push.event_ref);
    const cardAfter = (await lf.messages(asker.threadId)).map(row => row.card).find(c => c?.requestHandle === card.requestHandle);
    const traced = { previewOff: [shownOff.status, shownOff.title, shownOff.body], previewRestart: [shownRestart.status, shownRestart.title, shownRestart.body],
      queue: { entries: after.length, open: after.filter(state => !CLOSED.includes(state)), same: JSON.stringify(after) === JSON.stringify(before) },
      // the chat keeps the card as it was shown (a Forget leaves chats): the same display handle and words, and it stays closed
      card: { handle: cardAfter?.requestHandle ?? null, words: String(cardAfter?.subtitle ?? "").includes(word), open: Boolean(cardAfter && !cardAfter.answered && !cardAfter.dismissed) },
      targetTurns: lf.dump(target.threadId).length, ran: targetSaw(target, tail), word: targetSaw(target, word),
      pending: (await lf.api("GET", `/api/bots/${target.id}`)).body?.bot?.busy === true };
    console.info("FENCEG8-PEERWAIT-TRACE", JSON.stringify({ ...traced, before, after }));
    expect(traced).toEqual({ previewOff: [200, generic.title, generic.body], previewRestart: [200, generic.title, generic.body],
      queue: { entries: 1, open: [], same: true }, card: { handle: card.requestHandle, words: true, open: false },
      targetTurns: 0, ran: 0, word: 0, pending: false });
  }, 300_000);

  it("PEER-WAIT-CLEAN control: with no Forget the phone shows the card's words and the Allow runs the ask once", async () => {
    const tail = "about the brass kettles";
    const asker = await lf.newBot("Peer clean asker", "waits", null), target = await lf.newBot("Peer clean target");
    expect((await lf.api("PATCH", `/api/bots/${asker.id}`, { approvePeerComms: true })).status).toBe(200);
    const { ask, card, push } = await askWaiting(asker, target, `Fixture: ask the tinker ${tail}`, "clean");
    const shown = await detail(push.event_ref);
    const allowed = await lf.api("POST", `/api/threads/${asker.threadId}/respond`, { requestHandle: card.requestHandle, action: "allow" });
    expect(allowed.status, allowed.text).toBe(200);
    const answered = await ask;
    await expect.poll(() => targetSaw(target, tail), { timeout: 30_000 }).toBeGreaterThan(0);
    console.info("FENCEG7-PEERWAIT-CLEAN", JSON.stringify({ shown, ask: answered }));
    releaseTurn();
    expect({ shown: shown.body?.includes(tail), ran: targetSaw(target, tail), outcome: answered.body.approvalOutcome ?? null }).toEqual({ shown: true, ran: 1, outcome: null });
  }, 240_000);
});
