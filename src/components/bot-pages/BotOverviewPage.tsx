// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { CalendarDays, Gauge, GraduationCap, type LucideIcon } from "lucide-react";
import { localeCode, t } from "@/lib/i18n";
import { stateForBot } from "@/lib/mascot";
import { accountOfBot } from "@/lib/settings-accounts";
import { payerOf, selectionInUse } from "@/lib/provider-model-picker";
import { monthUsageRows } from "@/lib/usage";
import { sw } from "@/lib/settings-words";
import { botRoleTitle } from "@/lib/bot-role";
import { settingsCover } from "@/lib/settings-frame";
import { settingsPageLabel } from "@/lib/settings-sections";
import { FILE_DISPLAYS } from "../../../shared/file-display";
import { BotRoleControl } from "../BotRoleControl";
import { BotSetupAction } from "../BotIntakeCard";
import { LearningOverviewLine } from "../LearningOverviewLine";
import { REMOTE_CONTROL_ANCHOR, RemoteControlNotice } from "../RemoteControlNotice";
import { BotAvatar } from "../Avatar";
import { Button } from "../ui/Button";
import { Segmented } from "../ui/Segmented";
import { RowMark, SetGroup, SetRow } from "../settings/SettingRows";
import { useSettingsProblems } from "../settings/settings-problems";
import { botSettingsWord } from "../settings/bot-settings-words";
import { activeSettingsRole, settingsRoleLabel, type BotSettingsSection } from "../bot-settings-sections";
import { SettingsSection } from "./section";
import type { BotPanelCtx } from "./context";

function Fact({ icon, label, value, note, action, open }: {
  icon: LucideIcon; label: string; value?: string; note?: string; action?: string; open?: () => void;
}) {
  return <div className="lk-card bot-overview-fact flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 p-3.5">
    <RowMark icon={icon} />
    <div className="min-w-0 flex-1">
      <p className="text-xs leading-4 text-ink-secondary">{label}</p>
      {value && <p className="text-base leading-5 font-semibold text-ink">{value}</p>}
      {note && <p className="text-xs leading-4 text-ink-secondary">{note}</p>}
    </div>
    {action && open && <Button onClick={open}>{action}</Button>}
  </div>;
}

const formatted = (n: number) => n.toLocaleString(localeCode());

export function OverviewHeadPart({ ctx }: { ctx: BotPanelCtx }) {
  const { bot, section, desktop, hasTeammates, state, dispatch } = ctx;
  const accounts = useSettingsProblems()?.reading;
  const connections = state.config?.modelConnections ?? [];
  const selection = accounts && bot.modelSelection?.model ? selectionInUse(bot.modelSelection, connections) : undefined;
  const payerId = selection && accountOfBot(selection, state.instances, accounts?.connections ?? []);
  const payerKind = selection && payerOf(selection, state.instances, accounts?.connections ?? []);
  const payer = accounts?.accounts.find(account => account.id === payerId && account.ready && account.payer === payerKind);
  const month = monthUsageRows([bot])[0];
  const routines = state.routines?.filter(routine => routine.botId === bot.id && routine.enabled).length;
  const open = (section: BotSettingsSection) => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section } });
  return (
    <SettingsSection id="overview" active={section}>
      <div id="bot-setting-setup" data-setting="bot.overview.setup" className="bot-overview-intro">
        <BotSetupAction bot={bot} />
        {desktop === true && <LearningOverviewLine key={bot.id} botId={bot.id}>{total =>
          <Fact icon={GraduationCap} label={botSettingsWord("learnedThisMonth")}
            value={total ? botSettingsWord(total === 1 ? "thingLearned" : "thingsLearned", { n: formatted(total) }) : undefined}
            action={botSettingsWord("readLearning")} open={() => open("learning")} />
        }</LearningOverviewLine>}
        <Fact icon={CalendarDays} label={sw("settings.center.routines")}
          value={routines ? botSettingsWord("routinesEnabled", { n: formatted(routines) }) : undefined}
          action={sw("settings.models.open")} open={() => open("routines")} />
        <Fact icon={Gauge} label={botSettingsWord("thisMonth")}
          value={month && botSettingsWord(month.replies === 1 ? "reply" : "replies", { n: formatted(month.replies) })}
          note={payer && (selection?.connectionId ? botSettingsWord("usualPayer", { name: payer.name }) : sw("settings.home.usualOn", { name: payer.name }))}
          action={sw("settings.center.usage")} open={() => open("usage")} />
      </div>
      {hasTeammates && bot.installedPackage?.sourceRole && <div className="rounded-xl bg-card p-4 text-[13px]">
        <p>{t("settings.bot.overview.importedRole", { role: settingsRoleLabel(bot.installedPackage.sourceRole) })}</p>
        {bot.installedPackage.sourceTeam && <p className="mt-1">{t("settings.bot.overview.importedTeam", { team: bot.installedPackage.sourceTeam })}</p>}
        <p className="mt-2 text-ink-secondary">{bot.installedPackage.sourceRole === activeSettingsRole(bot)
          ? t("settings.bot.overview.roleMatches") : t("settings.bot.overview.roleInactive")}</p>
        <p className="mt-1 text-ink-secondary">{t("settings.bot.overview.noGrant")}</p>
      </div>}
    </SettingsSection>
  );
}

export function OverviewRolePart({ ctx }: { ctx: BotPanelCtx }) {
  const { bot, section, canCoordinate, hasTeammates, desktop, state, dispatch, patch } = ctx;
  const team = !bot.individual && bot.section?.trim();
  const teammates = team && state.bots.filter(member => !member.hidden && !member.individual && member.section?.trim() === team);
  const fileDisplay = bot.fileDisplay ?? "follow";
  const fileTitle = botSettingsWord("filesBotMakesOpen", { name: bot.name });
  return (
    <SettingsSection id="overview" active={section}>
      <div id="bot-setting-role" data-setting="bot.overview.role" className="empty:hidden">{hasTeammates && <BotRoleControl bot={bot} canCoordinate={canCoordinate} />}</div>
      {hasTeammates && <p className="sr-only">{botRoleTitle(bot)}</p>}
      {hasTeammates && teammates && teammates.length > 1 && <div className="bot-overview-team flex flex-wrap items-center gap-2.5 text-[13px]">
        <span className="text-ink-secondary">{team}</span>
        {teammates.map(member => <button key={member.id} type="button" title={member.name} aria-label={member.name}
          aria-current={member.id === bot.id ? "true" : undefined}
          className="grid size-9 place-items-center rounded-full hover:bg-control aria-[current=true]:ring-2 aria-[current=true]:ring-ink"
          onClick={() => dispatch({ type: "toggleSettings", open: true, botId: member.id, intent: { section: "overview" } })}>
          <BotAvatar bot={member} label="" size={30} state={stateForBot(member)} animated={false} />
        </button>)}
        {desktop === true && <Button kind="quiet" className="ms-auto" onClick={() => dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "teams" } })}>
          {sw("settings.center.teams")}
        </Button>}
      </div>}
      <SetGroup title={botSettingsWord("aboutBot", { name: bot.name })}>
        <div id="bot-setting-file-display" data-setting="bot.overview.file-display">
          <SetRow title={fileTitle} text={<>
            {fileDisplay !== "follow" && <>{t(`fileDisplay.${fileDisplay}Description`)}{" "}</>}
            {desktop === true && <button type="button" className="rounded text-ink underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
              onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "rules", anchor: "file-display-heading" })}>
              {botSettingsWord("openDefault")}
            </button>}
          </>} actions={
            <Segmented label={fileTitle} value={fileDisplay} onPick={fileDisplay => patch({ fileDisplay })}
              options={(["follow", ...FILE_DISPLAYS] as const).map(value => ({ value, label: t(`fileDisplay.${value}`) }))} />
          } />
        </div>
        <RemoteControlNotice key={bot.id} botId={bot.id} renderLink={settingsCover(state) ? () =>
          <SetRow title={botSettingsWord("remoteControlNotice")} value={settingsPageLabel("messaging")}
            onOpen={() => dispatch({ type: "toggleAppSettings", open: true, section: "messaging", anchor: REMOTE_CONTROL_ANCHOR })} />
          : undefined} />
      </SetGroup>
    </SettingsSection>
  );
}
