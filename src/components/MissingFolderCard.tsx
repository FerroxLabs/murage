// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { FolderOpen } from "lucide-react";
import { t } from "@/lib/i18n";
import { findTask } from "@/lib/task-window";
import { useEnsureTask } from "@/lib/use-ensure-task";
import { useOwnersComputer } from "@/lib/use-surface";
import { useStore, type Group, type Message } from "@/state/store";
import { Button } from "./ui/Button";
import { ErrorCard } from "./ui/ErrorCard";

export function MissingFolderCard({ failure, room, details, onRetry }: {
  failure: NonNullable<Message["startFailure"]>; room?: Group; details?: string; onRetry?: () => void;
}) {
  const { state, dispatch } = useStore();
  const computer = useOwnersComputer();
  const bot = computer && state.bots.find(b => b.id === failure.botId);
  // A handoff can target a different chat from the one open on the bot.
  const inRoom = room?.threadId === failure.threadId;
  useEnsureTask("bot", bot && !inRoom ? bot.id : undefined, failure.threadId);
  const path = bot && (inRoom ? room.pinnedCwd : findTask(bot, failure.threadId)?.cwd);
  return <div role="alert" className="w-full max-w-[42rem] [overflow-wrap:anywhere]">
    <ErrorCard icon={FolderOpen} tone="warn" title={t("missingFolder.title", { bot: failure.name })}
      text={path ? t(onRetry ? "missingFolder.retry" : "missingFolder.message", { path }) : t("missingFolder.noPath")}
      action={bot && <Button kind="primary" onClick={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id,
        intent: { section: "access", anchor: "bot-setting-folder" } })}>{t("projects.work.chooseFolder")}</Button>}
      second={onRetry && <Button kind="quiet" onClick={onRetry}>{t("delegationHeld.sendAgain")}</Button>}
      details={computer ? details : undefined} />
  </div>;
}
