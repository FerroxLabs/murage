// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The chat's one Stop (1.0.28). It is there while a turn runs in this chat, and that is all it asks: never what else is on
// screen. In the message box it stands in the controls row; where a card has taken the box's place it stands under the card
// (`alone`). In a low window, or over a phone's keyboard, it stands in the chat's header instead (`header`), in a bot's own chat as in a room: the header is
// the one part of a chat that nothing can push off the screen. Which of the places draws it is decided here, so it is always one.
// Today's box for the Chief stands on a page with no chat header (`noHeader`): there it stays in the box.
// It stops the turn and answers nothing: the card stays the owner's.
import { Square } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { SHORT_MEDIA_QUERY, useMediaQuery } from "@/lib/media-query";
import { roomThreadWorking } from "@/lib/room-thread-work";
import { useKeyboardOpen } from "@/lib/visual-viewport";
import { useStore, type Bot, type Group } from "@/state/store";

/** Whether Stop stands in the chat's header now. */
export function useStopInHeader(): boolean {
  const short = useMediaQuery(SHORT_MEDIA_QUERY), keyboard = useKeyboardOpen();
  // An iPhone's keyboard takes the lower half without making the window any lower.
  return short || keyboard;
}

export function StopTurn({ bot, group, alone, header, noHeader }: { bot?: Pick<Bot, "id" | "threadId" | "busy" | "turnStartedAt">; group?: Group; alone?: boolean; header?: boolean; noHeader?: boolean }) {
  const { dispatch } = useStore();
  if (useStopInHeader() !== Boolean(header) && !noHeader) return null;
  if (!(group ? roomThreadWorking(group) : bot?.busy)) return null;
  // A bot's header is one row of icons, on a phone 320 px wide too.
  const started = group?.workingThreads?.[group.threadId]?.startedAt ?? undefined;
  const worded = alone || (header && group);
  const stop = (
    <button
      // One turn, one button: held down while the next turn begins, it does not stop that one. A room's Stop is for all its work.
      key={group ? `${group.threadId}:${started ?? ""}` : `${bot?.threadId}:${bot?.turnStartedAt ?? ""}`}
      type="button"
      // In a direct chat, Stop holds the queue and Inject runs the named sends.
      onClick={() => {
        if (group) dispatch({ type: "interruptGroup", groupId: group.id, threadId: group.threadId, turnStartedAt: started });
        else if (bot) dispatch({ type: "interrupt", botId: bot.id, threadId: bot.threadId, queueIds: [], turnStartedAt: bot.turnStartedAt ?? undefined });
      }}
      aria-label={t("chatHeader.stop")}
      title={t("chatHeader.stopShort")}
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink",
        worded ? "min-h-8 gap-1.5 border border-hairline/40 bg-raised px-3 text-[13px]" : "size-8",
        header && !worded && "border border-hairline/40 bg-raised",
        alone && "max-md:min-h-11",
        // In the header's one line it keeps the line's height, and a finger has 44px. In px, as the gap beside it: at a larger
        // text size it must not reach over the chat list.
        header && "relative ml-auto before:absolute before:-inset-[6px] before:content-['']",
      )}
    >
      <Square size={worded ? 12 : 14} className="fill-current" />
      {worded && <span>{t("chatHeader.stopShort")}</span>}
    </button>
  );
  return alone ? <div className="pointer-events-auto mb-2 flex justify-end max-md:-mx-2">{stop}</div> : stop;
}
