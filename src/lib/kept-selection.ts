// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A reply is drawn twice: while it is written, in a bubble at the end of the chat, and once finished, as a row of the transcript. They are
// two places in the page, so the browser drops a selection made in the first when it goes. The place is kept as text offsets and put on
// the same words of the finished row.

export interface KeptSelection { anchor: number; focus: number; /** the words from the reply's start to the end of the selection */ words: string; at: number }

/** The stored message follows its last streamed words at once; a selection from longer ago belongs to a reader who has moved on. */
const KEEP_MS = 2_000;

/** The selection inside `root`, or null when there is none or it reaches outside. */
export function selectionWithin(root: HTMLElement, now = performance.now()): KeptSelection | null {
  const selection = root.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null;
  const offset = (node: Node, at: number) => {
    const before = root.ownerDocument.createRange();
    before.setStart(root, 0); before.setEnd(node, at);
    return before.toString().length;
  };
  const anchor = offset(selection.anchorNode, selection.anchorOffset), focus = offset(selection.focusNode, selection.focusOffset);
  return { anchor, focus, words: (root.textContent ?? "").slice(0, Math.max(anchor, focus)), at: now };
}

/** Selects the same words in `root`. Nothing happens when it does not start with the same words, or when something else is selected by now. */
export function restoreSelection(root: HTMLElement, kept: KeptSelection, now = performance.now()): boolean {
  const selection = root.ownerDocument.getSelection();
  if (!selection || !selection.isCollapsed || now - kept.at > KEEP_MS || !(root.textContent ?? "").startsWith(kept.words)) return false;
  const place = (offset: number): [Node, number] | null => {
    const texts = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(), left = offset; node; node = texts.nextNode()) {
      const length = node.nodeValue!.length;
      if (left <= length) return [node, left];
      left -= length;
    }
    return null;
  };
  const anchor = place(kept.anchor), focus = place(kept.focus);
  if (!anchor || !focus) return false;
  selection.setBaseAndExtent(...anchor, ...focus);
  return true;
}
