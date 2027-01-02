// Adapted from Wayland modelRowHelpers/useModelSelectorViewModel (Ferrox Labs,
// Apache-2.0): scoped identity, honest metadata and bounded grouped discovery.
import type { KnownConnection, PublicProviderConnection, ProviderModel } from "../../shared/provider-connections.ts";
import { providerEngineProtocol } from "../../shared/provider-engine.ts";
import { canRecommendModel, LOCAL_DETECTION_TARGETS, LOCAL_SERVER_KIND_LABELS, isOllamaCloudModel, localEngineSupport, localPickerModel } from "../../shared/local-models.ts";
import { resolveModelLabel } from "../../shared/model-label.ts";
import { FLUX_SHIPPED_MODELS, FLUX_TIER_IDS, fluxModelId, isRetiredFluxModel } from "../../shared/flux-models.ts";
import { fillModelMetadata, providerHint } from "./model-metadata.ts";
export interface PickerSelection { instanceId: string; model: string; connectionId?: string }
export interface PickerEngine { instanceId: string; driverKind: string; displayName: string; enabled?: boolean; snapshot: {state: "available"|"unavailable"; authenticated?: boolean}; models: {default:string;otherService?:"all"|string[];options:Array<{id:string;selectionId?:string;label:string;custom?:boolean;provider?:string;contextWindow?:number;pricing?:ProviderModel["pricing"];localServer?:string;localTools?:"pass"|"partial"|"failed";localPlace?:"here"|"elsewhere"}>} }
export interface PickerModel { older?: boolean; key: string; selection: PickerSelection; label: string; group: string; provider: string; contextWindow?: number; pricing?: ProviderModel["pricing"]; stale?: boolean;
  /** What this model can do, from the provider's own catalog where it says,
   *  and otherwise from the bundled models.dev snapshot (src/lib/model-metadata.ts).
   *  Absent means "not stated" — never "cannot". */
  capabilities?: { vision?: boolean; tools?: boolean; reasoning?: boolean };
  /** Follows the current catalog, including a live CLI or configured default. */
  recommended?: boolean;
  /** Local models only (spec V3): the server serving this model, already in
   *  the form the picker shows ("llama.cpp on fixture-server"). */
  localServer?: string;
  /** Local models only (spec V3): outcome of the last tool test. `failed` is
   *  marked; absent means this model was never tested. */
  localTools?: "pass" | "partial" | "failed";
  /** Local models only: the engine (openai-compat) lists this row whatever its
   *  tools test said. It still sends tools; a model that refuses them is
   *  remembered and answers in text, so the row always chats. */
  anyModel?: true }
/** The one name this feature has, everywhere (spec UX rule). Only a row that
 *  names its server belongs here: a custom row an engine carries for a cloud
 *  provider (Pi's groq rows, openai-compat's OpenRouter defaults) is not a
 *  local model, and listing it under this name would both mislabel it and
 *  hide the rail's "no local server" state behind it. */
export const LOCAL_MODELS_GROUP = "Local models";
/** Custom rows that are not local: an engine's own extra entries. */
export const CUSTOM_MODELS_GROUP = "Custom models";
export const pickerKey = (s: PickerSelection): string => JSON.stringify([s.instanceId, s.connectionId ?? null, s.model]);
export const FLUX_ACCOUNT = "flux", LOCAL_ACCOUNT = "local", OLLAMA_CLOUD_ACCOUNT = "ollama-cloud", THROUGH_ACCOUNT = "through:";
/** The Flux connection every alias stands for. */
const FLUX_CONNECTION = "legacy-flux";
/** A connection a payer can be read from: its own row, or only its name (nameConnections). */
export type NamedConnection = Pick<PublicProviderConnection, "id" | "preset"> & { alias?: true };
/** The connections that were read, and the ones the server only names (ConfigStatus.modelConnections): an old Flux id, or any
 *  connection while the list has not come. A named one has no models and offers none; it only says whose account it is. */
export function nameConnections(read: readonly PublicProviderConnection[], known?: readonly KnownConnection[]): (PublicProviderConnection & { alias?: true })[] {
  if (!known) return [...read];
  return known.map(row => {
    const current = !row.alias && read.find(entry => entry.id === row.id && entry.preset === row.preset);
    if (current) return { ...current, label: row.label ?? current.label };
    return { ...row, label: row.label ?? "", enabled: false, configured: false, revision: "", baseUrl: "", protocol: "openai" as const,
      state: "saved" as const, catalog: { connectionId: row.id, models: [], stale: false, assurance: "catalog-only" as const } };
  });
}
/** The selection as it runs: an old Flux id uses the one Flux connection. */
export function selectionInUse<T extends PickerSelection>(selection: T, connections: readonly NamedConnection[]): T {
  return connections.some(row => row.alias && row.id === selection.connectionId) ? { ...selection, connectionId: FLUX_CONNECTION } : selection;
}
/** Where a model of a local server answers: here, elsewhere (Ollama passes its cloud models on), or through a server that nobody can
 *  see behind. `through` is that server's name, or its address. Only the server's own word (server/drivers/local-inject.ts
 *  localModelPlace) makes it "here", so a model that is not listed now never is. Null: not a local model. */
export function localPlace(model: string, option: { localServer?: string; localPlace?: "here" | "elsewhere" } | undefined): { place: "here" | "elsewhere" | "unknown"; through: string } | null {
  const picked = localPickerModel(model);
  if (!option?.localServer && !picked) return null;
  const ollama = picked?.host === "ollama" || picked?.host === "local_ollama", port = picked?.host === "omlx" ? "llamacpp" : picked?.host.replace("_api", "");
  const through = option?.localServer ?? (ollama ? LOCAL_SERVER_KIND_LABELS.ollama : LOCAL_DETECTION_TARGETS.find(target => target.kind === port)?.address ?? "");
  if (option?.localPlace) return { place: option.localPlace, through };
  if (ollama && isOllamaCloudModel(picked.model)) return { place: "elsewhere", through };
  return { place: "unknown", through };
}
/** The account a selection is taken from: what it costs, and whom. Flux is one account whichever engine runs it: Flux rows in an
 *  engine's own catalog and the "legacy-flux" connection bill the same saved key. Any other connection is an account of its own
 *  (a second Flux one may be another person's), a local model belongs to this computer or to the server it is reached through, and the rest is the engine's own sign-in. */
export function accountOf(selection: PickerSelection, engine: Pick<PickerEngine, "driverKind" | "models"> | undefined, connections: readonly NamedConnection[]): string {
  const { connectionId, model } = selection;
  if (connectionId) {
    const flux = connections.filter(connection => connection.preset === "flux" && !connection.alias);
    return connectionId === FLUX_CONNECTION || connections.some(row => row.alias && row.id === connectionId) || (flux.length === 1 && flux[0]!.id === connectionId) ? FLUX_ACCOUNT : `connection:${connectionId}`;
  }
  const option = engine?.models.options.find(row => row.id === model);
  const local = localPlace(model, option);
  if (local) return local.place === "here" ? LOCAL_ACCOUNT : local.place === "elsewhere" ? OLLAMA_CLOUD_ACCOUNT : `${THROUGH_ACCOUNT}${local.through}`;
  // A name the owner's own Fuigo settings send to another service, a Flux one too: only the server read them, and they do not say who pays.
  const other = engine?.driverKind === "fuigoAgent" && !option?.custom && !option?.provider ? engine.models.otherService : undefined;
  if (other === "all" || other?.includes(model)) return `${THROUGH_ACCOUNT}Fuigo`;
  if (fluxModelId(model)) return FLUX_ACCOUNT;
  // Flux Router's own ids are bare, or named flux. Fuigo runs one with a provider in front (`chatgpt/…`) on another sign-in, and its list does not say whose.
  if (engine?.driverKind === "fuigoAgent" && !option?.custom && !option?.provider) return model.includes("/") && !model.startsWith("flux/") ? `${THROUGH_ACCOUNT}Fuigo` : FLUX_ACCOUNT;
  return `engine:${selection.instanceId}`;
}
/** Who pays. `provider` is a provider the person set up inside an engine: its own bill, never the engine's subscription. `cloud` runs
 *  on ollama.com and `through` behind a local server we cannot see past: for both only that is said, never a price. */
export type Payer = "flux" | "subscription" | "key" | "provider" | "local" | "cloud" | "through" | "unknown";
type PayerEngine = Pick<PickerEngine, "instanceId" | "driverKind" | "models"> & {
  snapshot: { authenticated?: boolean; authUnverified?: boolean; billing?: "metered" | "subscription" };
};
export const connectionPayer = (preset: string): Payer => preset === "flux" ? "flux" : preset === "chatgpt" || preset === "supergrok" ? "subscription" : "key";
export const enginePayer = (engine: Pick<PayerEngine, "snapshot"> | undefined): Payer =>
  engine?.snapshot.authenticated === false || engine?.snapshot.authUnverified ? "unknown" :
  engine?.snapshot.billing === "subscription" ? "subscription" : engine?.snapshot.billing === "metered" ? "key" : "unknown";

/** A ChatGPT plan in Codex is called ChatGPT, until the person gave that sign-in a name of its own. */
export const isPlainChatGpt = (engine: Pick<PickerEngine, "driverKind" | "displayName"> | undefined, payer: Payer): boolean =>
  engine?.driverKind === "codex" && payer === "subscription" && engine.displayName === "Codex";

/** Who pays for one row, from what the server already knows: the connection, the catalog row, and the engine's billing state. */
export function payerOf(selection: PickerSelection, instances: readonly PayerEngine[], connections: readonly NamedConnection[]): Payer {
  const engine = instances.find(instance => instance.instanceId === selection.instanceId);
  const account = accountOf(selection, engine, connections);
  if (account === FLUX_ACCOUNT) return "flux";
  if (account === LOCAL_ACCOUNT) return "local";
  if (account === OLLAMA_CLOUD_ACCOUNT) return "cloud";
  if (account.startsWith(THROUGH_ACCOUNT)) return "through";
  if (selection.connectionId) {
    const connection = connections.find(row => row.id === selection.connectionId);
    return connection ? connectionPayer(connection.preset) : "unknown";
  }
  const option = engine?.models.options.find(row => row.id === selection.model);
  if (option?.custom || option?.provider) return "provider";
  return enginePayer(engine);
}

export function usableChatModel(model: ProviderModel): boolean {
  return !isRetiredFluxModel(model.id) && model.enabled && model.chatEligible && model.capabilities.chat === true
    && model.outputModalities.some(type => type === "text" || type === "chat");
}

/** Opening the picker refreshes it: a list past its time is read again, and the server's initial Flux fetch is joined when the
 * picker beats startup discovery. A first fetch that failed waits for the scheduled deadline or "Try again". */
export function pickerConnectionsToRefresh(connections: readonly PublicProviderConnection[], force: boolean): PublicProviderConnection[] {
  return connections.filter(connection => connection.enabled && connection.configured &&
    (force || connection.catalog.stale || (connection.preset === "flux" && !connection.catalog.fetchedAt && connection.catalog.models.length === 0 && !connection.catalog.error)));
}
/** "64K context" for a 65536-token window and "200K context" for 200000: a
 *  power-of-two window is what a local server reports (`-c 65536`), and it
 *  must read the same here as on the Local models card that showed it. */
/** A local server reports a power-of-two window (65536 -> "64K"); cloud catalogs report decimal ones (128000 -> "128K"). Only a power of two is a binary K. */
export function contextK(value: number): string { const unit=value>=1024&&(value&(value-1))===0?1024:1000;return `${Math.round(value/unit)}K`; }
export function pickerModels(instance: PickerEngine, connections: readonly PublicProviderConnection[]): PickerModel[] {
  const rows: PickerModel[]=[];
  if(instance.enabled===false)return rows;
  const installed=instance.snapshot.state==="available";
  if(installed){
    for(const option of instance.models.options){
      if(/(?:^|[\/_-])(image|video|audio|embedding|whisper|tts)(?:$|[\/_-])|dall-e|veo-/i.test(option.id))continue;
      if(instance.snapshot.authenticated===false&&!option.custom)continue;
      const selection={instanceId:instance.instanceId,model:option.selectionId??option.id};
      const row:PickerModel={key:pickerKey(selection),selection,...(option.id===instance.models.default&&canRecommendModel(instance.models)?{recommended:true}:{}),label:resolveModelLabel(option.id,{catalogLabel:option.label}),group:option.localServer?LOCAL_MODELS_GROUP:option.custom?CUSTOM_MODELS_GROUP:"Engine models",provider:option.provider??option.localServer??instance.displayName,contextWindow:option.contextWindow,...(!option.localServer&&option.pricing?{pricing:option.pricing}:{}),...(option.localServer?{localServer:option.localServer}:{}),...(option.localTools?{localTools:option.localTools}:{}),...(option.localServer&&localEngineSupport(instance.driverKind)==="any-model"?{anyModel:true as const}:{})};
      // A local model runs on this computer and costs nothing per token, so a
      // cloud price would be a lie about the user's own hardware — local rows
      // are left exactly as their server described them.
      rows.push(option.localServer?row:fillModelMetadata(row,option.id,providerHint(undefined,option.provider)));
    }
  }
  if(installed||["grok","openai-compat"].includes(instance.driverKind))for(const connection of connections){
    if(!connection.enabled||!connection.configured||!providerEngineProtocol(instance.driverKind,connection.preset,connection.protocol))continue;
    // H145: a Flux connection always offers every tier and every pin Murage ships (shared/flux-models.ts), in that order, whatever
    // its fetched list says (failed, partial, stale or a free plan's two). Flux judges a pick itself; its list only adds rows,
    // and never a pin Flux is retiring.
    const shipped=connection.preset==="flux"?FLUX_SHIPPED_MODELS:[];
    const listed=new Map(connection.catalog.models.map(model=>[model.id,model]));
    const models=shipped.map(id=>({id,model:listed.get(id),fallback:FLUX_TIER_IDS.includes(id)?instance.models.options.find(option=>option.id===id&&!option.localServer&&!option.custom):undefined}));
    for(const model of connection.catalog.models){
      if(shipped.includes(model.id)||!usableChatModel(model))continue;
      models.push({id:model.id,model,fallback:undefined});
    }
    for(const {id,model,fallback} of models){
      const selection={instanceId:instance.instanceId,connectionId:connection.id,model:id};
      const {vision,tools,reasoning}=model?.capabilities??{};
      const row:PickerModel={key:pickerKey(selection),selection,label:resolveModelLabel(id,{catalogLabel:model?.label??fallback?.label??id}),group:connection.label,provider:connection.preset,
        contextWindow:model?.contextWindow??fallback?.contextWindow,...(model?.pricing?{pricing:model.pricing}:{}),...(model?{stale:connection.catalog.stale}:{}),
        ...(vision===undefined&&tools===undefined&&reasoning===undefined?{}:{capabilities:{...(vision===undefined?{}:{vision}),...(tools===undefined?{}:{tools}),...(reasoning===undefined?{}:{reasoning})}})};
      rows.push(fillModelMetadata(row,id,providerHint(connection.preset,undefined)));
    }
  }
  return rows;
}
/** What the bot's model chip says when the chosen model is in no catalog any
 *  more. A local pick keeps its `host::model` id after its server is removed
 *  or stops answering; the raw id is not a name anyone chose, so the chip
 *  says the model and the fact instead, until another model is picked. */
export function unavailableSelectionLabel(model: string): string {
  // A fresh profile has no selection at all (server/index.ts defaultSelection
  // returns {instanceId:"",model:""} rather than pinning a bot to an engine
  // that cannot answer). The raw "" used to reach the chip and the tooltip,
  // which rendered as "Unavailable engine · " — a dangling separator that told
  // a brand-new user nothing except that something was broken.
  if (!model.trim()) return NO_MODEL_CHOSEN;
  // A saved pin Flux is retiring is no longer a row, but it keeps the name its row had.
  if (isRetiredFluxModel(model)) return fillModelMetadata({ label: resolveModelLabel(model) }, model, "flux").label;
  const local = localPickerModel(model);
  return local ? `${local.model} · local server unavailable` : model;
}
/** What the chip says before anything is set up. */
export const NO_MODEL_CHOSEN = "No model chosen";
/** The chip's tooltip / aria-label. Every part is optional and the separator
 *  is joined, never concatenated, so a missing part can never leave a
 *  dangling " · ". */
export function pickerTriggerTitle(
  engineName: string | undefined,
  selectedLabel: string,
  connectionLabel?: string,
): string {
  if (!engineName && selectedLabel === NO_MODEL_CHOSEN) return "No model chosen yet. Open this to pick one";
  return [engineName ?? "Unavailable engine", selectedLabel, connectionLabel].filter(Boolean).join(" · ");
}
