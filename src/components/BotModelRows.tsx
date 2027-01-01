// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot's Model page only: the chats with a model of their own, and the engine and model that take over at a limit. Their own file,
// so they load with that page and not with every chat's first screen (1.0.28).
import { defaultSelectionId } from "../../shared/model-selection.ts";
import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { api, freshAnswer, useStore, type Bot } from "@/state/store";
import { t } from "@/lib/i18n";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { orderedModelMetadata, modelMetadataRevision, subscribeModelMetadata, preloadModelMetadata, type FillableModelRow } from "@/lib/model-metadata";
import { botInstances, modelChip, usePickerConnections } from "./ModelChip";
import { useSurfaceState } from "@/lib/use-surface";
import { sw } from "@/lib/settings-words";
import { OrderedModelOptions } from "./OrderedModelOptions";
import { NO_MODEL_CHOSEN, THROUGH_ACCOUNT, accountOf, nameConnections, payerOf, pickerModels, unavailableSelectionLabel } from "@/lib/provider-model-picker";
import { isRetiredFluxModel } from "../../shared/flux-models";
import { Switch } from "./SettingsPrimitives";
import { SetRow } from "./settings/SettingRows";
import type { OwnChat } from "./settings/own-chats";

/** Chats of this bot with a model of their own (the loaded window of them). */
export function ownModelChats(bot: Pick<Bot, "tasks">): number {
  return (bot.tasks ?? []).filter((task) => task.followsBotModel === false).length;
}

export function ownModelLine(count: number): string {
  return count === 1 ? t("slik.ownModelOne") : t("slik.ownModelMany", { n: count });
}

/** Bot model section: "{n} chats use their own model" and "Switch them too". */
/** `own`: those chats as the server lists them, and `name`: them by name with who pays. The press sends the chats this row speaks of. */
export function BotFollowModelRow({ bot, own, name }: { bot: Bot; own?: readonly OwnChat[]; name?: (chats: readonly OwnChat[]) => string }) {
  const loaded = (bot.tasks ?? []).filter((task) => task.followsBotModel === false).map(({ threadId, modelSelection }) => ({ threadId, selection: modelSelection }));
  // What the server answered to a press, until Settings reads the list again.
  const basis = own ?? JSON.stringify([bot.id, loaded]);
  const [answered, setAnswered] = useState<{ basis: typeof basis; chats: readonly OwnChat[] }>();
  const listed = answered?.basis === basis ? answered.chats : own;
  const chats = listed ?? loaded, line = chats.length ? listed && name?.(listed) || ownModelLine(chats.length) : "";
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const { state, dispatch } = useStore();
  // A pick on its way changes what this button would do: it is off until the server has answered.
  const saving = Boolean(state.savingModels?.[bot.id]);
  const [connections] = usePickerConnections(bot.modelSelection.connectionId);
  const { desktop, confirmed } = useSurfaceState();
  const elsewhere = confirmed && desktop === false;
  if (!line && !note) return null;
  const instances = botInstances(state.instances, bot);
  const billing = payerOf(bot.modelSelection, instances, connections);
  const payer = billing === "flux" ? t("modelPicker.fluxCredit")
    : billing === "unknown" && !bot.modelSelection.connectionId ? ""
    : modelChip(bot.modelSelection, instances, connections).pays || sw("picker.missing");
  const run = async () => {
    setBusy(true); setNote("");
    // What the button says: the server writes only while this is still the bot's choice.
    const { instanceId, model, connectionId } = bot.modelSelection;
    try {
      const result = await api(`/api/bots/${bot.id}/threads/follow-model`, { method: "POST", body: JSON.stringify({ modelSelection: { instanceId, model, connectionId },
        chats: chats.map(({ threadId, selection }) => ({ threadId, selection })) }) }) as { switched: number; busy: number };
      if (!result.busy) setAnswered({ basis, chats: [] });
      setNote(result.busy ? t("slik.switchBusy", { n: result.busy }) : t("slik.switchDone"));
    } catch (error) {
      // Refused because the choice changed: the answer holds the bot as it is now.
      const now = (error as { body?: { bot?: Bot; chats?: OwnChat[] } } | null)?.body;
      if (now?.bot) dispatch({ type: "botPatched", ...freshAnswer(), bot: now.bot });
      if (now?.chats) setAnswered({ basis, chats: now.chats });
      setNote(error instanceof Error ? error.message : String(error));
    }
    finally { setBusy(false); }
  };
  return (
    <div data-follow-model-row className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[13px] text-ink-secondary">
      {line && <span className="min-w-0 break-words">{line}</span>}
      {line && <button type="button" disabled={busy || saving || elsewhere} onClick={() => void run()} className="rounded-lg border border-hairline/50 px-2.5 py-1 text-[13px] text-ink hover:bg-control/60 disabled:opacity-60">{t("slik.switchThemToo")}{payer && ` · ${payer}`}</button>}
      {line && elsewhere && <span className="w-full">{t("canTalk.desktopOnly")}</span>}
      {note && <span role="status" className="w-full">{note}</span>}
    </div>
  );
}

type BackupSelection = NonNullable<Bot["limitBackup"]>["selection"];

/** The models a backup engine offers. A saved model it no longer lists stays
 *  shown (and selected) first, so opening the row never changes the backup. */
export function backupModelOptions(instance: { models: { options: ReadonlyArray<FillableModelRow & { id: string; selectionId?: string }> } } | undefined, saved: string | undefined): Array<FillableModelRow & { id: string; older?: boolean }> {
  const offered = orderedModelMetadata(instance?.models.options ?? []).map(row => row.selectionId ? { ...row, id: row.selectionId } : row);
  return saved && !offered.some((model) => model.id === saved) ? [{ id: saved, label: isRetiredFluxModel(saved) ? unavailableSelectionLabel(saved) : saved }, ...offered] : offered;
}

/** Bot model section: the engine, and its model, that takes over when this bot's engine hits its limit. */
export function LimitBackupRow({ bot }: { bot: Bot }) {
  const routinesHint = useId();
  useSyncExternalStore(subscribeModelMetadata, modelMetadataRevision, modelMetadataRevision);
  useEffect(() => { void preloadModelMetadata(); }, []);
  const { state } = useStore();
  const [error, setError] = useState("");
  const current = bot.limitBackup;
  const [read, setConnections] = useState<PublicProviderConnection[]>([]);
  const connections = nameConnections(read, state.config?.modelConnections);
  useEffect(() => {
    if (!current?.selection.connectionId) return;
    let active = true, revision = 0;
    const refresh = async () => {
      const mine = ++revision;
      try {
        const result = await api("/api/provider-connections");
        if (active && mine === revision) setConnections(result.connections ?? []);
      } catch (cause) {
        if (active && mine === revision) { setConnections([]); setError(cause instanceof Error ? cause.message : String(cause)); }
      }
    };
    void refresh();
    window.addEventListener("murage:provider-connections-changed", refresh);
    return () => { active = false; window.removeEventListener("murage:provider-connections-changed", refresh); };
  }, [current?.selection.connectionId]);
  // An engine that was chosen to see its models. It is the backup only once one of them is chosen.
  const [looking, setLooking] = useState("");
  const instances = botInstances(state.instances, bot);
  const choices = instances.filter((instance) => instance.enabled !== false && instance.instanceId !== bot.modelSelection.instanceId
    && (instance.models.default || instance.models.options[0]?.id));
  const instanceOf = (instanceId: string) => instances.find((candidate) => candidate.instanceId === instanceId);
  const save = async (selection: BackupSelection | null, routines: boolean) => {
    setError("");
    try {
      if (selection) await api(`/api/bots/${bot.id}/limit-backup`, { method: "PUT", body: JSON.stringify({ selection, routines }) });
      else await api(`/api/bots/${bot.id}/limit-backup`, { method: "DELETE" });
      setLooking("");
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const pickEngine = (instanceId: string) => {
    if (!instanceId) return save(null, false);
    // Back at the saved one: nothing to change.
    if (instanceId === current?.selection.instanceId) return setLooking("");
    const instance = instanceOf(instanceId);
    const payer = instance ? payerOf(defaultOf(instance), instances, connections) : "unknown";
    // Its default is saved with it only where that adds no bill.
    if (instance && (payer === "subscription" || payer === "local")) return save(defaultOf(instance), current?.routines === true);
    return setLooking(instanceId);
  };
  // Who pays is said where it would be spent, in the picker's words: a backup never moves a chat to another bill without them.
  const paid = (name: string, selection: BackupSelection) => {
    const payer = payerOf(selection, instances, connections);
    if (payer === "unknown") return name;
    const through = payer === "through" ? accountOf(selection, instanceOf(selection.instanceId), connections).slice(THROUGH_ACCOUNT.length) : "";
    return payer !== "through" ? `${name} · ${sw(`picker.pays.${payer}`)}` : through ? `${name} · ${sw("picker.status.through", { name: through })}` : name;
  };
  const defaultOf = (instance: (typeof choices)[number]) => ({ instanceId: instance.instanceId, model: defaultSelectionId(instance.models) });
  const looked = looking ? instanceOf(looking) : undefined;
  const instance = current ? instanceOf(current.selection.instanceId) : undefined;
  const account = connections.find(connection => connection.id === current?.selection.connectionId);
  const backupName = current ? account?.label ?? instance?.displayName ?? current.selection.instanceId : "";
  const accountModels = instance && current?.selection.connectionId
    ? pickerModels(instance, connections).filter(row => row.selection.connectionId === current.selection.connectionId)
      .map(row => ({ ...row, id: row.selection.model })) : [];
  const models = current ? backupModelOptions(current.selection.connectionId
    ? { models: { options: accountModels } } : instance, current.selection.model) : [];
  const modelDisabled = !instance || instance.enabled === false || Boolean(current?.selection.connectionId && !accountModels.length);
  const title = t("slik.backupTitle");
  const modelTitle = t("slik.backupModel", { name: looked?.displayName ?? backupName });
  const routinesTitle = t("slik.backupRoutines");
  return (
    <div data-limit-backup className="divide-y divide-hairline">
      <SetRow title={title} text={t("slik.backupDetail")}
        actions={<select aria-label={title} value={looked?.instanceId ?? current?.selection.instanceId ?? ""} onChange={event => void pickEngine(event.target.value)} className="bot-model-select">
          <option value="">{t("slik.backupNone")}</option>
          {choices.map((instance) => <option key={instance.instanceId} value={instance.instanceId}>{paid(instance.displayName, instance.instanceId === current?.selection.instanceId ? current.selection : defaultOf(instance))}</option>)}
        </select>}
      />
      {looked && (
        <SetRow title={modelTitle}
          actions={<select aria-label={modelTitle} value="" onChange={event => void save({ instanceId: looked.instanceId, model: event.target.value }, current?.routines === true)} className="bot-model-select">
            <option value="" disabled>{NO_MODEL_CHOSEN}</option>
            <OrderedModelOptions rows={backupModelOptions(looked, undefined).map(model => ({ ...model, older: model.older ?? false }))} label={(model) => paid(model.label, { instanceId: looked.instanceId, model: model.id })} />
          </select>}
        />
      )}
      {!looked && current && (models.length > 0 || current.selection.connectionId) && (
        <SetRow title={modelTitle} text={current.selection.connectionId && !accountModels.length ? `Current model: ${current.selection.model}` : undefined}
          actions={models.length > 0 && <select disabled={modelDisabled} aria-label={modelTitle} value={current.selection.model} onChange={event => void save({ ...current.selection, model: event.target.value }, current.routines)} className="bot-model-select disabled:opacity-50">
            <OrderedModelOptions rows={models.map(model => ({ ...model, older: model.older ?? false }))} label={(model) => paid(model.label, { ...current.selection, model: model.id })} />
          </select>}
        />
      )}
      {!looked && current && (
        <SetRow title={routinesTitle} text={<span id={routinesHint}>{t("slik.backupRoutinesHint")}</span>}
          actions={<Switch className="settings-switch" aria-label={routinesTitle} aria-describedby={routinesHint} checked={current.routines} onClick={() => void save(current.selection, !current.routines)} />}
        />
      )}
      {error && <div role="alert" className="px-4 py-2 text-[13px] text-warning">{error}</div>}
    </div>
  );
}
