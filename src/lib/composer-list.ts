// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** A bullet or a numbered item: its indent, its marker, the gap after it and its words. */
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;

/** What a new line does in a list, as one edit: replace `from`..`to` with `insert`. The next item starts with the next
 *  marker; on an item with no words the marker goes instead, which ends the list. Null anywhere else: the new line is
 *  the browser's own. */
export function listNewline(text: string, start: number, end: number): { from: number; to: number; insert: string } | null {
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const newline = text.indexOf("\n", start);
  const lineEnd = newline < 0 ? text.length : newline;
  const item = ITEM.exec(text.slice(lineStart, lineEnd));
  if (!item) return null;
  const [, indent = "", marker = "", gap = "", words = ""] = item;
  if (start < lineStart + indent.length + marker.length + gap.length) return null;
  if (start === end && !words.trim()) return { from: lineStart, to: lineEnd, insert: "" };
  const next = /^\d/.test(marker) ? `${Number.parseInt(marker, 10) + 1}${marker.slice(-1)}` : marker;
  return { from: start, to: end, insert: `\n${indent}${next}${gap}` };
}
