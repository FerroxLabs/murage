// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot's turn refused before it began (an unsupported setting, a closed gate) writes nothing of its own in that bot's conversation. Both hand-off
// paths that start a turn for another bot (a delegation and a synchronous ask) record the full explanation there, where the owner reads it, before
// the bot that asked is told the kind of failure, and (C08) the asking chat carries the same details for the owner.
import { ERROR_MESSAGE_MAX } from "../shared/provider-error.ts";
import type { Message } from "./store.ts";
import { murageLine } from "./murage-line.ts";
import { redactSecretsInText } from "./redact.ts";

export function recordRefusedStart(store: { appendMessage(threadId: string, message: Omit<Message, "id" | "at">): Message }, threadId: string, why: string, diagnosticId?: string, startFailure?: Message["startFailure"]): Message {
  const safe = scrubbedRefusal(why);
  return store.appendMessage(threadId, murageLine({ role: "bot", kind: "activity", ...(startFailure ? { startFailure } : {}), tool: { name: `error: ${safe.slice(0, ERROR_MESSAGE_MAX)}`, ok: false, errorDetails: refusalDetails(why, diagnosticId) } }));
}

// MAIN RULING 1115-C4D2-GROK C1: scrub the whole refusal before either field is stored or bounded.
// Both fields come only from this scrubbed string. Format its removal markers as plain text so
// the display unit does not mistake an already scrubbed sibling for unscanned provider text.
// A private-key block goes whole, header and footer too, and an opener with no closing line (a key cut before it reached Murage, which the
// scrubber leaves as it is: shared/redact.ts redactPemBlocks) takes the rest of the text with it (fail closed). The kept text then holds no
// key header for the display's own screen to mask the whole row on.
const scrubbedRefusal = (why: string): string => redactSecretsInText(why)
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]")
  .replace(/«redacted(?: \d+ chars)?»/g, "[redacted]");

/** A refusal's words as they are kept for both chats: scrubbed whole first, then bounded below the request diagnostic's own cut (4096,
 * room-request-status.ts writeRequestStatus), so a cut can never fall inside a secret the scrubber had to see whole (a PEM block). */
export const REFUSAL_KEPT_MAX = 4000;
export const keptRefusal = (why: string): string => scrubbedRefusal(why).slice(0, REFUSAL_KEPT_MAX);

/** A stored request diagnostic that may be shown again (an owed result's replay). Earlier builds stored the raw reason cut BEFORE its scrub (at the
 * store's 4096, or String(error).slice(0, 200) on the shared drain's catch exit); a cut inside a private key leaves its opener with no closing line,
 * and the scrubber needs that line to see the block. Either shape is withheld (fail closed); what keptRefusal wrote passes. */
export const replayableDiagnostic = (why: string | null | undefined): string | undefined => {
  if (!why || why.length > REFUSAL_KEPT_MAX) return undefined;
  const opener = [...why.matchAll(/-----BEGIN [A-Z ]*PRIVATE KEY-----/g)].at(-1);
  return opener && !/-----END [A-Z ]*PRIVATE KEY-----/.test(why.slice(opener.index + opener[0].length)) ? undefined : why;
};

/** C08 (MAIN-RULING 2026-12-10): the details of a refused start, the same words in the asking chat and in the bot's own chat, with one Diagnostic ID
 * (the hand-off's id) so the two lines can be matched. */
export const refusalDetails = (why: string, diagnosticId?: string): string => {
  const safe = scrubbedRefusal(why);
  return diagnosticId ? `${safe}\n\nDiagnostic ID: ${diagnosticId}` : safe;
};
