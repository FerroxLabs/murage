// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A turn that answers someone other than the owner (a channel contact, a caller nobody proved is the owner). An engine
// must not open files for it on its own: a file outside that conversation's folder is asked for through Murage or refused.
import type { SendTurnInput } from "../contracts.ts";

export function notOwnersTurn(turn: Pick<SendTurnInput, "warmIdentity"> | undefined): boolean {
  return turn?.warmIdentity?.audience === "non-owner";
}
/** The words came from someone else, the owner's own webhook run included (its payload is written outside), or a memory pass quotes them. */
export function outsideWords(turn: Pick<SendTurnInput, "warmIdentity" | "outsideWords" | "usageFeature">): boolean {
  return turn.outsideWords === true || turn.usageFeature === "memory" || notOwnersTurn(turn);
}

/** Shown to the owner when a bot on an engine that is not proven to ask before it reads a file would have to answer someone else. */
export const notOwnersEngineLine = (engine: string, bot = "this bot"): string =>
  `${engine} can open files on this computer without asking, so ${bot} does not answer other people on it. Choose another engine for ${bot}.`;

/** The same for a Codex too old for the call gate (codex-hook.ts): the owner can keep the engine by updating it. */
export const notOwnersOldCodexLine = (bot = "this bot"): string =>
  `This version of Codex can open files on this computer without asking, so ${bot} does not answer other people on it. Update Codex, or choose another engine for ${bot}.`;

/** A mention in somebody else's words stays plain text: a word joiner after the sign leaves the words readable. An address
 *  (`me@example.com`) is left as it is. */
export function plainMentions(text: string): string {
  return text.replace(/(?<![\p{L}\p{N}_])@(?!\u2060)/gu, "@\u2060");
}

/** The driver kinds whose engine acts on a mention in the prompt by itself. */
export const readsMentions = (driverKind: string | undefined): boolean => driverKind === "claudeAgent" || driverKind === "grokAgent";

/** The prompt of a turn for such an engine. On the owner's turn `ownWords` (what the owner wrote for this turn) stay as written and
 *  mentions around them become plain text: a replayed chat, a quoted reply or a room transcript can hold a contact's line. With no
 *  `ownWords` the owner's turn holds nothing but Murage's and the owner's text. */
export function turnMentions(turn: Pick<SendTurnInput, "warmIdentity" | "outsideWords" | "usageFeature" | "ownWords">, text: string): string {
  if (outsideWords(turn)) return plainMentions(text);
  if (!turn.ownWords) return text;
  const kept: Array<[number, number]> = [];
  for (const words of turn.ownWords) {
    if (!/@\S/.test(words)) continue;
    // the newest whole occurrence: a match inside a longer path would leave that longer mention live
    for (let at = text.lastIndexOf(words); at >= 0; at = at === 0 ? -1 : text.lastIndexOf(words, at - 1)) {
      const end = at + words.length;
      if ((at > 0 && !/\s/.test(text[at - 1]!)) || (end < text.length && !/\s/.test(text[end]!))) continue;
      kept.push([at, end]);
      break;
    }
  }
  let out = "", from = 0;
  for (const [at, end] of kept.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    if (at < from) { if (end > from) { out += text.slice(from, end); from = end; } continue; }
    out += plainMentions(text.slice(from, at)) + text.slice(at, end);
    from = end;
  }
  return out + plainMentions(text.slice(from));
}

/** What the owner wrote for a direct turn. `typed`: the lines the owner typed (a queued batch has several; a skill command keeps what
 *  follows its name), else undefined and `text` is what the run was started with: the owner's own routine keeps it; a message from the
 *  owner's own channel keeps its body, not the message it quotes; a hand-off or a wake carries other bots' words and keeps none. */
export function ownWordsOf(run: { typed?: readonly string[]; automationSource?: string; text: string }): string[] {
  const lines = run.typed ?? (run.automationSource === "schedule" || run.automationSource === "manual" ? [run.text] : run.automationSource === "channel" ? [channelBody(run.text)] : []);
  return lines.flatMap(line => { const sent = line.trim(); return sent ? [sent, sent.replace(/^\/\S+\s+/, "")] : []; });
}
/** The body of a wrapped channel message (channels/core/wrap.ts): what follows its labelled fields. */
function channelBody(text: string): string {
  const inside = /\[UNTRUSTED [A-Z ]+\]\n([\s\S]*)\n\[\/UNTRUSTED /.exec(text)?.[1] ?? "", label = "\nMessage:\n", at = inside.indexOf(label);
  return at < 0 ? inside : inside.slice(at + label.length);
}
