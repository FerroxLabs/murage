import { z } from "zod";
import { isRetiredAnthropicModel } from "../shared/retired-anthropic-models.ts";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROVIDER_PRESETS, isFluxKeyShape, keyIssuer, parseProviderBank } from "../electron/provider-connections.mjs";
import { CHATGPT_IDENTITY_HEADERS, SIGNIN_PRESETS, isSignInPreset } from "../electron/model-signin-presets.mjs";
import { keyRejected } from "./key-rejections.ts";
import { MODEL_CATALOG_REFRESH_MS } from "./model-catalog-refresh.ts";
import { writeFileAtomic } from "./atomic.ts";
import { containsHomeFluxKey, containsPrimaryFluxKey } from "../shared/flux-credential-scan.mjs";
import { cloudHomeCopy } from "./cloud-home/copy.ts";
import { orderModels } from "../shared/model-order.ts";
import { resolveModelLabel } from "../shared/model-label.ts";
import type { KnownConnection, ProviderCatalog, ProviderCatalogError, ProviderConnectionRecord, ProviderModel, ProviderPreset, PublicProviderConnection } from "../shared/provider-connections.ts";
import type { SignInConnectionInfo } from "../shared/model-signin.ts";
import { fluxUsageHeaders, isFluxHost } from "./flux-usage-tags.ts";
import { blockedFluxKey } from "./drivers/flux-busyloop-readers.ts";

/** Endpoint facts for any preset, pasted-key or plan sign-in. */
export function presetInfo(preset: ProviderPreset) {
 return isSignInPreset(preset) ? SIGNIN_PRESETS[preset] : PROVIDER_PRESETS[preset];
}
/** The plan sign-in side of the connection list (server/model-signin.ts). */
export interface SignInConnectionSource {
 records(): ProviderConnectionRecord[];
 info(id: string): SignInConnectionInfo | undefined;
 bearer(id: string): { accessToken: string; accountId?: string } | null;
 isPlanModelRefused?(revision: string, model: string): boolean;
}

const MAX_BYTES = 4 * 1024 * 1024, MAX_MODELS = 5000, CACHE_TTL = MODEL_CATALOG_REFRESH_MS;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
// Ids that are not chat, tested against the RAW model id. This is the ONLY
// defence when a provider's catalog row carries no capability field.
//
// `voice` and `rerank` added 2026-09-18. `flux-image` was excluded by `image`
// and `flux-voice` was not excluded by anything — Flux's own `capability`
// field was the single thing keeping it out of the chat picker, which made a
// chat/voice distinction depend on another service always populating an
// optional field. Both terms were run over all 7,842 ids in
// src/data/model-metadata.json: `voice` newly excludes 4 (nemotron-voicechat,
// studiovoice, grok-voice-think-fast 1.0/2.0), `rerank` newly excludes 11 (BGE,
// Qwen3, Cohere, Voyage and NVIDIA rerankers) and NEITHER matches a single
// chat model. `music` was considered and REJECTED: it would exclude
// `gemma-4-26b-a4b-it-musica`, which is a chat model. `sora` and `lyria` were
// also rejected — brand names age badly and each covers 2 ids on gateways
// Murage has no preset for.
const MEDIA = /(?:image|imagen|video|veo|embedding|embed-|whisper|transcrib|tts|audio|speech|voice|rerank|realtime|moderation|dall-e|ocr)/i;
// Direct DeepSeek contract checked 2026-09-12: these legacy IDs now alias
// vision-capable Flash. Do not apply this inference to other providers.
const DEEPSEEK_FLASH_VISION = new Set(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]);
function documentedVision(preset: string, id: string): true | undefined {
 return preset === "deepseek" && DEEPSEEK_FLASH_VISION.has(id) ? true : undefined;
}
function currentCachedModel(model: ProviderModel): ProviderModel {
 if (model.preset === "flux") {
  const label = resolveModelLabel(model.id, { catalogLabel: model.label });
  return label === model.label ? model : { ...model, label };
 }
 if (model.preset !== "deepseek") return model;
 // Old sparse catalogue rows lost their original payload; repair only the
 // exact unknown-output fallback, never override explicit media output.
 const repairChat = model.id === "deepseek-flash" && model.outputModalities.length === 1 && model.outputModalities[0] === "unknown";
 const vision = model.capabilities.vision ?? documentedVision(model.preset, model.id);
 return { ...model, ...(repairChat ? { chatEligible: true, outputModalities: ["text"] } : {}),
  capabilities: { ...model.capabilities, ...(repairChat ? { chat: true } : {}), ...(vision === undefined ? {} : { vision }) } };
}
class CatalogFailure extends Error { readonly code: ProviderCatalogError; readonly httpStatus?: number; constructor(code: ProviderCatalogError, httpStatus?: number) { super(code); this.code=code; if(httpStatus!==undefined)this.httpStatus=httpStatus; } }
/** A provider's non-2xx answer to the catalog route, by status: 402 is payment, 5xx is the service not answering. */
export function catalogStatusCode(status: number, signIn: boolean): ProviderCatalogError {
 return status===401?signIn?"needs-sign-in":"unauthorized":status===402?"payment":status===403?"forbidden":status===429?"rate-limited":"unavailable";
}
const messages: Record<ProviderCatalogError, string> = {
 unauthorized: "The provider rejected this key. Update the saved key.", forbidden: "This key cannot access the provider catalog.",
 payment: "The provider says this account needs payment or credit (HTTP 402). Check billing with the provider, then refresh.",
 "rate-limited": "The provider is limiting catalog requests. Try again later.", offline: "Could not reach the provider. The last saved catalog is retained.",
 "invalid-catalog": "The provider returned an invalid or oversized model catalog.", unavailable: "The provider catalog is unavailable. Try again later.",
 "connection-changed": "The connection changed while its catalog was loading. Refresh it again.",
 "needs-sign-in": "This sign-in ended. Sign in again in Settings, AI subscriptions, then refresh.",
};
function knownChat(preset: ProviderPreset, id: string, capabilities: Record<string, unknown>): boolean {
 if (MEDIA.test(id)) return false;
 if (preset === "anthropic") return /^claude-/.test(id);
 if (preset === "openai") return /^(gpt-(?:[3-9]|[1-9]\d+)|o\d+(?:-|$)|chatgpt-)/.test(id);
 if (preset === "deepseek") return id === "deepseek-flash" || /^deepseek-(chat|reasoner|v\d)/.test(id);
 if (preset === "mistral") return capabilities.completion_chat === true;
 if (preset === "xai" || preset === "supergrok") return /^grok-/.test(id);
 // The ChatGPT plan list (codex/models) holds only models the plan can chat with.
 if (preset === "chatgpt") return /^(gpt-|o\d|codex)/.test(id);
 if (preset === "groq") return /(?:^|\/)(llama|gemma|qwen|deepseek|gpt-oss|compound)/.test(id);
 // Requesty routes by vendor/model ids; only the chat families it resells count.
 if (preset === "requesty") return /^[a-z0-9-]+\/(claude-|gpt-(?:[3-9]|[1-9]\d+)|o\d+(?:-|$)|grok-|gemini-|deepseek|mistral|llama|qwen|gemma|kimi|glm)/.test(id);
 // Gemini API: chat is the gemini/gemma families, minus the Live, robotics,
 // video and computer-use rows that share the prefix (MEDIA already drops
 // image, TTS, embedding and transcription ids).
 if (preset === "google") return /^(gemini|gemma)-/.test(id) && !/(?:^|-)(live|robotics|omni|computer-use)(?:-|$)/.test(id);
 if (preset === "flux") return /^flux-(auto|fast|standard|reasoning|pinned-)/.test(id) || /^(claude-|gpt-|grok-|deepseek-|qwen-|gemini-)/.test(id);
 return false;
}
export function normalizeProviderModels(connection: ProviderConnectionRecord, payload: unknown, updatedAt: number, secret: string = connection.key): ProviderModel[] {
 // The ChatGPT plan backend answers {models:[{slug,display_name,visibility,…}]};
 // only `list` rows are meant for people (Wayland chatgptSubscriptionModels.ts).
 if (connection.preset === "chatgpt" && object(payload) && Array.isArray(payload.models) && payload.models.length <= MAX_MODELS)
  payload = { data: payload.models.filter(row => object(row) && (row.visibility === undefined || row.visibility === "list")).map(row => ({ id: row.slug, name: row.display_name, context_window: row.context_window, input_modalities: row.input_modalities, capabilities: row.capabilities, vision: row.vision })) };
 if (!object(payload) || !Array.isArray(payload.data) || payload.data.length > MAX_MODELS) throw new CatalogFailure("invalid-catalog");
 const models: ProviderModel[] = [], seen = new Set<string>();
 for (const row of payload.data) {
  // Google's OpenAI-compatible list names models `models/<id>`; its chat
  // endpoint takes the bare id, which is the id Murage stores and sends.
  if (connection.preset === "google" && object(row) && typeof row.id === "string" && row.id.startsWith("models/")) row.id = row.id.slice(7);
  if (!object(row) || typeof row.id !== "string" || !row.id || row.id.length > 200 || /[\x00-\x1f]/.test(row.id) || seen.has(row.id)) continue;
  if (secret && [row.id,row.name,row.display_name].some(value=>typeof value==="string"&&value.includes(secret)))throw new CatalogFailure("invalid-catalog");
  seen.add(row.id);const capabilities=object(row.capabilities)?row.capabilities:{};
  const architecture=object(row.architecture)?row.architecture:{};
  const declaredOutput=strings(architecture.output_modalities ?? row.output_modalities).filter(kind=>["text","image","video","audio","embedding"].includes(kind));
  // Flux's per-key catalog declares capability independently of alias spelling.
  // Retain sparse legacy fallback only when that metadata is absent.
  const fluxCapability=connection.preset==="flux"&&typeof row.capability==="string"?row.capability:undefined;
  const output=declaredOutput.length?declaredOutput:fluxCapability==="chat"?["text"]:fluxCapability==="image"||fluxCapability==="audio"?[fluxCapability]:[];
  const textOnly=output.includes("text")&&!output.some(kind=>["image","video","audio","embedding"].includes(kind));
  const chat=fluxCapability!==undefined?fluxCapability==="chat"&&textOnly:!MEDIA.test(row.id)&&(output.length?textOnly:knownChat(connection.preset,row.id,capabilities));
  const params=strings(row.supported_parameters), input=strings(architecture.input_modalities ?? row.input_modalities);
  const tools=typeof capabilities.function_calling==="boolean"?capabilities.function_calling:params.includes("tools")?true:undefined;
  const flag=capabilities.vision ?? row.vision;
  const vision=typeof flag==="boolean"?flag:input.length?input.includes("image"):documentedVision(connection.preset,row.id);
  const reasoning=typeof capabilities.reasoning==="boolean"?capabilities.reasoning:params.includes("reasoning")?true:undefined;
  // The label used to end `… : row.id`, so any provider whose catalog omits
  // names shipped its raw ids to the UI. The Flux Router connection is exactly
  // that provider: GET /v1/models returns no `name`, so its copy of every Flux
  // row rendered as the literal `flux-auto` beside the engine catalog's
  // properly-labelled "Flux Auto" (Sean, 2026-09-18). resolveModelLabel is the
  // one ordered rule — provider name, then bundled Flux labels, then a
  // title-cased id ("Flux Pinned Deepseek Flash Max").
  const catalogLabel=typeof row.name==="string"?row.name.slice(0,160):typeof row.display_name==="string"?row.display_name.slice(0,160):undefined;
  const model: ProviderModel={connectionId:connection.id,preset:connection.preset,id:row.id,label:resolveModelLabel(row.id,{catalogLabel}).slice(0,160),enabled:row.active!==false,chatEligible:chat,capabilities:{chat,...(tools===undefined?{}:{tools}),...(vision===undefined?{}:{vision}),...(reasoning===undefined?{}:{reasoning})},outputModalities:output.length?output:chat?["text"]:["unknown"]};
  const context=finite(row.context_length ?? row.context_window ?? row.max_context_length ?? row.max_input_tokens);if(context && context<=10_000_000)model.contextWindow=context;
  if(connection.preset==="openrouter"&&object(row.pricing)) {
   const price=(value:unknown)=>{if(typeof value!=="string"&&typeof value!=="number")return undefined;const parsed=Number(value);return Number.isFinite(parsed)&&parsed>=0&&String(value).trim()!==""?parsed*1_000_000:undefined;};
   const inputPerMillion=price(row.pricing.prompt),outputPerMillion=price(row.pricing.completion);
   if(inputPerMillion!==undefined||outputPerMillion!==undefined)model.pricing={...(inputPerMillion===undefined?{}:{inputPerMillion}),...(outputPerMillion===undefined?{}:{outputPerMillion}),source:PROVIDER_PRESETS.openrouter.catalogUrl,updatedAt};
  }
  models.push(model);
 }
 return models;
}
const cachedModelSchema=z.object({connectionId:z.string().max(100),preset:z.string(),id:z.string().min(1).max(200),label:z.string().max(160),enabled:z.boolean(),chatEligible:z.boolean(),capabilities:z.object({chat:z.boolean(),vision:z.boolean().optional(),tools:z.boolean().optional(),reasoning:z.boolean().optional()}).strict(),outputModalities:z.array(z.string().max(30)).max(10),contextWindow:z.number().positive().max(10_000_000).optional(),pricing:z.object({inputPerMillion:z.number().nonnegative().finite().optional(),outputPerMillion:z.number().nonnegative().finite().optional(),source:z.string().max(200),updatedAt:z.number().nonnegative().finite()}).strict().optional()}).strict();
const cacheSchema=z.object({omitted:z.array(cachedModelSchema).max(MAX_MODELS).optional(),revision:z.string().max(100),catalog:z.object({connectionId:z.string().max(100),models:z.array(cachedModelSchema).max(MAX_MODELS),fetchedAt:z.number().nonnegative().finite().optional(),stale:z.boolean(),assurance:z.literal("catalog-only")}).strict()}).strict();
export interface LegacyProviderConnection extends ProviderConnectionRecord { legacy: true; managedIn: "engines" | "connections" | "images"; legacyError?: string }
interface Cached { revision: string; catalog: ProviderCatalog; omitted?: ProviderModel[] }
/** The ordering a catalog refresh took when it began (flux-key-health.ts): what its answer is allowed to change. */
export type CatalogEvidence={seq:number;generation:number;id:string};
// Presentation only: keep the raw cache schema and provider routing records intact.
const presentedModels = new WeakMap<ProviderModel[], ProviderModel[]>();
function presentModels(models: ProviderModel[]): ProviderModel[] {
 const previous = presentedModels.get(models);
 if (previous) return previous;
 // q1024-retiredmodels: an AI service's list never offers a model Anthropic retired (a stale cache or a gateway may still list one).
 const result = orderModels(models.filter(model => !isRetiredAnthropicModel(model.id)).map(currentCachedModel));
 presentedModels.set(models, result);
 return result;
}
function presentCatalog(catalog: ProviderCatalog): ProviderCatalog { return { ...catalog, models: presentModels(catalog.models) }; }
export class ProviderConnectionsService {
 private readonly cache=new Map<string,Cached>();
 private readonly pending=new Map<string,{revision:string;evidence:CatalogEvidence|undefined;promise:Promise<ProviderCatalog>}>();
 /** The refresh that owns each connection's catalog state: only the newest one begun may publish (memory or disk). */
 private readonly owner=new Map<string,symbol>();
 private readonly attempted=new Map<string,{revision:string;at:number}>();
 private readonly listeners=new Set<(changedIds:string[])=>void|Promise<void>>();
 private readonly fetcher:typeof fetch;
 private readonly options:{readBank:()=>string|undefined;cacheDir:string;fetch?:typeof fetch;now?:()=>number;legacyConnections?:()=>LegacyProviderConnection[];onCatalogOutcome?:(connection:{id:string;preset:ProviderPreset;key:string},outcome:"ok"|"refused",code:"unauthorized"|"forbidden"|undefined,evidence:CatalogEvidence|undefined)=>void;beginEvidence?:(key:string)=>CatalogEvidence;evidenceCurrent?:(evidence:CatalogEvidence)=>boolean;keyGate?:(connection:{id:string;preset:ProviderPreset;key:string})=>Promise<ProviderCatalogError|null>;resolveAlias?:(id:string)=>ProviderConnectionRecord|null;signIns?:SignInConnectionSource};
 constructor(options:{readBank:()=>string|undefined;cacheDir:string;fetch?:typeof fetch;now?:()=>number;legacyConnections?:()=>LegacyProviderConnection[];onCatalogOutcome?:(connection:{id:string;preset:ProviderPreset;key:string},outcome:"ok"|"refused",code:"unauthorized"|"forbidden"|undefined,evidence:CatalogEvidence|undefined)=>void;beginEvidence?:(key:string)=>CatalogEvidence;evidenceCurrent?:(evidence:CatalogEvidence)=>boolean;keyGate?:(connection:{id:string;preset:ProviderPreset;key:string})=>Promise<ProviderCatalogError|null>;resolveAlias?:(id:string)=>ProviderConnectionRecord|null;signIns?:SignInConnectionSource}){this.options=options;this.fetcher=options.fetch??fetch;}
 /** Plan sign-in connections changed (sign-in, sign-out, account switch or
  * an ended sign-in). Same effect as a bank change for those ids. */
 async invalidate(ids:string[]){for(const id of ids)this.cache.delete(id);await Promise.all([...this.listeners].map(listener=>listener(ids)));}
 isCurrent(id:string,revision:string){const current=this.resolve(id);return Boolean(current?.enabled&&current.revision===revision);}
 subscribe(callback:(changedIds:string[])=>void|Promise<void>){this.listeners.add(callback);return()=>{this.listeners.delete(callback);};}
 async changed(previousBank:string|undefined,nextBank:string){const before=parseProviderBank(previousBank),after=parseProviderBank(nextBank);const ids=[...new Set([...before.map(row=>row.id),...after.map(row=>row.id)])].filter(id=>before.find(row=>row.id===id)?.revision!==after.find(row=>row.id===id)?.revision);for(const id of ids)this.cache.delete(id);await Promise.all([...this.listeners].map(listener=>listener(ids)));}
 private now(){return this.options.now?.()??Date.now();}
 // A saved row whose key names another provider (saved before every door
 // checked it, or restored from such a backup) is listed for review and never
 // enabled, refreshed or sent. Removing it and adding the key under its own
 // provider clears it.
 private records():Array<ProviderConnectionRecord|LegacyProviderConnection|(ProviderConnectionRecord&{legacyError:string})>{return [...(this.options.legacyConnections?.()??[]),...parseProviderBank(this.options.readBank()).map(row=>{const issuer=keyIssuer(row.key);if(issuer&&issuer!==row.preset)return{...row,enabled:false,legacyError:"This saved key belongs to a different provider. Remove it, then add the key under its own provider."};
  if(row.preset==="flux"&&!isFluxKeyShape(row.key))return{...row,enabled:false,legacyError:"This saved value is not a Flux Router key. Remove it, then add your sk-flux- key."};
  // Hole 7, final route resolution: a Cloud home never resolves a row holding the owner's primary Flux key, nor a home key under another provider.
  if(process.env.MURAGE_CLOUD_ROLE==="home"&&(containsPrimaryFluxKey(row)||(row.preset!=="flux"&&containsHomeFluxKey(row.key))))return{...row,key:"",enabled:false,legacyError:cloudHomeCopy.fluxKeyMustBeHomeKey};
  return row;}),...(this.options.signIns?.records()??[])];}
 resolve(id:string){const found=this.records().find(row=>row.id===id)??this.options.resolveAlias?.(id);return found?{...presetInfo(found.preset),...found}:null;}
 private present(connection: ProviderConnectionRecord, catalog: ProviderCatalog): ProviderCatalog {
  const presented = presentCatalog(catalog);
  if (connection.preset !== "chatgpt" || !this.options.signIns?.isPlanModelRefused) return presented;
  return { ...presented, models: presented.models.filter(model => !this.options.signIns?.isPlanModelRefused?.(connection.revision, model.id)) };
 }
 private readSaved(connection:ProviderConnectionRecord,suffix:string):Cached|undefined {
  const file=join(this.options.cacheDir,connection.id+suffix),stat=lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>MAX_BYTES)throw new Error("invalid cache");
  const parsed=cacheSchema.safeParse(JSON.parse(readFileSync(file,"utf8")));
  if(!parsed.success)throw new Error("invalid cache");
  const saved=parsed.data as Cached;
  if(saved.revision===connection.revision&&saved.catalog.connectionId===connection.id&&[...saved.catalog.models,...(saved.omitted??[])].every(model=>model.connectionId===connection.id&&model.preset===connection.preset))return saved;
 }
 private readCache(connection:ProviderConnectionRecord):ProviderCatalog {
  if("legacyError" in connection && connection.legacyError)return{connectionId:connection.id,models:[],stale:false,assurance:"catalog-only",error:{code:"unavailable",message:String(connection.legacyError)}};
  if(!this.cache.has(connection.id))try{
    const saved=this.readSaved(connection,".json");
    if(saved){
     if(!saved.omitted)try{
      const history=this.readSaved(connection,".previous.json");
      if(history){
       const current=new Set(saved.catalog.models.map(row=>row.id));
       saved.omitted=history.catalog.models.filter(row=>!current.has(row.id));
      }
     }catch{/* A missing or unreadable history cannot invalidate the current list. */}
     this.cache.set(connection.id,saved);
    }
  }catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")this.cache.set(connection.id,{revision:connection.revision,catalog:{connectionId:connection.id,models:[],stale:false,assurance:"catalog-only",error:{code:"invalid-catalog",message:"The saved catalog is unreadable. Refresh this provider; its key is preserved."}}});}
  const cached=this.cache.get(connection.id);if(!cached||cached.revision!==connection.revision)return{connectionId:connection.id,models:[],stale:false,assurance:"catalog-only"};
  return this.present(connection,{...cached.catalog,stale:cached.catalog.stale||!cached.catalog.fetchedAt||this.now()-cached.catalog.fetchedAt>CACHE_TTL});
 }
 getCatalog(id:string, use:"current"|"selection"="current"):ProviderCatalog {const connection=this.resolve(id);if(!connection)throw Object.assign(new Error("Model connection not found."),{status:404});if(this.options.resolveAlias?.(id)){const catalog=this.getCatalog("legacy-flux",use);return{...catalog,connectionId:id,models:catalog.models.map(model=>({...model,connectionId:id}))};}
  return use==="selection" ? this.displayCatalog(connection) : this.readCache(connection);
 }
 // Omitted chat rows preserve routing and picker choices, never evidence of current access.
 private displayCatalog(connection:ProviderConnectionRecord):ProviderCatalog {
  const catalog=this.readCache(connection),cached=this.cache.get(connection.id);
  if(!connection.enabled||cached?.revision!==connection.revision||!cached.omitted?.length)return catalog;
  return this.present(connection,{...catalog,models:[...catalog.models,...cached.omitted]});
 }
 list():PublicProviderConnection[]{
  return this.records().map(connection=>{
   const preset=presetInfo(connection.preset),catalog=this.displayCatalog(connection);
   const plan=isSignInPreset(connection.preset),signIn=plan?this.options.signIns?.info(connection.id):undefined;
   const refused=!plan&&connection.preset!=="flux"&&keyRejected(preset.baseUrl,connection.key);
   return {id:connection.id,preset:connection.preset,label:connection.label,enabled:connection.enabled,revision:connection.revision,
    baseUrl:preset.baseUrl,protocol:preset.protocol,configured:true,...("legacy" in connection?{legacy:true,managedIn:connection.managedIn}:{}),
    state:catalog.error||signIn?.state==="needs-sign-in"?"needs-attention":catalog.fetchedAt?"catalog-ready":"saved",
    catalog,...(signIn?{signIn}:{}),...(refused?{keyRejected:true}:{})};
  });
 }
 /** Whose account every saved connection id is, without its models: what a screen needs to name the payer before (or without) the
  * catalogs. An old Flux id kept as an alias is no row of its own any more, but its bots still spend the one Flux key's credit. */
 names(aliasIds:readonly string[]=[]):KnownConnection[]{
  const rows=this.records().map(({id,preset,label,revision})=>({id,preset,label,revision}));
  return[...rows,...aliasIds.filter(id=>!rows.some(row=>row.id===id)).map(id=>({id,preset:"flux" as const,label:presetInfo("flux").label,alias:true as const}))];
 }
 async refreshDue(signal?:AbortSignal):Promise<void>{
  for(const connection of this.records()){
   if(signal?.aborted)return;
   if(!connection.enabled||("legacyError" in connection&&connection.legacyError))continue;
   const attempt=this.attempted.get(connection.id);
   const attemptedAt=attempt?.revision===connection.revision?attempt.at:-Infinity;
   if(this.now()-attemptedAt<MODEL_CATALOG_REFRESH_MS)continue;
   await this.refresh(connection.id,signal).catch(()=>{});
  }
 }
 refreshPlanCatalog(id:string):void {
  const canonical=this.options.resolveAlias?.(id)?"legacy-flux":id;
  const connection=this.resolve(canonical);
  if(connection?.preset!=="flux" || !connection.enabled || "legacyError" in connection)return;
  const attempt=this.attempted.get(canonical);
  if(attempt?.revision===connection.revision && this.now()-attempt.at<60_000)return;
  void this.refresh(canonical).catch(()=>{});
 }
 async refresh(id:string,signal?:AbortSignal):Promise<ProviderCatalog>{
  const connection=this.resolve(id);if(!connection)throw Object.assign(new Error("Model connection not found."),{status:404});
  if(!connection.enabled)throw Object.assign(new Error("Enable this connection before refreshing models."),{status:409});
  if(this.options.resolveAlias?.(id)){await this.refresh("legacy-flux",signal);return this.getCatalog(id);}
  // A refresh begun before the latest recheck is never joined by a request after it: it may carry an answer from before the person acted.
  const current=this.pending.get(id);if(current?.revision===connection.revision&&(!current.evidence||!this.options.evidenceCurrent||this.options.evidenceCurrent(current.evidence)))return current.promise;
  const evidence=this.options.beginEvidence?.(connection.key);
  // Owner entries of connections that were replaced or removed since are forgotten.
  for(const other of [...this.owner.keys()])if(other!==id&&!this.resolve(other))this.owner.delete(other);
  const token=Symbol(id);this.owner.set(id,token);
  this.attempted.set(id,{revision:connection.revision,at:this.now()});
  const entry={revision:connection.revision,evidence,promise:Promise.resolve(undefined as unknown as ProviderCatalog)};
  entry.promise=this.refreshCatalog(id,signal,evidence,token).finally(()=>{if(this.pending.get(id)===entry)this.pending.delete(id);
  // The connection was replaced or removed while this refresh ran and nothing newer took over: forget the owner entry.
  if(this.owner.get(id)===token&&this.resolve(id)?.revision!==connection.revision)this.owner.delete(id);});
  this.pending.set(id,entry);return entry.promise;
 }
 /** Tell the owner of the service what the provider said to this key (Flux's 401/403 marks the key refused). Never throws, never carries more than the key's own row. */
 private report(connection:{id:string;preset:ProviderPreset;key:string},outcome:"ok"|"refused",code:"unauthorized"|"forbidden"|undefined,evidence:CatalogEvidence|undefined):void{if(this.resolve(connection.id)?.key!==connection.key)return;try{this.options.onCatalogOutcome?.({id:connection.id,preset:connection.preset,key:connection.key},outcome,code,evidence);}catch{/* a listener must not break a refresh */}}
 /** May this refresh still publish? Not after a newer refresh began for the connection, nor after a recheck since it began (its answer is from before the person acted). */
 private mayPublish(id:string,token:symbol,evidence:CatalogEvidence|undefined):boolean{return this.owner.get(id)===token&&(!evidence||!this.options.evidenceCurrent||this.options.evidenceCurrent(evidence));}
 private async refreshCatalog(id:string,signal:AbortSignal|undefined,evidence:CatalogEvidence|undefined,token:symbol):Promise<ProviderCatalog>{
  const connection=this.resolve(id);if(!connection)throw Object.assign(new Error("Model connection not found."),{status:404});
  if(!connection.enabled)throw Object.assign(new Error("Enable this connection before refreshing models."),{status:409});
  const previous=this.readCache(connection),controllerSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(15_000)]):AbortSignal.timeout(15_000);
  // Only raw rows for this revision can go back on disk. Picker labels and ordering are derived.
  const stored=this.cache.get(id);
  const prior=stored?.revision===connection.revision?stored:undefined;
  const active=()=>{const current=this.resolve(id);if(!current||!current.enabled||current.revision!==connection.revision)throw new CatalogFailure("connection-changed");};
  try{
   // A key the provider is known to refuse (or that is blocked) is not sent to the catalog route at all.
   if(this.options.keyGate){const gated=await this.options.keyGate({id,preset:connection.preset,key:connection.key});if(gated)throw new CatalogFailure(gated);}
   // The /models request starts now, after the key probe: its evidence is ordered from here, under the recheck the refresh began in.
   if(evidence&&this.options.beginEvidence)evidence={...this.options.beginEvidence(connection.key),generation:evidence.generation};
   const all:ProviderModel[]=[],seen=new Set<string>();let cursor:string|undefined;
   for(let page=0;page<20;page++){
    active();const url=new URL(connection.catalogUrl);if(cursor)url.searchParams.set("after_id",cursor);
    let headers:Record<string,string>,secret=connection.key;
    if(isSignInPreset(connection.preset)){const bearer=this.options.signIns?.bearer(id);if(!bearer)throw new CatalogFailure("needs-sign-in");secret=bearer.accessToken;headers={authorization:`Bearer ${bearer.accessToken}`,accept:"application/json",...(connection.preset==="chatgpt"?{...CHATGPT_IDENTITY_HEADERS,...(bearer.accountId?{"chatgpt-account-id":bearer.accountId}:{})}:{})};}
    else headers=connection.preset==="anthropic"?{"x-api-key":connection.key,"anthropic-version":"2023-06-01"}:{authorization:`Bearer ${connection.key}`};
    if(isFluxHost(url))headers={...headers,...fluxUsageHeaders({feature:"other"})};
    const response=await this.fetcher(url.toString(),{headers,signal:controllerSignal,redirect:"error"});active();
    if(!response.ok){
     const blocked=isFluxHost(url)&&await blockedFluxKey(response, url);
     void response.body?.cancel().catch(()=>{});
     if(blocked)throw new CatalogFailure("forbidden",response.status);
     throw new CatalogFailure(catalogStatusCode(response.status,isSignInPreset(connection.preset)),response.status);}
    if(Number(response.headers.get("content-length")??0)>MAX_BYTES||!response.body){void response.body?.cancel();throw new CatalogFailure("invalid-catalog");}
    const reader=response.body.getReader();let size=0;const chunks:Uint8Array[]=[];try{for(;;){const next=await reader.read();if(next.done)break;size+=next.value.length;if(size>MAX_BYTES){await reader.cancel();throw new CatalogFailure("invalid-catalog");}chunks.push(next.value);}}finally{reader.releaseLock();}
    let data:unknown;try{data=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{throw new CatalogFailure("invalid-catalog");}
    // Keep the last usable home list until Flux provides a complete catalog.
    if(connection.id==="legacy-flux"&&process.env.MURAGE_CLOUD_ROLE==="home"&&(response.status===206||(object(data)&&data.has_more===true)))throw new CatalogFailure("invalid-catalog",response.status);
    active();for(const model of normalizeProviderModels(connection,data,this.now(),secret))if(!seen.has(model.id)){seen.add(model.id);all.push(model);}
    if(all.length>MAX_MODELS)throw new CatalogFailure("invalid-catalog");
    if(connection.preset!=="anthropic"||!object(data)||data.has_more!==true){
     const catalog:ProviderCatalog={connectionId:id,models:all,fetchedAt:this.now(),stale:false,assurance:"catalog-only"};
     active();if(!this.mayPublish(id,token,evidence)){this.report(connection,"ok",undefined,evidence);return this.readCache(connection);}
     const cached={revision:connection.revision,catalog};
     const encoded=JSON.stringify(cached);
     if(Buffer.byteLength(encoded)>MAX_BYTES)throw new CatalogFailure("invalid-catalog");
     mkdirSync(this.options.cacheDir,{recursive:true,mode:0o700});
     const omitted:ProviderModel[]=[];
     if(prior){
      // A returning row still needs its old record until the current file commits.
      const rows=[...prior.catalog.models.filter(row=>!seen.has(row.id)),...(prior.omitted??[])];
      if(rows.length){
       const retained:ProviderModel[]=[];
       const history={revision:connection.revision,catalog:{...catalog,models:retained}};
       let bytes=Buffer.byteLength(JSON.stringify(history));
       // Newest first, counting UTF-8 bytes including the envelope and array separators.
       for(const row of rows){
        if(omitted.length+all.length>=MAX_MODELS)break;
        bytes+=Buffer.byteLength(JSON.stringify(row))+(retained.length?1:0);
        if(bytes>MAX_BYTES)break;
        retained.push(row);
        if(!seen.has(row.id))omitted.push(row);
       }
       writeFileAtomic(join(this.options.cacheDir,id+".previous.json"),JSON.stringify(history),{mode:0o600});
      }
     }
     writeFileAtomic(join(this.options.cacheDir,id+".json"),encoded,{mode:0o600});
     this.cache.set(id,{...cached,omitted});this.report(connection,"ok",undefined,evidence);return this.present(connection,catalog);
    }
    if(typeof data.last_id!=="string"||!data.last_id||data.last_id.length>200||data.last_id===cursor)throw new CatalogFailure("invalid-catalog");cursor=data.last_id;
   }
   throw new CatalogFailure("invalid-catalog");
  }catch(error){const code=error instanceof CatalogFailure?error.code:"offline";if(code==="unauthorized"||(code==="forbidden"&&error instanceof CatalogFailure&&(error.httpStatus===401||error.httpStatus===403)))this.report(connection,"refused",code,evidence);const catalog:ProviderCatalog={...(prior?.catalog??previous),stale:Boolean(previous.fetchedAt),error:{code,message:messages[code],...(error instanceof CatalogFailure&&error.httpStatus!==undefined?{httpStatus:error.httpStatus}:{})},assurance:"catalog-only"};if(!this.mayPublish(id,token,evidence))return this.readCache(connection);if(this.resolve(id)?.revision===connection.revision){
    this.cache.set(id,{revision:connection.revision,catalog,omitted:prior?.omitted});
   }
   return this.present(connection,catalog);
  }
 }
}
