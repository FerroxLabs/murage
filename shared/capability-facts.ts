// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CAPABILITY-DB-1010 route B: the capability records for a turn that cannot
// call murage_help (no agents mount: OpenClaw with its own tools, a tool-less
// or draft-only chat-completions turn, a text-only model). The server searches
// the owner's words against CAPABILITY_ENTRIES alone and hands the engine at
// most three short lines, so every engine answers from the same records.
//
// Bounded: at most the last 400 characters of the turn are searched (the
// newest words, not a replayed history), at most 3 lines of at most 950
// characters each. Each line keeps its status, applicability, limits and the
// ask-your-bot step whole. A location can be omitted to fit the complete
// answer, so a setup step or a link is never clipped just to keep the location.
import { CAPABILITY_ENTRIES, type CapabilityEntry } from "./capability-db.ts";
import { searchHelp, stem, tokenize } from "./help-search.ts";

export const CAPABILITY_FACTS_HEADER = "Murage facts for this question (checked product facts; if they do not cover it, say you are not sure instead of guessing):";
export const CAPABILITY_FACTS_QUESTION_CHARS = 400;
export const CAPABILITY_FACTS_LINE_CHARS = 950;
export const CAPABILITY_FACTS_MAX_LINES = 3;

const byId = new Map<string, CapabilityEntry>(CAPABILITY_ENTRIES.map((entry) => [entry.id, entry]));

/** Prefer the complete answer over the optional Settings location. */
export function capabilityFactLine(entry: CapabilityEntry): string {
  const essentials = [
    `${entry.title}: ${entry.description}`,
    entry.applies,
    entry.limits,
    entry.askYourBot ? `Ask your bot: ${entry.askYourBot}` : "",
  ].filter(Boolean);
  const head = `- ${essentials[0]}`;
  const answer = entry.answer;
  const where = entry.where && entry.where !== "Murage capabilities" ? `Where: ${entry.where}.` : "";
  const details = essentials.slice(1).join(" ");
  const fullLength = [head, answer, details].filter(Boolean).join(" ").length;
  const omitWhere = fullLength <= CAPABILITY_FACTS_LINE_CHARS && fullLength + where.length + 1 > CAPABILITY_FACTS_LINE_CHARS;
  const tail = [details, omitWhere ? "" : where].filter(Boolean).join(" ");
  const room = CAPABILITY_FACTS_LINE_CHARS - head.length - tail.length - (tail ? 2 : 1);
  const shortAnswer = room <= 0 ? "" : answer.length <= room ? answer : `${answer.slice(0, Math.max(room - 1, 0)).replace(/\s+\S*$/, "")}…`;
  return [head, shortAnswer, tail].filter(Boolean).join(" ");
}

/** A record answers the turn only when at least two of the question's words
 * (folded by stem) are its own: one shared everyday word ("remember", "pin")
 * must not prefix a facts block to an ordinary message. */
const MIN_SHARED_WORDS = 2;
const stems = new WeakMap<CapabilityEntry, ReadonlySet<string>>();
function entryStems(entry: CapabilityEntry): ReadonlySet<string> {
  let set = stems.get(entry);
  if (!set) stems.set(entry, set = new Set(tokenize(`${entry.title} ${entry.heading ?? ""} ${entry.text}`).map(stem)));
  return set;
}

/** The facts block for a turn's text, or "" when no capability covers it. */
export function capabilityFacts(text: string, corpus: readonly CapabilityEntry[] = CAPABILITY_ENTRIES): string {
  const question = text.slice(-CAPABILITY_FACTS_QUESTION_CHARS);
  const hits = searchHelp(question, { corpus, limit: CAPABILITY_FACTS_MAX_LINES, strict: true });
  const lines = hits
    .map((hit) => (corpus === CAPABILITY_ENTRIES ? byId.get(hit.id) : corpus.find((entry) => entry.id === hit.id)))
    .filter((entry): entry is CapabilityEntry => Boolean(entry))
    .filter((entry) => new Set(tokenize(question).map(stem).filter((word) => entryStems(entry).has(word))).size >= MIN_SHARED_WORDS)
    .map(capabilityFactLine);
  return lines.length ? [CAPABILITY_FACTS_HEADER, ...lines].join("\n") : "";
}
