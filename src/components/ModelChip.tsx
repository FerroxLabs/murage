// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The model in use and who pays, in the few words the header has room for: the picker's chip and the phone header's pill.
import { useEffect, useMemo, useState } from "react";
import { api, useStore, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { localPickerModel } from "../../shared/local-models";
import { resolveModelLabel } from "../../shared/model-label";
import { FLUX_ACCOUNT, THROUGH_ACCOUNT, accountOf, isPlainChatGpt, nameConnections, payerOf, selectionInUse, pickerKey, pickerModels, pickerTriggerTitle, unavailableSelectionLabel } from "@/lib/provider-model-picker";
import { connectionMark, InstanceProviderMark, PresetProviderMark, ProviderMark } from "./ProviderIcons";
import { t } from "@/lib/i18n";
/** The model in use and who pays, as the chip and the phone header's pill say them. The payer is what the server knows; what it does
 *  not know (a connection that has not been read yet) is left out, never guessed. */
export function modelChip(chosen:ModelSelection,instances:readonly InstanceInfo[],connections:readonly PublicProviderConnection[],named?:string,hidePayer=false){
  const selection=selectionInUse(chosen,connections);
  const active=instances.find(i=>i.instanceId===selection.instanceId),connection=connections.find(c=>c.id===selection.connectionId);
  const flux=accountOf(selection,active,connections)===FLUX_ACCOUNT,payer=payerOf(selection,instances,connections);
  const row=active&&pickerModels(active,connections).find(candidate=>candidate.key===pickerKey(selection));
  const option=active?.models.options.find(o=>o.id===selection.model);
  const missingLocal=!selection.connectionId&&!option?localPickerModel(selection.model):null;
  const nativeClaude=!selection.connectionId&&selection.model.startsWith("claude@");
  const full=named??row?.label??option?.label??missingLocal?.model
    ??(nativeClaude?resolveModelLabel(selection.model.slice("claude@".length)):unavailableSelectionLabel(selection.model));
  const name=connection?.label??(payer==="through"?accountOf(selection,active,connections).slice(THROUGH_ACCOUNT.length):isPlainChatGpt(active,payer)?"ChatGPT":active?.displayName)??"";
  const known=Boolean(selection.model)&&(payer!=="through"||Boolean(name))&&(!selection.connectionId||flux||Boolean(connection))&&Boolean(active||flux||payer==="flux"||payer==="cloud");
  const label=flux?full.replace(/^Flux (?=\S)/,""):!connection&&active?.driverKind==="claudeAgent"?full.replace(/^Claude (?=\S)/,""):full;
  const pays=!known||((hidePayer||missingLocal)&&payer!=="cloud")?"":payer==="flux"?"Flux":payer==="unknown"?name:t(`modelPicker.chip.${payer}`,{name});
  const mark=connectionMark(connection?.preset);
  return{active,full,label,pays,title:pickerTriggerTitle(active?.displayName,full,[connection?.label,pays!==connection?.label&&pays].filter(Boolean).join(" · ")||undefined),
    mark:(size:number)=>flux?<ProviderMark driverKind="fuigoAgent" size={size}/>:mark?<PresetProviderMark preset={mark} size={size}/>:active?<InstanceProviderMark instance={active} size={size}/>:null};
}
/** Config is current even while an earlier catalog is arriving. A chip needs no extra request when config names the accounts. */
export function usePickerConnections(connectionId:string|undefined){
  const known=useStore().state.config?.modelConnections;
  const [read,setConnections]=useState<PublicProviderConnection[]>([]);
  const connections=useMemo(()=>nameConnections(read,known),[read,known]);
  useEffect(()=>{
    if(known || !connectionId || connectionId==="legacy-flux")return;
    let on=true;
    api("/api/provider-connections").then(r=>{if(on)setConnections(r?.connections??[]);},()=>{});
    return()=>{on=false;};
  },[known,connectionId]);
  return[connections,setConnections] as const;
}

/** A bot's chats can have separate Claude settings. A partial task window cannot vouch for the others. */
export function botInstances(instances: InstanceInfo[], bot: Bot) {
  const tasks = bot.tasks ?? [];
  if (!bot.cwd && !bot.tasksOlder && (bot.tasksTotal ?? 0) <= tasks.length && !tasks.some(task => task.cwd)) return instances;
  return instances.map(instance => instance.driverKind === "claudeAgent" ? { ...instance, snapshot: { ...instance.snapshot, billing: undefined } } : instance);
}

/** A folder can override Claude's login. Keep the answer local to this chat and never promise the plan while it is unknown. */
export function useChatInstances(instances: InstanceInfo[], threadId: string, folder: string | undefined, open: boolean, account: string) {
  const config = useStore().state.config;
  const plan = (i: InstanceInfo) => i.driverKind === "claudeAgent" && i.snapshot.billing === "subscription";
  const request = useMemo(() => instances.some(plan) ? { threadId } : null, [threadId, folder, account, config, instances, open]);
  const [checked, setChecked] = useState<{ request: typeof request; subscriptions: string[] }>();
  useEffect(() => {
    if (!request) return;
    let live = true;
    api(`/api/instances?billingFor=${encodeURIComponent(request.threadId)}`).then(answer => {
      if (live && Array.isArray(answer?.subscriptions)) setChecked({ request, subscriptions: answer.subscriptions });
    }, () => { /* An unconfirmed plan stays unknown. */ });
    return () => { live = false; };
  }, [request]);
  return useMemo(() => !request ? instances : instances.map(instance =>
    !plan(instance) || (checked?.request === request && checked.subscriptions.includes(instance.instanceId))
      ? instance : { ...instance, snapshot: { ...instance.snapshot, billing: undefined } }), [instances, request, checked]);
}

/** The second line of the phone header's pill: mark, model and payer. `named` is the header's own name for the model, which never
 *  shows an id that is not on the app's list (H109). */
export function ModelChipLine({bot,named,instances,hidePayer}:{bot:Bot;named?:string;instances?:InstanceInfo[];hidePayer?:boolean}){
  const{state}=useStore();
  const[connections]=usePickerConnections(bot.modelSelection.connectionId);
  const chip=modelChip(bot.modelSelection,instances??state.instances,connections,named,hidePayer);
  return <span data-chip-line className="flex min-w-0 items-center gap-1.5 [&>svg]:shrink-0 text-[12.5px] font-normal leading-4 text-ink-secondary">{chip.mark(13)}<span className="relative truncate"><span className="sr-only">{t("modelPicker.pill.uses")} </span>{[chip.label,chip.pays].filter(Boolean).join(" · ")}<span className="sr-only">. {t("modelPicker.pill.change")}</span></span></span>;
}
