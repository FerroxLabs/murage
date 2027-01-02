// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Clock, CreditCard, GitBranch, Cpu } from "lucide-react";
import { botInstances, modelChip, usePickerConnections } from "../ModelChip";
import { payerOf, selectionInUse } from "@/lib/provider-model-picker";
import { livePlan, planLimitClock, useKeptChats, useSettingsProblems } from "../settings/settings-problems";
import { SetRow } from "../settings/SettingRows";
import { botSettingsWord as word } from "../settings/bot-settings-words";
import { ModelRouteRow } from "../ModelRouteRow";
import { ModelPicker } from "../ModelPicker";
import { BotFollowModelRow, LimitBackupRow } from "../BotModelRows";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { effortChoices } from "@/lib/effort-label";
import { useSurfaceState } from "@/lib/use-surface";
import { SettingsSection } from "./section";
import type { BotPanelCtx } from "./context";
// The effort words and "An account you removed" are in the lazy pack; a bot's settings can open before the app's own.
import "@/lib/settings-copy";

export function ModelPart({ ctx }: { ctx: BotPanelCtx }) {
  const { bot, section, desktop, dispatch, engine, state } = ctx;
  const kept = useKeptChats(bot);
  const selection = bot.modelSelection;
  const backup = bot.limitBackup?.selection;
  const [accounts] = usePickerConnections(selection.connectionId);
  const [backupAccounts] = usePickerConnections(backup?.connectionId);
  const instances = botInstances(state.instances, bot);
  const model = selection.model ? modelChip(selection, instances, accounts) : undefined;
  const payer = model && payerOf(selectionInUse(selection, accounts), instances, accounts);
  const readings = useSettingsProblems();
  const problem = readings?.botProblems.get(bot.id);
  let limit: string | undefined;
  if (problem?.action === "relief" && problem.account && readings) {
    const until = livePlan(problem.account, readings.usage, bot, readings.now, readings.reading.health).usedUntil;
    const clock = planLimitClock(until, readings.now);
    limit = clock ? word(clock.today ? "modelUntilToday" : "modelUntil", { time: clock.time }) : t("projects.strip.limitReached");
  } else if (problem?.anchor === "spend-limit-heading") {
    limit = problem.title;
  }
  const next = backup?.model ? modelChip(backup, instances, backupAccounts) : undefined;
  const steps: Array<{ label: string; value?: string | null; icon: typeof Cpu; change?: boolean }> = [
    { label: t("settings.bot.model.title"), value: model?.label, icon: Cpu, change: true },
    { label: word("modelPaidBy"), value: payer === "flux" ? t("modelPicker.fluxCredit") : payer === "unknown" ? null : model?.pays, icon: CreditCard },
    { label: word("modelAtLimit"), value: limit, icon: Clock },
    { label: word("modelBackup"), value: backup ? next?.label : selection.model ? t("slik.backupNone") : undefined, icon: GitBranch },
  ].filter(step => Boolean(step.value));

  // The server refuses the change from a paired phone, as it does while the bot works.
  const surface = useSurfaceState(), elsewhere = surface.confirmed && surface.desktop === false;
  // Keep the saved effort visible even when the engine no longer offers it.
  const effortLevels = engine?.capabilities?.effortLevels ?? [];
  const savedEffort = bot.modelSelection.effort;
  const effortTitle = t("settings.bot.effort.title");
  // The card opens the same picker as the button in the row below, which takes the focus back when the picker closes.
  const openPicker = () => {
    const button = document.querySelector<HTMLButtonElement>('#bot-setting-model button[aria-haspopup="dialog"]');
    button?.click();
    // The list opens under the button, so the button goes to the top: with large text little of the page is left below it.
    button?.scrollIntoView?.({ block: "start" });
  };
  return (
    <SettingsSection id="model" active={section}>
      {steps.length > 0 && <ol aria-label={word("modelAtGlance")} className="bot-model-flow">
        {steps.map(({ label, value, icon: Icon, change }) => {
          const facts = <>
            <div className="flex items-center gap-2 text-[12px] text-ink-secondary">
              <Icon aria-hidden="true" size={16} className="shrink-0" />
              <span>{label}</span>
              {change && <span aria-hidden="true" className="ms-auto text-ink underline">{t("modelPicker.pill.change")}</span>}
            </div>
            <b className="mt-1 block text-[15px] font-semibold">{value}</b>
            {change && <span className="sr-only">{t("modelPicker.pill.change")}</span>}
          </>;
          return <li key={label} className="bot-look-card">
            {change ? <button type="button" data-model-card="" aria-haspopup="dialog" onClick={openPicker}>{facts}</button> : facts}
          </li>;
        })}
      </ol>}
      <div className="bot-look-card divide-y divide-hairline">
        <div id="bot-setting-model" data-setting="bot.model.model" className="p-4">
          <ModelRouteRow engine={engine} selection={bot.modelSelection} manage={() => dispatch({ type: "toggleAppSettings", open: true, section: "models", anchor: "engines-heading" })} className="mb-3" />
          <ModelPicker
            bot={bot}
            contained
            onSaved={kept.saved}
            label={
              <div>
                <div className="text-[15px] font-medium text-ink">{t("settings.bot.model.title")}</div>
                <div className="mt-0.5 text-[13px] text-ink-secondary">
                  {t("slik.botModelDetail")}
                </div>
              </div>
            }
          />
          <BotFollowModelRow bot={bot} own={kept.chats} name={kept.name} />
        </div>
        <div id="bot-setting-backup" data-setting="bot.model.backup" className="empty:hidden">{desktop && <LimitBackupRow key={bot.id} bot={bot} />}</div>

        {!!engine && (effortLevels.length > 0 || !!savedEffort) && (
          <div id="bot-setting-effort" data-setting="bot.model.effort">
            {/* Some engines keep a previously applied effort after the app stops sending it. */}
            <SetRow title={effortTitle}
              text={elsewhere ? t("canTalk.desktopOnly") : bot.busy ? sw("picker.busy", { bot: bot.name }) : savedEffort ? t("settings.bot.effort.note") : t("settings.bot.effort.noteEngineDecides")}
              actions={<select className="bot-model-select disabled:opacity-50" aria-label={effortTitle} value={savedEffort ?? ""}
                disabled={bot.busy || elsewhere}
                onChange={event => dispatch({ type: "setEffort", botId: bot.id, effort: (event.target.value || undefined) as typeof savedEffort })}>
                {effortChoices(sw("picker.effort.default"), effortLevels, savedEffort).map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
              </select>}
            />
          </div>
        )}
      </div>
    </SettingsSection>
  );
}
