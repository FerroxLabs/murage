// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NEEDSYOU-INLINE-APPROVE on Today (1.0.18, Sean): the one-click answer beside a Today Decide row. Its own chunk,
// loaded on first use (today-quick.tsx), so the card read and the answer buttons stay out of the first paint.
// It reads the row's live card through the Inbox's own helper, says WHAT is asked (requestSummary, so nobody
// approves a blind "Approval requested"), and answers through the Needs you door's own InboxQuickAnswer: one hook,
// one POST /respond, the open card's own bodies. A card that keeps Open only draws nothing.
import { useEffect, useLayoutEffect, useState } from "react";
import type { Message, OptionCardData } from "@/state/store";
import { InboxQuickAnswer, inlineAnswerKind, isOwnWriteCard, readRequestCard, requestSummary } from "@/components/InboxRequest";
import { OwnWriteCard } from "@/components/LazyChatCards";
import type { NeedsRequest } from "@/lib/today-needs";
import { rowLine, wantsOf } from "@/lib/approval-row";
import { approvalFoldKey, approvalReason, approvalTitle, isSpecialApproval, pendingOf } from "@/lib/pending-approval";
import { usePlainApprovalReady } from "@/lib/plain-approval";
import { ApprovalDetailBody } from "../ApprovalDetailBody";
import { coverRequests } from "./board-hold";

export interface TodayQuickAnswerProps {
  request: NeedsRequest;
  /** the row's line, which names the button group */
  labelledBy: string;
  /** the answer was accepted: its controls can retire */
  onSettled: () => void;
  /** the card was read: the row's line says what it asks */
  onSaid: (text: string) => void;
}

function ApprovalDetails({ request, card, onSaid }: Pick<TodayQuickAnswerProps, "request" | "onSaid"> & { card: OptionCardData }) {
  usePlainApprovalReady();
  const { threadId, messageId, botName } = request;
  const p = pendingOf({ id: messageId, role: "bot", kind: "options", at: 0, card } as Message);
  const title = approvalTitle(p, botName);
  const wants = wantsOf(card);
  const line = wants && !title.toLowerCase().endsWith(wants.toLowerCase()) ? `${title} · ${wants}` : title;
  useLayoutEffect(() => { onSaid(line); }, [line]);
  useLayoutEffect(() => coverRequests([`${threadId}:${messageId}`]), [threadId, messageId]);
  if (request.review) return null;
  const reason = approvalReason(p);
  return <div className="t-approval lk-meta">
    {(reason.why ?? reason.held) && <p>{reason.why ?? reason.held}</p>}
    {p.detail && <ApprovalDetailBody tool={isSpecialApproval(p) ? undefined : p.tool} detail={p.detail} label={title}
      collapsed summaryKey={approvalFoldKey(p)} className="mt-0" preClassName="max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px]" />}
  </div>;
}

export function TodayQuickAnswer({ request, labelledBy, onSettled, onSaid }: TodayQuickAnswerProps) {
  const [card, setCard] = useState<OptionCardData | null>(null);
  const { threadId, messageId, version } = request;
  useEffect(() => {
    const controller = new AbortController();
    setCard(null);
    void readRequestCard({ threadId, messageId }, controller.signal).then((found) => {
      if (controller.signal.aborted) return;
      setCard(found);
      // APPROVALS-SIMPLE-1018: "{bot} wants to {wants}" for an approval, the bot's question for a question; never a command
      const said = rowLine(found, request.botName, requestSummary);
      if (said) onSaid(said);
    });
    return () => controller.abort();
    // `version` changes when the card does; onSaid is a fresh closure each render, so it is not a dependency.
  }, [threadId, messageId, version]);
  const reviewApproval = request.review && inlineAnswerKind(card) === "approval";
  // Ordinary approvals register with their heading. Other Review cards register when read.
  useLayoutEffect(() => {
    if (card && request.review && !reviewApproval) return coverRequests([`${threadId}:${messageId}`]);
  }, [card, messageId, request.review, reviewApproval, threadId]);
  // The row's own Review opens the whole request; here it only says what is asked.
  if (!card) return null;
  const approvalDetails = <ApprovalDetails request={request} card={card} onSaid={onSaid} />;
  if (request.review) return reviewApproval ? approvalDetails : null;
  // q1026-carried-b H58: a bot's own-settings change shows its writer card (fields, Allow / Don't allow), never a one-click answer.
  if (isOwnWriteCard(card)) return <OwnWriteCard threadId={threadId} message={{ id: messageId, card } as Message} onSettled={onSettled} />;
  return <InboxQuickAnswer threadId={threadId} card={card} botName={request.botName} labelledBy={labelledBy} onSettled={onSettled}
    approvalDetails={approvalDetails} />;
}
