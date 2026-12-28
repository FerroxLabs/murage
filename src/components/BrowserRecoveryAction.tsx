import { useState } from 'react';
import { api, useStore } from '@/state/store';
import { t } from '@/lib/i18n';
import { switchBrowserNow } from './BrowsesWith';
import { browserOwnerFields } from '@/lib/browser-owner-request';
import { selectComputerPanelView } from '@/lib/computer-panel-view';
import { browserFailure, switchWaits } from '../../shared/browser-choice-eligibility';
export function BrowserRecoveryAction({botId,code,threadId}:{botId:string;code:string;/** The chat or room this line stands in. */threadId?:string}){
 const {state,dispatch}=useStore();const [pending,setPending]=useState(false),[error,setError]=useState('');
 const failure=browserFailure(code),base=`/api/bots/${encodeURIComponent(botId)}/browser`;
 const label=t(failure.actionKey,{name:state.bots.find(b=>b.id===botId)?.name??t('browserUnavailable.thisBot')});
 const run=async()=>{
  setPending(true);setError('');
  try{
   const known=state.bots.find(b=>b.id===botId),bot=known&&threadId?{...known,threadId}:known;
   if(switchWaits(code))await switchBrowserNow(bot??{id:botId,name:''},dispatch);
   else if(code==='browser_sandbox_enable')await api('/api/browser/linux-sandbox/enable',{method:'POST',body:'{}'});
   else if(code==='builtin_restart'||code==='builtin_check_failed'||code==='builtin_page_locked'){
    let status=await api(base);
    const act=async(action:string)=>api(base,{method:'POST',body:JSON.stringify({action,...browserOwnerFields(status),generation:status.generation,control:status.control})});
    if(code==='builtin_page_locked'&&!status.held)status=await act('take');
    await act(code==='builtin_page_locked'?'reopen':'restart');
   }else if(code==='chrome_closed'||code==='host_offline'||code==='allow_not_given'||code==='debugging_off')await api(`/api/bots/${encodeURIComponent(botId)}/browser-choice/open-chrome`,{method:'POST',body:'{}'});
   else{selectComputerPanelView(botId,'browser');dispatch({type:'select',id:botId});dispatch({type:'toggleComputer',open:true});}
  }catch(error){setError(error instanceof Error?error.message:String(error));}finally{setPending(false);}
 };
 if(!botId)return <span>{label}</span>;
 if(code==='builtin_missing')return <a href="https://github.com/FerroxLabs/murage-releases/releases/latest" target="_blank" rel="noopener noreferrer">{label}</a>;
 return <><button className="underline" disabled={pending} onClick={()=>void run()}>{label}</button>{error&&<p role="alert">{error}</p>}</>;
}
