import { withFluxThread } from "../flux-page.ts";
import { fluxEmailAnswer } from "../../shared/email-copy.ts";
import { serviceQueue, producerBase, serviceOwnerNoLimits, type ProducerApprovalQueue, type ServiceAuthorityReader } from "../narrow-denials.ts";
import type { ProducerAuthority } from "../decision/index.ts";
import { ownerTypedNow, trustOriginNow } from "../decision/trust-origin.ts";
import { emailGeneration } from "./email-turns.ts";
import { turnReadOutsideContent } from "./external-marks.ts";
import type { BotLevel } from "./send-policy.ts";
import { readApproval, readTurnPolicy, presentApproval, settle, type PendingQueueApproval, type ApprovalAnswer } from "../decision/index.ts";
import { missingMailboxDraft } from "../mailbox/accounts.ts";
import type { QueueCancellationReason } from "../decision/types.ts";
import { emailCardView } from './cards.ts';
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The send state machine (design 3.3, 3.4, 4.4, 4.5, 9.1 and the rev 2.2 build fixes M2, M3, L1, L3). Pure over the store and the Flux
// client, with the clock injected. Every transition is one compare-and-set on the row's revision; a writer that lost the race reads the
// row again and reports what it now is.
//
//   prepared ─receipt needed─> awaiting_owner ─Send─> dispatching ;  prepared ─no receipt needed─> dispatching
//   dispatching ─200─> sent ; ─202 + receipt + exact held ids─> approving ; ─202─> held
//   dispatching ─definite refusal─> refused(code) [before an owner Send] | approved_unsent(code) [after one] ; ─uncertain─> unknown
//   held ─Send, exact held ids─> approving ─sends[] sent─> sent | ─not sent─> approved_unsent(check) | ─no answer─> unknown
//   approved_unsent ─Retry─> approving (#32) | dispatching (Murage-held, the SAME Idempotency-Key: Flux stores only 2xx answers, r2.5)
//   awaiting_owner | held | approved_unsent ─Don't send─> declined ;  ─Edit─> withdraw_pending ─> withdrawn(edited) + a new awaiting_owner row
//   prepared | awaiting_owner | held ─Stop─> withdraw_pending ─#23 ok or 404─> withdrawn(stopped)
//   dispatching | unknown ─Stop─> same state + stop_requested (the answer or the read-only reconcile decides; never reissued)
//   unknown ─read-only reconcile at 1 m, 5 m, 30 m, 2 h─> sent | held | approved_unsent | unknown_expired (at the 2 h read)
//   held | awaiting_owner ─72 h─> expired ;  any open ─Remove, bot deleted, account off─> withdrawn(reason)
import { Buffer } from "node:buffer";
import { emailRef, normalizeAddresses, payloadHash, sendIdempotencyKey, sha256Hex, uuidv7, type EmailDraft } from "./canonical.ts";
import type { CredentialRef, FluxEmailClient, FluxOutcome, HeldMessage, SendBody } from "./flux-email-client.ts";
import { withEmailSpendBot } from "./flux-email-client.ts";
import { InboxLocks } from "./inbox-lock.ts";
import { isFrozen } from "./retired-keys.ts";
import { draftCheck, secretShaped } from "../outbound-secret.ts";
import { decideSend, type PolicyInput, type WhyCode } from "./send-policy.ts";
import { OPEN_SEND_STATES, TERMINAL_SEND_STATES, type EmailStore, type OwnerReceipt, type PayloadPart, type ReplySource, type SendRow, type SendState, type SendSummary } from "./email-store.ts";

/** A retained No limits decision is bound to this exact payload. It is not an
 * owner click and never earns a recipient trust grant. */
export function noLimitsSend(row: SendRow): boolean {
  return row.receipt?.device===NO_LIMITS_OWN_TURN && row.receipt.payloadHash===row.payloadHash;
}
/** H82 E1 (MAIN-RULING :20624): a No limits receipt this build writes inside the row's OWN turn's decision. 1.0.25 wrote 'decision:no-limits'
 *  from whatever turn held the thread (F2), so its receipts prove nothing and are decided cold (rule B); 1.0.25 reads this value as no receipt. */
export const NO_LIMITS_OWN_TURN = 'decision:no-limits:own-turn';
/** H82 E6 (MAIN-RULING :20709): the origin a `prepared` row records at creation in its existing why text, read only when it is decided cold.
 *  ORIGIN_DIRECT: made by the owner's direct turn with no peer source, routine wake or routine conversation ceiling live; it keeps the level now.
 *  ORIGIN_ORDER also proves this exact draft passed the clean owner new-contact policy before the turn ended.
 *  Any other why on a cold prepared row (ORIGIN_OTHER, a 1.0.25 row's null, a lost mark) is decided at ask. 1.0.25 reads why only for
 *  'waiting_ask' and the activity line (prepared has none) and decides a prepared row only under its own turn, so it never sends on this value. */
export const ORIGIN_DIRECT = 'origin_direct';
export const ORIGIN_OTHER = 'origin_other';
const ORIGIN_ORDER = 'origin_owner_new_contact';
const directMark = (why: string | null) => why === ORIGIN_DIRECT || why === ORIGIN_ORDER;
/** MAIN-RULING :35078 Q2: a row that replaces the owner's own order (resend, edit) keeps its owner mark. */
const keepOwnerSecret = (from: SendRow, summary: SendSummary): SendSummary => from.summary.ownerSecret === true ? { ...summary, ownerSecret: true } : summary;
/** Rule A: the owner already released this exact payload (their Send, or their own No limits turn). */
export function releasedFor(row: SendRow): boolean {
  return ownerReleased(row) || noLimitsSend(row);
}
/** The owner released this exact payload themself: their Send, or their express order. A No limits receipt alone is not this (MAIN r7 point 2). */
function ownerReleased(row: SendRow): boolean {
  return (row.ownerSent && row.receipt?.payloadHash === row.payloadHash) || expressHold(row);
}
const EXPRESS_SEND = 'decision:owner-new-contact';
/** A provider hold can consume the express order once, without an owner click or a trust grant. */
function expressHold(row: SendRow): boolean {
  const receipt = row.receipt;
  return row.state === "held" && row.why === "owner_new_contact" && receipt?.device === EXPRESS_SEND
    && receipt.sendId === row.sendId && receipt.payloadHash === row.payloadHash;
}
function assertNever(value: never): never { throw new Error(`EMAIL_UNHANDLED_OUTCOME:${JSON.stringify(value)}`); }
/** No request left the process: the client's gate or credential check refused (r7), or the owner credential no longer matches the ref (owner_changed). */
const notSent = (outcome: FluxOutcome<unknown>): boolean => outcome.kind === "local_refused" || (outcome.kind === "uncertain" && outcome.reason === "owner_changed");

export const HOLD_LIFETIME_MS = 72 * 3_600_000;
export const SENT_DUPLICATE_WINDOW_MS = 24 * 3_600_000;
/** The read-only reconcile of an uncertain send: reads at 1 min, 5 min, 30 min and 2 h after it became uncertain (gaps between reads). */
export const RECONCILE_GAPS_MS = [60_000, 240_000, 1_500_000, 5_400_000] as const;
export const WITHDRAW_RETRY_MS = [30_000, 120_000, 600_000, 1_800_000] as const;

export type EmailOutcome = "sent" | "declined" | "not_sent" | "unknown" | "expired" | "withdrawn";
/** What the later phases turn into an `email_outcome` status row on the originating thread (4.6). No address, subject or text. */
export interface EmailOutcomeEvent { sendId: string; botId: string; threadId: string; ref: string; outcome: EmailOutcome; state: SendState; code: string | null; /** rule L: the owner line was committed with the row */ lineWritten?: boolean }

export type SendClient = Pick<FluxEmailClient, "send" | "reply" | "getApproval" | "listApprovals" | "approve" | "withdrawHeld" | "retryHeld" | "listMessages" | "currentOwnerRef">;

export interface SendServiceOptions {
  mailboxes?: import("../mailbox/accounts.ts").MailAccounts;
  /** LEDGER-1027: the Flux-off expiry service. It ends rows by age only and never takes an owner answer (no email queue acceptance). */
  expiryOnly?: boolean;
  authorityFor?: ServiceAuthorityReader;
  botName?: (botId:string)=>string;
  store: EmailStore;
  client: SendClient;
  installId: string;
  now?: () => number;
  newId?: () => string;
  /** Every refusal code, so the capability probe can re-read on email_not_enabled / capability_unavailable. */
  /** A Flux refusal; `botId` and the error's fields come with refusals of a send, for the binding mirror (billing #518). */
  onRefusal?: (code: string, botId?: string, fields?: Record<string, unknown>) => void;
  /** Every terminal ending (and unknown_expired). */
  onOutcome?: (event: EmailOutcomeEvent) => void;
  /** Every row change (the card is a view of the row). */
  onChange?: (row: SendRow) => void;
  /** MAIN-RULING :35078 Q2 + :35374: the owner's own order held a secret-shaped value (summary.ownerSecret) and Flux or the mailbox confirmed it
   *  sent; told once, at the sent transition, so a held, queued, declined or withdrawn send shows no flag until (unless) it goes. */
  onOwnerSecret?: (threadId: string) => void;
  locks?: InboxLocks;
  /** r4 section 2 / r6 4b: the one synchronous fence every move into dispatching or approving checks. True holds the bot's sends: a bot send stays
   *  `prepared` (due in 30 s), an owner act answers retry_later with no Flux call. Held while a rotation is under way or the inbox owner is unproven. */
  fence?: (botId: string) => boolean;
  /** r6 F1: the owner ref a binding-scoped owner call carries (the binding's proven record), or null for try later. Absent: the client's current owner. */
  ownerRefFor?: (botId: string) => string | null;
  /** H34 (MAIN-RULING :19967): the bot's CURRENT level (index.ts), for a send decided after its turn ended. Absent, unknown or throwing: "ask". */
  botLevel?: (botId: string, threadId: string, sourceRoutine?: string | null) => BotLevel | undefined;
  sourceRoutine?: (botId: string, threadId: string) => string | null;
  /** H82 (DESIGN-EMAILCOLD-1026 r4): the private authority a COLD row (its own turn is not bound to its thread) is decided under. Undefined:
   *  the source is no longer valid (rule S). Throws: wait (rule W). Absent: cold rows wait. */
  coldAuthority?: <T>(botId: string, threadId: string, sendId: string, run: (authority: ProducerAuthority) => Promise<T>) => Promise<T | undefined>;
  /** :24499 (H100 class): frees a cancelled item's proof (the cold decision's `email-send:<sendId>` continuation) once no queue holds it. */
  releaseProof?: (proof: unknown) => Promise<void>;
  /** R5: the same source check as a plain predicate, read again at the release boundary of a cold release. */
  coldSourceOk?: (botId: string, threadId: string) => boolean;
  /** E6: a peer source, routine wake or routine conversation ceiling is live for the thread now (read at a row's creation). Throws: not direct. */
  notDirect?: (botId: string, threadId: string) => boolean;
  /** H82 rule L: writes the owner line of an ended row inside the row's own transaction (the thread is gone: the bot's main thread). Throws when
   *  it cannot be written, so the end rolls back and the next tick tries again. Absent: the line goes out through onOutcome as before. */
  ownerLine?: (row: SendRow) => void;
  /** E9: a hold waits on an older sibling's answer on the automatic path: the card shows the existing 'waiting for your answer' note. */
  onWaitingSibling?: (sendId: string, siblingSendId: string, revision: number) => void;
  log?: (line: string) => void;
}

/** How long a held bot send waits before the tick decides it again. */
export const FENCE_RETRY_MS = 30_000;
/** r4 section 3: a frozen hold is read again every 6 h and once at createdAt + 72 h; unreadable reads back off 1 h, 6 h, then 24 h, and a
 *  hold still unreadable 7 days past its 72 h ends unknown_expired. */
export const FROZEN_REREAD_MS = 6 * 3_600_000;
export const FROZEN_UNREADABLE_BACKOFF_MS = [3_600_000, 6 * 3_600_000, 24 * 3_600_000] as const;
export const FROZEN_UNREADABLE_LIMIT_MS = 7 * 24 * 3_600_000;

/** `holdForOwner` (NOLIMITS v1 V6 (b)): a marked lane turn: the policy's auto-clear is skipped, so the Send / Don't send card shows. */
export interface SubmitInput { mailboxId?: string; botId: string; generation: number; threadId: string; draft: EmailDraft; replySource?: ReplySource | null; holdForOwner?: boolean }
export type SubmitResult =
  | { status: "no_inbox" }
  | { status: "duplicate"; row: SendRow }
  | { status: "existing"; row: SendRow }
  | { status: "accepted"; row: SendRow };

export type AnswerResult =
  | { status: "done"; row: SendRow }
  | { status: "stale"; row: SendRow | null }
  | { status: "refresh"; row: SendRow; reason: "unknown_held" | "content_mismatch" | "scope_mismatch" | "moved" }
  | { status: "waiting_sibling"; row: SendRow; siblingSendId: string }
  | { status: "retry_later"; row: SendRow };

const outcomeOf = (state: SendState): EmailOutcome | null =>
  state === "sent" ? "sent" : state === "declined" ? "declined" : state === "refused" ? "not_sent" : state === "expired" ? "expired" : state === "withdrawn" ? "withdrawn" : state === "unknown_expired" ? "unknown" : null;

export function draftParts(draft: EmailDraft): PayloadPart[] {
  const body = new TextEncoder().encode(JSON.stringify({ subject: draft.subject, text: draft.text, to: normalizeAddresses(draft.to), cc: normalizeAddresses(draft.cc), replyTo: draft.replyTo }));
  return [
    { part: 0, name: null, contentType: "application/json", size: body.byteLength, sha256: sha256Hex(body), data: body },
    ...draft.attachments.map((file, index) => ({ part: index + 1, name: file.name, contentType: file.contentType, size: file.bytes.byteLength, sha256: sha256Hex(file.bytes), data: file.bytes })),
  ];
}
export function partsDraft(kind: "send" | "reply", parts: PayloadPart[]): EmailDraft {
  const body = parts.find(part => part.part === 0);
  if (!body) throw new Error("EMAIL_PAYLOAD_MISSING");
  const parsed = JSON.parse(new TextDecoder().decode(body.data)) as { subject: string; text: string; to: string[]; cc: string[]; replyTo: string | null };
  return { kind, subject: parsed.subject, text: parsed.text, to: parsed.to, cc: parsed.cc, replyTo: parsed.replyTo, attachments: parts.filter(part => part.part > 0).map(part => ({ name: part.name ?? "", contentType: part.contentType ?? "application/octet-stream", bytes: part.data })) };
}

export class EmailSendService {
  private readonly approvals:ProducerApprovalQueue;
  private readonly approvalResults=new Map<string,AnswerResult>();
  private trustDelivery?: (item:PendingQueueApproval,answer:ApprovalAnswer)=>Promise<void>;
  configureTrustDelivery(deliver:(item:PendingQueueApproval,answer:ApprovalAnswer)=>Promise<void>){this.trustDelivery=deliver;}
  pendingApprovals(){return this.approvals.pendingApprovals();}
  approvalQueue(){return this.approvals;}
  authorityFor(threadId:string,botId:string){return this.options.authorityFor?.(threadId,botId);}
  private async acceptApproval(item:PendingQueueApproval,answer:ApprovalAnswer):Promise<void> {
    const input=item.call.input as {sendId?:string;kind?:string;payloadHash?:string};
    const approval=readApproval(item.approvalId);
    // Failed delivery cleanup is not an owner Don't send / Not now decision.
    // Keep the service's retry/hold result and never apply a synthetic denial.
    if(approval?.delivery==='failed')return;
    if(input.kind==='trust'&&approval?.state!=='answered')return;
    // H82 rule N: a deny with no owner answer on its queue entry is a core cancel (a cold card the core could not verify, an R1 re-open),
    // never the owner's Don't send: the row stays open and R1 gives it its card again, or rule S ends it.
    if(input.kind!=='trust'&&answer.behavior==='deny'){const entry=this.approvals.entryState(item.ref);if(entry?.answered!==true||entry.answer?.behavior!=='deny')return;}
    if(input.kind==='trust'){if(!this.trustDelivery)throw new Error('approval-queue-delivery-unavailable');return this.trustDelivery(item,answer);}
    const row=this.store.getSend(input.sendId??'');
    if(!row||row.payloadHash!==input.payloadHash)throw new Error('approval-queue-conflict');
    // H53d (DESIGN-H53C-ATTACH-1026 2.2): an allow that is not the owner's own press (a level raise answering an open card, a replay after a
    // restart) never releases a non-owner email held for an attachment that cannot be read here: it ends withdrawn, nothing is sent
    if(answer.behavior==='allow'&&!this.ownerAnswering.has(row.sendId)&&row.why==='waiting_ask'&&draftCheck(partsDraft(row.kind,this.store.getPayload(row.sendId))).unread){
      if(row.state==='prepared'||row.state==='awaiting_owner'){this.settle(row,'withdrawn',{code:'secret_shaped'});return;}
      if(row.state==='held'||row.state==='approved_unsent'){const pending=this.move(row,{state:'withdraw_pending',code:'secret_shaped',dueAt:null});if(pending)await this.withdraw(pending);return;}
    }
    // Queue delivery can also arrive without the HTTP card resolver.
    if (answer.behavior === "allow" && row.inboxId.startsWith("mbx_") && !this.canSendMail(row)) throw new Error("approval-queue-delivery-unavailable");
    const current=row.state==='prepared'?(this.move(row,{state:'awaiting_owner'})??this.fresh(row.sendId)):row;
    const result=answer.behavior==='allow'?await this.ownerSend(current.sendId,current.revision,'decision:owner'):await this.dontSend(current.sendId,current.revision);
    this.approvals.updateProgress(item.ref, { waitingSibling: result.status === 'waiting_sibling' ? result.siblingSendId : null });
    this.approvalResults.set(row.sendId,result);
    if(this.approvalResults.size>256)this.approvalResults.delete(this.approvalResults.keys().next().value!);
    // A held sibling records the owner's intent even though the group cannot
    // dispatch yet. Acknowledging it avoids a second, unrelated read retry.
    if(result.status==='stale'||result.status==='retry_later')throw new Error('approval-queue-delivery-unavailable');
  }
  async answerSendApproval(sendId:string,behavior:'allow'|'deny'):Promise<AnswerResult|undefined> {
    const item=this.approvals.pendingApproval(sendId);
    if(!item)return undefined;
    this.ownerAnswering.add(sendId);
    try{await this.approvals.answer(item.approvalId,{behavior});}finally{this.ownerAnswering.delete(sendId);}
    return this.approvalResults.get(sendId);
  }
  private readonly approvalSyncFlights=new Map<string,Promise<void>>();
  /** R1: the sends whose card is being written in this process right now (stage, then the record): their item is not a lost one. */
  private readonly presenting=new Set<string>();
  /** H53d: the sends whose card the owner is answering right now (answerSendApproval, the card's only press); in process only, so after a
   *  restart a replayed allow is not the owner's press (fail closed). */
  private readonly ownerAnswering=new Set<string>();
  syncApproval(row:SendRow):Promise<void> {
    const prior=this.approvalSyncFlights.get(row.sendId);if(prior)return prior;
    const done=this.syncApprovalNow(row).finally(()=>this.approvalSyncFlights.delete(row.sendId));
    this.approvalSyncFlights.set(row.sendId,done);return done;
  }
  private async syncApprovalNow(row:SendRow):Promise<void> {
    await this.approvals.idle(row.sendId);
    row=this.store.getSend(row.sendId)??row;
    const item=this.approvals.pendingApproval(row.sendId);
    const record=item&&readApproval(item.approvalId);
    if(item){
      // H82 R1: an item with no record was never shown (a kill between stage and the card write, or a failed write): cancel it and open fresh
      if(!record){if(this.presenting.has(row.sendId))return;await this.cancelItem(item,'missing-record');}
      else if(record.state==='open'){
        if(['awaiting_owner','held','approved_unsent','unknown_expired'].includes(row.state))await presentApproval(record.ref,item.view);
        else await settle(record.ref,'cancelled');
        return;
      }
    }
    if (expressHold(row)) return;
    // A retained RUN failure is execution status, never another permission. E7: nor is the owner's own Send on a hold (a refresh after it).
    if((noLimitsSend(row) && !(row.inboxId.startsWith("mbx_") && row.state === "unknown_expired"))||(row.state==='held'&&row.ownerSent&&row.receipt?.payloadHash===row.payloadHash)||(row.state==='held'&&typeof this.approvals.progressFor(row.sendId).waitingSibling==='string')||!['awaiting_owner','held','approved_unsent','unknown_expired'].includes(row.state))return;
    const coldAuthority = !this.ownTurn(row) && this.options.coldAuthority;
    if (coldAuthority && !this.approvals.hasWaitingCapacity()) {
      if (row.state === 'awaiting_owner' && this.sourceGone(row)) this.endForSource(row);
      return;
    }
    const card=emailCardView(row,{botName:this.options.botName?.(row.botId)??row.botId,text:this.textOf(row),approved:address=>this.store.isApproved(row.botId,address)});
    const {title,subtitle,requestId:_legacyId,answered:_answered,...action}=card;
    // The payload store owns the send bytes. Keep the body in presentation
    // only, outside the immutable action copied into approval records/backups.
    action.emailSend={...action.emailSend,draft:{...action.emailSend.draft,text:''}};
    const open=async(authority:ProducerAuthority|undefined)=>{
      const request=this.approvals.open({authority,ref:row.sendId,tool:'email_send',
        input:{kind:'send',sendId:row.sendId,payloadHash:row.payloadHash,summary:row.summary,text:this.textOf(row)},action:{...action,requestId:row.sendId},view:{title,subtitle},base:producerBase(true)});
      if(request.outcome.kind==='run'||request.outcome.kind==='refuse')return true;
      await this.approvals.present(request,request.outcome.ref);return true;
    };
    // H82: the cold pick. The row's own turn opens as before; any other row opens under the private cold authority, never a later turn's.
    if(!coldAuthority){await open(this.authorityFor(row.threadId,row.botId));return;}
    const shown=await coldAuthority(row.botId,row.threadId,row.sendId,authority=>
      this.approvals.hasWaitingCapacity()?open(authority):Promise.resolve(false));
    if(shown===undefined&&row.state==='awaiting_owner')this.endForSource(row);
  }

  readonly locks: InboxLocks;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly options: SendServiceOptions;
  constructor(options: SendServiceOptions) {
    this.options = options;
    this.approvals=serviceQueue('email');
    if(!options.expiryOnly)for(const tool of ['email_send','email_reply','email_trust_offer'])this.approvals.bindAcceptance(tool,(item,answer)=>this.acceptApproval(item,answer));
    this.locks = options.locks ?? new InboxLocks();
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => uuidv7(this.now()));
  }
  private get store() { return this.options.store; }
  private get client() { return this.options.client; }
  /** The fence: true means this bot's sends wait. */
  private held(botId: string): boolean { return this.options.fence?.(botId) === true; }
  /** The owner credential ref for a binding-scoped owner call on this bot; "" (refused by the client, no request) when none is proven. */
  private refOf(botId: string): string { return this.ownerFor(botId).kind === "owner" ? (this.ownerFor(botId) as { expectOwnerRef: string }).expectOwnerRef : ""; }
  private ownerFor(botId: string): CredentialRef {
    const ref = this.options.ownerRefFor ? this.options.ownerRefFor(botId) : this.options.client.currentOwnerRef?.() ?? null;
    return { kind: "owner", expectOwnerRef: ref ?? "" };
  }

  // ---- transitions -----------------------------------------------------------------------------------------------------------

  /** One CAS; on success the change and any ending are reported. Null when the row had moved on. */
  private move(row: SendRow, patch: Partial<SendRow>): SendRow | null {
    const next = this.store.casSend(row.sendId, row.revision, patch, this.now());
    if (!next) return null;
    try { this.options.onChange?.(next); } catch { /* a view never decides a transition */ }
    const outcome = next.state !== row.state ? outcomeOf(next.state) : null;
    if (outcome) {
      try { this.options.onOutcome?.({ sendId: next.sendId, botId: next.botId, threadId: next.threadId, ref: emailRef(next.sendId), outcome, state: next.state, code: next.code }); } catch { /* as above */ }
    }
    return next;
  }
  private settle(row: SendRow, state: SendState, patch: Partial<SendRow> = {}): SendRow | null {
    return this.move(row, { state, dueAt: null, ...(TERMINAL_SEND_STATES.has(state) ? { settledAt: this.now() } : {}), ...patch });
  }
  /** H82 rule L + E4: an end by age (R0, the invisible awaiting_owner card) or by source (S) commits with its owner line in ONE transaction; a line
   *  that cannot be written rolls the row back (null: the next tick tries again). Then the row's queue item leaves with it (a kill before that is
   *  repaired by the recover() item walk). */
  private endWithLine(row: SendRow, state: "expired" | "withdrawn", patch: Partial<SendRow> = {}): SendRow | null {
    const ownerLine = this.options.ownerLine;
    if (!ownerLine) return this.settle(row, state, patch);
    let next: SendRow | null;
    try {
      next = this.store.tx(() => {
        const ended = this.store.casSend(row.sendId, row.revision, { state, dueAt: null, settledAt: this.now(), ...patch }, this.now());
        if (ended) ownerLine(ended);
        return ended;
      });
    } catch (error) {
      try { this.options.log?.(`email owner line not written, the row waits: ${error instanceof Error ? error.message : String(error)}`); } catch { /* log only */ }
      return null;
    }
    if (!next) return null;
    try { this.options.onChange?.(next); } catch { /* a view never decides a transition */ }
    const outcome = outcomeOf(next.state);
    if (outcome) {
      try { this.options.onOutcome?.({ sendId: next.sendId, botId: next.botId, threadId: next.threadId, ref: emailRef(next.sendId), outcome, state: next.state, code: next.code, lineWritten: true }); } catch { /* as above */ }
    }
    this.dropItem(next.sendId, state === "expired" ? "expired" : "cancelled");
    return next;
  }
  /** E4 / R1: an ended row takes its queue item with it. */
  private dropItem(sendId: string, reason: "expired" | "cancelled"): void {
    const item = this.approvals.pendingApproval(sendId);
    if (item) void Promise.resolve().then(() => this.cancelItem(item, reason)).catch(error => { try { this.options.log?.(`email ended row item: ${error instanceof Error ? error.message : String(error)}`); } catch { /* log only */ } });
  }
  /** MAIN-RULING :24530 (a): the service's own cancels go through the raw queue, not the registered wrapper (index.ts registerQueue cancel),
   *  so the proof is released here as the wrapper does; else 1.0.25's step back refuses on the leftover row for ever. A failed release is
   *  logged and never stops the caller (the next boot's orphan sweep takes the row). */
  private async cancelItem(item: PendingQueueApproval, reason: QueueCancellationReason): Promise<void> {
    await this.approvals.cancel(item, reason);
    await this.options.releaseProof?.(item.proof).catch(error => { try { this.options.log?.(`email proof release: ${error instanceof Error ? error.message : String(error)}`); } catch { /* log only */ } });
  }
  private fresh(sendId: string): SendRow { const row = this.store.getSend(sendId); if (!row) throw new Error("EMAIL_SEND_MISSING"); return row; }

  private sent(row: SendRow, messageId: string | null, code: string | null = null): SendRow | null {
    const next = this.settle(row, "sent", { messageId, code });
    // once (:35374): a row already sent (a reconcile read and its sent event both settling it) is not flagged again
    if (next?.summary.ownerSecret === true && row.state !== "sent") { try { this.options.onOwnerSecret?.(next.threadId); } catch { /* the send already went */ } }
    if (next?.ownerSent && !next.inboxId.startsWith("mbx_")) this.store.tx(() => { for (const address of [...next.summary.to, ...next.summary.cc]) this.store.noteOwnerSent(next.botId, address, this.now()); });
    return next;
  }
  private uncertain(row: SendRow, patch: Partial<SendRow> = {}): SendRow | null {
    return this.move(row, { state: "unknown", reconcileStep: 0, dueAt: this.now() + RECONCILE_GAPS_MS[0], ...patch });
  }
  private refusal(code: string, botId?: string, fields?: Record<string, unknown>): void { try { this.options.onRefusal?.(code, botId, fields); } catch { /* the probe never decides a send */ } }

  // ---- 3.4: the handler entry --------------------------------------------------------------------------------------------------

  async submit(input: SubmitInput): Promise<SubmitResult> {
    const sender = input.mailboxId ? this.options.mailboxes?.sender(input.botId) : undefined;
    const binding = this.store.getBinding(input.botId);
    if (input.mailboxId) {
      if (!sender || sender.inboxId !== input.mailboxId || binding) return { status: "no_inbox" };
    } else if (!binding?.inboxId || (binding.state !== "active" && !(serviceOwnerNoLimits(this.authorityFor(input.threadId, input.botId)) && ["paused", "billing_hold", "grace"].includes(binding.state)))) return { status: "no_inbox" };
    const hash = payloadHash(input.draft);
    const now = this.now();
    const prepared = this.store.tx((): SubmitResult => {
      const noLimits = serviceOwnerNoLimits(this.authorityFor(input.threadId, input.botId));
      const rows = noLimits && !sender ? [] : this.store.sendsByHash(input.botId, hash)
        .filter(row => !noLimits || row.state === "unknown_expired");
      // rule 2: an engine retry in the same turn gets the row it already made
      const same = noLimits ? this.store.sendForAttempt(input.botId, hash, input.generation) : rows.find(row => row.generation === input.generation);
      if (same) return { status: "existing", row: same };
      // rule 3: the same email from another turn while the first is open, uncertain or sent in the last 24 h
      const blocking = rows.find(row => (["prepared", "dispatching", "awaiting_owner", "held", "approving", "approved_unsent", "unknown"] as SendState[]).includes(row.state)
        || (row.state === "unknown_expired" && row.code !== "owner_resent" && row.code !== "owner_declined")
        || (row.state === "sent" && (row.settledAt ?? row.updatedAt) > now - SENT_DUPLICATE_WINDOW_MS));
      if (blocking) return { status: "duplicate", row: blocking };
      // a marked-lane hold is kept on the prepared row (why), so a restart before the card re-decides it held
      const made = this.newRow(input, sender?.inboxId ?? binding!.inboxId!, hash, null);
      // E6: the origin is recorded where it is known, at creation (its own turn is bound now)
      const row = { ...made, why: input.holdForOwner === true ? "waiting_ask" : this.directOrigin(made) ? ORIGIN_DIRECT : ORIGIN_OTHER, sourceRoutine: this.options.sourceRoutine?.(input.botId, input.threadId) ?? null };
      if (draftCheck(input.draft).secret && this.typedOrigin(made)) row.summary = { ...row.summary, ownerSecret: true };
      // H83: save the order with the payload, before a crash can separate insert from decision.
      if (row.why === ORIGIN_DIRECT && row.kind === "send" && this.sendDecision(row, false, false, input.draft.text).why === "owner_new_contact") {
        row.why = ORIGIN_ORDER;
      }
      this.store.insertSend(row);
      this.store.putPayload(row.sendId, draftParts(input.draft));
      return { status: "accepted", row };
    });
    if (prepared.status !== "accepted") return prepared;
    // submit() runs under its own turn: the live path, as before (a turn that ended under it still fails the call)
    return { status: "accepted", row: await this.decideWith(prepared.row, input.holdForOwner === true, this.authorityFor(input.threadId, input.botId), false) };
  }

  private newRow(input: SubmitInput, inboxId: string, hash: string, replaces: string | null): SendRow {
    const now = this.now();
    const sender = inboxId.startsWith("mbx_") ? this.options.mailboxes?.sender(input.botId) : undefined;
    const summary: SendSummary = {
      ...(sender?.inboxId === inboxId ? { from: sender.config.address } : {}),
      to: normalizeAddresses(input.draft.to), cc: normalizeAddresses(input.draft.cc), subject: input.draft.subject, textLength: input.draft.text.length,
      attachments: input.draft.attachments.map(file => ({ name: file.name, contentType: file.contentType, size: file.bytes.byteLength, sha256: sha256Hex(file.bytes) })),
      replySource: input.replySource ?? null,
    };
    return {
      sendId: this.newId(), botId: input.botId, generation: input.generation, threadId: input.threadId, inboxId, kind: input.draft.kind, replyMessageId: input.draft.replyTo,
      payloadHash: hash, summary, idemSuffix: 1, state: "prepared", code: null, why: null, stopRequested: false, ownerSent: false, replaces, receipt: null,
      revision: 1, attempts: [], heldIds: [], approvalId: null, messageId: sender ? "<" + this.newId() + "@" + sender.config.address.split("@")[1] + ">" : null, reconcileStep: 0, dueAt: null, createdAt: now, updatedAt: now,
      dispatchedAt: null, settledAt: null, deliveryNote: null,
    };
  }

  /** The turn that made this row, or null: a prepared row retried under a later turn borrows neither its level nor its exemption. */
  private rowOrigin(row: Pick<SendRow, "botId" | "threadId" | "generation">) {
    const identity = this.authorityFor(row.threadId, row.botId)?.identity;
    return identity && emailGeneration(identity.generation) === row.generation ? trustOriginNow({ ...identity, botId: row.botId }) : null;
  }
  /** E6: the owner's direct turn made this row, and no peer source, routine wake or routine conversation ceiling is live for its thread. */
  private directOrigin(row: Pick<SendRow, "botId" | "threadId" | "generation">): boolean {
    try { return this.rowOrigin(row)?.kind === "owner-direct" && this.options.notDirect?.(row.botId, row.threadId) !== true; } catch { return false; }
  }
  /** MAIN-RULING :35078 Q2, design A4/Q3: a stored row (kept from before 1.0.26 or across a crash) whose text holds a secret-shaped value and
   *  that the owner's own direct turn did not make never reaches Flux or the mailbox, whoever presses Send: it ends withdrawn. */
  private secretHeldBack(row: SendRow): boolean {
    if (row.summary.ownerSecret === true || this.typedOrigin(row)) return false;
    const draft = partsDraft(row.kind, this.store.getPayload(row.sendId));
    return secretShaped(draft.subject, draft.text);
  }
  /** MAIN-RULING :35078 Q2: directOrigin, and the owner typed the turn on the owner's own surface (a linked owner's channel message is a channel). */
  private typedOrigin(row: Pick<SendRow, "botId" | "threadId" | "generation">): boolean {
    try {
      const identity = this.authorityFor(row.threadId, row.botId)?.identity;
      return this.directOrigin(row) && !!identity && ownerTypedNow({ ...identity, botId: row.botId });
    } catch { return false; }
  }
  /** MAIN-RULING :35078 Q2: the turn that may send a secret-shaped value (flagged): the owner's own typed turn, never a channel. */
  ownerTyped(botId: string, threadId: string, generation: string): boolean { return this.typedOrigin({ botId, threadId, generation: emailGeneration(generation) }); }
  /** Sean 2026-12-09: the owner's own send orders are never refused, so the owner's direct turn passes the daily rule (email_send/email_reply). */
  ownerOrder(botId: string, threadId: string, generation: string): boolean { return this.directOrigin({ botId, threadId, generation: emailGeneration(generation) }); }
  /** H69, Sean 2026-12-09: the daily rule waits these rows but the owner's own orders (Send, express order, direct turn: `origin`), which count. */
  private dayFull(rows: readonly SendRow[], origin: string | null = null): boolean {
    const limited = rows.filter(local => !ownerReleased(local) && local.receipt?.device !== EXPRESS_SEND
      && !(local.receipt?.ownerOrder === true && local.receipt.sendId === local.sendId && noLimitsSend(local))
      && !directMark(origin ?? local.why) && !this.directOrigin(local));
    return limited.length > 0 && this.store.dailyCapReached(limited[0]!.botId, this.now(), limited.map(local => local.sendId));
  }
  /** The level a send is decided at: its own turn's level while that turn can be read, else (boot re-decide, due tick, wake: the turn ended or a
   *  later turn holds the thread) the bot's level now; "ask" when neither can be read. */
  /** MAIN-RULING :32363 (corrects :32047): the ONE rule for every release of a send without a new owner answer (rule A, the sibling check,
   *  and approve(), which the spend wake, tick E9, the reconcile and the hold after the call all enter). The owner's own Send or express order
   *  releases as before. A No limits receipt of this bot releases while the level that applies now is still No limits, whatever the turn's
   *  origin: only the decision core's No limits branch writes it (decideWith), and that branch never runs for a guest or another person's
   *  thread (noLimitsAppliesTo). A lowered or unreadable level ("ask") is no release: the held card asks once (askInstead). */
  private released(row: SendRow): boolean {
    return ownerReleased(row) || (noLimitsSend(row) && this.levelOf(row) === "unlimited");
  }
  /** MAIN-RULING :32047 (2), kept by :32363: a Flux hold that is not released drops its receipt, so the existing held card asks once (the card sync skips a
   *  row with a No limits receipt or a sibling wait, syncApprovalNow); the hold itself stays at Flux for the owner's Send, nothing is lost.
   *  It also stops being a spend wait (Opus r8 High 1): the wake would approve it again with no receipt and it would wait on itself,
   *  leaving the card with no Send. The owner's Send meets the spend gate again on its own (approve() puts spend_limit back). */
  private askInstead(row: SendRow): SendRow {
    const current = this.fresh(row.sendId);
    if (current.state !== "held" || !noLimitsSend(current) || this.released(current)) return current;
    try { this.approvals.updateProgress(current.sendId, { waitingSibling: null }); } catch { /* no queue item */ }
    return this.move(current, { receipt: null, ...(current.code === "spend_limit" ? { code: null } : {}) }) ?? this.fresh(row.sendId);
  }
  private levelOf(row: SendRow): BotLevel {
    const identity = this.authorityFor(row.threadId, row.botId)?.identity;
    let turn: BotLevel | undefined;
    try { turn = identity && emailGeneration(identity.generation) === row.generation ? readTurnPolicy({ threadId: row.threadId, generation: identity.generation })?.level : undefined; } catch { turn = undefined; }
    if (turn) return turn;
    try { return this.options.botLevel?.(row.botId, row.threadId, row.sourceRoutine) ?? "ask"; } catch { return "ask"; }
  }
  /** The owner typed this turn (or messaged it from their own channel DM), never an email-triggered, routine or unproven one: the same origin proof the trust rules use,
   *  on a turn that has read no outside content. */
  private ownerDirectTurn(row: SendRow): boolean {
    // A turn that read outside content (an email, a page, a file from elsewhere) cannot prove the send is the owner's own words.
    return row.summary.replySource === null && !turnReadOutsideContent(row.threadId) && this.rowOrigin(row)?.kind === "owner-direct";
  }

  /** MAIN-RULING :31868 (r6): a reply-all the owner's own direct turn made reaches people not yet approved exactly as the owner's cc reply
   *  (a card below No limits, out at No limits: no refusal). Its blind-copy hold stays: below No limits it is the one-tap card on every turn,
   *  at No limits the owner's goes. Every other origin, and an origin that cannot be read, keeps H73 (refused at No limits). A row decided
   *  after its turn ended carries the origin mark written when it was accepted (row.why), never the turn holding the thread now. */
  private ownerReplyAll(row: SendRow, cold: boolean): boolean {
    return row.summary.replySource?.replyAll === true && (cold ? directMark(row.why) : this.directOrigin(row));
  }
  /** MAIN-RULING :20172 (1): the later deciders (boot recovery, due tick, spend wake) decide a prepared row only while a turn holds its thread
   *  (approvals.open needs one): otherwise it keeps waiting, nothing throws, and the rest of the pass runs. How it is decided with no turn is H82.
   *  submit() never comes here: it runs under its own turn, and a turn that ended under it still fails the call as before. */
  /** The turn bound to the row's thread is the turn that made it. */
  private ownTurn(row: SendRow): boolean {
    const identity = this.authorityFor(row.threadId, row.botId)?.identity;
    return Boolean(identity && emailGeneration(identity.generation) === row.generation);
  }
  /** H82 E3: the thread of an open send is gone. That is never the owner's Don't send: the row ends withdrawn(source_changed); a hold Flux
   *  keeps is withdrawn first (the existing #23 path) under the same code. */
  async threadGone(row: SendRow): Promise<SendRow | null> {
    if (row.state === "prepared" || row.state === "awaiting_owner") return this.endForSource(row);
    if (row.state === "held" || row.state === "approved_unsent") {
      const pending = this.move(row, { state: "withdraw_pending", code: "source_changed", dueAt: null });
      return pending ? this.withdraw(pending) : null;
    }
    if (row.state === "unknown_expired") return this.settle(row, "withdrawn", { code: row.stopRequested ? "stopped" : "source_changed" });
    return null;
  }
  /** Rule S / E3: the source is gone (deleted thread, not the owner's alone any more): withdrawn(source_changed), never declined. */
  endForSource(row: SendRow): SendRow | null {
    if (row.state !== "prepared" && row.state !== "awaiting_owner") return null;
    return this.endWithLine(row, "withdrawn", { code: "source_changed" });
  }

  /** 3.3 on a `prepared` row (at entry, boot, tick and spend wake alike). A row whose own turn is bound keeps the live path; any other row is
   *  COLD (H82, DESIGN-EMAILCOLD-1026 r4): G0, R0, A, C, R1, then R3 under the private cold authority (S when it has none, W when it throws). */
  private async decide(row: SendRow, holdForOwner = false): Promise<SendRow> {
    if (row.state !== "prepared") return row;
    if (this.ownTurn(row)) return this.decideWith(row, holdForOwner, this.authorityFor(row.threadId, row.botId), false);
    if (this.held(row.botId)) return this.move(row, { dueAt: this.now() + FENCE_RETRY_MS }) ?? this.fresh(row.sendId); // G0
    // R0: no cold row is sent or carded days late (spend waits keep their own rule)
    if (row.code !== "spend_limit" && row.createdAt <= this.now() - HOLD_LIFETIME_MS) return this.endWithLine(row, "expired") ?? this.fresh(row.sendId);
    // A: the owner already released this exact payload in its own turn: one exclusive move, then the call with the source check
    // MAIN-RULING :32363: a send ordered at No limits that leaves later goes by the LOWER of the level when ordered (the own-turn receipt:
    // No limits) and the level now; a lowered or unreadable level is decided cold below at the level now, or Ask.
    if (this.released(row)) {
      // E2: the source is checked BEFORE the move to dispatching (and again at the boundary, R5); a changed source ends the row (S)
      if (this.options.coldSourceOk && !this.options.coldSourceOk(row.botId, row.threadId)) return this.endForSource(row) ?? this.fresh(row.sendId);
      const why = row.why === ORIGIN_ORDER ? "owner_new_contact" : row.why;
      const next = this.move(row, { state: "dispatching", why, code: null, dueAt: null, dispatchedAt: this.now() });
      return next ? this.dispatch(next, this.coldSource(next), row.why) : this.fresh(row.sendId);
    }
    // C: an inbox that is not active waits, untouched
    if (this.store.getBinding(row.botId)?.state !== "active") return row;
    // R1: a staged item with a record is the card: the row moves to awaiting_owner and syncs; one with no record is cancelled and re-opened
    const item = this.approvals.pendingApproval(row.sendId);
    if (item && readApproval(item.approvalId)?.state === "open") {
      const waiting = this.move(row, { state: "awaiting_owner" }) ?? this.fresh(row.sendId);
      await this.syncApproval(waiting);
      return this.fresh(row.sendId);
    }
    if (item) await this.cancelItem(item, "missing-record");
    if (!this.options.coldAuthority) return row; // W
    try {
      // W10: with the email queue full a send that needs a card waits (W) with no proof and no row write; its source is still read (S)
      if (!this.approvals.hasWaitingCapacity() && (!directMark(row.why) || this.sendDecision(row, holdForOwner, true).needsOwner)) {
        if (this.sourceGone(row)) return this.endForSource(this.fresh(row.sendId)) ?? this.fresh(row.sendId); // S
        return row; // W
      }
      const out = await this.options.coldAuthority(row.botId, row.threadId, row.sendId, authority => this.decideWith(row, holdForOwner, authority, true));
      return out ?? this.endForSource(this.fresh(row.sendId)) ?? this.fresh(row.sendId); // S
    } catch (error) {
      try { this.options.log?.(`email cold decide waits: ${error instanceof Error ? error.message : String(error)}`); } catch { /* log only */ }
      return this.store.getSend(row.sendId) ?? row; // W
    }
  }
  /** R5 for an owner answer: a row its own turn no longer holds is released only while its source is still valid (checked inside the send lock). */
  private ownerSource(row: SendRow): (() => boolean) | undefined { return this.ownTurn(row) ? undefined : this.coldSource(row); }
  /** E2: no turn holds the row and its source is no longer valid (the check before every move to dispatching). */
  private sourceGone(row: SendRow): boolean { return !this.ownTurn(row) && this.options.coldSourceOk !== undefined && !this.options.coldSourceOk(row.botId, row.threadId); }
  private coldSource(row: SendRow): (() => boolean) | undefined {
    const check = this.options.coldSourceOk;
    return check ? () => check(row.botId, row.threadId) : undefined;
  }

  /** The policy decision for a row (3.3): the inbox switch, level, contacts and content now; an unproved cold row is decided at "ask". */
  private sendDecision(row: SendRow, holdForOwner: boolean, cold: boolean, text?: string) {
    return holdForOwner || row.inboxId.startsWith("mbx_") ? { needsOwner: true, why: "waiting_ask" as const } : decideSend(this.policyInput(row, cold, text));
  }
  private policyInput(row: SendRow, cold: boolean, text?: string): PolicyInput {
    const binding = this.store.getBinding(row.botId);
    return {
      policy: binding?.policy ?? "ask", level: cold && !directMark(row.why) ? "ask" : this.levelOf(row), kind: row.kind, to: row.summary.to, cc: row.summary.cc, subject: row.summary.subject,
      text: text ?? this.textOf(row), attachmentCount: row.summary.attachments.length, replySource: row.summary.replySource,
      isApproved: address => this.store.isApproved(row.botId, address), isBlocked: address => this.store.isBlocked(row.botId, address),
      ownerTurn: cold ? row.why === ORIGIN_ORDER : this.ownerDirectTurn(row),
    };
  }

  private async decideWith(row: SendRow, holdForOwner: boolean, authority: ProducerAuthority | undefined, cold: boolean): Promise<SendRow> {
    const decision = this.sendDecision(row, holdForOwner, cold);
    if (this.held(row.botId)) return this.move(row, { dueAt: this.now() + FENCE_RETRY_MS }) ?? this.fresh(row.sendId);
    // The queue may fill while acquiring cold authority.
    if (cold && decision.needsOwner && !this.approvals.hasWaitingCapacity()) return row;
    const planned={...row,state:'awaiting_owner' as const,revision:row.revision+1};
    const card=emailCardView(planned,{botName:this.options.botName?.(row.botId)??row.botId,text:this.textOf(row),approved:address=>this.store.isApproved(row.botId,address)});
    const {title,subtitle,requestId:_legacyId,answered:_answered,...action}=card;
    // The payload store owns the send bytes. Keep the body in presentation
    // only, outside the immutable action copied into approval records/backups.
    action.emailSend={...action.emailSend,draft:{...action.emailSend.draft,text:''}};
    const request=this.approvals.open({authority,ref:row.sendId,tool:row.kind==='reply'?'email_reply':'email_send',
      input:{kind:'send',sendId:row.sendId,payloadHash:row.payloadHash,summary:row.summary,text:this.textOf(row)},action:{...action,requestId:row.sendId},view:{title,subtitle},base:producerBase(decision.needsOwner)});
    const result=await this.approvals.execute(request,async(call)=>{
      const input=call.input as {payloadHash:string};if(this.fresh(row.sendId).payloadHash!==input.payloadHash)throw new Error('approval-queue-conflict');
      let current=this.fresh(row.sendId);
      // R4: only the caller that still finds the row prepared at the revision it read moves it; anyone else calls nothing
      if(current.state!=='prepared'||current.revision!==row.revision)return current;
      // H73 (Sean 10-26): a reply-all goes out only when every recipient is approved. No limits shows no card, so a reply-all that would
      // wait at Auto is refused there, as every reply-all was before H73; nothing reaches Flux
      if(!request.baseBranch&&row.summary.replySource?.replyAll===true&&!this.ownerReplyAll(row,cold)&&decideSend({...this.policyInput(row,cold),policy:'auto',level:'auto'}).needsOwner)return this.settle(current,'refused',{code:'decision-refused'})??this.fresh(row.sendId);
      // H53d (DESIGN-H53C-ATTACH-1026 2.2): a send that must wait for the owner, cleared without asking the base (No limits), is not sent and gets
      // no receipt: it stays prepared (why waiting_ask) and the tick or recover() cards it once no turn holds it
      if(!request.baseBranch&&holdForOwner)return this.move(current,{dueAt:this.now()+FENCE_RETRY_MS})??this.fresh(row.sendId);
      if(!request.baseBranch&&!cold){
        const receipt: OwnerReceipt = { sendId: row.sendId, payloadHash: row.payloadHash, revision: current.revision, at: this.now(),
          device: NO_LIMITS_OWN_TURN, used: false, ...(directMark(row.why) ? { ownerOrder: true } : {}) };
        current=this.move(current,{receipt})??this.fresh(row.sendId);
      }
      if (this.held(row.botId)) return this.move(current, { dueAt: this.now() + FENCE_RETRY_MS }) ?? this.fresh(row.sendId);
      // E2 (MAIN-RULING :20624, ASTRA r16): a cold release reads the source BEFORE the move to dispatching (and again at the boundary, R5)
      if (cold && this.sourceGone(current)) return this.endForSource(current) ?? this.fresh(row.sendId);
      // H69: a row re-decided after its day (boot, tick) waits for the next UTC day once today is full; it stays prepared, never dropped
      if (this.dayFull([current], row.why)) return this.move(current, { dueAt: this.now() - this.now() % 86_400_000 + 86_400_000 }) ?? this.fresh(row.sendId);
      // OPUS r8b: a dispatch carries only the receipt that authorised it. A No limits receipt this decision did not write (a cold decision, or
      // the base branch: the level now let it go) is dropped, so a Flux hold on this call asks (the held card) instead of landSend approving it.
      // MAIN-RULING r10 ADD: as askInstead, it stops being a spend wait too, so that card offers Send (cards.ts spendWait shows Don't send only)
      const dropped = (cold || request.baseBranch) && noLimitsSend(current), kept = dropped ? null : current.receipt;
      const receipt = decision.why === "owner_new_contact" && !kept
        ? { sendId: row.sendId, payloadHash: row.payloadHash, revision: current.revision, at: this.now(), device: EXPRESS_SEND, used: false }
        : kept;
      const dispatching=this.move(current,{state:'dispatching',why:decision.why,receipt,...(dropped&&current.code==='spend_limit'?{code:null}:{}),dueAt:null,dispatchedAt:this.now()});
      return dispatching?this.dispatch(dispatching,cold?this.coldSource(dispatching):undefined,row.why):this.fresh(row.sendId);
    });
    if(result.kind==='executed')return result.value;
    if(result.kind==='refuse')return this.settle(row,'refused',{code:'decision-refused'})??this.fresh(row.sendId);
    this.presenting.add(row.sendId);
    let waiting:SendRow;
    try{
      this.approvals.stage(request,result.ref);
      // MAIN r7 point 2 (Opus r7 Medium 2): a No limits order carded later is a plain card; its retained receipt would stop the card sync (:225)
      waiting=this.move(row,{state:'awaiting_owner',why:decision.why,...(cold&&noLimitsSend(row)?{receipt:null}:{})})??this.fresh(row.sendId);
      // R1: a cold card write that fails is left to the next sweep (the item has no record; sync cancels it and opens fresh)
      if(cold){try{await this.approvals.present(request,result.ref);}catch(error){try{this.options.log?.(`email cold card write failed, left to R1: ${error instanceof Error?error.message:String(error)}`);}catch{/* log only */}return this.fresh(row.sendId);}}
      else await this.approvals.present(request,result.ref);
    }finally{this.presenting.delete(row.sendId);}
    try { this.options.onChange?.(waiting); } catch { /* display only */ }
    return waiting;
  }

  /** H69: the last check before a request leaves (after the spend gate's await). Rows stamped on an earlier UTC day leave today, so they
   *  count today, or no request is made once today is full (the caller lands them back: landRefused, held, approved_unsent). */
  private leavesToday(rows: readonly SendRow[], origin: string | null = null): boolean {
    const today = this.now() - this.now() % 86_400_000;
    // the rule as it is now (the owner may have switched it on while this request waited); rows stamped today were counted by every later one
    if (this.dayFull(rows, origin)) return false;
    const stale = rows.map(local => this.fresh(local.sendId)).filter(local => (local.dispatchedAt ?? 0) < today);
    return stale.every(local => this.move(local, { dispatchedAt: this.now() }) !== null);
  }

  private textOf(row: SendRow): string { return partsDraft(row.kind, this.store.getPayload(row.sendId)).text; }

  canSendMail(row: SendRow) {
    const sender = this.options.mailboxes?.sender(row.botId);
    return !!row.messageId && sender?.inboxId === row.inboxId && sender.config.address === row.summary.from &&
      !missingMailboxDraft(this.store.db, row.sendId);
  }

  async resumeMail(boot: boolean) {
    const rows = boot ? this.store.sendsInStates(["awaiting_owner", "dispatching", "unknown_expired"]) : this.store.dueSends(this.now());
    for (const row of rows) {
      if (!row.inboxId.startsWith("mbx_") || !this.canSendMail(row)) continue;
      if (row.state === "dispatching" && (row.dueAt === null || row.dueAt <= this.now())) {
        await this.dispatch(row, this.ownerSource(row));
      } else if (boot && row.state !== "dispatching") await this.syncApproval(row);
    }
  }

  /** The CAS into dispatching is already committed. */
  private async dispatch(row: SendRow, sourceOk?: () => boolean, origin: string | null = null, day = origin): Promise<SendRow> {
    if (this.secretHeldBack(row)) return this.settle(row, "withdrawn", { code: "secret_shaped" }) ?? this.fresh(row.sendId);
    const draft = partsDraft(row.kind, this.store.getPayload(row.sendId));
    const canDispatch = () => {
      const current = this.fresh(row.sendId);
      return current.state === "dispatching" && current.idemSuffix === row.idemSuffix && !current.stopRequested && (sourceOk?.() ?? true) && this.leavesToday([current], day);
    };
    if (row.inboxId.startsWith("mbx_")) {
      const boxes = this.options.mailboxes;
      if (!boxes || !this.canSendMail(row) || !releasedFor(row) || payloadHash(draft) !== row.payloadHash) {
        return this.settle(row, "withdrawn", { code: "mailbox_not_sent" }) ?? this.fresh(row.sendId);
      }
      return boxes.track(row, async () => {
        const result = await boxes.send(row, draft, canDispatch);
        const current = this.fresh(row.sendId);
        if (current.state !== "dispatching") return current;
        const code = result.code;
        if (code === "sent" || code === "mailbox_copy_failed") return this.sent(current, row.messageId, code === "sent" ? null : code) ?? this.fresh(row.sendId);
        if (code === "mailbox_maybe_sent") return this.settle(current, "unknown_expired", { code }) ?? this.fresh(row.sendId);
        // A dispatch held back while the mailbox is still connected, not stopped and its source still valid (a daily cap in canDispatch)
        // is not a disconnect: the row keeps waiting and leaves on the next UTC day (resumeMail), never withdrawn.
        if (code === "cancelled" && !current.stopRequested && this.canSendMail(current) && (sourceOk?.() ?? true)) {
          return this.move(current, { dueAt: this.now() - this.now() % 86_400_000 + 86_400_000 }) ?? this.fresh(row.sendId);
        }
        if (code === "cancelled" || (current.stopRequested && !result.committed)) return this.settle(current, "withdrawn", { code: current.stopRequested ? "stopped" : "mailbox_disconnected" }) ?? this.fresh(row.sendId);
        if (code === "retry" && current.attempts.length < 3) {
          const attempt = { suffix: current.idemSuffix, keyId: null, at: this.now(), route: "smtp" };
          return this.move(current, { attempts: [...current.attempts, attempt], dueAt: this.now() + 5000 }) ?? this.fresh(row.sendId);
        }
        return this.settle(current, "refused", { code: code === "password_refused" ? "mailbox_password" : code === "retry" ? "mailbox_unreachable" : code.startsWith("mailbox_") ? code : `mailbox_${code}`,
          deliveryNote: result.address ?? null }) ?? this.fresh(row.sendId);
      });
    }
    const idem = sendIdempotencyKey(this.options.installId, row.sendId, row.idemSuffix);
    const attachments = draft.attachments.map(file => ({ filename: file.name, content_type: file.contentType, content: Buffer.from(file.bytes).toString("base64") }));
    const outcome = await this.locks.shared<FluxOutcome<SendBody>>(row.inboxId, async () => {
      if (!canDispatch()) return { kind: "local_refused", code: "dispatch_cancelled" };
      return withFluxThread(row.threadId, () => row.kind === "reply" && row.replyMessageId
        ? this.client.reply(row.botId, row.inboxId, row.replyMessageId, { text: draft.text, cc: draft.cc, attachments, reply_all: false, client_reference: row.sendId }, idem, canDispatch)
        : this.client.send(row.botId, row.inboxId, { to: draft.to, cc: draft.cc, subject: draft.subject, text: draft.text, attachments, client_reference: row.sendId }, idem, canDispatch));
    });
    if (outcome.kind === "refused" && outcome.code === "spend_limit") {
      // This is a definite local non-send, not an uncertain network outcome.
      // Keep the same payload, consent and idempotency key in the outbox.
      const current = this.fresh(row.sendId);
      if (current.state !== "dispatching") return current;
      if (current.stopRequested) return this.landRefused(row.sendId);
      // E6: a spend wait without a release decides again by its level, so it gets its origin mark back (anything unknown is ORIGIN_OTHER)
      // MAIN r7 point 2: a row released only by its own-turn No limits receipt keeps its origin mark too (the wake reads it, rule A)
      const mark = ownerReleased(current) ? {} : { why: directMark(origin) ? origin : ORIGIN_OTHER };
      return this.move(current, { state: "prepared", code: "spend_limit", dispatchedAt: null, dueAt: null, ...mark }) ?? this.fresh(row.sendId);
    }
    let current = this.fresh(row.sendId);
    // r7 F1b: the client refused locally (no request left the process): no attempt is recorded; the row lands by the table in landRefused
    if (outcome.kind === "local_refused") return this.landRefused(row.sendId, origin);
    const attempt = { suffix: row.idemSuffix, keyId: outcome.keyId ?? null, at: this.now(), route: row.kind === "reply" ? "#10" : "#9" };
    if (current.state !== "dispatching") return current; // moved on (Remove, account off): the answer has no row to land on
    const withAttempt = this.move(current, { attempts: [...current.attempts, attempt] });
    if (!withAttempt) return this.fresh(row.sendId);
    current = withAttempt;
    return this.landSend(current, outcome);
  }

  /** Where a #9/#10 answer lands. */
  private async landSend(row: SendRow, outcome: FluxOutcome<SendBody>): Promise<SendRow> {
    switch (outcome.kind) {
      case "ok": {
        if (outcome.body.status === "sent" || outcome.body.message_id) return this.sent(row, outcome.body.message_id ?? null) ?? this.fresh(row.sendId);
        return this.uncertain(row) ?? this.fresh(row.sendId);
      }
      case "held": {
        const heldId = outcome.body.held_id ?? null;
        const approvalId = outcome.body.approval?.id ?? null;
        if (!heldId || !approvalId) return this.uncertain(row) ?? this.fresh(row.sendId);
        if (row.stopRequested) {
          const pending = this.move(row, { state: "withdraw_pending", code: "stopped", heldIds: [heldId], approvalId });
          return pending ? this.withdraw(pending) : this.fresh(row.sendId);
        }
        const held = this.move(row, { state: "held", heldIds: [heldId], approvalId });
        if (!held) return this.fresh(row.sendId);
        // one card per email: an owner Send already given approves this exact hold at once (4.4)
        // the release was decided just before this call (own-turn decide, rule A's released(), the owner's Send or Retry): not a re-approve
        if (held.receipt && !held.receipt.used && releasedFor(held)) return (await this.approve(held, true)).row ?? this.fresh(row.sendId);
        return held;
      }
      case "refused": {
        this.refusal(outcome.code, row.botId, outcome.error?.fields);
        return this.settle(row, row.ownerSent ? "approved_unsent" : "refused", { code: outcome.code }) ?? this.fresh(row.sendId);
      }
      case "uncertain": return this.uncertain(row, { code: outcome.reason }) ?? this.fresh(row.sendId);
      case "local_refused": return this.landRefused(row.sendId);
      default: return assertNever(outcome);
    }
  }

  /** r7 F1b: where a `dispatching` row lands when the call was refused locally (nothing was sent). Chosen from the fresh row, in order; a lost
   *  CAS (a Stop, Remove or account-off landed after the read) reads again and applies the table again (Stop flags a row at most once). */
  private landRefused(sendId: string, origin: string | null = null): SendRow {
    let current = this.fresh(sendId);
    for (let pass = 0; pass < 3; pass++) {
      if (current.state !== "dispatching") return current;
      const next = current.stopRequested ? this.settle(current, "withdrawn", { code: "stopped" })
        : current.attempts.length > 0 ? this.move(current, { state: "approved_unsent", code: "owner_check", dueAt: null })
        : current.ownerSent ? this.move(current, { state: "awaiting_owner", ownerSent: false, receipt: null, dueAt: null })
        // MAIN r7 point 2 (Opus r7 High 1): a row released only by its own-turn No limits receipt keeps its origin mark here too (rule A reads it)
        : this.move(current, { state: "prepared", dueAt: this.now() + FENCE_RETRY_MS, ...(origin === ORIGIN_ORDER || (noLimitsSend(current) && directMark(origin)) ? { why: origin } : {}) });
      if (next) return next;
      current = this.fresh(sendId);
    }
    return current;
  }

  // ---- owner answers -----------------------------------------------------------------------------------------------------------

  /** The owner pressed Send on the card that showed `revision`. A second click (or the other device) sees the row as it now is (F5). */
  async ownerSend(sendId: string, revision: number, device = "desktop"): Promise<AnswerResult> {
    const row = this.store.getSend(sendId);
    if (!row) return { status: "stale", row: null };
    if (row.revision !== revision) return { status: "stale", row };
    const receipt: OwnerReceipt = { sendId, payloadHash: row.payloadHash, revision, at: this.now(), device, used: false };
    // r4 section 2 / r6: the fence also answers every owner Send: try later, no Flux call, nothing moved
    if ((this.frozen(row) || this.held(row.botId)) && (["awaiting_owner", "held", "approved_unsent", "unknown_expired"] as SendState[]).includes(row.state)) return { status: "retry_later", row };
    switch (row.state) {
      case "awaiting_owner": {
        // H82 E2: a staged card on a running server whose source changed since it was shown (not the owner's alone any more, thread gone)
        // moves nothing: the row ends withdrawn(source_changed), never dispatched
        if (!this.ownTurn(row) && this.options.coldSourceOk && !this.options.coldSourceOk(row.botId, row.threadId)) return { status: "done", row: this.endForSource(row) ?? this.fresh(sendId) };
        // the receipt stays unused until a hold consumes it: a 202 for this dispatch is approved at once with it (one card per email)
        const next = this.move(row, { state: "dispatching", ownerSent: true, receipt, why: "owner_send", dueAt: null, dispatchedAt: this.now() });
        if (!next) return { status: "stale", row: this.store.getSend(sendId) };
        this.trustRecipients(next);
        // R5 / ASTRA :20735 E2: the source is read again at the release boundary of a send no turn holds
        return { status: "done", row: await this.dispatch(next, this.ownerSource(next)) };
      }
      case "held": {
        const next = this.move(row, { ownerSent: true, receipt, why: "owner_send" });
        if (!next) return { status: "stale", row: this.store.getSend(sendId) };
        this.trustRecipients(next);
        return this.approve(next);
      }
      case "approved_unsent": return this.retry(row, true);
      case "unknown_expired": return this.resend(row);
      default: return { status: "done", row };
    }
  }

  /** Approving trusts that exact address (3.3); never a domain. */
  private trustRecipients(row: SendRow): void {
    if (row.inboxId.startsWith("mbx_")) return;
    const addresses = row.kind === "reply" && row.summary.replySource ? [row.summary.replySource.from.toLowerCase(), ...row.summary.cc] : [...row.summary.to, ...row.summary.cc];
    this.store.tx(() => { for (const address of addresses) if (!this.store.isApproved(row.botId, address)) this.store.addTrusted(row.botId, address, "allow", "approval", this.now()); });
  }

  /** 4.4, Flux-held: the exact held-id check against #20's frozen text and attachment hashes, then #21 naming exactly those holds. */
  async approve(row: SendRow, dispatched = false): Promise<AnswerResult> {
    if (!row.approvalId) return { status: "refresh", row, reason: "moved" };
    // MAIN-RULING :32363: a No limits hold that released() does not release (spend wake, tick E9, reconcile) asks instead. `dispatched`:
    // the hold Flux made for the call this row's release just sent (landSend), whose release was decided right before the call
    if (!dispatched && !row.ownerSent && noLimitsSend(row) && !this.released(row)) {
      if (!this.sourceGone(row)) return { status: "done", row: this.askInstead(row) };
      if (this.frozen(row) || this.held(row.botId)) return { status: "retry_later", row };
      return { status: "done", row: await this.threadGone(row) ?? this.fresh(row.sendId) };
    }
    if (this.frozen(row) || this.held(row.botId)) return { status: "retry_later", row };
    const ownerRef = this.refOf(row.botId);
    return this.locks.exclusive(row.inboxId, async (): Promise<AnswerResult> => {
      if (this.frozen(this.fresh(row.sendId))) return { status: "retry_later", row: this.fresh(row.sendId) };
      const detail = await this.client.getApproval({ kind: "owner", expectOwnerRef: ownerRef }, row.approvalId!);
      let current = this.fresh(row.sendId);
      if (this.frozen(current)) return { status: "retry_later", row: current };
      if (current.state !== "held") return { status: "done", row: current };
      if (detail.kind === "refused" && detail.status === 404) return { status: "done", row: this.uncertain(current) ?? this.fresh(row.sendId) };
      if (detail.kind !== "ok") { if (detail.kind === "refused") this.refusal(detail.code); return { status: "retry_later", row: current }; }
      const approving: SendRow[] = [];
      for (const held of detail.body.held ?? []) {
        const local = this.store.sendForHeld(held.id, held.client_reference);
        if (!local) return { status: "refresh", row: current, reason: "unknown_held" };
        if (local.state === "declined" || local.state === "refused" || local.state === "withdrawn" || local.state === "withdraw_pending" || local.state === "expired") {
          const gone = await this.client.withdrawHeld(this.ownerFor(row.botId), held.id);
          if (!(gone.kind === "ok" || (gone.kind === "refused" && gone.status === 404))) return { status: "refresh", row: current, reason: "moved" };
          continue;
        }
        if (local.state !== "held") return { status: "refresh", row: current, reason: "moved" };
        // Flux groups holds by recipient. H82 rule H: each hold needs its own answer; a later receipt never releases an older hold.
        if (local.receipt?.used || (!local.ownerSent && !(dispatched && local.sendId === row.sendId) && !this.released(local))) { this.waitsOnSibling(current, local.sendId); return { status: "waiting_sibling", row: current, siblingSendId: local.sendId }; }
        if (!this.matchesFrozen(local, held)) return { status: "refresh", row: current, reason: "content_mismatch" };
        approving.push(local);
      }
      if (!approving.some(local => local.sendId === current.sendId)) return { status: "refresh", row: current, reason: "unknown_held" };
      // E2 (ASTRA :22013): a hold no turn holds is released only while its source is still the owner's alone; a changed source withdraws it
      // MAIN-RULING :35078 Q2 (A4/Q3): a hold whose text holds a secret-shaped value is withdrawn the same way, the owner's Send included
      const gone = approving.filter(local => this.sourceGone(local) || this.secretHeldBack(local));
      if (gone.length > 0) {
        for (const local of gone) { const pending = this.move(local, { state: "withdraw_pending", code: this.sourceGone(local) ? "source_changed" : "secret_shaped", dueAt: null }); if (pending) await this.withdraw(pending); }
        return { status: "done", row: this.fresh(row.sendId) };
      }
      // H69: Flux releases the whole group at once, so the owner's daily rule needs room for all of it (nothing moved, no Flux call)
      if (this.dayFull(approving)) return { status: "retry_later", row: current };
      // one CAS per row into approving; any that moved stops the approve before the call
      const moved: SendRow[] = [];
      // Only a definitive non-send may put an unused receipt back on the next tick.
      const restoreHeld = (code?: string) => {
        for (const local of moved) {
          const fresh = this.fresh(local.sendId);
          // a Stop that landed during the call (stop() flags approving rows) withdraws the hold; the receipt never comes back
          if (fresh.state === "approving") this.move(fresh, fresh.stopRequested ? { state: "withdraw_pending", code: "stopped", receipt: null, dueAt: this.now() } : {
            state: "held", code: code ?? fresh.code, receipt: fresh.receipt ? { ...fresh.receipt, used: false } : null,
          });
        }
      };
      for (const local of approving) {
        // H69: the release counts in the day it reaches Flux (leavesToday, on the approve request below)
        const next = this.move(local, { state: "approving", receipt: local.receipt ? { ...local.receipt, used: true } : null });
        if (!next) { restoreHeld(); return { status: "refresh", row: this.fresh(row.sendId), reason: "moved" }; }
        moved.push(next);
      }
      const heldIds = moved.flatMap(local => local.heldIds);
      // E2 at the release boundary (after the spend authorisation, immediately before #21): a changed source or a Stop makes no request (back to held or withdrawn below)
      const answer = await withEmailSpendBot(row.botId, () => this.client.approve(row.approvalId!, heldIds, ownerRef, () => !moved.some(local => this.sourceGone(local) || this.fresh(local.sendId).stopRequested) && this.leavesToday(moved)));
      if (answer.kind === "ok") {
        for (const local of moved) {
          const fresh = this.fresh(local.sendId);
          if (fresh.state !== "approving") continue;
          const entry = (answer.body.sends ?? []).find(send => fresh.heldIds.includes(send.held_id));
          if (!entry) this.uncertain(fresh);
          else if (entry.status === "sent") this.sent(fresh, entry.message_id ?? null);
          else this.move(fresh, { state: "approved_unsent", code: entry.check ?? entry.status });
        }
      } else if (notSent(answer) || (answer.kind === "refused" && answer.code !== "approval_not_pending")) {
        const code = answer.kind === "refused" ? answer.code : undefined;
        const holdWait = code === "spend_limit" || code === "approval_scope_mismatch";
        if (code && !holdWait) this.refusal(code);
        if (code && !holdWait && answer.kind === "refused" && fluxEmailAnswer(answer.status, code).kind !== "transient") {
          for (const local of moved) {
            const fresh = this.fresh(local.sendId);
            if (fresh.state === "approving") this.settle(fresh, "refused", { code });
          }
          return { status: "done", row: this.fresh(row.sendId) };
        }
        restoreHeld(code === "approval_scope_mismatch" ? undefined : code);
        if (code === "approval_scope_mismatch") return { status: "refresh", row: this.fresh(row.sendId), reason: "scope_mismatch" };
        return { status: "retry_later", row: this.fresh(row.sendId) };
      } else {
        // no answer, or approval_not_pending (F7): read-only reconcile of #20 and the delivery events, never a second approve
        for (const local of moved) { const fresh = this.fresh(local.sendId); if (fresh.state === "approving") this.uncertain(fresh); }
      }
      current = this.fresh(row.sendId);
      return { status: "done", row: current };
    });
  }

  /** The frozen hold is exactly the row's frozen payload: recipients, subject, text and the attachment SHA-256 list. */
  private matchesFrozen(row: SendRow, held: HeldMessage): boolean {
    const draft = partsDraft(row.kind, this.store.getPayload(row.sendId));
    const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, index) => value === b[index]);
    if ((held.text ?? "") !== draft.text) return false;
    if (row.kind === "send") {
      if ((held.subject ?? "") !== draft.subject) return false;
      if (!same(normalizeAddresses(held.to ?? []), normalizeAddresses(draft.to))) return false;
    }
    if (!same(normalizeAddresses(held.cc ?? []), normalizeAddresses(draft.cc))) return false;
    return same((held.attachments ?? []).map(file => file.sha256), row.summary.attachments.map(file => file.sha256));
  }

  /** approved_unsent: Retry. A Flux hold that failed a check is retried with #32 under its approval; a Murage-held send refused after Send
   * goes out again with the SAME Idempotency-Key (r2.5: Flux stores only 2xx answers, so a refusal such as 503 capability_unavailable left
   * nothing under it; a new key on retry is never minted). #32 keeps its key until Flux answered one 2xx (send_failed is stored for 24 h,
   * so only then does the next owner Retry need the next key). */
  async retry(row: SendRow, owner = false): Promise<AnswerResult> {
    const day = owner ? ORIGIN_DIRECT : null; // Sean 2026-12-09: the owner's Send (never the spend-wait replay) passes the daily rule
    if (row.state !== "approved_unsent") return { status: "done", row };
    if (this.secretHeldBack(row)) {
      const pending = this.move(row, { state: "withdraw_pending", code: "secret_shaped", dueAt: null });
      return { status: "done", row: pending ? await this.withdraw(pending) : this.fresh(row.sendId) };
    }
    if (this.held(row.botId)) return { status: "retry_later", row };
    // E2: a retry no turn holds (the owner's tap, the spend wake) moves nothing while the source is not valid; the row keeps today's ending (page 8)
    if (this.sourceGone(row)) return { status: "retry_later", row };
    // H69: the owner's Retry and the spend-wait replay both leave through here; once the bot's day is full it waits (nothing moved)
    if (this.dayFull([row], day)) return { status: "retry_later", row };
    if (row.heldIds.length > 0 && row.approvalId) {
      const approving = this.move(row, { state: "approving" });
      if (!approving) return { status: "stale", row: this.store.getSend(row.sendId) };
      const attempt = approving.attempts.filter(item => item.route === "#32" && item.answered).length + 1;
      const answer = await withEmailSpendBot(row.botId, () => this.client.retryHeld(approving.heldIds[0], `${sendIdempotencyKey(this.options.installId, row.sendId, row.idemSuffix)}:held:${attempt}`, this.refOf(row.botId), () => !this.sourceGone(approving) && !this.fresh(row.sendId).stopRequested && this.leavesToday([approving], day)));
      const fresh = this.fresh(row.sendId);
      if (fresh.state !== "approving") return { status: "done", row: fresh };
      // E2 at the #32 boundary (after the spend authorisation): a changed source makes no request and lands here too
      // r7 rule 6: refused locally, no request: no attempt (the :held:<n> key stays), back to approved_unsent(owner_check)
      if (notSent(answer)) return { status: "retry_later", row: this.move(fresh, { state: "approved_unsent", code: "owner_check", dueAt: null }) ?? this.fresh(row.sendId) };
      const recorded = this.move(fresh, { attempts: [...fresh.attempts, { suffix: row.idemSuffix, keyId: answer.keyId ?? null, at: this.now(), route: "#32", ...(answer.kind === "ok" ? { answered: true } : {}) }] }) ?? this.fresh(row.sendId);
      if (answer.kind === "ok" && answer.body.status === "sent") return { status: "done", row: this.sent(recorded, answer.body.message_id ?? null) ?? this.fresh(row.sendId) };
      if (answer.kind === "ok") return { status: "done", row: this.move(recorded, { state: "approved_unsent", code: answer.body.check ?? answer.body.status ?? "send_failed" }) ?? this.fresh(row.sendId) };
      // a repeat after a lost answer (Flux #516): the hold is not retryable any more, so read it (#20) and land where it is; never a refusal
      if (answer.kind === "refused" && answer.code === "spend_limit") return { status: "retry_later", row: this.move(recorded, { state: "approved_unsent", code: "spend_limit" }) ?? this.fresh(row.sendId) };
      if (answer.kind === "refused" && answer.code === "held_not_retryable") return { status: "done", row: await this.rereadHold(recorded) };
      if (answer.kind === "refused") { this.refusal(answer.code); return { status: "done", row: this.move(recorded, { state: "approved_unsent", code: answer.code }) ?? this.fresh(row.sendId) }; }
      return { status: "done", row: this.uncertain(recorded) ?? this.fresh(row.sendId) };
    }
    const next = this.move(row, { state: "dispatching", code: null, dueAt: null, dispatchedAt: this.now() });
    if (!next) return { status: "stale", row: this.store.getSend(row.sendId) };
    return { status: "done", row: await this.dispatch(next, this.ownerSource(next), null, day) };
  }

  /** #32 409 held_not_retryable: #20 says where the hold is. sent -> sent; send_failed -> approved_unsent(check); anything else (sending,
   * unreadable) -> approving, settled by the delivery events or the read-only reconcile. */
  private async rereadHold(row: SendRow): Promise<SendRow> {
    const heldId = row.heldIds[0];
    const detail = row.approvalId ? await this.client.getApproval(this.ownerFor(row.botId), row.approvalId) : null;
    const held = detail?.kind === "ok" ? (detail.body.held ?? []).find(item => item.id === heldId) : undefined;
    const current = this.fresh(row.sendId);
    if (current.state !== "approving") return current;
    if (held?.state === "sent") return this.sent(current, null) ?? this.fresh(row.sendId);
    if (held?.state === "send_failed") return this.move(current, { state: "approved_unsent", code: held.check ?? "send_failed", dueAt: null }) ?? this.fresh(row.sendId);
    return this.move(current, { reconcileStep: 0, dueAt: this.now() + RECONCILE_GAPS_MS[0] }) ?? this.fresh(row.sendId);
  }

  /** unknown_expired: the owner's Send is a new send_id (L3: the replacing row is exempt from the identical-payload refusal). The choice is
   * made once (design 4.4: unknown_expired is terminal once the owner chooses; Astra r1 High): in one transaction the original row ends
   * withdrawn(owner_resent), so its card settles and offers no second Send, and a replacement is made only while none exists for it, so a
   * click racing the first, a second device or a stale card can never mint another send_id and Idempotency-Key for the same email. */
  private async resend(row: SendRow): Promise<AnswerResult> {
    if (this.held(row.botId)) return { status: "retry_later", row };
    // E2: no replacement is made and dispatched while the source is not valid
    if (this.sourceGone(row)) return { status: "retry_later", row };
    const parts = this.store.getPayload(row.sendId);
    const draft = partsDraft(row.kind, parts);
    const made = this.store.tx((): { old: SendRow; next: SendRow } | null => {
      if (this.store.sendReplacing(row.sendId)) return null;
      const old = this.store.casSend(row.sendId, row.revision, { state: "withdrawn", code: "owner_resent", dueAt: null, settledAt: this.now() }, this.now());
      if (!old) return null;
      const fresh = this.newRow({ botId: row.botId, generation: row.generation, threadId: row.threadId, draft, replySource: row.summary.replySource }, row.inboxId, row.payloadHash, row.sendId);
      const receipt: OwnerReceipt = { sendId: fresh.sendId, payloadHash: fresh.payloadHash, revision: 1, at: this.now(), device: "desktop", used: false };
      // MAIN-RULING :35078 Q2: the owner's own order stays the owner's own when resent (the mark is the row's, not the turn's)
      const next: SendRow = { ...fresh, summary: keepOwnerSecret(row, fresh.summary), state: "dispatching", ownerSent: true, receipt, why: "owner_send", dueAt: null, dispatchedAt: this.now() };
      this.store.insertSend(next);
      this.store.putPayload(next.sendId, parts);
      return { old, next };
    });
    if (!made) return { status: "stale", row: this.store.getSend(row.sendId) };
    // the original card settles now; no outcome is reported for it (the bot hears the replacement's)
    try { this.options.onChange?.(made.old); } catch { /* views only */ }
    return { status: "done", row: await this.dispatch(made.next, this.ownerSource(made.next)) };
  }

  /** Don't send (also a dismissed card or a deleted thread, Fable M3). */
  async dontSend(sendId: string, revision: number): Promise<AnswerResult> {
    const row = this.store.getSend(sendId);
    if (!row) return { status: "stale", row: null };
    if (row.revision !== revision) return { status: "stale", row };
    if (row.state === "awaiting_owner" || row.state === "prepared") return { status: "done", row: this.settle(row, "declined") ?? this.fresh(sendId) };
    if (row.state === "held" || row.state === "approved_unsent") {
      const pending = this.move(row, { state: "withdraw_pending", code: "declined", dueAt: null });
      return { status: "done", row: pending ? await this.withdraw(pending) : this.fresh(sendId) };
    }
    if (row.state === "unknown_expired") return { status: "done", row: (row.stopRequested ? this.settle(row, "withdrawn", { code: "stopped" }) : this.settle(row, "declined", { code: "owner_declined" })) ?? this.fresh(sendId) };
    return { status: "done", row };
  }

  /** Edit (M2): never mutates a row. A new row (fresh send_id, hash and key, `replaces`) waits for its own Send; the old one is withdrawn. */
  async edit(sendId: string, revision: number, draft: EmailDraft): Promise<{ status: "done"; row: SendRow; replaced: SendRow } | { status: "stale"; row: SendRow | null }> {
    const row = this.store.getSend(sendId);
    if (!row || row.revision !== revision || !(["awaiting_owner", "held", "approved_unsent"] as SendState[]).includes(row.state)) return { status: "stale", row };
    const made = this.store.tx(() => {
      const old = this.store.casSend(row.sendId, row.revision, { state: "withdraw_pending", code: "edited", receipt: null, dueAt: null }, this.now());
      if (!old) return null;
      const made = this.newRow({ botId: row.botId, generation: row.generation, threadId: row.threadId, draft, replySource: row.summary.replySource }, row.inboxId, payloadHash(draft), row.sendId);
      const fresh: SendRow = { ...made, summary: keepOwnerSecret(row, made.summary), state: "awaiting_owner", why: row.why, sourceRoutine: row.sourceRoutine };
      this.store.insertSend(fresh);
      this.store.putPayload(fresh.sendId, draftParts(draft));
      return { old, fresh };
    });
    if (!made) return { status: "stale", row: this.store.getSend(sendId) };
    try { this.options.onChange?.(made.old); this.options.onChange?.(made.fresh); } catch { /* views only */ }
    const replaced = await this.withdraw(made.old);
    return { status: "done", row: made.fresh, replaced };
  }

  // ---- Stop, withdrawal, expiry, removal (4.5) ---------------------------------------------------------------------------------

  /** Stop on the turn that made them: open rows of that generation are withdrawn; in-flight and uncertain rows gain stop_requested. */
  async stop(botId: string, generation: number): Promise<SendRow[]> {
    const pending = this.store.tx(() => {
      const out: SendRow[] = [];
      for (const row of this.store.sendsOfGeneration(botId, generation)) {
        if (row.state === "prepared" || row.state === "awaiting_owner" || row.state === "held") {
          const next = this.store.casSend(row.sendId, row.revision, { state: "withdraw_pending", code: "stopped", receipt: null, dueAt: null }, this.now());
          if (next) out.push(next);
        } else if ((row.state === "dispatching" || row.state === "approving" || row.state === "unknown" || row.state === "unknown_expired") && !row.stopRequested) {
          this.store.casSend(row.sendId, row.revision, { stopRequested: true }, this.now());
        }
      }
      return out;
    });
    const done: SendRow[] = [];
    for (const row of pending) { try { this.options.onChange?.(row); } catch { /* views only */ } done.push(await this.withdraw(row)); }
    return done;
  }

  /** withdraw_pending: #23 for each Flux hold (204 or 404 = gone), then withdrawn(reason) or declined. 409 held_not_withdrawable (L1): the
   * hold is already sending or sent because an approve raced; read #20 and end as approving or sent, never retry for ever. */
  async withdraw(row: SendRow): Promise<SendRow> {
    if (row.state !== "withdraw_pending") return row;
    for (const heldId of row.heldIds) {
      const answer = await this.client.withdrawHeld({ kind: "bot", botId: row.botId, inboxId: row.inboxId }, heldId);
      if (answer.kind === "ok" || (answer.kind === "refused" && (answer.status === 404 || answer.code === "held_not_found"))) continue;
      const current = this.fresh(row.sendId);
      if (current.state !== "withdraw_pending") return current;
      if (answer.kind === "refused" && answer.code === "held_not_withdrawable") {
        const hold = row.approvalId ? await this.client.getApproval({ kind: "bot", botId: row.botId, inboxId: row.inboxId }, row.approvalId) : null;
        const state = hold?.kind === "ok" ? hold.body.held?.find(held => held.id === heldId)?.state : undefined;
        const latest = this.fresh(row.sendId);
        if (latest.state !== "withdraw_pending") return latest;
        if (state === "sent") return this.sent(latest, null) ?? this.fresh(row.sendId);
        // sending, or unreadable: approving, settled by the delivery events or the read-only reconcile
        return this.move(latest, { state: "approving", reconcileStep: 0, dueAt: this.now() + RECONCILE_GAPS_MS[0] }) ?? this.fresh(row.sendId);
      }
      const tries = current.reconcileStep;
      return this.move(current, { reconcileStep: tries + 1, dueAt: this.now() + WITHDRAW_RETRY_MS[Math.min(tries, WITHDRAW_RETRY_MS.length - 1)] }) ?? this.fresh(row.sendId);
    }
    const current = this.fresh(row.sendId);
    if (current.state !== "withdraw_pending") return current;
    return (current.code === "declined" ? this.settle(current, "declined") : this.settle(current, "withdrawn", { code: current.code ?? "stopped" })) ?? this.fresh(row.sendId);
  }

  private frozen(row: SendRow): boolean { return isFrozen(this.store, row.botId, row.inboxId); }

  /** r4 section 3: a direct #20 read of a frozen hold with the retired key. sent, send_failed, expired and cancelled settle; sending and
   *  approved go to the read-only reconcile; pending stays held until the next read; an unreadable hold keeps its credential and backs off. */
  private async rereadFrozen(row: SendRow): Promise<SendRow> {
    if (row.state !== "held") return row;
    const at = this.now();
    const lastRead = row.createdAt + HOLD_LIFETIME_MS;
    const nextAfterRead = (): number => { const periodic = at + FROZEN_REREAD_MS; return lastRead > at && lastRead < periodic ? lastRead : periodic; };
    const detail = row.approvalId ? await this.client.getApproval({ kind: "bot", botId: row.botId, inboxId: row.inboxId }, row.approvalId) : null;
    const current = this.fresh(row.sendId);
    if (current.state !== "held") return current;
    if (!detail || detail.kind !== "ok") {
      if (at >= lastRead + FROZEN_UNREADABLE_LIMIT_MS) return this.settle(current, "unknown_expired") ?? this.fresh(row.sendId);
      const gap = FROZEN_UNREADABLE_BACKOFF_MS[Math.min(current.reconcileStep, FROZEN_UNREADABLE_BACKOFF_MS.length - 1)]!;
      return this.move(current, { reconcileStep: Math.min(current.reconcileStep + 1, FROZEN_UNREADABLE_BACKOFF_MS.length), dueAt: at + gap }) ?? this.fresh(row.sendId);
    }
    const held = (detail.body.held ?? []).find(item => item.client_reference === current.sendId || current.heldIds.includes(item.id));
    const state = held?.state ?? detail.body.state ?? "";
    if (state === "sent") { const messageId = (held as { message_id?: unknown } | undefined)?.message_id; return this.sent(current, typeof messageId === "string" ? messageId : null) ?? this.fresh(row.sendId); }
    if (state === "send_failed") return this.move(current, { state: "approved_unsent", code: "send_failed", dueAt: null }) ?? this.fresh(row.sendId);
    if (state === "expired") return this.settle(current, "expired") ?? this.fresh(row.sendId);
    if (state === "cancelled" || state === "withdrawn") return this.settle(current, "withdrawn", { code: "cancelled" }) ?? this.fresh(row.sendId);
    if (state === "sending" || state === "approved") return this.move(current, { state: "approving", reconcileStep: 0, dueAt: at }) ?? this.fresh(row.sendId);
    return this.move(current, { reconcileStep: 0, dueAt: nextAfterRead() }) ?? this.fresh(row.sendId);
  }

  /** 72 h: Flux expires the hold; a Murage-held card waits the same 72 h. */
  expire(): SendRow[] {
    const cutoff = this.now() - HOLD_LIFETIME_MS;
    const out: SendRow[] = [];
    // r4 section 3: a frozen hold is never expired by age alone; the tick reads it (rereadFrozen)
    for (const row of this.store.sendsInStates(["held", "awaiting_owner"])) if (row.createdAt <= cutoff && !(row.state === "held" && this.frozen(row))) { const next = row.state === "awaiting_owner" ? this.endWithLine(row, "expired") : this.settle(row, "expired"); if (next) out.push(next); }
    // r7: a bot send held `prepared` by the owner fence for 72 h is never sent days late
    // H82 R0: so does a cold prepared row that is not a spend wait
    for (const row of this.store.sendsInStates(["prepared"])) if (row.createdAt <= cutoff && (this.held(row.botId) || (row.code !== "spend_limit" && !this.ownTurn(row)))) { const next = this.endWithLine(row, "expired", { code: "owner_unproven" }); if (next) out.push(next); }
    return out;
  }

  /** Remove, bot deleted, or account off: every open row ends withdrawn(reason) (Flux cancels the approvals and discards the holds). */
  withdrawAllForBot(botId: string, reason: "inbox_removed" | "bot_deleted" | "account_off"): SendRow[] {
    const out: SendRow[] = [];
    for (const row of this.store.sendsOfBot(botId, OPEN_SEND_STATES)) { const next = this.settle(row, "withdrawn", { code: reason }); if (next) out.push(next); }
    return out;
  }

  /** EMAIL-ACCOUNT-CHANGE: only the sends that never reached Flux (prepared, awaiting_owner) end withdrawn(reason). Every other open row
   *  may already be in flight or held on the old account: it keeps its state, so a late answer still lands, the reconcile reads it and the
   *  open row keeps blocking a duplicate. */
  withdrawUndispatchedForBot(botId: string, reason: "account_off"): SendRow[] {
    const out: SendRow[] = [];
    for (const row of this.store.sendsOfBot(botId, ["prepared", "awaiting_owner"])) { const next = this.settle(row, "withdrawn", { code: reason }); if (next) out.push(next); }
    return out;
  }

  // ---- uncertain sends: read-only reconcile (9.1)------------------------------------------------------------------------------

  /** Reads #11 by client_reference, the pending approvals (#19, #20) and the delivery events; never sends, never approves. */
  async reconcile(row: SendRow, keepSchedule = false): Promise<SendRow> {
    if (row.inboxId.startsWith("mbx_") || (row.state !== "unknown" && row.state !== "approving")) return row;
    let readable = true;
    const messages = await this.client.listMessages({ kind: "bot", botId: row.botId, inboxId: row.inboxId }, row.inboxId, { client_reference: row.sendId, direction: "outbound" });
    if (messages.kind === "ok") {
      const found = messages.body.data.find(message => message.client_reference === row.sendId) ?? messages.body.data[0];
      if (found) return this.sent(this.fresh(row.sendId), found.id) ?? this.fresh(row.sendId);
    } else readable = false;
    const fromEvents = this.fromEvents(this.fresh(row.sendId));
    if (fromEvents) return fromEvents;
    if (this.frozen(row) && row.approvalId) {
      // The current owner's pending list cannot describe an old account's hold.
      // Keep reading its exact approval with the database-named retired key.
      const detail = await this.client.getApproval({ kind: "bot", botId: row.botId, inboxId: row.inboxId }, row.approvalId);
      const current = this.fresh(row.sendId);
      if (current.state !== row.state) return current;
      if (detail.kind === "ok") {
        const held = detail.body.held?.find(item => item.client_reference === current.sendId || current.heldIds.includes(item.id));
        const state = held?.state ?? detail.body.state;
        if (state === "sent") return this.sent(current, null) ?? this.fresh(row.sendId);
        if (state === "send_failed") return this.move(current, { state: "approved_unsent", code: "send_failed", dueAt: null }) ?? this.fresh(row.sendId);
        if (state === "expired") return this.settle(current, "expired") ?? this.fresh(row.sendId);
        if (state === "cancelled" || state === "withdrawn") return this.settle(current, "withdrawn", { code: "cancelled" }) ?? this.fresh(row.sendId);
      } else readable = false;
    }
    if (row.state === "unknown" && !this.frozen(row)) {
      const pending = await this.client.listApprovals(this.ownerFor(row.botId), { state: "pending", inbox_id: row.inboxId });
      if (pending.kind === "ok") {
        for (const approval of pending.body.data) {
          const detail = await this.client.getApproval(this.ownerFor(row.botId), approval.id);
          if (detail.kind !== "ok") { readable = false; continue; }
          const held = (detail.body.held ?? []).find(item => item.client_reference === row.sendId);
          if (!held) continue;
          const current = this.fresh(row.sendId);
          if (current.state !== "unknown") return current;
          if (held.state === "send_failed") return this.move(current, { state: "approved_unsent", heldIds: [held.id], approvalId: approval.id, code: "send_failed", dueAt: null }) ?? this.fresh(row.sendId);
          if (current.stopRequested) { const pendingRow = this.move(current, { state: "withdraw_pending", code: "stopped", heldIds: [held.id], approvalId: approval.id }); return pendingRow ? this.withdraw(pendingRow) : this.fresh(row.sendId); }
          if (current.receipt?.used) continue;
          const recovered = this.move(current, { state: "held", heldIds: [held.id], approvalId: approval.id, dueAt: null, code: null }) ?? this.fresh(row.sendId);
          return noLimitsSend(recovered) ? (await this.approve(recovered)).row ?? recovered : recovered;
        }
      } else readable = false;
    }
    const current = this.fresh(row.sendId);
    if (current.state !== row.state) return current;
    // SR20: an extra read (after a key change) never moves the row along its ladder, so it never ends it early
    if (keepSchedule) return current;
    const step = current.reconcileStep + 1;
    if (step >= RECONCILE_GAPS_MS.length && readable) {
      // nothing found by the 2 h read: the owner decides (Send = a new send_id, Don't send); a stopped row ends withdrawn(stopped)
      return (current.stopRequested ? this.settle(current, "withdrawn", { code: "stopped" }) : this.settle(current, "unknown_expired")) ?? this.fresh(row.sendId);
    }
    const gap = step >= RECONCILE_GAPS_MS.length ? 300_000 : RECONCILE_GAPS_MS[step];
    return this.move(current, { reconcileStep: Math.min(step, RECONCILE_GAPS_MS.length - 1), dueAt: this.now() + gap }) ?? this.fresh(row.sendId);
  }

  private fromEvents(row: SendRow): SendRow | null {
    for (const event of this.store.eventsFor(row.sendId)) {
      if (event.type === "email.message.sent") return this.sent(row, typeof event.data.message_id === "string" ? event.data.message_id : null) ?? this.fresh(row.sendId);
      if (event.type === "email.held.send_failed") return this.move(row, { state: "approved_unsent", code: typeof event.data.check === "string" ? event.data.check : "send_failed", heldIds: event.heldId ? [event.heldId] : row.heldIds, dueAt: null }) ?? this.fresh(row.sendId);
    }
    return null;
  }

  // ---- events, timers, boot ----------------------------------------------------------------------------------------------------

  /** One event from #28 (deduplicated by eev_ id). */
  applyEvent(event: { id: string; type: string; inbox_id?: string; bot_id?: string; created?: string; data?: Record<string, unknown> }): SendRow | null {
    const data = event.data ?? {};
    const clientReference = typeof data.client_reference === "string" ? data.client_reference : null;
    const heldId = typeof data.held_id === "string" ? data.held_id : null;
    const fresh = this.store.recordEvent({ eventId: event.id, type: event.type, inboxId: event.inbox_id ?? null, botId: event.bot_id ?? null, clientReference, heldId, created: event.created ?? null, data }, this.now());
    if (!fresh) return null;
    const row = heldId || clientReference ? this.store.sendForHeld(heldId ?? "", clientReference) : null;
    if (!row) return null;
    switch (event.type) {
      case "email.message.sent":
        return (["unknown", "approving", "dispatching", "withdraw_pending"] as SendState[]).includes(row.state) ? this.sent(row, typeof data.message_id === "string" ? data.message_id : null) : row;
      case "email.held.send_failed":
        return (["approving", "held", "unknown"] as SendState[]).includes(row.state)
          ? this.move(row, { state: "approved_unsent", code: typeof data.check === "string" ? data.check : "send_failed", heldIds: heldId ? [heldId] : row.heldIds, dueAt: null })
          : row;
      case "email.approval.resolved": {
        const state = typeof data.state === "string" ? data.state : "";
        if (row.state === "held" && state === "expired") return this.settle(row, "expired");
        if (row.state === "held" && state === "cancelled") return this.settle(row, "withdrawn", { code: "cancelled" });
        return row;
      }
      case "email.message.bounced": case "email.message.complained": case "email.message.rejected": {
        const recipient = typeof data.recipient === "string" ? data.recipient.toLowerCase() : null;
        const kind = event.type.slice("email.message.".length);
        if (recipient) this.store.noteComplaintOrBounce(row.botId, recipient, this.now());
        const note = [row.deliveryNote, `${kind}${recipient ? `:${recipient}` : ""}`].filter(Boolean).join(";");
        const next = this.move(row, { deliveryNote: note });
        // every recipient bounced: the bot hears not_sent (a delivery note, not a send state)
        const bounced = new Set(note.split(";").filter(item => item.startsWith("bounced:") || item.startsWith("rejected")).map(item => item.split(":")[1] ?? "*"));
        const recipients = [...row.summary.to, ...row.summary.cc];
        if (next && next.state === "sent" && (bounced.has("*") || (recipients.length > 0 && recipients.every(address => bounced.has(address))))) {
          try { this.options.onOutcome?.({ sendId: next.sendId, botId: next.botId, threadId: next.threadId, ref: emailRef(next.sendId), outcome: "not_sent", state: next.state, code: kind }); } catch { /* as above */ }
        }
        return next;
      }
      default: return row;
    }
  }

  /** F24, after an expired event cursor: rows still `held` whose approval left Flux's pending list (#19) are read again (#20): expired and
   *  cancelled settle, a sent hold settles sent, anything else goes to the read-only reconcile. Uncertain rows are reconciled now. Never
   *  sends, never approves. */
  async afterEventGap(pendingApprovalIds: ReadonlySet<string>): Promise<void> {
    for (const row of this.store.sendsInStates(["held", "unknown", "approving"])) {
      if (row.inboxId.startsWith("mbx_")) continue;
      const current = this.fresh(row.sendId);
      if (current.state === "unknown" || current.state === "approving") { await this.reconcile(current); continue; }
      if (current.state === "held" && this.frozen(current)) { await this.rereadFrozen(current); continue; } // r4 section 3: missing from B's pending list means nothing
      if (current.state !== "held" || !current.approvalId || pendingApprovalIds.has(current.approvalId)) continue;
      const detail = await this.client.getApproval(this.ownerFor(current.botId), current.approvalId);
      if (detail.kind !== "ok") continue;
      const latest = this.fresh(row.sendId);
      if (latest.state !== "held") continue;
      const held = (detail.body.held ?? []).find(item => item.client_reference === latest.sendId || latest.heldIds.includes(item.id));
      const state = held?.state ?? detail.body.state ?? "";
      if (state === "expired") this.settle(latest, "expired");
      else if (state === "cancelled" || state === "withdrawn") this.settle(latest, "withdrawn", { code: "cancelled" });
      else if (state === "sent") { const messageId = (held as { message_id?: unknown } | undefined)?.message_id; this.sent(latest, typeof messageId === "string" ? messageId : null); }
      else if (state === "send_failed") this.move(latest, { state: "approved_unsent", code: "send_failed", dueAt: null });
      else this.move(latest, { state: "approving", reconcileStep: 0, dueAt: this.now() });
    }
  }

  private spendReplay: Promise<void> | null = null;
  private spendReplayAfter = "";
  /** Only definite local non-sends are replayed. An uncertain send is never
   * reissued here. Every replay passes the live gate with the same identity. */
  replaySpendWaits(): Promise<void> {
    if (this.spendReplay) return this.spendReplay;
    const run = async () => {
      const page = this.store.spendWaits(this.spendReplayAfter, 50);
      for (const row of page) {
        this.spendReplayAfter = row.sendId;
        if (row.state === "held") await this.approve(row);
        else if (row.state === "approved_unsent") await this.retry(row);
        // H82 SPEND WAKE: one rule with boot and tick: rule A releases a receipt for this payload, any other row is decided cold now
        // H69: once the bot's day is full the row stays parked
        else if (row.state === "prepared" && !this.dayFull([row])) await this.decide(row);
      }
      if (page.length < 50) this.spendReplayAfter = "";
    };
    this.spendReplay = run().then(() => {}, error => { this.spendReplayAfter = ""; throw error; }).finally(() => { this.spendReplay = null; });
    return this.spendReplay;
  }

  /** Runs what is due: reconciles, withdrawal retries, the 72 h expiry. */
  async tick(): Promise<void> {
    await this.replaySpendWaits();
    // r4 section 3: the freeze makes a held row due at once (its first read), then it keeps its own schedule
    for (const row of this.store.sendsInStates(["held"])) if (row.dueAt === null && this.frozen(row)) this.move(row, { dueAt: this.now() });
    for (const row of this.store.dueSends(this.now())) {
      if (row.inboxId.startsWith("mbx_")) continue;
      const current = this.fresh(row.sendId);
      if (current.state === "unknown" || current.state === "approving") await this.reconcile(current);
      else if (current.state === "withdraw_pending") await this.withdraw(current);
      else if (current.state === "prepared" && current.code !== "spend_limit" && this.ownTurn(current)) await this.decide(current, current.why === "waiting_ask");
      else if (current.state === "held" && this.frozen(current)) await this.rereadFrozen(current);
    }
    // H82 rule W: retry cold rows in creation order, including rows with an old fence deadline.
    for (const row of this.store.sendsInStates(["prepared"])) {
      const current = this.fresh(row.sendId);
      if (current.state === "prepared" && current.code !== "spend_limit" && !this.ownTurn(current)) await this.decide(current, current.why === "waiting_ask").catch(error => this.options.log?.(`email cold decide: ${error instanceof Error ? error.message : String(error)}`));
    }
    // E9: a hold with its own unused receipt that waited on a sibling is approved again each tick (approve() drops ended siblings)
    for (const row of this.store.sendsInStates(["held"])) {
      if (!row.receipt || row.receipt.used || !releasedFor(row) || this.frozen(row)) continue;
      let result: AnswerResult;
      try { result = await this.approve(row); } catch (error) { this.options.log?.(`email sibling re-approve: ${error instanceof Error ? error.message : String(error)}`); continue; }
      if (result.status !== "waiting_sibling") try { this.approvals.updateProgress(row.sendId, { waitingSibling: null }); } catch { /* no queue item */ }
    }
    this.expire();
  }

  /** E9: every approve() that waits on an older hold (owner answer, submit, spend wake, tick) marks the wait and shows the existing note. */
  private waitsOnSibling(row: SendRow, siblingSendId: string): void {
    try { this.approvals.updateProgress(row.sendId, { waitingSibling: siblingSendId }); } catch { /* no queue item: the note below still shows */ }
    try { this.options.onWaitingSibling?.(row.sendId, siblingSendId, row.revision); } catch { /* note only */ }
  }

  /** Boot (before the event reader): `prepared` is re-decided by 3.3 (M3); `dispatching` and `approving` with no recorded answer become
   * `unknown` and are reconciled read-only; `withdraw_pending` is retried. Nothing is reissued under an old identity. */
  async recover(): Promise<void> {
    for (const row of this.store.sendsInStates(["prepared", "dispatching", "approving", "withdraw_pending"])) {
      if (row.inboxId.startsWith("mbx_")) continue;
      if (row.state === "prepared" && row.code === "spend_limit") continue; // replayed by tick below with its original authorization
      else if (row.state === "prepared") await this.decide(row, row.why === "waiting_ask");
      else if (row.state === "withdraw_pending") await this.withdraw(row);
      else if (row.state === "dispatching" || row.dueAt === null) this.uncertain(row); // r8 H8: at boot no call is in flight, so a dispatching row is unanswered whatever its dueAt
    }
    // R1 / E4: a queue item whose row ended (or is missing) leaves; a kill between a row's end and its item's cancel is repaired here
    // only send items: a trust offer's item (email_trust_offer, ref email-trust-...) has no send row and stays (ruling :20535)
    for (const item of this.pendingApprovals()) {
      if (item.call.tool !== "email_send" && item.call.tool !== "email_reply") continue;
      const owner = this.store.getSend(item.ref);
      if (!owner || TERMINAL_SEND_STATES.has(owner.state)) await this.cancelItem(item, "cancelled").catch(error => this.options.log?.(`email ended row item: ${error instanceof Error ? error.message : String(error)}`));
    }
    // read-only reconcile timers resume from their stored due times; whatever fell due while the app was closed runs now, and the 72 h expiry
    await this.tick();
  }

  /** Boot, after recover (9.3, F4): every pending Flux approval of a bound inbox is matched to a local row by client_reference. A hold with
   * no local row (a restore that carried no row, a lost data folder) is adopted as a `held` row with no payload on the bot's main thread:
   * its card says "This email was waiting before the restore" and offers Don't send only. Nothing is ever approved from here. */
  async adoptHolds(threadOf: (botId: string) => string | undefined): Promise<SendRow[]> {
    const adopted: SendRow[] = [];
    // an account-scope owner read: ownerRef() at the call's start (r6 site 6)
    const scope: CredentialRef = { kind: "owner", expectOwnerRef: this.options.client.currentOwnerRef?.() ?? "" };
    const pending = await this.client.listApprovals(scope, { state: "pending" });
    if (pending.kind !== "ok") return adopted;
    for (const approval of pending.body.data) {
      const binding = approval.inbox_id ? this.store.bindingByInbox(approval.inbox_id) : null;
      const threadId = binding ? threadOf(binding.botId) : undefined;
      if (!binding || !threadId) continue;
      const detail = await this.client.getApproval(this.ownerFor(binding.botId), approval.id);
      if (detail.kind !== "ok") continue;
      for (const held of detail.body.held ?? []) {
        if (held.state && held.state !== "pending" && held.state !== "held") continue;
        const ref = typeof held.client_reference === "string" ? held.client_reference : null;
        if (ref && this.store.getSend(ref)) continue;
        if (this.store.sendsInStates(OPEN_SEND_STATES).some(row => row.heldIds.includes(held.id))) continue;
        const now = this.now();
        const row: SendRow = {
          sendId: ref && /^[\w-]{1,80}$/.test(ref) ? ref : uuidv7(now), botId: binding.botId, generation: 0, threadId, inboxId: binding.inboxId!, kind: "send", replyMessageId: null,
          payloadHash: typeof held.content_sha256 === "string" ? held.content_sha256 : "", idemSuffix: 0, state: "held", code: null, why: "adopted",
          summary: { to: [...(held.to ?? [])], cc: [...(held.cc ?? [])], subject: String(held.subject ?? "").slice(0, 300), textLength: typeof held.text === "string" ? held.text.length : 0, attachments: (held.attachments ?? []).map(item => ({ name: item.filename, contentType: item.content_type ?? "application/octet-stream", size: item.size ?? 0, sha256: item.sha256 })), replySource: null },
          stopRequested: false, ownerSent: false, replaces: null, receipt: null, revision: 1, attempts: [], heldIds: [held.id], approvalId: approval.id, messageId: null,
          reconcileStep: 0, dueAt: null, createdAt: now, updatedAt: now, dispatchedAt: null, settledAt: null, deliveryNote: null,
        };
        this.store.insertSend(row);
        adopted.push(row);
        try { this.options.onChange?.(row); } catch { /* the card is rebuilt from the row */ }
      }
    }
    return adopted;
  }

  /** Whether a key rotation may run for this bot (2.3): no row dispatching or uncertain. SR20: while Flux rejects the bot's key an
   *  `unknown` row cannot be settled by its own read (it needs that key) and is no reason to wait; recheckUnknown reads it with the new key. */
  canRotate(botId: string, keyRejected = false): boolean { return this.store.sendsOfBot(botId, keyRejected ? ["dispatching", "approving"] : ["dispatching", "unknown", "approving"]).length === 0; }

  /** SR20: after a rotation, the bot's `unknown` rows are read again at once with the new key (the timed check keeps its schedule otherwise). */
  async recheckUnknown(botId: string): Promise<void> {
    try {
      for (const row of this.store.sendsOfBot(botId, ["unknown"])) await this.reconcile(this.fresh(row.sendId), true);
    } catch { /* still due on its own timer */ }
  }
}

export type { WhyCode };
