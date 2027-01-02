// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { plainError } from "@/lib/plain-error";
import { t } from "@/lib/i18n";
import { useDesktopSurface } from "@/lib/use-surface";
import { api, useStoreActions, useStoreSelector, type Message } from "@/state/store";
import { DAY_WATCH_CHOICES, DAY_WATCH_KEEP, DAY_WATCH_KEEP_CHOICES } from "../../shared/day-watch-offer";

export function DayWatchNotice({ routineId }: { routineId: string }) {
  const desktop = useDesktopSurface();
  const { dispatch } = useStoreActions();
  const enabled = useStoreSelector(state => state.routines.find(routine => routine.id === routineId)?.enabled);
  return <div className="text-[13px] text-ink-secondary">
    {t("routines.briefStarted")}{" "}
    {enabled === false ? t("settings.bot.routines.paused") : enabled && desktop &&
      <button type="button" className="min-h-9 rounded-lg px-3 font-medium text-accent hover:bg-raised"
        onClick={() => dispatch({ type: "updateRoutine", routineId, patch: { enabled: false } })}>{t("chatHeader.stopShort")}</button>}
  </div>;
}

export function DayWatchOfferCard({ threadId, card }: { threadId: string; card: NonNullable<Message["card"]> }) {
  const desktop = useDesktopSurface();
  const [busy, setBusy] = useState(false);
  const [answered, setAnswered] = useState<string>();
  const [error, setError] = useState<string>();
  const answer = card.answered ?? answered;
  const keep = card.title === DAY_WATCH_KEEP;
  const choices = keep ? DAY_WATCH_KEEP_CHOICES : DAY_WATCH_CHOICES;
  const yes = keep ? t("dayWatch.keep") : t("dayWatch.turnOn");
  const no = keep ? t("dayWatch.stop") : t("dayWatch.notNow");

  async function resolve(choice: keyof typeof DAY_WATCH_CHOICES) {
    setBusy(true);
    setError(undefined);
    try {
      await api("/api/routines/day-watch", { method: "POST", body: JSON.stringify({ threadId, choice }) });
      setAnswered(choices[choice]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That answer did not go through. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="w-full max-w-[840px] rounded-2xl border border-hairline/50 bg-card p-4" aria-busy={busy}>
      <div className="text-[15px] font-semibold text-ink">{keep ? t("dayWatch.keepQuestion") : t("dayWatch.title")}</div>
      {answer && <p className="mt-2 text-[13px] text-ink-secondary">{answer === choices["turn-on"] ? yes : no}</p>}
      {!answer && (error || card.held) && <p role="alert" className="mt-2 text-[13px] text-warning">{plainError(error || card.held!).line}</p>}
      {!answer && desktop === true && card.options.length === 2 && (
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void resolve("turn-on")} className="min-h-9 rounded-lg bg-accent px-3 text-[13px] font-medium text-white disabled:opacity-60">{yes}</button>
          <button type="button" disabled={busy} onClick={() => void resolve("not-now")} className="min-h-9 rounded-lg bg-control px-3 text-[13px] font-medium text-ink disabled:opacity-60">{no}</button>
        </div>
      )}
    </div>
  );
}
