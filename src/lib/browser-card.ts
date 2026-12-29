// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Which browser card of a chat is live, read from the chat's own rows; nothing is stored.
import type { Message } from "@/state/store";
import { browserUnavailableKind, browserUnavailableReason } from "../../shared/browser-unavailable";
import { readBrowserFailure } from "../../shared/browser-choice-eligibility";
import { recordedBrowserState } from "../../shared/browser-chat-state";

/** The cause a browser row names, when it is one the card follows. The lines written while Chrome waits for Allow, and the one Murage turns
 *  them into once Chrome let it in, carry no code: on My Chrome (direct) they are the same card. */
export function browserCardCode(reason: string, direct: boolean): string | undefined {
  const code = readBrowserFailure(reason)?.code;
  if (code) return recordedBrowserState(code) ? code : undefined;
  switch (browserUnavailableKind(reason)) {
    case "user-chrome": return "chrome_closed";
    case "user-chrome-allow": return "allow_not_given";
    case "checked": return direct ? "allow_not_given" : undefined;
    case "paused": return "paused";
    default: return undefined;
  }
}

type Row = Pick<Message, "id" | "role" | "kind" | "tool" | "from">;
/** A step the browser tools carried out: every engine names them agent_browser_<step> on its own mount. */
const browserStepRan = (row: Row) => row.kind === "activity" && row.tool?.ok === true && !row.tool.notRun && /agent_browser_/.test(row.tool.name);

/** The newest card per bot until the next owner request. A successful browser step after the card leaves nothing to continue. */
export function liveBrowserCards(rows: readonly Row[], direct = true) {
  const live = new Map<string, { id: string; worked: boolean }>();
  for (const row of rows) {
    if (row.role === "user") {
      if (row.kind === "text") live.clear();
      continue;
    }
    const bot = row.from?.botId ?? "", card = live.get(bot);
    const reason = browserUnavailableReason(row.tool?.name);
    if (reason && browserCardCode(reason, direct)) live.set(bot, { id: row.id, worked: false });
    else if (card && browserStepRan(row)) card.worked = true;
  }
  return new Map([...live.values()].map(card => [card.id, card]));
}
