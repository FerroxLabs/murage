// SPDX-License-Identifier: AGPL-3.0-or-later
// H220 (q1026-toolident): a call input the wipe check could not read whole (the argument scan cut it, or the wipe
// capture fell back to its fixed fields) may hold the wipe past the cut. Wipe-shaped words anywhere in the whole input
// keep the wipe card, read by the same decoding wipe check as readable text (an obfuscated wipe past the cut asks too),
// with the raw wipe words as a backstop; a harmless cut input runs, so No limits gets no new card that is not a wipe.
import { coarseEvidence } from './evidence.ts';
import { wipeCheckFault, type WipeContext } from '../wipe-breaker.ts';
import { noLimitsWipe } from '../no-limits-wipe.ts';
import type { AlwaysAskHit } from '../always-ask.ts';
import { quote } from '../no-limits-shell.ts';

/** Distinct strings a cut input may hold and still be read one by one; past it the wipe check could not finish. */
const CUT_STRINGS_MAX = 10_000;

/** `cut` false (Astra on f888867e65): the scan read the whole input, so the per-string read is added (a stray quote in one
 * field must not hide another field's wipe) without the raw-word fault; past CUT_STRINGS_MAX strings it could not finish. */
export function cutInputWipe(input: unknown, context: WipeContext = {}, cut = true): AlwaysAskHit | null {
  // every string of the input, joined by spaces so an argv list reads as one command; a loop, not recursion, so depth never throws
  const strings: string[] = [], seen = new Set<object>(), stack: unknown[] = [input];
  try {
    while (stack.length) {
      const value = stack.pop();
      if (typeof value === "string") strings.push(value);
      else if (value && typeof value === "object" && !seen.has(value)) {
        seen.add(value);
        const keys = Object.keys(value);
        for (let i = keys.length - 1; i >= 0; i--) {
          // Recovery must not invoke an accessor the original capture refused to read.
          const item = Object.getOwnPropertyDescriptor(value, keys[i]!);
          if (!item || !('value' in item)) return wipeCheckFault();
          stack.push(item.value);
        }
      }
    }
  } catch { return wipeCheckFault(); }
  const joined = strings.join(" ");
  try {
    // uncut, the caller already read the joined text
    const read = cut ? noLimitsWipe(strings.join("\n"), context) ?? noLimitsWipe(joined, context) : null;
    // a text too large for the decoding check is its own fault, not wipe evidence: the raw wipe words below decide
    if (read && read.rule !== wipeCheckFault().rule) return read;
    // each string on its own too: a stray quote in one field must not turn another field's command into quoted data
    const distinct = new Set(strings);
    if (distinct.size > CUT_STRINGS_MAX) return wipeCheckFault();
    for (const text of distinct) { const own = noLimitsWipe(text, context); if (own && own.rule !== wipeCheckFault().rule) return own; }
  } catch { return wipeCheckFault(); }
  return cut && coarseEvidence(joined) ? wipeCheckFault() : null;
}

/** H220 (Opus self-review): an executable call can carry its command split as `command` plus an argv list (`{command: "rm",
 * args: ["-rf", "/"]}`); the command read alone sees only the program, so the joined line is read too. */
export function commandWithArgs(command: string | undefined, input: unknown): string | undefined {
  const args = input && typeof input === "object" ? (input as { args?: unknown }).args : undefined;
  return command !== undefined && Array.isArray(args) && args.length && args.every(arg => typeof arg === "string") ? `${command} ${args.join(" ")}` : undefined;
}

/** H220 (Opus on 12c117d359): an argv list joined bare reads a stray quote in one element (`X=it's`) as opening quoted data,
 * hiding a later `sh -c` element's wipe; the same argv shell-quoted per element is read too (it may only add a card). */
export function quotedArgv(input: unknown): string | undefined {
  const body = input && typeof input === "object" ? input as Record<string, unknown> : undefined;
  const list = (value: unknown) => Array.isArray(value) && value.length && value.every(part => typeof part === "string") ? value as string[] : undefined;
  const head = body && [body.command, body.cmd, body.script].find(value => typeof value === "string" ? value.trim() : list(value));
  const args = list(body?.args);
  if (!list(head) && !args) return undefined;
  return [...(typeof head === "string" ? [head] : list(head)?.map(quote) ?? []), ...(args?.map(quote) ?? [])].join(" ");
}
