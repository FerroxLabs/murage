// One definition of "this @ starts a mention", shared by server routing
// (server/store.ts `mentionedBots` / `roomResponders`) and the composer's
// preview of who will answer (src/lib/group-routing.ts). The two used to
// carry copies that accepted only whitespace before the @ and only ASCII
// after the name, so `**@Atlas**`, `(@Atlas)` and `【@Atlas】` never routed,
// and `@Atlas調査` did (upstream #1607, 7d085cdc).
//
// Only opening punctuation and Markdown markers count as a boundary: `/@bot`
// stays a URL path and `user@bot` stays an address.
import { routingText } from "./attachment-tags.ts";

const OPENING_MENTION_BOUNDARY = /[(*_~[{<'"‘“〈《「『【（]/u;

/** Does the @ at `at` start a standalone mention? */
export function isMentionBoundary(text: string, at: number): boolean {
  if (at === 0) return true;
  const before = text[at - 1];
  return /\s/u.test(before) || OPENING_MENTION_BOUNDARY.test(before);
}

/** Would `value` extend a matched name into a longer word? Any Unicode
 * letter, digit or mark does. Underscores do only when a word character
 * follows them: `@everyone_else` is another name, while the closing `_` of
 * `_@Atlas_` (Markdown emphasis) ends the mention. */
export function isMentionNameContinuation(value: string | undefined): boolean {
  return value !== undefined && /^_*[\p{L}\p{N}\p{M}]/u.test(value);
}

/** Does `name` appear as a mention at `at`? Compares a slice of the original
 * text rather than a lowercased copy of all of it: lowercasing can change a
 * string's length ("İ" becomes two code units), which would shift every
 * offset after it. */
function mentionAt(text: string, at: number, name: string): boolean {
  const reads = (value: string, wanted: string, end: number): boolean =>
    value.toLowerCase() === wanted.toLowerCase() && !isMentionNameContinuation(text.slice(end));
  if (reads(text.slice(at + 1, at + 1 + name.length), name, at + 1 + name.length)) return true;
  // A bot on Claude or Grok reads other people's "@" with a word joiner after it (server/drivers/outsider-turn.ts) and may write the
  // name back that way: the same reading, with the joiner after each "@" left out of the text and of the name.
  const joiner = (index: number) => text[index] === "\u2060" && text[index - 1] === "@";
  const wanted = `@${name}`.replaceAll("@\u2060", "@").slice(1);
  let value = "", end = at + 1, marked = false;
  for (; end < text.length && (value.length < wanted.length || joiner(end)); end++) {
    if (joiner(end)) marked = true; else value += text[end];
  }
  return marked && reads(value, wanted, end);
}

/** Is `@everyone` mentioned anywhere in the text? */
export function mentionsEveryone(text: string): boolean {
  text = routingText(text);
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (isMentionBoundary(text, at) && mentionAt(text, at, "everyone")) return true;
  }
  return false;
}

/** Resolve @mentions against a roster: names match case-insensitively,
 * longest name wins (so "@New Bot 2" never half-matches "New Bot"), hidden
 * bots are skipped and results are deduped, in order of first mention. */
export function mentionedPeers<T extends { name: string; hidden?: boolean }>(text: string, peers: readonly T[], onMatch?: (peer: T, at: number) => void): T[] {
  text = routingText(text);
  const candidates = peers
    .filter((p) => !p.hidden && p.name.trim())
    .sort((a, b) => b.name.length - a.name.length);
  const found: T[] = [];
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (!isMentionBoundary(text, at)) continue;
    const hit = candidates.find((p) => mentionAt(text, at, p.name));
    if (hit && !found.includes(hit)) { found.push(hit); onMatch?.(hit, at); }
  }
  return found;
}

/** `text` with the "@" of every place `mentionedPeers` reads as a mention of
 * one of `peers` (or of `@everyone`) written as "＠" (U+FF20, shown alike):
 * the same reading, so an address (anna@example.com), a URL path or a handle
 * no peer carries keeps its "@" byte for byte (MC63 H103 ruling 4). */
export function inertMentions(text: string, peers: readonly { name: string; hidden?: boolean }[]): string {
  const roster = [...peers, { name: "everyone" }];
  let out = text;
  for (;;) {
    // mentionedPeers reports the first mention of each peer: read again until none is left (each pass removes at least one "@")
    const at: number[] = [];
    mentionedPeers(out, roster, (_peer, index) => at.push(index));
    if (!at.length) return out;
    for (const index of at) out = `${out.slice(0, index)}＠${out.slice(index + 1)}`;
  }
}
