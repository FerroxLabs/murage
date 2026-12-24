// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET FENCE row 24(c), the last-resort task frame (Astra DESIGN-FENCE 1216 "Deferred and cross-chat copies lose the original identity":
// fence-recovery.ts handoffFramePart accepted a stored task line separately from the recent-history check, and the write-time re-check only
// compared the rebuilt frame's text, which a word Forget leaves unchanged). Owners: these witnesses and the source check (fence-recovery.ts
// handoffFramePart reads forget-refs) = MC63 (cl-fenceg6); the Forget record (message-db.ts forgetSpansInMessages) = q1025-memraw-forget;
// the shipped recovery frame and its guard (index.ts renderRecoveryFrame, assertHandoffRecoveryCarriesTask) = their module owner.
// OPEN NO-OWNER: none.
//   RECOVER-BEFORE  a word Forget records a delegated turn's stored hand-off line before its last rebuild: the shipped frame is empty and the
//                   shipped guard refuses the run (base: the line's words go out as the task frame)
//   RECOVER-DURING  the Forget commits after the frame was rendered: the shipped write-time re-check refuses the write (base: same text, passes)
//   RECOVER-CLEAN   control: a clean hand-off line still carries its task; a Forget of another chat or another line of this chat holds nothing
// The owner's own raw words are not in this row: the owner's direct turn continues after a Forget (SEAN RULING 2026-12-16T04:10Z,
// revokekeep 685e4130ed), and a waiting owner send whose line a Forget recorded is held before dispatch (SENDS-2, 531a0af02c).
// Made-up words only.
import { mkdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { afterAll, beforeEach, expect, it } from "vitest";
import type { Message } from "./store.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase } from "./database.ts";
import { appendMessage, closeMessageDb, forgetWordsInMessages, storedMessage } from "./message-db.ts";
import { assertHandoffRecoveryCarriesTask, handoffFramePart, messageOnlyPrompt } from "./memory/fence-recovery.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const WORD = "Thornwhistle";
const DESK = "desk-thread-recover";
const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);
function nodes(predicate: (n: ts.Node) => boolean) {
  const found: ts.Node[] = [];
  const walk = (n: ts.Node) => { if (predicate(n)) found.push(n); ts.forEachChild(n, walk); }; walk(ast); return found;
}
function evaluate(code: string, env: Record<string, unknown>) {
  return new Function(...Object.keys(env), ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(env));
}
/** The direct turn's declaration (the room turn declares its own renderRecoveryFrame, with no hand-off line). */
const declaration = (name: string) => {
  const found = (nodes(n => ts.isVariableDeclaration(n) && n.name.getText(ast) === name) as ts.VariableDeclaration[])
    .filter(n => name !== "renderRecoveryFrame" || n.initializer!.getText(ast).includes("handoffFramePart("));
  expect(found, `index declares ${name} once`).toHaveLength(1);
  return found[0];
};
const declared = (name: string) => declaration(name).initializer!.getText(ast);
/** The first statement with this prefix after the direct turn's frame is declared (the room turn has its own copy further on). */
const statement = (prefix: string) => {
  const from = declaration("renderRecoveryFrame").getEnd();
  const found = nodes(n => ts.isIfStatement(n) && n.getStart(ast) > from && n.getText(ast).startsWith(prefix)).sort((a, b) => a.getStart(ast) - b.getStart(ast));
  expect(found.length, `index has "${prefix}" after the frame`).toBeGreaterThan(0);
  return found[0].getText(ast);
};
const opts = { delegationRun: { id: "job-recover", turnKey: "handoff" } };
/** The shipped last-resort frame of a delegated turn (index.ts renderRecoveryFrame), over the real message store and Forget record. */
const shippedFrame = (lineId: string) => {
  const recoveryTaskTurn = evaluate(`return (${declared("recoveryTaskTurn")});`, { opts });
  return evaluate(`return (${declared("renderRecoveryFrame")});`, {
    opts, recoveryWakeFrame: () => null, handoffFramePart, storedMessage, threadId: DESK, userMessage: { id: lineId }, recoveryTaskTurn,
  }) as () => ReturnType<typeof handoffFramePart>;
};
/** The shipped guard after the frame is rendered: refuses a delegated last resort that has no task to carry. */
const shippedGuard = (recoveryFrame: unknown) => () => evaluate(statement("if (memoryLastResort || selectiveDropped) assertHandoffRecoveryCarriesTask("), {
  memoryLastResort: true, selectiveDropped: false, assertHandoffRecoveryCarriesTask, recoveryTaskTurn: true, recoveryFrame,
});
/** The shipped write-time re-check of the frame: the callback it hands the submission boundary. */
const shippedWriteCheck = (renderRecoveryFrame: () => unknown, recoveryFrame: unknown) => {
  const checks: Array<() => void> = [];
  evaluate(statement("if (recoveryFrame) submissionBoundary.alsoCheck("), { recoveryFrame, renderRecoveryFrame, submissionBoundary: { alsoCheck: (check: () => void) => checks.push(check) } });
  expect(checks, "the frame is re-checked at the write").toHaveLength(1);
  return checks[0];
};
const say = (thread: string, id: string, text: string) =>
  appendMessage(thread, { id, at: Date.now(), role: "user", kind: "text", text, automation: { kind: "delegation" } } as unknown as Message);
async function reopen() { closeMessageDb(); closeDatabase(); await stopWalMaintenance(); }
beforeEach(async () => { await reopen(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(async () => { await reopen(); });

it("RECOVER-BEFORE a hand-off line a word Forget recorded is never the last-resort task frame: the shipped guard refuses the run", () => {
  say(DESK, "handoff", `Delegated note: ask ${WORD} for the kiln rota`);
  forgetWordsInMessages([WORD], [DESK], []);
  const frame = shippedFrame("handoff")();
  let refused: unknown = null;
  try { shippedGuard(frame)(); } catch (error) { refused = { message: (error as Error).message, reason: (error as { continuationReason?: string }).continuationReason }; }
  const prompt = frame ? messageOnlyPrompt(undefined, { rawHumanText: undefined, frame: "static frame", now: "time", serverFrame: frame }).text : "";
  console.info("FENCE24C-BEFORE", JSON.stringify({ frame: frame?.text ?? null, refused, worded: prompt.includes(WORD) }));
  expect({ frame: frame?.text ?? null, refused, worded: prompt.includes(WORD) })
    .toEqual({ frame: null, refused: { message: "MEMORY_CONTEXT_REVOKED", reason: "handoff-line-unavailable" }, worded: false });
});

it("RECOVER-DURING a Forget that commits after the frame was rendered refuses the write", () => {
  say(DESK, "handoff", `Delegated note: ask ${WORD} for the kiln rota`);
  const render = shippedFrame("handoff"), frame = render();
  expect(frame?.text, "setup: the clean frame carries the task").toContain(WORD);
  const check = shippedWriteCheck(render, frame);
  expect(check, "setup: passes before the Forget").not.toThrow();
  forgetWordsInMessages([WORD], [DESK], []);
  let refused: string | null = null;
  try { check(); } catch (error) { refused = (error as Error).message; }
  console.info("FENCE24C-DURING", JSON.stringify({ refused }));
  expect(refused).toBe("MEMORY_CONTEXT_REVOKED");
});

it("RECOVER-CLEAN control: a clean hand-off line keeps its task; a Forget of another chat or another line holds nothing", () => {
  say(DESK, "handoff", "Delegated note: stack the cut pear wood by the wall");
  say(DESK, "other", `Unrelated: ${WORD} brought the ladder`);
  say("another-chat", "far", `Delegated note: ask ${WORD} for the kiln rota`);
  forgetWordsInMessages([WORD], ["another-chat"], []);
  forgetWordsInMessages([WORD], [DESK], []);
  const render = shippedFrame("handoff"), frame = render();
  expect(frame).toEqual({ text: "Delegated note: stack the cut pear wood by the wall", lineageOf: [{ kind: "line", threadId: DESK, messageId: "handoff" }] });
  expect(shippedGuard(frame)).not.toThrow();
  expect(shippedWriteCheck(render, frame)).not.toThrow();
});
