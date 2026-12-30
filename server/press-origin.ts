// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// press-origin 1.0.27 (MAIN ruling 2026-12-23): who is asking when a stored line's own words run again. One check for both doors: an edit
// that changes nothing (Regenerate, the busy card's Send again) and Send again on a chat resend row (index.ts).
//   (a) a webhook or app-trigger line: refused. (b) A channel contact's or a phone share's line and (c) a line stored "unproven": the press
//       never lifts the line above what it was, and the line written for the new run is "unproven" too.
//   (d) a hand-off line and (e) a line with no mark run as they do today; changed words are the presser's own.
import { shownWords } from "./transcript-page.ts";
import type { Message, MessageOrigin } from "./store.ts";
import { someoneElsesLine, type LineFacts } from "./whose-line.ts";
export { someoneElsesLine, unprovenIsSomeoneElse, type LineFacts } from "./whose-line.ts";

/** `low`: the run is not the owner's. `outside`: an outside event's words, which no press runs again. */
export type LineStanding = { low: boolean; outside: boolean; origin: MessageOrigin };
/** The line's own words, or those words as a reader who is not the owner is shown them (transcript-page.ts). */
export function ownWords(line: Message, text: string): boolean {
  const pressed = text.trim();
  return pressed === (line.text ?? "").trim() || pressed === shownWords(line)?.trim();
}

/** The standing of a run of `text` pressed on `line` by a caller who proved `press`. */
export function lineStanding(line: Message, text: string, press: MessageOrigin, facts: LineFacts): LineStanding {
  const whose = someoneElsesLine(line, facts);
  if (!whose || !ownWords(line, text)) return { low: false, outside: false, origin: press };
  return { low: true, outside: whose === "outside", origin: "unproven" };
}
