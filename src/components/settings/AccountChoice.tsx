// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { botSettingsWord } from "./bot-settings-words";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { accountOfBot, type AccountPayer } from "@/lib/settings-accounts";
import { spendCredentialId } from "@/lib/spend-pause";
import { FLUX_ACCOUNT, accountOf, pickerModels } from "@/lib/provider-model-picker";
import { api, useStore, type Bot, type ModelSelection } from "@/state/store";
import { Button, useButtonAction } from "../ui/Button";
import { Dialog } from "../ui/Dialog";
import type { OwnChat } from "./own-chats";
import { livePlan, useSettingsProblems } from "./settings-problems";

type PayerQuote = { payer: AccountPayer; confirmation: string; chats?: OwnChat[] } | { payer: "unknown" };

const PAYER_ORDER: Record<AccountPayer, number> = { subscription: 0, flux: 1, key: 2 };

/** `again`: the bot's own account changed, so it is offered with the others. */
export function AccountChoice({ bot, title, reset, again, onClose, save }: {
  bot?: Bot; title: string; reset?: boolean; again?: boolean; onClose: () => void;
  save: (selection: ModelSelection | null, confirmation?: string, chosen?: { account: string; chats?: OwnChat[] }) => Promise<void>;
}) {
  const { state } = useStore();
  const facts = useSettingsProblems()!;
  const connections = facts.reading.connections ?? [];
  const instances = state.instances ?? [];
  const source = bot && accountOfBot(bot.modelSelection, instances, connections);
  const routes = instances.flatMap(instance => pickerModels(instance, connections));
  const candidates = facts.reading.accounts.flatMap(account => {
    if (!account.ready || !account.payer || account.id === source && !again) return [];
    const plan = livePlan(account, facts.usage, bot, facts.now, facts.reading.health);
    if (plan.usedUntil !== undefined) return [];
    if (bot && account.id === source) return [{ account, selection: bot.modelSelection, room: plan.left?.left }];
    const possible = routes.filter(({ selection }) => accountOfBot(selection, instances, connections) === account.id &&
      (account.id !== "flux" || facts.pause?.capability !== "on" || !facts.pause.held.some(row =>
        row.credentialId === spendCredentialId(selection.model, selection.connectionId) && !row.emailOnly && row.holds.length)));
    const recognizedFlux = account.id === "flux" ? possible.filter(({ selection }) =>
      accountOf(selection, instances.find(instance => instance.instanceId === selection.instanceId), connections) === FLUX_ACCOUNT) : [];
    const choices = recognizedFlux.length ? recognizedFlux : possible;
    const route = choices.find(row => row.selection.model === bot?.modelSelection?.model) ?? choices.find(row => row.recommended) ?? choices[0];
    return route ? [{ account, selection: route.selection, room: plan.left?.left }] : [];
  });
  const request = candidates.length ? JSON.stringify({ botId: bot?.id, threadId: bot?.threadId, selections: candidates.map(row => row.selection) }) : "";
  const [reading, setReading] = useState<{ request: string; choices: PayerQuote[] }>();
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!request) return;
    const abort = new AbortController();
    void api("/api/settings/payer/choices", { method: "POST", body: request, signal: abort.signal }).then(
      ({ choices }: { choices: PayerQuote[] }) => { if (!abort.signal.aborted) setReading({ request, choices }); },
      () => { if (!abort.signal.aborted) setReading({ request, choices: [] }); },
    );
    return () => abort.abort();
  }, [request, refresh]);
  const quotes = reading?.request === request ? reading.choices : undefined;
  const options = candidates.flatMap((candidate, index) => {
    const quote = quotes?.[index];
    return quote && quote.payer !== "unknown" ? [{ ...candidate, ...quote }] : [];
  }).sort((a, b) => PAYER_ORDER[a.payer] - PAYER_ORDER[b.payer] || (b.room ?? -1) - (a.room ?? -1));
  const unknown = quotes !== undefined && options.length < candidates.length;
  const firstPlan = unknown ? "" : options.find(option => option.payer === "subscription")?.account.id ?? "";
  const [pressed, setPicked] = useState<string>();
  const picked = pressed ?? firstPlan;
  const current = options.find(option => option.account.id === picked);
  const chosen = picked === "__default" && reset ? null : current?.selection;
  const action = useButtonAction(async () => {
    if (chosen === undefined) return;
    try {
      await save(chosen, current?.confirmation, current && { account: current.account.name, chats: current.chats });
      onClose();
    } catch (error) {
      if ((error as { status?: number } | null)?.status === 409) {
        setPicked("");
        setReading(undefined);
        setRefresh(n => n + 1);
      }
      throw error;
    }
  }, { working: sw("settings.models.checking"), done: t("memoryReview.saved"), failed: t("updates.early.saveError") });
  const plans = options.filter(option => option.payer === "subscription");
  const planWord = (option: (typeof options)[number]) => {
    const plan = option.account.connections[0]?.signIn?.plan;
    const planName = plan ? `${plan.charAt(0).toUpperCase()}${plan.slice(1)}` : option.account.name;
    return [
      botSettingsWord("included", { name: planName }),
      plans.length > 1 && option === plans[0] && option.room !== undefined
        && plans.every(other => other.room !== undefined) && option.room > plans[1]!.room! ? botSettingsWord("mostRoom") : "",
    ].filter(Boolean).join(" ");
  };
  const keeps = facts.ownChats((current ?? options[0])?.chats);
  return <Dialog title={title} onClose={onClose} actions={<>
    <Button onClick={onClose}>{t("outcome.cancel")}</Button>
    <Button kind="primary" action={action} disabled={chosen === undefined}>{botSettingsWord("confirm")}</Button>
  </>}>
    {candidates.length > 0 && quotes === undefined && <p role="status" className="text-sm text-ink-secondary">{sw("settings.models.checking")}</p>}
    {unknown && <p role="status" className="text-sm text-ink-secondary">{sw("settings.ai.payerUnknown")}</p>}
    {(!candidates.length || (unknown && !options.length)) && <p className="text-sm text-ink-secondary">{botSettingsWord("noAlternative")}</p>}
    {(options.length > 0 || reset) && <fieldset className="min-w-0 space-y-2">
      <legend className="mb-2 text-sm text-ink-secondary">{botSettingsWord("whichAccount")}</legend>
      {options.map(option => <label key={option.account.id} className="flex min-h-11 items-center gap-3 rounded-lg border border-hairline/50 px-3 py-2 text-sm">
        <input type="radio" name="settings-payer" value={option.account.id} checked={picked === option.account.id} onChange={() => setPicked(option.account.id)} />
        <span className="min-w-0 break-words">{option.account.name} · <span className="text-ink-secondary">
          {option.payer === "subscription" ? planWord(option) : botSettingsWord(option.payer === "flux" ? "fluxCost" : "meteredCost")}
        </span></span>
      </label>)}
      {reset && <label className="flex min-h-11 items-center gap-3 rounded-lg border border-hairline/50 px-3 py-2 text-sm">
        <input type="radio" name="settings-payer" value="__default" checked={picked === "__default"} onChange={() => setPicked("__default")} />
        {botSettingsWord("keepDefault")}
      </label>}
    </fieldset>}
    {keeps && <p data-own-chats className="mt-3 text-sm text-ink-secondary">{keeps}</p>}
    {action.error && <p role="alert" className="mt-2 text-sm text-danger">{action.error}</p>}
  </Dialog>;
}
