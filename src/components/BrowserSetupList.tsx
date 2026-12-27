import { BrowserDisclosure } from './BrowserDisclosure';
import type { BrowserCopy } from '../../shared/browser-copy';
import { t } from '@/lib/i18n';
import { useDesktopSurface } from '@/lib/use-surface';
import { useEffect, useRef, useState } from 'react';
import { api, useStore, type Bot } from '@/state/store';
import { fromAnswer } from '@/state/answer-tag';
import { SWITCH_SETTLING } from './BrowsesWith';
type Listed = Pick<Bot,'id'|'name'>;
export function BrowserSetupListView({bots,open,onDismiss,onOpen,onSetup,onMove}:{bots:Listed[];open:boolean;onDismiss:()=>void;onOpen:()=>void;onSetup:(id:string)=>void;onMove:()=>void}){
 if(!bots.length)return null;
 if(!open)return <button className="text-sm" onClick={onOpen}>{t('browser.setupList',{count:bots.length})}</button>;
 return <section aria-label={t("browser.BrowserSetupList.1")} className="rounded-lg border border-hairline p-3 text-sm"><p>{t('browser.setupCount',{count:bots.length})}</p>{bots.map(bot=><p key={bot.id}>{bot.name} <button onClick={()=>onSetup(bot.id)}>{t("browser.BrowserSetupList.2")}</button></p>)}<button onClick={onMove}>{t("browser.BrowserSetupList.3")}</button> <button onClick={onDismiss}>{t("browser.BrowserSetupList.4")}</button></section>;
}
type Review={bot:Listed;baseRevision:number;disclosure:{lines:string[];copy?:BrowserCopy[];disclosureKey:string}};
export function BrowserSetupList(props:{botId:string}){
 return useDesktopSurface()===true?<DesktopBrowserSetupList {...props}/>:null;
}
function DesktopBrowserSetupList({botId}:{botId:string}){
 const {dispatch}=useStore(),[bots,setBots]=useState<Listed[]>([]),[open,setOpen]=useState(false),[reviews,setReviews]=useState<Review[]>([]),[error,setError]=useState('');
 const key='murage-browser-setup-dismissed';
 // Cancel, a new review or the page closing ends a quiet retry of the confirmed batch (ASTRA 7dc97fd621 High; OPUS/FABLE 376ce1d2fa Medium).
 const run=useRef(0);
 useEffect(()=>()=>{run.current++;},[]);
 const load=async()=>{const result=await api('/api/browser-choice/setup-list');setBots(result.bots);return result.bots as Listed[];};
 useEffect(()=>{let live=true;setError('');void api('/api/browser-choice/setup-list').then(result=>{if(live){setBots(result.bots);setOpen(result.bots.length>1&&localStorage.getItem(key)!==result.bots.map((b:Listed)=>b.id).sort().join(','));}}).catch(cause=>{if(live)setError(cause instanceof Error?cause.message:String(cause));});return()=>{live=false;};},[botId]);
 const review=async()=>{run.current++;setError('');try{const list=await load();setReviews(await Promise.all(list.map(async bot=>({bot,...await api(`/api/bots/${encodeURIComponent(bot.id)}/browser-choice/preview?mode=builtin`)}))));}catch(e){setError(e instanceof Error?e.message:String(e));}};
 // A bot whose old connection is still closing, or whose choice moved meanwhile, is tried again quietly while its fresh preview says
 // exactly what the owner confirmed (LEDGER B15, as BrowserChoice); a changed disclosure brings the review back to confirm again.
 const confirm=async()=>{const mine=++run.current;setError('');for(const r of reviews){if(run.current!==mine)return;let current:Review=r;try{for(let tries=1;;tries++){
  try{const result=await api(`/api/bots/${encodeURIComponent(r.bot.id)}`,{method:'PATCH',body:JSON.stringify({browserChoice:{mode:'builtin',baseRevision:current.baseRevision,disclosureKey:current.disclosure.disclosureKey}})});if(result.bot)dispatch({type:'botPatched',...fromAnswer(result.bot),bot:result.bot});break;}
  catch(e){if(!SWITCH_SETTLING.has((e as {body?:{code?:string}})?.body?.code??''))throw e;if(tries>=5)throw new Error(t('browser.choiceChange'));}
  await new Promise(resolve=>setTimeout(resolve,1000));if(run.current!==mine)return;
  const fresh:Review={bot:r.bot,...await api(`/api/bots/${encodeURIComponent(r.bot.id)}/browser-choice/preview?mode=builtin`)};if(run.current!==mine)return;if(fresh.disclosure.disclosureKey!==r.disclosure.disclosureKey){await review();return;}current=fresh;
 }}catch(e){setError(`${r.bot.name}: ${e instanceof Error?e.message:String(e)}`);break;}}setReviews([]);await load();};
 if(!bots.some(b=>b.id===botId))return error?<p role="alert">{error}</p>:null;
 return <><BrowserSetupListView bots={bots} open={open} onOpen={()=>setOpen(true)} onDismiss={()=>{localStorage.setItem(key,bots.map(b=>b.id).sort().join(','));setOpen(false);}} onSetup={id=>{dispatch({type:'select',id});}} onMove={()=>void review()}/>{reviews.length>0&&<section aria-label={t("browser.BrowserSetupList.5")} className="rounded-lg border border-hairline p-3">{reviews.map(r=><div key={r.bot.id}><BrowserDisclosure {...r.disclosure}/></div>)}<button onClick={()=>void confirm()}>{t("browser.BrowserSetupList.6")}</button> <button onClick={()=>{run.current++;setReviews([]);}}>{t("browser.BrowserSetupList.7")}</button></section>}{error&&<p role="alert">{error}</p>}</>;
}
