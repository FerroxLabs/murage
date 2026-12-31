// Proof-index producer owner: decision lane; continuation consumer owner: skills/decision build lane.
import { trackProducerQueue } from '../decision/producer-bindings.ts';
// Service producers share the queue protocol, never decision authority. Only
// decision/index.ts can register a call, allocate a ref or authorize execution.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomic } from '../atomic.ts';
import { OpenForgets, forgetHeldDelivery, forgetReaches, forgetRow, forgetStaged, trackForgetQueue } from '../forget-queues.ts';
import { DATA_DIR } from '../config.ts';
import {
  openRequest, decide, executeService, executeServiceSync, presentApprovalSync, answerApprovalSync, attachQueue, presentApproval, readApproval, answerApproval, settle,
  type ExecutionClaim, type ServiceId, type ServiceCall, type ServiceApprovalAction,
  type ApprovalRef, type ApprovalView, type ApprovalAnswer, type RequestHandle,
  type Outcome, type PendingQueueApproval, type QueueRenewal, type QueueCancellationReason,
  type BaseVerdictFn, type ServiceExecution, type TurnIdentity,
} from '../decision/index.ts';
import type { RequestAnswerOptions, RequestDelivery } from '../contracts.ts';
import type { AutoVerdict } from '../auto-approve.ts';

export interface ServiceAuthority { readonly claim: ExecutionClaim; readonly proof: unknown; readonly identity?: TurnIdentity }
export type ServiceAuthorityReader = (threadId: string, botId: string) => ServiceAuthority | undefined;
export interface ProducerRequest {
  authority: ServiceAuthority | undefined; ref?: string; epoch?: string;
  tool: string; input: unknown; action: ServiceApprovalAction; view: ApprovalView; base: AutoVerdict;
}
export interface OpenProducerRequest {
  readonly handle: RequestHandle; readonly outcome: Outcome;
  readonly item: Omit<PendingQueueApproval, 'approvalId'>; readonly base: AutoVerdict; readonly baseBranch: boolean;
}
type QueueEntry = { forgetMasked?: true; forgetHeld?: true; progress?:Record<string,unknown>; item: PendingQueueApproval; base: AutoVerdict; state: 'waiting' | 'pending' | 'accepted' | 'failed' | 'cancelled'; answerId?: string; answer?: ApprovalAnswer };
type Accept = (item: PendingQueueApproval, answer: ApprovalAnswer) => void | Promise<void>;
const MAX_QUEUE_BYTES = 1024 * 1024;
function copy<T>(value: T): T {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || Buffer.byteLength(serialized) > MAX_QUEUE_BYTES) throw new Error('approval-queue-capacity');
  return JSON.parse(serialized) as T;
}
function frozen<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) frozen(child); Object.freeze(value); }
  return value;
}
const same = (a: unknown, b: unknown): boolean => isDeepStrictEqual(a,b);
export const producerBase = (ask: boolean): AutoVerdict => ({approve: ask ? null : 'existing permission', source: ask ? 'no-grant' : 'always-allow'});
/** Durable metadata is a source reference, never a saved claim or an actor.
 * S4 binds these methods on the actual producer instance into QueueRecoverySource
 * and supplies reopen via its verifier. A missing live/recovery delivery rejects.
 */
export class MemoryApprovalQueue {
  readonly kind: ServiceId;
  private readonly file: string;
  private entries = new Map<string, QueueEntry>();
  private readonly openForgets = new OpenForgets();
  private byProof = new Map<string,number>();
  private accepts = new Map<string, Accept>();
  private toolAccepts=new Map<string,Accept>();
  private toolAcceptsNow=new Map<string,(item:PendingQueueApproval,answer:ApprovalAnswer)=>void>();
  private acceptsNow = new Map<string, (item:PendingQueueApproval,answer:ApprovalAnswer)=>void>();
  private flights = new Map<string, Promise<RequestDelivery>>();
  private syncFlights = new Set<string>();
  private readonly recoveredAccept?: Accept;
  private readonly recoveredAcceptNow?: (item:PendingQueueApproval,answer:ApprovalAnswer)=>void;
  constructor(kind: ServiceId, file = join(DATA_DIR, 'decision-queues', `${kind}.json`), recoveredAccept?: Accept, recoveredAcceptNow?: (item:PendingQueueApproval,answer:ApprovalAnswer)=>void) {
    this.kind = kind; this.file = file; this.recoveredAccept = recoveredAccept; this.recoveredAcceptNow = recoveredAcceptNow;
    try {
      const text = readFileSync(file, 'utf8');
      if (Buffer.byteLength(text) > MAX_QUEUE_BYTES) throw new Error('approval-queue-capacity');
      const parsed = JSON.parse(text);
      if (parsed.version !== 1 || !Array.isArray(parsed.entries) || parsed.entries.length > 1280) throw new Error('approval-queue-format');
      for (const entry of parsed.entries as QueueEntry[]) {
        const item = entry?.item;
        if (!item || item.kind !== kind || !item.approvalId || !item.ref || !item.epoch || !item.call?.approval || item.call.approval.queueRef !== item.ref || item.call.approval.epoch !== item.epoch || !['waiting','pending','accepted','failed','cancelled'].includes(entry.state)) throw new Error('approval-queue-format');
        if (this.entries.has(item.ref)) throw new Error('approval-queue-conflict');
        this.entries.set(item.ref, entry);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.indexProofs();trackProducerQueue(this);trackForgetQueue(this.file,this);
  }
  private indexProofs():void {this.byProof.clear();for(const entry of this.entries.values())if(!['accepted','cancelled'].includes(entry.state)){const key=JSON.stringify(entry.item.proof)??'';this.byProof.set(key,(this.byProof.get(key)??0)+1);}}
  hasPendingProof(proof:unknown):boolean {return (this.byProof.get(JSON.stringify(proof)??'')??0)>0;}
  private commit(next: Map<string, QueueEntry>): void {
    const waiting = [...next.values()].filter(entry=>entry.state!=='accepted'&&entry.state!=='cancelled');
    if (waiting.length > 256) throw new Error('approval-queue-capacity');
    const terminal = [...next.values()].filter(entry=>entry.state==='accepted'||entry.state==='cancelled').slice(-1024);
    const entries = [...terminal, ...waiting];
    const serialized = JSON.stringify({version:1, entries});
    if (Buffer.byteLength(serialized) > MAX_QUEUE_BYTES) throw new Error('approval-queue-capacity');
    mkdirSync(dirname(this.file), {recursive:true,mode:0o700});
    writeFileAtomic(this.file, serialized, {mode:0o600,syncDir:true});
    this.entries = new Map(entries.map(entry=>[entry.item.ref,entry]));
    this.indexProofs();
  }
  private replace(entry: QueueEntry): void { const next = new Map(this.entries); next.set(entry.item.ref,entry); this.commit(next); }
  private exact(item: PendingQueueApproval): QueueEntry {
    const entry = this.entries.get(item.ref);
    if (!entry || !same(entry.item,item)) throw new Error('approval-queue-conflict');
    return entry;
  }
  open(input: ProducerRequest): OpenProducerRequest {
    if (!input.authority) throw new Error('MEMORY_EXECUTION_CLAIM_REQUIRED');
    const ref = input.ref ?? randomUUID(), prior=this.entries.get(ref);
    if(prior && (!same(prior.item.call.input,input.input) || prior.item.call.tool!==input.tool || !same(prior.item.call.approval.action,input.action)))throw new Error('approval-queue-conflict');
    const epoch = input.epoch ?? prior?.item.epoch ?? randomUUID();
    const call = frozen(copy({tool:input.tool,input:input.input,approval:{queueRef:ref,epoch,action:input.action}}));
    const handle = openRequest({kind:'service',service:this.kind,claim:input.authority.claim,call});
    const base = frozen(copy(input.base));
    let baseBranch=false;
    const outcome = decide(handle,()=>{baseBranch=true;return base;});
    const item=frozen(copy({kind:this.kind,ref,epoch,call,view:input.view,proof:prior?.item.proof ?? input.authority.proof}));
    if(!prior&&(outcome.kind==='card'||outcome.kind==='question'))this.openForgets.note(item);
    return {handle,outcome,base,baseBranch,item};
  }
  /** The card request is not presented after all (memory/authority.ts saveGroundedMemory): its Forgets are no longer tracked. */
  drop(request: OpenProducerRequest): void { this.openForgets.take(request.item.ref); }
  execute<T>(request: OpenProducerRequest, operation: (call: ServiceCall)=>Promise<T>): Promise<ServiceExecution<T>> {
    if (request.outcome.kind !== 'run') return Promise.resolve(request.outcome);
    return executeService(request.handle, operation);
  }
  /** This Forget's rewrite of this queue (forget-queues.ts): every row's words masked, a changed call held. Rewrites the changed open cards (rewriteCards) before its own write. */
  forgetWords(words: readonly string[], botId: string | null, left: () => void, rewriteCards: (approvalIds: string[]) => void): void {
    this.openForgets.forget(words, botId);
    const next = new Map<string, QueueEntry>(), opened: string[] = []; let changed = false;
    for (const [ref, entry] of this.entries) {
      const open = entry.state !== 'accepted' && entry.state !== 'cancelled';
      const flying = this.flights.has(ref) || this.syncFlights.has(ref) || entry.state === 'pending';
      const reached = !flying && forgetReaches(entry.item, botId), masked = reached ? forgetRow(entry, words, open, left) : undefined;
      next.set(ref, masked ? {...masked, item:frozen(masked.item)} : entry);
      if (masked) changed = true;
      // every open card this Forget reaches, also one an earlier Forget masked whose card rewrite was rolled back after this file was
      // written (round 7 Opus): its row is masked already, so only the card is left to rewrite
      if (reached && open && (masked || entry.forgetMasked)) opened.push(entry.item.approvalId);
    }
    // the shown cards first: a card rewrite that fails throws before this queue changes, so no held row outlives a card that still
    // shows the words, also across a restart (round 6 Astra pass 1)
    rewriteCards(opened);
    if (changed) this.commit(next);
  }
  stage(request:OpenProducerRequest,ref:ApprovalRef):PendingQueueApproval {
    const item=frozen(copy({...request.item,approvalId:ref.approvalId}));
    const prior=this.entries.get(item.ref), forgot=this.openForgets.take(item.ref);
    // A Forget rewrote this queued card before it was presented: present its rewritten row, never the request's old words.
    if(prior?.forgetMasked&&prior.item.approvalId===item.approvalId&&prior.item.epoch===item.epoch)return frozen(copy(prior.item));
    if(prior&&!same(prior.item,item))throw new Error('approval-queue-conflict');
    // a Forget since the open (no row then): the row is written masked and held, never with the words (round 11, probe L)
    if(!prior){const entry:QueueEntry={item,base:request.base,state:'waiting'},staged=forgetStaged(entry,forgot);this.replace(staged===entry?entry:{...staged,item:frozen(staged.item)});return this.entries.get(item.ref)!.item;}
    return item;
  }
  async present(request: OpenProducerRequest, ref: ApprovalRef, accept?: Accept, acceptNow?: (item:PendingQueueApproval,answer:ApprovalAnswer)=>void): Promise<PendingQueueApproval> {
    const item=this.stage(request,ref); // queue FIRST, fsynced
    if (accept) this.accepts.set(item.ref,accept);
    if (acceptNow) this.acceptsNow.set(item.ref,acceptNow);
    attachQueue(ref,{kind:this.kind,ref:item.ref,call:request.item.call}); // the call the engine registered; a held row is the Forget's rewrite
    await presentApproval(ref,item.view); // S1 commits record + row together
    return item;
  }
  executeNow<T>(request:OpenProducerRequest,operation:(call:ServiceCall)=>T):ServiceExecution<T> {
    if(request.outcome.kind!=='run')return request.outcome;
    return executeServiceSync(request.handle,operation);
  }
  presentNow(request:OpenProducerRequest,ref:ApprovalRef,accept?:(item:PendingQueueApproval,answer:ApprovalAnswer)=>void):PendingQueueApproval {
    const item=this.stage(request,ref);
    if(accept){this.accepts.set(item.ref,accept);this.acceptsNow.set(item.ref,accept);}
    attachQueue(ref,{kind:this.kind,ref:item.ref,call:request.item.call});presentApprovalSync(ref,item.view);
    return item;
  }
  respondNow(item:PendingQueueApproval,answer:ApprovalAnswer,options:Readonly<RequestAnswerOptions>):RequestDelivery {
    if(answer.behavior==='allow'&&this.entries.get(item.ref)?.forgetHeld)return forgetHeldDelivery();
    const entry=this.exact(item);
    if(!options.answerId||entry.state==='cancelled'||this.flights.has(item.ref)||this.syncFlights.has(item.ref)||entry.answerId&&(entry.answerId!==options.answerId||!same(entry.answer,answer)))return {state:'failed'};
    if(entry.state==='accepted')return {state:'already'};
    const accept=this.acceptsNow.get(item.ref)??this.toolAcceptsNow.get(item.call.tool)??this.toolAcceptsNow.get(String(item.call.approval.action.tool))??this.recoveredAcceptNow;
    if(!accept)return {state:'failed'};
    this.replace({...entry,state:'pending',answerId:options.answerId,answer:copy(answer)});
    this.syncFlights.add(item.ref);
    try{accept(item,answer);this.replace({...this.exact(item),state:'accepted'});this.accepts.delete(item.ref);this.acceptsNow.delete(item.ref);return {state:'accepted'};}
    catch{this.replace({...this.exact(item),state:'failed'});return {state:'failed'};}
    finally{this.syncFlights.delete(item.ref);}
  }
  answerNow(approvalId:string,answer:ApprovalAnswer):RequestDelivery {
    const record=readApproval(approvalId);
    if(!record||record.queue?.kind!==this.kind||!this.entries.has(record.queue.ref))return {state:'failed'};
    const entry=this.entries.get(record.queue.ref)!;
    if(entry.item.approvalId!==approvalId||entry.item.epoch!==record.queue.epoch)return {state:'failed'};
    return answerApprovalSync(record.ref,answer);
  }
  bindAcceptance(tool: string, accept: Accept): () => void {
    this.toolAccepts.set(tool, accept);
    return () => { if (this.toolAccepts.get(tool) === accept) this.toolAccepts.delete(tool); };
  }
  registerDelivery(tool:string,accept:Accept,acceptNow?:(item:PendingQueueApproval,answer:ApprovalAnswer)=>void):void {
    this.toolAccepts.set(tool,accept);if(acceptNow)this.toolAcceptsNow.set(tool,acceptNow);
  }
  progressFor(ref:string):Readonly<Record<string,unknown>> {return frozen(copy(this.entries.get(ref)?.progress??{}));}
  updateProgress(ref:string,patch:Record<string,unknown>):void {
    const entry=this.entries.get(ref);if(!entry)throw new Error('approval-queue-conflict');
    this.replace({...entry,progress:copy({...entry.progress,...patch})});
  }
  pendingApprovals(): readonly PendingQueueApproval[] {
    return frozen(copy([...this.entries.values()].filter(entry=>!['accepted','cancelled'].includes(entry.state)).map(entry=>entry.item)));
  }
  readonly base: BaseVerdictFn = registration => {
    if (registration.source.kind !== 'service' || registration.source.service !== this.kind) throw new Error('approval-queue-conflict');
    const entry = this.entries.get(registration.source.call.approval?.queueRef ?? '');
    if (!entry || !same(entry.item.call,registration.source.call)) throw new Error('approval-queue-conflict');
    return frozen(copy(entry.base));
  };
  respond(item: PendingQueueApproval, answer: ApprovalAnswer, options: Readonly<RequestAnswerOptions>): Promise<RequestDelivery> {
    if (answer.behavior === 'allow' && this.entries.get(item.ref)?.forgetHeld) return Promise.resolve(forgetHeldDelivery());
    const entry = this.exact(item);
    if(this.syncFlights.has(item.ref))return Promise.resolve({state:'failed'});
    if (!options.answerId || entry.state==='cancelled' || entry.answerId && (entry.answerId!==options.answerId || !same(entry.answer,answer))) return Promise.resolve({state:'failed'});
    if (entry.state==='accepted') return Promise.resolve({state:'already'});
    const flying = this.flights.get(item.ref); if (flying) return flying;
    const accept = this.accepts.get(item.ref) ?? this.toolAccepts.get(item.call.tool) ?? this.toolAccepts.get(String(item.call.approval.action.tool)) ?? this.recoveredAccept;
    if (!accept) return Promise.resolve({state:'failed'});
    this.replace({...entry,state:'pending',answerId:options.answerId,answer:copy(answer)});
    // Invoke in the same tick after durable pending, but keep the join promise
    // installed before any asynchronous delivery/acknowledgement can complete.
    let complete!: (delivery: RequestDelivery)=>void;
    const done = new Promise<RequestDelivery>(resolve=>{complete=resolve;}); this.flights.set(item.ref,done);
    void (async()=>{
      try { await accept(item,answer); this.replace({...this.exact(item),state:'accepted'}); this.accepts.delete(item.ref); this.acceptsNow.delete(item.ref); complete({state:'accepted'}); }
      catch { this.replace({...this.exact(item),state:'failed'}); complete({state:'failed'}); }
      finally { this.flights.delete(item.ref); }
    })().catch(()=>{this.flights.delete(item.ref);complete({state:'failed'});});
    return done;
  }
  async cancel(item: PendingQueueApproval, _reason: QueueCancellationReason): Promise<void> {
    const entry = this.exact(item); if (entry.state==='cancelled') return;
    if (entry.state==='accepted') throw new Error('approval-queue-conflict');
    const accept = this.accepts.get(item.ref) ?? this.toolAccepts.get(item.call.tool) ?? this.toolAccepts.get(String(item.call.approval.action.tool)) ?? this.recoveredAccept;
    if (!accept) throw new Error('approval-queue-delivery-unavailable');
    await accept(item,{behavior:'deny'});
    this.replace({...this.exact(item),state:'cancelled'}); this.accepts.delete(item.ref); this.acceptsNow.delete(item.ref);
  }
  async renew(item: PendingQueueApproval, identity: QueueRenewal): Promise<PendingQueueApproval> {
    const entry = this.entries.get(item.ref);
    if (entry?.item.approvalId===identity.approvalId && entry.item.epoch===identity.epoch) return frozen(copy(entry.item));
    this.exact(item);
    if (this.flights.has(item.ref) || !identity.approvalId || !identity.epoch || identity.approvalId===item.approvalId || identity.epoch===item.epoch) throw new Error('approval-queue-conflict');
    const replacement = frozen(copy({...item,...identity,call:{...item.call,approval:{...item.call.approval,epoch:identity.epoch}}}));
    this.replace({item:replacement,base:entry!.base,state:'waiting'});
    return replacement;
  }
  /** Only an authenticated owner route calls this. Never reconstruct a ref. */
  async answer(approvalId: string, answer: ApprovalAnswer): Promise<void> {
    const record = readApproval(approvalId);
    if (!record || record.state!=='open' || record.queue?.kind!==this.kind) throw new Error('approval-queue-conflict');
    const entry = this.entries.get(record.queue.ref);
    if (!entry || entry.item.approvalId!==approvalId || entry.item.epoch!==record.queue.epoch) throw new Error('approval-queue-conflict');
    await answerApproval(record.ref,answer);
  }
  async stop(approvalId: string): Promise<void> {
    const record = readApproval(approvalId); if (record?.state==='open') await settle(record.ref,'cancelled');
  }
}
