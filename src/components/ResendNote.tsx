// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { t } from "@/lib/i18n";
import { plainError } from "@/lib/plain-error";
import { resendNoteLabel } from "@/lib/tool-budget-copy";
import { FUIGO_SIGN_IN_SENTENCES } from "../../shared/fuigo-sign-in";
import type { Action, Message } from "@/state/store";

/** D7: the server\x27s one line under a blocked rebuild (memory/dispatch.ts RESEND_OFFER_LINE): the message may already have started, so Murage
 * did not send it twice, and Send again sends it now. A notice, not a tool run: shown with Tool calls off. */
export function isResendNote(message: Pick<Message, "kind" | "memoryNote" | "tool">): boolean {
  return message.kind === "activity" && message.memoryNote === "resend" && Boolean(message.tool?.name);
}

/** The message a resend row is for: exactly the one the server recorded on the row (resendOf), in this conversation (and, in a chat or for a room
 * member, for this bot). Never "the nearest user row": a message sent while the refused turn ran sits above the row. Undefined when the row
 * names nothing, the message is not here, or it carries pictures (a resend carries words only, so the owner resends those from the composer). */
export function resendSource(messages: readonly Pick<Message, "id" | "role" | "text" | "attachments">[], note: Pick<Message, "resendOf">, scope: { threadId: string | undefined; botId?: string }): Pick<Message, "id" | "role" | "text" | "attachments"> | undefined {
  const of = note.resendOf;
  if (!of || !scope.threadId || of.threadId !== scope.threadId) return undefined;
  if (scope.botId !== undefined && of.botId !== scope.botId) return undefined;
  const source = messages.find((message) => message.id === of.messageId && message.role === "user");
  if (!source || !source.text?.trim() || (source.attachments?.length ?? 0) > 0) return undefined;
  return source;
}

/** The words the person sent for the refused turn, or undefined when there is nothing safe to send. */
export function resendWords(messages: readonly Pick<Message, "id" | "role" | "text" | "attachments">[], note: Pick<Message, "resendOf">, scope: { threadId: string | undefined; botId?: string }): string | undefined {
  return resendSource(messages, note, scope)?.text;
}

/** What Send again dispatches (DESIGN-FENCEPOST-1216 C, delayed D7): the row's id and a NEW send id (the refused attempt's id is spent), to the same
 * conversation, and never the words: the server reads them from the line the row names, claims the row and accepts the send in one step, so a
 * Forget that commits while the press is on its way refuses it, and no copy of the words waits on this device. Offered only when that line is here. */
export function resendAction(messages: readonly Pick<Message, "id" | "role" | "text" | "attachments">[], note: Pick<Message, "id" | "resendOf">, botId: string, threadId: string, mintSendId: () => string): Extract<Action, { type: "send" }> | undefined {
  return resendWords(messages, note, { threadId, botId }) === undefined ? undefined : { type: "send", botId, text: "", sendId: mintSendId(), threadId, resendNote: note.id };
}

/** L1: claims Send again once on the server BEFORE dispatching. Fail-conservative (L2): when the claim is refused or its answer is lost, nothing is
 * dispatched. A refusal (false) spends the row; a lost answer (rejects) gives the button back with one line, because pressing again only asks the
 * server once more and the server claims a row at most once (SU12). */
export type ResendClaim = () => Promise<boolean>;

/** The server refused before it claimed the row, because the picked model needs a sign-in Fuigo cannot use yet: the row's own words for it.
 * Known by the answer's body: the error's message is already in the app's language (state/store.tsx apiCore). */
const signInSentence = (error: unknown): string | undefined => {
  const sentence = (error as { body?: { error?: unknown } } | null)?.body?.error;
  return Object.values(FUIGO_SIGN_IN_SENTENCES).some((known) => known === sentence) ? plainError(sentence as string).line : undefined;
};

export function ResendNoteRow({ text, onSendAgain, claim, used }: { text: string; onSendAgain?: () => void; claim?: ResendClaim; used?: boolean }) {
  const [sent, setSent] = useState(false), [failed, setFailed] = useState<string>(), [refused, setRefused] = useState(false);
  const press = () => {
    setSent(true); setFailed(undefined); setRefused(false);
    if (!claim) { onSendAgain?.(); return; }
    // A refusal can follow this row's own lost answer (the server claimed it, the answer never came): nothing was sent, so say so.
    void claim().then((claimed) => { if (claimed) onSendAgain?.(); else setRefused(true); }, (error: unknown) => { setSent(false); setFailed(signInSentence(error) ?? t("sendNotice.sendAgainFailed")); });
  };
  return (
    <div className="flex justify-start">
      <div role="status" data-testid="resend-note" className="flex max-w-[42rem] flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/50 bg-card px-3 py-2 text-[13px] text-ink-secondary">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{resendNoteLabel(text, Boolean(onSendAgain))}</span>
        {onSendAgain && (
          <button type="button" data-testid="resend-note-send-again" disabled={sent || Boolean(used)}
            onClick={press}
            className="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-hairline/70 bg-control px-3 py-1 text-[12px] font-medium text-ink hover:bg-raised disabled:opacity-50">
            <RotateCcw size={12} aria-hidden="true" />{t("sendNotice.sendAgain")}
          </button>
        )}
        {/* A lost answer then the row's live update saying it was used: the server won the claim this press never heard, so nothing was sent. */}
        {(refused || (Boolean(failed) && Boolean(used))) && <span role="status" data-testid="resend-note-used" className="basis-full text-[12px] text-ink-secondary">{t("sendNotice.sendAgainUsed")}</span>}
        {failed && !used && <span role="alert" data-testid="resend-note-failed" className="basis-full text-[12px] text-ink-secondary">{failed}</span>}
      </div>
    </div>
  );
}

/** The chat's Send again, as the chat draws it: the row, and on a click ONE reference-only send (resendAction). The press is the claim: its
 * receipt spends the row, a refusal (409: used elsewhere, or a Forget recorded the line) says nothing was sent, and any other failure gives the
 * button back, a sign-in Fuigo cannot use yet (409 before the claim) included. A lost answer is the outbox's: it retries the same send id, which the server answers as that one send. */
export function ChatResendNote({ messages, note, botId, threadId, mintSendId, dispatch }: { messages: readonly Message[]; note: Message; botId: string; threadId: string; mintSendId: () => string; dispatch: (action: Action) => void }) {
  const hasWords = resendWords(messages, note, { threadId, botId }) !== undefined;
  const claim: ResendClaim = () => new Promise<boolean>((resolve, reject) => {
    const again = resendAction(messages, note, botId, threadId, mintSendId);
    if (!again) { resolve(false); return; }
    dispatch({ ...again, onReceipt: () => resolve(true), onError: (error: unknown) => { if ((error as { status?: number } | null)?.status === 409 && !signInSentence(error)) resolve(false); else reject(error); return true; } });
  });
  return <ResendNoteRow text={note.tool?.name ?? ""} onSendAgain={hasWords ? () => {} : undefined} claim={hasWords ? claim : undefined} used={note.resendUsed} />;
}

/** The room's note for a blocked rebuild: the row only says the message was not sent. A room never offers Send again, so an older stored row that
 * carries resendOf shows no button either. */
export function RoomResendNote({ note }: { note: Message }) {
  return <ResendNoteRow text={note.tool?.name ?? ""} />;
}
