// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowUp } from "lucide-react";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { SUGGEST_MAX } from "../../shared/suggested-next";

interface Suggested { messageId?: string; botId?: string; suggestions: string[] }
export const AnswerSlot = createContext<{ slot: HTMLDivElement | null; botId?: string } | null>(null);

export function useSuggestedNext(threadId: string, newestId: string | undefined, busy: boolean, setting?: boolean): string[] {
  const botId = useContext(AnswerSlot)?.botId;
  const [got, setGot] = useState<(Suggested & { threadId: string }) | null>(null);
  useEffect(() => {
    setGot(null);
    if (!threadId || !newestId || busy || setting === false) return;
    let live = true;
    api(`/api/threads/${encodeURIComponent(threadId)}/suggested-next`)
      .then((body: Suggested) => { if (live) setGot({ ...body, threadId }); })
      .catch(() => { /* An empty row is enough. */ });
    return () => { live = false; };
  }, [threadId, newestId, busy, setting, botId]);
  if (busy || setting === false || got?.threadId !== threadId || got.messageId !== newestId || (botId && got.botId !== botId)) return [];
  return got.suggestions;
}

type Answers = { steps: string[]; disabled?: boolean; onPick: (step: string) => void };
export function SuggestedNext(props: Answers & { botName?: string }) {
  const target = useContext(AnswerSlot);
  const { botName, steps, disabled, onPick } = props;
  if (!steps?.length) return null;
  if (botName) return (
    <div data-suggested-next className="pointer-events-auto mb-2">
      <div className="mb-1 text-[11px] text-ink-secondary">{t("ux.projsuggest.head", { bot: botName })}</div>
      <div className="flex flex-wrap gap-1.5">
        {steps.map(step => (
          <button key={step} type="button" disabled={disabled} onClick={() => onPick(step)}
            className="rounded-full border border-dashed border-hairline px-2.5 py-1 text-[12px] text-ink-secondary hover:border-accent hover:text-ink disabled:opacity-50">
            {step}
          </button>
        ))}
      </div>
    </div>
  );
  if (steps.length > SUGGEST_MAX || (target && !target.slot)) return null;
  const answers = <Buttons {...props} key={JSON.stringify(steps)} />;
  return target?.slot ? createPortal(answers, target.slot) : answers;
}

function Buttons({ steps, disabled, onPick }: Answers) {
  const group = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [away, setAway] = useState(false);
  const offer = steps.length === 2 && steps[0]?.startsWith("Yes, ") && steps[1] === "Not now";
  useLayoutEffect(() => {
    const scroll = group.current?.closest<HTMLElement>('[data-testid="chat-scroll"]');
    if (!scroll) return;
    const update = () => setAway(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop > 24);
    scroll.addEventListener("scroll", update, { passive: true });
    const frame = requestAnimationFrame(update);
    return () => { cancelAnimationFrame(frame); scroll.removeEventListener("scroll", update); };
  }, []);
  useEffect(() => {
    if (away) { setReady(false); return; }
    const timer = setTimeout(() => setReady(true), 400);
    return () => clearTimeout(timer);
  }, [away]);
  useLayoutEffect(() => {
    const el = group.current!, row = el.closest<HTMLElement>(".reply-end");
    if (!row || typeof ResizeObserver === "undefined") return;
    const fit = () => {
      const width = row.clientWidth;
      const line = row.querySelector<HTMLElement>(".reply-line");
      const buttons = Array.from(el.querySelectorAll("button"));
      el.removeAttribute("data-stack");
      el.removeAttribute("data-own-row");
      buttons.forEach(b => { b.hidden = false; });
      if (offer) {
        const max = width < 520 ? width - (line ? 84 : 0) : width * 0.62;
        for (const b of buttons.reverse()) if (el.scrollWidth > max) b.hidden = true;
      } else {
        const stack = el.scrollWidth > width;
        const label = line?.querySelector<HTMLElement>(".reply-label");
        const own = !!line && (stack || el.scrollWidth + (label?.scrollWidth ?? 0) + 80 > width);
        el.toggleAttribute("data-own-row", own);
        el.toggleAttribute("data-stack", stack);
      }
    };
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    observer.observe(el);
    fit();
    return () => observer.disconnect();
  }, [offer]);
  return <div ref={group} className="reply-answers" data-suggested-next="" data-offer={offer || undefined} data-ready={ready && !away || undefined}
    role="group" aria-label={t("learnedChip.answers")}
    onKeyDown={event => {
      if (event.key.length !== 1 || event.key === " " || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
      let root = event.currentTarget.parentElement;
      while (root && !root.querySelector("[data-composer] textarea") && !root.matches("[data-composer]")) root = root.parentElement;
      const field = root?.querySelector<HTMLTextAreaElement>("textarea");
      if (!field || field.disabled || field.readOnly || field.value) return;
      event.preventDefault(); event.stopPropagation();
      field.focus();
      field.setRangeText(event.key, 0, 0, "end");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }}>
    {steps.map((step, index) => {
      const quiet = offer && index === 1;
      return <button key={step} type="button" disabled={disabled || !ready || away} data-quiet={quiet || undefined}
        aria-label={t("learnedChip.send", { text: step })} onClick={() => onPick(step)}>
        {step}{!quiet && <ArrowUp size={12} aria-hidden="true" />}
      </button>;
    })}
  </div>;
}
