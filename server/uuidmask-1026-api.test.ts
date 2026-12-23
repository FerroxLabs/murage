import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { containsFinancialIdentifier, maskFinancialIdentifiers } from "../shared/financial-ids.ts";

const ids = [
  "55724469-4522-4535-9d92-8afc6ed8a584",
  "0d99dddc-ad05-45f7-b346-0de94273a865",
  "a023cdb0-e46b-4262-be46-a47c7d3472c4",
];
// Older records can use opaque ids that are not UUIDs.
const legacyGroupId = ids[0].slice(0, 18);
const legacyBotId = "4111" + "1111".repeat(3);
const legacyThreadId = ["5555", "5555", "5555", "4444"].join("-");
const legacyReferences = [
  ["comm", { groupId: legacyGroupId, withBotId: legacyBotId, withName: "Peer", withColor: "blue" }],
  ["postedFrom", { botId: legacyBotId, threadId: legacyThreadId }],
  ["handoffOf", { messageId: legacyGroupId, threadId: legacyThreadId }],
  ["copyOf", { threadId: legacyThreadId, messageIds: [legacyGroupId] }],
  ["tool", { name: "Hand-off", handoff: { id: legacyGroupId, state: "working", to: "Peer" } }],
  ["resendOf", { messageId: legacyGroupId, threadId: legacyThreadId, botId: legacyBotId }],
  ["routineRunAgain", { routineId: legacyGroupId }],
  ["delegationWait", { id: legacyGroupId }],
  ["delegationHeld", { id: legacyGroupId }],
  ["botCall", { intentId: legacyGroupId, botId: legacyBotId }],
  ["murage", { kind: "result", desk: { botId: legacyBotId, threadId: legacyThreadId } }],
] as const;
const card = ["4111", "1111", "1111", "1111"].join("-");
const iban = ["GB82", "WEST", "1234", "5698", "7654", "32"].join(" ");
const cardMask = "****-****-****-****";
const malformedReference = "password:" + "fixture-value";
const ibanMask = "GB** **** **** **** **** **";
const guards = [
  { input: card, shown: cardMask },
  { input: iban, shown: ibanMask },
  { input: ids[0] + " " + card, shown: ids[0] + " " + cardMask },
  { input: iban + " " + ids[1], shown: ibanMask + " " + ids[1] },
];
const links = ids.map((groupId, at) => ({ groupId, withBotId: ids[(at + 1) % ids.length] }));

let fixture: VerificationServer;
type WireRow = { id: string; text?: string; comm?: unknown; resendOf?: { messageId?: string }; tool?: { handoff?: { id?: string } } };
let roster: { groups: Array<{ id: string; threadId: string; messages: WireRow[] }> };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { Store } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
    const { STATIC_CLAUDE_MODELS } = await import(${JSON.stringify(new URL("./drivers/claude.ts", import.meta.url).href)});
    const store = new Store(() => ({ instanceId: "verification", model: STATIC_CLAUDE_MODELS.default }));
    const ids = ${JSON.stringify(ids)};
    ids.forEach((id, at) => {
      const bot = store.createBot({ name: "Fixture peer " + at }, { seedMessages: false });
      bot.id = id;
    });
    const legacyBot = store.createBot({ name: "Fixture legacy peer" }, { seedMessages: false });
    legacyBot.id = ${JSON.stringify(legacyBotId)};
    legacyBot.threadId = ${JSON.stringify(legacyThreadId)};
    legacyBot.tasks[0].threadId = legacyBot.threadId;
    store.appendMessage(legacyBot.threadId, { role: "bot", kind: "text", text: "Source row" }, ${JSON.stringify(legacyGroupId)});
    store.saveBots();
    for (const [at, { groupId, withBotId }] of ${JSON.stringify(links)}.entries()) {
      const room = store.createGroup("Fixture room " + at, [ids[at], withBotId]);
      room.id = groupId;
      store.appendMessage(room.threadId, { role: "bot", kind: "text", text: "Room link",
        comm: { groupId, withBotId, withName: "Peer", withColor: "blue" } }, "fixture-link");
      store.appendMessage(room.threadId, { role: "bot", kind: "text", text: groupId }, "fixture-text");
      if (at === 0) {
        for (const [index, { input }] of ${JSON.stringify(guards)}.entries()) {
          store.appendMessage(room.threadId, { role: "bot", kind: "text", text: input }, "fixture-guard-" + index);
        }
      }
    }
    const legacy = store.createGroup("Fixture legacy room", [legacyBot.id]);
    legacy.id = ${JSON.stringify(legacyGroupId)};
    for (const [field, ids] of ${JSON.stringify(legacyReferences)}) {
      store.appendMessage(legacy.threadId, { role: "bot", kind: "text", text: "Legacy room link",
        ...(field === "resendOf" || field === "tool" ? { murageLine: true } : {}),
        [field]: ids }, "fixture-legacy-" + field);
    }
    store.appendMessage(legacy.threadId, { role: "bot", kind: "activity", text: "Room link",
      comm: { groupId: legacy.id, withBotId: legacyBot.id, withName: ${JSON.stringify(card)}, withColor: "blue" } }, "fixture-name");
    store.appendMessage(legacy.threadId, { role: "bot", kind: "activity",
      resendOf: { messageId: legacyBot.id, threadId: legacyBot.threadId },
      tool: { name: "Hand-off", handoff: { id: legacyBot.id, state: "working", to: "Peer" } } }, "fixture-unproven");
    store.appendMessage(legacy.threadId, { role: "bot", kind: "activity", murageLine: true,
      resendOf: { messageId: ${JSON.stringify(malformedReference)}, threadId: legacyBot.threadId } }, "fixture-malformed");
    store.saveGroups();
    store.stopSeqStamps();
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  const response = await fetch(fixture.info.url + "/api/bots", {
    headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret },
  });
  expect(response.status).toBe(200);
  roster = await response.json() as typeof roster;
}, 120_000);

afterAll(async () => { await fixture?.close(); });

it.each(links)("keeps the booted roster's comms link to $groupId", ({ groupId, withBotId }) => {
  const row = roster.groups.find(group => group.id === groupId)?.messages.find(row => row.id === "fixture-link");
  expect(row?.comm).toEqual({ groupId, withBotId, withName: "Peer", withColor: "blue" });
});

it.each(ids)("keeps %s in room text", id => {
  const row = roster.groups.find(group => group.id === id)?.messages.find(row => row.id === "fixture-text");
  expect(row?.text).toBe(id);
});

it.each(guards.map((guard, index) => ({ ...guard, index })))("masks financial text in a room ($index)", ({ index, shown }) => {
  const row = roster.groups.find(group => group.id === ids[0])?.messages.find(row => row.id === "fixture-guard-" + index);
  expect(row?.text).toBe(shown);
});

it.each(legacyReferences)("keeps a legacy %s reference on a booted roster row", (field, reference) => {
  const room = roster.groups.find(group => group.id === legacyGroupId);
  const row = room?.messages.find(row => row.id === "fixture-legacy-" + field);
  expect(row).toMatchObject({ text: "Legacy room link", [field]: reference });
});

it("keeps comms destinations beside a masked display name", () => {
  const room = roster.groups.find(group => group.id === legacyGroupId);
  const row = room?.messages.find(row => row.id === "fixture-name");
  expect(row?.comm).toMatchObject({ withName: cardMask });
  expect(row?.comm).toMatchObject({ groupId: legacyGroupId, withBotId: legacyBotId });
});

it("masks zero of 100,000 random UUIDs", () => {
  let masked = 0;
  for (let at = 0; at < 100_000; at++) {
    if (containsFinancialIdentifier(randomUUID())) masked++;
  }
  console.info("M301 UUID sweep", { sampled: 100_000, masked });
  expect(masked).toBe(0);
});

it("still masks a partial UUID and financial text next to an uppercase UUID", () => {
  expect(maskFinancialIdentifiers(legacyGroupId)).toBe("********-****-****");
  const uuid = ids[1].toUpperCase();
  expect(maskFinancialIdentifiers(`${card}/${uuid}/${iban}`)).toBe(`${cardMask}/${uuid}/${ibanMask}`);
});

it("masks resend and hand-off values on an unstamped activity row", () => {
  const room = roster.groups.find(group => group.id === legacyGroupId);
  const row = room?.messages.find(row => row.id === "fixture-unproven");
  expect([row?.resendOf?.messageId, row?.tool?.handoff?.id]).toEqual(["****************", "****************"]);
});

it("masks malformed resend metadata even on a Murage row", () => {
  const room = roster.groups.find(group => group.id === legacyGroupId);
  const row = room?.messages.find(row => row.id === "fixture-malformed");
  expect(row?.resendOf?.messageId).toBe("password:«redacted 13 chars»");
});
