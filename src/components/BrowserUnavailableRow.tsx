import { BrowserRecoveryAction } from './BrowserRecoveryAction';
import { selectComputerPanelView } from '@/lib/computer-panel-view';
import { readBrowserFailure, switchWaits } from '../../shared/browser-choice-eligibility';
import { api, useStore } from '@/state/store';
import {useState, type ReactNode} from 'react';
import { BrowserChoice } from './BrowserChoice';
import { ConnectChromeSteps } from './ConnectChromeSteps';
import { BrowserChatCard, type GoOn } from './BrowserChatCard';
import { browserCardCode } from '@/lib/browser-card';
import { browserModeOf } from '../../shared/browser-chat-state';
import { GlobeLock } from "lucide-react";
import { t } from "@/lib/i18n";
import { browserUnavailableKind } from "../../shared/browser-unavailable";

const SUMMARY_KEY = {
  "user-chrome": "browserUnavailable.userChrome",
  "user-chrome-allow": "browserUnavailable.userChromeAllow",
  held: "browserUnavailable.held",
  checking: "browserUnavailable.checking",
  checked: "browserUnavailable.checked",
  unfinished: "browserUnavailable.unfinished",
  "check-failed": "browserUnavailable.checkFailed",
  paused: "browserUnavailable.paused",
  "timed-out": "browserUnavailable.timedOut",
  failed: "browserUnavailable.failed",
} as const;
/** The causes a turn records when the chosen browser (My Chrome, direct or through the extension) is not connected yet. */
const NOT_READY = new Set<string>(["chrome_closed", "allow_not_given", "host_offline", "debugging_off", "chrome_status_unknown", "browser_extension_setup_required", "binding_capacity"]);
/** Of those, the ones whose one step is opening the owner's Chrome. */
const OPENS_CHROME = new Set<string>(["chrome_closed", "allow_not_given", "host_offline"]);
const NO_DETAILS = new Set<string>(["user-chrome", "user-chrome-allow", "held", "checking", "checked", "unfinished", "check-failed", "paused"]);

/** A turn that ran without the built-in browser, said in plain words, with
 * the engine's own reason one click away. Neutral, like FolderTrustRow: not a
 * tool run (so it stays visible with Settings → Tool calls off) and not an
 * error — the turn itself went ahead.
 *
 * Wrapping is ordinary word wrapping; `overflow-wrap: anywhere` breaks only a
 * token too long for the line (a URL, an error code). The tool chips' shared
 * `break-all` split plain words mid-word on a 390px phone. */
export function BrowserUnavailableRow({ reason, botName, botId, threadId, live = true, goOn }: { reason: string; botName?: string; botId?:string; threadId?:string; /** The chat's newest browser card, with no later request of the owner under it. */ live?: boolean; goOn?: GoOn }) {
  const kind = browserUnavailableKind(reason), failure=readBrowserFailure(reason);
  const bot = useStore().state.bots.find(item => item.id === botId);
  const code = bot && browserCardCode(reason, live && browserModeOf(bot) === 'chrome-direct');
  if (bot && code) return <BrowserChatCard bot={bot} code={code} threadId={threadId ?? bot.threadId} live={live} goOn={goOn} />;
  // 1.0.26 (Sean spec c): the chosen browser not connected is ONE card with the one action that connects it, and nothing else
  // (no second chooser, no engine details). Connect opens Chrome; remote debugging off is Connect with its two ticking steps (B05); the extension's
  // setup opens the Browser tab, where Install / Authorize connection live.
  if(failure&&NOT_READY.has(failure.code)&&botId){
    const code=failure.code;
    return <NotReadyCard text={t(OPENS_CHROME.has(code)&&code!=='allow_not_given'?'browser.cause.host_offline.message':failure.messageKey)}>
      {code==='host_offline'?<ConnectOfflineBrowser botId={botId}/>:OPENS_CHROME.has(code)?<ConnectMyChrome botId={botId}/>:code==='debugging_off'?<ConnectChromeSteps botId={botId}/>:code==='browser_extension_setup_required'?<BrowserFinishSetup botId={botId}/>:<BrowserRecoveryAction botId={botId} code={code} threadId={threadId}/>}
    </NotReadyCard>;
  }
  return (
    <div className="flex justify-start">
      <div
        role="status"
        data-testid="browser-unavailable-row"
        className="flex min-w-0 max-w-full items-start gap-2 rounded-2xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary"
      >
        <span className="mt-[3px] shrink-0" aria-hidden="true"><GlobeLock size={12} className="opacity-70" /></span>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <span>{failure?.code==='browser_release_failed'?t('browser.releaseFailed',{name:botName||t('browserUnavailable.thisBot')}):failure?t(failure.messageKey,{name:botName||t('browserUnavailable.thisBot'),value0:botName||t('browserUnavailable.thisBot')}):t(SUMMARY_KEY[kind], { bot: botName || t("browserUnavailable.thisBot") })}</span>{failure&&" "}
          {failure&&(failure.code==='browser_extension_setup_required'&&botId?<BrowserFinishSetup botId={botId}/>:failure.code==='browser_release_failed'&&botId?<BrowserReleaseRetry botId={botId}/>:<BrowserRecoveryAction botId={botId??''} code={failure.code} threadId={threadId}/>)}
          {failure?.offer&&botId&&<BrowserFailureChoice botId={botId}/>}
          {/* Chrome waiting for Allow says it all in plain words with its action; its details are engine text (LEDGER B14: never shown). */}
          {failure?.code !== 'allow_not_given' && !switchWaits(failure?.code) && !NO_DETAILS.has(kind) && (
            <details className="mt-0.5 text-[12px]">
              <summary className="cursor-pointer select-none">{t("browserUnavailable.details")}</summary>
              <span className="font-mono">{failure?.details??reason}</span>
            </details>
          )}
        </div>
      </div>
    </div>
  );
}

function BrowserFailureChoice({botId}:{botId:string}){const {state}=useStore();const bot=state.bots.find(b=>b.id===botId);return bot?<BrowserChoice bot={bot} compact/>:null;}

function BrowserFinishSetup({botId}:{botId:string}){
 const {dispatch}=useStore();
 return <button onClick={()=>{selectComputerPanelView(botId,'browser');dispatch({type:'select',id:botId});dispatch({type:'toggleComputer',open:true});}}>{t('cloudConnect.connect')}</button>;
}

function ConnectOfflineBrowser({botId}:{botId:string}){
 const {state}=useStore();
 const bot=state.bots.find(bot=>bot.id===botId);
 return (bot?.browserMode==='chrome-extension'||(!bot?.browserMode&&bot?.browserTransport==='extension'))?<BrowserFinishSetup botId={botId}/>:<ConnectMyChrome botId={botId}/>;
}

function BrowserReleaseRetry({botId}:{botId:string}){
 const [pending,setPending]=useState(false),[error,setError]=useState('');
 return <><button disabled={pending} onClick={()=>{setPending(true);setError('');void api(`/api/bots/${encodeURIComponent(botId)}/browser-choice/retry`,{method:'POST',body:'{}'}).then(result=>{if(result.bot?.browserRelease)setError(result.bot.browserRelease.reason??t('browser.releaseWaiting'));}).catch(e=>setError(e instanceof Error?e.message:String(e))).finally(()=>setPending(false));}}>{t('browser.retry')}</button>{error&&<p role="alert">{error}</p>}</>;
}

function NotReadyCard({text,children}:{text:string;children:ReactNode}){
 return <div className="flex justify-start"><div role="status" data-testid="browser-unavailable-row" data-connect-card className="flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-2xl border border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
  <span aria-hidden="true"><GlobeLock size={12} className="opacity-70" /></span>
  <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>{children}
 </div></div>;
}

/** Connect = open the owner's Chrome (the same owner-only route as the Browser tab's Connect); Chrome then asks for its one Allow. */
function ConnectMyChrome({botId}:{botId:string}){
 const [pending,setPending]=useState(false),[error,setError]=useState('');
 return <><button className="underline" disabled={pending} onClick={()=>{setPending(true);setError('');void api(`/api/bots/${encodeURIComponent(botId)}/browser-choice/open-chrome`,{method:'POST',body:'{}'}).catch(e=>setError(e instanceof Error?e.message:String(e))).finally(()=>setPending(false));}}>{t('cloudConnect.connect')}</button>
  {error&&<p role="alert">{error}</p>}</>;
}
