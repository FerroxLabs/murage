// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { projectThreads } from "./project-memory-tools.ts";
import { ProjectLateWrites } from "./project-run-events.ts";
import { accountPresentedProjectEvent } from "./project-usage-dispatch.ts";
import { noteStartupFileEvent } from "./engine-env.ts";
import { Ledger } from "./turn-settle.ts";
import { requestHoldsHumanWait } from "./request-wait.ts";
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
function nodes(test: (node: ts.Node) => boolean) {
  const found: ts.Node[] = [];
  function visit(node: ts.Node) { if (test(node)) found.push(node); ts.forEachChild(node, visit); }
  visit(ast); return found;
}
function evaluate(code: string, deps: Record<string, unknown>) {
  const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(deps), js)(...Object.values(deps));
}
it("brief route resolves project task threads and retained former-member desks", () => {
  const declaration = nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === "projectThreadIds")[0];
  expect(declaration).toBeDefined();
  const group = { id: "grp", threadId: "main", memberIds: ["current"], tasks: [{ threadId: "project-task" }] };
  const store = { groups: [group], bots: [{ id: "former", tasks: [{ threadId: "retained-desk", channelProjectDesk: { groupId: "grp" } }, { threadId: "foreign", channelProjectDesk: { groupId: "other" } }] }] };
  const threads = evaluate(`const ${declaration.getText(ast)}; return projectThreadIds;`, { group, store, projectThreads, projectMainThread: () => "main" });
  expect(new Set(threads)).toEqual(new Set(["main", "project-task", "retained-desk"]));
});
// 0.1.61: no turn has a duration deadline; only the silence watchdog holds
// for a presented card (a card run otherwise ends on Stop or its budget).
it("the watchdog waits only after folder-held approval presentation, including retries", () => {
  type Event = { type: string; threadId: string; turnId: string; requestId: string };
  const raw: Array<(e: Event) => void> = [], presented: Array<(e: Event) => void> = [];
  // the fold reads each event's audience from the real bus; no audience is under test here
  const bus = { subscribeExecution: (fn: (e: Event) => void) => { raw.push(fn); return () => {}; }, audienceFor: () => [], audienceMaskedFor: () => true, sourceForExecution: () => undefined };
  const presentedRequests = { subscribeExecution: (fn: (e: Event) => void) => { presented.push(fn); return () => {}; }, publish: (e: Event) => presented.forEach(fn => fn(e)) };
  const watchdog = { setWaitingOnHuman: vi.fn(), touch: vi.fn() };
  // index.ts routes a presented card through this helper, which also tells the run's browser execution it is waiting; the real declaration is extracted
  const helper = nodes(n => ts.isFunctionDeclaration(n) && n.name?.text === "setWaitingOnHuman")[0];
  expect(helper).toBeDefined();
  const browserExecutions = { waiting: vi.fn() };
  const directRuns = { get: () => undefined };
  const setWaitingOnHuman = evaluate(`${helper.getText(ast)}; return setWaitingOnHuman;`, { directRuns, browserExecutions, watchdog }) as (threadId: string, waiting: boolean, requestId?: string) => void;
  const calls = nodes(n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "subscribeExecution"
    && (n.arguments[0]?.getText(ast).includes("watchdog.setWaitingOnHuman") || n.arguments[0]?.getText(ast).includes("deadline.setWaitingOnHuman")));
  expect(calls).toHaveLength(1);
  // No admitted internal turn: the real eventAttentionScope finds no scope, so the wait is the thread's own (unscopedRequestWaits)
  const scopeOf = nodes(n => ts.isFunctionDeclaration(n) && n.name?.text === "eventAttentionScope")[0];
  expect(scopeOf).toBeDefined();
  const approvalAttention = { scopeOf: () => undefined, scopeFor: () => undefined, acquireWait: vi.fn(), settleRequest: vi.fn() };
  const eventAttentionScope = evaluate(`${scopeOf.getText(ast)}; return eventAttentionScope;`, { internalCapabilities: { dispatchingGeneration: () => undefined }, approvalAttention, internalTurnOwners: new Map() });
  const deps = { requestHoldsHumanWait, eventAttentionScope, approvalAttention, unscopedRequestWaits: new Set<string>(), bus, presentedRequests, watchdog, setWaitingOnHuman, browserExecutions, admittedLedgerLeases: new Map(), directRuns, terminalDispatchFor: () => undefined, terminalPreparations: new WeakMap(), shouldIgnoreProviderEvent: () => false, memoryDispatches: new Map(), lateProjectWrites: { complete: vi.fn() }, threadId: "room", providerTurnId: "turn" };
  calls.forEach(call => evaluate(call.getText(ast), deps));
  const begin = source.indexOf("const foldRuntimeEvent = (executionEvent: RuntimeEvent) => {");
  const end = source.indexOf("  const localVmTarget", begin);
  let held = true;
  const account = vi.fn();
  // callSpeech: D24's call speech coordinator; no call is live, so no provider turn feeds call speech here
  const fold = evaluate(`${source.slice(begin, end)} }; return foldRuntimeEvent;`, { ...deps, fluxMemoryCapture: { begin() {}, observe() {} }, fluxFirstTokenProbe: { observe() {}, begin() {} }, engineSignInResume: { observe() {} }, replyGuardContext: () => null, accountProjectEvent: account,
    callSpeech: { provider: () => undefined }, shellPrepared: new WeakMap(), shellPreparedRecord: new WeakMap(),
    // the real Rule 74a hook index.ts imports from engine-env.ts and calls for every permission event
    accountPresentedProjectEvent, holdProjectWriteApproval: () => held, noteStartupFileEvent });
  const approval = { type: "request.opened", threadId: "room", turnId: "turn", requestId: "approval" };
  raw.forEach(fn => fn(approval)); fold(approval);
  expect(watchdog.setWaitingOnHuman).not.toHaveBeenCalled();
  expect(account).not.toHaveBeenCalled();
  held = false; fold(approval);
  expect(watchdog.setWaitingOnHuman).toHaveBeenCalledExactlyOnceWith("room", true, "approval", undefined); // no scope, so no generation either
  const resolved = { ...approval, type: "request.resolved" };
  raw.forEach(fn => fn(resolved)); fold(resolved);
  expect(watchdog.setWaitingOnHuman).toHaveBeenLastCalledWith("room", false, "approval");
  expect(approvalAttention.acquireWait).not.toHaveBeenCalled();
});

it("retired provider output still releases only its matching late-write resources", () => {
  vi.useFakeTimers();
  try {
    const lateProjectWrites = new ProjectLateWrites(), release = vi.fn(), newerRelease = vi.fn(), retry = vi.fn();
    const identity = { threadId: "room", generation: "retired-generation", turnId: "retired-turn" };
    lateProjectWrites.add(identity, release); lateProjectWrites.retry(identity, "ask", retry);
    lateProjectWrites.add({ ...identity, generation: "new-generation", turnId: "new-turn" }, newerRelease);
    const callback = nodes(n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.getText(ast) === "bus.subscribeExecution"
      && !!n.arguments[0]?.getText(ast).includes("lateProjectWrites.complete"))[0] as ts.CallExpression;
    expect(callback).toBeDefined();
    const event = { type: "turn.completed", threadId: "room", turnId: "retired-turn", providerInstanceId: "fixture-instance" };
    const completionSource = { admission: {}, attachment: {} };
    const lease = { identity: { threadId: "room", dispatchGeneration: identity.generation }, providerTurnId: identity.turnId };
    const dispatch = nodes(n => ts.isFunctionDeclaration(n) && n.name?.text === "terminalDispatchFor")[0]!;
    const endHeldWriteWaits = vi.fn(), retireAttention = vi.fn();
    const ledger = new Ledger();
    evaluate(`${dispatch.getText(ast)}; const receive = ${callback.arguments[0].getText(ast)}; receive(event); receive(event);`, {
      observeOwnerLimitProvider: () => {}, isLedgerEventRefused: () => false,
      bus: { sourceForExecution: () => completionSource }, ledgerLeasesByAdmission: new WeakMap([[completionSource.admission, lease]]),
      ledgerCompletionSources: new WeakMap([[lease, completionSource]]), ledgerProviderInstances: new WeakMap([[lease, "fixture-instance"]]),
      registry: { get: () => undefined }, terminalPreparations: new WeakMap(),
      event, lateProjectWrites, endHeldWriteWaits, botOutsideWrites: { ledger }, memoryDispatches: new Map(), shouldIgnoreProviderEvent: () => true,
      pendingRoomStops: new Map(), endedLeaseTurns: new WeakMap(), projectTurnLeases: { bind: vi.fn(), heldByStop: () => false, complete: vi.fn() }, internalCapabilities: { activeGeneration: () => "new-generation", completeProviderTurn: vi.fn(), dispatchingGeneration: (_thread: string, turnId: string) => turnId === identity.turnId ? identity.generation : undefined }, retireAttention, internalTurnOwners: new Map(),
    });
    vi.advanceTimersByTime(250);
    expect(release).toHaveBeenCalledTimes(1);
    expect(newerRelease).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    // a held write approval's watchdog wait ends with its turn
    expect(endHeldWriteWaits).toHaveBeenCalledWith("room");
    // only the retired turn's own attention ends, never the newer generation's
    expect(retireAttention).toHaveBeenCalledWith("room", identity.generation);
    expect(retireAttention).not.toHaveBeenCalledWith("room", "new-generation");
  } finally { vi.useRealTimers(); }
});
