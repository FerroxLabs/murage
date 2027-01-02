// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { CalendarDays, ChevronRight, MessageSquare } from "lucide-react";
import { settingsCover } from "@/lib/settings-frame";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { localeCode, t } from "@/lib/i18n";
import { allHeldTasks } from "@/lib/task-window";
import { botSettingsWord as word } from "../settings/bot-settings-words";
import { RowMark } from "../settings/SettingRows";
import { SettingsSection } from "./section";
import type { BotPanelCtx } from "./context";

export function HistoryPart({ ctx }: { ctx: BotPanelCtx }) {
  const { bot, section, olderHistory, state, dispatch } = ctx;
  const open = (threadId: string) => leaveSettingsPage(() => {
    if (settingsCover(state)) dispatch({ type: "select", id: bot.id, threadId });
    dispatch({ type: "switchTask", botId: bot.id, threadId });
  });
  const routineThreads = new Set((state.routineRuns ?? [])
    .filter(run => run.botId === bot.id && run.target === "bot" && run.triggerSource !== "channel")
    .map(run => run.threadId));
  for (const routine of state.routines ?? []) {
    if (routine.botId === bot.id && routine.target === "bot") routineThreads.add(routine.threadId);
  }
  // A page can begin mid-conversation, so only a vouched first row identifies who opened it.
  const opening = bot.messages?.find(message => message.seq === 1 && !message.unstored && !message.unvouched);
  const locale = localeCode();
  const dayFormat = new Intl.DateTimeFormat(locale, { dateStyle: "long" });
  const timeFormat = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
  const now = new Date(Date.now());
  const today = now.toDateString();
  now.setDate(now.getDate() - 1);
  const yesterday = now.toDateString();
  const hasDate = (at: number) => at > 0 && Number.isFinite(new Date(at).getTime());
  const tasks = allHeldTasks(bot).sort((a, b) => (hasDate(b.createdAt) ? b.createdAt : 0) - (hasDate(a.createdAt) ? a.createdAt : 0));
  const days = new Map<string, typeof tasks>();
  for (const task of tasks) {
    const date = hasDate(task.createdAt) ? new Date(task.createdAt) : null;
    const localDay = date?.toDateString();
    const day = localDay === today ? word("historyToday") : localDay === yesterday ? word("historyYesterday") : date ? dayFormat.format(date) : "";
    const rows = days.get(day);
    if (rows) rows.push(task);
    else days.set(day, [task]);
  }
  return (
    <SettingsSection id="history" active={section}>
      <div id="bot-setting-history" data-setting="bot.history.history" className="space-y-4">
        {[...days].map(([day, rows]) => (
          <div key={day}>
            {day && <h3 className="mb-2 px-1 text-[13px] font-semibold">{day}</h3>}
            <ul className="bot-look-card divide-y divide-hairline">
              {rows.map(task => {
                const first = task.threadId === bot.threadId ? opening : undefined;
                const routine = first?.actorKind === "routine" || routineThreads.has(task.threadId);
                const starter = first?.role === "user" && first.actorKind === "owner" ? "historyStartedByYou"
                  : routine ? "historyStartedByRoutine" : undefined;
                return <li key={task.threadId}>
                  <button type="button" onClick={() => open(task.threadId)} className="flex min-h-12 w-full items-center gap-3 rounded-xl px-4 py-2.5 text-left hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-focus">
                    <RowMark icon={starter === "historyStartedByRoutine" ? CalendarDays : MessageSquare} />
                    <div className="min-w-0 flex-1 wrap-anywhere">
                      <p className="text-[14px] font-medium">{task.title}</p>
                      {starter && <p className="text-[12px] text-ink-secondary">{word(starter)}</p>}
                    </div>
                    <span className="text-right text-[12px] text-ink-secondary">
                      {hasDate(task.createdAt) && <time dateTime={new Date(task.createdAt).toISOString()}>{timeFormat.format(task.createdAt)}</time>}
                      {task.threadId === bot.threadId && <span className="block">{t("settings.bot.history.current")}</span>}
                    </span>
                    <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
                  </button>
                </li>;
              })}
            </ul>
          </div>
        ))}
        {!tasks.length && <p className="text-[13px] text-ink-secondary">{t("settings.bot.history.none")}</p>}
        {olderHistory.hasMore && <button type="button" disabled={olderHistory.loading} onClick={olderHistory.loadMore} className="bot-look-action">{olderHistory.loading ? t("settings.bot.history.loadingOlder") : word("historyShowOlder")}</button>}
        {olderHistory.failed && !olderHistory.loading && <p role="alert" className="text-[13px] text-danger">{t("settings.bot.history.loadFailed")}</p>}
      </div>
    </SettingsSection>
  );
}
