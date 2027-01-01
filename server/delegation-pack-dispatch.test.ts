// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Recall-view producer: recall-scope; delegation fixture consumer: r2-delegation.
import { continuationAnchor, continuationInputIsOwners } from "./continuation.ts";
import { mkdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database, transaction } from "./database.ts";
import { appendMessage, closeMessageDb, readMessage, readActiveLeafOrNewest, setActiveLeaf } from "./message-db.ts";
import { branchRows } from "./branch-store.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { packLoan, reconcileMemoryRoster, type MemoryRoster } from "./memory/policy.ts";
import { fixtureMemoryAccess } from "./testing/recall-access-fixture.ts";
import { setMemoryMode } from "./memory/repository.ts";
import { setExecutionStore } from "./execution-audience.ts";
import { prepareRetainedFence } from "./memory/send-fence.ts";
import { addTurnParents, closeTurnLineage, currentTurnLineage, openTurnLineage, writeSessionLineage } from "./memory/lineage-write.ts";
import { beginTurnLineage } from "./steer-lineage.ts";
import { readDelegationPack, releaseDelegationPacks, type PackReleaseHost } from "./thread-recall.ts";
import { noteHandoffPackLent } from "./delegations.ts";
import { buildPrompt, promptPart, noneRef } from "./memory/prompt-parts.ts";
import { messageOnlyPrompt, handoffFramePart, assertHandoffRecoveryCarriesTask } from "./memory/fence-recovery.ts";
import { EngineInputRevoked, assertEngineInput, fencedTurnInput } from "./drivers/engine-input.ts";
import { turnSucceeded, turnWorkWhole } from "./turn-outcome.ts";
import { TurnSubmissionBoundary } from "./turn-dispatch-guard.ts";
import { IndependentThreadRuns } from "./independent-thread-runs.ts";
import { RecallViewLost } from "./memory/recall-recovery.ts";
import { MemoryRefusalCauses, nextMemoryRebuild, turnRefusedLine, isOutsideInputSource, OUTSIDE_INPUT_REFUSED_LINE, turnRefusedSignInLine, submissionRefusalKind, MEMORY_REDISPATCH_ATTEMPTS } from "./memory/dispatch.ts";
import { EngineSignInOwed } from "./engine-signin-owed.ts";
import { once } from "./fold-steps.ts";
import { commitRevoke } from "./memory/revoke-commit.ts";
import { drainRevokeMarker } from "./memory/memory-revocation.ts";
import { beginOutsideTurn, markTurnOutside, turnOutsideRead } from "./email/external-marks.ts";
import { denyLookup } from "./memory/deny-read.ts";
import { threadRecallRoute } from "./thread-recall.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import type { Store, BotRecord } from "./store.ts";

// Execute the shipped index functions and callback expressions without booting its listener or engines.
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
function nodes(predicate: (n: ts.Node) => boolean) {
  const found: ts.Node[] = [];
  const walk = (n: ts.Node) => { if (predicate(n)) found.push(n); ts.forEachChild(n, walk); }; walk(ast); return found;
}
function evaluate(code: string, env: Record<string, unknown>) {
  return new Function(...Object.keys(env), ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(env));
}
function shippedFunction(name: string, env: Record<string, unknown>) {
  const node = nodes(n => ts.isFunctionDeclaration(n) && n.name?.text === name)[0];
  expect(node, `index must define ${name}`).toBeDefined();
  return evaluate(`${node!.getText(ast)}; return ${name};`, env);
}
/** 1.0.22: the late refusal callbacks name the sign-in through index.ts signInRefusedLine; the shipped one, over a real, empty mark set. */
const shippedSignInRefusedLine = (engineNameOf: (instance: unknown) => string) =>
  shippedFunction("signInRefusedLine", { engineSignInOwed: new EngineSignInOwed(), turnRefusedSignInLine, engineNameOf });
const put = (thread: string, id: string, text: string, parentId: string | null = null, extra = {}) =>
  appendMessage(thread, { id, role: "bot", kind: "text", text, parentId, at: 1000, ...extra });
let roster: MemoryRoster;
beforeEach(() => {
  vi.restoreAllMocks();
  let turn; while ((turn = currentTurnLineage("destination"))) closeTurnLineage(turn);
  closeMessageDb(); closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  roster = { memoryRosterRevision: 1, bots: [{ id: "sable", name: "Sable", threadId: "source", tasks: [{ threadId: "source" }] },
    { id: "ember", name: "Ember", threadId: "destination", tasks: [{ threadId: "destination" }] }], groups: [] };
  setExecutionStore({ bots: roster.bots, groups: [], bot: (id: string) => roster.bots.find(b => b.id === id) } as unknown as Store);
  reconcileMemoryRoster(roster); setMemoryMode("active");
  put("source", "lent", "Juniper is the restaurant."); put("source", "leaf", "Newest line", "lent");
  put("destination", "own", "Owner note");
  database().prepare("INSERT INTO pending_delegations(id,source_thread_id,to_bot_id,from_bot_id,phase,item,origin,target_thread_id,started_at) VALUES('job','source','ember','sable','started','{}','owner','destination',1)").run();
  database().prepare("INSERT INTO delegation_packs(id,delegation_id,source_thread_id,source_bot_id,target_bot_id,destination_thread_id,refs,prepared,cut_at,created_at) VALUES('pack','job','source','sable','ember','destination','[\"lent\"]','[]',1000,1000)").run();
});
afterAll(() => { closeMessageDb(); closeDatabase(); setExecutionStore({ bots: [], groups: [], bot: () => undefined } as unknown as Store); });
useOutsideStoreFixture();

function rig(opts: { packSuppressed?: true } = {}, lend = true, retained = false) {
  const registry = new InternalCapabilities(); registry.begin("ember", "destination", "g");
  const token = registry.mint({ botId: "ember", threadId: "destination", generation: "g", depth: 0, kind: "memory", skillAuthoring: false });
  const claim = registry.resolve(`Bearer ${token}`)!;
  const turn = openTurnLineage(database(), { threadId: "destination", turnId: "turn" });
  const lineage = beginTurnLineage({ threadId: "destination", botId: "ember", roots: { roots: new Set(), over: false }, instanceId: "codex", generation: "g", turn, startGeneration: 0, shown: [], withheldNow: () => false });
  // The retained ledger reads through the reader the production fence binds (prepareRetainedFence); without it every check refuses as lookup-error.
  if (retained) prepareRetainedFence(turn, { audience: null }, () => {}, database());
  const state = { calls: 0, released: new Map<string, string>(), sealed: false };
  beginOutsideTurn("destination", "codex", "g", false);
  const host: PackReleaseHost = { claim, access: () => fixtureMemoryAccess(registry, claim, () => roster), lineage: () => lineage,
    active: () => registry.isActive(claim), ownerGeneration: () => "g", state: () => state, seal: vi.fn(), ...opts,
    turn: () => ({ generation: "g", driverKind: "codex", delegationId: "job", isUnattended: () => false }) };
  let refused = false;
  const counts: string[] = [];
  const makeGuard = shippedFunction("delegationPackGuard", { noteHandoffPackLent, internalCapabilities: registry, database, transaction, readDelegationPack, packLoan,
    readActiveLeafOrNewest, branchRows, readMessage, EngineInputRevoked, console: { warn: (line: string) => counts.push(line) } });
  const released = lend ? releaseDelegationPacks(["pack"], host) : null;
  const guard = makeGuard(released?.bindings ?? [], host, () => { refused = true; });
  const prompt = buildPrompt(turn, [promptPart("note", [noneRef("murage")]), ...(released?.parts ?? [])]);
  const boundary = new TurnSubmissionBoundary(), submitted = vi.fn(), bytes: string[] = [];
  // Extract the actual direct-turn closure, including its ordering relative to submitted().
  const before = nodes(n => ts.isPropertyAssignment(n) && n.name.getText(ast) === "beforeSubmit")[0] as ts.PropertyAssignment;
  const validation = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "validateDirectSubmission")[0] as ts.VariableDeclaration;
  // c2661cb14b added this private continuation fence to the extracted closure.
  // Ordinary delegation has no backup dispatch; an invalid active dispatch still refuses.
  const limitActiveDispatches = new Map();
  const validateOwnerLimitDispatch = shippedFunction("validateOwnerLimitDispatch", {
    limitActiveDispatches, ownerLimitSnapshot: () => null, DirectTurnSetupCancelled: Error,
  });
  const validationEnv = { assertEngineInput, directPrompt: prompt, directFence: { reader: { audience: null }, ...(retained ? { retained: turn } : {}), onRefused: (e: unknown) => boundary.refuse(e) },
    dispatchClaimId: "g", validateOwnerLimitDispatch, memoryState: () => ({ mode: "active" }), directStoredMemoryMode: "active", directMemoryModeMoved: () => false /* 1.0.22 heldrest C: the mode above never moves (shipped: mode moved && !directMessageOnly) */, recallReadiness: {}, assertMemoryPinsAtSubmission: () => {}, submissionBoundary: boundary, packGuard: guard, limitTurns: { assertCanSubmit: () => {} },
    assertCursorNotSealed: () => {}, store: { taskByThread: () => ({}) }, bot: { id: "ember" }, threadId: "destination", instanceId: "codex", resumeCursor: undefined,
    providerRouteIsCurrent: () => true, providerRoute: undefined, assertBackupStillUsable: () => {}, turnSelection: {}, opts: { delegationRun: { submitted } },
    trace: { mark: () => {} }, memoryReceipt: undefined };
  const validateDirectSubmission = evaluate(`return (${validation.initializer!.getText(ast)});`, validationEnv);
  const beforeSubmit = evaluate(`return (${before.initializer.getText(ast)});`, { ...validationEnv, validateDirectSubmission });
  const input = fencedTurnInput({ threadId: "destination", prompt, beforeSubmit } as any, { reader: { audience: null }, ...(retained ? { retained: turn } : {}), onRefused: e => boundary.refuse(e) });
  const write = () => { input.beforeSubmit!(); bytes.push(input.text); };
  return { host, registry, turn, lineage, released, guard, boundary, write, bytes, submitted, counts, limitActiveDispatches, refused: () => refused };
}

describe("direct pack write boundary", () => {
  // Producer: r2-delegation-b engine-input; consumer: r2-delegation-b.
  it.each(["beforePrepare", "beforeSubmit"] as const)("%s refuses revoked context before caller bookkeeping", hook => {
    const r = rig();
    const beforeSubmit = vi.fn(), beforePrepare = vi.fn();
    const prompt = buildPrompt(r.turn, r.released!.parts);
    const input = fencedTurnInput({ threadId: "destination", prompt, beforeSubmit, beforePrepare } as any,
      { reader: { audience: null } });
    commitRevoke(database(), { kind: "line", threadId: "source", messageIds: ["lent"], cause: "forget" });
    expect(() => input[hook]!()).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(beforeSubmit).not.toHaveBeenCalled(); expect(beforePrepare).not.toHaveBeenCalled();
  });

  it.each(["beforePrepare", "beforeSubmit"] as const)("%s rechecks context invalidated by a caller hook", hook => {
    const r = rig();
    const revoke = vi.fn(() => { commitRevoke(database(), { kind: "line", threadId: "source", messageIds: ["lent"], cause: "forget" }); });
    const prompt = buildPrompt(r.turn, r.released!.parts);
    const input = fencedTurnInput({ threadId: "destination", prompt, [hook]: revoke } as any,
      { reader: { audience: null } });
    const engine = vi.fn();
    expect(() => { input[hook]!(); engine(input.text); }).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(revoke).toHaveBeenCalledOnce(); expect(engine).not.toHaveBeenCalled();
  });

  it("an invalid owner backup dispatch refuses before delegation submission", () => {
    const r = rig({}, false);
    r.write(); expect(r.submitted).toHaveBeenCalledOnce();
    r.bytes.length = 0; r.submitted.mockClear();
    r.limitActiveDispatches.set("g", { application: { snapshot: { botId: "ember", generation: "g", sourceMessageId: "own" } } });
    expect(r.write).toThrow("backup continuation stopped before submission");
    expect(r.bytes).toEqual([]); expect(r.submitted).not.toHaveBeenCalled();
  });
  // Policy also checks binding/anchor facts. Independent live oracles isolate each guard so deleting a redundant guard is caught too.
  it.each(["G1", "G2", "G3", "G4", "G5"])("T-WRITE guard mutant: removing %s permits its refused fixture", changed => {
    let changedNow = false, refused = false;
    const messages: string[] = [], prepared = vi.fn();
    const binding = { packId: "pack", destinationThreadId: "destination", sourceThreadId: "source", generation: "g", driverKind: "codex",
      sourceLeafId: "old", refs: [{ id: "lent", mrow: 1 }], anchor: { messageId: "anchor", mrow: 2 } };
    const make = shippedFunction("delegationPackGuard", { noteHandoffPackLent,
      internalCapabilities: { activeGeneration: () => changedNow && changed === "G1" ? "new" : "g" },
      readDelegationPack: () => ({ destination_thread_id: "destination", refs: changedNow && changed === "G3" ? [] : ["lent"], prepared: [] }),
      packLoan: () => changedNow && changed === "G2" ? null : { sourceThreadId: "source" },
      readActiveLeafOrNewest: () => "new", branchRows: (thread: string) => ({ contains: () => !(changedNow && (changed === "G4" ? thread === "source" : changed === "G5" && thread === "destination")) }),
      readMessage: () => ({ packId: "pack", automation: { kind: "delegation" } }),
      transaction: (go: (db: unknown) => void) => go({ prepare: () => ({ run: prepared }) }),
      EngineInputRevoked, console: { warn: (line: string) => messages.push(line) },
    });
    const guard = make([binding], { access: () => ({ threadId: "destination", generation: "g" }), turn: () => ({ generation: "g", driverKind: "codex" }) }, () => { refused = true; });
    guard.assertCurrent(); expect(prepared).toHaveBeenCalledOnce(); prepared.mockClear();
    changedNow = true;
    expect(() => guard.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED"); expect(refused).toBe(true);
    expect(prepared).not.toHaveBeenCalled(); expect(messages).toEqual([`[deleg.pack.withdrawn] reason=${changed}`]);
  });

  it.each(["G1", "G2", "G3", "G4", "G5"])("T-WRITE: %s alone blocks provider bytes and submission", guard => {
    const r = rig();
    if (guard === "G5") {
      put("destination", "anchor", "Delegated note", "own", { automation: { kind: "delegation" }, packId: "pack" });
      const mrow = Number(database().prepare("SELECT rowid AS n FROM messages WHERE thread_id='destination' AND id='anchor'").get()!.n);
      r.host.turn = () => ({ generation: "g", driverKind: "codex", anchor: { messageId: "anchor", mrow }, isUnattended: () => false });
      // The guard receives the replay binding, not a fabricated first-turn shortcut.
      const replay = releaseDelegationPacks(["pack"], r.host)!;
      const make = shippedFunction("delegationPackGuard", { noteHandoffPackLent, internalCapabilities: r.registry, database, transaction, readDelegationPack, packLoan, readActiveLeafOrNewest, branchRows, readMessage, EngineInputRevoked, console });
      r.guard.assertCurrent = make(replay.bindings, r.host, () => {}).assertCurrent;
    }
    r.write(); expect(r.bytes[0]).toContain("Juniper"); expect(r.submitted).toHaveBeenCalledOnce();
    r.bytes.length = 0; r.submitted.mockClear();
    if (guard === "G1") r.registry.begin("ember", "destination", "new");
    if (guard === "G2") database().prepare("UPDATE pending_delegations SET phase='fresh'").run();
    if (guard === "G3") database().prepare("UPDATE delegation_packs SET refs='[]',prepared='[]'").run();
    if (guard === "G4") { put("source", "fork", "Other branch"); setActiveLeaf("source", "fork"); }
    if (guard === "G5") { put("destination", "fork", "Other branch"); setActiveLeaf("destination", "fork"); }
    expect(r.write).toThrow("MEMORY_CONTEXT_REVOKED"); expect(r.bytes).toEqual([]); expect(r.submitted).not.toHaveBeenCalled();
  });

  it("T-WRITE-APPEND: a new leaf that keeps every retained row passes", () => {
    const r = rig(); put("source", "append", "More context", "leaf"); r.write(); expect(r.bytes[0]).toContain("Juniper");
  });

  it("T-PREPARED: guard pass records ids even when a later check refuses; a storage error permits the write", () => {
    const r = rig(); expect(readDelegationPack("pack")!.prepared).toEqual([]);
    r.boundary.alsoCheck(() => { throw new Error("later check"); });
    expect(r.write).toThrow("later check"); expect(readDelegationPack("pack")!.prepared).toEqual(["lent"]);
    database().exec("CREATE TRIGGER fail_prepared BEFORE UPDATE OF prepared ON delegation_packs BEGIN SELECT RAISE(FAIL,'fixture'); END");
    expect(() => r.guard.assertCurrent()).not.toThrow(); expect(r.counts.join(" ")).toContain("deleg.pack.prepared_unrecorded");
  });

  it("T-FENCE: exact pack refs reach the direct buildPrompt; dropping only those refs fails this assertion", () => {
    const r = rig();
    const direct = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "directPrompt")[0] as ts.VariableDeclaration;
    const captured: any[] = [];
    evaluate(`${direct.getText(ast)};`, { buildPrompt: (_turn: unknown, parts: any[]) => { captured.push(...parts); }, turnLineage: r.turn,
      promptPart, noneRef, packRelease: r.released, memoryLastResort: false, memcoreNotes: "", ownShownIds: [], directOwnerAudience: true, resumeCursor: undefined, sessionReset: true, sessionLastLsn: null, sessionFirstLsn: null,
      threadId: "destination", turnShownRefs: [], workingBlock: "", learnedText: "", engineCommand: false, speakerCorrection: () => "", bot: { id: "ember" },
      skillCommandPart: { lineageOf: [] }, turnText: "note", withWorkingContext: (x: string) => x, withLearned: (x: string) => x, withVenues: (x: string) => x, withNowLine: (x: string) => x, venueBlock: "", nowLine: "" });
    expect(captured).toHaveLength(2); expect(captured[1].lineageOf).toEqual([{ kind: "line", threadId: "source", messageId: "lent" }]);
  });

  it("T-FENCE: forgetting a rendered ref refuses at the provider fence, without suppressing eligible future packs", () => {
    const r = rig(); r.write(); expect(r.bytes[0]).toContain("Juniper"); r.bytes.length = 0; r.submitted.mockClear();
    commitRevoke(database(), { kind: "line", threadId: "source", messageIds: ["lent"], cause: "forget" });
    expect(r.write).toThrow("MEMORY_CONTEXT_REVOKED"); expect(r.bytes).toEqual([]); expect(r.submitted).not.toHaveBeenCalled();
    expect(r.refused()).toBe(false); // the lineage fence precedes the pack guard
    drainRevokeMarker(database()); expect(releaseDelegationPacks(["pack"], r.host)).toBeNull();
  });

  // S1-HANDOFF: the retained-ledger check inside validateDirectSubmission runs before the delegation hand-off is durably recorded. The
  // prompt-scope check cannot see a withdrawn parent that the prompt never rendered, so only this ordering refuses it before submitted().
  it("T-FENCE-RETAINED: withdrawing an unrendered retained parent refuses before the delegation hand-off is recorded", () => {
    const r = rig({}, false, true);
    addTurnParents(r.turn, [{ kind: "line", threadId: "source", messageId: "lent" }]);
    commitRevoke(database(), { kind: "line", threadId: "source", messageIds: ["lent"], cause: "forget" });
    expect(r.write).toThrow("MEMORY_CONTEXT_REVOKED"); expect(r.bytes).toEqual([]); expect(r.submitted).not.toHaveBeenCalled();
  });

  it("T-FENCE-RETAINED control: the same retained turn without the revoke writes and records the hand-off once", () => {
    const r = rig({}, false, true);
    addTurnParents(r.turn, [{ kind: "line", threadId: "source", messageId: "lent" }]);
    r.write(); expect(r.bytes).toHaveLength(1); expect(r.submitted).toHaveBeenCalledTimes(1);
  });

  it.each(["pack", "recall"])("T-PARITY: %s records the same ancestry, outside mark and durable carry; after forget the lent line is withheld and the descendant stays shown (S1)", async mode => {
    beginOutsideTurn("source", "codex", "source-turn", false, 1000); markTurnOutside("source", "web page");
    const r = rig({}, mode === "pack");
    if (mode === "recall") {
      // Identical rows and marks, but in Ember's own thread: ordinary recall needs no cross-bot loan.
      roster.bots[1].tasks!.push({ threadId: "source" }); roster.bots.splice(0, 1); reconcileMemoryRoster(roster);
      r.host.state()!.released.set("lent", "source");
      let response: any;
      await threadRecallRoute("thread_read", { message_id: "lent", direction: "around", limit: 1 }, r.host.access()!, { ...r.host,
        yield: async () => {}, respond: (status, body, provenance) => {
          // The real response sink stages ancestry before release and commits on delivery.
          transaction(() => { addTurnParents(r.turn, provenance?.refs ?? []); provenance?.prepare?.(); provenance?.commit?.(); response = { status, body }; });
        } });
      expect(response.status).toBe(200); expect(JSON.stringify(response.body)).toContain("Juniper");
    }
    const key = { threadId: "destination", driverInstance: "codex", nativeSession: "session" };
    expect(transaction(db => writeSessionLineage(db, key, r.turn))).toBe(true);
    expect(r.turn.parents.filter(ref => ref.kind === "line")).toEqual([{ kind: "line", threadId: "source", messageId: "lent" }]);
    expect(r.lineage.sources).toEqual([{ threadId: "source", id: "lent", role: "bot" }]);
    expect(turnOutsideRead("destination")).toBe("memory");
    expect(Number(database().prepare("SELECT count(*) AS n FROM memory_lineage_carry WHERE child_kind=2").get()!.n)).toBe(1);
    expect(r.host.state()!.released.has("lent")).toBe(mode === "recall");
    put("destination", "reply", "Juniper booked", "own");
    expect(denyLookup(database(), { threadId: "destination", lines: [{ messageId: "reply", author: "generated" }] }, { audience: null }).get("reply")?.state).toBe("shown");
    // Compare both paths at the same deterministic point: the committed forget. P1: the lent line itself reads withheld inside the request;
    // S1 (SEAN-RULED :20686 (D)): the reply in another chat that carried it in is not chased and stays shown.
    commitRevoke(database(), { kind: "line", threadId: "source", messageIds: ["lent"], cause: "forget" }, { inline: false });
    expect(denyLookup(database(), { threadId: "source", lines: [{ messageId: "lent", author: "generated" }] }, { audience: null }).get("lent")?.state).toBe("withheld");
    expect(denyLookup(database(), { threadId: "destination", lines: [{ messageId: "reply", author: "generated" }] }, { audience: null }).get("reply")?.state).toBe("shown");
  });
});

function redispatchLiterals() {
  return nodes(n => ts.isCallExpression(n) && n.expression.getText(ast) === "startTurn" && n.arguments[2]?.getText(ast).includes("memoryRedispatch: attempt")) as ts.CallExpression[];
}
function directRelease(r: ReturnType<typeof rig>, opts: any, branchMessages: any[] = [], memoryLastResort = false, selectiveDropped = false) {
  const from = source.indexOf("      const packAnchors =");
  // 60b8718354 (merged e26e91e77d) hoisted directHumanInput to the turn's top; the pack release still ends at its guard, before the recall frame
  const to = source.indexOf("      const directRecallPrepared =", from);
  expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
  // The lent-picture collection (an await, covered by its own witnesses) sits between the pack release and its guard: skip it here
  const lentAt = source.indexOf("      const lent = await collectLentImages", from), guardAt = source.indexOf("      const packGuard =", lentAt);
  expect(lentAt).toBeGreaterThan(from); expect(guardAt).toBeGreaterThan(lentAt); expect(guardAt).toBeLessThan(to);
  return evaluate(`let packRefusedHere = false; ${source.slice(from, lentAt)}${source.slice(guardAt, to)}; return { packRelease, packGuard, refused: () => packRefusedHere };`, {
    opts, memoryLastResort, selectiveDropped, engineCommand: false, resumeCursor: undefined, sessionReset: true, branchMessages, userMessage: { id: "input" }, turnSender: undefined,
    database, threadId: "destination", bot: { id: "ember" }, dispatchClaimId: "g", instance: { driverKind: "codex" },
    internalCapabilities: r.registry, internalToken: () => r.registry.mint({ ...r.host.claim, depth: 0, skillAuthoring: false, kind: "memory" }), turnMemoryAccess: r.host.access,
    turnOutputRoots: new Map([["destination", r.lineage]]), internalTurnOwners: new Map([["destination", { generation: "g", threadRecall: r.host.state() }]]),
    store: { sealThread: () => {} }, isUnattended: () => false, releaseDelegationPacks, continuationAnchor, continuationInputIsOwners,
    delegationPackGuard: (bindings: any, host: any, refused: any) => shippedFunction("delegationPackGuard", { noteHandoffPackLent,
      internalCapabilities: r.registry, database, transaction, readDelegationPack, packLoan, readActiveLeafOrNewest, branchRows, readMessage, EngineInputRevoked, console,
    })(bindings, host, refused),
  });
}
it.each([0, 1])("T-WRITE-CHAIN / Codex setup + late refusal: site %s retains suppression through real takeover", async site => {
  const r = rig(); const runs = new IndependentThreadRuns<BotRecord>(); const bot = { id: "ember" } as BotRecord;
  let held = runs.admit("ember", "destination", bot, []);
  const marked: string[] = [];
  const rebuild = shippedFunction("rebuildRefusedDirectTurn", { settleRevokesForTurn: async () => true, settleRefusedFence: async () => true, database, directRuns: runs,
    memoryRefusalCauses: new MemoryRefusalCauses(), markLastResort: (id: string) => marked.push(id), lastResortMessages: new Set(), freeThreadAfterRebuild: () => {}, DirectRebuildCancelled: Error });
  const literal = redispatchLiterals()[site].arguments[2].getText(ast);
  const next = (opts: any, packRefusedHere: boolean, attempt: number) => evaluate(`return (${literal});`, { wakeInitiator: undefined, recallReadiness: {}, heldRecall: false, retrySteer: "edge", opts, packRefusedHere, attempt, threadId: "destination", userMessage: { id: "input" }, rebuildOf: held.generation,
    // 1.0.20 T1: the setup-failure rebuild literal reads the rebuild it runs for (a memory rebuild here: no setupRetry)
    rebuild: { attempt, lastResort: false } });
  put("source", "fork", "Off branch"); setActiveLeaf("source", "fork");
  // Codex swallows the closure's throw; assertNotRefused rethrows it during handback.
  try { r.write(); } catch { /* the adapter reports submission_refused */ }
  expect(() => r.boundary.assertNotRefused()).toThrow("MEMORY_CONTEXT_REVOKED");
  let opts = next({}, r.refused(), 1); expect(opts.packSuppressed).toBe(true);
  runs.holdForRebuild(held);
  await rebuild(held, { held: () => true }, "input", nextMemoryRebuild(0), async (takeOver: string) => { held = runs.admit("ember", "destination", bot, [], { takeOver }); });
  setActiveLeaf("source", "leaf"); r.host.packSuppressed = opts.packSuppressed;
  expect(releaseDelegationPacks(["pack"], r.host)).toBeNull();
  opts = next(opts, false, 2); // an unrelated memory refusal after a pack-free write
  expect(opts.packSuppressed).toBe(true); expect(marked).toEqual([]);
});

it("T-WRITE-THREE / T-WRITE-CAP: every replay pack stays suppressed across 600 settled inputs; fresh inputs stay eligible", () => {
  const r = rig(); const literal = redispatchLiterals()[0].arguments[2].getText(ast);
  const next = evaluate(`return (opts, packRefusedHere) => (${literal});`, { wakeInitiator: undefined, recallReadiness: {}, heldRecall: false, retrySteer: "edge", threadId: "destination", userMessage: { id: "input" }, attempt: 3, rebuildOf: "g",
    // 1.0.22 heldrest C: the literal reads the rebuild it runs for (an ordinary memory rebuild here: no message-only floor)
    rebuild: { attempt: 3, lastResort: true } });
  const original = next({}, true);
  const runs = new IndependentThreadRuns<BotRecord>(), bot = { id: "ember" } as BotRecord;
  const activeOriginal = runs.admit("ember", "destination", bot, []);
  let current = activeOriginal, eligible = true;
  const make = shippedFunction("delegationPackGuard", { noteHandoffPackLent,
    internalCapabilities: { activeGeneration: () => current.generation },
    readDelegationPack: () => ({ destination_thread_id: current.threadId, refs: ["lent"], prepared: [] }),
    packLoan: () => eligible ? { sourceThreadId: "source" } : null,
    readActiveLeafOrNewest: () => "leaf", branchRows: () => ({ contains: () => true }),
    transaction: (go: (db: unknown) => void) => go({ prepare: () => ({ run: () => {} }) }), EngineInputRevoked, console: { warn: () => {} },
  });
  // Other inputs really refuse and settle through the shipped guard and submission boundary. Their independent live policy
  // oracles keep the test bounded without creating 600 source histories; the original below still uses the SQLite renderer.
  for (let i = 0; i < 600; i++) {
    const held = runs.admit("ember", `other-${i}`, bot, []);
    current = held; eligible = true;
    let refused = false;
    const binding = { ...r.released!.bindings[0], destinationThreadId: held.threadId, generation: held.generation };
    const guard = make([binding], { access: () => ({ threadId: held.threadId, generation: held.generation }),
      turn: () => ({ generation: held.generation, driverKind: "codex" }) }, () => { refused = true; });
    const boundary = new TurnSubmissionBoundary();
    boundary.beforeSubmit(() => guard.assertCurrent());
    eligible = false;
    expect(() => boundary.beforeSubmit(() => guard.assertCurrent())).toThrow("MEMORY_CONTEXT_REVOKED");
    expect(next({}, refused).packSuppressed).toBe(true);
    runs.release(held);
  }
  expect(runs.current(activeOriginal)).toBe(true);
  expect(next(original, false).packSuppressed).toBe(true);
  for (const end of ["Stop", "settlement", "replacement"]) { expect(next({}, false).packSuppressed, end).toBeUndefined(); }
  const branch: any[] = [];
  let parent = "own";
  for (const id of ["p1", "p2", "p3"]) {
    database().prepare("INSERT INTO delegation_packs(id,delegation_id,source_thread_id,source_bot_id,target_bot_id,destination_thread_id,refs,prepared,cut_at,created_at) SELECT ?,?,source_thread_id,source_bot_id,target_bot_id,destination_thread_id,refs,prepared,cut_at,created_at FROM delegation_packs WHERE id='pack'").run(id, `job-${id}`);
    put("destination", `anchor-${id}`, "Delegated note", parent, { automation: { kind: "delegation" }, packId: id });
    branch.push(readMessage("destination", `anchor-${id}`)); parent = `anchor-${id}`;
  }
  const ready = directRelease(r, {}, branch);
  expect(ready.packRelease, "eligible replay packs").not.toBeNull();
  expect(ready.packRelease.bindings.map((b: any) => b.packId)).toEqual(["p3", "p2", "p1"]);
  expect(() => ready.packGuard.assertCurrent()).not.toThrow();
  put("source", "fork", "Other branch"); setActiveLeaf("source", "fork");
  expect(() => ready.packGuard.assertCurrent()).toThrow("MEMORY_CONTEXT_REVOKED"); expect(ready.refused()).toBe(true);
  setActiveLeaf("source", "leaf");
  expect(directRelease(r, original, branch).packRelease).toBeNull();
  expect(directRelease(r, {}, branch, true).packRelease).toBeNull();
  expect(directRelease(r, {}, branch, false, true).packRelease).toBeNull();
  expect(nextMemoryRebuild(1)).toMatchObject({ attempt: 2, lastResort: true });
  expect(nextMemoryRebuild(2)).toBeUndefined();
  delete r.host.packSuppressed; expect(releaseDelegationPacks(["pack"], r.host)?.lines).toBe(1);
});

it.each([["claude", false, false], ["claude", true, false], ["codex", false, false], ["claude", false, true], ["claude", true, true], ["codex", false, true]] as const)("T-POST-TOOL / Codex late refusal: %s tool=%s released=%s runs the shipped late-ticket settlement", async (driverKind, toolStarted, priorSubmissionReleased) => {
  const r = rig(); const runs = new IndependentThreadRuns<BotRecord>();
  const bot = { id: "ember" } as BotRecord; const held = runs.admit("ember", "destination", bot, []);
  const tickets = new Map(), cards: any[] = [], rebuilt: any[] = [];
  const causes = new MemoryRefusalCauses();
  const kind = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "refusalKind")[0] as ts.VariableDeclaration;
  const refusalKind = evaluate(`return (${kind.initializer!.getText(ast)});`, { submissionBoundary: r.boundary, submissionRefusalKind });
  const late = nodes(n => ts.isCallExpression(n) && n.expression.getText(ast) === "submissionBoundary.acceptedBy")[0] as ts.CallExpression;
  // Bind the shipped resend projection and attempt bookkeeping in this extracted scope.
  const resend = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "resendOfRow")[0] as ts.VariableDeclaration;
  const resendOfRow = evaluate(`return (${resend.initializer!.getText(ast)});`, {
    skipTranscript: new Set(["input"]), userMessage: { id: "input" }, threadId: "destination", bot,
  });
  const settleDirectAttempts = vi.fn();
  const callback = evaluate(`return (${late.arguments[0].getText(ast)});`, {
    isMemoryContextRevoked: (e: Error) => e.message === "MEMORY_CONTEXT_REVOKED", turnRefused: () => {}, threadId: "destination", userMessage: { id: "input" },
    instance: { driverKind }, opts: {}, engineCommand: null, nextMemoryRebuild, directRevokeRebuild: nextMemoryRebuild /* 1.0.22 heldrest C: no floor owed here */, engineNameOf: () => driverKind, lateMemoryRefusalLine: () => "Changed context",
    turnExhausted: () => {}, store: { messageById: readMessage, activeLeaf: readActiveLeafOrNewest, appendMessage: (_thread: string, row: any) => cards.push(row) }, murageLine: (row: any) => row,
    accepted: { turnId: "provider" }, turnFailureBuzzes: () => false, routineToken: undefined, MEMORY_REDISPATCH_ATTEMPTS,
    resendOfRow, settleDirectAttempts, dispatchClaimId: held.generation,
    once, turnRefusedLine, isOutsideInputSource, OUTSIDE_INPUT_REFUSED_LINE, signInRefusedLine: shippedSignInRefusedLine(() => driverKind), refusalKind, submissionBoundary: r.boundary, memoryRefusalCauses: causes,
    recordMemoryRefusal: (error: unknown) => causes.record("input", error, true),
    refusalCauseNote: () => "", lateMemoryRedispatches: tickets, console: { warn: () => {} },
    // this direct turn runs no hand-off: no watch entry, so the late ticket finalizes none (lateRebuildWatches stays empty)
    delegationWatch: new Map(), lateRebuildWatches: new Map(), finalizeDelegationWatch: vi.fn(),
    confirmedStopTurns: new Set(), stopTurnKey: (_thread: string, turnId: string) => turnId,
    wakeInitiator: undefined, endFollowUps: vi.fn(),
    boundHeldHandoffs: () => [], retrySteerFor: () => ({ retrySteer: "owner" }), ownerTurn: true,
    registerLateTicket: (id: string, ticket: unknown) => tickets.set(id, ticket), refusalNoted: false, engineChangeStoppedRuns: new WeakSet() /* fd5101fb59: no engine change stopped this run */,
    recallReadiness: { renewAfterContextChange: vi.fn() }, sealDirectAttempts: vi.fn(),
    run: held, admitted: { rejectionOwner: { current: () => true } }, directRuns: runs,
    rebuildRefusedDirectTurn: async (_held: unknown, _owner: unknown, _id: string, _rebuild: unknown, start: (g: string, attempt: number) => unknown) => { await start(held.generation, 1); return { kind: "started" }; },
    // 60b8718354 (merged e26e91e77d): the late rebuild also learns whether the owner is waiting on this direct input (this fixture: the owner's own text)
    directOwnerAudience: true, directHumanInput: "note", directOwnerWork: true,
    startTurn: async (_bot: string, _text: string, opts: any) => { rebuilt.push(opts); }, botId: "ember", text: "note", packRefusedHere: true,
  });
  // An unwritten refusal may rebuild with the pack suppressed; a released submission must never replay.
  if (priorSubmissionReleased) r.write();
  r.bytes.length = 0;
  r.boundary.acceptedBy(callback);
  put("source", "fork", "Other branch"); setActiveLeaf("source", "fork");
  if (driverKind === "codex") { try { r.write(); } catch { /* Codex settles submission_refused instead of rethrowing. */ } }
  else expect(r.write).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(() => r.boundary.assertNotRefused()).toThrow("MEMORY_CONTEXT_REVOKED"); expect(r.bytes).toEqual([]);
  const retry = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "retryUnsubmitted")[0]!;
  const release = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "releaseDirect")[0] as ts.VariableDeclaration;
  const releaseDirect = evaluate(`const ${retry.getText(ast)}; return (${release.initializer!.getText(ast)});`, { replacementOwnsThread: false, decideOwedNone: () => {},
    turnSucceeded, turnWorkWhole, successfulDecisionGenerations: new Set(), finishDirectAttemptEffects: vi.fn(),
    confirmFollowUpStop: vi.fn(), projectTurnLeases: { complete: vi.fn() },
    directRun: held, directRuns: runs, lateRedispatch: tickets.get("provider"), toolStartedThisTurn: toolStarted,
    replySpeakerTurns: { ended: () => {} }, event: { threadId: "destination", ok: false, stopReason: "submission_refused" }, releasedStop: false, bot,
    store: { taskByThread: () => ({ activity: "working" }), setTaskActivity: () => {} }, retryDelegationsWaitingOn: () => {}, drainQueuedSends: () => {},
    // 9121285721: the idle release also retries sign-in and credential card resumes that found the bot busy
    drainConnectorResumes: () => {}, drainSecretResumes: () => {},
    // H87: the idle release also retries browser Allows that found the bot busy
    browserExtension: { approvals: { drain: async () => {} } } });
  releaseDirect(); await Promise.resolve();
  if (toolStarted || priorSubmissionReleased) { expect(rebuilt).toEqual([]); expect(cards).toHaveLength(1); }
  else { expect(rebuilt).toHaveLength(1); expect(rebuilt[0].packSuppressed).toBe(true); expect(cards).toEqual([]); }
});

// comms "queues eight helpers" (1.0.20), third cause: the rebuilt helper's recall view was lost at acceptance (RecallViewLost, the roster moved),
// the shipped late callback left it with no ticket, and the fold carded it. A hand-off now rebuilds; any other turn keeps its card.
it.each([[true, "lost", true], [false, "lost", false], [true, "denied", false], [true, "revoked", true], [false, "revoked", true]] as const)("T-VIEW-LOST: hand-off=%s refusal=%s leaves a rebuild ticket=%s in the shipped late callback", async (handoff, refusalKindOf, ticketed) => {
  const r = rig(); const runs = new IndependentThreadRuns<BotRecord>();
  const bot = { id: "ember" } as BotRecord; const held = runs.admit("ember", "destination", bot, []);
  const tickets = new Map<string, any>(), rebuilt: any[] = [], recorded: unknown[] = [];
  const late = nodes(n => ts.isCallExpression(n) && n.expression.getText(ast) === "submissionBoundary.acceptedBy")[0] as ts.CallExpression;
  const opts = handoff ? { delegationRun: { id: "job", turnKey: "input" } } : {};
  const callback = evaluate(`return (${late.arguments[0].getText(ast)});`, {
    isMemoryContextRevoked: (e: Error) => e.message === "MEMORY_CONTEXT_REVOKED", turnRefused: () => {}, threadId: "destination", userMessage: { id: "input" },
    instance: { driverKind: "claude" }, opts, engineCommand: null, nextMemoryRebuild, directRevokeRebuild: nextMemoryRebuild /* 1.0.22 heldrest C: no floor owed here */, engineNameOf: () => "claude", lateMemoryRefusalLine: () => "Changed context",
    turnExhausted: () => {}, store: { appendMessage: () => {} }, murageLine: (row: any) => row, accepted: { turnId: "provider" }, turnFailureBuzzes: () => false,
    routineToken: undefined, isOutsideInputSource, OUTSIDE_INPUT_REFUSED_LINE, MEMORY_REDISPATCH_ATTEMPTS, resendOfRow: {}, settleDirectAttempts: vi.fn(), dispatchClaimId: held.generation, once, turnRefusedLine, signInRefusedLine: shippedSignInRefusedLine(() => "claude"),
    refusalKind: () => "before-submission", submissionBoundary: r.boundary, memoryRefusalCauses: new MemoryRefusalCauses(), recordMemoryRefusal: (error: unknown) => recorded.push(error),
    refusalCauseNote: () => "", console: { warn: () => {} }, registerLateTicket: (id: string, ticket: unknown) => tickets.set(id, ticket), refusalNoted: false, engineChangeStoppedRuns: new WeakSet() /* fd5101fb59: no engine change stopped this run */,
    confirmedStopTurns: new Set(), stopTurnKey: (_thread: string, turnId: string) => turnId,
    wakeInitiator: undefined, endFollowUps: vi.fn(),
    boundHeldHandoffs: () => [], retrySteerFor: () => ({ retrySteer: "edge" }), ownerTurn: false,
    recallReadiness: { renewAfterContextChange: vi.fn() }, sealDirectAttempts: vi.fn(), run: held, admitted: { rejectionOwner: { current: () => true } }, directRuns: runs,
    rebuildRefusedDirectTurn: async (_held: unknown, _owner: unknown, _id: string, rebuild: unknown, start: (g: string, attempt: number) => unknown) => { rebuilt.push(rebuild); await start(held.generation, 1); return { kind: "started" }; },
    directOwnerAudience: false, directHumanInput: undefined, directOwnerWork: false, startTurn: async () => {}, botId: "ember", text: "note", packRefusedHere: false,
    delegationWatch: new Map(), lateRebuildWatches: new Map(), finalizeDelegationWatch: vi.fn(), status: (name: string) => name, failureCodeFrom: (code: string) => code, RecallViewLost,
  });
  const refusal = refusalKindOf === "lost" ? new RecallViewLost() : new Error(refusalKindOf === "denied" ? "MEMORY_SCOPE_DENIED" : "MEMORY_CONTEXT_REVOKED");
  if (refusalKindOf === "lost") expect(refusal.message).not.toBe("MEMORY_CONTEXT_REVOKED");
  callback(refusal, { priorSubmissionReleased: false });
  expect(tickets.has("provider")).toBe(ticketed);
  expect(recorded).toEqual(ticketed ? [refusal] : []);
  if (!ticketed) return;
  // the first rebuild of the ladder, owed once; taking it runs the shipped rebuild
  expect(tickets.get("provider")).toMatchObject({ redispatch: true, owed: true });
  expect(runs.holdForRebuild(held)).toBe(true);
  tickets.get("provider").take("rebuild", runs.get("destination")); await Promise.resolve();
  expect(rebuilt).toEqual([{ attempt: 1, lastResort: false }]);
});

// comms "queues eight helpers" (1.0.20): a rebuilt helper took the last resort with only the static instruction, answered that, and its
// hand-off read done. The shipped recovery frame of a delegated turn is its own stored hand-off line, and with no such line it does not run.
it("T-REBUILD-TASK: a rebuilt delegated turn's last resort carries its hand-off line, and never runs without it", () => {
  put("destination", "handoff-line", "Delegated note: batch work 3", null, { role: "user", automation: { kind: "delegation" } });
  const render = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "renderRecoveryFrame")[0] as ts.VariableDeclaration;
  const task = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "recoveryTaskTurn")[0] as ts.VariableDeclaration;
  const taskTurn = (opts: object): boolean => evaluate(`return (${task.initializer!.getText(ast)});`, { opts });
  const frameOf = (opts: object, id = "handoff-line", wake: unknown = null) => evaluate(`return (${render.initializer!.getText(ast)});`, {
    opts, recoveryWakeFrame: () => wake, handoffFramePart, storedMessage: readMessage, threadId: "destination", userMessage: { id }, recoveryTaskTurn: taskTurn(opts),
  })();
  const frame = frameOf({ delegationRun: { id: "job", turnKey: "handoff-line" } });
  expect(frame).toEqual({ text: "Delegated note: batch work 3", lineageOf: [{ kind: "line", threadId: "destination", messageId: "handoff-line" }] });
  const prompt = messageOnlyPrompt(undefined, { rawHumanText: undefined, frame: "static frame", now: "time", serverFrame: frame });
  expect(prompt.text).toContain("batch work 3");
  expect(prompt.text).not.toContain("Stored context is unavailable");
  // the task is the hand-off's line, never relabelled as the owner's words or as Murage's own
  expect(prompt.parts[1].lineageOf.some((ref: { kind: string }) => ref.kind === "none")).toBe(false);
  // a turn that is not a hand-off keeps the static instruction; a card run or a wake keeps its own frame
  expect(frameOf({})).toBeNull();
  const own = promptPart("card frame", [noneRef("murage")]);
  expect(frameOf({ delegationRun: { id: "job", turnKey: "handoff-line" }, projectCardRun: { frame: () => own } })).toBe(own);
  // the line is gone: no frame, and the shipped guard refuses the run instead of sending the static instruction
  expect(frameOf({ delegationRun: { id: "job", turnKey: "missing" } }, "missing")).toBeNull();
  const guards = nodes(n => ts.isIfStatement(n) && n.thenStatement.getText(ast).startsWith("assertHandoffRecoveryCarriesTask("));
  expect(guards).toHaveLength(1);
  const guard = (env: { memoryLastResort: boolean; selectiveDropped: boolean; opts: object; recoveryFrame: unknown }) =>
    () => evaluate(guards[0].getText(ast), { assertHandoffRecoveryCarriesTask, ...env, recoveryTaskTurn: taskTurn(env.opts) });
  expect(guard({ memoryLastResort: true, selectiveDropped: false, opts: { delegationRun: { id: "job" } }, recoveryFrame: null })).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(guard({ memoryLastResort: false, selectiveDropped: true, opts: { delegationRun: { id: "job" } }, recoveryFrame: undefined })).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(guard({ memoryLastResort: true, selectiveDropped: false, opts: { delegationRun: { id: "job" } }, recoveryFrame: frame })).not.toThrow();
  expect(guard({ memoryLastResort: true, selectiveDropped: false, opts: {}, recoveryFrame: null })).not.toThrow();
  expect(guard({ memoryLastResort: false, selectiveDropped: false, opts: { delegationRun: { id: "job" } }, recoveryFrame: undefined })).not.toThrow();
  // MAIN RULING 2026-11-19: a routine run carries its own stored prompt line the same way; a card continuation's prompt is not a stored line
  // (its message is synthetic), so its recovery is refused with its card. Neither can run on the static instruction and read "ran".
  put("destination", "routine-line", "Routine fixture prompt", null, { role: "user", automation: { kind: "routine" } });
  for (const source of ["schedule", "manual", "webhook"]) {
    const routine = frameOf({ routineRunId: "run-1", automationSource: source }, "routine-line");
    expect(routine, source).toEqual({ text: "Routine fixture prompt", lineageOf: [{ kind: "line", threadId: "destination", messageId: "routine-line" }] });
    expect(messageOnlyPrompt(undefined, { rawHumanText: undefined, frame: "static frame", now: "time", serverFrame: routine }).text).not.toContain("Stored context is unavailable");
  }
  expect(guard({ memoryLastResort: true, selectiveDropped: false, opts: { routineRunId: "run-1" }, recoveryFrame: null })).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(guard({ memoryLastResort: true, selectiveDropped: false, opts: { routineRunId: "run-1" }, recoveryFrame: frameOf({ routineRunId: "run-1" }, "routine-line") })).not.toThrow();
  const cardFrame = frameOf({ cardContinuation: true }, "card-0b0f3a52-synthetic");
  expect(cardFrame).toBeNull();
  expect(guard({ memoryLastResort: true, selectiveDropped: false, opts: { cardContinuation: true }, recoveryFrame: cardFrame })).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(guard({ memoryLastResort: false, selectiveDropped: true, opts: { cardContinuation: true }, recoveryFrame: cardFrame })).toThrow("MEMORY_CONTEXT_REVOKED");
  expect(guard({ memoryLastResort: false, selectiveDropped: false, opts: { cardContinuation: true }, recoveryFrame: undefined })).not.toThrow();
  // a card continuation flag that is not exactly true, and a turn with a fresh human line, are not task turns
  expect([{ cardContinuation: false }, {}, { automationSource: "schedule" }].map(taskTurn)).toEqual([false, false, false]);
  // the guard sits before the prompt is built: nothing is sent first
  const built = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "directPrompt")[0];
  expect(guards[0].getStart(ast)).toBeGreaterThan(render.getStart(ast)); expect(guards[0].getEnd()).toBeLessThan(built.getStart(ast));
});

// Design v2 review clarification: publication must not mint through the pack callback either.
it("S1-T4: an attached pack during a held attempt never mints memory access", () => {
  const r = rig({}, false);
  const access = vi.spyOn(r.host, "access");
  const released = directRelease(r, { recallHeld: true, packId: "pack", delegationRun: { id: "job" } });
  expect(access).not.toHaveBeenCalled();
  const prompt = buildPrompt(r.turn, [promptPart("Fixture current input", [noneRef("owner-turn")]), ...(released.packRelease?.parts ?? [])]);
  const provider: string[] = [];
  const boundary = new TurnSubmissionBoundary();
  boundary.beforeSubmit(() => released.packGuard.assertCurrent()); provider.push(prompt.text);
  expect(provider).toEqual(["Fixture current input"]);
  expect(database().prepare("SELECT prepared FROM delegation_packs WHERE id='pack'").get()!.prepared).toBe('[]');
});
