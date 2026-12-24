// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 SHARESTOP (MAIN-RULING :31848): sharing bot B stopped the owner's running turn with bot A ("roster audience change cause=roster
// rule=4-bot-fact-partitioned", "memory receipts revoked scope=global cause=roster"). A roster or sharing change revokes a receipt only for
// readers who may see less afterwards: an owner-only chat of an unpartitioned, uninvolved bot keeps its receipts (K1). Still revoked: a room,
// a guest reader, the shared bot's own turn, an uncertain (unverified) human, a partitioned reader, shared or not (R1-R6); a section move
// is W5. A turn still running in a chat that ends makes the save global, as roomNarrowed does (L1); the kept chat's own running turn does
// not (K2). Real roster saves through the Store (persistMemoryRoster), real receipts.
import { mkdirSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { thawRootSetWritesForTest } from "./replay-lineage.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { Store } from "../store.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { refreshMemoryCheckpoint } from "./consolidate.ts";
import { memoryAccess, type MemoryRoster } from "./policy.ts";
import { memoryState, setMemoryMode } from "./repository.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { MemoryDispatchReceipt } from "./dispatch.ts";
import { recordMemorySettlement } from "./settlement.ts";
import { filterDirectReplay, resetSessionHolds } from "./disclosures.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { markSessionKnown } from "./testing/legacy-file-model.ts";
import { authorityParts, softChangedSince } from "./authority-epoch.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { humanTask, isWorkspaceOwner, threadHumanPrincipal, linkHumanBinding, observeVerifiedHuman, resolveHumanBinding } from "../human-principals.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { resetDataRootsForTest } from "../data-roots.ts";

beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); thawRootSetWritesForTest(true); resetSessionHolds(); });
afterEach(() => { thawRootSetWritesForTest(false); vi.restoreAllMocks(); });

const receiptState = (bundleId: string) => database().prepare("SELECT state FROM memory_disclosures WHERE bundle_id=?").get(bundleId)?.state;
const bridge = { search: async () => ({ hits: [], vectorRows: 0 }) };
function drain() {
  for (let n = 0; n < 100; n++) {
    const work = claimMemoryJob("library-roster");
    if (!work) return;
    const result = captureWork(work);
    publishMemoryWork(work, "library-roster", result);
    if (result.status === "complete") refreshMemoryCheckpoint(work.id);
  }
}


function world(engine = "claude") {
  const store = new Store(() => ({ instanceId: engine, model: "fixture" }));
  const lead = store.createBot({ name: "Director", section: "Agency" });
  setMemoryMode("active");
  const roster = (): MemoryRoster => store;
  const registry = new InternalCapabilities();
  const access = (botId: string, threadId: string) => {
    // a linked person's chat carries that person on its turn (policy.ts memoryAccess: a non-owner thread needs it)
    const human = threadHumanPrincipal(threadId);
    const humanPrincipal = isWorkspaceOwner(human) ? undefined : human, generation = registry.begin(botId, threadId, undefined, humanPrincipal);
    const token = registry.mint({ botId, threadId, generation, depth: 0, kind: "memory", skillAuthoring: false, ...(humanPrincipal ? { humanPrincipal } : {}) });
    const a = memoryAccess(registry, registry.resolve(`Bearer ${token}`)!, roster);
    return a;
  };
  const receipts = new Map<string, string[]>();
  /** One owner turn in a bot's own thread that is shown memory and answers (a delivered receipt). Its generation ends with it (turn
   * teardown revokes it) unless `live`: then the turn is still running when the next roster save lands. */
  const turn = async (botId: string, n: number, threadId = store.bot(botId)!.threadId, live = false) => {
    const bot = store.bot(botId)!, session = `S-${threadId}`;
    const allowance = LineageAllowance.turn();
    store.appendMessage(threadId, { role: "user", kind: "text", text: `Plan pitch ${n} please.`, origin: "desktop" } as never);
    recordMemorySettlement(threadId, `t${botId}${n}`, "working");
    drain();
    const a = access(botId, threadId);
    filterDirectReplay(allowance, threadId, store.activePath(threadId) as never, a, new Set());
    const bundle = await buildMemoryBundle(`pitch ${n}`, a, bridge, { allowance });
    const receipt = new MemoryDispatchReceipt(bundle, a, engine);
    receipt.sessionStarted(session); receipt.accepted();
    receipts.set(threadId, [...receipts.get(threadId) ?? [], bundle.bundleId]);
    markSessionKnown(threadId, engine, session, botId);
    const reply = store.appendMessage(threadId, { role: "bot", kind: "text", text: "", turnId: `t${botId}${n}`, from: { botId, name: bot.name, color: "x" } } as never);
    receipt.output(reply.id);
    store.patchMessage(threadId, reply.id, { text: `Pitch ${n} is ready.` } as never);
    store.markTerminalAssistantMessage(threadId, `t${botId}${n}`, "completed");
    drain();
    if (!live) registry.revokeThread(threadId);
    return a;
  };
  /** What the Library's "add this assistant" does: the create route's createBot (with its opening lines), then the PATCH that files it. */
  const libraryCreates = (name: string, patch: Parameters<Store["patchBot"]>[1]) => {
    const created = store.createBot({ name, title: "Specialist", description: "From the Library." });
    store.patchBot(created.id, patch);
    return created;
  };
  return { store, lead, turn, receipts, access, libraryCreates };
}
function lines() {
  const out: string[] = [];
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => { const line = args.map(String).join(" "); if (/memory receipts revoked|roster audience change/.test(line)) out.push(line); });
  return out;
}

/** What PATCH /api/bots/<id>/sharing { mode: "all" } saves (sharing-routes.ts): the bot shared with every team, its partition mark set. */
const share = (w: ReturnType<typeof world>, botId: string) => w.store.patchBot(botId, { sharedWith: { mode: "all", teams: [] }, partitionedAt: Date.now() } as never);
/** A linked channel guest's chat with a bot: the server-selected task bound to that person (human-principals.ts humanTask). */
function guestChat(w: ReturnType<typeof world>, botId: string): string {
  const binding = observeVerifiedHuman({ platform: "slack", connectionId: "fixture", authorityId: "team", userId: `${botId}-guest` });
  linkHumanBinding(ownerMemoryTicket(), { bindingId: binding, expectedRevision: 1, as: "person" });
  return humanTask(w.store, botId, resolveHumanBinding(binding))!.threadId;
}

it("K1: an owner-only turn of bot A keeps its receipts and goes on after the owner shares bot B", async () => {
  const w = world(), log = lines();
  await w.turn(w.lead.id, 1);
  const wren = w.libraryCreates("Wren", { section: "Agency" });
  const before = memoryState().policyRevision, hard = authorityParts()?.hard, seq = authorityParts()!.seq;
  share(w, wren.id);
  expect(w.store.bot(wren.id)?.partitionedAt).toBeDefined();
  expect(log.filter(line => line.includes("scope=global"))).toEqual([]);
  expect(memoryState().policyRevision).toBe(before);
  expect(authorityParts()?.hard).toBe(hard);
  expect(softChangedSince(seq)?.has(`thread:${w.lead.threadId}`) ?? false).toBe(false);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
  await w.turn(w.lead.id, 2);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
});

it("R1: a room of the uninvolved bot still ends when B is shared; A's own chat does not", async () => {
  const w = world(), log = lines();
  await w.turn(w.lead.id, 1);
  const cole = w.libraryCreates("Cole", { section: "Agency" });
  const room = w.store.createGroup("Pitch room", [w.lead.id, cole.id], false, "Agency");
  const wren = w.libraryCreates("Wren", { section: "Agency" });
  const seq = authorityParts()!.seq;
  share(w, wren.id);
  expect(log.filter(line => line.includes("scope=global"))).toEqual([]);
  expect(softChangedSince(seq)?.has(`thread:${room.threadId}`)).toBe(true);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
});

it("R2: a guest reader's chat still ends when B is shared", async () => {
  const w = world();
  const host = w.libraryCreates("Host", { section: "Agency" });
  const chat = guestChat(w, host.id);
  await w.turn(host.id, 1, chat);
  await w.turn(w.lead.id, 1);
  const wren = w.libraryCreates("Wren", { section: "Agency" });
  share(w, wren.id);
  expect(w.receipts.get(chat)!.length).toBe(1);
  for (const id of w.receipts.get(chat)!) expect(receiptState(id)).toBe("revoked");
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
});

it("R3: the shared bot's own turn still ends", async () => {
  const w = world();
  await w.turn(w.lead.id, 1);
  const wren = w.libraryCreates("Wren", { section: "Agency" });
  await w.turn(wren.id, 1);
  share(w, wren.id);
  for (const id of w.receipts.get(wren.threadId)!) expect(receiptState(id)).toBe("revoked");
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
});

it("R4: a chat whose human is uncertain (an owner-shaped binding nobody verified) still ends", async () => {
  const w = world();
  const odd = w.libraryCreates("Odd", { section: "Agency" });
  await w.turn(w.lead.id, 1);
  await w.turn(odd.id, 1);
  // after its turn: an unverified binding cannot get a receipt at all (memoryAccess refuses HUMAN_LINK_REQUIRED)
  const scope = String(database().prepare("SELECT id FROM memory_scopes LIMIT 1").get()!.id);
  database().prepare("INSERT INTO memory_scope_bindings(id,scope_id,subject_type,subject_id,revision,state,intent) VALUES(?,?,'human-thread',?,7,'granted',?)")
    .run(`human-thread:${odd.threadId}`, scope, odd.threadId, JSON.stringify({ personId: "workspace-owner", bindingId: "fixture-unverified", revision: 7 }));
  const wren = w.libraryCreates("Wren", { section: "Agency" });
  share(w, wren.id);
  for (const id of w.receipts.get(odd.threadId)!) expect(receiptState(id)).toBe("revoked");
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
});

it("R5: a partitioned reader's own chat still ends when another bot is shared", async () => {
  const w = world();
  const pia = w.libraryCreates("Pia", { section: "Agency" });
  share(w, pia.id);
  await w.turn(pia.id, 1);
  await w.turn(w.lead.id, 1);
  // created in its team (no section PATCH: a Library section move in a partitioned roster is W5, global by rule)
  const wren = w.store.createBot({ name: "Wren", section: "Agency" });
  share(w, wren.id);
  for (const id of w.receipts.get(pia.threadId)!) expect(receiptState(id)).toBe("revoked");
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
});

it("R6: a partitioned reader that is not shared (shared once, then unshared) still ends when another bot is shared", async () => {
  const w = world();
  const pia = w.libraryCreates("Pia", { section: "Agency" });
  share(w, pia.id);
  w.store.patchBot(pia.id, { sharedWith: { mode: "none", teams: [] } } as never);
  expect(w.store.bot(pia.id)?.partitionedAt).toBeDefined();
  expect(w.store.bot(pia.id)?.sharedWith?.mode).toBe("none");
  await w.turn(pia.id, 1);
  await w.turn(w.lead.id, 1);
  const wren = w.store.createBot({ name: "Wren", section: "Agency" });
  share(w, wren.id);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
  for (const id of w.receipts.get(pia.threadId)!) expect(receiptState(id)).toBe("revoked");
});

it("K2: the owner's turn with bot A still running when B is shared keeps its receipts (its own live turn is not a fallback)", async () => {
  const w = world(), log = lines();
  const wren = w.libraryCreates("Wren", { section: "Agency" });
  await w.turn(w.lead.id, 1, undefined, true);
  share(w, wren.id);
  expect(log.filter(line => line.includes("scope=global"))).toEqual([]);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
});

it("L1: a turn still running in a chat that ends (a room) makes the share a full revoke, as a room member change does", async () => {
  const w = world(), log = lines();
  await w.turn(w.lead.id, 1);
  const cole = w.libraryCreates("Cole", { section: "Agency" });
  const room = w.store.createGroup("Pitch room", [w.lead.id, cole.id], false, "Agency");
  const wren = w.libraryCreates("Wren", { section: "Agency" });
  w.access(cole.id, room.threadId); // a room turn dispatched and still running (its generation lives until teardown)
  share(w, wren.id);
  expect(log.some(line => line.includes("scope=global"))).toBe(true);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("revoked");
});

it("K3: sharing a bot that sits in a cross-team room (its first partition mark on the room) keeps A's owner-only receipts; the room still ends", async () => {
  const w = world(), log = lines();
  const wren = w.libraryCreates("Wren", { section: "Studio" });
  const cole = w.libraryCreates("Cole", { section: "Agency" });
  const room = w.store.createGroup("Mixed room", [wren.id, cole.id], false, "Agency");
  await w.turn(w.lead.id, 1);
  const before = memoryState().policyRevision, seq = authorityParts()!.seq;
  share(w, wren.id);
  // the room save after the share (markPartitions, execution-audience.ts) wrote Wren's first mark on the cross-team room
  expect(Object.keys(w.store.groups.find(group => group.id === room.id)?.partitionedFor ?? {})).toEqual([wren.id]);
  expect(log.filter(line => line.includes("scope=global") || line.includes("audience change"))).toEqual([]);
  expect(memoryState().policyRevision).toBe(before);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
  expect(softChangedSince(seq)?.has(`thread:${room.threadId}`)).toBe(true);
  expect(softChangedSince(seq)?.has(`thread:${w.lead.threadId}`) ?? false).toBe(false);
});

it("K4: a partition mark saved alone (the share's groups write failed; the next start marks the room) ends the room's receipts and keeps A's", async () => {
  const w = world(), log = lines();
  const wren = w.libraryCreates("Wren", { section: "Studio" });
  const cole = w.libraryCreates("Cole", { section: "Agency" });
  const room = w.store.createGroup("Mixed room", [wren.id, cole.id], false, "Agency");
  // bots.json and the roster record are written; the groups write after them fails (store.ts afterRosterSave), so the disk has no mark
  vi.spyOn(Store.prototype as never as { saveGroupsNow(): void }, "saveGroupsNow").mockImplementationOnce(() => { throw Object.assign(new Error("fixture write failure"), { code: "EIO" }); });
  expect(() => share(w, wren.id)).toThrow("fixture write failure");
  await w.turn(cole.id, 1, room.threadId);
  await w.turn(w.lead.id, 1);
  for (const id of [...w.receipts.get(room.threadId)!, ...w.receipts.get(w.lead.threadId)!]) expect(receiptState(id)).toBe("delivered");
  log.length = 0;
  closeDatabase(); await stopWalMaintenance();
  const again = new Store(() => ({ instanceId: "claude", model: "fixture" }));
  // the start's markPartitions (store.ts constructor) writes Wren's mark: the only change in that groups save
  expect(Object.keys(again.groups.find(group => group.id === room.id)?.partitionedFor ?? {})).toEqual([wren.id]);
  expect(log.filter(line => line.includes("scope=global") || line.includes("audience change"))).toEqual([]);
  for (const id of w.receipts.get(w.lead.threadId)!) expect(receiptState(id)).toBe("delivered");
  for (const id of w.receipts.get(room.threadId)!) expect(receiptState(id)).toBe("revoked");
});
