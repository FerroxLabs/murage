// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { ArrowUpCircle, Plug, Smartphone, TriangleAlert } from "lucide-react";
import { api, useStore, type Bot } from "@/state/store";
import { accountOfBot } from "@/lib/settings-accounts";
import { settingsPageLabel } from "@/lib/settings-sections";
import { resolveSettingsSection } from "@/lib/settings-pages";
import { leaveSettingsPage } from "@/lib/settings-leave";
import { sw } from "@/lib/settings-words";
import { t } from "@/lib/i18n";
import { botSettingsWord } from "./bot-settings-words";
import { currentLocalEngineLogin } from "@/lib/engine-signin-surface";
import { Button } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import { EngineSignInButton } from "../EngineSignInButton";
import SubscriptionSignIn from "../SubscriptionSignIn";
import { AccountChoice } from "./AccountChoice";
import { AccountMark } from "./ModelAccounts";
import { keptChatsNote } from "./own-chats";
import { RowMark, SetGroup, SetRow } from "./SettingRows";
import { cannotAnswer, type SettingsProblem, useSettingsProblems } from "./settings-problems";

export const refreshSettingsAccounts = () => window.dispatchEvent(new Event("murage:provider-connections-changed"));

export function ProblemButton({ problem, bot, header = false }: { problem: SettingsProblem; bot?: Bot; header?: boolean }) {
  const { state, dispatch, refreshInstances } = useStore();
  const [open, setOpen] = useState<{ bot?: Bot }>();
  const reliefBot = open?.bot;
  const facts = useSettingsProblems();
  const account = problem.account;
  const target = bot ?? (problem.bots.length === 1 ? state.bots.find(bot => bot.id === problem.bots[0]) : undefined);
  const choose = problem.action === "choose";
  const relief = problem.action === "relief";
  const direct = header && problem.action === "signin";
  const engine = direct ? account?.engines[0] : undefined;
  const signin = direct ? account?.signIn : null;
  const sectionName = settingsPageLabel(resolveSettingsSection(problem.section).section);
  const label = (choose || relief) && !target ? sw("settings.models.open") : !header && problem.action === "signin" ? account?.fix?.label ?? problem.label : problem.label;
  const name = problem.name ?? (label === sw("settings.models.open") ? sw("settings.models.openName", { name: sectionName }) : label);
  const click = () => {
    if (problem.action === "update") { void window.muragebox?.updater?.install(); return; }
    if (problem.action === "computer") { leaveSettingsPage(() => dispatch({ type: "toggleComputer", open: true })); return; }
    if ((relief && target) || signin) { setOpen({ bot: target }); return; }
    if (choose && target) { dispatch({ type: "toggleSettings", open: true, botId: target.id, intent: { section: "model" } }); return; }
    dispatch({ type: "toggleAppSettings", open: true, section: choose || relief ? "whoPays" : problem.section, anchor: problem.anchor });
  };
  if (engine && currentLocalEngineLogin()) return <EngineSignInButton secondary instanceId={engine.instanceId} name={account!.name}
    command={engine.install?.signInCommand} label={problem.label} onDone={() => { void refreshInstances(); refreshSettingsAccounts(); }} />;
  return <>
    <Button aria-label={name} onClick={click}>{label}</Button>
    {reliefBot && relief && <AccountChoice bot={reliefBot} title={bot && !header ? `${problem.label} · ${reliefBot.name}` : problem.label} again={problem.again} onClose={() => setOpen(undefined)} save={(selection, payerConfirmation, chosen) => new Promise<void>((resolve, reject) => {
      if (!selection) { reject(new Error("Missing model")); return; }
      dispatch({ type: "setModel", botId: reliefBot.id, selection, ifEngineRev: reliefBot.engineRev ?? 0, payerConfirmation, refused: reject, saved: () => {
        // The row is gone once the bot can answer: what stayed as it was is said once more in the window's own line.
        const keeps = facts?.ownChats(chosen?.chats);
        if (keeps) dispatch(keptChatsNote(reliefBot.name, chosen!.account, keeps));
        resolve();
      } });
    })} />}
    {open && signin && <Dialog title={problem.label} onClose={() => setOpen(undefined)}>
      <SubscriptionSignIn only={signin} startNow={{ plan: signin, press: 1 }} connections={facts?.reading.connections ?? []} onChanged={refreshSettingsAccounts} />
    </Dialog>}
  </>;
}

export function problemText(problem: SettingsProblem, bots: readonly Bot[], keptChats?: (bot: Bot) => string) {
  if (problem.action !== "relief") return problem.text;
  const keeps = problem.bots.flatMap(id => {
    const bot = bots.find(each => each.id === id), line = bot && keptChats?.(bot);
    return line ? [problem.bots.length === 1 ? line : `${bot.name}: ${line}`] : [];
  });
  return [problem.text, ...keeps].filter(Boolean).join(" ") || undefined;
}

export function SettingsProblemRows({ problems, getTitle = problem => problem.title }: {
  problems: readonly SettingsProblem[]; getTitle?: (problem: SettingsProblem) => string;
}) {
  const { state } = useStore();
  const facts = useSettingsProblems();
  return <SetGroup title={sw("settings.home.needsCount", { n: problems.length })}>
    {problems.map(problem => <SetRow key={problem.id} needs
      icon={problem.id === "apps" || problem.id.startsWith("mcp-") ? Plug : problem.id === "phone" ? Smartphone : problem.id === "update" ? ArrowUpCircle : TriangleAlert}
      mark={problem.account && <RowMark><AccountMark account={problem.account} /></RowMark>}
      title={getTitle(problem)} text={problemText(problem, state.bots, facts?.keptChats)} actions={<ProblemButton problem={problem} />} />)}
  </SetGroup>;
}

export function BotProblemMark({ problem }: { problem: SettingsProblem }) {
  return <span className="flex min-w-0 items-start gap-1.5 text-ink">
    <TriangleAlert size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />
    <span className="min-w-0 break-words">{cannotAnswer(problem)}</span>
  </span>;
}

export function BotAnswerNotice({ bot }: { bot: Bot }) {
  const facts = useSettingsProblems();
  const problem = facts?.botProblems.get(bot.id);
  if (!problem) return null;
  const keeps = problem.action === "relief" ? facts!.keptChats(bot) : "";
  return <div role="status" data-bot-answer-problem className="bot-settings-hero-status flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
    <BotProblemMark problem={problem} />
    {keeps && <span data-own-chats className="min-w-0 break-words text-xs text-ink-secondary">{keeps}</span>}
    <span className="sr-only">{t("settings.title")} · {sw("settings.home.needsCount", { n: facts!.problems.length })}</span>
    <ProblemButton bot={bot} problem={problem} header />
  </div>;
}

export function NewBotPayerRow() {
  const { state, dispatch } = useStore();
  const facts = useSettingsProblems()!;
  const [open, setOpen] = useState(false);
  const current = state.config?.newBotModel;
  const request = current ? JSON.stringify({ selections: [current] }) : "";
  const [confirmed, setConfirmed] = useState("");
  useEffect(() => {
    if (!request || open) return;
    const abort = new AbortController();
    setConfirmed("");
    void api("/api/settings/payer/choices", { method: "POST", body: request, signal: abort.signal }).then(
      ({ choices }: { choices: Array<{ confirmed?: boolean }> }) => {
        if (!abort.signal.aborted && choices[0]?.confirmed) setConfirmed(request);
      },
      () => {},
    );
    return () => abort.abort();
  }, [open, request]);
  const account = current && confirmed === request
    ? facts.reading.accounts.find(account => account.id === accountOfBot(current, state.instances, facts.reading.connections ?? []))
    : undefined;
  const title = botSettingsWord("newPayer");
  return <>
    <SetRow id="new-bot-payer-heading" title={title} text={botSettingsWord("existingPayers")} value={current ? account?.name ?? botSettingsWord("choose") : undefined}
      onOpen={() => setOpen(true)} />
    {open && <AccountChoice title={title} reset={Boolean(current)} onClose={() => setOpen(false)} save={async (selection, payerConfirmation) => {
      const config = await api("/api/config", { method: "PATCH", body: JSON.stringify({ newBotModel: selection, payerConfirmation }) });
      dispatch({ type: "configStatus", config });
    }} />}
  </>;
}
