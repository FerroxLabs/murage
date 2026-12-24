// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: q1024-memsearch-fable. Controller owner: scperf-p1 (worker-controller.ts); real helper owner: scperf-p1 (worker.ts);
// save path owner: memory (authority.ts, jobs.ts); ledger owner: scperf-p1 (io-budget.ts); ruling owner: MAIN.
//
// MAIN-RULING memint-3 (3): owner saves go through the live controller and helper grant.
// The start hold, spent-minute fixtures and per-group grant stage retired with 918340aea0, b15fd9d34f and 71adfaaa9e (MAIN :25369).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
vi.hoisted(() => vi.resetModules());
const gate = vi.hoisted(() => ({ calls: new Map<object, any>(), projectionThrows: 0, projectionThrowing: false }));
// (W-PROJ-THROW only: the owner path's one-record read refuses, as a locked or damaged database does; the tick's own reads are untouched)
vi.mock("./projection.ts", async importOriginal => {
  const real = await importOriginal<typeof import("./projection.ts")>();
  return { ...real, pendingProjectionRecord: (...args: Parameters<typeof real.pendingProjectionRecord>) => { if (gate.projectionThrowing) { gate.projectionThrows++; throw new Error("FIXTURE_PROJECTION_READ_FAILED"); } return real.pendingProjectionRecord(...args); } };
});
// (the approval card's presentation only: the save, the approval and the index path under test are the product's own)
vi.mock("../decision/index.ts", () => ({
  openRequest: (source: any) => { const handle = {}; gate.calls.set(handle, structuredClone(source)); return handle; },
  decide: () => ({ kind: "card", ref: { approvalId: "approval" } }),
  executeServiceSync: (handle: object, operation: any) => ({ kind: "executed", value: operation(gate.calls.get(handle).call) }),
  attachQueue: () => {},
  presentApprovalSync: () => {},
}));
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { resetIoMeterForTest } from "../io-meter.ts";
import { appendMessage } from "../message-db.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { fixtureMemoryAccess } from "../testing/recall-access-fixture.ts";
import { ensureScope, reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { claimMemoryJob, publishMemoryWork, resetProcessLeaseOwnersForTests } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { memoryAgentRoute } from "./routes.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";

const root = mkdtempSync(join(tmpdir(), "memsearch-owner-queue-"));
const prior = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
const controllers: MemoryWorkerController[] = [];
beforeAll(() => {
  const binary = join(root, "meter.node");
  execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-DNAPI_VERSION=9", "-I", resolve(dirname(process.execPath), "../include/node"), "native/engine-exclusion/exclusion.c", "native/engine-exclusion/meter.c", "-o", binary], { stdio: "pipe" });
  process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary; forgetExclusionAddon(); resetIoMeterForTest();
});
beforeEach(async () => {
  closeMemoryIndexReader(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); gate.calls.clear(); gate.projectionThrows = 0; gate.projectionThrowing = false;
  resetProcessLeaseOwnersForTests?.();
  await stopWalMaintenance();
});
afterEach(async () => { for (const c of controllers.splice(0)) await c.stop(); closeMemoryIndexReader(); closeDatabase(); });
afterAll(() => { if (prior === undefined) delete process.env.MURAGE_ENGINE_EXCLUSION_PATH; else process.env.MURAGE_ENGINE_EXCLUSION_PATH = prior; forgetExclusionAddon(); resetIoMeterForTest(); rmSync(root, { recursive: true, force: true }); });

useOutsideStoreFixture();
const roster = { bots: [{ id: "bot", threadId: "thread" }], groups: [] };
/** A store with memory active and one captured source to cite. */
function store() {
  reconcileMemoryRoster(roster); setMemoryMode("capture");
  appendMessage("thread", { id: "m", at: 1, role: "user", origin: "desktop", kind: "text", text: "Fixture owner note about the storage unit" });
  const work = claimMemoryJob("fixture")!; publishMemoryWork(work, "fixture", captureWork(work));
  setMemoryMode("active");
  return work;
}
const helper = (c: MemoryWorkerController) => Reflect.get(c, "child") as ChildProcess | null;
const state = (c: MemoryWorkerController) => ({ forked: helper(c) !== null, ready: Reflect.get(c, "ready") === true });
const receipt = (id: string) => database().prepare("SELECT lexical_status AS s FROM memory_projection_receipts WHERE record_id=? ORDER BY record_version DESC LIMIT 1").get(id)?.s;
function controller(options: { startHoldMs?: number } = {}) { const c = new MemoryWorkerController(options); controllers.push(c); return c; }


const act = (body: Record<string, unknown>) => memoryOwnerRoute("/api/memory/action", body, ownerMemoryTicket(), roster) as Promise<any>;
const record = (id: string) => database().prepare("SELECT state,version FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id) as { state: string; version: number } | undefined;
const indexedOf = (ids: string[]) => ids.filter(id => receipt(id) === "indexed").length;
/** A bot's proposed memory, waiting for the owner (the product's own agent save route). */
function proposer(work: { sourceId: string; text: string }) {
  const registry = new InternalCapabilities(); registry.begin("bot", "thread", "generation");
  const token = registry.mint({ botId: "bot", threadId: "thread", generation: "generation", depth: 99, kind: "memory", skillAuthoring: false });
  const access = fixtureMemoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => roster);
  const evidence = [{ sourceId: work.sourceId, revision: 1, startByte: 0, endByte: Buffer.byteLength(work.text) }];
  const authority = { claim: { fixture: true }, proof: { reference: "fake-source" }, identity: { threadId: "thread", generation: "generation" } };
  const propose = async (text: string): Promise<string> => {
    const saved = await (memoryAgentRoute("/api/internal/memory/save", { text, evidence, idempotencyKey: `k-${randomUUID()}` }, access, { search: async () => ({ hits: [], vectorRows: 0 }) }, undefined, null, { authority } as any) as Promise<any>);
    expect(saved.state, "fixture: the proposal is not waiting for the owner").toBe("candidate");
    return String(saved.candidateId);
  };
  /** A bot's proposed correction of the owner's current memory `id`, waiting for the owner (the product's own agent correction route). */
  const correction = async (id: string, replacement: string): Promise<string> => {
    const saved = await (memoryAgentRoute("/api/internal/memory/propose-correction", { id, version: 1, replacement, evidence, idempotencyKey: `c-${randomUUID()}` }, access, { search: async () => ({ hits: [], vectorRows: 0 }) }, undefined, null, { authority } as any) as Promise<any>);
    expect({ state: saved.state, corrects: database().prepare("SELECT supersedes_id AS t FROM memory_records WHERE id=? AND version=1").get(String(saved.candidateId))?.t }, "fixture: the correction is not waiting for the owner").toEqual({ state: "candidate", corrects: id });
    return String(saved.candidateId);
  };
  /** A memory the bot proposed and the owner kept: a current memory the bot can read, so it can propose a correction of it. */
  const kept = async (text: string): Promise<string> => {
    const id = await propose(text);
    await act({ action: "review-keep", actionId: `keep-${randomUUID()}`, id, version: 1 });
    expect(record(id)?.state, "fixture: the first memory is not current").toBe("active");
    return id;
  };
  return Object.assign(propose, { correction, kept });
}
async function up(c: MemoryWorkerController) {
  c.start(); c.warmForIntent();
  await vi.waitFor(() => expect(state(c), JSON.stringify({ error: c.error })).toEqual({ forked: true, ready: true }), { timeout: 60_000, interval: 50 });
}

/** Each owner save path prepares the owner action, which returns the saved record ID. */
const PATHS: Record<string, (propose: ReturnType<typeof proposer>) => Promise<() => Promise<string>>> = {
  remember: async () => async () => String((await act({ action: "remember", actionId: `remember-${randomUUID()}`, text: "Storage unit gate code is 4417 zebra" })).record.id),
  correct: async () => { const id = String((await act({ action: "remember", actionId: `remember-${randomUUID()}`, text: "Storage unit gate code is 1111 zebra" })).record.id); return async () => { await act({ action: "correct", id, version: 1, text: "Storage unit gate code is 4417 zebra" }); return id; }; },
  "copy to": async () => { const id = String((await act({ action: "remember", actionId: `remember-${randomUUID()}`, text: "Storage unit gate code is 4417 zebra" })).record.id); const scopeId = ensureScope("room", "room"); return async () => String((await act({ action: "promote", id, version: 1, scopeId })).record.id); },
  keep: async propose => { const id = await propose("Storage unit gate code is 4417 zebra"); return async () => { await act({ action: "review-keep", actionId: `keep-${randomUUID()}`, id, version: 1 }); return id; }; },
  "keep all": async propose => { const id = await propose("Storage unit gate code is 4417 zebra"); return async () => { await act({ action: "review-keep-all", actionId: `keepall-${randomUUID()}`, items: [{ id, version: 1 }] }); return id; }; },
  "edit and keep": async propose => { const id = await propose("Storage unit gate code is 1111 zebra"); return async () => { await act({ action: "review-edit", actionId: `edit-${randomUUID()}`, id, version: 1, text: "Storage unit gate code is 4417 zebra", keep: true }); return id; }; },
  // (MAIN-RULING memint-5 H3: the Keep of a waiting CORRECTION takes review.ts keepOne's / reviewEdit's own branch, through approveMemory)
  "keep a correction": async propose => { const old = await propose.kept("Storage unit gate code is 1111 zebra"); const id = await propose.correction(old, "Storage unit gate code is 4417 zebra"); return async () => { await act({ action: "review-keep", actionId: `keep-${randomUUID()}`, id, version: 1 }); return id; }; },
  "edit and keep a correction": async propose => { const old = await propose.kept("Storage unit gate code is 1111 zebra"); const id = await propose.correction(old, "Storage unit gate code is 2222 zebra"); return async () => { await act({ action: "review-edit", actionId: `edit-${randomUUID()}`, id, version: 1, text: "Storage unit gate code is 4417 zebra", keep: true }); return id; }; },
  "identity write": async () => async () => { await act({ action: "identity-write", botId: "bot", kind: "character-canon", key: "gate", expectedVersion: 0, text: "Storage unit gate code is 4417 zebra", basis: "fiction", audience: "owner-private" }); return String(database().prepare("SELECT id FROM memory_records WHERE kind='character-canon' ORDER BY created_at DESC LIMIT 1").get()!.id); },
};
it.each(Object.keys(PATHS))("W-PATHS %s: the real helper indexes the owner's save within seconds", async path => {
  const work = store();
  const c = controller(); await up(c);
  const save = await PATHS[path](proposer(work));
  const child = helper(c)!;
  const send = vi.spyOn(child, "send");
  const id = await save();
  expect(record(id)?.state, "fixture: the owner's action did not leave a current memory").toBe("active");
  expect(["pending", "indexed"], "fixture: the save queued no index receipt").toContain(receipt(id));
  await vi.waitFor(() => expect(receipt(id), JSON.stringify({ error: c.error, version: record(id)?.version })).toBe("indexed"), { timeout: 20_000, interval: 50 });
  expect(send.mock.calls.map(([message]) => message)).toContainEqual(expect.objectContaining({
    type: "index", records: expect.arrayContaining([expect.objectContaining({ id, version: record(id)?.version })]),
  }));
}, 120_000);

it("W-BEHIND: a save queued behind an earlier background batch is indexed after its receipt", async () => {
  const work = store();
  const earlier = String((await act({ action: "remember", actionId: `remember-${randomUUID()}`, text: "The spare key hangs behind the blue door" })).record.id);
  const later = await proposer(work)("Storage unit gate code is 4417 zebra");
  expect(receipt(earlier)).toBe("pending");
  const c = controller();
  const incoming = c as unknown as { receiveWorkerMessage(child: ChildProcess, message: unknown): void };
  const receive = incoming.receiveWorkerMessage.bind(c);
  let releaseReceipt: (() => void) | undefined;
  incoming.receiveWorkerMessage = (child, input) => {
    const message = input as { type?: string; records?: { id: string }[] };
    if (!releaseReceipt && message.type === "index-result" && message.records?.some(row => row.id === earlier)) {
      releaseReceipt = () => receive(child, message);
    } else receive(child, input);
  };
  c.start();
  await vi.waitFor(() => expect(releaseReceipt).toBeTypeOf("function"), { timeout: 30_000, interval: 20 });
  expect(receipt(earlier)).toBe("pending");
  await act({ action: "approve", id: later, version: 1 });
  expect(receipt(later)).toBe("pending");
  releaseReceipt!();
  await vi.waitFor(() => expect([receipt(earlier), receipt(later)]).toEqual(["indexed", "indexed"]), { timeout: 20_000, interval: 50 });
}, 120_000);

it("W-MANY: twenty saves queued at once (one batch carries sixteen) are all indexed within seconds", async () => {
  const work = store();
  const c = controller(); await up(c);
  const propose = proposer(work), ids: string[] = [];
  for (let n = 0; n < 20; n++) ids.push(await propose(`Storage shelf ${n} holds box number ${4400 + n} zebra`));
  // (what went to the helper and what it acknowledged, for the failure message only)
  const trace: string[] = [], child = helper(c)!, send = child.send.bind(child);
  child.send = ((message: any, ...rest: any[]) => { if (message?.type === "index") trace.push(`sent ${message.records.map((r: any) => ids.indexOf(r.id)).join(",")}`); return (send as any)(message, ...rest); }) as any;
  child.prependListener("message", (message: any) => { if (message?.type === "index-result") trace.push(`ack ${message.failed ?? "ok"} ${(message.records ?? []).map((r: any) => ids.indexOf(r.id)).join(",")} emb=${message.embeddingStatus}`); });
  const approvals = ids.map(id => act({ action: "approve", id, version: 1 }));
  const queued = (Reflect.get(c, "ownerSaves") as Map<string, unknown> | undefined)?.size ?? -1;
  await Promise.all(approvals);
  expect(ids.filter(id => record(id)?.state === "active").length, "fixture: not every approval left a current memory").toBe(20);
  await vi.waitFor(() => expect(indexedOf(ids), JSON.stringify({ error: c.error, trace, queued, left: (Reflect.get(c, "ownerSaves") as Map<string, unknown> | undefined)?.size, indexing: Reflect.get(c, "indexing"), pending: ids.map((id, n) => receipt(id) === "indexed" ? "" : `${n}:${receipt(id)}/${database().prepare("SELECT embedding_status AS e,error FROM memory_projection_receipts WHERE record_id=?").get(id)?.e}`).filter(Boolean) })).toBe(20), { timeout: 25_000, interval: 50 });
  expect(queued, "fixture: the twenty saves were not queued together, so no batch was ever past sixteen").toBeGreaterThanOrEqual(17);
}, 120_000);

it.each(["exit", "index-error", "send-throws"] as const)("W-CRASH %s: the helper fails with the owner's save in flight (it is killed, the index reports a failure, or the send itself throws): the save is sent again and indexed within seconds", async failure => {
  const work = store();
  const c = controller(); await up(c);
  const background = c as unknown as { pendingProjection(): boolean };
  await vi.waitFor(() => expect({ indexing: Reflect.get(c, "indexing"), pending: background.pendingProjection() }).toEqual({ indexing: false, pending: false }), { timeout: 20_000, interval: 50 });
  // Isolate the owner-save retry. An ordinary background batch could otherwise finish the record while the owner retry is under test.
  const backgroundPoll = vi.spyOn(background, "pendingProjection").mockReturnValue(false);
  const id = await proposer(work)("Storage unit gate code is 4417 zebra");
  // the first batch that carries the save never gets its answer. exit: the real helper is killed as the batch is sent. index-error: the
  // helper's failure message is delivered by the fixture in place of that first batch (the real helper has no input that makes it fail).
  const first = helper(c)!, send = first.send.bind(first), seen = { failed: 0 }, refusedGrants: string[] = [];
  first.send = ((message: any, ...rest: any[]) => {
    if (seen.failed >= (failure === "send-throws" ? 3 : 1) || message?.type !== "index" || !message.records?.some((r: any) => r.id === id) ||
        message.requestId !== Reflect.get(c, "ownerSaveBatch")) return (send as any)(message, ...rest);
    seen.failed++;
    if (failure === "exit") { first.kill("SIGKILL"); return (send as any)(message, ...rest); }
    // send-throws (ASTRA n4:9374, worker-controller.ts sendOwnerSaves catch): the real helper's channel refuses the message with a synchronous
    // throw, three sends running (a send already queued by the approval is refused too); nothing reaches the helper and it stays up
    if (failure === "send-throws") { if (message.grant?.id) refusedGrants.push(String(message.grant.id)); throw new Error("FIXTURE_IPC_SEND_FAILED"); }
    setImmediate(() => first.emit("message", { type: "index-error" })); return true;
  }) as any;
  await act({ action: "approve", id, version: 1 });
  expect(record(id)?.state).toBe("active");
  await vi.waitFor(() => expect(receipt(id), JSON.stringify({ error: c.error, ...seen, ...state(c) })).toBe("indexed"), { timeout: 25_000, interval: 50 });
  expect({ failed: seen.failed, sameHelper: helper(c) === first }, "fixture: the first batch that carried the save did not fail the way this row says").toEqual({ failed: failure === "send-throws" ? 3 : 1, sameHelper: failure !== "exit" });
  // OPUS n4:9535 (3): the ticket made for a batch whose send threw went to no helper, so no settle will ever name it; one kept stands in
  // for a paid pool (worker-controller.ts tick, `pool`) and lets the next background batch skip the ledger until the helper exits
  if (failure === "send-throws") expect({ refused: refusedGrants.length, kept: refusedGrants.filter(id => (Reflect.get(c, "helperGrants") as Map<string, unknown>).has(id)) }, "a ticket made for a refused send is still held").toEqual({ refused: 3, kept: [] });
  backgroundPoll.mockRestore();
}, 120_000);

it.each(["exit", "index-error"] as const)("W-BEHIND-DIES %s (OPUS r6 M1): a save queued behind a BACKGROUND batch that then fails (its helper is killed, or the index reports a failure) is sent at once, not left to the 30 s sweep", async failure => {
  const work = store();
  // a memory whose receipt is owed before the helper starts: the tick's own background batch carries it
  const earlier = String((await act({ action: "remember", actionId: `remember-${randomUUID()}`, text: "The spare key hangs behind blue door number 70" })).record.id);
  const later = await proposer(work)("Storage unit gate code is 4417 zebra");
  const c = controller({ startHoldMs: 0 }); c.start();
  await vi.waitFor(() => expect(helper(c), "fixture: the tick started no helper").not.toBeNull(), { timeout: 30_000, interval: 5 });
  // the background batch is held at the helper's door (never delivered) while the owner approves; then it fails
  const first = helper(c)!, send = first.send.bind(first), seen = { held: false };
  first.send = ((message: any, ...rest: any[]) => {
    if (seen.held || message?.type !== "index" || !message.records?.some((r: any) => r.id === earlier)) return (send as any)(message, ...rest);
    seen.held = true; return true;
  }) as any;
  await vi.waitFor(() => expect(seen.held, "fixture: the tick sent no background batch").toBe(true), { timeout: 60_000, interval: 5 });
  await act({ action: "approve", id: later, version: 1 });
  expect({ indexing: Reflect.get(c, "indexing"), owner: Reflect.get(c, "ownerSaveBatch"), queued: (Reflect.get(c, "ownerSaves") as Map<string, unknown>).size }, "fixture: the save is not queued behind the background batch").toEqual({ indexing: true, owner: null, queued: 1 });
  // the batch fails only after the approval's own wake (worker-controller.ts onMemoryWork / onMemoryCounted) has run its tick, which
  // returns while a batch is in flight: a background batch runs for minutes, and the save usually arrives in the middle of it
  await new Promise(done => setTimeout(done, 5_000));
  expect({ indexing: Reflect.get(c, "indexing"), queued: (Reflect.get(c, "ownerSaves") as Map<string, unknown>).size, later: receipt(later) }, "fixture: the save left the queue before the batch failed").toEqual({ indexing: true, queued: 1, later: "pending" });
  const failedAt = performance.now();
  if (failure === "exit") first.kill("SIGKILL"); else first.emit("message", { type: "index-error" });
  await vi.waitFor(() => expect(receipt(later), JSON.stringify({ error: c.error, ...state(c) })).toBe("indexed"), { timeout: 15_000, interval: 50 });
  expect(performance.now() - failedAt, "the save waited for the sweep").toBeLessThan(15_000);
}, 120_000);

it("W-PROJ-THROW (OPUS r6 M2): the owner path's record read throws on every try: the tick is not held, its own batch indexes the save within seconds", async () => {
  const work = store();
  const c = controller(); await up(c);
  const id = await proposer(work)("Storage unit gate code is 4417 zebra");
  gate.projectionThrowing = true;
  await act({ action: "approve", id, version: 1 });
  expect(record(id)?.state).toBe("active");
  await vi.waitFor(() => expect(receipt(id), JSON.stringify({ error: c.error, throws: gate.projectionThrows, queued: (Reflect.get(c, "ownerSaves") as Map<string, unknown>).size, ...state(c) })).toBe("indexed"), { timeout: 15_000, interval: 50 });
  expect(gate.projectionThrows, "fixture: the owner path's read never threw").toBeGreaterThan(0);
}, 120_000);
