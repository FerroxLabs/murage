// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING :35078 Q2 (H53c, DESIGN-ROUTINEAUD-1026 A4): text a bot sends out by email or voice note that holds a secret-shaped value
// (the shared regex the routine card uses, never a second one). The tool routes in index.ts refuse it for every origin but the owner's own
// direct turn; the owner's own order goes and the owner sees the flag (Sean 12-09 "owner send must go").
import { redactSecretsInText } from "./redact.ts";

/** The refusal a bot can act on, and the owner's flag when the owner's own order went anyway. */
export const EMAIL_SECRET_REFUSED = "This email holds what looks like a password, key or token, so it was not sent. Take that out and send it again.";
export const EMAIL_SECRET_FLAG = "This email held what looks like a password, key or token. It went because you asked for it.";
export const VOICE_NOTE_SECRET_REFUSED = "This voice note holds what looks like a password, key or token, so it was not sent. Take that out and try again.";
export const VOICE_NOTE_SECRET_FLAG = "This voice note held what looks like a password, key or token. It went because you asked for it.";

/** True when any of the texts holds a value the shared redactor would mask. */
export function secretShaped(...texts: unknown[]): boolean {
  return texts.some(text => typeof text === "string" && redactSecretsInText(text) !== text);
}

/** H53d (DESIGN-H53C-ATTACH-1026 2.1): a draft's subject, text and every attachment that reads as clean UTF-8 text (text/plain or text/csv,
 *  no NUL) are checked by the same shared check; `unread` is true when any attachment is not such a text (PDF, image, OOXML, UTF-16, a bad
 *  byte). Nothing else is tried: no charset sniffing and no parser. Two booleans out; no byte or match ever leaves. */
export function draftCheck(draft: { subject: string; text: string; attachments: readonly { contentType: string; bytes: Uint8Array }[] }): { secret: boolean; unread: boolean } {
  const texts: string[] = [];
  let unread = false;
  for (const file of draft.attachments) {
    const text = file.contentType === "text/plain" || file.contentType === "text/csv" ? readable(file.bytes) : null;
    if (text === null) unread = true; else texts.push(text);
  }
  return { secret: secretShaped(draft.subject, draft.text, ...texts), unread };
}
function readable(bytes: Uint8Array): string | null {
  try { const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); return text.includes("\u0000") ? null : text; } catch { return null; }
}
