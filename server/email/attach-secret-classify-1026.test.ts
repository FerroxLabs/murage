// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (a fake password-shaped value built at run time and fake addresses)
//
// H53d K1 (DESIGN-H53C-ATTACH-1026 section 3, classification rows; NOT end-to-end): the turns the production mount does not admit
// (admission.ts:86-89, :97) still classify as non-owner, so a later change to admission cannot open the gap. For each such initiator a turn
// with real decision provenance of that initiator (the decision core's provenance reader, read by trust-origin.ts) calls EmailTools.handle
// (tools.ts:194) with a real EmailSendService, a real workspace folder and Flux faked at the network edge, at Automatic (here: the bot's
// level and the live turn's level are "auto"; the turn's decision authority fixture is "ask"), inbox "auto", recipient approved:
//   (i)  notes.txt holding a secret-shaped value: refused with the body's line, nothing stored, nothing sent.
//   (ii) report.pdf, the live turn at Automatic (as above): nothing sent during the call. The outside store is wired as index.ts wires it at boot, so
//        the outside-content marks (external-marks.ts) read as they do in production instead of marking every turn. On base the linked
//        owner's channel DM and the owner-typed turn with a routine wake live on the thread send the file at once; the other eight rows
//        are guards (base does not send them either).
// Control: the owner's own typed turn on the owner's surface at No limits: notes.txt is not refused and its row carries the owner's mark
// (the owner's report.pdf going is the booted G1 in attach-secret-1026.boot.test.ts).
// No file byte or value is printed: assertions read states, counts and the fixed lines only.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createMemoryEmailSecrets } from "../testing/email-store-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { legacyEmailDecisionFixture } from "./testing/legacy-decision-fixture.ts";
import { FakeFlux } from "../testing/fake-flux-email.ts";
import { FluxEmailClient } from "./flux-email-client.ts";
import { emailCredentialProvider } from "./email-secrets.ts";
import { EmailStore } from "./email-store.ts";
import { forgetAllEmailTurns, type EmailTurnRecord } from "./email-turns.ts";
import { EmailSendService } from "./send-service.ts";
import { EmailTools } from "./tools.ts";
import { forgetAllTurnMarks, wireOutsideStore } from "./external-marks.ts";
import { fileOutsideStore } from "../outside-store.ts";
import { EMAIL_SECRET_REFUSED } from "../outbound-secret.ts";
import type { Initiator } from "../decision/types.ts";
import * as decision from "../decision/index.ts";
const EMAIL_WAITING = "This email is waiting for the owner. You will see the outcome later; carry on.";

const INBOX = "ibx_1";
// a secret-shaped value the shared redactor masks (shared/redact.ts), never a real credential, built at run time
const SECRET = ["pass" + "word", "fixture-pass-7"].join(": ");
const PDF = Buffer.from("%PDF-1.4\n% fixture\n%%EOF\n");
const record: EmailTurnRecord = { botId: "b1", threadId: "t1", mode: "send", kind: "direct", origin: "desktop" };
const routine = (k: "routine-wake" | "project-room-routine" | "routine-peer"): Initiator => ({ k, form: k === "routine-wake" ? "wake" : k === "routine-peer" ? "peer" : "project-room", sourceRunId: "run-1", sourceBotId: "b1", recipientGeneration: "g", trigger: "schedule" });

let fake: FakeFlux;
let store: EmailStore;
let tools: EmailTools;
let root = "";
let generation = "";
afterEach(() => { if (root) removeTempDirSync(root); root = ""; forgetAllEmailTurns(); forgetAllTurnMarks(); });

/** A live turn on t1 whose decision provenance is `initiator` (undefined: no provenance, unproven); `wakeLive`: a routine wake is live on
 *  the thread (index.ts notDirect answers true); `level`: the live turn's level. */
async function turnOf(initiator: Initiator | undefined, principal: string, wakeLive = false, level: "ask" | "auto" | "unlimited" = "ask") {
  const authority = await legacyEmailDecisionFixture({ level: level === "unlimited" ? "unlimited" : "ask" });
  generation = authority.identity!.generation;
  decision.installProvenanceReader({
    turnGenerationFor: (thread: string) => thread === "t1" ? generation : undefined,
    provenance: () => initiator ? { generation, botId: "b1", threadId: "t1", principal, roomOwnerOnly: principal === "owner", at: 1, initiator } : undefined,
    live: (thread: string) => thread === "t1" ? { botId: "b1", turnId: "fixture-turn", providerInstanceId: "fixture", principal, owner: principal === "owner", level } : undefined,
  } as never);
  const clock = 1_800_000_000_000;
  fake = new FakeFlux();
  fake.on("POST", /\/messages$/, { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_out" } });
  store = new EmailStore(new DatabaseSync(":memory:"));
  const secrets = createMemoryEmailSecrets();
  secrets.setOwner({ token: "owner-token", keyId: "key_owner" });
  secrets.setBotKey("b1", { token: "bot-token", keyId: "key_b1" });
  const client = new FluxEmailClient({ fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test", credentials: emailCredentialProvider(secrets, () => null), timeoutMs: 100 });
  let n = 0;
  const send = new EmailSendService({ botLevel: () => "auto", store, client, authorityFor: () => authority, installId: "inst", now: () => clock, newId: () => `send-${++n}`, notDirect: () => wakeLive });
  root = mkdtempSync(join(tmpdir(), "email-k1-"));
  expect(wireOutsideStore(fileOutsideStore(join(root, "outside-state.jsonl")))).toBe(true);
  tools = new EmailTools({ store, send, client, workspaceRoot: () => root, bot: () => undefined, now: () => clock });
  store.insertBinding({ botId: "b1", inboxId: INBOX, address: "juniper@murage.email", username: "juniper", displayName: "Juniper", emailKeyRef: "key_b1", fluxAccountId: null, state: "active", step: null, opId: null, opStartedAt: null, policy: "auto", failure: null, updatedAt: clock });
  store.addTrusted("b1", "jane@acme.test", "allow", "owner", clock);
}
const mail = (subject: string, files: Record<string, Uint8Array | string>) => {
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(root, name), bytes);
  return tools.handle("email_send", record, generation, { to: ["jane@acme.test"], subject, text: "The file is attached.", attachments: Object.keys(files) });
};
const sends = () => fake.calls("POST", /\/messages$/).length;
const states = () => store.sendsOfBot("b1", ["prepared", "awaiting_owner", "held", "approved_unsent", "sent", "refused", "withdrawn", "declined", "expired"]).map(row => row.state);

const NOT_ADMITTED: Array<[string, Initiator | undefined, string, boolean]> = [
  ["webhook", { k: "webhook" }, "owner", false],
  ["routine wake", routine("routine-wake"), "owner", false],
  ["project room routine", routine("project-room-routine"), "owner", false],
  ["routine peer", routine("routine-peer"), "owner", false],
  ["channel guest", { k: "guest" }, "guest", false],
  ["another person", { k: "other-human" }, "other", false],
  ["the linked owner's channel DM", { k: "owner-channel-dm", channel: "fixture-channel" }, "owner", false],
  ["peer bot", { k: "peer", fromBotId: "b2" }, "peer", false],
  ["unproven (no provenance)", undefined, "owner", false],
  ["the owner typed while a routine wake is live on the thread", { k: "owner-typed" }, "owner", true],
];

for (const [name, initiator, principal, wakeLive] of NOT_ADMITTED) {
  it(`K1 (i) ${name}: notes.txt holding the value is refused; nothing is stored or sent`, async () => {
    await turnOf(initiator, principal, wakeLive);
    const secret = await mail("K1 secret", { "notes.txt": `The door code: ${SECRET}\n` });
    expect({ error: secret.isError === true, text: secret.text, rows: states().length, flux: sends() }, `${name}: a non-owner file holding the value was not refused`)
      .toEqual({ error: true, text: EMAIL_SECRET_REFUSED, rows: 0, flux: 0 });
  });
  it(`K1 (ii) ${name}: the live turn at Automatic (bot and live level auto, authority ask), report.pdf is not sent during the call`, async () => {
    await turnOf(initiator, principal, wakeLive, "auto");
    const held = await mail("K1 pdf", { "report.pdf": PDF });
    // r15 Astra NOTE: the row's outcome too, not only the sends: the call answers the waiting line and the one row waits for the owner's card
    expect({ flux: sends(), sent: states().filter(state => state === "sent").length, waiting: !held.isError && String(held.text ?? "").startsWith(EMAIL_WAITING), states: states() }, `${name}: a non-owner file nobody could check was sent unattended, or did not wait for the owner`)
      .toEqual({ flux: 0, sent: 0, waiting: true, states: ["awaiting_owner"] });
  });
}

it("K1 control: the owner's own typed turn on the owner's surface at No limits: notes.txt holding the value is not refused and is marked the owner's", async () => {
  await turnOf({ k: "owner-typed" }, "owner", false, "unlimited");
  const secret = await mail("K1 owner secret", { "notes.txt": `The door code: ${SECRET}\n` });
  expect({ error: secret.isError === true, refused: secret.text === EMAIL_SECRET_REFUSED }, "the owner's own order was refused").toEqual({ error: false, refused: false });
  expect(store.sendsOfBot("b1", ["prepared", "awaiting_owner", "held", "sent"]).map(row => row.summary.ownerSecret === true), "the owner's own order was not classified as the owner's").toEqual([true]);
});
