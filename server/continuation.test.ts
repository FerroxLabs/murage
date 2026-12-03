// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// F2 S1 (1.0.23): "Continue in a new chat". Real Store, real database, real continueChat, real packLoan and pack release.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { closeMessageDb } from "./message-db.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { fixtureMemoryAccess } from "./testing/recall-access-fixture.ts";
import { bindFixtureTurn } from "./testing/consuming-fixture.ts";
import { buildPrompt } from "./memory/prompt-parts.ts";
import { beginTurnLineage } from "./steer-lineage.ts";
import { closeTurnLineage, currentTurnLineage, openTurnLineage } from "./memory/lineage-write.ts";
import { ensureScope, packLoan, reconcileMemoryRoster, type MemoryRoster, type PackLoanTurn } from "./memory/policy.ts";
import { setMemoryMode } from "./memory/repository.ts";
import { setExecutionStore } from "./execution-audience.ts";
import { readDelegationPack, releaseDelegationPacks, type PackReleaseHost, type ThreadRecallState } from "./thread-recall.ts";
import { recordOwnerDeletion } from "./owner-deletions.ts";
import { continuationAnchor, continuationInputIsOwners, continueChat, type ContinueHost } from "./continuation.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";

beforeEach(() => {
  let turn; while ((turn = currentTurnLineage("cont-gone"))) closeTurnLineage(turn);
  closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR);
});
afterEach(() => { setExecutionStore({ bot: () => undefined, bots: [], groups: [] } as unknown as Store); closeMessageDb(); closeDatabase(); vi.restoreAllMocks(); });
useOutsideStoreFixture();

function world() {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const created = store.createBot({ name: "Sable" }, { seedMessages: false });
  // createTask activates T', which moves the live record's threadId: the source is the chat the owner was in.
  const sable = { id: created.id, threadId: created.threadId };
  const ember = store.createBot({ name: "Ember" }, { seedMessages: false });
  const line = (thread: string, text: string, role: "user" | "bot" = "user") => store.appendMessage(thread, { role, kind: "text", text, ...(role === "user" ? { origin: "desktop" as const } : {}) }).id;
  line(sable.threadId, "We chose the Juniper restaurant.");
  line(sable.threadId, "Booked for Friday.", "bot");
  const owner = { value: true };
  const engines: Record<string, string> = {};
  const host = (): ContinueHost => ({ store, isOwnerRequest: () => owner.value, driverKindOf: id => engines[id] ?? "claude" });
  const post = (body: { threadId?: string; nonce?: unknown; targetBotId?: unknown } = {}) =>
    continueChat(host(), { threadId: body.threadId ?? sable.threadId, nonce: "nonce-0001", ...body });
  const packs = () => database().prepare("SELECT * FROM delegation_packs ORDER BY rowid").all();
  const tasksOf = (botId: string, thread: string) => (store.bot(botId)?.tasks ?? []).filter(task => task.threadId === thread);
  return { store, sable, ember, line, owner, engines, post, packs, tasksOf };
}
type World = ReturnType<typeof world>;

/** The real pack release in T' for the owner's first turn: anchor found by the same lookup the render uses. */
function render(w: World, destination: string, driverKind = "claude") {
  const roster = { bots: w.store.bots, groups: w.store.groups } as unknown as MemoryRoster;
  setExecutionStore(w.store as never);
  reconcileMemoryRoster(roster); setMemoryMode("active");
  const registry = new InternalCapabilities();
  const bot = w.store.botByThread(destination)!;
  registry.begin(bot.id, destination, "g");
  const token = registry.mint({ botId: bot.id, threadId: destination, generation: "g", depth: 0, kind: "memory", skillAuthoring: false });
  const claim = registry.resolve(`Bearer ${token}`)!;
  const access = () => fixtureMemoryAccess(registry, claim, () => roster);
  const turn = openTurnLineage(database(), { threadId: destination, turnId: "cont-turn" });
  const lineage = beginTurnLineage({ threadId: destination, botId: bot.id, roots: { roots: new Set(), over: false }, instanceId: "claude", generation: "g", turn, startGeneration: 0, shown: [], withheldNow: () => false });
  const state: ThreadRecallState = { calls: 0, released: new Map(), sealed: false };
  const found = continuationAnchor(database(), destination);
  const loanTurn: PackLoanTurn = { generation: "g", driverKind, ...(found ? { anchor: found.anchor } : {}), isUnattended: () => false };
  const host: PackReleaseHost = { claim, access, lineage: () => lineage, active: () => registry.isActive(claim), ownerGeneration: () => "g", state: () => state, seal: vi.fn(), turn: () => loanTurn };
  bindFixtureTurn(database(), turn, bot.id, "g");
  const released = found ? releaseDelegationPacks([found.packId], host) : null;
  if (released) buildPrompt(turn, released.parts);
  return { released, found, access, loanTurn };
}

describe("S1 continue in a new chat", () => {
  it("W1: the owner's POST makes T' with both lines and a continuation pack, and the first owner turn carries the lent lines", () => {
    const w = world();
    const answer = w.post();
    expect(answer.status).toBe(200);
    const destination = (answer.body as { threadId: string }).threadId;
    expect(destination).toMatch(/^cont-[0-9a-f]{24}$/);
    expect(w.tasksOf(w.sable.id, destination)).toHaveLength(1);
    const pack = w.packs()[0] as Record<string, unknown>;
    expect(pack).toMatchObject({ kind: "continuation", source_thread_id: w.sable.threadId, destination_thread_id: destination, target_bot_id: w.sable.id, delegation_id: destination });
    const from = w.store.messageById(destination, `cont-from-${destination.slice(5)}`) as unknown as Record<string, unknown>;
    expect(from).toMatchObject({ role: "bot", kind: "activity", automation: { kind: "continuation" }, packId: pack.id });
    expect((from.tool as { name: string }).name).toContain("Continued from");
    expect((w.store.messageById(w.sable.threadId, `cont-to-${destination.slice(5)}`) as { tool: { name: string } }).tool.name).toContain("Continued in");
    const { released } = render(w, destination);
    expect(released?.lines).toBeGreaterThan(0);
    expect(released?.parts[0]?.text).toContain("Juniper restaurant");
  });

  it("W1: the pack stores ids only, no source text (P7)", () => {
    const w = world(); w.post();
    expect(JSON.stringify(w.packs())).not.toContain("Juniper");
  });

  it("W2a: no owner proof -> 403, no pack, no TaskRecord", () => {
    const w = world(); w.owner.value = false;
    const before = w.store.bot(w.sable.id)!.tasks?.length ?? 0;
    expect(w.post().status).toBe(403);
    expect(w.packs()).toHaveLength(0);
    expect(w.store.bot(w.sable.id)!.tasks?.length ?? 0).toBe(before);
  });

  it("W2b: a room thread -> 403, no pack, no TaskRecord", () => {
    const w = world();
    const room = w.store.createGroup("Room", [w.sable.id, w.ember.id]);
    const before = w.store.bot(w.sable.id)!.tasks?.length ?? 0;
    expect(w.post({ threadId: room.threadId }).status).toBe(403);
    expect(w.packs()).toHaveLength(0);
    expect(w.store.bot(w.sable.id)!.tasks?.length ?? 0).toBe(before);
  });

  it("W2c: a memory-excluded thread -> 403, no pack, no TaskRecord", () => {
    const w = world();
    database().prepare("INSERT OR REPLACE INTO memory_scope_bindings VALUES('memory-owner-settings',?,'system','owner-settings',0,'granted',?)").run(ensureScope("conversation", w.sable.threadId), JSON.stringify({ excludedThreadIds: [w.sable.threadId] }));
    const before = w.store.bot(w.sable.id)!.tasks?.length ?? 0;
    expect(w.post().status).toBe(403);
    expect(w.packs()).toHaveLength(0);
    expect(w.store.bot(w.sable.id)!.tasks?.length ?? 0).toBe(before);
  });

  it("W2d: target on antigravity -> 403 cannot_continue_target, nothing created", () => {
    const w = world(); w.engines[w.ember.id] = "antigravity";
    const emberTasks = w.store.bot(w.ember.id)?.tasks?.length ?? 0;
    const answer = w.post({ targetBotId: w.ember.id });
    expect(answer).toMatchObject({ status: 403, body: { code: "cannot_continue_target" } });
    expect(w.packs()).toHaveLength(0);
    expect(w.store.bot(w.ember.id)?.tasks?.length ?? 0).toBe(emberTasks);
  });

  it("W2e: target partition key differs from the source's -> 403", () => {
    const w = world();
    w.store.bot(w.sable.id)!.partitionedAt = 1;
    w.store.bot(w.sable.id)!.tasks!.find(task => task.threadId === w.sable.threadId)!.channelProjectDesk = { groupId: "project-x" };
    w.store.bot(w.ember.id)!.partitionedAt = 1;
    const answer = w.post({ targetBotId: w.ember.id });
    expect(answer).toMatchObject({ status: 403, body: { code: "cannot_continue_target" } });
    expect(w.packs()).toHaveLength(0);
  });

  it("W3: the same nonce twice, and a crash between createTask and the pack transaction then a retry, make one T' and one pack", () => {
    const w = world();
    const first = w.post(), second = w.post();
    expect(second).toEqual(first);
    const destination = (first.body as { threadId: string }).threadId;
    expect(w.packs()).toHaveLength(1);
    expect(w.tasksOf(w.sable.id, destination)).toHaveLength(1);
    // crash: the TaskRecord exists, the pack transaction never ran
    const w2 = world();
    const id = (w2.post({ nonce: "nonce-crash1" }).body as { threadId: string }).threadId;
    database().prepare("DELETE FROM delegation_packs").run();
    database().prepare("DELETE FROM messages WHERE thread_id IN (?, ?) AND id LIKE 'cont-%'").run(id, w2.sable.threadId);
    expect(w2.tasksOf(w2.sable.id, id)).toHaveLength(1);
    expect(w2.post({ nonce: "nonce-crash1" }).status).toBe(200);
    expect(w2.packs()).toHaveLength(1);
    expect(w2.tasksOf(w2.sable.id, id)).toHaveLength(1);
  });

  it("W3b: the owner deleted T' -> the same nonce answers 410 and T' is not recreated", () => {
    const w = world();
    const created = w.post();
    expect(created.status).toBe(200);
    expect(w.packs()).toHaveLength(1);
    const destination = (created.body as { threadId: string }).threadId;
    database().prepare("DELETE FROM delegation_packs").run();
    recordOwnerDeletion(database(), destination);
    expect(w.post()).toMatchObject({ status: 410, body: { code: "continuation_gone" } });
  });

  it("W4: only the owner's own input opens a continuation pack", () => {
    expect(continuationInputIsOwners({ role: "user" }, false)).toBe(true);
    expect(continuationInputIsOwners({ role: "user", automation: { kind: "ask" } }, false)).toBe(false);
    expect(continuationInputIsOwners({ role: "user", automation: { kind: "schedule" } }, false)).toBe(false);
    expect(continuationInputIsOwners({ role: "bot" }, false)).toBe(false);
    expect(continuationInputIsOwners({ role: "user" }, true)).toBe(false);
  });

  it("W4b: past the replay window the pack still comes back from the destination index, with the anchor on the first row", () => {
    const w = world();
    const created = w.post();
    expect(created.status).toBe(200);
    expect(w.packs()).toHaveLength(1);
    const destination = (created.body as { threadId: string }).threadId;
    for (let i = 0; i < 1300; i++) w.line(destination, `line ${i}`, i % 2 ? "bot" : "user");
    const found = continuationAnchor(database(), destination);
    expect(found?.packId).toBe((w.packs()[0] as { id: string }).id);
    expect(found?.anchor.messageId).toBe(`cont-from-${destination.slice(5)}`);
    expect(render(w, destination).released?.lines).toBeGreaterThan(0);
  });

  it("W2g: the engine changed after the continue -> the pack is not lent", () => {
    const w = world();
    const created = w.post();
    expect(created.status).toBe(200);
    expect(w.packs()).toHaveLength(1);
    const destination = (created.body as { threadId: string }).threadId;
    expect(render(w, destination, "antigravity").released).toBeNull();
    const pack = readDelegationPack((w.packs()[0] as { id: string }).id)!;
    expect(pack.kind).toBe("continuation");
    expect(packLoan(pack, render(w, destination).access(), { generation: "g", driverKind: "antigravity", isUnattended: () => false })).toBeNull();
  });
});
