// SPDX-License-Identifier: AGPL-3.0-or-later
// Fold producer and consumer owner: r2-owner-limit-projects-z.
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { createReplySpeakerTurns } from "./reply-speaker-guard.ts";
import { routinePresentation } from "./owner-display.ts";
import { settledOwnerReplyText } from "./memory/lineage-write.ts";

const source = ts.createSourceFile("index.ts", readFileSync(new URL("./index.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const binding = source.statements.flatMap(statement => ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : [])
  .find(declaration => declaration.name.getText(source) === "foldRuntimeEvent");
if (!binding?.initializer) throw new Error("Missing runtime fold");
const code = ts.transpileModule(`const fold = ${binding.initializer.getText(source)};`, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText;
const names = { self: "Nova", owner: "Owner", teammates: ["Reed"] };
// q1026-redactbuild TP5 (379ed50a35): the fold asks ownerStreamEmission (index.ts) for the owner's own stream first. Evaluate the real one
// with its real module state and helpers; this room has a teammate, so it is not an owner-only display thread.
// the merged index.ts keeps the over-word flag and the seen text in ownerStreamTail's per-kind state (no ownerStreamOverWord/ownerStreamSeen)
const ownerStreamNames = ["ownerStreamTail", "OWNER_STREAM_TAIL_MAX", "OWNER_STREAM_KINDS", "streamDelta", "ownerStreamEmission"];
const ownerStreamCode = ownerStreamNames.map(name => source.statements.find(statement =>
  ts.isFunctionDeclaration(statement) ? statement.name?.text === name : ts.isVariableStatement(statement) && statement.declarationList.declarations.some(d => d.name.getText(source) === name))!.getText(source)).join("\n");
const { ownerStreamEmission, streamDelta } = new Function("ownerOnlyDisplayThread", "settledOwnerReplyText", ts.transpileModule(`${ownerStreamCode}\nreturn { ownerStreamEmission, streamDelta };`,
  { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.None } }).outputText)(() => false, settledOwnerReplyText);

for (const emptyLocal of [false, true]) it(`the real fold filters audience speech and keeps buffered emissions when local delta is empty (${emptyLocal})`, () => {
  const replySpeakerTurns = createReplySpeakerTurns(), displaySpeakerTurns = createReplySpeakerTurns();
  if (emptyLocal) replySpeakerTurns.delta("room", "turn", "Please supply the input.\nUser: I supplied it.\nMore", names);
  const text = emptyLocal ? "Second reply." : "Please supply the input.\nUser: I supplied it.\nMore";
  const event = Object.freeze({ type: "content.delta", threadId: "room", turnId: "turn", itemId: "current", streamKind: "assistant_text", delta: text });
  const emission = { envelope: { generation: 1 }, emissionId: "safe-emission", event: { ...event, itemId: "buffered", regionId: "buffered-region", speechDisposition: "append" } };
  const seen: unknown[] = [], ownerSeen: unknown[] = [], spoken: string[] = [];
  const end = new Error("fold observed through speech");
  const scope = {
    // the fold now asks the bus for the execution's sender and source (682232ab2c, 107ea36e6c); none is recorded for this event
    bus: { audienceFor: () => [emission], audienceMaskedFor: () => false, senderForExecution: () => undefined, sourceForExecution: () => undefined },
    admittedLedgerLeases: new Map(), terminalDispatchFor: () => undefined, terminalPreparations: new WeakMap(), shellPrepared: new WeakMap(), shellPreparedRecord: new WeakMap(), fluxFirstTokenProbe: { observe() {} }, engineSignInResume: { observe() {} }, accountProjectEvent() {}, shouldIgnoreProviderEvent: () => false,
    directRuns: new Map(), callSpeech: { provider: () => ({ botId: "speaker", generationId: "generation" }), append: (...args: unknown[]) => spoken.push(String(args[4])) },
    turnOutputRoots: new Map(),
    replyGuardContext: () => ({ names }), replySpeakerTurns, displaySpeakerTurns,
    roomLiveTurns: new Map(), fluxMemoryCapture: { observe() {} }, localVmThreadTargets: new Map(), groupGoalCoordinatorTurns: new Map(),
    groupGoalCoordinatorTurnForEvent: () => undefined, liveSubtasks: new Map(),
    // the routine hand-off renders the event's owner presentation first (be0dd1716e, redact-1020): the real one
    routinePresentation,
    broadcast: (frame: unknown, _delta: unknown, _beside: unknown, _besideOnly: boolean, ownerFrame: unknown) => {
      seen.push(frame);
      ownerSeen.push(ownerFrame);
    },
    routines: { handleRuntimeEvent: () => { throw end; } },
    // the owner-stream step and the routine presentation the fold builds before it hands the event on (index.ts:941 import)
    ownerStreamEmission, ownerOnlyDisplayThread: () => false,
    // q1026-prod3 (ASTRA b331e9feff): the fold passes every stream delta and completed reply through the real turn policy (index.ts import),
    // picking the stream deltas with the real streamDelta lifted above
    settledOwnerReplyText, streamDelta,
  };
  // Execute the actual production binding; stop after both public sinks, before unrelated durable folding.
  const fold = new Function("scope", `with(scope) { ${code}; return fold; }`)(scope);
  expect(() => fold(event)).toThrow(end);
  const expected = emptyLocal ? "Second reply." : "Please supply the input.";
  expect(seen).toEqual([{ kind: "runtime", event: { ...emission.event, delta: "" } }]);
  expect(ownerSeen).toEqual([{ kind: "runtime", event: { ...emission.event, delta: expected } }]);
  expect(spoken).toEqual([expected]);
  expect(event.delta).toBe(text);
  expect(emission.event.delta).toBe(text);
});
