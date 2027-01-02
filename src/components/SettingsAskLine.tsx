// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Open an answering bot's chat with a draft question, after the Settings leave check.
import { MessageCircle } from "lucide-react";
import { useStoreIfAny } from "@/state/store";
import { askBotTarget, askYourBot } from "@/lib/health-actions";
import { DISCARD_SETTINGS_CHANGES, settingsDrafts } from "@/lib/settings-drafts";
import { leaveBotPage, leaveSettingsPage } from "@/lib/settings-leave";
import { t } from "@/lib/i18n";
import { botSettingsWord } from "./settings/bot-settings-words";
import { SettingsProblemsScope, useSettingsProblems } from "./settings/settings-problems";

export function SettingsAskLine({ botId }: { botId?: string } = {}) {
  const store = useStoreIfAny();
  if (!store?.state.bots?.length) return null;
  return <SettingsProblemsScope><AvailableSettingsAskLine botId={botId} /></SettingsProblemsScope>;
}

function AvailableSettingsAskLine({ botId }: { botId?: string }) {
  const store = useStoreIfAny();
  const facts = useSettingsProblems();
  const bots = store?.state.bots.filter(bot => facts?.answering.has(bot.id)) ?? [];
  const preferred = bots.find(bot => bot.id === botId && !bot.hidden);
  const target = preferred ?? askBotTarget(bots);
  if (!store || !target) return null;
  const { dispatch } = store;
  const go = () => askYourBot(`${t("settings.askLine.prefill")} `, [target], (id) => dispatch({ type: "select", id }));
  const ask = () => {
    if (store.state.settingsFrame) return leaveSettingsPage(go);
    if (settingsDrafts.anyUnsaved() && !window.confirm(DISCARD_SETTINGS_CHANGES)) return;
    leaveBotPage(() => {
      settingsDrafts.clear();
      dispatch({ type: "toggleSettings", open: false });
      dispatch({ type: "toggleAppSettings", open: false });
      go();
    });
  };
  if (botId) return (
    <p data-settings-ask-line className="flex min-w-0 items-center gap-2 text-[13px] text-ink">
      <MessageCircle size={15} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 wrap-anywhere">{botSettingsWord("askLinePrompt")}{" "}
        <a href={`#open=bot:${encodeURIComponent(target.id)}&compose=1`} onClick={event => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          ask();
        }} className="rounded underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-focus">
          {botSettingsWord("askLineLink", { name: target.name })}
        </a>
      </span>
    </p>
  );
  return (
    <p data-settings-ask-line className="pt-2 text-center text-[12.5px] text-ink-secondary">
      <button type="button" onClick={ask} className="rounded underline-offset-2 hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
        {t("settings.askLine.text", { chief: target.name })}
      </button>
    </p>
  );
}
