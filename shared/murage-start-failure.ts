// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P9 (1.0.24): a reply Murage itself could not start is retried once, silently, with the owner's message kept (server/index.ts
// murageSetupRetryable). If it fails again the owner reads the real reason in plain words, never "Send it again", and the card offers
// Retry only. One table: the code Murage threw -> the reason. Owner of the server side: server/index.ts (catch of the direct dispatch);
// owner of the card side: src/components/RuntimeErrorCard.tsx (murageOwn).

export const MURAGE_START_FAILURE_PREFIX = "Murage couldn't start this reply";

const REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^wipe-[a-z0-9]+(?:-[a-z0-9]+)*$/, "its delete protection could not be set up"],
  [/^instance_not_attached$/, "its AI engine was reloaded while your message was being prepared"],
  [/^invalid_attachment$/, "its AI engine changed while your message was being prepared"],
  [/^provider_route_changed$/, "the AI service picked for this bot changed while your message was being prepared"],
  [/^provider_stop_unconfirmed$/, "the engine had not confirmed that its previous reply stopped"],
  [/^decision-dispatch-without-provenance$/, "it lost track of which message started this reply"],
  [/^browser_turn_cancelled$/, "the browser task this reply needed was cancelled"],
  [/^memory_not_ready$/, "this conversation's memory was not ready in time"],
];

/** The plain line for a Murage start failure: the reason, then a full stop. An unknown code names no reason. */
export function murageStartFailureLine(code?: string): string {
  const reason = code === undefined ? undefined : REASONS.find(([pattern]) => pattern.test(code))?.[1];
  return reason ? `${MURAGE_START_FAILURE_PREFIX} because ${reason}.` : `${MURAGE_START_FAILURE_PREFIX}.`;
}

/** True for any line this module (or the 1.0.20 line) produced. */
export const isMurageStartFailureLine = (message: string): boolean => message.trim().startsWith(`${MURAGE_START_FAILURE_PREFIX}.`) || message.trim().startsWith(`${MURAGE_START_FAILURE_PREFIX} because `);

/** True when the code is one Murage itself throws on a reply's start path. */
export const isMurageStartFailureCode = (code: string): boolean => REASONS.some(([pattern]) => pattern.test(code));

/** SE02 (1.0.26): other failures that are Murage's own, not the engine's or the model's, by the exact line the server writes (after
 * "error: "). Owner of the lines: server/index.ts and server/direct-late-close.ts; owner of the card: RuntimeErrorCard (murageOwn).
 * Each gets one plain sentence; the card offers Retry only, never Models, and keeps the raw line under Technical details. */
const OWN_FAILURES: ReadonlyArray<readonly [RegExp, (match: RegExpExecArray, again: string) => string]> = [
  [/^queued message could not start:/, (_, again) => `Murage couldn't start your queued message. ${again}`],
  [/^could not resume after the teammate replied:/, (_, again) => `Murage couldn't continue this reply after the teammate answered. ${again}`],
  [/^provider termination is unconfirmed after access changed\b/, () => "Murage couldn't confirm that the engine stopped after this bot's access changed. Quit Murage and open it again before you continue."],
  [/^provider stop is unconfirmed;/, () => "The engine has not confirmed that its last reply stopped. This conversation carries on by itself once it does. If it stays stuck, quit Murage and open it again."],
  [/^this incident could not reach (.+?): /, (match, again) => `Murage couldn't pass this incident to ${match[1]}. ${again}`],
];

/** The plain sentence for one of Murage's own failure lines (with or without its "error: " prefix), else undefined. */
export function murageOwnFailureText(message: string, options: { canRetry?: boolean } = {}): string | undefined {
  const line = message.trim().replace(/^error:\s*/, "");
  const again = options.canRetry === false ? "Send your message again." : "Select Retry to send your message again.";
  for (const [pattern, text] of OWN_FAILURES) {
    const match = pattern.exec(line);
    if (match) return text(match, again);
  }
  return undefined;
}

/** SE01 (1.0.26): the text a failed activity row shows on its failure card. A Murage start-failure row is written without the
 * "error: " prefix (server/index.ts turnFailureDiagnostic, so its preview reads as a sentence); it is still a failure and gets the card. */
export function failureRowText(tool: { name: string; ok?: boolean } | undefined): string | undefined {
  if (!tool) return undefined;
  if (tool.name.startsWith("error:")) return tool.name.slice(6).trim();
  if (tool.ok === false && isMurageStartFailureLine(tool.name)) return tool.name.trim();
  return undefined;
}
