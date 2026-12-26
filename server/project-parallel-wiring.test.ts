// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { automationForTurn, automationRunForTurn } from "./message-automation.ts";
import { LimitApplications, OwnerLimitContinuations, initializeOwnerLimitStorage } from "./owner-limit-continuation.ts";
import { storedSender } from "./bot-read.ts";
import { WritetimeFixture } from "./memory/testing/writetime-fixture.ts";
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
it("a 429 retry reuses exactly one persisted user prompt for its request", () => {
  // Execute the actual startTurn selection and append block with a tiny store.
  const start = source.indexOf("  let userMessage = opts?.userMessage");
  const end = source.indexOf("  if (opts?.projectCardRun) {", start);
  // Lane D: the block also stamps the automation origin, so its helpers are passed in too.
  const append = (...args: unknown[]) => new Function("opts", "store", "threadId", "text", "turnImages", "routineRunPrompt", "randomUUID", "automationForTurn", "automationRunForTurn", "routines", "commsDepth", "storedSender", ts.transpileModule(source.slice(start, end) + "return userMessage;", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...args, automationForTurn, automationRunForTurn, undefined, 0, storedSender);
  const messages: any[] = [];
  const store = { messagesFor: () => messages, scanNewest: (_thread: string, visit: (m: any) => boolean) => { for (let at = messages.length - 1; at >= 0; at -= 1) if (visit(messages[at])) return true; return false; }, appendMessage: (_thread: string, m: any) => { const row = { ...m, id: `m${messages.length}` }; messages.push(row); return row; } };
  const opts = { projectCardRun: { request: { id: "request" } } };
  const first = append(opts, store, "desk", "Work on card 1", { promote: () => [] }, undefined, () => "uuid");
  const retry = append(opts, store, "desk", "Work on card 1", { promote: () => [] }, undefined, () => "uuid");
  expect(messages.filter(m => m.role === "user" && m.requestId === "request")).toHaveLength(1);
  expect(retry.id).toBe(first.id);
  expect(first.automation).toEqual({ kind: "card" });
});

it("project route interrupt fences request identity and forwards the active generation", async () => {
  const begin = source.indexOf("async function interruptProjectTarget(");
  const end = source.indexOf("async function interruptDirectThread(", begin);
  const code = ts.transpileModule(source.slice(begin, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const direct = new Map([["desk", { botId: "a", generation: "current" }]]);
  const bindings = new Map([["current", "request-b"], ["old", "request-a"]]);
  const interrupt = vi.fn(), prepareBackoffCancellation = vi.fn();
  let state = "running";
  const apply = new Function("directRuns", "internalTurnOwners", "turnRequestByGeneration", "projectCardExecutor", "interruptDirectThread", "roomRequest", "database", code + "return interruptProjectTarget;")(direct, new Map(), bindings, { prepareBackoffCancellation }, interrupt,
    () => ({ state, toBotId: "a", targetThreadId: "desk" }), () => ({}));
  const target = { id: "card-a", assigneeBotId: "a", deskThreadId: "desk", requestId: "request-a" };
  await apply(target); expect(interrupt).not.toHaveBeenCalled();
  state = "queued"; await apply({ ...target, backoff: true }); expect(prepareBackoffCancellation).toHaveBeenCalledWith("request-a"); expect(interrupt).not.toHaveBeenCalled();
  state = "running"; bindings.set("current", "request-a"); await apply(target);
  expect(interrupt).toHaveBeenCalledExactlyOnceWith("a", "desk", "current");
});
it.each([true, false])("direct Stop fences the project request before revoking dispatch ownership (binding present: %s)", bound => {
  const begin = source.indexOf("function cancelDirectTurnDispatch(");
  const end = source.indexOf("\n/**", begin);
  const code = ts.transpileModule(source.slice(begin, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const requestStop = vi.fn(); const bindings = new Map(bound ? [["generation", "request"]] : []);
  const stop = new Function("directRuns", "internalTurnOwners", "turnRequestByGeneration", "projectCardExecutor", "revokeInternalGeneration", "directTurnDispatchClaims", "recordMemorySettlement", "markCancelledProviderHandshake", "workAdmission", "noteStopPressed", code + "return cancelDirectTurnDispatch;")(
    { get: () => ({ botId: "a", generation: "generation" }), cancel: vi.fn() }, new Map([["desk", { botId: "a", generation: "generation" }]]), bindings, { requestStop },
    () => { expect(requestStop).toHaveBeenCalledWith("request", undefined); bindings.clear(); }, new Map(), vi.fn(), vi.fn(), { liveTurns: () => [{ botId: "a", threadId: "desk", requestId: "request" }] }, vi.fn());
  // the owner's own Stop carries no server note: the card says "Stopped by you"
  stop("a", "desk"); expect(requestStop).toHaveBeenCalledExactlyOnceWith("request", undefined);
});

it("a reserved backoff slot contributes no live work to the budget", () => {
  const begin = source.indexOf("  running:()=>{", source.indexOf("const projectBudgetGate ="));
  const end = source.indexOf("\n  line:", begin);
  const code = ts.transpileModule(`const opts={${source.slice(begin,end)}};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const deps = { workAdmission: { liveTurns: () => [{ requestId: "retry", groupId: "g", botId: "a", threadId: "desk", startedAt: Date.now() - 5000 }] }, projectUsageTurns: new Map(), projectUsagePending: new Map(), internalTurnOwners: new Map(), turnRequestByGeneration: new Map(), database: () => ({}), roomRequest: () => ({ id: "retry", state: "queued", dispatchedAt: 100, ownerWaitMs: 0, waitingSince: null }) };
  expect(new Function(...Object.keys(deps), code + "return opts.running();")(...Object.values(deps))).toEqual([]);
});
it("an interrupt never crosses a generation replacement during browser cleanup", async () => {
  const begin = source.indexOf("async function interruptDirectThread(");
  const end = source.indexOf("\n/**", begin);
  const code = ts.transpileModule(source.slice(begin, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let generation = "first"; const interruptTurn = vi.fn();
  // The real owner-limit registries index.ts declares beside the interrupt seam; Stop cancels both.
  const fixture = new WritetimeFixture(); initializeOwnerLimitStorage(fixture.db);
  const ownerLimitContinuations = new OwnerLimitContinuations(() => true), limitApplications = new LimitApplications(() => fixture.db);
  const deps = { noteStopPressed: vi.fn(), ownerLimitContinuations, limitApplications, replyState: { invalidate: vi.fn() }, callSpeech: { invalidate: vi.fn() }, directRuns: { get: () => ({ generation }) }, internalTurnOwners: new Map(), botForDirectThread: () => ({ modelSelection: { instanceId: "fake" } }),
    cancelDirectTurnDispatch: () => ({ phase: "dispatching" }), releaseBrowserCapabilityForThread: async () => { generation = "replacement"; },
    registry: { get: () => ({ adapter: { interruptTurn } }) }, closeOpenApprovals: vi.fn(), stopCloseConfirmed: () => true,
    // bot email (4.5): the Stop hands the stopped generation to email's own withdraw rule (off here)
    stopEmailForTurn: vi.fn(async () => undefined), emailRuntime: {}, browserExtension: undefined, emailGeneration: () => 0,
    sealDirectAttempts: vi.fn(), randomUUID: () => "stop-receipt", ownWriteHolds: { stop: vi.fn() }, bus: { captureTurnCancellation: () => vi.fn() },
    refusedTurnOf: () => undefined, ownedRefusalOf: () => undefined, stopInterrupts: new Map(), // LLS: no ledger refusal here
    stopWithoutEngineTurn: { arm: vi.fn(), noteArmed: vi.fn(), note: vi.fn(), dispatching: () => false } }; // 1.0.20 STOP-CHIP: the stop line of a run with no engine turn (its own witnesses: stop-chip-phases-1020-api)
  const interrupt = new Function(...Object.keys(deps), code + "return interruptDirectThread;")(...Object.values(deps));
  try { await interrupt("a", "desk", "first"); expect(interruptTurn).not.toHaveBeenCalled(); } finally { fixture.close(); }
});

it("a stale backoff target interrupts its matching live generation", async () => {
  const begin = source.indexOf("async function interruptProjectTarget("), end = source.indexOf("async function interruptDirectThread(", begin);
  const code = ts.transpileModule(source.slice(begin, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const interrupt = vi.fn();
  const deps = { directRuns: new Map([["desk", { botId: "a", generation: "retry" }]]), internalTurnOwners: new Map(),
    turnRequestByGeneration: new Map([["retry", "request"]]), projectCardExecutor: { prepareBackoffCancellation: vi.fn() },
    interruptDirectThread: interrupt, database: () => ({}), roomRequest: () => ({ state: "running", toBotId: "a", targetThreadId: "desk" }) };
  const apply = new Function(...Object.keys(deps), code + "return interruptProjectTarget;")(...Object.values(deps));
  await apply({ id: "card", requestId: "request", backoff: true, assigneeBotId: "a", deskThreadId: "desk" });
  expect(interrupt).toHaveBeenCalledExactlyOnceWith("a", "desk", "retry");
});
