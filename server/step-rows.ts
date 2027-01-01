// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the turn's fold (index.ts foldRuntimeEvent) writes into a step's row beside its name: the facts come from step-facts.ts, this keeps
// what the fold must remember between a step's start, its ask and its end, for each turn on its own. In memory only, and no reader is shown it.
// A fold that meets a locked database runs again with the same event (harness/bus.ts), so nothing here is forgotten before the row is
// written: the fold says so (written, turnWritten).
import { CLAUDE_BLOCKS } from "../shared/tool-failure-summary.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { completedToolAction, connectedAppSlug, startedToolAction } from "./reply-action-guard.ts";
import { eventTime, refusedEnd, stepEnd, stepKind, type StepEnd, type StepFacts, type StepKind } from "./step-facts.ts";
import { commandFromToolInput } from "../shared/exact-command.ts";
import { isAliasName } from "../shared/connected-app-aliases.ts";
import { isCommandTool } from "../shared/grant-tool-names.ts";

type Ev<T extends RuntimeEvent["type"]> = Extract<RuntimeEvent, { type: T }>;
type Started = Extract<RuntimeEvent, { type: "item.started"; itemType: "tool" }>;
type Completed = Extract<RuntimeEvent, { type: "item.completed"; itemType: "tool" }>;

/** What an open step is, to place a card that doesn't name its step and to read an app's receipt. */
interface OpenStep { tool: string; invalidArgs?: true; command?: string; shell: boolean; app: boolean; action: ReturnType<typeof startedToolAction>; kind?: StepKind }
/** A card may name its step, fit only one step, or still be waiting for its step to start. */
interface Asked { steps: string[]; match?: "id" | "only"; card?: Ev<"request.opened"> }

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const bare = (name: string) => name.split("__").at(-1)!.toLowerCase();
/** A connected app's own receipt, without the engine's word that the call failed: Murage's refusal comes back the same way. */
const receiptOf = (result: unknown): unknown => result && typeof result === "object" && !Array.isArray(result) ? { ...result, isError: undefined } : result;

type Of = Pick<RuntimeEvent, "threadId" | "turnId">;
/** `asked`: what an open ask is about, by request. `refused`: how a refused step ended. */
interface Turn { approved: Map<string, string>; open: Map<string, OpenStep>; asked: Map<string, Asked>; refused: Map<string, StepEnd | "unknown"> }

export class StepRows {
  private readonly turns = new Map<string, Map<string, Turn>>();

  private turn(of: Of): Turn | undefined { return this.turns.get(of.threadId)?.get(of.turnId ?? ""); }
  private begun(of: Of): Turn {
    const turns = this.turns.get(of.threadId) ?? new Map<string, Turn>(), turn = turns.get(of.turnId ?? "") ?? { approved: new Map(), open: new Map(), asked: new Map(), refused: new Map() };
    this.turns.set(of.threadId, turns.set(of.turnId ?? "", turn));
    // the running turn, and one it replaced that is still ending
    if (turns.size > 2) turns.delete(turns.keys().next().value!);
    return turn;
  }
  started(event: Started): void {
    if (event.origin !== "engine" || event.toolKind === "notice" || !event.itemId) return;
    const tool = event.toolIdentity?.name ?? event.title ?? "";
    this.begun(event).open.set(event.itemId, { tool, command: commandFromToolInput(event.input), shell: event.toolKind === "execute" || isCommandTool(tool),
      app: connectedAppSlug(tool) !== undefined || isAliasName(bare(tool)) || /(?:^|_)(?:multi_execute_tool|execute_tool|remote_workbench|remote_bash_tool)$/.test(bare(tool)), action: startedToolAction(event),
      kind: event.stepKind ?? stepKind({ name: event.toolIdentity?.name ?? event.title, namespace: event.toolIdentity?.namespace, kind: event.toolKind, input: event.input }) });
  }
  /** A device refusal names the tool, not the item. Parallel calls of that tool are ambiguous. */
  invalidArguments(of: Of, tool: string): void {
    const turn = this.turn(of);
    if (!turn) return;
    const matches = [...turn.open.values()].filter(step => bare(step.tool) === tool);
    if (matches.length === 1) matches[0]!.invalidArgs = true;
  }
  /** What the row stores at its step's end. A step the engine cut off before it ran (`notRun`) did not finish; it did not fail. */
  completed(event: Completed): StepFacts {
    const turn = this.turn(event), step = event.itemId ? turn?.open.get(event.itemId) : undefined, answered = event.itemId ? turn?.refused.get(event.itemId) : undefined;
    const kind = step?.kind ?? event.stepKind;
    const ended = event.notRun ? "unfinished" : this.end(event, step, answered);
    return { ...(kind ? { kind } : {}), endedAt: eventTime(event.createdAt), ended,
      ...(ended === "failed" && step?.invalidArgs ? { invalidArgs: true } : {}) };
  }
  private end(event: Completed, step: OpenStep | undefined, answered: StepEnd | "unknown" | undefined): StepEnd | undefined {
    if (!answered && event.refused === "unknown" && !event.denied) {
      return event.provider === "claudeAgent" && event.detail && Object.values(CLAUDE_BLOCKS).includes(event.detail) ? "blocked" : "unfinished";
    }
    // a call its driver says was refused before it ran did not fail, also where nobody says who refused it
    const refused = event.refused ?? (event.denied ? "unknown" : undefined);
    if (!step?.app || answered || refused) return stepEnd(event.ok, answered, refused);
    // the engine only says that the call came back. The app's receipt says whether an operation ran and failed; words alone may be a refusal
    if (completedToolAction({ name: step.tool, action: step.action }, event.ok ? true : undefined, receiptOf(event.result)).outcome === "failed") return "failed";
    return event.ok ? "done" : undefined;
  }
  /** The step's row is stored with its end. */
  written(event: Completed): void {
    const turn = this.turn(event);
    for (const kept of turn && event.itemId ? [turn.refused, turn.open, turn.approved] : []) kept.delete(event.itemId!);
  }
  /** Which open steps a card without a step's id is about. The shell card holds the refused command, one part of a step's own; the others
   * name their tool. More than one step, or none that fits, is not sure. */
  private placed(turn: Turn, event: Ev<"request.opened">): Asked {
    const steps = [...turn.open], command = commandFromToolInput(event.toolCall?.input);
    const fits = command !== undefined ? steps.filter(([, step]) => step.shell || step.command !== undefined)
      : steps.filter(([, step]) => bare(step.tool) === bare(event.toolIdentity?.name ?? event.tool ?? ""));
    const only = fits.length === 1 ? fits[0]![1] : undefined;
    const holds = (part: string | undefined) => Boolean(part?.trim()) && flat(only?.command ?? "").includes(flat(part!));
    return { steps: (fits.length ? fits : steps).map(([id]) => id), match: only && (command === undefined || holds(command) || holds(event.summary)) ? "only" : undefined, ...(fits.length ? {} : { card: event }) };
  }
  askOpened(event: Ev<"request.opened">): void {
    // a chat model's refused call never becomes a step (drivers/openai-chat.ts)
    if (event.requestType !== "permission" || !event.requestId || event.toolEngine === "chat") return;
    const step = event.itemId ?? event.callId, turn = this.begun(event);
    turn.asked.set(event.requestId, step ? { steps: [step], match: "id" } : this.placed(turn, event));
  }
  /** A parallel step can point to a card only when the engine identified that call. */
  waiting(of: Of, rowOf: (itemId: string) => string | undefined, messageId: string): string | undefined {
    const turn = this.turn(of);
    if (!turn) return;
    for (const [requestId, ask] of turn.asked) {
      if (ask.match === "id" && rowOf(ask.steps[0]!) === messageId) return requestId;
    }
  }
  askResolved(event: Ev<"request.resolved">, ownerCard: boolean, messageId?: string): void {
    const turn = this.turn(event), found = event.requestId ? turn?.asked.get(event.requestId) : undefined;
    if (!turn || !found) return;
    // the card can come before the engine says that its step started
    const asked = found.card ? this.placed(turn, found.card) : found, end = refusedEnd(event, ownerCard);
    turn.asked.delete(event.requestId!);
    if (asked.match === "id" && messageId && event.behavior === "allow") turn.approved.set(asked.steps[0]!, messageId);
    // the last answer counts: a call asked again and allowed was not refused
    const sure = end === "blocked" ? asked.match === "id" : asked.match;
    for (const step of asked.steps) if (end) turn.refused.set(step, sure ? end : "unknown"); else if (sure) turn.refused.delete(step);
  }
  failedApproval(event: Completed): string | undefined {
    if (event.provider === "claudeAgent" && event.itemId && event.refused === "unknown" && event.detail === CLAUDE_BLOCKS.startFolder)
      return this.turn(event)?.approved.get(event.itemId);
  }
  /** The turn is over: how a still open row ended, where a refusal says so. */
  turnEnded(of: Of, rowOf: (itemId: string) => string | undefined): (messageId: string) => StepFacts {
    const turn = this.turn(of);
    return messageId => {
      const [id, step] = [...turn?.open ?? []].find(([item]) => rowOf(item) === messageId) ?? [], end = (id ? turn?.refused.get(id) : undefined) ?? "unfinished";
      return { ...(step?.kind ? { kind: step.kind } : {}), ...(end === "unknown" ? {} : { ended: end }) };
    };
  }
  /** The turn's rows are stored: everything kept for it goes. */
  turnWritten(of: Of): void { this.turns.get(of.threadId)?.delete(of.turnId ?? ""); }
}
