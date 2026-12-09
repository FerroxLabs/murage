// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Composer.tsx listens for this and focuses the draft once it is on screen.
 *  `detail.botId` limits it to that bot's chat; `detail.slash` also opens the
 *  "/" menu on an empty draft. Its own module so a sender need not import the
 *  tray's hook (and the store) to send it. */
export const FOCUS_COMPOSER_EVENT = "murage:focus-composer";

/** 7A-DF D2: "Send again" on a steer the bot may not have read. Composer.tsx adds `detail.text` to that bot's draft: into an
 *  empty box it becomes the draft, after typed words it follows them on a new line (a draft is never replaced). Never sends. */
export const APPEND_COMPOSER_EVENT = "murage:append-composer";
export function appendToDraft(draft: string, text: string): string {
  return draft.trim() === "" ? text : `${draft}\n${text}`;
}
