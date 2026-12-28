// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Brain, Check, ChevronDown, ChevronUp, CircleAlert, RotateCcw } from "lucide-react";
import { MemoryLauncher } from "./MemoryLauncher";
import { AnswerSlot } from "./SuggestedNext";
import "./reply-end.css";
import { createContext, useContext, useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode } from "react";

import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { LearnedChipHandlers, ThreadChips } from "@/lib/learned-chips";
import { KEEP_WINDOW_MS, buildChip, chipClause, keepAvailable, templateKey, type ChipItem, type ChipModel } from "../../shared/learned-chip";
import { escapeCancels } from "@/lib/composer-enter";

const key = (name: string) => `learnedChip.${name}` as LocaleKey;
const LESSON_MAX = 280;

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const ACTION = `min-h-11 rounded-lg px-3 text-[13px] text-ink hover:bg-raised disabled:opacity-50 ${FOCUS}`;

const things = (count: number) => t(key(count === 1 ? "count.one" : "count.many"), { count });
function counted(count: number, room?: string) {
  const bot = room && [...room].length > 18 ? [...room].slice(0, 17).join("") + "…" : room;
  return count ? t(key(room ? "room" : "count"), { things: things(count), bot: bot ?? "" }) : t(key("empty"));
}

export function chipHeadline(model: ChipModel, botName: string): string {
  if (model.only) {
    const item = model.only;
    if (item.state === "undone") return t(key("undone"));
    if (item.state === "suggested") return t(key("suggested"), { text: chipClause(item.text).replace(/[.!?\u2026]+$/u, "") });
    if (item.kind === "lesson" || item.kind === "remembered") {
      const text = item.text.replace(/\s+/g, " ").trim().replace(/\.$/, "").replace(/^(The|Lead)\b/, word => word.toLowerCase());
      return t(key(item.kind === "lesson" ? "lesson.3" : "remembered.7"), { text });
    }
    return t(templateKey(item.group, item.template) as LocaleKey, { bot: botName, text: chipClause(item.text) });
  }
  const active = model.items.filter(item => item.state === "active");
  if (active.length && active.every(item => item.kind === "improved" || item.kind === "kept")) {
    return t(key("merge.learned"), { bot: botName, learned: things(active.length) });
  }
  return counted(active.length);
}

export type SheetAction = "edit" | "undo" | "notExample" | "keep" | "keepIt";
export function sheetActions(item: ChipItem, now: number): SheetAction[] {
  if (item.state === "undone") return item.actions.restorable && (item.kind === "remembered" || keepAvailable(item, now)) ? ["keep"] : [];
  if (item.state === "suggested") return item.actions.keepIt ? ["keepIt"] : [];
  const out: SheetAction[] = [];
  if (item.actions.edit) out.push("edit");
  if (item.actions.undo || item.actions.forget) out.push("undo");
  if (item.actions.notExample) out.push("notExample");
  return out;
}

export interface LearnedChipProps {
  onOpenChange?: (open: boolean) => void;
  botId?: string;
  room?: boolean;
  readBack?: ThreadChips["readBack"];
  botName: string;
  items: readonly ChipItem[];
  handlers: LearnedChipHandlers;
  /** Called after any change so the list can be read again. */
  onChanged?: () => void;
  /** Start with the details showing (tests and previews). */
  defaultOpen?: boolean;
  /** For tests and previews. */
  now?: number;
}

/** A waiting suggestion: one quiet line with one tap. No sheet, no dialog, no dismiss button; it fades from here on its own. Each
 * suggestion stands alone, so it keeps its tap even when something else was learned under the same reply. */
function SuggestionLine({ botName, item, handlers, onChanged }: { botName: string; item: ChipItem; handlers: LearnedChipHandlers; onChanged?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /** What a kept suggestion now does, shown for a few seconds in place of the line. */
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openAccess = useContext(AccessLinkContext);
  useEffect(() => () => { if (reloadTimer.current) clearTimeout(reloadTimer.current); }, []);
  if (confirmed) return <p role="status" className="mt-1.5 text-[12.5px] text-ink-secondary" data-testid="learned-chip-confirmed">{confirmed}</p>;
  // Approvals follow the Access settings; no lesson can change them, so there is nothing to keep.
  if (item.aboutApprovals) return (
    <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1" data-testid="learned-chip-suggestion">
      <span className="min-w-0 break-words text-[12.5px] leading-snug text-ink-secondary">{t(key("approvalsNote"), { bot: botName })}</span>
      {openAccess && <button type="button" data-learned-focus="open-access" className={ACTION} onClick={openAccess}>{t(key("openAccess"))}</button>}
    </div>
  );
  const keep = () => {
    setBusy(true); setFailed(false);
    handlers.keepSuggestion(item).then(() => {
      setConfirmed(t(key(item.keepScope === "thread" ? "keptHere" : item.keepScope === "customers" ? "keptCustomers" : item.keepScope === "everywhere" ? "keptEverywhere" : "keptChats"), { bot: botName }));
      // The list is read again after the confirmation has been seen, not before.
      reloadTimer.current = setTimeout(() => onChanged?.(), 4000);
    }, () => setFailed(true)).finally(() => setBusy(false));
  };
  return (
    <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1" data-testid="learned-chip-suggestion">
      <span className="min-w-0 break-words text-[12.5px] leading-snug text-ink-secondary">{t(key("suggested"), { text: chipClause(item.text).replace(/[.!?\u2026]+$/u, "") })}</span>
      <button type="button" data-learned-focus={`keep-it:${item.eventId}`} disabled={busy} className={ACTION} onClick={keep}>{t(key("keepIt"))}</button>
      {failed && <span role="status" className="text-[12px] text-ink-secondary">{t(key("failed"))}</span>}
    </div>
  );
}

export function LearnedChip(props: LearnedChipProps) {
  const waiting = props.items.filter(item => item.state === "suggested" && Boolean(item.eventId));
  const rest = props.items.filter(item => item.state !== "suggested");
  return (
    <>
      <LearnedChipBody {...props} items={rest} />
      {waiting.map(item => <SuggestionLine key={item.eventId} botName={props.botName} item={item} handlers={props.handlers} onChanged={props.onChanged} />)}
    </>
  );
}

type Operation = "edit" | "undo" | "keep";
type Failure = { message: string; check?: Operation };
const revisedFailures: Record<string, LocaleKey> = {
  unknownUndo: "freshStart.unknown", changed: "memoryReview.error.conflict", unchanged: "memoryReview.error.reused",
};

function LearnedChipBody({ botName, botId, room, items, handlers, readBack, onOpenChange, defaultOpen = false, now: fixedNow }: LearnedChipProps) {
  const [clock, setClock] = useState(Date.now);
  const now = fixedNow ?? clock;
  const [open, setOpen] = useState(defaultOpen);
  const [memory, setMemory] = useState(false);
  const [editing, setEditing] = useState<ChipItem>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState<Record<string, Failure | undefined>>({});
  const [archived, setArchived] = useState<(ChipItem & { index: number })[]>([]);
  const [active, setActive] = useState<string>();
  const [focusNext, setFocusNext] = useState<string>();
  const root = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const sheetId = useId();
  const generation = useRef(0);
  const model = buildChip(items, now);
  const live = model?.items ?? [];
  const count = live.filter(i => i.state === "active").length;
  const rows = [...live];
  for (const item of archived) {
    if (!rows.some(i => i.eventId === item.eventId)) rows.splice(Math.min(item.index, rows.length), 0, item);
  }
  rows.sort((a, b) => Number(a.kind === "lesson") - Number(b.kind === "lesson"));
  const improved = live.some(item => item.state === "active" && item.kind === "improved");
  const single = model?.only;
  const name = [...botName].length > 18 ? [...botName].slice(0, 17).join("") + "…" : botName;
  const heading = improved ? t(key("merge.learned"), { bot: name, learned: things(count) }) : counted(count, room && !open ? name : undefined);
  let label = heading;
  if (!open && model) {
    if (room && !improved && single?.state === "active") label = t(key("roomOne"), { bot: name, text: single.text });
    else if (single || !room && !improved || !count) label = chipHeadline(model, name);
  }

  // Keep the open card for Put back even after the last stored item disappears.
  useEffect(() => onOpenChange?.(open && rows.length > 0), [onOpenChange, open, rows.length]);

  useLayoutEffect(() => {
    const button = chip.current;
    if (!button || open) return;
    const measure = () => {
      const text = button.querySelector<HTMLElement>(".reply-label")!;
      const slot = button.closest(".reply-end");
      const width = slot?.clientWidth ?? 0;
      const compact = width > 0 && width < 520 && !!slot?.querySelector("[data-offer]");
      const box = document.activeElement;
      button.toggleAttribute("data-quiet", box instanceof HTMLElement && !!box.closest("[data-composer]"));
      text.textContent = label;
      const clipped = text.clientWidth > 0 && text.scrollWidth > text.clientWidth;
      text.textContent = compact ? String(count) : clipped ? heading : label;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(button);
    if (button.parentElement) observer.observe(button.parentElement);
    return () => observer.disconnect();
  }, [label, heading, open, count]);
  useEffect(() => {
    if (fixedNow !== undefined) return;
    const times = items.flatMap(i => i.state === "undone" && i.undoneAt ? [i.undoneAt + KEEP_WINDOW_MS] : []).filter(end => end >= clock);
    if (!times.length) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.max(0, Math.min(...times) - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [items, clock, fixedNow]);
  useLayoutEffect(() => {
    if (!editing) return;
    input.current?.focus();
    input.current?.setSelectionRange(editing.text.length, editing.text.length);
  }, [editing]);
  useLayoutEffect(() => {
    if (!focusNext || busy) return;
    const target = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-learned-focus]") ?? []).find(el => el.dataset.learnedFocus === focusNext);
    (target ?? chip.current)?.focus({ preventScroll: true });
    setFocusNext(undefined);
  }, [focusNext, busy, items, open]);
  const close = () => {
    generation.current++;
    setBusy(false); setOpen(false); setEditing(undefined); setDraft("");
    setArchived([]); setFailures({}); setActive(undefined); setFocusNext("chip");
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (e.target instanceof Element && !root.current?.contains(e.target) && e.target.closest('[data-testid="chat-scroll"]')) close();
    };
    document.addEventListener("click", outside);
    window.addEventListener("murage:memory-forgotten", close);
    return () => {
      document.removeEventListener("click", outside);
      window.removeEventListener("murage:memory-forgotten", close);
    };
  }, [open]);
  useEffect(() => {
    if (editing && !items.some(i => i.eventId === editing.eventId && i.state === "active")) {
      setEditing(undefined); setDraft("");
    }
  }, [items, editing]);

  if (!rows.length) return null;
  const fail = (id: string, failure?: Failure) => setFailures(prev => ({ ...prev, [id]: failure }));
  const cancel = () => {
    if (editing) { setFocusNext(`edit:${editing.eventId}`); fail(editing.eventId); }
    setEditing(undefined); setDraft("");
  };
  const run = async (item: ChipItem, operation: Operation, check = false) => {
    const id = item.eventId, epoch = generation.current;
    const text = draft.trim();
    if (operation === "edit" && !check && (text === editing?.text.trim() || text === item.text.trim())) {
      cancel();
      return;
    }
    const index = rows.indexOf(item);
    setBusy(true); fail(id);
    let conflict = false;
    if (!check) {
      try {
        if (operation === "edit") await handlers.edit(item, text);
        else await handlers[operation](item);
      } catch (error) { conflict = (error as { status?: number })?.status === 409; }
    }
    // A reply can be lost after commit. Only the fresh list or exact archived version can settle the action.
    const current = await readBack?.(item);
    if (generation.current !== epoch) return;
    setBusy(false);
    if (current === undefined) {
      fail(id, { message: operation === "edit" ? "unknownEdit" : operation === "keep" ? "unknownBack" : "unknownUndo", check: operation });
    } else if (operation === "edit") {
      if (current?.state !== "active" || current.text === text) cancel();
      else if (current.text === item.text) fail(id, { message: "notSaved" });
    } else if (current?.state === "undone") {
      if (item.kind === "remembered") setArchived(prev => [...prev.filter(i => i.eventId !== id), { ...current, index }]);
      if (operation === "keep") fail(id, { message: "notBack" });
      setFocusNext(`keep:${id}`);
    } else {
      setArchived(prev => prev.filter(i => i.eventId !== id));
      if (operation === "undo" && current) fail(id, { message: conflict || current.text !== item.text ? "changed" : "unchanged" });
      setFocusNext("chip");
    }
  };

  return (
    <div ref={root} className={open ? "reply-card" : "reply-line"} data-testid="learned-chip"
      onKeyDown={event => { if (escapeCancels(event) && open) { event.stopPropagation(); close(); } }}>
      <div className="reply-head">
        <button type="button" ref={chip} data-learned-focus="chip" className={`reply-memory ${FOCUS}`}
          aria-expanded={open} aria-controls={sheetId} aria-label={t(key(room ? "chipLabel" : "details"), { bot: botName })}
          onClick={() => open ? close() : setOpen(true)}>
          {count ? <Brain size={14} /> : <RotateCcw size={14} />}
          <span className="reply-label">{label}</span>
          {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
        </button>
        {open && <button type="button" className="reply-link" onClick={() => setMemory(true)}>{t(key("open"))}</button>}
      </div>
      {open && <div id={sheetId} role="group" aria-label={t(key("sheetLabel"), { bot: botName })}>
        {rows.map((item, index) => {
          const id = item.eventId, gone = item.state === "undone", lesson = item.kind === "lesson";
          const error = failures[id], edit = editing?.eventId === id;
          const changed = edit && editing.text !== item.text;
          const revised = item.edited || (lesson && (item.lessonVersion ?? 1) > 1);
          const failure = revised && error && revisedFailures[error.message];
          return <div key={id} className="reply-item" data-lesson={lesson || undefined} data-active={(active ? active === id : index === 0) || undefined}
            data-edit={edit || undefined} data-undone={gone || undefined} onClick={() => setActive(id)} onFocus={() => setActive(id)}>
            {edit ? <form onSubmit={event => { event.preventDefault(); if (!busy && draft.trim()) void run(item, "edit"); }}>
              <input ref={input} value={draft} maxLength={item.kind === "remembered" ? 1000 : LESSON_MAX} readOnly={busy}
                aria-label={t(key("editLabel"), { bot: botName })} onChange={event => { setDraft(event.target.value); fail(id); }}
                onKeyDown={event => { if (escapeCancels(event)) { event.stopPropagation(); cancel(); } }} />
              <div className="reply-edit">
                {changed ? <small role="alert">{t("memoryReview.error.conflict")} {item.text}</small>
                  : <small>{t(key("changeHint"), { bot: botName })}</small>}
                <button type="button" disabled={busy} onClick={cancel}>{t(key("cancel"))}</button>
                <button type="submit" disabled={busy || !draft.trim()}>{t(busy ? "memoryPage.saving" : "learnedChip.save")}</button>
              </div>
            </form> : <div className="reply-row">
              {gone && <Check size={16} aria-hidden="true" />}
              <div className="reply-text">
                {lesson && !gone && <small>{t(key("next"))}</small>}
                <p role={gone ? "status" : undefined}>{!gone ? item.text : revised
                  ? t(lesson ? "memoryPage.event.removed" : "memoryReview.archived")
                  : t(key(lesson ? "undoLesson" : item.kind === "remembered" ? "undoFact" : "undone"), { bot: botName })}</p>
                {item.kind === "improved" && !gone && <small>{t(key("improvedNote"))}</small>}
                {item.first && !gone && !revised && <span className="sr-only">{t(key("firstHint"))}</span>}
                {item.actions.undo && !gone && !revised && <span className="sr-only">{t(key("undoNote"))}</span>}
              </div>
              <div className="reply-actions">
                {sheetActions(item, now).map(action => <button key={action} type="button" disabled={busy}
                  data-learned-focus={`${action}:${id}`}
                  onClick={() => {
                    if (action === "edit") { setDraft(item.text); setEditing(item); fail(id); }
                    else void run(item, action === "keep" ? "keep" : "undo");
                  }}>{action === "undo" && revised ? t(lesson ? "projects.settings.remove" : "memoryReview.archive") : t(key(action))}</button>)}
              </div>
            </div>}
            {error && <div role="alert" className="reply-error"><CircleAlert size={16} /><span>{t(failure || key(error.message), { bot: botName })}</span>
              {error.check ? <button type="button" disabled={busy} onClick={() => void run(item, error.check!, true)}>{t("common.checkAgain")}</button>
                : !edit && <button type="button" onClick={() => setMemory(true)}>{t(key(error.message === "changed" ? "openIt" : "open"))}</button>}
            </div>}
          </div>;
        })}
        {botId && <MemoryLauncher botId={botId} botName={botName} showTrigger={false} open={memory} onOpenChange={setMemory} returnFocusRef={chip} />}
      </div>}
    </div>
  );
}

const ChipsContext = createContext<(ThreadChips & { setTarget: (target: HTMLDivElement | null) => void }) | null>(null);
/** Opens the bot's Permissions section (where approvals live). Absent in a room, where the chip only says where approvals are. */
const AccessLinkContext = createContext<(() => void) | null>(null);
export function AccessLinkProvider({ open, children }: { open: (() => void) | null; children: ReactNode }) {
  return <AccessLinkContext.Provider value={open}>{children}</AccessLinkContext.Provider>;
}
export function ChipsProvider({ value, children }: { value: ThreadChips; children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const slot = target?.dataset.reply === value.latest && target?.dataset.scope === value.scope ? target : null;
  return <ChipsContext.Provider value={{ ...value, setTarget }}>
    <AnswerSlot.Provider value={{ slot, botId: value.botId }}>{children}</AnswerSlot.Provider>
  </ChipsContext.Provider>;
}

export function MessageChip({ messageId, botName }: { messageId: string; botName: string }) {
  const chips = useContext(ChipsContext);
  const [expanded, setExpanded] = useState(false);
  const botId = chips?.speakers.get(messageId);
  if (!chips || !botId) return null;
  const latest = !!chips.botId && chips.latest === messageId;
  const items = chips.byReply.get(messageId)?.filter(i => !i.botId || i.botId === botId);
  const show = !!items?.length || expanded;
  if (!latest && !show) return null;
  const active = items?.filter(i => i.state === "active") ?? [];
  return <div key={chips.scope + messageId} className="reply-end" ref={latest ? chips.setTarget : undefined}
    data-reply={messageId} data-scope={chips.scope} data-latest={latest || undefined}>
    {show && <LearnedChip botName={botName} botId={botId} room={!chips.botId} items={items ?? []} handlers={chips.handlers}
      onOpenChange={setExpanded} onChanged={chips.reload} readBack={chips.readBack} />}
    {active.length > 0 && <span className="sr-only" role="status">{active.some(i => i.kind === "improved")
      ? t(key("merge.learned"), { bot: botName, learned: things(active.length) })
      : t(key("arrival"), { bot: botName, things: things(active.length) })}</span>}
  </div>;
}
