// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { calendarApproval, changeCalendarApproval, draftKey, isDraftHeld, readComposerDraft, setComposerDraftText, subscribeDraft, type CalendarApproval } from "./drafts";
import type { PressedStart } from "@/state/send-delivery";
import { heldForgetStamp } from "./forget-stamp";

export const calendarAvailable = true;
type Job = { botId: string; threadId: string; text: string; withoutApp?: string };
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

export function stillWaiting(job: Invitation) {
  return current === job && !isDraftHeld(job.id) && readComposerDraft(job.id).text === job.expectedText
    && (!job.stamp || job.stamp === heldForgetStamp());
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
    if (!job) return;
    const check = () => {
      const draft = readComposerDraft(id);
      if (!stillWaiting(job) || draft.att.length || draft.reply) endConnection(job);
    };
    check();
    return subscribeDraft(id, check);
  }, [id, job, visible]);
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
