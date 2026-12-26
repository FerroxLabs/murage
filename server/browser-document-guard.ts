// Protected-document state lives in a CDP isolated world: page scripts cannot
// reset it. Capture listeners run before page handlers on future documents.
// A guard is installed before every mediated action, including new tabs.
import { NATIVE_DOM_SOURCE } from "./browser-native-dom.ts";
import WebSocket from "ws";
import type { Duplex } from "node:stream";

import { closeSocketQuietly } from "./browser-socket-teardown.ts";
import { browserRefusal } from "./browser-lock.ts";
import { protectedDocumentTargeted } from "./browser-floor-builtin.ts";
import { documentsIn, uploadToPage, type AskedField, type SeenPage, type UploadReply, type UploadRequest } from "./browser-upload.ts";
import { SECRET_CLASSIFIER_SOURCE } from "../shared/browser-secret-classifier.ts";
const WORLD = "murage-protected-document-v1";
// The closed-shadow check reads the whole pierced DOM tree in one CDP message (browser-floor-builtin.ts). An ordinary long article (en.wikipedia.org/wiki/Hobart,
// ~9.7k elements) is 3.7 MB of JSON, so a 2 MB cap closed the socket on it and the failed read locked the page as if it held a secret. The cap stays finite (a
// page cannot make the guard buffer without bound); a tree past it still fails closed.
export const GUARD_MAX_PAYLOAD = 64 * 1024 * 1024;
export const BROWSER_DOCUMENT_GUARD_SOURCE = String.raw`(() => {
  if(globalThis.__murageGuard) return;
  const dom=(${NATIVE_DOM_SOURCE})();
  // A field is private by what it says it is: its type, name, id and autocomplete, its placeholder and title,
  // every label that names it (<label for>, an ancestor <label>, aria-labelledby, aria-label) and, for a
  // revealed password, the fact that it was one. Kept in step with SENSITIVE in browser-extension-engine-read.ts.
  const re=/password|passwd|passcode|secret|api.?key|private.?key|access.?token|auth.?token|refresh.?token|one.?time|otp|verification.?code|recovery|seed.?phrase|mnemonic|cc-|card.?number|card.?no\b|credit.?card|debit.?card|security.?code|cvv|cvc|bank.?account|account.?number|routing|sort.?code|iban|social.?security|ssn/i;
  // Round 8: the shared classifier decides what a secret name is, in the common languages, besides the list above.
  const SC=${SECRET_CLASSIFIER_SOURCE};
  let tainted=false, armed=false, dirty=true, cached=false, hasShadow=false, observing=false, listening=false, observer=null, lease=null;
  // A guard is held only while it is leased. Disabled, expired or disposed it keeps no listener and no observer; the verdict is
  // then read from the document each time. The lease is renewed by every enable(true) (each mediated action calls it).
  const LEASE_MS=120000;
  const wasPassword=new WeakSet();
  const clip=n=>String((n&&dom.text(n))||'').slice(0,300);
  const nameOf=e=>{
    const parts=[dom.controlType(e),dom.attr(e,'name'),dom.attr(e,'id'),dom.attr(e,'autocomplete'),dom.attr(e,'aria-label'),dom.attr(e,'placeholder'),dom.attr(e,'title')];
    try{for(const l of dom.labels(e))parts.push(clip(l));}catch{}
    try{const by=dom.attr(e,'aria-labelledby');if(by){const root=dom.root(e);for(const id of by.split(/\s+/)){const n=dom.byId(root&&dom.kind(root)===11?root:document,id);if(n)parts.push(clip(n));}}}catch{}
    try{const l=dom.closest(e,'label');if(l)parts.push(clip(l));}catch{}
    return parts.join(' ');
  };
  const masked=e=>{try{const v=getComputedStyle(e).webkitTextSecurity;return !!v&&v!=='none';}catch{return false;}};
  const editable=e=>dom.tag(e).toUpperCase()==='INPUT'||dom.tag(e).toUpperCase()==='TEXTAREA'||dom.attr(e,'contenteditable')!==null||dom.attr(e,'role')==='textbox';
  // A composed event path ends with Window, which is not a Node receiver.
  const sensitive=e=>!!e&&e!==globalThis&&dom.kind(e)===1&&editable(e)&&(dom.controlType(e)==='password'||wasPassword.has(e)||(re.test(nameOf(e))||SC.secretName(nameOf(e)))||masked(e));
  // Targeted queries in this isolated world: the fields, then open shadow roots and same-origin frames.
  // Nothing about the page crosses to the extension; only the verdict does.
  const scan=(root,depth)=>{
    // A traversal that cannot finish is not a clean page: too deep is a stop.
    if(depth>8)return true;
    for(const e of dom.query(root,'input,textarea,[contenteditable],[role="textbox"]')){if(dom.controlType(e)==='password')wasPassword.add(e);if(sensitive(e))return true;}
    for(const e of dom.query(root,'*')){
      if(dom.shadow(e)){hasShadow=true;if(scan(dom.shadow(e),depth+1))return true;}
      if(dom.tag(e).toUpperCase()==='IFRAME'||dom.tag(e).toUpperCase()==='FRAME'){hasShadow=true;try{const d=e.contentDocument;if(d&&scan(d,depth+1))return true;}catch{}}
    }
    return false;
  };
  // The observer sees the document only: open shadow roots and frames change unseen, so a page that has them is looked at every time.
  // Custom elements whose shadow root this world cannot read (a closed root looks exactly like none). collect returns the elements (up to 257),
  // otherwise only a count. The executor asks the browser's own tree about each one; nothing about the page crosses to the extension here.
  const suspects=collect=>{const out=[];let n=0;const walk=(root,depth)=>{if(depth>8){n+=1000000;return;}
    for(const e of dom.query(root,'*')){
      if(dom.shadow(e))walk(dom.shadow(e),depth+1);else if(dom.tag(e).indexOf('-')>0){n++;if(out.length<257)out.push(e);}
      if(dom.tag(e).toUpperCase()==='IFRAME'||dom.tag(e).toUpperCase()==='FRAME'){try{const d=e.contentDocument;if(d)walk(d,depth+1);}catch{}}
    }};walk(document,0);dom.assertComplete();return collect?out:n;};
  const state=()=>{if(tainted)return true;if(dirty||!observing||hasShadow){try{cached=scan(document,0);dom.assertComplete();}catch{cached=true;}dirty=false;}return cached;};
  const TYPES=['beforeinput','input','change','keydown','click','pointerdown','mousedown','submit'];
  const onEvent=e=>{
    if(hasShadow)dirty=true;
    let blocks=true;try{blocks=state()||e.composedPath().some(sensitive);dom.assertComplete();}catch{blocks=true;}
    if(blocks) { tainted=true; if(armed){e.preventDefault(); e.stopImmediatePropagation();} }
  };
  const watch=()=>{
    if(!observer){
      try{
        observer=new MutationObserver(records=>{dirty=true;for(const r of records)if(r.type==='attributes'&&r.attributeName==='type'&&r.oldValue==='password'&&r.target)wasPassword.add(r.target);});
        observer.observe(document,{subtree:true,childList:true,attributes:true,attributeOldValue:true,characterData:true});
        observing=true;
      }catch{observer=null;observing=false;}
    }
    if(!listening){for(const type of TYPES)document.addEventListener(type,onEvent,true);listening=true;}
    dirty=true;
  };
  // Dispose: remember which fields were passwords (the observer that tracked that is going away), then drop every listener and observer.
  const dispose=()=>{
    if(lease!==null){clearTimeout(lease);lease=null;}
    armed=false;
    if(listening||observer){try{scan(document,0);}catch{}}
    if(listening){for(const type of TYPES)document.removeEventListener(type,onEvent,true);listening=false;}
    if(observer){try{observer.disconnect();}catch{}observer=null;}
    observing=false;dirty=true;
  };
  const arm=ms=>{
    armed=true;watch();
    if(lease!==null)clearTimeout(lease);
    lease=setTimeout(dispose,Number.isFinite(ms)&&ms>0?ms:LEASE_MS);
  };
  state.enable=(value,ms)=>{if(value)arm(ms);else dispose();};
  state.arm=arm;state.dispose=dispose;
  state.suspects=()=>suspects(false);state.suspectList=()=>suspects(true); Object.defineProperty(globalThis,'__murageGuard',{value:state});
})()`;

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
export class BrowserDocumentGuard {
  private socket?: WebSocket;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private sessions = new Map<string, string>();
  private opening?: Promise<void>;
  private command: (args: string[]) => Promise<unknown>;
  private connectTimeoutMs: number;
  /** Cloud home only: opens the socket over the launcher relay instead of a TCP dial. */
  private connection?: () => Duplex;
  /** `connectTimeoutMs`: an attached owner's Chrome asks them to Allow this
   * connection, which takes a person, not 5 seconds (0.1.60 Linux D12). */
  private endpoint?: string;
  /** `endpoint`: a fixed loopback CDP address to use instead of asking the engine (the owner's Chrome, through Murage's one connection). */
  /** `scope`: the only pages to check ("Use my Chrome": the bot's own tabs, the only ones its engine can see). Without it, every page. */
  private scope?: () => { targets: ReadonlySet<string>; closed: number };
  /** BRLOCK19: out-of-process frames (a cross-site iframe is its own Chrome target). Page.getFrameTree never lists one, so the lock
   * asks Chrome for the page's child targets instead: Target.setAutoAttach (flatten) on the page's session reports each one as
   * Target.attachedToTarget. A page with any such frame is locked, and so is a page whose answer cannot be had in time (never
   * clear on doubt). `frameOwner` maps a frame's session to the page session it hangs from, so a frame inside a frame counts for the page. */
  private oopifTimeoutMs: number;
  private autoAttached = new Set<string>();
  private frameOwner = new Map<string, { page: string; target: string }>();
  private frameCount = new Map<string, number>();
  private frameUnsure = new Set<string>();
  /** How many bot tabs had closed when this check last looked. */
  private closedSeen = 0;
  constructor(command: (args: string[]) => Promise<unknown>, options: { connectTimeoutMs?: number; connection?: () => Duplex; endpoint?: string; scope?: () => { targets: ReadonlySet<string>; closed: number }; oopifTimeoutMs?: number; permit?: () => boolean } = {}) { this.permit = options.permit; this.oopifTimeoutMs = options.oopifTimeoutMs ?? 2000; this.scope = options.scope; this.command = command; this.connection = options.connection; this.connectTimeoutMs = options.connectTimeoutMs ?? 5000; this.endpoint = options.endpoint; }
  /** F32 ladder: the live grant for a guard connected to the owner's Chrome (see NativeBrowserOptions.permit). Read in the same tick as
   * the connection is opened and as every message is written; once it answers false nothing more goes to that Chrome. */
  private readonly permit?: () => boolean;
  private permitted() { if (this.permit && !this.permit()) throw browserRefusal("browser_not_authorized"); }
  private fail() {
    for(const p of this.pending.values()) {clearTimeout(p.timer);p.reject(new Error("Browser document guard disconnected"));}
    this.pending.clear();this.sessions.clear();this.autoAttached.clear();this.frameOwner.clear();this.frameCount.clear();this.frameUnsure.clear();this.fileSessions.clear();this.asked=undefined;this.socket=undefined;this.opening=undefined;
  }
  private async open() {
    if(this.socket?.readyState===WebSocket.OPEN)return;
    if(this.opening)return this.opening;
    this.opening=(async()=>{
      const value=this.endpoint??await this.command(["get","cdp-url"]) as any;
      const endpoint=typeof value==="string"?value:value?.cdpUrl??value?.cdp_url??value?.url;
      const url=new URL(endpoint);
      if(url.protocol!=="ws:"||!["127.0.0.1","localhost","[::1]"].includes(url.hostname))throw new Error("Browser guard requires a local CDP endpoint");
      this.permitted();
      const socket=new WebSocket(url,{maxPayload:GUARD_MAX_PAYLOAD,handshakeTimeout:this.connectTimeoutMs,...(this.connection?{createConnection:this.connection as never}:{})});this.socket=socket;
      socket.on("message",raw=>{
        try {const message=JSON.parse(raw.toString());
          if(message.id===undefined&&message.method==="Target.attachedToTarget"){this.frameAttached(message.sessionId,message.params);return;}
          if(message.id===undefined&&message.method==="Target.detachedFromTarget"){this.frameDetached(message.params?.sessionId);return;}
          if(message.id===undefined&&message.method==="Page.javascriptDialogOpening"&&typeof message.sessionId==="string"){this.answerDialog(message.params?.type,message.sessionId);return;}
          if(message.id===undefined&&message.method==="Page.fileChooserOpened"&&typeof message.sessionId==="string"&&Number.isSafeInteger(message.params?.backendNodeId)){this.asked={session:message.sessionId,frameId:String(message.params.frameId),backendNodeId:message.params.backendNodeId};this.pickerHeld=true;return;}
          const p=this.pending.get(message.id);if(!p)return;this.pending.delete(message.id);clearTimeout(p.timer);if(message.error)p.reject(new Error("Browser document guard command refused",{cause:message.error.message}));else p.resolve(message.result);}
        catch{socket.terminate();}
      });
      socket.on("close",()=>this.fail());
      socket.on("error",()=>this.fail());
      await new Promise<void>((resolve,reject)=>{socket.once("open",resolve);socket.once("error",()=>reject(new Error("Browser guard unavailable")));});
    })();
    try {await this.opening;} catch(error){this.opening=undefined;throw error;}
  }
  /** While a bot's tool call is in flight, a JavaScript dialog the page opens is answered here: the call (a click that opened an alert)
   * cannot finish until it is, and the engine serves one command at a time. An alert or a beforeunload is accepted; a confirm or a prompt
   * is dismissed, so the bot never agrees to something on the owner's behalf. Off between calls, so a dialog the owner meets while
   * driving the page is theirs. */
  private answeringDialogs=false;
  answerDialogs(active:boolean){this.answeringDialogs=active;}
  private answerDialog(type:unknown,sessionId:string){
    if(!this.answeringDialogs)return;
    const accept=type==="alert"||type==="beforeunload";
    // A second answerer (the engine's own, on systems where it works) makes this fail with "no dialog showing": nothing to report.
    void this.send("Page.handleJavaScriptDialog",{accept},sessionId).catch(()=>{});
  }
  private send(method:string,params:Record<string,unknown>={},sessionId?:string,timeoutMs=5000):Promise<any>{
    if(this.socket?.readyState!==WebSocket.OPEN)return Promise.reject(new Error("Browser guard disconnected"));
    try{this.permitted();}catch(error){return Promise.reject(error);}
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error("Browser guard timed out"));},timeoutMs);
      this.pending.set(id,{resolve,reject,timer});this.socket!.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));
    });
  }
  private frameAttached(parent:unknown,params:any){
    const info=params?.targetInfo;
    if(info?.type!=="iframe"||typeof params?.sessionId!=="string"||typeof parent!=="string")return;
    const page=this.frameOwner.get(parent)?.page??parent;
    const child=params.sessionId as string;
    if(!this.frameOwner.has(child)){this.frameOwner.set(child,{page,target:String(info.targetId)});this.frameCount.set(page,(this.frameCount.get(page)??0)+1);}
    // A frame inside this frame is reported on its own session, so ask there too; no answer means the page cannot be called clear.
    this.send("Target.setAutoAttach",{autoAttach:true,waitForDebuggerOnStart:false,flatten:true},child,this.oopifTimeoutMs).catch(()=>{this.frameUnsure.add(page);});
  }
  private frameDetached(child:unknown){
    if(typeof child!=="string")return;
    for(const [target,session] of this.fileSessions)if(session===child)this.fileSessions.delete(target);
    const owner=this.frameOwner.get(child);if(!owner)return;
    this.frameOwner.delete(child);
    const left=(this.frameCount.get(owner.page)??1)-1;
    if(left>0)this.frameCount.set(owner.page,left);else this.frameCount.delete(owner.page);
  }
  /** Is a frame of this page out of process, or unknowable? Locked either way. */
  private async outOfProcessFrame(pageSession:string):Promise<boolean>{
    if(!this.autoAttached.has(pageSession)){
      try{await this.send("Target.setAutoAttach",{autoAttach:true,waitForDebuggerOnStart:false,flatten:true},pageSession,this.oopifTimeoutMs);this.autoAttached.add(pageSession);}
      catch{return true;}
    }
    // Chrome reports the frames it already has before it answers; one more round trip makes sure those events are in.
    try{await this.send("Target.getTargets",{},undefined,this.oopifTimeoutMs);}catch{return true;}
    const frames=(this.frameCount.get(pageSession)??0)>0;
    // Doubt is not sticky: a successful look that finds no frame left (the child whose own look failed is gone) clears it.
    if(!frames)this.frameUnsure.delete(pageSession);
    return frames||this.frameUnsure.has(pageSession);
  }
  /** The bot's pages as Chrome lists them (id and address), for the server only: never sent to the bot. The tabs a bot is
   * kept off (a protected page left to the owner) are recorded from this, and dropped once Chrome no longer lists them. */
  async pages():Promise<{id:string;url:string}[]>{
    await this.open();
    const targets=await this.send("Target.getTargets");
    let pages=(targets.targetInfos as any[]).filter(t=>t.type==="page");
    if(this.scope){const {targets:mine}=this.scope();pages=pages.filter(t=>mine.has(t.targetId));}
    return pages.map(t=>({id:String(t.targetId),url:String(t.url??"")}));
  }
  /** `skip`: tabs left to the owner (protected). They are never attached to, looked at or read here; the bot's other tabs are
   * checked as before, and with none left the check fails closed. */
  async protected(armed=true,skip:ReadonlySet<string>=new Set()):Promise<boolean>{
    await this.open();
    const targets=await this.send("Target.getTargets");
    let pages=(targets.targetInfos as any[]).filter(t=>t.type==="page");
    if(this.scope){
      // The owner's own tabs are out of the engine's sight (user-chrome-proxy.ts), so only the bot's tabs are checked.
      const {targets:mine,closed}=this.scope();
      // A bot tab closed since the last look, or one Chrome no longer lists, may hold what this step read: refuse once.
      const listed=new Set(pages.map(t=>t.targetId));
      if(closed!==this.closedSeen){this.closedSeen=closed;throw new Error("Browser document inventory unavailable");}
      if([...mine].some(id=>!listed.has(id)))throw new Error("Browser document inventory unavailable");
      pages=pages.filter(t=>mine.has(t.targetId));
      // No bot tab yet, and none closed: no page has been opened or read, so nothing is protected.
      if(!pages.length)return false;
    }
    if(skip.size){pages=pages.filter(t=>!skip.has(t.targetId));if(!pages.length)throw new Error("Browser document inventory unavailable");}
    if(!pages.length||pages.length>20)throw new Error("Browser document inventory unavailable");
    let protectedDocument=false;
    for(const page of pages){
      let session=this.sessions.get(page.targetId);
      if(!session){
        const attached=await this.send("Target.attachToTarget",{targetId:page.targetId,flatten:true});session=attached.sessionId;
        await this.send("Page.enable",{},session);
        await this.send("Page.addScriptToEvaluateOnNewDocument",{source:BROWSER_DOCUMENT_GUARD_SOURCE,worldName:WORLD,runImmediately:true},session);
        this.sessions.set(page.targetId,session!);
      }
      if(await this.outOfProcessFrame(session!))protectedDocument=true;
      await this.send("DOM.enable",{},session);
      // L11a: a targeted question in the isolated world (closed shadow roots included), never a dump of the DOM.
      if(await protectedDocumentTargeted((method,params={})=>this.send(method,params,session),BROWSER_DOCUMENT_GUARD_SOURCE,WORLD,armed))protectedDocument=true;
      // The look above awaits the browser: an iframe that attached meanwhile is in frameCount now, and the earlier answer is stale.
      if((this.frameCount.get(session!)??0)>0||this.frameUnsure.has(session!))protectedDocument=true;
    }
    return protectedDocument;
  }
  /** File fields (browser-upload.ts): a session per bot page that carries no guard script, so No limits (where no page check runs) has it too. */
  private fileSessions=new Map<string,string>();
  private asked?:AskedField;
  private pickerHeld=false;
  private async fileSessionOf(targetId:string):Promise<string>{
    let session=this.fileSessions.get(targetId);
    if(!session){
      if(!(await this.pages()).some(page=>page.id===targetId))throw new Error("Browser document inventory unavailable");
      session=(await this.send("Target.attachToTarget",{targetId,flatten:true})).sessionId as string;
      await this.send("Page.enable",{},session);
      this.fileSessions.set(targetId,session);
    }
    return session;
  }
  /** The sessions of a page's out-of-process frames. */
  private async framesOf(page:string):Promise<string[]>{
    await this.outOfProcessFrame(page);
    return [...this.frameOwner].filter(([,owner])=>owner.page===page).map(([child])=>child);
  }
  /** While the bot clicks on its page `targetId`, a page that asks for a file opens no system picker: its field is remembered for the
   * upload. The returned function ends it (the owner's own click then works as ever) and says whether a picker was held back. */
  async holdPicker(targetId:string):Promise<()=>Promise<boolean>>{
    await this.open();
    const page=await this.fileSessionOf(targetId);
    this.pickerHeld=false;this.asked=undefined;
    const sessions=[page,...await this.framesOf(page)];
    const release=async()=>{
      for(const session of sessions)await this.send("Page.setInterceptFileChooserDialog",{enabled:false},session).catch(async()=>{
        // A frame that left has nothing to end. On the page itself it must not stay on: letting go of the session ends it.
        if(session!==page)return;
        this.fileSessions.delete(targetId);await this.send("Target.detachFromTarget",{sessionId:page}).catch(()=>{});
      });
      return this.pickerHeld;
    };
    try{
      for(const session of sessions){
        if(session!==page)await this.send("Page.enable",{},session);
        await this.send("Page.setInterceptFileChooserDialog",{enabled:true},session);
      }
    }catch(error){await release();throw error;}
    return release;
  }
  /** The documents the bot's page `targetId` holds now, for the upload that may follow (browser-upload.ts SeenPage). */
  async seen(targetId:string):Promise<SeenPage>{
    await this.open();
    const page=await this.fileSessionOf(targetId);
    return {target:targetId,documents:await documentsIn((method,params,session)=>this.send(method,params,session),[page,...await this.framesOf(page)])};
  }
  /** Files onto one field of the bot's page `targetId`. `step`: the calling step's own authorization, read at every send. */
  async upload(targetId:string,request:UploadRequest,step:()=>boolean):Promise<UploadReply>{
    await this.open();
    const send=(method:string,params:Record<string,unknown>={},session?:string,timeoutMs?:number):Promise<any>=>step()?this.send(method,params,session,timeoutMs):Promise.reject(browserRefusal("browser_not_authorized"));
    const page=await this.fileSessionOf(targetId);
    const reply=await uploadToPage(send,targetId,[page,...await this.framesOf(page)],request,this.asked);
    if(!reply.isError)this.asked=undefined;
    return reply;
  }
  // Same defect as the relay's `resetStream`, and the same fix. This guard
  // opens with a 5s handshakeTimeout, so "closed before connected" is a state
  // it reaches by design rather than by accident.
  /** Open the guard's own connection now (the owner's Chrome asks to Allow it). */
  warm():Promise<void>{return this.open();}
  close(){closeSocketQuietly(this.socket);this.fail();}
  /** Release the connection and every session this guard holds; the next protected() call opens afresh (re-arm). */
  dispose(){this.close();}
}
