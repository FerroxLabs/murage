// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 U1 (signin-resume). Owners: lane q1025-u-signin-resume owns this module and its two call sites in server/index.ts
// (the runtime-event fold's observe, the sign-in probe's take); the drivers own the sign-in facts it reads (runtime.error authRequired,
// turn.completed stopReason "auth_required"), the send path (acceptBotSend, the send id) owns the resend itself.
//
// A message the owner sent while an engine was signed out stops with "Signed out. Sign in again…". Once the owner has signed in, that
// one message runs by itself, once. Memory only: a restart forgets it, and the owner sends the line again as before.
// Exactly once: an entry is TAKEN (removed) before anything runs, so a repeated sign-in confirmation finds nothing; the resend carries
// a send id derived from the message, which the send path deduplicates again.

const MAX_TURNS = 512;
const MAX_STOPPED = 64;
/** A stopped message older than this is not run by a sign-in much later: the person has moved on. */
export const SIGN_IN_RESUME_TTL_MS = 30 * 60 * 1000;

export interface ResumeSource { instanceId: string; botId: string; threadId: string; messageId: string }
interface Stopped extends ResumeSource { at: number }

export class EngineSignInResume {
  /** Each accepted owner dispatch, by provider turn id, until its terminal event. */
  private readonly turns = new Map<string, ResumeSource>();
  /** The messages a signed-out engine stopped, by engine, oldest first. */
  private readonly stopped = new Map<string, Stopped[]>();
  /** Sign-in stops of a turn whose id the harness has not been handed yet (ACP ends the turn before sendTurn returns its id). */
  private readonly early = new Map<string, number>();

  /** An owner message was handed to the engine as this provider turn. */
  dispatched(turnId: string | undefined, source: ResumeSource): void {
    if (!turnId) return;
    const stoppedAt = this.early.get(turnId);
    if (stoppedAt !== undefined) { this.early.delete(turnId); this.keep(source, stoppedAt); return; }
    if (this.turns.size >= MAX_TURNS) this.turns.delete(this.turns.keys().next().value!);
    this.turns.set(turnId, source);
  }
  private keep(source: ResumeSource, now: number): void {
    const list = (this.stopped.get(source.instanceId) ?? []).filter(entry => entry.messageId !== source.messageId);
    list.push({ ...source, at: now });
    while (list.length > MAX_STOPPED) list.shift();
    this.stopped.set(source.instanceId, list);
  }
  /** One runtime event: a turn that says it needs signing in keeps its message; any other end of the turn forgets it. */
  observe(event: { type: string; turnId?: string; authRequired?: unknown; stopReason?: unknown }, now = Date.now()): void {
    if (!event.turnId) return;
    const needsSignIn = (event.type === "runtime.error" && event.authRequired === true) || (event.type === "turn.completed" && event.stopReason === "auth_required");
    const source = this.turns.get(event.turnId);
    if (!source) {
      if (needsSignIn) { if (this.early.size >= MAX_TURNS) this.early.delete(this.early.keys().next().value!); this.early.set(event.turnId, now); }
      return;
    }
    if (event.type === "turn.completed") this.turns.delete(event.turnId);
    if (needsSignIn) this.keep(source, now);
  }
  /** The engine is confirmed signed in: the messages it stopped, removed here so they can run only once. */
  take(instanceId: string, now = Date.now()): ResumeSource[] {
    const list = this.stopped.get(instanceId) ?? [];
    this.stopped.delete(instanceId);
    return list.filter(entry => now - entry.at <= SIGN_IN_RESUME_TTL_MS);
  }
}
