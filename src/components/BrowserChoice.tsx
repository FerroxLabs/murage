import { BOX_FRAME, BoxHead, BoxBody, BoxFoot } from "./ui/BoxShell";
import { BrowserDisclosure } from './BrowserDisclosure';
import type { BrowserCopy } from '../../shared/browser-copy';
import { t } from '@/lib/browser-words';
import { sw } from '@/lib/settings-words';
import { BrowserPreflight } from './BrowserPreflight';
import { BrowserSetupList } from './BrowserSetupList';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, useStore, type Bot } from '@/state/store';
import { fromAnswer } from '@/state/answer-tag';
import { browserProfileReplacementPatch, profileIdFor } from '@/lib/browser-profiles';
import { SWITCH_SETTLING } from './BrowsesWith';
type Selection={mode:'builtin'|'chrome-extension'|'chrome-direct'|'your-chrome';profile?:string;browser?:'chrome'|'edge'|'brave';route?:'chrome-extension'|'chrome-direct'};
type Preview={destination:Selection&{profileLabel:string};baseRevision:number;disclosure:{lines:string[];copy?:BrowserCopy[];disclosureKey:string};proposedRoute:string;url?:string};
export function BrowserChoiceView({name,mode,choose,children}:{name:string;mode:string;choose:(choice:Selection)=>void;children?:ReactNode}) {
 return <div className="flex min-h-0 flex-col gap-3"><div aria-label={t("browser.BrowserChoice.1")} className="flex flex-wrap gap-2"><button aria-pressed={mode==='builtin'} onClick={()=>choose({mode:'builtin'})} className="rounded-lg bg-control px-3 py-2 text-sm">{t('browser.ownBrowser',{name})}</button><button aria-pressed={mode!=='builtin'} onClick={()=>choose({mode:'your-chrome'})} className="rounded-lg bg-control px-3 py-2 text-sm">{t("browser.BrowserChoice.2")}</button></div>{children}</div>;
}
export function BrowserChoice({bot,children,compact=false,settingsPage=false}:{bot:Bot;children?:(choose:(selection:Selection)=>void)=>ReactNode;compact?:boolean;settingsPage?:boolean}) {
 const {state,dispatch}=useStore();const [preview,setPreview]=useState<Preview|null>(null),[error,setError]=useState(''),[pending,setPending]=useState(false);
 // The profile the owner picked, if any. A lone profile the preview resolved is shown, never stored as a pairing (ASTRA q1026-browser-ui 41a74205ab H1: Authorize pairs).
 const [picked,setPicked]=useState<string|undefined>();
 // Cancel, a new choice or the card leaving ends a quiet retry of the confirmed one (Opus self-review r6 M2; OPUS/FABLE 376ce1d2fa Medium).
 const run=useRef(0);
 useEffect(()=>()=>{run.current++;},[]);
 const base=`/api/bots/${encodeURIComponent(bot.id)}`;
 const choose=async(selection:Selection)=>{run.current++;setError('');setPending(true);setPicked(selection.profile);try{const q=new URLSearchParams({mode:selection.mode,...(selection.profile?{profile:selection.profile}:{}),...(selection.route?{route:selection.route}:{}),...(selection.browser?{browser:selection.browser}:{})});const url=`${base}/browser-choice/preview?${q}`;setPreview({...await api(url),url});}catch(e){setError(e instanceof Error?e.message:t('browser.choiceCheck'));}finally{setPending(false);}};
 const update=async(body:unknown)=>{const result=await api(base,{method:'PATCH',body:JSON.stringify(body)});if(result.bot)dispatch({type:'botPatched',...fromAnswer(result.bot),bot:result.bot});};
 // The old connection still closing or a choice that moved meanwhile (LEDGER B15 old chat cards, the Browser tab's SWITCH_SETTLING) is
 // tried again quietly while a fresh preview says exactly what the owner confirmed; a changed disclosure is shown to confirm again.
 const confirm=async()=>{if(!preview)return;const mine=++run.current;setPending(true);setError('');try{let current=preview;for(let tries=1;;tries++){
  try{await update({browserChoice:{mode:current.destination.mode,profile:current.destination.mode==='chrome-extension'?picked:current.destination.profile,browser:current.destination.browser,baseRevision:current.baseRevision,disclosureKey:current.disclosure.disclosureKey}});setPreview(null);return;}
  catch(e){if(!SWITCH_SETTLING.has((e as {body?:{code?:string}})?.body?.code??'')||!preview.url)throw e;if(tries>=5)throw new Error(t('browser.choiceChange'));}
  await new Promise(resolve=>setTimeout(resolve,1000));if(run.current!==mine)return;
  const fresh:Preview={...await api(preview.url),url:preview.url};if(run.current!==mine)return;if(fresh.disclosure.disclosureKey!==preview.disclosure.disclosureKey){setPreview(fresh);return;}current=fresh;
 }}catch(e){setError(e instanceof Error?e.message:t('browser.choiceChange'));}finally{if(run.current===mine)setPending(false);}};
 const cancel=async()=>{setError('');try{const result=await api(`${base}/browser-choice/cancel`,{method:'POST',body:JSON.stringify({baseRevision:bot.selectionRevision??0})});if(result.bot)dispatch({type:'botPatched',...fromAnswer(result.bot),bot:result.bot});}catch(e){setError(e instanceof Error?e.message:String(e));}};
 const mode=bot.browserMode??(bot.useMyChrome?bot.browserTransport==='extension'?'chrome-extension':'chrome-direct':'builtin');
 const [newName,setNewName]=useState<string|null>(null);
 const addProfile=async()=>{
  const name=newName?.trim();
  if(!name||pending||mode!=='builtin')return;
  const profiles=state.config?.browserProfiles??[];
  const id=profileIdFor(name,profiles);
  setError('');setPending(true);
  try{
   const config=await api('/api/config',{method:'PATCH',body:JSON.stringify(browserProfileReplacementPatch([...profiles,{id,name}],profiles))});
   dispatch({type:'configStatus',config});
   setNewName(null);
   await choose({mode:'builtin',profile:id});
  }catch(e){setError(e instanceof Error?e.message:t('browser.choiceChange'));setPending(false);}
 };
 const choices = [
  ["builtin", sw("settings.chrome.mode.builtin")],
  ["chrome-direct", sw("settings.chrome.mode.direct")],
  ["chrome-extension", sw("settings.chrome.mode.extension")],
 ] as const;
 const content = <>
  {!compact&&!settingsPage&&<BrowserSetupList botId={bot.id}/>}
  {!compact&&!settingsPage&&mode==='chrome-direct'&&<BrowserPreflight botId={bot.id} route={mode} browser={mode==='chrome-direct'?'chrome':bot.browserExtensionBrowser??'chrome'}/>}
  <p className="text-xs text-ink-secondary">{mode==='builtin'?t('browser.profileSummary',{profile:bot.browserProfile==='guest'?t('browser.guest'):state.config?.browserProfiles?.find(p=>p.id===bot.browserProfile)?.name??t('browser.ownProfile',{name:bot.name})}):t('browser.chromeSummary')}</p>
  {preview&&<div role="dialog" aria-label={t("browser.BrowserChoice.3")} className={`${BOX_FRAME} max-h-[70dvh] rounded-lg bg-card p-3 text-sm`}><BoxHead>{t("browser.BrowserChoice.3")}</BoxHead><BoxBody><BrowserDisclosure {...preview.disclosure}/></BoxBody><BoxFoot className="mt-2"><button disabled={pending} onClick={()=>void confirm()} className="rounded bg-accent px-3 py-2 text-accent-ink">{t("browser.BrowserChoice.4")}</button><button onClick={()=>{run.current++;setPreview(null);setPending(false);}}>{t("browser.BrowserChoice.5")}</button></BoxFoot></div>}
  {bot.pendingBrowserChoice&&<p role="status" className="text-sm">{t('browser.queued',{name:bot.name})} <button onClick={()=>void cancel()}>{t("browser.BrowserChoice.6")}</button> <button onClick={()=>void api(`${base}/browser-choice/switch-now`,{method:'POST',body:JSON.stringify({baseRevision:bot.selectionRevision??0})}).then(result=>{if(result.stopping)setError(t('browser.stopping',{name:bot.name}));}).catch(e=>setError(e instanceof Error?e.message:String(e)))}>{t("browser.chat.act.switch",{name:bot.name})}</button></p>}
  {bot.previousBrowserChoice&&<p className="text-sm"><button aria-label={t('browser.switchback',{previous:bot.previousBrowserChoice.mode==='builtin'?t('browser.ownBrowser',{name:bot.name}):t('browser.yourChrome')})} onClick={()=>void choose(bot.previousBrowserChoice!)}>{t('browser.switchback',{previous:bot.previousBrowserChoice.mode==='builtin'?t('browser.ownBrowser',{name:bot.name}):t('browser.yourChrome')})}</button></p>}
  {bot.browserRelease&&<p role="status" className="text-sm">{(bot.browserRelease.attempts??0)>=3?t('browser.releaseFailed',{name:bot.name}):t('browser.releaseWaiting')} <button onClick={()=>void api(`${base}/browser-choice/retry`,{method:'POST',body:'{}'}).catch(e=>setError(e instanceof Error?e.message:String(e)))}>{t("browser.BrowserChoice.9")}</button></p>}
  {!compact&&<details><summary className="text-sm">{t("browser.BrowserChoice.10")}</summary><label className="text-sm">{t("browser.BrowserChoice.11")}<select value={bot.browserProfile??''} disabled={pending||mode!=='builtin'} onChange={e=>{
   const value=e.target.value;
   setNewName(value===':add'?'':null);
   if(value===':add')setPreview(null);
   else void choose({mode:'builtin',profile:value||undefined});
  }}><option value="">{t('browser.ownProfile',{name:bot.name})}</option>{state.config?.browserProfiles?.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}<option value="guest">{t("browser.BrowserChoice.12")}</option>
   <option value=":add">{t('browser.addProfile')}</option></select></label>
  {newName!==null&&mode==='builtin'&&<form className="flex flex-wrap gap-2 py-2" onSubmit={e=>{e.preventDefault();void addProfile();}}>
   <input autoFocus aria-label={t('browser.profileName')} placeholder={t('browser.profileName')} maxLength={40} value={newName} disabled={pending} onChange={e=>setNewName(e.target.value)} className="min-w-0 rounded-md bg-inset px-2 py-1 text-sm"/>
   <button type="submit" disabled={pending||!newName.trim()} className="rounded-md bg-accent px-2 text-sm text-accent-ink disabled:opacity-50">{t('searchSettings.save')}</button>
   <button type="button" disabled={pending} onClick={()=>setNewName(null)}>{t('projects.common.cancel')}</button>
  </form>}
  {!settingsPage&&<label className="block text-sm">{t("browser.BrowserChoice.13")}<select value={mode==='chrome-direct'?'chrome-direct':'chrome-extension'} disabled={pending} onChange={e=>void choose({mode:'your-chrome',route:e.target.value as 'chrome-direct'|'chrome-extension'})}><option value="chrome-extension">{t("browser.BrowserChoice.14")}</option><option value="chrome-direct">{t("browser.BrowserChoice.15")}</option></select></label>}</details>}
  {error&&<p role="alert" className="text-sm text-danger">{error}</p>}
  {children?.(selection=>void choose(selection))}
 </>;
 if(settingsPage)return <div className="space-y-3">
  <div role="group" aria-label={sw("settings.chrome.botTitle")} className="grid grid-cols-[repeat(auto-fit,minmax(min(150px,100%),1fr))] gap-2">
    {choices.map(([choice,label])=><button key={choice} type="button" aria-pressed={mode===choice} disabled={pending}
      className="min-h-11 rounded-lg border border-hairline bg-card px-3 py-2 text-start text-sm text-ink aria-pressed:border-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
      onClick={()=>void choose(choice==="builtin"?{mode:choice}:{mode:"your-chrome",route:choice})}>{label}</button>)}
  </div>
  {content}
 </div>;
 // A card for a bot already in its own browser stops offering the switch (LEDGER B15: old chat cards update).
 return compact?<div>{mode!=='builtin'&&<button onClick={()=>void choose({mode:'builtin'})}>{t('browser.switchOwn',{name:bot.name})}</button>}{content}</div>:<BrowserChoiceView name={bot.name} mode={mode} choose={selection=>void choose(selection)}>{content}</BrowserChoiceView>;
}
