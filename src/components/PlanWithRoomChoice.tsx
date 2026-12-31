// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { chatTitle } from "@/lib/all-chats";
import { findTask } from "@/lib/task-window";
import { UNTITLED_TASK_TITLE } from "@/lib/task-list";
import { accountModels, modelAccounts, routeFor } from "@/lib/model-accounts";
import { accountName, accountUsage } from "@/lib/model-picker-view";
import type { PlanUsageReport } from "@/lib/plan-usage-view";
import { sw } from "@/lib/settings-words";
import { api, useStore, type Bot } from "@/state/store";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { Select } from "./ui/Field";
import { FormRow } from "./ui/FormRow";

/** Lives inside the stopped chat, for that chat alone. Its caller keys it by the chat, so another chat on screen closes it. */
export function PlanWithRoomChoice({ bot, onClose }: { bot: Bot; onClose(): void }) {
  const { state, dispatch } = useStore();
  const { threadId } = bot;
  const [engineRev] = useState(bot.engineRev ?? 0);
  const [facts, setFacts] = useState<{ subscriptions: string[]; connections: PublicProviderConnection[]; report: PlanUsageReport | null }>();
  const [failed, setFailed] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let live = true;
    void Promise.all([
      api("/api/provider-connections?cached=1"),
      api("/api/plan-usage").catch(() => null),
      // A working folder can change who Claude bills, so ask for this chat. An unconfirmed plan is not offered.
      api(`/api/instances?billingFor=${encodeURIComponent(threadId)}`).catch(() => null),
      // The words for a plan's room are in the picker's lazy pack, which this chat may not have loaded yet.
      import("@/lib/settings-copy"),
    ]).then(([catalog, report, billing]) => {
      if (live) setFacts({ connections: catalog.connections ?? [], report, subscriptions: billing?.subscriptions ?? [] });
    }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [threadId]);

  const instances = state.instances.map(instance => instance.driverKind !== "claudeAgent" || facts?.subscriptions.includes(instance.instanceId)
    ? instance : { ...instance, snapshot: { ...instance.snapshot, billing: undefined } });
  const connections = facts?.connections ?? [];
  const models = accountModels(instances, connections);
  const accounts = modelAccounts(instances, connections, models, bot.modelSelection).accounts;
  // Every bot of an engine shares its sign-in, so the newest report counts, whichever bot it came from.
  const report = (facts?.report?.accounts ?? []).map(row => ({ ...row, bot: null }));
  const choices = accounts.flatMap(account => {
    if (account.payer !== "subscription" || account.state !== "ready") return [];
    const usage = accountUsage(account, report, bot.name, facts?.report?.serverNow ?? Date.now());
    if (usage.usedUntil !== undefined || usage.left?.left === 0) return [];
    const model = models.find(row => row.account === account.id && row.payer === "subscription");
    return model ? [{ account, usage, selection: routeFor(model, bot.modelSelection.instanceId).selection }] : [];
  }).sort((a, b) => (b.usage.left?.left ?? -1) - (a.usage.left?.left ?? -1));
  const chosen = facts && choices.find(row => row.account.id === accountId);
  const ready = Boolean(chosen && !saving && !bot.busy && !state.savingModels?.[bot.id]);
  const apply = () => {
    if (!chosen || !ready) return;
    setSaving(true);
    dispatch({ type: "setModel", botId: bot.id, threadId, shownThreadId: threadId, ifEngineRev: engineRev, selection: chosen.selection,
      saved: onClose, refused: () => setSaving(false) });
  };
  return <Dialog title={t("ux.l2c.warnings.usePlan", { name: bot.name })} onClose={onClose}
    actions={choices.length > 0 && <>
      <Button kind="quiet" onClick={onClose}>{t("projects.common.cancel")}</Button>
      <Button kind="primary" disabled={!ready} onClick={apply}>{t("ux.l2c.warnings.choosePlan", { name: bot.name })}</Button>
    </>}>
    {failed ? <p role="alert">{t("modelPicker.catalogUnavailable")}</p> : !facts ? <p role="status">{t("common.checking")}</p>
      : choices.length > 0 ? <>
        <p className="mb-3 break-words text-ink-secondary">{t("ux.l2c.warnings.onlyChat", { chat: chatTitle(findTask(bot, threadId)?.title ?? UNTITLED_TASK_TITLE), name: bot.name })}</p>
        <FormRow label={t("ux.l2c.warnings.account")}>
          <Select label={t("ux.l2c.warnings.account")} value={accountId} disabled={saving} onChange={event => setAccountId(event.target.value)}>
            <option value="" disabled>{t("ux.l2c.warnings.account")}</option>
            {choices.map(({ account, usage }) => <option key={account.id} value={account.id}>
              {[accountName(account), sw("picker.status.subscriptionShort"), usage.left?.label ?? t("ux.l2c.warnings.noReading")].join(" · ")}
            </option>)}
          </Select>
        </FormRow>
      </> : <p>{t("ux.l2c.warnings.noPlan")}</p>}
  </Dialog>;
}
