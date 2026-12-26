// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// press-origin 1.0.27 (MAIN ruling 2026-12-23): who is asking when a stored line's own words run again. One check for both doors: an edit
// that changes nothing (Regenerate, the busy card's Send again) and Send again on a chat resend row (index.ts).
//   (a) a webhook or app-trigger line: refused. (b) A channel contact's or a phone share's line and (c) a line stored "unproven": the press
//       never lifts the line above what it was, and the line written for the new run is "unproven" too.
//   (d) a hand-off line and (e) a line with no mark run as they do today; changed words are the presser's own.
import { shownWords } from "./transcript-page.ts";
import { isOwnerOrigin, type Message, type MessageOrigin } from "./store.ts";

/** Outside events: a webhook or an app trigger ("webhook"), and a start Murage made with no person behind it ("message"). */
const OUTSIDE_KINDS: ReadonlySet<string> = new Set(["webhook", "message"]);
/** `low`: the run is not the owner's. `outside`: an outside event's words, which no press runs again. */
export type LineStanding = { low: boolean; outside: boolean; origin: MessageOrigin };
/** `guest`: the conversation belongs to a channel contact. `cloudHome`: this server is a Cloud home. */
export type LineFacts = { guest: boolean; cloudHome: boolean };

/** (c) THE one place the desktop and a Cloud home differ. On a Cloud home "unproven" can also be the owner in a remembered browser, so such
 * a line runs there as it does today. Everywhere else it is a caller nobody proved. */
export const unprovenIsSomeoneElse = (facts: Pick<LineFacts, "cloudHome">): boolean => !facts.cloudHome;

/** Whose line this is, when its marks say it is not the owner's: an outside event's, or a person's nobody proved is the owner. */
export function someoneElsesLine(line: Pick<Message, "automation" | "origin" | "via">, facts: LineFacts): "outside" | "person" | undefined {
  if (line.automation && OUTSIDE_KINDS.has(line.automation.kind) && !isOwnerOrigin(line.origin)) return "outside";
  if (facts.guest || line.via) return "person";
  return line.origin === "unproven" && unprovenIsSomeoneElse(facts) ? "person" : undefined;
}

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
