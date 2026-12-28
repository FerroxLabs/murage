// SPDX-License-Identifier: AGPL-3.0-or-later
import { leaveSettingsPage } from "@/lib/settings-leave";
import { useEffect, useRef } from "react";
import { openNotificationTarget, useStore } from "@/state/store";
import { openInboxLink } from "@/lib/open-inbox-link";
import type { TrayOpenTarget } from "@/types/muragebox";
import { FOCUS_COMPOSER_EVENT, requestDictation } from "@/lib/composer-focus";
import { requestCall } from "@/lib/call";

const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;

/** Composer.tsx listens for this; it lives in lib/composer-focus.ts. */
export { FOCUS_COMPOSER_EVENT };

/** What the menu bar / tray menu asks the window to show: an approval card,
 * a running conversation, or a bot's chat with the composer focused. */
export function useTrayIntents() {
  const { state, dispatch } = useStore();
  const latest = useRef(state);
  latest.current = state;
  useEffect(() => window.muragebox?.tray?.onOpen((target: TrayOpenTarget) => {
    if (target?.kind === "connector" && id(target.reconnectIncidentId) && id(target.threadId)) {
      openNotificationTarget(dispatch, target, latest.current);
    } else if (target?.kind === "approval" && id(target.threadId) && id(target.messageId)) {
      leaveSettingsPage(() => {
        const current = latest.current;
        void openInboxLink({ threadId: target.threadId, messageId: target.messageId }, current, dispatch).catch(() => {
          if (id(target.botId)) openNotificationTarget(dispatch, { botId: target.botId, threadId: target.threadId }, current);
        });
      });
    } else if (target?.kind === "conversation" && id(target.botId) && id(target.threadId)) {
      openNotificationTarget(dispatch, { botId: target.botId, threadId: target.threadId }, latest.current);
    } else if (target?.kind === "compose" && id(target.botId) && latest.current.bots.some(bot => bot.id === target.botId)) {
      leaveSettingsPage(() => {
        dispatch({ type: "select", id: target.botId });
        // N12/N13: Dictate or Call from the pill, the edge dock or the bubble; the bot's own mic or call button answers once on screen.
        if (target.voice === "call") requestCall(target.botId);
        else if (target.voice === "dictate") requestDictation(target.botId);
        // after the chat for that bot has rendered
        requestAnimationFrame(() => requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { botId: target.botId } }))));
      });
    }
  }), [dispatch]);
}
