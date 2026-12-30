import { serviceNoLimits, serviceThreadNoLimits } from '../service-no-limits.ts';
import { ProducerApprovalQueue, producerBase, type ServiceAuthorityReader } from "../narrow-denials.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The phone job state machine (S12, design 4.4). Only the handoff is recorded. A restart cannot re-send (D12).
// The LEASED write in lease() is the revocation cutoff: a revoke before it reports "did not run", a revoke after it
// reports "may have run" and withholds the result. LEASED is never re-offered. One job in flight per device.
import { createHash, timingSafeEqual } from "node:crypto";
import { readApproval, readApprovalExecution, settle, type ApprovalRecordView } from "../decision/index.ts";
import { ownerTypedNow } from "../decision/trust-origin.ts";
import { type database, transaction } from "../database.ts";
import { onRollback } from "../tx-scope.ts";
import { deleteContinuationRecord, phoneLeaseKey, saveContinuationRecord } from "../decision/records.ts";
import { murageLine } from "../murage-line.ts";
import type { Store } from "../store.ts";
import { QuietAlarms, type AlarmRequest, type AlarmContext } from "./quiet.ts";
import type { PhoneAuthority } from "./authority.ts";
import { PHONE_COPY } from "./copy.ts";
import { reportPhoneHandoff } from "./handoff.ts";
import { RESULT_MAX_BYTES, isClockAction, resultSchema, resultValid, type PhoneCapability, type PhoneJobOffer, type TargetedAnswer } from "../../shared/phone-jobs-contract.ts";

export type JobState = "QUEUED" | "OFFERED" | "PARKED" | "LEASED" | "DONE" | "REVOKED" | "FAILED";
export type FailCode = "timeout" | "turn_ended" | "declined" | "offline" | "too_large" | "unsupported" | "denied" | "invalid_result";
export type BotOutcome =
  | { kind: "done"; result: unknown; phoneName: string }
  /** `reason` "timeout": nobody answered in time (did_not_run), or the phone took it and went silent (may_have_run). Never set by a refusal, a stop or a lost right. */
  | { kind: "did_not_run"; line: string; reason?: "timeout" }
  | { kind: "may_have_run"; line: string; reason?: "timeout" }
  | { kind: "declined"; line: string };
export type LeaseAnswer = { active: true; leaseToken: string } | { active: false };

/** What the push layer sees of a job. */
export interface PhoneJobInfo {
  operationId: string; deviceId: string; eventRef: string; capability: PhoneCapability; action: string; botId: string; say: string; phoneName: string;
  /** The thread of the turn that asked, and when the job stops waiting (request time plus the deadline): the push needs both and no content. */
  threadId: string; expiresAt: number;
}

export interface PhoneJobsDeps {
  authorityFor?: ServiceAuthorityReader;
  alarmDatabase?: typeof database;
  alarmContext?(authority: PhoneAuthority, deviceId: string): AlarmContext | undefined;
  privateChat?(botId: string, threadId: string): boolean;
  chatStore?(): Pick<Store, "messageById" | "patchMessagePoint" | "appendMessage">;
  /** A bot on this computer was ever shared with a team (shared-mark.ts markedComputer), read at every question. */
  marked(): boolean;
  /** The bot is on No limits in its live turn right now; the default reads the turn's own policy. */
  noLimits?(authority: PhoneAuthority): boolean;
  /** The app on this phone understands an offer without a card (registry.ts runsWithoutCard). Older apps drop such an offer. */
  runsWithoutCard?(deviceId: string): boolean;
  now(): number;
  setTimer(ms: number, fn: () => void): () => void;
  push: { park(job: PhoneJobInfo): void; withdraw(job: PhoneJobInfo): void };
  ids(): string;
  leaseToken(): string;
}

export interface PhoneJobRequest {
  authority: PhoneAuthority; deviceId: string; capability: PhoneCapability; action: string; args: unknown; say: string; provider: { id: string; name: string };
  /** The phone's own name for the result line; the card falls back to "your phone". */
  phoneName?: string;
  /** Shown on the card; default to the bot id and "Murage". */
  botName?: string;
  workspace?: string;
}

export const PARK_AFTER_MS = 3000;
export const REQUEST_DEADLINE_MS = 120000;
export const LEASE_MS = 45000;
export const SHEET_LEASE_MS = 180000;
export const POLL_MS = 20000;

const LINE_TIMEOUT = PHONE_COPY.timeout;
const LINE_DECLINED = PHONE_COPY.declined;
const LINE_CHANGED = PHONE_COPY.accessChanged;
const LINE_MAY_HAVE_RUN = PHONE_COPY.mayHaveRun;
const LINE_TURN_ENDED = PHONE_COPY.turnEnded;
const LINE_OFFLINE = PHONE_COPY.restarted;
const LINE_DENIED = PHONE_COPY.denied;
const LINE_UNSUPPORTED = PHONE_COPY.unsupported;

interface Job {
  approvalId?:string;
  permissionRun: boolean;
  approvedBy: "no-limits" | "desktop" | "alarm";
  cardSuccess?: () => void;
  /** What the current offerId was sent as: to run without the phone's card, or as a card. */
  skipsCard: boolean;
  /** The number of a card that may still be open on the phone, after its request became a silent one: a press there always counts. */
  cardOfferId?: string;
  operationId: string; deviceId: string; authority: PhoneAuthority; capability: PhoneCapability; action: string; args: unknown; say: string;
  provider: { id: string; name: string }; phoneName: string; botName: string; workspace: string; eventRef: string;
  state: JobState; offerId: string; leaseToken?: string; leasedAt?: number; expiresAt?: number; leaseMs: number; requestedAt: number;
  parked: boolean; endedAt?: number; cancelPark?: () => void; cancelDeadline?: () => void; cancelLease?: () => void; resolve: (o: BotOutcome) => void;
}
interface Waiter { done(v: PhoneJobOffer[]): void }

const NON_TERMINAL = new Set<JobState>(["QUEUED", "OFFERED", "PARKED", "LEASED"]);
const OFFERABLE = new Set<JobState>(["QUEUED", "OFFERED", "PARKED"]);
const SHEET_CAPABILITIES = new Set<PhoneCapability>(["messages", "calls"]);
type PhoneAction = Pick<PhoneJobRequest, "authority" | "deviceId" | "capability" | "action">;
const actionKey = ({ deviceId, capability, action }: PhoneAction) => `${deviceId}:${capability}:${action}`;

export function eventRefFor(operationId: string): string {
  return createHash("sha256").update("murage-phone-job-event-ref/1\n" + operationId).digest("hex");
}

function sameToken(a: unknown, b: string | undefined): boolean {
  if (typeof a !== "string" || b === undefined) return false;
  const x = Buffer.from(a, "utf8"); const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

function jsonBytes(v: unknown): number | null {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? 0 : Buffer.byteLength(s, "utf8");
  } catch {
    return null;
  }
}

export class PhoneJobs {
  private readonly deps: PhoneJobsDeps;
  private approvalSource:ProducerApprovalQueue|undefined;
  private readonly createApprovalSource:()=>ProducerApprovalQueue;
  private get approvals(){return this.approvalSource??=this.createApprovalSource();}
  pendingApprovals(){return this.approvals.pendingApprovals();}
  approvalQueue(){return this.approvals;}
  readonly alarms: QuietAlarms;
  // The same frozen authority is used throughout a turn, even after its old jobs are pruned.
  private readonly heldTurns = new WeakMap<PhoneAuthority, PhoneAuthority>();
  private readonly declined = new WeakMap<PhoneAuthority, Map<string, string>>();
  private readonly jobs = new Map<string, Job>();
  private readonly waiters = new Map<string, Set<Waiter>>();
  /** Leases of requests the phone answered. A phone reports once, so its answer counts even when the lease cannot be cleared yet. */
  private readonly reported = new Set<string>();
  // No parameter properties: the server runs under node --experimental-strip-types, which cannot erase them.
  constructor(deps: PhoneJobsDeps) {
    this.deps = deps;
    this.alarms = new QuietAlarms(deps.alarmDatabase);
    const accept=(item:import('../decision/index.ts').PendingQueueApproval,answer:import('../decision/index.ts').ApprovalAnswer)=>{
      const job=this.jobs.get(item.ref);
      if(!job){if(answer.behavior==='allow')throw new Error('approval-queue-delivery-unavailable');return;}
      if(!OFFERABLE.has(job.state))throw new Error('approval-queue-conflict');
      // A raise to No limits answers open cards by itself: nobody pressed, so the approval stands only as long as the level does.
      if(answer.behavior==='allow'){job.permissionRun=true;job.approvedBy=this.noLimitsNow(job)?'no-limits':'desktop';this.wake(job.deviceId);}
      else this.end(job,'FAILED',{kind:'declined',line:LINE_DECLINED});
    };
    this.createApprovalSource=()=>new ProducerApprovalQueue('phone',undefined,accept,accept);
  }

  eventRefFor(operationId: string): string { return eventRefFor(operationId); }

  canSkipAlarmReview(input: AlarmRequest): boolean {
    return this.alarms.eligible(input, this.deps, "preview");
  }

  forgetPhone(deviceId: string): void {
    try { this.alarms.forget(deviceId); }
    catch { this.alarms.disable(); }
  }

  // An approved hold has its own lease authority. Only the original turn proves who typed the request.
  linkHeldTurn(turn: PhoneAuthority, held: PhoneAuthority): void {
    this.heldTurns.set(held, turn);
    const actions = this.declined.get(turn) ?? new Map<string, string>();
    this.declined.set(turn, actions);
    this.declined.set(held, actions);
  }

  canOmitDataNotice(deviceId: string, offer: PhoneJobOffer): boolean {
    try {
      const job = this.jobs.get(offer.operationId);
      if (!job || job.deviceId !== deviceId || job.state !== "OFFERED" || job.offerId !== offer.offerId
        || job.capability !== "alarms" || !isClockAction(job.action)) return false;
      const { id, name } = job.provider;
      if (!id.trim() || id.trim().toLowerCase() === "unknown" || !name.trim() || name.trim().toLowerCase() === "unknown") return false;
      const a = this.heldTurns.get(job.authority) ?? job.authority;
      if (a.threadId !== job.authority.threadId || a.botId !== job.authority.botId || !ownerTypedNow(a)) return false;
      const f = this.deps.alarmContext?.(a, deviceId);
      if (!f || f.live !== true || f.ownerTyped !== true || f.audience !== true || f.privateChat !== true
        || f.unattended !== false || f.loaned !== false || f.providerId !== id) return false;
      const m = f.message;
      return !!m && m.id === a.turnId && m.role === "user" && m.kind === "text" && typeof m.text === "string" && !!m.text.trim()
        && (m.origin === "desktop" || m.origin === "companion") && (a.origin === m.origin || a.origin === "no-limits")
        && m.automated === undefined && m.automation === undefined && m.via === undefined && m.routineRunPrompt === undefined
        && m.calendarSeed === undefined && m.externalContent === undefined && m.copyOf === undefined && m.sharedFrom === undefined
        && m.handoffOf === undefined && m.handoffFrom === undefined && m.postedFrom === undefined && m.postTo === undefined
        && m.quoteMessageId === undefined && (m.attachments === undefined || Array.isArray(m.attachments) && !m.attachments.length);
    } catch { return false; }
  }

  previousDecline(input: PhoneAction): string | undefined {
    return this.declined.get(input.authority)?.get(actionKey(input));
  }

  request(input: PhoneJobRequest): { operationId: string; outcome: Promise<BotOutcome> } {
    this.prune();
    const previous = this.previousDecline(input);
    if (previous) return { operationId: previous, outcome: Promise.resolve({ kind: "declined", line: LINE_DECLINED }) };
    const quiet = this.alarms.eligible(input, this.deps, "request");
    const operationId = this.deps.ids();
    let resolve!: (o: BotOutcome) => void;
    const outcome = new Promise<BotOutcome>((r) => { resolve = r; });
    const now = this.deps.now();
    const job: Job = {
      permissionRun: false, approvedBy: "no-limits", skipsCard: false, operationId, deviceId: input.deviceId, authority: input.authority, capability: input.capability, action: input.action, args: input.args, say: input.say,
      provider: input.provider, phoneName: input.phoneName ?? "your phone", botName: input.botName ?? input.authority.botId, workspace: input.workspace ?? "Murage",
      eventRef: eventRefFor(operationId), state: "QUEUED", offerId: this.deps.ids(), leaseMs: SHEET_CAPABILITIES.has(input.capability) ? SHEET_LEASE_MS : LEASE_MS,
      requestedAt: now, parked: false, resolve,
    };
    if (this.maySkipCard(job, "service")) job.cardSuccess = this.alarms.cardSuccess(job);
    const request=this.approvals.open({authority:this.deps.authorityFor?.(input.authority.threadId,input.authority.botId),ref:operationId,tool:input.action,
      input:{deviceId:input.deviceId,capability:input.capability,action:input.action,args:input.args},
      action:{requestId:operationId,tool:input.action,held:PHONE_COPY.notOnScreen,options:['Cancel'],...(this.maySkipCard(job, 'service') ? {} : {phoneOnly:true}),deviceId:input.deviceId,capability:input.capability,args:input.args},
      view:{title:input.say,subtitle:input.phoneName??'your phone'},base:producerBase(!quiet)});
    job.args=(request.item.call.input as {args:unknown}).args;
    const execution = this.approvals.executeNow(request, () => {
      job.permissionRun = true;
      if (quiet && request.baseBranch) job.approvedBy = "alarm";
    });
    if(execution.kind==='refuse')throw new Error(execution.message);
    this.jobs.set(operationId,job);
    if(execution.kind!=='executed'){job.approvalId=execution.ref.approvalId;this.approvals.presentNow(request,execution.ref);}
    job.cancelDeadline = this.deps.setTimer(REQUEST_DEADLINE_MS, () => this.onDeadline(job));
    // Armed first and always: an open poll can be given an earlier request, and this one still needs its own notification.
    this.armPark(job);
    this.wake(job.deviceId);
    return { operationId, outcome };
  }

  /** A closed question can also be waiting on the app or already leased. Only an unstarted end needs another request. */
  chatExpired(record: ApprovalRecordView): boolean {
    if (record.queue?.kind !== "phone") return false;
    if (record.state === "expired" || record.state === "cancelled") return true;
    const job = this.jobs.get(record.queue.ref);
    if (!job || job.approvalId !== record.ref.approvalId) return record.state === "open" || readApprovalExecution(record.ref).answer?.behavior === "deny";
    return this.expired(job) || job.endedAt !== undefined && job.leasedAt === undefined;
  }

  poll(deviceId: string, signal: AbortSignal): Promise<PhoneJobOffer[]> {
    const ready = this.pick(deviceId);
    if (ready) return Promise.resolve([ready]);
    if (signal.aborted) return Promise.resolve([]);
    return new Promise<PhoneJobOffer[]>((resolve) => {
      let finished = false;
      let cancel: () => void = () => {};
      const waiter: Waiter = {
        done: (v) => {
          if (finished) return;
          finished = true;
          cancel();
          signal.removeEventListener("abort", onAbort);
          const set = this.waiters.get(deviceId);
          set?.delete(waiter);
          if (set && set.size === 0) this.waiters.delete(deviceId);
          resolve(v);
        },
      };
      const onAbort = () => waiter.done([]);
      // The app has one poll at a time: one still open here was given up by it.
      this.endPolls(deviceId);
      let set = this.waiters.get(deviceId);
      if (!set) this.waiters.set(deviceId, (set = new Set()));
      set.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      cancel = this.deps.setTimer(POLL_MS, () => waiter.done([]));
    });
  }

  byOperation(deviceId: string, operationId: string): TargetedAnswer {
    return this.targeted(this.jobs.get(operationId), deviceId);
  }

  byEventRef(deviceId: string, eventRef: string): TargetedAnswer {
    for (const job of this.jobs.values()) if (job.eventRef === eventRef) return this.targeted(job, deviceId);
    return { handled: true, reason: "unknown" };
  }

  decline(deviceId: string, operationId: string, offerId: string): boolean {
    const job = this.jobs.get(operationId);
    if (!job || job.deviceId !== deviceId || this.expired(job) || job.state !== "OFFERED" || !this.numberHolds(job, offerId)) return false;
    if(job.approvalId&&!job.permissionRun&&this.approvals.answerNow(job.approvalId,{behavior:'deny'}).state==='failed')return false;
    this.end(job, "FAILED", { kind: "declined", line: LINE_DECLINED });
    return true;
  }

  /** The LEASED write is the cutoff. Only the current offer of an OFFERED job can lease, and only if every check still holds. */
  lease(deviceId: string, operationId: string, offerId: string, recheck: () => boolean): LeaseAnswer {
    const job = this.jobs.get(operationId);
    if (!job || job.deviceId !== deviceId || this.expired(job) || job.state !== "OFFERED" || !this.numberHolds(job, offerId)) return { active: false };
    let holds = false;
    try { holds = recheck() === true; } catch { holds = false; }
    if (!holds) {
      this.end(job, "REVOKED", { kind: "did_not_run", line: LINE_CHANGED });
      return { active: false };
    }
    // A silent offer was pressed by nobody: if it may no longer skip the card (level lowered, computer marked), it waits again and is shown.
    if (job.skipsCard && offerId !== job.cardOfferId && !this.maySkipCard(job)) {
      this.backToQueue(job);
      this.wake(job.deviceId);
      return { active: false };
    }
    const nothingToAnswer = job.permissionRun;
    try {
      if (job.approvalId && !job.permissionRun && this.approvals.answerNow(job.approvalId, { behavior: "allow" }).state === "failed") return { active: false };
      transaction(db => {
        saveContinuationRecord(db, phoneLeaseKey(job.approvalId ?? operationId), job.authority.threadId);
        if (!job.approvalId) return;
        const record = readApproval(job.approvalId), store = this.deps.chatStore?.();
        const row = record && store?.messageById(record.threadId, record.chatMessageId, { buildIndex: false });
        if (!record || row?.card?.answered !== PHONE_COPY.waiting ||
            !store?.patchMessagePoint(record.threadId, row.id, { card: { ...row.card, answered: "Allowed" } })) throw new Error("Missing phone request");
      });
    } catch {
      this.end(job, "FAILED", { kind: "did_not_run", line: PHONE_COPY.handoffFailed });
      if (!job.approvalId) this.reportFailedHandoff(job);
      return { active: false };
    }
    job.cancelPark?.(); job.cancelPark = undefined;
    job.cancelDeadline?.(); job.cancelDeadline = undefined;
    const now = this.deps.now();
    if (job.skipsCard && offerId !== job.cardOfferId) job.cardSuccess = undefined;
    job.state = "LEASED";
    job.leaseToken = this.deps.leaseToken();
    job.leasedAt = now;
    job.expiresAt = now + job.leaseMs;
    job.cancelLease = this.deps.setTimer(job.leaseMs, () => this.onLeaseTimeout(job));
    // Answering a waiting card withdraws its notification (the approval's own path). Here nothing was left to answer, so it is done now.
    if (job.parked && nothingToAnswer) { try { this.deps.push.withdraw(this.info(job)); } catch { /* it expires on its own */ } }
    return { active: true, leaseToken: job.leaseToken };
  }

  result(deviceId: string, operationId: string, body: unknown): 200 | 409 | 413 | 422 {
    const job = this.jobs.get(operationId);
    // After pruning or restart only the authenticated phone is known.
    if (!job || job.deviceId !== deviceId) { this.forgetPhone(deviceId); return 409; }
    const mayHaveRun: BotOutcome = { kind: "may_have_run", line: LINE_MAY_HAVE_RUN };
    if (job.state !== "LEASED" || typeof body !== "object" || body === null || !sameToken((body as { leaseToken?: unknown }).leaseToken, job.leaseToken)) {
      this.end(job, "CONFLICT", mayHaveRun);
      return 409;
    }
    if (job.expiresAt === undefined || this.deps.now() >= job.expiresAt) {
      this.onLeaseTimeout(job);
      return 409;
    }
    const b = body as { result?: unknown };
    if (b.result !== undefined) {
      const bytes = jsonBytes(b.result);
      if (bytes !== null && bytes > RESULT_MAX_BYTES) { this.end(job, "FAILED", mayHaveRun); return 413; }
      if (bytes === null) { this.end(job, "FAILED", mayHaveRun); return 422; }
    }
    const parsed = resultSchema.safeParse(body);
    if (!parsed.success) { this.end(job, "FAILED", mayHaveRun); return 422; }
    const r = parsed.data;
    if (r.ok) {
      if (!resultValid(job.action, r.result)) { this.end(job, "FAILED", mayHaveRun); return 422; }
      this.end(job, "DONE", { kind: "done", result: r.result, phoneName: job.phoneName });
      return 200;
    }
    switch (r.code) {
      case "denied": this.end(job, "FAILED", { kind: "did_not_run", line: LINE_DENIED }); break;
      case "unsupported": this.end(job, "FAILED", { kind: "did_not_run", line: LINE_UNSUPPORTED }); break;
      case "declined": this.end(job, "FAILED", { kind: "declined", line: LINE_DECLINED }); break;
      default: this.end(job, "FAILED", mayHaveRun); // too_large, invalid_result: the executor ran
    }
    return 200;
  }

  /** The app left the foreground: its open poll ends (the companion holds it open after the phone is gone), and OFFERED goes back to QUEUED
   *  with a new offerId. QUEUED and PARKED stay; LEASED is untouched. */
  requeue(deviceId: string): void {
    this.endPolls(deviceId);
    for (const job of this.jobs.values()) {
      if (job.deviceId !== deviceId || job.state !== "OFFERED") continue;
      this.backToQueue(job);
    }
  }

  /** Ends every open job that matches the scope. Before the LEASED write the bot hears "did not run"; after it, "may have run". Returns how many. */
  revokeFor(scope: { deviceId?: string; botId?: string; capabilities?: PhoneCapability[]; permissionOnly?: boolean }): number {
    let n = 0;
    for (const job of [...this.jobs.values()]) {
      if (!NON_TERMINAL.has(job.state)) continue;
      if (scope.permissionOnly && serviceNoLimits(job.authority.generation, job.authority.threadId, job.authority.botId)) continue;
      if (scope.deviceId !== undefined && job.deviceId !== scope.deviceId) continue;
      if (scope.botId !== undefined && job.authority.botId !== scope.botId) continue;
      if (scope.capabilities !== undefined && !scope.capabilities.includes(job.capability)) continue;
      this.end(job, "REVOKED", this.stopped(job, LINE_CHANGED));
      n++;
    }
    // A revoke for a device answers its open long polls at once: the phone must not sit on a 20 s wait for a job that can never come.
    if (scope.deviceId !== undefined && scope.botId === undefined && scope.capabilities === undefined) {
      this.forgetPhone(scope.deviceId);
      this.endPolls(scope.deviceId);
    }
    return n;
  }

  /** Whether the phone took a request of this turn. */
  tookFrom(generation: string): boolean {
    return [...this.jobs.values()].some(job => job.authority.generation === generation && job.leasedAt !== undefined);
  }

  /** For the push detail and the pending list: the capability of a job that is still open, by operation id alone. Nothing else of the job. */
  openCapability(operationId: string): PhoneCapability | undefined {
    const job = this.jobs.get(operationId);
    return job && NON_TERMINAL.has(job.state) ? job.capability : undefined;
  }

  /** What the routes need to know about a job of this device (null for another device's or an unknown job): never its arguments. */
  detail(deviceId: string, operationId: string): { authority: PhoneAuthority; capability: PhoneCapability; action: string; args: unknown; phoneName: string; state: JobState } | null {
    const job = this.jobs.get(operationId);
    if (!job || job.deviceId !== deviceId) return null;
    return { authority: job.authority, capability: job.capability, action: job.action, args: job.args, phoneName: job.phoneName, state: job.state };
  }

  turnEnded(generation: string): void { this.endTurns((j) => j.authority.generation === generation); }
  turnEndedForThread(threadId: string): void { this.endTurns((j) => j.authority.threadId === threadId); }
  turnEndedForBot(botId: string): void { this.endTurns((j) => j.authority.botId === botId); }
  turnEndedAll(): void { this.endTurns(() => true); }

  /** Restart: every non-terminal job is FAILED offline and never re-sent. */
  shutdown(): void {
    for (const job of [...this.jobs.values()]) if (NON_TERMINAL.has(job.state)) this.end(job, "FAILED", this.stopped(job, LINE_OFFLINE));
    this.clearReported();
    for (const set of [...this.waiters.values()]) for (const w of [...set]) w.done([]);
  }

  // ---- internals ----

  private clearReported(): void {
    for (const key of this.reported) try {
      transaction(db => deleteContinuationRecord(db, key));
      this.reported.delete(key);
    } catch { console.warn("[phone] Could not clear the phone handoff."); }
  }

  private endPolls(deviceId: string): void {
    for (const w of [...(this.waiters.get(deviceId) ?? [])]) w.done([]);
  }

  private endTurns(match: (j: Job) => boolean): void {
    for (const job of [...this.jobs.values()]) if (match(job)) {
      this.declined.delete(job.authority);
      if (NON_TERMINAL.has(job.state)) this.end(job, "FAILED", this.stopped(job, LINE_TURN_ENDED));
    }
  }

  /** The outcome of a stop the phone did not report: anything past the LEASED write may have run. */
  private stopped(job: Job, didNotRunLine: string): BotOutcome {
    return job.leasedAt !== undefined ? { kind: "may_have_run", line: LINE_MAY_HAVE_RUN } : { kind: "did_not_run", line: didNotRunLine };
  }

  private end(job: Job, state: "DONE" | "REVOKED" | "FAILED" | "CONFLICT", outcome: BotOutcome): void {
    if (state !== "CONFLICT" && !NON_TERMINAL.has(job.state)) return;
    const success = state === "DONE" && job.state === "LEASED" && outcome.kind === "done";
    if (!success) {
      for (const other of this.jobs.values()) {
        if (other.deviceId === job.deviceId && other.provider.id === job.provider.id) other.cardSuccess = undefined;
      }
    }
    // An uncertain lease is consumed only when its chat notice is saved.
    const answered = state !== "CONFLICT" && job.leasedAt !== undefined && outcome.kind !== "may_have_run"
      ? phoneLeaseKey(job.approvalId ?? job.operationId) : undefined;
    try {
      onRollback(() => this.alarms.disable());
      transaction(db => {
        if (success) job.cardSuccess?.();
        else this.alarms.forget(job.deviceId, job.provider.id);
        if (answered) deleteContinuationRecord(db, answered);
      });
    } catch {
      this.alarms.disable();
      if (answered) this.reported.add(answered);
      console.warn("[phone] Could not save the phone handoff.");
    }
    // A conflicting reply cancels consent without settling a live lease or reopening a finished job.
    if (state === "CONFLICT") return;
    job.state = state;
    if (outcome.kind === "declined") {
      const actions = this.declined.get(job.authority) ?? new Map<string, string>();
      actions.set(actionKey(job), job.operationId);
      this.declined.set(job.authority, actions);
    }
    job.endedAt = this.deps.now();
    job.cancelPark?.(); job.cancelDeadline?.(); job.cancelLease?.();
    job.cancelPark = job.cancelDeadline = job.cancelLease = undefined;
    if (outcome.kind === "may_have_run") try {
      const { threadId, botId } = job.authority;
      const chat = this.deps.privateChat?.(botId, threadId) === false ? undefined : this.deps.chatStore?.();
      reportPhoneHandoff(phoneLeaseKey(job.approvalId ?? job.operationId), threadId, chat);
    } catch { console.warn("[phone] Could not record the unanswered phone request."); }
    if (job.approvalId && job.leasedAt === undefined && (outcome.kind !== "declined" || job.permissionRun)) {
      const line = outcome.kind === "did_not_run" && !outcome.reason ? outcome.line : PHONE_COPY.expired;
      this.closeApproval(job.approvalId, line).catch(() => {
        if (line === PHONE_COPY.handoffFailed) this.reportFailedHandoff(job);
        else console.warn("[phone] Could not close the request.");
      });
    }
    // A leased job was taken by the phone: its card is already open there, so nothing is withdrawn here (lease() does it).
    if (job.parked && job.leasedAt === undefined) { try { this.deps.push.withdraw(this.info(job)); } catch { /* a push that cannot be withdrawn expires on its own */ } }
    job.resolve(outcome);
  }

  private reportFailedHandoff(job: Job): void {
    try {
      this.deps.chatStore?.().appendMessage(job.authority.threadId, murageLine({ role: "bot", kind: "text", text: PHONE_COPY.handoffFailed }));
    } catch { console.warn("[phone] Could not show that the request failed."); }
  }

  private async closeApproval(id: string, line: string): Promise<void> {
    const record = readApproval(id);
    if (record) await settle(record.ref, "expired", undefined, line);
  }

  private onDeadline(job: Job): void {
    job.cancelDeadline = undefined;
    if (OFFERABLE.has(job.state)) this.end(job, "FAILED", { kind: "did_not_run", line: LINE_TIMEOUT, reason: "timeout" });
  }

  /** The deadline by the clock: a timer can run late, and a request whose time has passed is ended here instead, before it is shown or handed over. */
  private expired(job: Job): boolean {
    if (!OFFERABLE.has(job.state) || this.deps.now() < job.requestedAt + REQUEST_DEADLINE_MS) return false;
    this.onDeadline(job);
    return true;
  }

  private onLeaseTimeout(job: Job): void {
    job.cancelLease = undefined;
    if (job.state === "LEASED") this.end(job, "FAILED", { kind: "may_have_run", line: LINE_MAY_HAVE_RUN, reason: "timeout" });
  }

  private noLimitsNow(job: Job): boolean {
    return this.deps.noLimits ? this.deps.noLimits(job.authority) : serviceThreadNoLimits(job.authority.threadId, job.authority.botId);
  }

  private canRunSilently(deviceId: string): boolean {
    try { return !this.deps.marked() && (this.deps.runsWithoutCard?.(deviceId) ?? true); } catch { return false; }
  }

  /** The one decision, read fresh by the offer, the push and the hand-over: may the phone run this without its card? */
  private maySkipCard(job: Job, check: "service" | "run" = "run"): boolean {
    // Until 1.0.29 the apps silently reject run offers from unknown services.
    if (job.provider.id === "unknown") return false;
    if (check === "service") return true;
    if (job.approvedBy === "alarm") return this.alarms.eligible(job, this.deps, "recheck");
    try { return job.permissionRun && this.canRunSilently(job.deviceId) && (job.approvedBy === "desktop" || this.noLimitsNow(job)); } catch { return false; }
  }

  private numberHolds(job: Job, offerId: string): boolean {
    return offerId === job.offerId || offerId === job.cardOfferId;
  }

  /** OFFERED goes back to QUEUED under a new number; every number given out before is dead. */
  private backToQueue(job: Job): void {
    job.state = "QUEUED";
    job.offerId = this.deps.ids();
    job.cardOfferId = undefined;
    this.armPark(job);
  }

  /** The notification goes out when no app takes the request in time, whether it still waits or was given to a poll. */
  private armPark(job: Job): void {
    job.cancelPark?.();
    job.cancelPark = this.deps.setTimer(PARK_AFTER_MS, () => {
      job.cancelPark = undefined;
      if (!OFFERABLE.has(job.state)) return;
      // An offer nobody took up keeps its number: the phone may only be slow, or show the card with no poll behind it.
      if (job.state !== "OFFERED") job.state = "PARKED";
      if (job.parked) return;
      // Also when nobody has to press: nothing runs before Murage is open on the phone.
      job.parked = true;
      try { this.deps.push.park(this.info(job)); } catch { /* the job still waits for a poll */ }
    });
  }

  private info(job: Job): PhoneJobInfo {
    return { operationId: job.operationId, deviceId: job.deviceId, eventRef: job.eventRef, capability: job.capability, action: job.action, botId: job.authority.botId, say: job.say, phoneName: job.phoneName, threadId: job.authority.threadId, expiresAt: job.requestedAt + REQUEST_DEADLINE_MS };
  }

  /** Offer each waiting card before repeating one the phone already has. */
  private pick(deviceId: string): PhoneJobOffer | null {
    let head: Job | undefined;
    for (const job of this.jobs.values()) {
      if (job.deviceId !== deviceId) continue;
      if (job.state === "LEASED") return null;
      if (this.expired(job) || !OFFERABLE.has(job.state)) continue;
      if (!head || head.state === "OFFERED" && !head.permissionRun && job.state !== "OFFERED") head = job;
    }
    if (!head) return null;
    const offer = this.offer(head);
    // An open poll does not prove that the app is in front. One in front asks again a second later, and that starts the time again.
    this.armPark(head);
    return offer;
  }

  private offer(job: Job): PhoneJobOffer {
    // The phone keeps polling while its card is open and answers with the number that card came with, so an open offer keeps its number.
    // It gets a new one when it comes back from waiting, and when it changes between a card and a silent offer; the number of a card that
    // may still be open stays good, and is the number again if the request turns back into a card.
    const skipsCard = this.maySkipCard(job);
    if (job.state !== "OFFERED") { job.offerId = this.deps.ids(); job.cardOfferId = undefined; }
    else if (skipsCard && !job.skipsCard) { job.cardOfferId = job.offerId; job.offerId = this.deps.ids(); }
    else if (!skipsCard && job.skipsCard) { job.offerId = job.cardOfferId ?? this.deps.ids(); job.cardOfferId = undefined; }
    job.skipsCard = skipsCard;
    job.state = "OFFERED";
    job.cancelPark?.(); job.cancelPark = undefined;
    return {
      ...(skipsCard ? {permission:"run" as const} : {}),
      operationId: job.operationId, offerId: job.offerId, workspace: job.workspace, bot: { id: job.authority.botId, name: job.botName }, capability: job.capability,
      action: job.action, args: (typeof job.args === "object" && job.args !== null ? job.args : {}) as Record<string, unknown>, say: job.say, provider: job.provider,
      expiresAt: job.requestedAt + REQUEST_DEADLINE_MS, leaseMs: job.leaseMs as 45000 | 180000,
    };
  }

  /** A phone is already waiting on a long poll: hand it the head job now, which need not be the one the caller has in hand. */
  private wake(deviceId: string): void {
    const set = this.waiters.get(deviceId);
    if (!set || set.size === 0) return;
    const offer = this.pick(deviceId);
    if (!offer) return;
    const waiter = set.values().next().value as Waiter;
    waiter.done([offer]);
  }

  private targeted(job: Job | undefined, deviceId: string): TargetedAnswer {
    if (!job || job.deviceId !== deviceId) return { handled: true, reason: "unknown" };
    this.expired(job);
    switch (job.state) {
      case "LEASED": return { leased: true, expiresAt: job.expiresAt! };
      case "REVOKED": return { handled: true, reason: "revoked" };
      case "DONE": return { handled: true, reason: "done" };
      case "FAILED": return { handled: true, reason: "ended" };
      default: {
        // The owner opened this request's own notification: it is the one shown, also while an earlier one waits. The earlier one keeps
        // waiting with its number. One job in flight per phone still holds: nothing is offered while a job is LEASED.
        for (const other of this.jobs.values()) if (other.deviceId === deviceId && other.state === "LEASED") return { handled: true, reason: "unknown" };
        return { jobs: [this.offer(job)] };
      }
    }
  }

  /** Keeps ended jobs long enough for a late targeted read ("Already handled"), then drops them. */
  private prune(): void {
    this.clearReported();
    const cutoff = this.deps.now() - 10 * 60000;
    for (const [id, job] of this.jobs) if (job.endedAt !== undefined && job.endedAt < cutoff) this.jobs.delete(id);
  }
}
