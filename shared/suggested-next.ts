// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// 1.0.26 projects D9: "Suggested next" under a bot's reply. Up to three
// steps in a direct chat or four in a room, made from the reply. No
// model is asked, nothing is stored, and a step is only ever sent by the
// owner's tap (the client puts it in the composer's send path like typed
// text). Owners: this rule and GET /api/threads/:id/suggested-next =
// q1026-proj-suggest; project threads and their statuses = q1026-proj-core.

export const SUGGEST_MAX = 3;
/** A chip is one short line; a longer step is omitted in full. */
export const SUGGEST_CHARS = 80;

/** The per-bot "Suggest next steps" setting: on unless the owner turned it off, across chats and projects. */
export function suggestsNextSteps(setting: boolean | undefined, _inProject: boolean): boolean {
  return setting ?? true;
}

const OFFER = /^(?:do you want me to|would you like me to|want me to|shall i|should i|i can also|i can)\s+(.+?)[?.!]*$/i;
const ITEM = /^\s*(?:\d{1,2}[.)]|[-*•])\s+(.+?)\s*$/;

function clean(text: string): string {
  const plain = text.replace(/\*\*|__|`/g, "").trim();
  return plain.length <= SUGGEST_CHARS && !plain.startsWith("/") && !/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text) ? plain : "";
}

/** Only an explicit closing offer or the complete list. A slash could run a composer command. */
export function suggestedNextSteps(reply: string): string[] {
  const lines = reply.replace(/```[\s\S]*?(?:```|$)/g, "…").split("\n").map(line => line.trim()).filter(Boolean);
  let start = lines.length;
  while (start && ITEM.test(lines[start - 1]!)) start--;
  if (start < lines.length) {
    if (!start || !/[?:]$/.test(lines[start - 1]!) || lines.length - start < 2 || lines.length - start > SUGGEST_MAX) return [];
    const steps = lines.slice(start).map(line => clean(ITEM.exec(line)![1]!));
    return steps.every(Boolean) && new Set(steps.map(step => step.toLowerCase())).size === steps.length ? steps : [];
  }
  const last = lines.at(-1)?.split(/(?<=[.!?])\s+/).at(-1);
  const action = last?.endsWith("?") && OFFER.exec(last)?.[1];
  if (!action) return [];
  const yes = clean(`Yes, ${action.replace(/\byour\b/gi, "my").replace(/\byou\b/gi, "me")}`);
  return yes ? [yes, "Not now"] : [];
}

// Rooms keep the 1.0.27 choices, including plain follow-ups.
const ROOM_MIN = 2;
const ROOM_MAX = 4;
const CHANGED = /\b(?:changed|updated|edited|created|wrote|saved|fixed|added|removed|renamed|moved)\b/i;
const FALLBACK = ["Keep going", "Sum that up in three lines"];

function cleanRoomStep(text: string): string {
  const plain = text.replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim().replace(/[.:;,]+$/, "");
  return plain.length <= SUGGEST_CHARS && !/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text) ? plain : "";
}

/** "add tests for your parser" as the owner says it back: "Yes, add tests for my parser". */
function yesTo(action: string): string {
  const owner = action.replace(/\byour\b/gi, "my").replace(/\byou\b/gi, "me");
  return cleanRoomStep(`Yes, ${owner}`);
}

/** The next steps for a reply, in order: the reply's own offer, the choices it ends on, a look at what changed, then plain follow-ups. */
export function suggestedRoomSteps(reply: string): string[] {
  const text = reply.replace(/```[\s\S]*?```/g, " ").trim();
  if (!text) return [];
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const out: string[] = [];
  // The reply ends on a question that offers the next step.
  const lastLine = lines.at(-1) ?? "";
  const lastSentence = lastLine.split(/(?<=[.!])\s+/).at(-1) ?? "";
  const offer = lastSentence.endsWith("?") ? OFFER.exec(lastSentence) : null;
  const yes = offer?.[1] && yesTo(offer[1]);
  if (yes) out.push(yes, "Not now");
  // The reply ends on a list of choices after a question or a colon.
  let start = lines.length;
  while (start > 0 && ITEM.test(lines[start - 1]!)) start--;
  if (start < lines.length && start > 0 && /[?:]$/.test(lines[start - 1]!)) {
    for (const line of lines.slice(start)) out.push(cleanRoomStep(ITEM.exec(line)![1]!));
  }
  if (CHANGED.test(text)) out.push("What did you change?");
  const seen = new Set<string>();
  // a step starting with "/" would run as a composer command when tapped, so it is never offered
  const steps = out.filter(step => step && !step.startsWith("/") && !seen.has(step.toLowerCase()) && seen.add(step.toLowerCase()));
  for (const step of FALLBACK) if (steps.length < ROOM_MIN && !seen.has(step.toLowerCase())) steps.push(step);
  return steps.slice(0, ROOM_MAX);
}
