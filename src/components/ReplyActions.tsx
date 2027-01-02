// SPDX-License-Identifier: AGPL-3.0-or-later
import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Check, Copy, MessageSquareReply, Pin, RefreshCw, X } from "lucide-react";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { formatTime } from "@/state/store";

// A finger on a touchscreen laptop can synthesize CSS hover before the click.
export const replyHover = {
  onPointerEnter({ currentTarget, pointerType }: PointerEvent<HTMLDivElement>) {
    currentTarget.toggleAttribute("data-reply-hover", pointerType === "mouse" || pointerType === "pen");
  },
  onPointerLeave({ currentTarget }: PointerEvent<HTMLDivElement>) {
    currentTarget.removeAttribute("data-reply-hover");
  },
};

function move(event: KeyboardEvent<HTMLDivElement>) {
  const { key } = event;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
  event.preventDefault();
  event.stopPropagation();
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
  const at = buttons.indexOf(event.target as HTMLButtonElement);
  const next = key === "Home" ? 0 : key === "End" ? buttons.length - 1 : at + (key === "ArrowRight" ? 1 : -1);
  buttons[(next + buttons.length) % buttons.length]?.focus();
}

export function ReplyActions({ at, text, latest, children, retry, reply, pinned, pin }: {
  at: number; text?: string; latest: boolean; children: ReactNode;
  retry?: () => void; reply: () => void; pinned: boolean; pin: () => void;
}) {
  const { mark, copy } = useCopyFeedback(2000);
  const row = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const group = row.current;
    if (!group || group.querySelector('button:enabled:not([tabindex="-1"])')) return;
    const first = group.querySelector<HTMLButtonElement>("button:enabled");
    if (first) first.tabIndex = 0;
  });
  return (
    <div ref={row} role="group" aria-label={t("reply.actions")} className="bubble-actions hidden md:flex" data-latest={latest || undefined}
      onKeyDown={move} onFocus={event => {
        for (const button of event.currentTarget.querySelectorAll("button")) button.tabIndex = button.isSameNode(event.target) ? 0 : -1;
      }}>
      <time>{formatTime(at)}</time>
      {text && <button type="button" aria-label={t("common.copy")} onClick={() => void copy(text)}>
        {mark === "copied" ? <Check /> : mark === "failed" ? <X /> : <Copy />}
      </button>}
      {children}
      {retry && <button type="button" tabIndex={-1} aria-label={t("gatewayBusy.tryAgain")} onClick={retry}><RefreshCw /></button>}
      <span className="reply-divider" />
      <button type="button" tabIndex={text ? -1 : 0} aria-label={t("reply.to")} onClick={reply}><MessageSquareReply /></button>
      <button type="button" tabIndex={-1} aria-label={t("memoryPanel.pin")} aria-pressed={pinned} onClick={pin}><Pin /></button>
      <span role="status">{mark === "copied" ? t("copy.copied") : mark === "failed" ? t("copy.failed") : ""}</span>
    </div>
  );
}
