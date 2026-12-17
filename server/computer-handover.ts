// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RouteLine } from "./browser-ladder.ts";

/** A blocked web step stays in the selected browser. Each transport names its existing owner control. */
export function computerHandoverMounted(extension: boolean): string {
  const control = extension ? "Pause in Murage for Chrome first" : "use Take control";
  return ` If a browser tool reports tab_gone twice, or the site blocks automation (a captcha page, a bot check or a 403), stop and ask the owner to do that step in the browser (${control}). Never use computer tools for a web page.`;
}

/** COPY-PENDING-SEAN (arb-rung3a B2, QUESTION n4:15760): the words of the mid-turn screen line. Empty until Sean gives them; the panel
 *  shows no header for empty text, and empty text never replaces a line already shown. */
export const MIDTURN_SCREEN_TEXT = "";

/** arb-rung3a B1, q1025-rung3: the line the host route writes on the first allowed computer call of a turn whose browser is mounted (an
 *  allowed non-web screen step). Once per turn: none when the request already shows a screen line, or any line while the text is empty.
 *  The code is neutral: the server knows the bot moved to the screen, not why. */
export function midturnRouteLine(shown: RouteLine | undefined): RouteLine | undefined {
  if (shown?.state === "screen" || (shown?.text && !MIDTURN_SCREEN_TEXT)) return undefined;
  return { state: "screen", rung: 3, code: "midturn_screen", text: MIDTURN_SCREEN_TEXT };
}
