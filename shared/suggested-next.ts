// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// 1.0.26 projects D9: "Suggested next" under a bot's reply. Two to four
// tappable next steps made from the reply itself by a cheap local rule: no
// model is asked, nothing is stored, and a step is only ever sent by the
// owner's tap (the client puts it in the composer's send path like typed
// text). Owners: this rule and GET /api/threads/:id/suggested-next =
// q1026-proj-suggest; project threads and their statuses = q1026-proj-core.

export const SUGGEST_MIN = 2;
export const SUGGEST_MAX = 4;
/** A chip is one short line; a longer step is cut at a word. */
export const SUGGEST_CHARS = 80;

/** The per-bot "Suggest next steps" setting: on in projects and off in plain chats unless the owner set it. */
export function suggestsNextSteps(setting: boolean | undefined, inProject: boolean): boolean {
  return setting ?? inProject;
}

const OFFER = /^(?:do you want me to|would you like me to|want me to|shall i|should i|i can also|i can)\s+(.+?)[?.!]*$/i;
const ITEM = /^\s*(?:\d{1,2}[.)]|[-*•])\s+(.+?)\s*$/;
const CHANGED = /\b(?:changed|updated|edited|created|wrote|saved|fixed|added|removed|renamed|moved)\b/i;
const FALLBACK = ["Keep going", "Sum that up in three lines"];

function clean(text: string): string {
  const plain = text.replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim().replace(/[.:;,]+$/, "");
  if (plain.length <= SUGGEST_CHARS) return plain;
  const cut = plain.slice(0, SUGGEST_CHARS - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), SUGGEST_CHARS / 2)).trim()}…`;
}

/** "add tests for your parser" as the owner says it back: "Yes, add tests for my parser". */
function yesTo(action: string): string {
  const owner = action.replace(/\byour\b/gi, "my").replace(/\byou\b/gi, "me");
  return clean(`Yes, ${owner}`);
}

/** The next steps for a reply, in order: the reply's own offer, the choices it ends on, a look at what changed, then plain follow-ups. */
export function suggestedNextSteps(reply: string): string[] {
  const text = reply.replace(/```[\s\S]*?```/g, " ").trim();
  if (!text) return [];
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const out: string[] = [];
  // The reply ends on a question that offers the next step.
  const lastLine = lines.at(-1) ?? "";
  const lastSentence = lastLine.split(/(?<=[.!])\s+/).at(-1) ?? "";
  const offer = lastSentence.endsWith("?") ? OFFER.exec(lastSentence) : null;
  if (offer?.[1]) out.push(yesTo(offer[1]), "Not now");
  // The reply ends on a list of choices after a question or a colon.
  let start = lines.length;
  while (start > 0 && ITEM.test(lines[start - 1]!)) start--;
  if (start < lines.length && start > 0 && /[?:]$/.test(lines[start - 1]!)) {
    for (const line of lines.slice(start)) out.push(clean(ITEM.exec(line)![1]!));
  }
  if (CHANGED.test(text)) out.push("What did you change?");
  const seen = new Set<string>();
  // a step starting with "/" would run as a composer command when tapped, so it is never offered
  const steps = out.filter(step => step && !step.startsWith("/") && !seen.has(step.toLowerCase()) && seen.add(step.toLowerCase()));
  for (const step of FALLBACK) if (steps.length < SUGGEST_MIN && !seen.has(step.toLowerCase())) steps.push(step);
  return steps.slice(0, SUGGEST_MAX);
}
