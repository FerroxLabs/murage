// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The admission watch (upstream #1682, hand port) is only as safe as its
// wiring. turn-watchdog.test.ts proves what the watchdog does with a wait, a
// person, a setup latch and a generation; this file pins WHERE index.ts tells
// it so, because a false stall kills real work and nothing else would notice
// a wait that stopped being reported. Each assertion names the exemption it
// guards. (The stall ceiling is at least a minute, so an end-to-end stall
// test would add minutes per case; the behaviour itself is unit-tested.)
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureFunctionSource } from "./testing/runtime-source-fixture.ts";

// A Windows checkout has CRLF line endings; the patterns below are written with LF.
const SOURCE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8").replace(/\r\n/g, "\n");

/** The text of one top-level `function name(` or `async function name(`. */
function fn(name: string): string {
  return fixtureFunctionSource(SOURCE, name === "runGroupMemberTurn" ? "runGroupMemberTurnDispatch" : name);
}

describe("stall watchdog wiring (admission, exemptions, setup latch)", () => {
  it("holds direct turns to a one hour no-activity limit by default (LONGWORK-STALL-60), with the setup and heartbeat caps unmoved", () => {
    expect(SOURCE).toMatch(/const TURN_STALL_MS = Math\.max\(60_000, Number\(process\.env\.MURAGE_TURN_STALL_MS\) \|\| 60 \* 60_000\);/);
    expect(SOURCE).toMatch(/const TURN_SETUP_STALL_MS = Math\.max\(TURN_STALL_MS, Number\(process\.env\.MURAGE_TURN_SETUP_STALL_MS\) \|\| 60 \* 60_000\);/);
    expect(SOURCE).toMatch(/const TURN_HEARTBEAT_ONLY_MS = Math\.max\(TURN_STALL_MS, Number\(process\.env\.MURAGE_TURN_HEARTBEAT_ONLY_MS\) \|\| 60 \* 60_000\);/);
    // the quiet-command proxy starts from the same hour until the harness answers with the turn's own limit
    const proxy = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "computer-proxy.ts"), "utf8");
    expect(proxy).toContain("const DEFAULT_TURN_SILENCE_MS = 60 * 60_000;");
  });

  it("arms the direct watch at admission, in setup, under the turn's own generation", () => {
    const body = fn("startTurnAdmitting");
    const admit = body.indexOf("directRuns.admit(");
    const watch = body.indexOf('watchdog.watch(threadId, bot.id, { generation: dispatchClaimId, setup: true })');
    const firstWait = body.indexOf("await acquireDirectTurnSlot(run)");
    expect(admit).toBeGreaterThan(-1);
    expect(watch).toBeGreaterThan(admit);
    expect(watch).toBeLessThan(firstWait);
    // dispatch ends the setup latch instead of arming a second watch
    expect(body).toContain("watchdog.dispatched(threadId, bot.id, dispatchClaimId)");
    expect(body.match(/watchdog\.watch\(/g)).toHaveLength(1);
    // every setup exit lands in the catch, which settles only its own watch
    expect(body).toContain("watchdog.settle(threadId, dispatchClaimId)");
  });

  it("binds the direct watch to its own engine turn, so another turn's completion leaves it (and its open card) in place", () => {
    const body = fn("startTurnAdmitting");
    // once dispatch returns, alongside the capability and lease binds
    expect(body).toMatch(/projectTurnLeases\.bind\(threadId, dispatchClaimId, dispatch\.value\.turnId\);[\s\S]{0,300}watchdog\.bindProviderTurn\(threadId, dispatchClaimId, dispatch\.value\.turnId\);\s*(?:(?:bindProviderTurn\(turnLineage|replyState\.bind\(dispatchClaimId|callSpeech\.bind\(threadId, bot\.id, dispatchClaimId), dispatch\.value\.turnId\);\s*)*clearDirectTurnDispatch\(threadId, dispatchClaimId\);/);
    // the fold names the completing turn and the generation that sent it
    expect(SOURCE).toContain("watchdog.settleCompleted(event.threadId, event.turnId, completedGeneration);");
    expect(SOURCE).toContain("const completedGeneration = event.turnId ? internalCapabilities.dispatchingGeneration(event.threadId, event.turnId) : undefined;");
  });

  it("exempts a routine waiting for a thread slot", () => {
    const body = fn("acquireDirectTurnSlot");
    expect(body).toMatch(/watchdog\.waitingOn\(run\.threadId,"thread-slot",run\.generation\)/);
    expect(body).toMatch(/finally\{releaseStallWait\(\);\}/);
  });

  it("exempts computer, browser and working-folder claims held by another thread", () => {
    const body = fn("acquireDirectTurnResources");
    // the reason is the same kind the task shows as "waiting for ..."
    expect(body).toMatch(/releaseStallWait=watchdog\.waitingOn\(run\.threadId,waitingFor\.resource,run\.generation\)/);
    expect(body).toMatch(/\}finally\{\s*releaseStallWait\(\);/);
    // and every claim a direct turn makes goes through that helper
    const startTurn = fn("startTurnAdmitting");
    expect(startTurn).not.toMatch(/directRuns\.acquire\(/);
    expect(startTurn.match(/await acquireDirectTurnResources\(run,/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it("exempts waits that happen before admission: queued behind a room turn, coordination slots, capacity", () => {
    // A direct send while the bot speaks in a room is queued, not admitted.
    expect(SOURCE).toMatch(/if \(activeGroupTurnForBot\(currentAtStart\.id\)\) \{\s*return queueIt\(\);/);
    // Handoff capacity refuses instead of waiting inside a turn.
    expect(fn("holdCoordinationSlot")).not.toContain("watchdog");
    // A goal waiting for a busy teammate waits before the member turn runs.
    const goalStep = fn("runGroupGoalStep");
    expect(goalStep.indexOf("await waitForGroupGoalBot(")).toBeGreaterThan(-1);
    expect(goalStep).not.toContain("watchdog.watch(");
    // Only the two admission points ever arm a watch.
    expect(SOURCE.match(/watchdog\.watch\(/g)).toHaveLength(2);
  });

  it("exempts a person deciding: every request.opened, folder-trust cards included, holds the clock", () => {
    // MAIN RULING INT-CONFLICT-DEFAULT 1b4f75f181 / 1bdf426716c: pin the execution subscriber and its complete dispatcher; the wait wrapper retains the same generation/request watchdog call.
    // design1019-approval-attention: every request.opened still holds the clock, now as a generation/request-owned wait of
    // the attention module (unscoped requests keep the old direct call); resolution releases only the holder's own wait.
    expect(SOURCE).toContain('if (scope) approvalAttention.acquireWait(scope, event.requestId ?? "");');
    expect(SOURCE).toContain('else { unscopedRequestWaits.add(waitKey); setWaitingOnHuman(event.threadId, true, event.requestId); }');
    expect(fn("setWaitingOnHuman")).toContain("watchdog.setWaitingOnHuman(threadId, waiting, requestId, generation);");
    expect(SOURCE).toContain('watchdog.setWaitingOnHuman(event.threadId, false, event.requestId);');
    // MAIN ruling (design1019-approval-attention Q3): an unbound engine resolution is a strict no-op, so the release names only the
    // scope of the event's dispatch binding (no thread/request-id holder fallback).
    expect(SOURCE).toContain('approvalAttention.settleRequest(eventAttentionScope(event, false), event.requestId);');
    expect(SOURCE).not.toContain('approvalAttention.holderOf(event.threadId, event.requestId)');
    // an image approval card is keyed by its own request id too, through the shared generation-owned wait
    // q1026-browserbatch: the same watchdog wait; only the browser leg waits for the owner to be asked (attentionAsked).
    expect(fn("attentionWait")).toContain("setWaitingOnHuman(threadId, waiting, requestId, generation, !waiting);");
  });

  it("latches setup to its own ceiling, never shorter than the running one", () => {
    expect(SOURCE).toMatch(/const TURN_SETUP_STALL_MS = Math\.max\(TURN_STALL_MS,/);
    expect(SOURCE).toMatch(/setupStallMs: TURN_SETUP_STALL_MS,/);
  });

  it("caps a turn kept alive by tool heartbeats alone, never under the silence limit (#3328)", () => {
    expect(SOURCE).toMatch(/const TURN_HEARTBEAT_ONLY_MS = Math\.max\(TURN_STALL_MS,/);
    expect(SOURCE).toMatch(/heartbeatOnlyMs: TURN_HEARTBEAT_ONLY_MS,/);
    expect(SOURCE).toContain('watchdog.touch(event.threadId, { heartbeat: event.type === "item.updated" && event.itemType === "tool" });');
    expect(SOURCE).toContain('turn.stalledBy === "heartbeat-only"');
  });

  it("arms the room watch at the claim with a setup latch honoured before dispatch", () => {
    const body = fn("runGroupMemberTurn");
    const claim = body.indexOf("groupSpeakers.set(threadId, { botId: bot.id, name: bot.name, color: bot.color });");
    const latch = body.indexOf("unregisterSetupStall = roomStallCompletions.register(threadId, () => { setupStalled = true; });");
    const watch = body.indexOf("watchdog.watch(threadId, bot.id, { generation: internalGeneration, setup: true });");
    const honoured = body.indexOf("if (setupStalled) {");
    const outcome = body.indexOf("let outcome = await new Promise<GroupMemberTurnOutcome>");
    const swap = body.indexOf("unregisterSetupStall();\n    unregisterStall = roomStallCompletions.register(");
    expect(claim).toBeGreaterThan(-1);
    expect(latch).toBeGreaterThan(claim);
    expect(watch).toBeGreaterThan(latch);
    expect(honoured).toBeGreaterThan(watch);
    expect(honoured).toBeLessThan(outcome);
    // nothing yields between the latch check and the swap: the only awaits
    // are the stalled exit's own release and the Promise whose executor runs
    // synchronously up to the swap
    expect(body.slice(honoured, swap)).not.toMatch(/await (?!releaseUnstartedRoomTurn\(\)|new Promise<GroupMemberTurnOutcome>)/);
    expect(swap).toBeGreaterThan(outcome);
    expect(body).toContain("watchdog.dispatched(threadId, bot.id, internalGeneration, {");
    // every other exit clears the latch and this attempt's setup watch
    expect(body).toMatch(/\} finally \{\s*unregisterSetupStall\(\);\s*watchdog\.settleSetup\(threadId, internalGeneration\);/);
  });

  it("stops a room reply for silence on the owner's limit, never for duration", () => {
    const body = fn("runGroupMemberTurn");
    // 0.1.61: no absolute ceiling on a room turn that keeps working
    expect(SOURCE).not.toContain("RoomTurnDeadline");
    expect(body).toContain("const silenceMinutes = roomTurnTimeoutMinutes(cfg);");
    expect(body).toContain("const currentSilenceMinutes = () => openTools.limitMinutes(silenceMinutes);");
    expect(body).toContain("watchdog.dispatched(threadId, bot.id, internalGeneration, { stallMs: roomTurnSilenceMs(currentSilenceMinutes()) })");
    expect(body).toContain("const minutes = currentSilenceMinutes();");
    expect(body).toContain("roomTurnStallMessage(minutes, tail)");
    expect(body).toContain("return { name, ok: false }");
    expect(body).toContain("tool: stallTool()");
    // the room turn binds its engine turn to its watch, so a completion that
    // names another turn leaves the watch (and any open card) in place; if an
    // unbound completion cleared it first, the running turn re-arms and rebinds
    expect(SOURCE).toContain("watchdog.settleCompleted(event.threadId, event.turnId, completedGeneration);");
    expect(body).toContain("watchdog.bindProviderTurn(threadId, internalGeneration, dispatch.value.turnId);");
    // re-armed only when the watch is gone: re-arming a live watch would
    // restart its silence clock on another turn's completion
    expect(body).toMatch(/if \(e\.type === "turn\.completed" && !done && !watchdog\.watching\(threadId\)\) \{\s*watchdog\.dispatched\(threadId, bot\.id, internalGeneration, \{ stallMs: roomTurnSilenceMs\(currentSilenceMinutes\(\)\) \}\);\s*watchdog\.bindProviderTurn\(threadId, internalGeneration, providerTurnId\);/);
    // a stopped room turn on an engine without a close receipt is released by
    // its own terminal event
    expect(SOURCE).toContain("if (pendingRoomStop) { const turnId = event.turnId; queueMicrotask(() => pendingRoomStop.terminal(turnId)); }");
  });

  it("exempts a project write approval held for a folder another writer holds", () => {
    // SPEC-P 5.4 late writer: the ask waits "Waiting for the folder". That is
    // a wait, not silence, for a room reply and a direct turn alike.
    const body = fn("holdProjectWriteApproval");
    const held = body.indexOf('store.setTaskWaiting(claim.botId, event.threadId, { resource: "working-folder" });');
    expect(held).toBeGreaterThan(-1);
    expect(body).toContain('heldWriteWaits.set(key, watchdog.waitingOn(event.threadId, "working-folder", generation));');
    // the wait ends when the approval is shown, or when its turn is gone
    expect(body).toContain("endHeldWriteWait(key);");
    expect(SOURCE).toContain("endHeldWriteWaits(event.threadId);");
  });

  it("card work has no clock: its budget stops only its own turn, and an estimate is not clipped", () => {
    const body = fn("sendProjectUsageTurn");
    expect(body).toContain("interruptDirectThread(owner.botId, turn.threadId, owner.generation, reason?.note)");
    // a budget stop says so in the thread (not "Stopped by you"), only for its own turn
    expect(body).toContain("=== owner.generation) noteHostStoppedTurn(turn.threadId, owner.botId, reason.line);");
    // SPEC-P 5.4 (2026-09-29): no 30-minute cap anywhere
    expect(SOURCE).not.toContain("PROJECT_CARD_TURN_WORK_MINUTES");
    expect(SOURCE).not.toContain("CardWorkDeadline");
    expect(SOURCE).not.toContain("workCapMs");
    expect(SOURCE).toContain("stop:(groupId,goalId)=>{stopRunsOverBudget([...projectUsageTurns.values(),...projectUsagePending.values()],groupId,goalId);},");
  });

  it("a Stop during direct setup ends that setup's watch", () => {
    expect(fn("interruptDirectThread")).toContain("watchdog.settleSetup(threadId,run.generation)");
  });

  it("a computer command still printing or working is the turn's activity, on the turn's own claim", () => {
    // a computer route: minted per turn, checked active, owner-generation bound
    expect(SOURCE).toContain('["/api/internal/computer-control", "/api/internal/computer-activity",');
    const at = SOURCE.indexOf('if (path === "/api/internal/computer-activity") {');
    expect(at).toBeGreaterThan(SOURCE.indexOf("requireActiveInternal();\n      const routeRefusal"));
    const body = SOURCE.slice(at, SOURCE.indexOf("\n      }\n", at));
    expect(body).toContain("watchdog.touch(internalClaim.threadId);");
    expect(body).toContain("silenceMs: watchdog.silenceLimitMs(internalClaim.threadId)");
  });
});
