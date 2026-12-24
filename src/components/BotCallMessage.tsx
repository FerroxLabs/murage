// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Show the call text immediately. Loading the controls must neither delay nor count toward /seen.
import { useEffect, useRef, type ReactNode } from "react";
import { PhoneCall } from "lucide-react";
import { api, type Message } from "@/state/store";
import { localizeCallCardText } from "@/lib/outside-note";
import { usableFocusTarget } from "@/lib/return-focus";
import { CALL_PROTOCOL } from "../../shared/bot-calls-contract";

export function BotCallMessage({ message, children }: { message: Message; children: ReactNode }) {
  const mark = message.botCall!;
  const ref = useRef<HTMLDivElement>(null);

  // /seen: the card on screen, the window focused and visible, for seenAfterMs without a break (only a waiting card is
  // owed a seen). The dwell restarts whenever any of the three comes back, so a card read after refocusing still counts.
  useEffect(() => {
    const el = ref.current;
    if (mark.state !== "waiting" || !message.text?.trim() || !el || typeof IntersectionObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let onScreen = false;
    let sent = false;
    const watching = () => onScreen && document.visibilityState === "visible" && document.hasFocus() && usableFocusTarget(el);
    const restart = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (sent || !watching()) return;
      timer = setTimeout(() => {
        if (sent || !watching()) return;
        sent = true;
        void api(`/api/calls/${mark.intentId}/seen`, { method: "POST", body: "{}" }).catch(() => { sent = false; });
      }, CALL_PROTOCOL.seenAfterMs);
    };
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      onScreen = entry?.isIntersecting === true && entry.intersectionRatio >= 0.6;
      restart();
    }, { threshold: 0.6 });
    // The compact workspace hides the mounted chat without changing its intersection.
    const visibility = new MutationObserver(changes => {
      if (sent) return;
      const toggled = changes.some(({ attributeName }) => attributeName !== "class" && attributeName !== "style");
      if (toggled || watching() !== (timer !== null)) restart();
    });
    for (let node: HTMLElement | null = el; node; node = node.parentElement) {
      visibility.observe(node, { attributeFilter: ["hidden", "aria-hidden", "inert", "style", "class"] });
    }
    observer.observe(el);
    window.addEventListener("focus", restart);
    window.addEventListener("blur", restart);
    document.addEventListener("visibilitychange", restart);
    return () => {
      if (timer) clearTimeout(timer);
      observer.disconnect();
      visibility.disconnect();
      window.removeEventListener("focus", restart);
      window.removeEventListener("blur", restart);
      document.removeEventListener("visibilitychange", restart);
    };
  }, [mark.intentId, mark.state, message.text]);

  return (
    <div data-testid="bot-call-card" className="w-full max-w-[34rem] rounded-xl border border-hairline/40 bg-card p-3">
      <div className="flex items-start gap-2 text-[13.5px] text-ink">
        <PhoneCall size={15} aria-hidden="true" className="mt-0.5 shrink-0 text-ink-secondary" />
        <div ref={ref} className="min-w-0 whitespace-pre-line">{localizeCallCardText(message.text ?? "")}</div>
      </div>
      {children}
    </div>
  );
}
