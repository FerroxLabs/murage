// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The facts one step's row keeps beside its name (store.ts Message.tool.step): what kind of step it was, when it ended and how. The file or
// folder it was about is in none of them, for nobody and at no time: only the engine's own title (completed-tool-row.ts `name`) can say it.
// Every field is optional and is written only from what the engine or Murage said; a fact nobody stated stays absent.
import type { StepEnd, StepFacts } from "../shared/step-facts.ts";

export type { StepEnd, StepFacts } from "../shared/step-facts.ts";

/** What kind of look at files a call was: a search, or a shell command the engine itself read as one of these (Codex commandActions). */
export type StepKind = NonNullable<StepFacts["kind"]>;
const SEARCH_TOOLS = new Set("grep rg search searchfiles searchfilecontent grepsearch codebasesearch websearch searchweb googlewebsearch".split(" "));

const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Whether a tool call is a search. `name` is the engine's own tool name (or its title), `kind` the engine's structured kind (ACP). */
export function stepKind(call: { name?: unknown; namespace?: unknown; kind?: unknown; input?: unknown }): StepKind | undefined {
  const name = typeof call.name === "string" ? call.name : "";
  // an app's or a server's tool is no search of this chat's files
  if (name.includes("__") || call.namespace === "mcp") return undefined;
  const input = plain(call.input) ? call.input : {};
  if (typeof (input.tool_name ?? input.toolName) === "string") return undefined;
  const tool = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SEARCH_TOOLS.has(tool) || call.kind === "search" ? "search" : undefined;
}

/** What Codex itself read a shell command as. More than one action, or one it could not read, is a command and nothing more. */
export function commandKind(actions: unknown): StepKind | undefined {
  const type = Array.isArray(actions) && actions.length === 1 && plain(actions[0]) ? actions[0].type : undefined;
  return type === "read" ? "read" : type === "listFiles" ? "list" : type === "search" ? "search" : undefined;
}

const ENDS: ReadonlySet<string> = new Set<StepEnd>(["done", "failed", "denied", "blocked", "unfinished"]);
const KINDS: ReadonlySet<string> = new Set(["read", "list", "search"]);
/** The one shape a stored row may hold: anything else, the name of a file or folder first of all, is left out. */
export function cleanStep(raw: unknown): StepFacts | undefined {
  if (!plain(raw)) return undefined;
  const out: StepFacts = {};
  if (typeof raw.kind === "string" && KINDS.has(raw.kind)) out.kind = raw.kind as StepFacts["kind"];
  if (typeof raw.endedAt === "number" && Number.isSafeInteger(raw.endedAt) && raw.endedAt > 0) out.endedAt = raw.endedAt;
  if (typeof raw.ended === "string" && ENDS.has(raw.ended)) out.ended = raw.ended as StepEnd;
  if (out.ended === "failed" && raw.invalidArgs === true) out.invalidArgs = true;
  return Object.keys(out).length ? out : undefined;
}

/** How a call that was asked about was answered, when the answer was not "allow". Source `user` only says that the engine was handed an
 * answer (every engine reports a policy answer that way), so the owner is named only for a card that was open for them. */
export function refusedEnd(answer: { behavior: string; source: string }, ownerCard: boolean): StepEnd | undefined {
  if (answer.behavior !== "deny") return undefined;
  if (answer.source === "user") return ownerCard ? "denied" : "blocked";
  // the card's time ran out, the turn ended or the engine was gone: nobody refused it, and it did not run
  return answer.source === "auto" ? "blocked" : "unfinished";
}

/** How a step ended. `answered` is the answer its own question got ("unknown": a refusal that may or may not be this step's), `refused`
 * what the driver knows of a call Murage's own gate stopped. */
export function stepEnd(ok: boolean, answered: StepEnd | "unknown" | undefined, refused: "murage" | "unknown" | undefined): StepEnd | undefined {
  if (answered) return answered === "unknown" ? undefined : answered;
  if (refused === "murage") return "blocked";
  if (refused === "unknown") return undefined;
  return ok ? "done" : "failed";
}

/** The time an event says it happened, or now for one without a readable time. */
export const eventTime = (createdAt: unknown): number => { const at = typeof createdAt === "string" ? Date.parse(createdAt) : NaN; return Number.isFinite(at) ? at : Date.now(); };
