// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 U1 (signin-resume). Owners: lane q1025-u-signin-resume owns this module and its two call sites in server/index.ts
// (the runtime-event fold's observe, the sign-in probe's take); the drivers own the sign-in facts it reads (runtime.error authRequired,
// turn.completed stopReason "auth_required"), the send path (acceptBotSend, the send id) owns the resend itself.
//
// A message the owner sent while an engine was signed out stops with "Signed out. Sign in again…". Once the owner has signed in, that
// one message runs by itself, once. Memory only: a restart forgets it, and the owner sends the line again as before.
// Exactly once: an entry is TAKEN before anything runs, so a repeated sign-in confirmation finds nothing; the resend carries
// a send id derived from the message, which the send path deduplicates again.
// 1.0.27, the one rule: a message runs by itself only when its try is PROVEN to have done nothing (saysNothingDone: every event of the turn
// says so) and, at the resend, still has the folder, engine, model and payer it was sent with (`target`, server/index.ts resumeTarget).
// Anything else, an event nobody listed here included, counts as something: the message is the owner's to send again from the card it shows.

const MAX_TURNS = 4096;
/** A stopped message older than this is not run by a sign-in much later: the person has moved on. */
export const SIGN_IN_RESUME_TTL_MS = 30 * 60 * 1000;

/** `target`: the folder, engine, model and payer the message was sent with, as one digest. */
export interface ResumeSource { instanceId: string; botId: string; threadId: string; messageId: string; target: string }
interface TurnEvent {
  type: string; turnId?: string; authRequired?: unknown; stopReason?: unknown; workSeen?: unknown; itemType?: unknown; itemId?: unknown; origin?: unknown; streamKind?: unknown;
  folderTrust?: unknown; usage?: unknown; charge?: unknown; denials?: unknown; input?: unknown; output?: unknown; cachedInput?: unknown;
}

const unused = (usage: unknown): boolean => {
  const u = (usage ?? {}) as { input?: unknown; output?: unknown; cachedInput?: unknown };
  return !u.input && !u.output && !u.cachedInput;
};
/** The events of a turn that did nothing yet: it began, its session opened, it failed or is tried again, or Murage showed a chip of its own. */
function saysNothingDone(event: TurnEvent, ownItems: Set<unknown>): boolean {
  switch (event.type) {
    case "turn.started": case "turn.retrying": case "turn.diagnostic": case "session.started": case "session.exited": case "engine.commands": case "request.resolved":
      return true;
    case "request.opened": return event.folderTrust !== undefined; // Murage's own question, asked before the engine works
    case "runtime.error": return event.workSeen !== true;
    case "item.started": if (event.origin !== "murage") return false; ownItems.add(event.itemId); return true;
    case "item.updated": case "item.completed": return event.origin === "murage" || (event.origin === undefined && ownItems.has(event.itemId));
    case "thread.token-usage.updated": return unused(event);
    case "turn.completed": return unused(event.usage) && !event.charge && !(event.denials as unknown[] | undefined)?.length;
    default: return false;
  }
}
/** One turn, from its first event or its dispatch. `source` is set when the harness is handed the turn's id, which can be after its end. */
interface Turn { source?: ResumeSource; signIn: boolean; worked: boolean; ownItems: Set<unknown>; at: number; taken?: true }

export class EngineSignInResume {
  /** The turns still running, and the stopped ones a sign-in can run again or has run again. */
  private readonly turns = new Map<string, Turn>();

  private turn(turnId: string): Turn {
    let turn = this.turns.get(turnId);
    if (!turn) {
      if (this.turns.size >= MAX_TURNS) this.turns.delete(this.turns.keys().next().value!);
      this.turns.set(turnId, turn = { signIn: false, worked: false, ownItems: new Set(), at: 0 });
    }
    return turn;
  }
  /** An owner message was handed to the engine as this provider turn. Only its newest turn counts. */
  dispatched(turnId: string | undefined, source: ResumeSource): void {
    if (!turnId) return;
    for (const [id, turn] of this.turns) if (id !== turnId && turn.source?.messageId === source.messageId) this.turns.delete(id);
    this.turn(turnId).source = source;
  }
  /** One runtime event of a turn, also one that comes after its end. */
  observe(event: TurnEvent, now = Date.now()): void {
    if (!event.turnId) return;
    const turn = this.turn(event.turnId);
    if (!saysNothingDone(event, turn.ownItems)) turn.worked = true;
    if ((event.type === "runtime.error" && event.authRequired === true) || (event.type === "turn.completed" && event.stopReason === "auth_required")) { turn.signIn = true; turn.at = now; }
    // a turn the harness has no id for yet is kept as it ended: dispatched() may still name it; a taken one still answers workedSince()
    if (event.type === "turn.completed" && turn.source && !turn.taken && (turn.worked || !turn.signIn)) this.turns.delete(event.turnId);
  }
  /** The engine is confirmed signed in: the messages it stopped, each handed out only once. The owner can sign in between the engine's
   * sign-in error and the end of that turn, so the turn is still watched: ask workedSince() when the message's own turn starts. */
  take(instanceId: string, now = Date.now()): Array<ResumeSource & { at: number }> {
    const due: Array<ResumeSource & { at: number }> = [];
    for (const turn of this.turns.values()) {
      if (turn.source?.instanceId !== instanceId || !turn.signIn || turn.worked || turn.taken) continue;
      turn.taken = true;
      if (now - turn.at <= SIGN_IN_RESUME_TTL_MS) due.push({ ...turn.source, at: turn.at });
    }
    return due;
  }
  /** The stopped turn of a message handed out by take() did something after all. */
  workedSince(messageId: string): boolean {
    for (const turn of this.turns.values()) if (turn.taken && turn.worked && turn.source?.messageId === messageId) return true;
    return false;
  }
}
