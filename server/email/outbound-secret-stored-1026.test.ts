// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (a fake password-shaped value and fake addresses)
//
// H53c Q2 stored rows (MAIN-RULING :35078, DESIGN-ROUTINEAUD-1026 A4/Q3): a send row stored before 1.0.26 (or across a crash) whose text holds a
// secret-shaped value, and that the owner's own direct turn did not make, never reaches Flux at any of the three call sites, whoever presses
// Send: dispatch (a card the owner sends), approve (a Flux hold the owner sends) and retry (approved_unsent). It ends withdrawn and is not
// retried. Entry point: EmailSendService.ownerSend, the owner's card Send (the card route and the decision answer both call it).
//   ST1 dispatch: a card waiting on the owner, Send: withdrawn, no POST .../messages. Control: the same card with clean text is sent.
//   ST2 approve: a Flux hold, Send: the hold is withdrawn at Flux (#23), no #21 approve.
//   ST3 retry: an approved_unsent hold, Send: no #32 retry, the hold is withdrawn.
//   ST4 the owner's own direct turn made the row: its Send goes (approve is called), never withdrawn for the value. ST5/ST6: its resend and edit go too.
//   ST8/ST9 (MAIN-RULING :35374 HELDFLAG): the owner's own held mail shows no flag while held; Send and it goes: one flag; Don't send: none.
//   ST10 (Astra r9 NOTE, :35374 "once"): a reconcile read and the sent event that both settle the same mail give one flag.
//   ST11/ST12 (H53d guard): an automatic allow on a held PDF card withdraws it; the owner's own press sends it.
//   ST13 (H53d guard is narrow): an automatic allow still sends a held card with no unread file and a PDF card this rule did not hold.
//   ST14/ST15 (H53d G5): the held PDF's card unanswered for 72 h ends expired; Don't send ends declined; nothing reaches Flux.
//   ST16 (H53d G6): the owner's own marked mail with notes.txt holding the value, in doubt, owner Send again: the replacement goes with the file, mark kept.
//   ST17 (H53d G9): rows stored before the change (clean text, notes.txt holding the value; a routine's card and the owner's own unmarked one): the
//        owner's Send sends each with the file, as before the change (the stored-row check reads the text only, design 2.2 / Parked 2).
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import { createMemoryEmailSecrets } from "../testing/email-store-fixture.ts";
import { legacyEmailDecisionFixture } from "./testing/legacy-decision-fixture.ts";
import { FluxEmailClient } from "./flux-email-client.ts";
import { emailCredentialProvider } from "./email-secrets.ts";
import { EmailStore, type SendRow } from "./email-store.ts";
import { emailGeneration } from "./email-turns.ts";
import { draftParts, EmailSendService, HOLD_LIFETIME_MS } from "./send-service.ts";
import { payloadHash, type EmailDraft } from "./canonical.ts";
import { FakeFlux, type FakeReply } from "../testing/fake-flux-email.ts";
import * as decision from "../decision/index.ts";

const INBOX = "ibx_1";
// a secret-shaped value the shared redactor masks (shared/redact.ts), never a real credential
const SECRET = ["pass" + "word", "fixture-pass-7"].join(": ");
let clock = 0;
let fake: FakeFlux;
let store: EmailStore;
let service: EmailSendService;
let generation = "";
/** the turn that made the row is the owner's own, and still live (index.ts notDirect: no peer source, wake or routine ceiling) */
let ownerTurnLive = false;
/** MAIN-RULING :35374: the owner's flags the service told (index.ts appends each to the owner's chat). */
let ownerFlags = 0;

/** ownerTurn false: the row's turn was not the owner's own (a routine, a peer, a 1.0.25 row): notDirect answers true, as index.ts does. */
async function setup(ownerTurn: boolean) {
  // the owner's own turn at its level (no ask card): the row is made and decided under it, as a live owner order is
  const authority = await legacyEmailDecisionFixture(ownerTurn ? { level: "unlimited" } : {});
  generation = authority.identity!.generation; ownerTurnLive = ownerTurn;
  clock = 1_800_000_000_000; ownerFlags = 0;
  fake = new FakeFlux();
  store = new EmailStore(new DatabaseSync(":memory:"));
  const secrets = createMemoryEmailSecrets();
  secrets.setOwner({ token: "owner-token", keyId: "key_owner" });
  secrets.setBotKey("b1", { token: "bot-token", keyId: "key_b1" });
  const client = new FluxEmailClient({ fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test", credentials: emailCredentialProvider(secrets, () => null), timeoutMs: 100 });
  let n = 0;
  service = new EmailSendService({ botLevel: () => "auto", store, client, authorityFor: () => authority, coldAuthority: (_botId, _threadId, _sendId, run) => run(authority), installId: "inst", now: () => clock, newId: () => `send-${++n}`, notDirect: () => !ownerTurnLive, onOwnerSecret: () => { ownerFlags++; } });
  store.insertBinding({ botId: "b1", inboxId: INBOX, address: "juniper@murage.email", username: "juniper", displayName: "Juniper", emailKeyRef: "key_b1", fluxAccountId: null, state: "active", step: null, opId: null, opStartedAt: null, policy: "auto", failure: null, updatedAt: clock });
  store.addTrusted("b1", "new@x.test", "allow", "owner", clock); // Murage clears it, Flux holds it
}

const draft = (text: string): EmailDraft => ({ kind: "send", to: ["new@x.test"], cc: [], subject: "Thursday", text, attachments: [], replyTo: null });
const submit = async (text: string) => (await service.submit({ botId: "b1", generation: emailGeneration(generation), threadId: "t1", draft: draft(text) })) as { status: string; row?: SendRow };
const held = (heldId: string): FakeReply => ({ status: 202, body: { status: "pending_approval", held_id: heldId, approval: { id: "apr_1", held_ids: [heldId], state: "pending" } } });
const heldItem = (text: string) => ({ id: "hld_1", state: "held", client_reference: "send-1", to: ["new@x.test"], cc: [], subject: "Thursday", text, attachments: [] });
const approval = (text: string): FakeReply => ({ status: 200, body: { id: "apr_1", state: "pending", held_ids: ["hld_1"], held: [heldItem(text)] } });
const row = (id: string): SendRow => store.getSend(id)!;
const send = (id: string) => service.ownerSend(id, row(id).revision);
/** A row as 1.0.25 stored it: no 1.0.26 check ran when it was made. */
function storedCard(text: string, state: SendRow["state"], patch: Partial<SendRow> = {}, made: EmailDraft = draft(text)) {
  const base: SendRow = {
    sendId: "send-1", botId: "b1", generation: 1, threadId: "t1", inboxId: INBOX, kind: "send", replyMessageId: null, payloadHash: payloadHash(made),
    summary: { to: ["new@x.test"], cc: [], subject: "Thursday", textLength: text.length, attachments: [], replySource: null },
    idemSuffix: 1, state, code: null, why: "origin_other", stopRequested: false, ownerSent: false, replaces: null, receipt: null, revision: 1, attempts: [], heldIds: [], approvalId: null,
    messageId: null, reconcileStep: 0, dueAt: null, createdAt: clock, updatedAt: clock, dispatchedAt: null, settledAt: null, deliveryNote: null, ...patch,
  };
  store.insertSend(base);
  store.putPayload(base.sendId, draftParts(made));
}

beforeEach(async () => { await setup(false); });

it("ST1 dispatch: a card from a routine turn holding a secret-shaped value, owner Send: withdrawn, nothing reaches Flux; a clean card is sent", async () => {
  fake.on("POST", /\/messages$/, { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_1" } });
  storedCard(`The door code: ${SECRET}`, "awaiting_owner");
  await send("send-1");
  expect({ state: row("send-1").state, code: row("send-1").code, flux: fake.calls("POST", /\/messages$/).length }).toEqual({ state: "withdrawn", code: "secret_shaped", flux: 0 });
  // control: the same card with clean text goes (the refusal is the value, not the card)
  await setup(false);
  fake.on("POST", /\/messages$/, { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_1" } });
  storedCard("Hi Jane", "awaiting_owner");
  await send("send-1");
  expect({ state: row("send-1").state, flux: fake.calls("POST", /\/messages$/).length }).toEqual({ state: "sent", flux: 1 });
});

it("ST2 approve: a Flux hold holding a secret-shaped value, owner Send: withdrawn at Flux, never approved", async () => {
  storedCard(`The door code: ${SECRET}`, "held", { heldIds: ["hld_1"], approvalId: "apr_1" });
  fake.on("GET", /\/approvals\/apr_1$/, approval(`The door code: ${SECRET}`))
    .on("POST", /approve$/, { status: 200, body: { sends: [{ held_id: "hld_1", status: "sent", message_id: "msg_2" }] } })
    .on("DELETE", /\/held\/hld_1$/, { status: 200, body: { id: "hld_1", state: "withdrawn" } });
  await send("send-1");
  expect({ state: row("send-1").state, code: row("send-1").code, approve: fake.calls("POST", /approve$/).length, withdraw: fake.calls("DELETE", /\/held\/hld_1$/).length })
    .toEqual({ state: "withdrawn", code: "secret_shaped", approve: 0, withdraw: 1 });
});

it("ST3 retry: an approved_unsent hold holding a secret-shaped value, owner Send: no #32 retry, the hold is withdrawn", async () => {
  storedCard(`The door code: ${SECRET}`, "approved_unsent", { heldIds: ["hld_1"], approvalId: "apr_1", code: "burst", ownerSent: true });
  fake.on("POST", /\/held\/hld_1\/send$/, { status: 200, body: { status: "sent", message_id: "msg_3" } })
    .on("DELETE", /\/held\/hld_1$/, { status: 200, body: { id: "hld_1", state: "withdrawn" } });
  await send("send-1");
  expect({ state: row("send-1").state, code: row("send-1").code, retry: fake.calls("POST", /\/held\/hld_1\/send$/).length })
    .toEqual({ state: "withdrawn", code: "secret_shaped", retry: 0 });
});

it("ST4 the owner's own direct turn made the hold: its Send goes (Sean 12-09 owner send must go)", async () => {
  await setup(true);
  fake.on("POST", /\/messages$/, held("hld_1"));
  expect((await submit(`The door code: ${SECRET}`)).row).toMatchObject({ state: "held" });
  ownerTurnLive = false; // the owner's turn is over when they press Send on the card
  fake.on("GET", /\/approvals\/apr_1$/, approval(`The door code: ${SECRET}`))
    .on("POST", /approve$/, { status: 200, body: { sends: [{ held_id: "hld_1", status: "sent", message_id: "msg_2" }] } });
  await send("send-1");
  expect({ state: row("send-1").state, approve: fake.calls("POST", /approve$/).length }).toEqual({ state: "sent", approve: 1 });
});

const sentOk: FakeReply = { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_1" } };
const ownerMarked = (state: SendRow["state"]) => storedCard(`The door code: ${SECRET}`, state, {
  sendId: "stored-1", summary: { to: ["new@x.test"], cc: [], subject: "Thursday", textLength: 1, attachments: [], replySource: null, ownerSecret: true } });

it("ST5 the owner's own uncertain mail, owner Send (a resend): the replacement goes", async () => {
  fake.on("POST", /\/messages$/, sentOk);
  ownerMarked("unknown_expired");
  await send("stored-1");
  expect({ state: row("send-1")?.state, flux: fake.calls("POST", /\/messages$/).length }).toEqual({ state: "sent", flux: 1 });
});

it("ST6 the owner's own card, owner Edit then Send: the edited mail goes", async () => {
  fake.on("POST", /\/messages$/, sentOk);
  ownerMarked("awaiting_owner");
  expect((await service.edit("stored-1", row("stored-1").revision, draft(`The door code (fixed): ${SECRET}`))).status).toBe("done");
  await send("send-1");
  expect({ state: row("send-1").state, flux: fake.calls("POST", /\/messages$/).length }).toEqual({ state: "sent", flux: 1 });
});

it("ST7 a linked owner's channel message (a channel origin for this check, MAIN-RULING :35078): its secret-shaped hold ends withdrawn on Send", async () => {
  await setup(true);
  // the same live owner turn, started by the linked owner's channel message instead of the owner typing on the desktop
  decision.installProvenanceReader({
    turnGenerationFor: (thread: string) => thread === "t1" ? generation : undefined,
    provenance: () => ({ generation, botId: "b1", threadId: "t1", principal: "owner", roomOwnerOnly: true, at: 1, initiator: { k: "owner-channel-dm" } }),
    live: (thread: string) => thread === "t1" ? { botId: "b1", turnId: "fixture-turn", providerInstanceId: "fixture", principal: "owner", owner: true, level: "unlimited" } : undefined,
  } as never);
  fake.on("POST", /\/messages$/, held("hld_1"));
  await submit(`The door code: ${SECRET}`);
  ownerTurnLive = false;
  fake.on("GET", /\/approvals\/apr_1$/, approval(`The door code: ${SECRET}`))
    .on("POST", /approve$/, { status: 200, body: { sends: [{ held_id: "hld_1", status: "sent", message_id: "msg_2" }] } })
    .on("DELETE", /\/held\/hld_1$/, { status: 200, body: { id: "hld_1", state: "withdrawn" } });
  await send("send-1");
  expect({ state: row("send-1").state, flux: fake.calls("POST", /\/messages$/).length, approve: fake.calls("POST", /approve$/).length }).toEqual({ state: "withdrawn", flux: 0, approve: 0 });
});

it("ST8 the owner's own held mail with a secret-shaped value: no flag while held; the owner presses Send, it goes: one flag", async () => {
  await setup(true);
  fake.on("POST", /\/messages$/, held("hld_1"));
  expect((await submit(`The door code: ${SECRET}`)).row, "setup: the owner's held mail carries the owner mark").toMatchObject({ state: "held", summary: { ownerSecret: true } });
  expect(ownerFlags, "a held mail flagged as gone").toBe(0);
  ownerTurnLive = false;
  fake.on("GET", /\/approvals\/apr_1$/, approval(`The door code: ${SECRET}`))
    .on("POST", /approve$/, { status: 200, body: { sends: [{ held_id: "hld_1", status: "sent", message_id: "msg_2" }] } });
  await send("send-1");
  expect(row("send-1").state, "setup: the Send went").toBe("sent");
  expect(ownerFlags, "the owner sees no flag (or two) once the held mail went").toBe(1);
});

it("ST9 the owner's own held mail with a secret-shaped value: the owner presses Don't send: no flag", async () => {
  await setup(true);
  fake.on("POST", /\/messages$/, held("hld_1"));
  await submit(`The door code: ${SECRET}`);
  ownerTurnLive = false;
  fake.on("DELETE", /\/held\/hld_1$/, { status: 200, body: { id: "hld_1", state: "withdrawn" } });
  await service.dontSend("send-1", row("send-1").revision);
  expect(["declined", "withdrawn"].includes(row("send-1").state), "setup: the mail did not go").toBe(true);
  expect(ownerFlags, "a mail that never went flagged as gone").toBe(0);
});

it("ST10 (Astra r9 NOTE) the owner's mail in doubt: the sent event lands while the reconcile read is out: one flag, not two", async () => {
  await setup(true);
  storedCard(`The door code: ${SECRET}`, "unknown", { why: "owner_send", summary: { to: ["new@x.test"], cc: [], subject: "Thursday", textLength: 1, attachments: [], replySource: null, ownerSecret: true } });
  // the reconcile read (#11) is answered only after Flux's own sent event (#28) has settled the row: the same mail, told twice
  fake.on("GET", /\/inboxes\/ibx_1\/messages$/, () => {
    service.applyEvent({ id: "eev_1", type: "email.message.sent", inbox_id: INBOX, data: { client_reference: "send-1", message_id: "msg_1" } });
    return { status: 200, body: { data: [{ id: "msg_1", client_reference: "send-1" }], has_more: false } };
  });
  await service.reconcile(row("send-1"));
  expect(row("send-1").state, "setup: the mail is sent").toBe("sent");
  expect(ownerFlags, "the owner sees the same sent mail flagged twice").toBe(1);
});

// H53d owner-answer guard (DESIGN-H53C-ATTACH-1026 2.2, W13 at the service; the booted level-change leg is not built here): a non-owner email
// held for a file that cannot be read here (why waiting_ask, a PDF) waits on its card. An automatic allow delivered through the decision queue
// (what a level raise to No limits answers on an open card, implementation.ts onLevelChange) is not the owner's press: the row ends withdrawn
// (secret_shaped) and nothing reaches Flux. The owner's own press (answerSendApproval, the card action's only entry, cards.ts) sends it.
const PDF = new TextEncoder().encode("%PDF-1.4\n% fixture\n%%EOF\n");
const pdfDraft = (): EmailDraft => ({ ...draft("The report is attached."), attachments: [{ name: "report.pdf", contentType: "application/pdf", bytes: PDF }] });
async function heldPdf() {
  await setup(false);
  const made = await service.submit({ botId: "b1", generation: emailGeneration(generation), threadId: "t1", draft: pdfDraft(), holdForOwner: true }) as { status: string; row?: SendRow };
  expect({ state: made.row?.state, why: made.row?.why, card: !!service.approvalQueue().pendingApproval("send-1") }, "setup: the PDF waits on the owner's card").toEqual({ state: "awaiting_owner", why: "waiting_ask", card: true });
  fake.on("POST", /\/messages$/, { status: 200, body: { status: "sent", message_id: "msg_1" } });
}

it("ST11 (H53d W13) an automatic allow on the held PDF's open card withdraws it; nothing reaches Flux", async () => {
  await heldPdf();
  await service.approvalQueue().answer(service.approvalQueue().pendingApproval("send-1")!.approvalId, { behavior: "allow" }).catch(() => undefined);
  expect({ flux: fake.calls("POST", /\/messages$/).length, state: row("send-1").state, code: row("send-1").code }, "a file nobody could check left on an automatic allow").toEqual({ flux: 0, state: "withdrawn", code: "secret_shaped" });
});

it("ST12 (H53d G4) the owner's own Send on the held PDF's card sends it with the file", async () => {
  await heldPdf();
  await service.answerSendApproval("send-1", "allow");
  expect({ flux: fake.calls("POST", /\/messages$/).length, state: row("send-1").state }, "the owner's own press did not send the held file").toEqual({ flux: 1, state: "sent" });
});

it("ST13 (H53d G4) the guard is narrow: an automatic allow still sends a held card with no unread file, and a PDF card this rule did not hold", async () => {
  await setup(false);
  await service.submit({ botId: "b1", generation: emailGeneration(generation), threadId: "t1", draft: draft("A clean held note."), holdForOwner: true });
  expect(row("send-1"), "setup: the clean mail waits on its card").toMatchObject({ state: "awaiting_owner", why: "waiting_ask" });
  fake.always("POST", /\/messages$/, { status: 200, body: { status: "sent", message_id: "msg_1" } });
  await service.approvalQueue().answer(service.approvalQueue().pendingApproval("send-1")!.approvalId, { behavior: "allow" }).catch(() => undefined);
  await service.submit({ botId: "b1", generation: emailGeneration(generation), threadId: "t1", draft: pdfDraft() });
  expect(row("send-2"), "setup: the PDF waits on the attachment card, not this rule's hold").toMatchObject({ state: "awaiting_owner", why: "waiting_attachment" });
  await service.approvalQueue().answer(service.approvalQueue().pendingApproval("send-2")!.approvalId, { behavior: "allow" }).catch(() => undefined);
  expect({ clean: row("send-1").state, pdf: row("send-2").state, flux: fake.calls("POST", /\/messages$/).length }, "an automatic allow withdrew a card the attachment rule did not hold").toEqual({ clean: "sent", pdf: "sent", flux: 2 });
});

it("ST14 (H53d G5) the held PDF's card not answered for 72 h ends expired; nothing reaches Flux", async () => {
  await heldPdf();
  clock += HOLD_LIFETIME_MS - 1; service.expire();
  expect(row("send-1").state, "setup: still waiting before 72 h").toBe("awaiting_owner");
  clock += 2; service.expire();
  expect({ state: row("send-1").state, flux: fake.calls("POST", /\/messages$/).length }, "the unanswered held file did not end expired").toEqual({ state: "expired", flux: 0 });
});

it("ST15 (H53d G5) Don't send on the held PDF's card ends declined; nothing reaches Flux", async () => {
  await heldPdf();
  await service.answerSendApproval("send-1", "deny");
  expect({ state: row("send-1").state, flux: fake.calls("POST", /\/messages$/).length }, "Don't send did not decline the held file").toEqual({ state: "declined", flux: 0 });
});

const NOTES = new TextEncoder().encode(`door\nThe door code: ${SECRET}\nThe gate opens at nine.\n`);
const NOTES_SHA = createHash("sha256").update(NOTES).digest("hex");
const notesDraft = (): EmailDraft => ({ ...draft("The notes are attached."), attachments: [{ name: "notes.txt", contentType: "text/plain", bytes: NOTES }] });
/** A row stored before the H53d change (no attachment check ran when it was made): clean subject and body, notes.txt holding the value. */
function storedWithNotes(sendId: string, state: SendRow["state"], patch: Partial<SendRow> = {}) {
  const parts = draftParts(notesDraft());
  storedCard("The notes are attached.", state, { sendId, ...patch,
    summary: { to: ["new@x.test"], cc: [], subject: "Thursday", textLength: 23, attachments: [{ name: "notes.txt", contentType: "text/plain", size: NOTES.byteLength, sha256: parts[1]!.sha256 }], replySource: null, ...patch.summary } }, notesDraft());
}
/** The SHA-256 of every file each Flux send carried. */
const sentFiles = () => fake.calls("POST", /\/messages$/).map(request => ((request.body as { attachments?: Array<{ content: string }> }).attachments ?? []).map(file => createHash("sha256").update(Buffer.from(file.content, "base64")).digest("hex")));

it("ST16 (H53d G6) the owner's own marked mail with notes.txt holding the value, in doubt, owner Send again: the replacement goes with the file, mark kept", async () => {
  fake.on("POST", /\/messages$/, sentOk);
  storedWithNotes("stored-1", "unknown_expired", { summary: { ownerSecret: true } as SendRow["summary"] });
  await send("stored-1");
  expect({ state: row("send-1")?.state, files: sentFiles(), mark: row("send-1")?.summary.ownerSecret }, "the owner's resend did not go with the file and its mark").toEqual({ state: "sent", files: [[NOTES_SHA]], mark: true });
});

it("ST17 (H53d G9) a routine's row stored before the change with notes.txt holding the value: the owner's Send sends it with the file, as before", async () => {
  fake.always("POST", /\/messages$/, sentOk);
  storedWithNotes("stored-r", "awaiting_owner");
  await send("stored-r");
  expect({ state: row("stored-r").state, files: sentFiles() }, "a routine's stored card from before the change was not sent by the owner's Send").toEqual({ state: "sent", files: [[NOTES_SHA]] });
});

// r19 (Medium): the second half runs on its own, so its receipt is its own assertion, not a stop at the first half's
it("ST17b (H53d G9) the owner's own unmarked card stored before the change with notes.txt holding the value: the owner's Send sends it with the file", async () => {
  await setup(true);
  fake.always("POST", /\/messages$/, sentOk);
  storedWithNotes("stored-o", "awaiting_owner", { generation: emailGeneration(generation), why: null });
  await send("stored-o");
  expect({ state: row("stored-o").state, files: sentFiles() }, "the owner's own unmarked card from before the change was not sent").toEqual({ state: "sent", files: [[NOTES_SHA]] });
});
