// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { afterAll, expect, it } from "vitest";
import { messagedRow } from "./comms-visibility.ts";
import { murageLine } from "./murage-line.ts";
import { closeDatabase } from "./database.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK, redactSecretsInText } from "./redact.ts";
import { Store, type Message } from "./store.ts";
import { transcriptPage, wirePage } from "./transcript-page.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

// Owners: q1026-redactids owns the display rule (server/transcript-page.ts HOST_ID_SHAPES) and this witness; MAIN owns the ruling
// (H87, MAIN-RULING 2026-12-10T14:41:53Z); MC63 owns the same fix on the Cloud line.
// comms.test.ts "provider reload" read a comm row back with comm.groupId shown as «redacted» (about 1 in 861 runs). Cause: a
// "Messaged @X" row (server/comms-visibility.ts messagedRow) carries host-minted UUIDs in comm.groupId and comm.withBotId, and those
// paths were not in HOST_ID_SHAPES, so each was scanned as text; the secret scan reads some random UUIDs as secrets, and on a
// shared read one hit masks every sibling of the row, the real groupId included. Every other host-minted id path a stored row
// shows (q1026-redactids SITES.md) had the same defect. The values below are exact: the groupId from the failing run and the first
// tripping UUID from the probe. The read enters at transcriptPage + wirePage, the page the transcript routes return verbatim
// (index.ts GET /api/threads/:id/messages, the state holders); host ids are randomUUID, so a booted server cannot pick a tripping one.
const GROUP_ID = "1a36e220-8bdc-4fae-ad69-321d4f03ea88";
const TRIPPING = "ba562301-05ae-4ffc-a418-716293a7c021";
const UNTRIPPING = "00c59d4a-f247-415e-85a5-f737982fa971";
const TEXT = "fixture room copy";

// M301 exempts UUIDs from financial masking. A held value still exercises the same text-mask collision.
const removeScrubber = addHeldSecretScrubber(text => text.replaceAll(TRIPPING, HELD_SECRET_MASK));
afterAll(() => { removeScrubber(); stopWalMaintenance(); closeDatabase(); });

const store = new Store(() => ({ instanceId: "claude", model: "fixture" }));
const sender = store.createBot({ name: "Sender" }, { seedMessages: false });
const from = { botId: sender.id, name: sender.name, color: sender.color };
const helper = { ...sender, id: UNTRIPPING, name: "Helper" };
const comm = (groupId: string, withBotId: string) => ({ groupId, withBotId, withName: "Helper", withColor: "#336699" });

/** One row per host-id path of SITES.md, in the shape its writer stores. `id` is the value the path carries. */
const SITES: Array<[path: string, row: (id: string) => Omit<Message, "id" | "at">]> = [
  ["comm.groupId", id => messagedRow(sender, helper, undefined, comm(id, UNTRIPPING))],
  ["comm.withBotId", id => messagedRow(sender, helper, undefined, comm(GROUP_ID, id))],
  ["copyOf.threadId", id => ({ role: "bot", kind: "text", text: TEXT, from, copyOf: { threadId: id, messageIds: [UNTRIPPING] } })],
  ["copyOf.messageIds.0", id => ({ role: "bot", kind: "text", text: TEXT, from, copyOf: { threadId: UNTRIPPING, messageIds: [id] } })],
  ["postedFrom.botId", id => ({ role: "bot", kind: "text", text: TEXT, from, postedFrom: { botId: id, threadId: UNTRIPPING } })],
  ["postedFrom.threadId", id => ({ role: "bot", kind: "text", text: TEXT, from, postedFrom: { botId: UNTRIPPING, threadId: id } })],
  ["handoffOf.threadId", id => ({ role: "user", kind: "text", text: TEXT, from, handoffOf: { threadId: id, messageId: UNTRIPPING } })],
  ["handoffOf.messageId", id => ({ role: "user", kind: "text", text: TEXT, from, handoffOf: { threadId: UNTRIPPING, messageId: id } })],
  ["resendOf.messageId", id => murageLine({ role: "bot", kind: "activity", tool: { name: TEXT }, from, memoryNote: "resend", resendOf: { messageId: id, threadId: UNTRIPPING, botId: UNTRIPPING } })],
  ["resendOf.threadId", id => murageLine({ role: "bot", kind: "activity", tool: { name: TEXT }, from, memoryNote: "resend", resendOf: { messageId: UNTRIPPING, threadId: id, botId: UNTRIPPING } })],
  ["resendOf.botId", id => murageLine({ role: "bot", kind: "activity", tool: { name: TEXT }, from, memoryNote: "resend", resendOf: { messageId: UNTRIPPING, threadId: UNTRIPPING, botId: id } })],
  ["delegationWait.id", id => murageLine({ role: "bot", kind: "activity", tool: { name: TEXT }, delegationWait: { id } })],
  ["delegationHeld.id", id => murageLine({ role: "bot", kind: "activity", tool: { name: TEXT, ok: false }, delegationHeld: { id } })],
  ["routineRunAgain.routineId", id => murageLine({ role: "bot", kind: "activity", routineRunAgain: { routineId: id }, tool: { name: TEXT } })],
  ["tool.handoff.id", id => ({ role: "bot", kind: "activity", from, tool: { name: TEXT, handoff: { id, state: "running", to: "Helper" } } })],
  ["murage.desk.botId", id => murageLine({ role: "bot", kind: "text", text: TEXT, murage: { kind: "result", desk: { botId: id, threadId: UNTRIPPING } } })],
  ["murage.desk.threadId", id => murageLine({ role: "bot", kind: "text", text: TEXT, murage: { kind: "result", desk: { botId: UNTRIPPING, threadId: id } } })],
  ["botCall.intentId", id => murageLine({ role: "bot", kind: "text", actorKind: "murage", text: TEXT, botCall: { intentId: id, botId: UNTRIPPING, state: "done", outcome: null, tier: "A", at: 1 } })],
  ["botCall.botId", id => murageLine({ role: "bot", kind: "text", actorKind: "murage", text: TEXT, botCall: { intentId: UNTRIPPING, botId: id, state: "done", outcome: null, tier: "A", at: 1 } })],
  ["automation.routineId", id => ({ role: "user", kind: "text", text: TEXT, automation: { kind: "schedule", routineId: id }, routineRunPrompt: { trigger: "schedule", routineName: "Fixture" } })],
  ["automation.connectionId", id => ({ role: "user", kind: "text", text: TEXT, from, automation: { kind: "channel", connectionId: id } })],
  ["automation.webhookId", id => ({ role: "user", kind: "text", text: TEXT, from, automation: { kind: "webhook", webhookId: id } })],
];

const at = (value: unknown, path: string): unknown => path.split(".").reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], value);
/** Store the row in a fresh conversation and read it back the way the transcript route does. */
const shown = (row: Omit<Message, "id" | "at">, ownerOnly: boolean) => {
  const bot = store.createBot({}, { seedMessages: false });
  const stored = store.appendMessage(bot.threadId, row);
  const page = wirePage(store, bot.threadId, transcriptPage(store, bot.threadId, 50, false), false, true, ownerOnly);
  return { stored, shown: (page.messages as unknown as Array<Record<string, unknown>>).find(message => message.id === stored.id) };
};
/** The row's display text: the body or, for a chip, its title. */
const textOf = (message: unknown) => at(message, "text") ?? at(message, "tool.name");

it("the scan reads the tripping UUID as a secret and the groupId alone as text", () => {
  expect(redactSecretsInText(TRIPPING)).not.toBe(TRIPPING);
  expect(redactSecretsInText(GROUP_ID)).toBe(GROUP_ID);
  expect(redactSecretsInText(UNTRIPPING)).toBe(UNTRIPPING);
});

it("the exact failing comm row keeps its real groupId when the sibling bot id trips the scan", () => {
  const { shown: row } = shown(messagedRow(sender, { ...helper, id: TRIPPING }, undefined, { groupId: GROUP_ID, withBotId: TRIPPING, withName: "Helper", withColor: "#336699" }), false);
  expect(row?.comm).toEqual({ groupId: GROUP_ID, withBotId: TRIPPING, withName: "Helper", withColor: "#336699" });
});

for (const ownerOnly of [false, true]) {
  it.each(SITES)(`a tripping host id at %s is shown as stored and masks no sibling (${ownerOnly ? "owner" : "shared"} read)`, (path, build) => {
    const { stored, shown: row } = shown(build(TRIPPING), ownerOnly);
    expect(at(stored, path)).toBe(TRIPPING);
    expect({ id: at(row, path), text: textOf(row) }, `${path} ownerOnly=${ownerOnly}`).toEqual({ id: TRIPPING, text: textOf(stored) });
  });
}

it.each(SITES)("a value at %s that is not a host id is still scanned as text", (path, build) => {
  const key = "gh" + "p_" + "q".repeat(36);
  const { stored, shown: row } = shown(build(key), false);
  expect(at(stored, path)).toBe(key);
  expect(at(row, path)).toEqual(expect.any(String));
  expect(at(row, path), path).not.toBe(key);
});

it("a non-UUID value in a host-id path is still scanned, and a real secret beside an id still masks its siblings", () => {
  const key = "gh" + "p_" + "q".repeat(36);
  const { shown: odd } = shown(messagedRow(sender, helper, undefined, comm(GROUP_ID, key)), false);
  expect(at(odd, "comm.withBotId")).toEqual(expect.any(String));
  expect(at(odd, "comm.withBotId")).not.toBe(key);
  const { shown: named } = shown(messagedRow(sender, helper, undefined, { ...comm(TRIPPING, UNTRIPPING), withName: key }), false);
  expect(at(named, "comm.withName")).not.toBe(key);
  expect(at(named, "tool.name")).not.toBe("Messaged @Helper");
});
