// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

// Composer tag headers also occur in quoted excerpts and JSON. Keep the pasted body.
export const ATTACHMENT_HEADER = /<(attached-image|attached-file|pasted-text)\b(?:[ \t]+[A-Za-z_:][\w:.-]*=\\*"[^"\r\n]*")*[ \t]*\/?>/gi;

/** Mention offsets must still address the original text. */
export function routingText(text: string): string {
  return text.replace(ATTACHMENT_HEADER, tag => " ".repeat(tag.length));
}
