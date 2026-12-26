import { browserCopy } from '../shared/browser-copy.ts';
import { serviceQueue } from './narrow-denials.ts';
import { readApproval, lookupApproval } from './decision/index.ts';
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readBrowserSetupCard, type BrowserSetupCardData } from "../shared/browser-setup-card.ts";
import type { Store, BotRecord } from "./store.ts";
import { DRAFT_ONLY_BROWSER_REFUSAL } from "./draft-only.ts";
type SetupStore = Pick<Store,"messageById"|"bots"|"groups">;
export type BrowserSetupStatus = { profiles: {profileId:string;browser:string}[]; bindings: {bindingId?:string;botId:string;threadId:string;profileId:string;state:string;pausedReason?:string}[] };
type Options = {
  store: SetupStore;
  owner: (botId:string,threadId:string)=>BotRecord | null;
  startHelper: (browser?: "chrome" | "edge" | "brave")=>Promise<unknown>;
  status: ()=>BrowserSetupStatus;
  /** enableTools: only Set up turns the bot browser toggle on; Continue never does. */
  optIn: (botId:string,profileId?:string,browser?:"chrome"|"edge"|"brave",enableTools?:boolean,revision?:number)=>void|Promise<void>;
  applyChoice?: (botId:string,choice:NonNullable<BrowserSetupCardData['browserChoice']>,threadId:string)=>Promise<{queued?:true;applied?:true}>;
  enableTools?: (botId:string,revision:number)=>Promise<void>;
  continueTask: (setup:BrowserSetupCardData)=>Promise<void>;
  /** The owner pressed Continue on the setup card while the task they stopped is still the newest: start a new task (a new binding, no grants). */
  startNewTask?: (bindingId:string)=>Promise<unknown>;
};
function refusal(message:string):never{throw Object.assign(new Error(message),{status:409});}

export function stopBrowserSetupContinuations(threads: ReadonlySet<string>): void {
  const queue = serviceQueue('browser');
  for (const item of queue.continuations('request_browser_connection')) {
    const record = readApproval(item.approvalId);
    if (!record || !threads.has(record.threadId)) continue;
    const setup = readBrowserSetupCard(item.call.approval.action);
    if (queue.progressFor(item.ref).continueRequested ?? setup?.continueRequested) {
      queue.updateProgress(item.ref, { continueRequested: false });
    }
  }
}

// Bots no longer open setup cards (DESIGN-JOURNEY-1024 section 6, W3r: /api/internal/request-browser-connection answers 410; MAIN-RULING :20076).
// This reads and answers the cards already on disk and continues their tasks.
export class BrowserExtensionSetup {
  private options: Options;
  private working = new Set<string>();
  constructor(options:Options){
    this.options=options;
    const accept=(item:import('./decision/index.ts').PendingQueueApproval,answer:import('./decision/index.ts').ApprovalAnswer)=>{
      const setup=readBrowserSetupCard(item.call.approval.action);
      if(!setup||!options.owner(setup.botId,setup.threadId))refusal('This browser setup request is no longer available.');
      serviceQueue('browser').updateProgress(item.ref,{decision:answer.behavior==='allow'?'accepted':'declined'});
    };
    serviceQueue('browser').registerDelivery('request_browser_connection',accept,accept);
  }
  private card(threadId:string,messageId:string){const message=this.options.store.messageById(threadId,messageId);if(message?.card?.orphaned)refusal("This browser setup request has expired. Ask again.");const setup=readBrowserSetupCard(message?.card);if(!message?.card||!setup||setup.threadId!==threadId||!this.options.owner(setup.botId,threadId))refusal("This browser setup request is no longer available.");return {message,setup:{...setup,...serviceQueue('browser').progressFor(setup.requestKey)} as BrowserSetupCardData};}
  read(threadId:string,messageId:string):BrowserSetupCardData {return this.card(threadId,messageId).setup;}
  pendingApprovals(){return serviceQueue('browser').pendingApprovals().filter(item=>item.call.tool==='request_browser_connection');}
  approvalQueue(){return serviceQueue('browser');}
  private patch(threadId:string,messageId:string,patch:Partial<BrowserSetupCardData>){const {setup}=this.card(threadId,messageId);serviceQueue('browser').updateProgress(setup.requestKey,patch);}

  async answer(threadId:string,messageId:string,action:'accept'|'decline'|'continue',profileId?:string,browser?:'chrome'|'edge'|'brave',signal?:AbortSignal) {
    const {setup}=this.card(threadId,messageId);if(setup.resumed)return {resumed:true};
    const record=lookupApproval(threadId,messageId);
    if(!record)refusal('This browser setup request is no longer available.');
    if(record.state==='open')await serviceQueue('browser').answer(record.ref.approvalId,{behavior:action==='decline'?'deny':'allow'});
    if(signal?.aborted)return this.read(threadId,messageId);

    // an older card for a bot that is draft-only now: nothing connects, before the helper starts
    if(action!=='decline'&&this.options.owner(setup.botId,threadId)?.draftOnly)refusal(DRAFT_ONLY_BROWSER_REFUSAL);
    // Expired (a restore) or otherwise closed: never continue an old request.
    if(record.state==='expired'||record.state==='cancelled')refusal("This browser setup request has expired. Ask again.");
    if(this.working.has(setup.requestKey))refusal("Browser setup is already updating.");
    this.working.add(setup.requestKey);
    try {
      if(action==='decline') {if(setup.decision==='accepted'&&!setup.remembered)refusal(browserCopy("browser.server.browser-extension-setup.14"));this.patch(threadId,messageId,{decision:'declined',continueRequested:true,error:undefined});}
      else if(action==='accept') {
        if(setup.decision==='declined')refusal(browserCopy("browser.server.browser-extension-setup.15"));
        if(setup.browserChoice&&browser&&browser!==(setup.browserChoice.browser??'chrome'))refusal(browserCopy("browser.server.browser-extension-setup.16"));
        if(this.options.applyChoice){
          if(!setup.browserChoice)refusal(browserCopy("browser.server.browser-extension-setup.17"));
          const result=await this.options.applyChoice(setup.botId,setup.browserChoice!,threadId);
          this.patch(threadId,messageId,{decision:'accepted',selectedMode:setup.browserChoice!.mode,selectionRevision:result.queued?setup.browserChoice!.baseRevision+1:this.options.owner(setup.botId,threadId)?.selectionRevision,queuedAcceptance:!!result.queued,continueRequested:false,error:undefined});
          if(result.applied)await this.options.enableTools?.(setup.botId,this.options.owner(setup.botId,threadId)?.selectionRevision??0);
          if(result.queued||setup.browserChoice!.mode!=='chrome-extension')return this.card(threadId,messageId).setup;
        }
        const revision=this.options.owner(setup.botId,threadId)?.selectionRevision;
        await this.options.startHelper(browser ?? "chrome");
        // After the await, resolve the durable card again rather than trusting stale owner state.
        this.card(threadId,messageId);await this.options.optIn(setup.botId,undefined,browser ?? "chrome",true,...(revision===undefined?[]:[revision]));
        this.patch(threadId,messageId,{decision:'accepted',continueRequested:false,error:undefined});
      } else {
        if(setup.decision!=='accepted')refusal(browserCopy("browser.server.browser-extension-setup.18"));
        const current=this.options.owner(setup.botId,threadId);
        if(setup.selectionRevision!==undefined&&current?.selectionRevision!==setup.selectionRevision)refusal(browserCopy("browser.server.browser-extension-setup.19"));
        if(setup.selectedMode==='chrome-direct'){
          if(current?.browser===false)refusal(browserCopy("browser.server.browser-extension-setup.20",{value0: current.name}));
          this.patch(threadId,messageId,{continueRequested:true,error:undefined});
        } else {
        const status=this.options.status();const chosen=profileId??setup.profileId??(status.profiles.length===1?status.profiles[0].profileId:undefined);
        if(!chosen||!status.profiles.some(profile=>profile.profileId===chosen)){
          // The remembered profile is gone but another is live (the extension was reinstalled): point the owner at the Browser panel, where they confirm the new one. Never rebound here.
          if(chosen&&!profileId&&status.profiles.length>0)refusal(browserCopy("browser.server.browser-extension-setup.21"));
          refusal(browserCopy("browser.server.browser-extension-setup.22"));
        }
        // Only the newest task counts. One the owner stopped is final: Continue here starts a new one (RES-003), it never asks for a Resume the extension would refuse.
        const newest=status.bindings.filter(binding=>binding.botId===setup.botId&&binding.threadId===threadId&&binding.profileId===chosen).at(-1);
        if(newest?.state==='stopped'){
          if(!newest.bindingId||!this.options.startNewTask)refusal(browserCopy("browser.server.browser-extension-setup.23"));
          try{await this.options.startNewTask!(newest.bindingId!);}catch{refusal(browserCopy("browser.server.browser-extension-setup.24"));}
          if(signal?.aborted)return this.read(threadId,messageId);
        }
        // EXT-RESTART 3.7: a task paused because Chrome or Murage closed says so.
        else if(newest&&newest.state==='paused'&&newest.pausedReason==='connection_lost')refusal(browserCopy("browser.server.browser-extension-setup.25"));
        else if(newest&&newest.state!=='active')refusal(browserCopy("browser.server.browser-extension-setup.26"));
        // Continue confirms the profile only. A browser toggle the owner switched
        // off stays off until the owner turns it back on.
        const owner=this.options.owner(setup.botId,threadId);
        if(owner?.browser===false)refusal(browserCopy("browser.server.browser-extension-setup.27",{value0: owner.name,value1: owner.name}));
        await this.options.optIn(setup.botId,chosen,undefined,false,...(setup.selectionRevision===undefined?[]:[setup.selectionRevision]));
        if(signal?.aborted)return this.read(threadId,messageId);
        this.patch(threadId,messageId,{profileId:chosen,selectionRevision:this.options.owner(setup.botId,threadId)?.selectionRevision,continueRequested:true,error:undefined});
        }
      }
    } finally {this.working.delete(setup.requestKey);}
    void this.drain();return this.card(threadId,messageId).setup;
  }
  /** Called when a turn settles, never on a connection heartbeat alone. */
  async drain():Promise<void>{
    const threads=new Set<string>();for(const owner of [...this.options.store.bots,...this.options.store.groups]){threads.add(owner.threadId);for(const task of owner.tasks??[])threads.add(task.threadId);}
    // Use the durable continuation queue, including answered cards.
    for(const item of serviceQueue('browser').continuations('request_browser_connection')){
      const record=readApproval(item.approvalId);
      if(!record||record.state==='cancelled'||record.state==='expired'||record.state==='superseded')continue;
      const threadId=record.threadId,message=this.options.store.messageById(threadId,record.chatMessageId);
      if(!message||message.card?.orphaned)continue;
      if(!threads.has(threadId))continue;
      // Apply an accepted queued choice as soon as it commits. Resuming the
      // owner's task still requires the separate Continue action below.
      const raw=readBrowserSetupCard(message.card);const setup=raw?{...raw,...serviceQueue('browser').progressFor(raw.requestKey)} as BrowserSetupCardData:null;if(!setup||setup.resumed||(!setup.continueRequested&&!setup.queuedAcceptance)||this.working.has(setup.requestKey))continue;
      const bot=this.options.owner(setup.botId,threadId);if(!bot||bot.busy)continue;
      if(setup.queuedAcceptance){
        if(bot.pendingBrowserChoice||bot.browserRelease)continue;
        if(bot.selectionRevision!==setup.selectionRevision||bot.browserMode!==setup.selectedMode){
          this.patch(threadId,message.id,{queuedAcceptance:false,error:browserCopy("browser.server.browser-extension-setup.28")});continue;
        }
        this.working.add(setup.requestKey);
        // Consume before the async enable so another drain cannot enable twice.
        this.patch(threadId,message.id,{queuedAcceptance:false});
        try{
          await this.options.enableTools?.(setup.botId,setup.selectionRevision!);
          if(setup.selectedMode==='chrome-extension')await this.options.startHelper(setup.browserChoice?.browser??'chrome');
        }catch(error){this.patch(threadId,message.id,{error:error instanceof Error?error.message:String(error)});}
        finally{this.working.delete(setup.requestKey);}
      }
      if(!(serviceQueue('browser').progressFor(setup.requestKey).continueRequested??setup.continueRequested))continue;
      if(setup.decision==='accepted'&&setup.selectionRevision!==undefined&&setup.selectionRevision!==bot.selectionRevision){
        this.patch(threadId,message.id,{continueRequested:false,error:browserCopy("browser.server.browser-extension-setup.29")});continue;
      }
      if(setup.decision==='accepted'&&setup.selectedMode!=='chrome-direct'){
        const status=this.options.status();
        // Only the newest task for this conversation counts: one the owner stopped is final and a newer one replaces it.
        const newest=status.bindings.filter(binding=>binding.botId===setup.botId&&binding.threadId===threadId&&binding.profileId===setup.profileId).at(-1);
        if(!status.profiles.some(profile=>profile.profileId===setup.profileId)||(newest&&newest.state!=='active')){
          this.patch(threadId,message.id,{continueRequested:false,error:browserCopy("browser.server.browser-extension-setup.30")});continue;
        }
      } else if(setup.decision!=='declined'&&setup.decision!=='accepted')continue;
      this.working.add(setup.requestKey);
      // Consume before dispatch: a lost response or process restart never replays the task.
      this.patch(threadId,message.id,{resumed:true,continueRequested:false});
      try{await this.options.continueTask(setup);}catch{this.patch(threadId,message.id,{error:browserCopy("browser.server.browser-extension-setup.31")});}finally{this.working.delete(setup.requestKey);}
    }
  }
}
