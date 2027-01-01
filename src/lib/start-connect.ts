// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { calendarApproval, changeCalendarApproval, checkDraftPin, draftKey, isDraftHeld, readComposerDraft, setComposerDraftText, subscribeDraft, waitingDraftPost, type CalendarApproval } from "./drafts";
import type { PressedStart } from "@/state/send-delivery";
import { heldForgetStamp } from "./forget-stamp";

export const calendarAvailable = true;
/** The server must have named both the way and the account for a waiting press to carry them. */
export const provenStart = (pressed?: PressedStart) =>
  typeof pressed?.way === "string" && !!pressed.way && typeof pressed.account === "string" && !!pressed.account;
type Job = { botId: string; threadId: string; text: string; withoutApp?: string; recovery?: string };
type Reason = "no-ai" | "calendar" | "paid" | "ready";
export type Invitation = Job & { serial: number; id: string; expectedText: string; reason: Reason; parked?: boolean; own?: boolean; stamp?: string; approval?: CalendarApproval; pressed?: PressedStart };
let serial = 0;
let current: Invitation | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function publish(job?: Invitation) {
  current = job;
  for (const listener of listeners) listener();
}
const snapshot = () => current;
const key = (botId: string, threadId: string) => draftKey(`bot:${botId}:${threadId}`);

/** `pressed`: the way chosen on the card this one follows; every other opening is a press of its own. `parked`: it waits for Send, and `own` is that Send. */
export function startConnect(job: Job & { parked?: boolean }, reason: Reason, pressed?: PressedStart, parked = false): void {
  const id = key(job.botId, job.threadId);
  if (!id || isDraftHeld(id) || (!job.text && reason !== "paid")) return;
  const draft = readComposerDraft(id);
  if (draft.att.length || draft.reply || (job.text && draft.text && draft.text !== job.text)) return;
  if (!draft.text && job.text && !setComposerDraftText(id, job.text)) return;
  if (current) endConnection(current);
  // Opening the paid link alone never turns an existing draft into a request to send.
  publish({ ...job, approval: undefined, expectedText: job.text || draft.text, pressed, parked, own: !parked && !pressed && job.parked, serial: ++serial, reason, id, stamp: heldForgetStamp() });
}

export function resumeStartConnect(job: Invitation, reason = job.reason): void {
  if (job.recovery && !stillWaiting(job)) return;
  const text = job.recovery ? readComposerDraft(job.id).text : job.text;
  startConnect({ ...job, text }, reason, job.recovery ? job.pressed : undefined);
}

export function stillWaiting(job: Invitation) {
  if (current !== job || isDraftHeld(job.id) || (job.stamp && job.stamp !== heldForgetStamp())) return false;
  if (!job.recovery) return readComposerDraft(job.id).text === job.expectedText;
  const post = waitingDraftPost(job.id);
  return !!post?.matches && post.sendId === job.recovery;
}

export function endConnection(job: Invitation) {
  if (current !== job) return;
  publish();
  if (job.approval) void changeCalendarApproval(job.id, job.text, job.approval);
}

export function useStartConnection(botId: string, threadId: string, visible: boolean) {
  const id = key(botId, threadId);
  const attached = useRef<Invitation>(undefined);
  const pending = useSyncExternalStore(subscribe, snapshot, () => undefined);
  const job = pending?.id === id ? pending : undefined;
  useLayoutEffect(() => {
    if (!id || current || !visible) return;
    const approval = calendarApproval(id);
    if (!approval) return;
    const text = readComposerDraft(id).text;
    if (approval.until > Date.now() && approval.stamp === heldForgetStamp()) {
      publish({ botId, threadId, serial: ++serial, id, text, expectedText: text, reason: "calendar", withoutApp: approval.withoutApp, stamp: approval.stamp, parked: true, approval });
    } else void changeCalendarApproval(id, text, approval);
  }, [id, botId, threadId]);
  useLayoutEffect(() => {
    if (!id || !visible) {
      if (job) endConnection(job);
      return;
    }
    const check = () => {
      const draft = readComposerDraft(id);
      if (job && (!stillWaiting(job) || draft.att.length || draft.reply)) endConnection(job);
      if (current) return;
      const post = waitingDraftPost(id);
      if (!post?.matches) return;
      const calendar = post.pressed.flux !== undefined;
      if (!calendar && !provenStart(post.pressed)) return;
      startConnect({ botId, threadId, text: draft.text, recovery: post.sendId }, calendar ? "calendar" : "ready", calendar ? undefined : post.pressed, true);
    };
    check();
    return subscribeDraft(id, check);
  }, [id, job, botId, threadId, visible]);
  const recovery = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeDraft(id, listener), [id]),
    () => waitingDraftPost(id)?.sendId,
    () => undefined,
  );
  useEffect(() => {
    if (!recovery || !visible) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const result = await checkDraftPin(id, recovery);
      if (active && (result === "pending" || result === "error")) timer = setTimeout(check, 1000);
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [id, recovery, visible]);
  // Suspense can hide the chat while its composer loads without leaving the job.
  useEffect(() => {
    if (!job) return;
    attached.current = job;
    return () => {
      attached.current = undefined;
      // StrictMode can detach and reattach the same chat in one commit.
      queueMicrotask(() => { if (attached.current !== job) endConnection(job); });
    };
  }, [job]);
  return visible ? job : undefined;
}
