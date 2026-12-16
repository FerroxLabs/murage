// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-recall-owner row 7 (BUILD-PLAN-1025 S2 (c); MAIN-RULING n4:12371 answers QUESTION n4:10938 with option (B)). Owners: these witnesses
// and the policy.ts assertMemoryAccess change = q1025-recall-owner; the authority epoch itself (recall-view.ts) = q1025-del-recallview S1,
// which carries this change when it deletes recall-view.ts.
// Every row is one request as production serves it (OPUS n4:12781 H1): index.ts:33896 mints a fresh MemoryAccess for each request, then
// awaits the request body (index.ts:33924) before memoryAgentRoute runs, so an access never spans two requests. The epoch therefore only
// matters when it moves INSIDE one request, across an await: while the body is read (E1-E4) or while the search waits on its helper
// (E5, search.ts:161 -> :165). A move between two requests is answered by the next request's fresh access on base and tip alike.
// The epoch moves by a real roster write (a second bot joins: memory-roster-policy binding trigger), a real person binding, or a real
// Forget (forget.ts deletion_epoch/policy_revision bump), never by a direct write.
// E1: the owner's own recall survives an unrelated epoch move inside the request (RED on base 57fbaa0695: MEMORY_CONTEXT_REVOKED).
// E2: Forget inside the request still wins for the owner (guard: the deletion_epoch/policy_revision compare).
// E3: an access whose words were not proven the owner's still refuses on the same move inside the request (guard: owner-audience only).
// E4: the owner's scope check is live inside the request (a task bound to a person mid-request is refused, the owner's own record reads).
// E5: the move lands while the search awaits its helper, after the route's first check passed.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { bindHumanThread, linkHumanBinding, observeVerifiedHuman, resolveHumanBinding } from "../human-principals.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { fixtureMemoryAccess } from "../testing/recall-access-fixture.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { MemoryEligibility } from "./eligibility.ts";
import { forgetMemory } from "./forget.ts";
import { MemoryIndex, type IndexedMemory } from "./index.ts";
import { closeMemoryIndexReader } from "./index-reader.ts";
import { ensureScope, reconcileMemoryRoster, type MemoryAccess, type MemoryRoster } from "./policy.ts";
import { recallAuthorityEpoch } from "./recall-view.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryAgentRoute } from "./routes.ts";
import { clearMemorySearchCache, type MemorySearchBridge } from "./search.ts";
import { openTestIndex, put } from "./testing/open-index.ts";
import { answerQuery } from "./worker-query.ts";
import type { MemorySearchInput } from "./worker-protocol.ts";

const ROSTER: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew" }], groups: [] };
// A teammate joins the workspace: nothing of bot a's changes, but the roster-policy binding moves the authority epoch.
const JOINED: MemoryRoster = { bots: [...ROSTER.bots, { id: "b", threadId: "thread-b", section: "crew" }], groups: [] };
const INDEX_PATH = () => join(DATA_DIR, "memory-index.db");
let index: MemoryIndex | undefined;
// The roster the store reads now (production passes ()=>store): a write that moves the epoch also changes what the next mint reads.
let live: MemoryRoster = ROSTER;
afterEach(() => { index?.close(); index = undefined; closeMemoryIndexReader(); });

/** One request's access, minted at its start as index.ts:33896 does (fresh registry claim, live roster). */
function routeAccess(notOwnerAudience = false): MemoryAccess {
  const registry = new InternalCapabilities(), generation = registry.begin("a", "thread-a");
  const token = registry.mint({ botId: "a", threadId: "thread-a", generation, depth: 0, kind: "memory", skillAuthoring: false,
    ...(notOwnerAudience ? { notOwnerAudience: true as const } : {}) });
  return fixtureMemoryAccess(registry, registry.resolve(`Bearer ${token}`)!, () => live);
}
/** The helper's search; `waiting` runs while the route awaits its answer (search.ts:161), i.e. inside the request. */
const helper = (waiting?: () => void): MemorySearchBridge => ({ search: async (input: MemorySearchInput) => {
  await new Promise<void>(resolve => setImmediate(resolve));
  waiting?.();
  const eligibility = new MemoryEligibility(join(DATA_DIR, "messages.db"));
  try { return answerQuery(index!, eligibility, input, null, "model").result; } finally { eligibility.close(); }
} });
async function saved(id: string, text: string) {
  const db = database();
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(id, ensureScope("bot", "a"), text);
  db.prepare("INSERT OR REPLACE INTO memory_projection_receipts VALUES(?,1,0,'indexed','indexed',NULL)").run(id);
  if (!index) { for (const suffix of ["", "-wal", "-shm"]) rmSync(`${INDEX_PATH()}${suffix}`, { force: true }); index = await openTestIndex(INDEX_PATH()); index.prepareModel("model"); }
  const entry: IndexedMemory = { id, version: 1, scopeId: ensureScope("bot", "a"), text, deleted: false };
  await put(index, [entry]);
}
async function freshStore() {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  rmSync(DATA_DIR, { recursive: true, force: true }); mkdirSync(DATA_DIR, { recursive: true });
  live = ROSTER; reconcileMemoryRoster(live); setMemoryMode("active");
  await saved("shed", "I repainted the garden shed green last spring.");
  await saved("other", "The quarterly launch review is on Friday at ten.");
}
/** One request: mint its access, then `whileBodyRead` runs across the body read (index.ts:33924 `await readBody(req)`), then the route. */
async function request<T>(path: string, body: unknown, whileBodyRead?: () => void, opts: { notOwnerAudience?: boolean; whileHelper?: () => void } = {}) {
  const access = routeAccess(opts.notOwnerAudience);
  await new Promise<void>(resolve => setImmediate(resolve));
  whileBodyRead?.();
  return memoryAgentRoute(path, body, access, helper(opts.whileHelper), undefined, null, { ownerTurn: true }) as Promise<T>;
}
/** The bot's memory_search mid-turn: the ids it answered, or the refusal it threw. */
const search = (whileBodyRead?: () => void, opts: { notOwnerAudience?: boolean; whileHelper?: () => void } = {}) =>
  request<{ hits: Array<{ id: string }> }>("/api/internal/memory/search", { query: "what colour is the garden shed" }, whileBodyRead, opts)
    .then(answer => answer.hits.map(hit => hit.id), (error: Error) => error.message);
/** A teammate joins: the authority epoch moves, nothing of bot a's changes. */
function teammateJoins() {
  const before = recallAuthorityEpoch(database());
  live = JOINED; reconcileMemoryRoster(JOINED); clearMemorySearchCache();
  expect(recallAuthorityEpoch(database()), "precondition: the teammate joining moved the authority epoch").toBeGreaterThan(before);
}

it("E1 the owner's own recall survives an unrelated authority-epoch move inside its request", async () => {
  await freshStore();
  expect(await search(), "precondition: the owner's search answers").toEqual(expect.arrayContaining(["shed"]));
  expect(await search(teammateJoins), "the owner's recall still answers when the epoch moves inside its request").toEqual(expect.arrayContaining(["shed"]));
}, 60_000);

it("E2 Forget still wins for the owner: a Forget inside the request refuses it", async () => {
  await freshStore();
  expect(await search(), "precondition: the owner's search answers").toEqual(expect.arrayContaining(["shed"]));
  const forget = () => { forgetMemory(ownerMemoryTicket(), { kind: "record", id: "other" }); clearMemorySearchCache(); };
  expect(await search(forget), "a Forget inside the request refuses the access minted before it").toBe("MEMORY_CONTEXT_REVOKED");
}, 60_000);

it("E3 an access whose words were not proven the owner's still refuses on the same move inside its request", async () => {
  await freshStore();
  expect(Array.isArray(await search(undefined, { notOwnerAudience: true })), "precondition: the not-owner-audience search is answered").toBe(true);
  expect(await search(teammateJoins, { notOwnerAudience: true }), "the not-owner-audience access is refused when the epoch moves inside its request").toBe("MEMORY_CONTEXT_REVOKED");
}, 60_000);

// Bot a's direct thread with one task thread: the owner's turn reads that task's conversation scope while the task is the owner's.
const TASKED: MemoryRoster = { bots: [{ id: "a", threadId: "thread-a", section: "crew", tasks: [{ threadId: "task-guest" }] }], groups: [] };
const TASKED_JOINED: MemoryRoster = { bots: [...TASKED.bots, { id: "b", threadId: "thread-b", section: "crew" }], groups: [] };
const getText = (id: string, whileBodyRead?: () => void) => request("/api/internal/memory/get", { handles: [{ id, version: 1 }] }, whileBodyRead)
  .then(answer => JSON.stringify(answer), (error: Error) => error.message);
it("E4 the owner's scope check is live: a task thread bound to a channel person inside the request is refused, the owner's own record still reads", async () => {
  closeMemoryIndexReader(); closeDatabase(); clearMemorySearchCache();
  rmSync(DATA_DIR, { recursive: true, force: true }); mkdirSync(DATA_DIR, { recursive: true });
  live = TASKED; reconcileMemoryRoster(TASKED); setMemoryMode("active");
  const db = database();
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run("own", ensureScope("bot", "a"), "The owner keeps the green ledger in the top drawer.");
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run("task", ensureScope("conversation", "task-guest"), "The task chose the harbour gate route.");
  const binding = observeVerifiedHuman({ platform: "slack", connectionId: "fixture", authorityId: "team", userId: "guest" });
  linkHumanBinding(ownerMemoryTicket(), { bindingId: binding, expectedRevision: 1, as: "person" });
  expect(await getText("task"), "precondition: the task's record reads while the task is the owner's").toContain("harbour gate");
  let moved = false;
  const bind = () => { const before = recallAuthorityEpoch(database()); bindHumanThread("task-guest", resolveHumanBinding(binding)); moved = recallAuthorityEpoch(database()) > before; };
  // The bound task is read first: no other read in this request has refreshed its memoized scope set at the new epoch before it.
  const bound = (await getText("task", bind)).includes("harbour gate");
  expect(moved, "precondition: the binding moved the authority epoch inside the request").toBe(true);
  // A second request, where a teammate joins while its body is read: the owner's own record still reads.
  const joins = () => { const before = recallAuthorityEpoch(database()); live = TASKED_JOINED; reconcileMemoryRoster(TASKED_JOINED); moved &&= recallAuthorityEpoch(database()) > before; };
  const own = (await getText("own", joins)).includes("green ledger");
  expect(moved, "precondition: the teammate joining moved the authority epoch inside the second request").toBe(true);
  expect({ own, bound }, "each epoch move inside its request: the owner's own record reads, the person-bound task's record does not").toEqual({ own: true, bound: false });
}, 60_000);

it("E5 the owner's search survives an unrelated epoch move while it awaits its helper, after the route's first check passed", async () => {
  await freshStore();
  // search.ts swallows a helper throw (keyword fallback), so the move is recorded here and asserted after, never thrown inside the helper.
  let moved = false;
  const joins = () => { const before = recallAuthorityEpoch(database()); live = JOINED; reconcileMemoryRoster(JOINED); clearMemorySearchCache(); moved = recallAuthorityEpoch(database()) > before; };
  const answer = await search(undefined, { whileHelper: joins });
  expect(moved, "precondition: the teammate joining moved the authority epoch while the helper answered").toBe(true);
  expect(answer, "the owner's recall still answers when the epoch moves while the helper answers").toEqual(expect.arrayContaining(["shed"]));
}, 60_000);
