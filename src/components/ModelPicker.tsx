// The model picker's chip, drawn with the first paint: the model and who pays. The dialog it opens
// (ModelPickerDialog.tsx: the accounts and their models) is fetched on the first open (1.0.19 slice P, first-paint.test.ts);
// this chip keeps what must outlive the dialog: the search, the fetched connections and the kept models.
import type { ModelPickerDialogProps } from "./ModelPickerDialog";
import { useLayerOwner } from "./LayerSlot";
import { usePopoverClamp } from "@/lib/popover-clamp";
import { canHandleLayerEscape } from "@/lib/focus-trap";
import { withTypedOpenCodeModels } from "@/lib/typed-opencode-models";
import { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { ChevronDown } from "lucide-react";
import { api, useStore, type Bot, type InstanceInfo } from "@/state/store";
import { FLUX_TIER_IDS, fluxModelId } from "../../shared/flux-models";
import type { PlanUsedUp } from "@/lib/plan-used-up";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { modelMetadataRevision, preloadModelMetadata, subscribeModelMetadata } from "@/lib/model-metadata";
import { accountOf, payerOf, pickerConnectionsToRefresh, pickerKey, pickerTriggerTitle, selectionInUse } from "@/lib/provider-model-picker";
import { FluxMark } from "./ProviderIcons";
import { botInstances, modelChip, usePickerConnections } from "./ModelChip";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import { cn } from "@/lib/cn";
import { COMPACT_SQUARE } from "@/lib/compact-chip";
import { useBotSettingsNavigation } from "./bot-settings-drafts";
import { OPEN_LOCAL_MODELS_EVENT, OPEN_MODEL_PICKER_EVENT } from "@/lib/local-models-view";
import { t } from "@/lib/i18n";
import { useSurfaceState } from "@/lib/use-surface";
export function planWithSignIn(plan: string, connection: PublicProviderConnection | undefined, driver?: string) {
  const source = connection ? t("ux.face-picker.murageSignIn") : driver === "codex" ? t("ux.face-picker.codexSignIn") : "";
  return source ? `${plan} · ${source}` : plan;
}
const PREFS="murage-model-picker-v1";
/** One open of the menu reads two sources: the provider connections (the
 * catalog the rows are built from) and the engine fleet (the store's
 * refreshInstances, GET /api/instances, which rejects when the probe fails —
 * FOLLOW4). They used to share one Promise.all in one try/catch, so a failed
 * fleet probe threw away a catalog that had already answered and replaced the
 * menu with the probe's raw error, though the connections were there to list.
 * Each source now fails on its own: the catalog draws whenever it answered, a
 * catalog failure is the alert, and a fleet failure is a secondary line under
 * it — the engines shown are the last known ones (FOLLOW6, FOLLOW4 verifier). */
export interface ModelPickerRefreshSources{connections:()=>Promise<{connections?:PublicProviderConnection[]}>;fleet:()=>Promise<void>;force:boolean}
export interface ModelPickerRefreshOutcome{/** Undefined when the catalog did not answer: the drawn list stays. */connections?:PublicProviderConnection[];error:string;fleetError:string}
export async function refreshModelPickerCatalog({connections,fleet,force}:ModelPickerRefreshSources):Promise<ModelPickerRefreshOutcome>{
  const[catalog,probe]=await Promise.allSettled([connections(),fleet()]);
  const fleetError=probe.status==="rejected"?t("modelPicker.fleetRefreshError"):"";
  if(catalog.status==="rejected")return{error:catalog.reason instanceof Error?catalog.reason.message:t("modelPicker.catalogUnavailable"),fleetError};
  const list=catalog.value.connections??[];
  return{connections:list,error:list.some(connection=>connection.enabled&&connection.catalog.error&&(force||connection.preset==="flux"))?t("modelPicker.partialRefresh"):"",fleetError};
}
function preferences():{favorites:string[];recent:string[]}{try{const value=JSON.parse(localStorage.getItem(PREFS)??"{}");return{favorites:Array.isArray(value.favorites)?value.favorites.filter((s:unknown)=>typeof s==="string").slice(0,100):[],recent:Array.isArray(value.recent)?value.recent.filter((s:unknown)=>typeof s==="string").slice(0,12):[]};}catch{return{favorites:[],recent:[]};}}
/** What a dialog chunk that failed to load leaves on screen: a frame shaped and placed like the dialog (the same eager clamp),
 *  with Retry focused, closable by its Close, Escape or an outside click (SETTINGS-P-LAZY-FAILURE-1019 section 2). */
export function ModelPickerLoadErrorFrame({root,contained,children}:{root:RefObject<HTMLElement|null>;contained:boolean;children:ReactNode}){
  const clamp=usePopoverClamp(root,contained);
  useEffect(()=>{clamp.ref.current?.querySelector<HTMLButtonElement>("button")?.focus({preventScroll:true});},[clamp.ref]);
  return <div ref={clamp.ref} style={clamp.style} role="dialog" aria-label="Choose model" data-box-exempt="popover, its rows are the actions" data-model-picker-load-error className={cn('z-30 flex flex-col items-start gap-2 overflow-hidden rounded-2xl border border-hairline/50 bg-card p-3 shadow-2xl',contained?'relative mt-3 w-full':'absolute right-0 top-full mt-2 w-[min(390px,calc(100vw-24px))]')}>{children}</div>;
}
export function ModelPicker({bot:given,threadId,className,contained=false,label,hideTrigger=false,returnFocusRef,payer=true,chatInstances,onOpenChange}:{bot:Bot;threadId?:string;className?:string;contained?:boolean;label?:ReactNode;
  /** Say who pays on the chip. The header leaves it to the tooltip where the chat is narrow. */
  payer?:boolean;
  chatInstances?:InstanceInfo[];
  onOpenChange?:(open:boolean)=>void;
  /** The phone header opens the picker from its pill or its ... menu (OPEN_MODEL_PICKER_EVENT): the chip itself is not drawn, and the menu is the phone's sheet. */
  hideTrigger?:boolean;
  /** Where focus goes when the menu closes, instead of the chip (the button that opened it). */
  returnFocusRef?:RefObject<HTMLElement|null>}){
  const layerOwner=useLayerOwner();
  const navigate=useBotSettingsNavigation();
  const{state,dispatch,refreshInstances}=useStore();const[open,setOpen]=useState(false),[query,setQuery]=useState(""),[error,setError]=useState(""),[fleetError,setFleetError]=useState(""),[refreshing,setRefreshing]=useState(false),[loaded,setLoaded]=useState(false),[prefs,setPrefs]=useState(preferences);
  const[said,setSaid]=useState<{key:string;line:Parameters<ModelPickerDialogProps["pick"]>[1]}>();
  const[connections,setConnections]=usePickerConnections(given.modelSelection.connectionId);
  // An old Flux id runs on the one Flux connection: from here on it is that one, so its model is found and checked in the list.
  const bot=useMemo(()=>{const modelSelection=selectionInUse(given.modelSelection,connections);return modelSelection===given.modelSelection?given:{...given,modelSelection};},[given,connections]);
  const root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),refreshingRef=useRef(false),closing=useRef<ReturnType<typeof setTimeout>>(undefined);
  // Read when focus goes back, not when the Escape listener was bound: the
  // picker can stay open while the header switches between its phone and wide
  // layouts, and focus belongs to whichever opener the page draws by then.
  const returnFocus=useRef(returnFocusRef);returnFocus.current=returnFocusRef;
  const focusTrigger=()=>{(returnFocus.current?.current??trigger.current)?.focus();};
  const left=useRef(false);
  const close=()=>{clearTimeout(closing.current);left.current=true;setOpen(false);focusTrigger();};
  // The phone's sheet gives focus back to what it saw at its own opening. If that is gone (the window changed its width since), the opener drawn now takes it.
  useEffect(()=>{if(open||!left.current)return;left.current=false;const timer=setTimeout(()=>{const at=document.activeElement;if(!at||at===document.body||at.matches('main,#root'))focusTrigger();});return()=>clearTimeout(timer);},[open]);
  useEffect(()=>{onOpenChange?.(open);},[open,onOpenChange]);
  const source=useMemo(()=>chatInstances??(threadId?state.instances:botInstances(state.instances,bot)),[chatInstances,threadId,state.instances,bot]);
  const instances=useMemo(()=>source.map(i=>withTypedOpenCodeModels(i,bot.modelSelection,query)),[source,bot.modelSelection,query]);
  const refresh=async(force=false)=>{if(refreshingRef.current)return;refreshingRef.current=true;setRefreshing(true);try{
    const readConnections=async()=>{const snapshot=await api('/api/provider-connections');
      const enabled=pickerConnectionsToRefresh(snapshot.connections??[],force);if(!enabled.length)return snapshot;
      // What is known now is drawn now; the lists past their time follow.
      setConnections(snapshot.connections??[]);setLoaded(true);
      for(let offset=0;offset<enabled.length;offset+=4)await Promise.all(enabled.slice(offset,offset+4).map((connection:PublicProviderConnection)=>api(`/api/provider-connections/${encodeURIComponent(connection.id)}/refresh`,{method:'POST'})));
      return api('/api/provider-connections');};
    const outcome=await refreshModelPickerCatalog({connections:readConnections,fleet:refreshInstances,force});
    if(outcome.connections){setConnections(outcome.connections);setLoaded(true);}
    setError(outcome.error);setFleetError(outcome.fleetError);
  }catch(cause){setError(cause instanceof Error?cause.message:t("modelPicker.catalogUnavailable"));}finally{refreshingRef.current=false;setRefreshing(false);}};
  // Opening always asks for the price snapshot: a Flux-only list never looks one up, and its dated note waits for it.
  useEffect(()=>{if(open){void refresh();void preloadModelMetadata();}},[open]);
  // However the menu closed, a pick's own closing has nothing left to do: it never shuts a menu opened since, or takes the focus.
  useEffect(()=>()=>clearTimeout(closing.current),[open]);
  useEffect(()=>{const changed=()=>void refresh();window.addEventListener("murage:provider-connections-changed",changed);return()=>window.removeEventListener("murage:provider-connections-changed",changed);},[refreshInstances]);
  // A press on a layer above the menu (its phone sheet, a sign-in dialog it opened) is not a press outside it.
  useEffect(()=>{if(!open)return;const outside=(e:MouseEvent)=>{const at=e.target as Element;if(!root.current?.contains(at)&&!at.closest?.("[role=dialog],[data-phone-sheet-layer]"))setOpen(false);};window.addEventListener('mousedown',outside);return()=>window.removeEventListener('mousedown',outside);},[open]);
  const onLayerEscape=(e:ReactKeyboardEvent<HTMLDivElement>)=>{
    if(!open||!canHandleLayerEscape(layerOwner?.handle,e.nativeEvent))return;
    e.preventDefault();e.stopPropagation();
    // The load-failure frame has no search box: Escape closes it at once.
    if(query&&!root.current?.querySelector("[data-model-picker-load-error]"))setQuery("");else close();
  };
  useSyncExternalStore(subscribeModelMetadata,modelMetadataRevision,modelMetadataRevision);
  const chip=modelChip(bot.modelSelection,instances,connections);
  const billing=payerOf(bot.modelSelection,instances,connections);
  const selection=selectionInUse(bot.modelSelection,connections);
  const tier=billing==="flux"&&fluxModelId(selection.model);
  const model=tier&&FLUX_TIER_IDS.includes(tier)?tier.slice("flux-".length).replace(/^./,letter=>letter.toUpperCase()):chip.label;
  const connection=connections.find(c=>c.id===selection.connectionId),preset=connection?.preset;
  const name=preset==="chatgpt"?"ChatGPT":preset==="supergrok"?"SuperGrok":chip.active?.displayName;
  const pays=!chip.pays?"":billing==="flux"?t("ux.face-picker.fluxName"):billing==="key"?t("ux.face-picker.keyChip")
    :billing==="subscription"&&name?t("ux.face-picker.planChip",{name:name==="Codex"?"ChatGPT":name==="Claude Code"?"Claude":name})
    :billing==="through"&&accountOf(bot.modelSelection,chip.active,connections)==="through:Fuigo"?t("ux.face-picker.viaInside",{name:"Fuigo"}):chip.pays;
  const payerDetail=billing==="subscription"&&pays?planWithSignIn(pays,connection,chip.active?.driverKind):pays;
  const title=pickerTriggerTitle(chip.active?.displayName,chip.full,[connection?.label!==pays&&connection?.label,payerDetail].filter(Boolean).join(" · ")||undefined);
  // The server refuses any change while the bot works (409) and from a paired phone or browser (404), in a chat and in its settings
  // alike. The list stays open to read, and the foot says which of the two it is.
  const {desktop,confirmed}=useSurfaceState();
  const elsewhere=confirmed&&desktop===false;
  const locked=Boolean(bot.busy)||elsewhere;
  // "Next message uses…" is said when the server has the last pick, never at the press: a refused one is an error, not a switch.
  const asked=useRef(0);
  // A plan that is used up is said on the button too, for a chat that uses it: read again when a turn ends and when the menu opens.
  const[used,setUsed]=useState<PlanUsedUp>(),onPlan=billing==="subscription",inUse=pickerKey(bot.modelSelection);
  useEffect(()=>{setUsed(undefined);},[inUse]);
  useEffect(()=>{if(!onPlan||bot.busy)return;let on=true;void import("@/lib/plan-used-up").then(m=>m.planUsedUp(bot.name,bot.modelSelection,instances,connections)).then(next=>{if(on)setUsed(next);},()=>{});return()=>{on=false;};},[onPlan,inUse,bot.busy,bot.name,open,connections]);
  const usedUp=onPlan&&used&&(used.until===null||used.until>Date.now())?used.text:"";
  const save=(next:typeof prefs)=>{setPrefs(next);try{localStorage.setItem(PREFS,JSON.stringify(next));}catch{}};
  // The only place a pick is sent. The menu stays for a moment so the check is seen, then closes; the same model again keeps its effort.
  const pick:ModelPickerDialogProps["pick"]=(selection,line,ifEngineRev)=>{if(locked)return;
    const key=pickerKey(selection), previous=bot.modelSelection;
    const choice=previous.variant!==undefined?{variant:previous.variant}:{effort:previous.effort};
    save({...prefs,recent:[key,...prefs.recent.filter(k=>k!==key)].slice(0,12)});
    const turn=++asked.current;setSaid(undefined);
    dispatch({type:'setModel',botId:bot.id,threadId,ifEngineRev,selection:key===pickerKey(previous)?{...selection,...choice}:selection,saved:()=>{if(asked.current===turn)setSaid({key,line});}});
    clearTimeout(closing.current);closing.current=setTimeout(close,120);
  };
  const settings=(place:"top"|"engines"|"key"|"local")=>{navigate(()=>{setOpen(false);const at={type:'toggleAppSettings',open:true,section:'models'} as const;
    dispatch(place==="top"?at:place==="engines"?{...at,anchor:'engines-heading'}:place==="key"?{...at,anchor:'models-heading'}:{type:'toggleAppSettings',open:true,section:'models',anchor:'local-models-heading'});});
    if(place==="local")setTimeout(()=>window.dispatchEvent(new Event(OPEN_LOCAL_MODELS_EVENT)),0);};
  // Settings → Models → Local models sends a tested model back here: the next
  // step after "Tools work" is choosing it, which only this menu can do.
  // Inspection remains available during a turn. The mutation callbacks still
  // fence model and effort changes, including a turn that starts while this
  // menu is already open.
  useEffect(()=>{const show=(event:Event)=>{const model=(event as CustomEvent<{model?:string}>).detail?.model;setQuery(typeof model==="string"?model:"");setOpen(true);};window.addEventListener(OPEN_MODEL_PICKER_EVENT,show);return()=>window.removeEventListener(OPEN_MODEL_PICKER_EVENT,show);},[]);
  const spoken=[chip.full,payerDetail,usedUp,bot.modelSelection.effort&&`${bot.modelSelection.effort} effort`].filter(Boolean).join(" · ");
  return <div ref={root} onKeyDown={onLayerEscape} className={cn(contained?'w-full':'relative',className)}>
    <div className={cn(contained&&'flex flex-wrap items-center justify-between gap-x-4 gap-y-2')}>{contained&&label&&<div className="min-w-[min(10rem,100%)] flex-1">{label}</div>}<button ref={trigger} type="button" aria-label={threadId?`Thread model: ${spoken}`:undefined} aria-haspopup="dialog" aria-expanded={open} tabIndex={hideTrigger?-1:undefined} aria-hidden={hideTrigger||undefined} onClick={()=>{setQuery("");setOpen(v=>!v);}} title={[title,usedUp].filter(Boolean).join(" · ")} className={cn('flex max-w-full items-center gap-1.5 rounded-full border border-hairline/40 bg-control/60 py-1 pl-2 pr-2.5 text-[13px] text-ink hover:bg-raised-hover aria-expanded:bg-raised-hover',!contained&&chip.active&&COMPACT_SQUARE,hideTrigger&&'sr-only')}>{chip.mark(15)}<span className={cn('max-w-[260px] truncate',!contained&&chip.active&&'chip-trim:hidden')}>{model}{usedUp?<span data-chip-used className="text-accent-text">{` · ${usedUp}`}</span>:payer&&pays&&<span data-chip-payer className="text-ink-secondary">{" · "}{billing === "flux" && <FluxMark className="me-1 inline-block align-middle" />}{connection ? payerDetail : pays}</span>}</span><ChevronDown size={14}/></button></div>
    <span role="status" className="sr-only">{said?.key===inUse&&said.line(bot.modelSelection,instances,connections)}</span>
    {/* A failed chunk shows its retry where the menu would be, in the menu's own frame, never as a loose line under the chip. */}
    {open&&<LazyBoundary inline onRetry={ModelPickerDialogChunk.retry} onDismiss={close} frame={alert=><ModelPickerLoadErrorFrame root={root} contained={contained}>{alert}</ModelPickerLoadErrorFrame>}><Suspense fallback={null}><ModelPickerDialogChunk.Component bot={bot} threadId={threadId} shape={contained?"column":hideTrigger?"sheet":"columns"} root={root} instances={instances}
      connections={connections} loaded={loaded} error={error} fleetError={fleetError} refreshing={refreshing} refresh={refresh} query={query} setQuery={setQuery} prefs={prefs} save={save} selectedLabel={model} locked={locked} elsewhere={elsewhere} pick={pick} settings={settings} close={close}/></Suspense></LazyBoundary>}
  </div>;
}
/** The one door into the dialog chunk: a dynamic import on the first open, never a static one (first-paint.test.ts). */
export const loadModelPickerDialog=()=>import("./ModelPickerDialog");
const ModelPickerDialogChunk=retryableLazy(()=>loadModelPickerDialog().then(module=>({default:module.ModelPickerDialog})));
