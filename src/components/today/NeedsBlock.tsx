// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's Needs you card (Today slice 1.0.18; the one look 1.0.27): Decide, then Worth a look, three lines in all in
// Calm. Every row is decided by needsLines (src/lib/today-needs.ts); this only draws them.
//
//   - count not known: "Checking what needs you."
//   - nothing owed and no line: one line, "Nothing needs you". TodayView does not draw the card at all then; the line
//     is only for the moment between the last answer and the page folding it.
//   - only Worth a look lines: that is the card's title, with their count
//   - owed but no row read yet: one row that opens Needs you (never "Nothing needs you" while count > 0)
//   - "and {n} more" expands in place to every line Today holds; "Show less" folds it; owed items Today cannot
//     name end the list with "Open Needs you for the rest" (or are the "and {n} more" itself when nothing is hidden)
//   - a failed run says why in plain words (plainReason) and when it runs next; the raw words are behind Details
//
// `mode="all"` (Detailed) draws every line with no cap and no "Show less". Not drawn on the browser door (TodayView
// decides): the door has no Needs you read.
//
// NEEDSYOU-INLINE-APPROVE (1.0.18, Sean): a Decide row that is a waiting request gets `quickAnswer` beside its
// button (never inside it): the door's own one-click Approve / Don't allow, loaded on first use (today-quick.tsx).
// Once its card is read the row says WHAT it asks (`said`); once answered its controls go and focus
// moves to the next row's open button.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ChevronRight, LogIn, TriangleAlert, Wallet } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { plainReason, type TodayText } from "@/lib/today-model";
import type { NeedsLine, NeedsLines } from "@/lib/today-needs";
import { ResolvedNeedsRow } from "@/components/needs/ResolvedNeedsRow";
import { Count } from "@/components/ui/Badge";
import { Lead, Row as KitRow, Rows } from "@/components/ui/Row";
import { CardSubhead } from "@/components/ui/Card";
import { CardFoot } from "./TodayCards";
import { coverRequests } from "./board-hold";
import { RawDetails } from "./RawDetails";
import { say } from "./say";
import type { TodayQuickSlot } from "./today-quick";
import "./today-cards.css";

export interface NeedsBlockProps {
  needs: NeedsLines;
  /** Calm only: the "and {n} more" state, expanded in place */
  expanded: boolean;
  onExpand: () => void;
  onCollapse: () => void;
  /** "calm" caps at the needsLines cap; "all" (Detailed) draws every line, no "Show less" */
  mode?: "calm" | "all";
  /** the count, for the one row shown while it is known but no row is read yet */
  count: number | undefined;
  /** The count or rows may be out of date. A stale zero never reads as "Nothing needs you". */
  stale?: boolean;
  onOpenLine: (line: NeedsLine) => void;
  /** the Needs you door */
  onOpenDoor: () => void;
  /** the one-click answer beside a Decide row that is a waiting request (TodayView passes todayQuickAnswer) */
  quickAnswer?: (line: NeedsLine, slot: TodayQuickSlot) => ReactNode;
  /** Which retired slots were answered here. */
  answered?: ReadonlySet<string>;
  /** a one-click answer was accepted */
  onAnswered?: (line: NeedsLine) => void;
  /** what each answerable row asks, once its card is read, by line id */
  said?: Readonly<Record<string, string>>;
  onSaid?: (line: NeedsLine, text: string) => void;
  /** the bot a line is about, drawn at 28 px; none gives the line's own mark */
  avatar?: (line: NeedsLine) => ReactNode;
  /** a failed routine's next run ("Next Friday 07:30"), when it has one */
  nextRun?: (routineId: string) => string;
  /** the page already has its one accent button (the engine notice), so the first Approve is a plain one */
  plain?: boolean;
  /** the list is in use (pointer, finger or keyboard), so the page keeps the card */
  /** the pointer is on the board: letting go of an answered row now would move the card it is on */
  still?: boolean;
  onHeld?: (held: boolean) => void;
}

// In use, a row never gets lower than --row; while its answer goes out, or while the pointer is below it (data-fixed), no
// higher either: "Sending…", a refusal or a card read late would otherwise move the next row's Approve under the pointer.
const steady = "min-h-(--row) data-fixed:max-h-(--row) data-fixed:overflow-hidden has-[[aria-busy=true]]:max-h-(--row) has-[[aria-busy=true]]:overflow-hidden";

const MARK = { reconnect: LogIn, restore: LogIn, connection: LogIn, spendJump: Wallet } as const;

function Row({ line, onOpen, answer, said, avatar, next, first }: { line: NeedsLine; onOpen: (line: NeedsLine) => void; answer?: ReactNode; said?: string; avatar?: ReactNode; next?: string; first?: boolean }) {
  const reason = line.kind === "failed" && line.detail && "raw" in line.detail ? plainReason(line.detail.raw) : null;
  const why: TodayText | null = reason ? reason.line : line.detail;
  const meta = [line.meta && say(line.meta), why && say(why), next].filter((part): part is string => Boolean(part)).map((part, i, all) => (i < all.length - 1 ? part.replace(/\.$/, "") : part)).join(" · ");
  const text = answer && said ? said : say(line.text);
  const act = say(line.act);
  return (
    <li data-today-row={line.id} data-lead="" data-first={first ? "" : undefined} data-review={line.request?.review ? "" : undefined} className={cn("lk-item", steady)}>
      <div className="lk-row" data-press="" data-wrap="" data-acts={answer ? "" : undefined}>
        <span className="lk-row-lead">{avatar ?? <Lead icon={line.kind in MARK ? MARK[line.kind as keyof typeof MARK] : TriangleAlert} tone="warn" />}</span>
        <div className="lk-row-main">
          <div className="lk-row-title">
            <button type="button" dir="auto" className="lk-row-hit" onClick={() => onOpen(line)} data-line={line.kind} data-today-line={line.id}>
              {/* APPROVALS-SIMPLE-1018 (needs-inline Astra r2 High): a row with an answer beside it WRAPS its line, so the
                  end of what is approved is never cut away by CSS. */}
              <span id={answer ? `today-line-${line.id}` : undefined}>{text}</span>
            </button>
          </div>
          {meta && <div dir="auto" className="lk-row-meta">{meta}</div>}
        </div>
        {answer && <div className="lk-row-acts">{answer}</div>}
        {/* The whole row is the button. Where there is room its right end says what a press does; on a phone it is an arrow. */}
        <span aria-hidden="true" className="t-go"><span className="lk-btn">{act}<ArrowRight className="lk-ico lk-flip" /></span><ChevronRight className="lk-ico lk-row-arrow lk-flip" /></span>
      </div>
      {reason?.details && <div className="lk-row-under"><RawDetails text={reason.details} /></div>}
    </li>
  );
}

export function NeedsBlock({ needs, expanded, onExpand, onCollapse, mode = "calm", count, stale = false, onOpenLine, onOpenDoor, quickAnswer, answered, onAnswered, said, onSaid, avatar, nextRun, plain, onHeld, still = false }: NeedsBlockProps) {
  const title = t("ux.l2a.today.needs.title");
  const section = useRef<HTMLElement>(null);
  const all = mode === "all" || expanded;
  const liveShown = all ? needs.all : needs.lines;
  const [held, setHeld] = useState<readonly NeedsLine[] | null>(null);
  const inUse = held !== null;
  useEffect(() => { onHeld?.(inUse); }, [inUse]);
  useEffect(() => () => onHeld?.(false), []);
  const heights = useRef(new Map<string, number>());
  const pointer = useRef(false), keyboard = useRef(false), keyed = useRef(false);
  const openRows = () => section.current?.querySelectorAll<HTMLElement>("li[data-today-row]:not([data-needs-resolved])") ?? [];
  // The mouse's height on the page while it is over the list, a finger's while it is down.
  const pointerY = useRef<number | null>(null);
  // A finger is down, or its click has not come yet: a row the mouse had fixed must not grow under it in between.
  const tapping = useRef(false);
  const [staleShown, setStaleShown] = useState(stale);
  if (!held && staleShown !== stale) setStaleShown(stale);
  // Rows above the pointer stay exactly as they are; its own row and those below it may grow, which moves nothing under it.
  const steadyRows = () => {
    const y = pointerY.current;
    for (const { row, box } of [...openRows()].map((row) => ({ row, box: row.getBoundingClientRect() }))) {
      if (box.height <= 0) continue;
      heights.current.set(row.dataset.todayRow!, box.height);
      row.style.setProperty("--row", `${box.height}px`);
      if (y !== null && box.bottom <= y) row.setAttribute("data-fixed", "");
      else if (!tapping.current) row.removeAttribute("data-fixed");
    }
    if (!held) return;
    // An answer or a new request: the next waiting lines go below the last one, and wait while the pointer is down there.
    const waiting = new Set(needs.all.map((line) => line.id)), kept = new Set(held.map((line) => line.id));
    const free = liveShown.length - held.filter((line) => waiting.has(line.id)).length;
    const next = needs.all.filter((line) => !kept.has(line.id)).slice(0, Math.max(0, free));
    const end = section.current?.querySelector("ul[data-decide]")?.getBoundingClientRect().bottom ?? -Infinity;
    if (next.length && (y === null || y <= end)) setHeld([...held, ...next]);
  };
  useLayoutEffect(() => {
    if (held) { steadyRows(); return; }
    for (const row of openRows()) {
      row.removeAttribute("data-fixed");
      // a row whose answer is still out keeps the height it had when it was pressed
      if (!row.querySelector("[aria-busy=true]")) row.style.removeProperty("--row");
    }
  });
  const owed = useRef(false), stillNow = useRef(still);
  stillNow.current = still;
  const letGo = (to: EventTarget | null, byPointer: boolean) => {
    owed.current = (byPointer || stillNow.current) && to instanceof Element && to.closest("[data-today-view]") !== null;
    if (!owed.current) setHeld(null);
  };
  const hold = (y: number | null = pointerY.current) => {
    pointerY.current = y;
    if (liveShown.length === 0) return;
    steadyRows();
    setHeld((rows) => rows ?? liveShown);
  };
  useEffect(() => {
    if (!quickAnswer) return;
    const keyedDown = () => { keyed.current = true; };
    const outside = (event: Event) => {
      if (section.current?.contains(event.target as Node)) return;
      if (event.type === "pointerdown") pointer.current = false;
      keyboard.current = false;
      if (!pointer.current) letGo(event.target as Element, event.type === "pointerdown");
    };
    document.addEventListener("keydown", keyedDown, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("keydown", keyedDown, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [quickAnswer]);
  // A pointer that goes on to another card of the board: the rows let go once it has left the board (or its tap is over).
  useEffect(() => {
    if (still || !owed.current) return;
    owed.current = false;
    if (!pointer.current && !keyboard.current) setHeld(null);
  }, [still]);
  // Once an answer removes its controls, move focus to a row's Open button.
  const focusNext = useRef<string | null>(null);
  useEffect(() => {
    const id = focusNext.current;
    if (id === null) return;
    focusNext.current = null;
    const buttons = [...(section.current?.querySelectorAll<HTMLButtonElement>("button[data-today-line]") ?? [])];
    const next = buttons.find((button) => button.dataset.todayLine === id) ?? buttons[0];
    // the last row answered: the block's heading (every state draws it), so focus is never dropped on the page
    (next ?? document.getElementById("today-needs"))?.focus({ preventScroll: pointer.current || !keyboard.current });
  });
  const shown = held ?? liveShown;
  const drawn = new Set(shown.map(line => line.id));
  // An approval in view takes over only once its details and buttons mount.
  useLayoutEffect(() => coverRequests(needs.all.flatMap(({ id, kind, request }) =>
    request && (drawn.has(id) ? kind === "question" : !all) ? [`${request.threadId}:${request.messageId}`] : []
  )), [needs, shown, all]);
  if (!held && needs.checking && !needs.all.length) {
    return (
      <section aria-labelledby="today-needs" className="lk-card">
        <div className="lk-card-head"><h2 id="today-needs" tabIndex={-1} className="lk-card-title focus:outline-none">{title}</h2></div>
        <div className="lk-quiet"><p role="status">{t("ux.l2a.today.needsChecking")}</p></div>
      </section>
    );
  }
  if (!held && needs.nothing) {
    return (
      <section aria-labelledby="today-needs" data-needs="quiet" className="lk-quiet">
        {!stale && <span aria-hidden="true" className="lk-dot" data-tone="ok" />}
        <h2 id="today-needs" tabIndex={-1} className="focus:outline-none">{stale ? t("ux.l2a.door.needsStale", { label: title }) : t("ux.l2a.today.needs.none")}</h2>
      </section>
    );
  }
  const live = new Map(needs.all.map(line => [line.id, line]));
  const hidden = needs.all.filter((line) => !drawn.has(line.id)).length;
  const decide = shown.filter((line) => line.level === "decide");
  const look = shown.filter((line) => line.level === "look");
  // Lines past the cap expand here; owed items Today cannot name go to the door.
  const moreHere = !all && hidden > 0;
  const moreToDoor = !all && hidden === 0 && needs.unnamed > 0 && shown.length > 0;
  const rest = all && needs.rest;
  // Nothing owed: what is worth a look is the card itself, with its own count.
  const lookOnly = decide.length === 0 && look.length > 0 && !count;
  const label = lookOnly ? t("ux.l2a.today.needs.look") : title;
  const total = lookOnly ? needs.look : count;
  const firstLive = plain ? undefined : decide.find((line) => live.has(line.id) && line.request)?.id;
  const answerFor = (line: NeedsLine): ReactNode => {
    if (!quickAnswer || !line.request) return undefined;
    const at = shown.findIndex((entry) => entry.id === line.id);
    const settled = () => {
      focusNext.current = shown[at + 1]?.id ?? shown[at - 1]?.id ?? "";
      onAnswered?.(line);
    };
    return quickAnswer(line, { labelledBy: `today-line-${line.id}`, settled, said: (text) => onSaid?.(line, text) }) ?? undefined;
  };
  const wordsOf = (line: NeedsLine) => said?.[line.id] || say(line.text);
  const lastAnswered = [...answered ?? []].at(-1);
  const justAnswered = held?.find((line) => line.id === lastAnswered && !live.has(line.id));
  const drawRow = (slot: NeedsLine) => {
    const line = live.get(slot.id);
    return line
      ? <Row key={line.id} line={line} onOpen={onOpenLine} answer={answerFor(line)} said={said?.[line.id]} avatar={avatar?.(line)} first={line.id === firstLive}
          next={line.target.type === "run" ? nextRun?.(line.target.routineId) : undefined} />
      : <ResolvedNeedsRow key={slot.id} id={slot.id} today height={heights.current.get(slot.id)}
          line={wordsOf(slot)} status={answered?.has(slot.id) ? t("questions.answered") : "No longer waiting"} />;
  };
  return (
    <section ref={section} aria-labelledby="today-needs" data-needs={all ? "all" : "capped"} className="lk-card t-needs"
      // Only a mouse can leave the list by moving. A finger's own leave comes with every tap: its next tap outside lets go.
      onPointerOver={quickAnswer && ((event) => { if (event.pointerType !== "mouse") return; tapping.current = false; keyed.current = false; pointer.current = true; hold(event.clientY); })}
      onPointerLeave={quickAnswer && ((event) => { hold(null); if (event.pointerType !== "mouse") return; pointer.current = false; if (!keyboard.current) letGo(event.relatedTarget, true); })}
      onPointerDown={quickAnswer && ((event) => { tapping.current = event.pointerType !== "mouse"; keyed.current = false; hold(event.clientY); })}
      onPointerCancel={quickAnswer && (() => { tapping.current = false; hold(null); })}
      // A screen reader sends a click and nothing before it.
      onClickCapture={quickAnswer && (() => { tapping.current = false; hold(); })}
      onKeyDown={quickAnswer && (() => { keyboard.current = true; hold(); })}
      onFocus={quickAnswer && (() => { if (keyed.current) { keyboard.current = true; hold(); } })}>
      <div className="lk-card-head">
        <h2 id="today-needs" tabIndex={-1} className="lk-card-title focus:outline-none">
          {staleShown ? <span role="status" data-needs-stale="">{t("ux.l2a.door.needsStale", { label })}</span> : label}
        </h2>
        {total !== undefined && total > 0 && !staleShown && <Count value={total} loud={!lookOnly} />}
      </div>
      {quickAnswer && <p role="status" className="sr-only">{justAnswered && `${wordsOf(justAnswered)} ${t("questions.answered")}`}</p>}
      {shown.length === 0 ? (
        // Owed, but no row read yet (or none Today can name): one row to the door. Never "Nothing needs you" here.
        <Rows><KitRow title={count === 1 ? t("ux.l2a.tag.needsOne") : t("ux.l2a.tag.needsMany", { n: count ?? needs.unnamed })} meta={t("ux.l2a.today.openNeeds")} onOpen={onOpenDoor} /></Rows>
      ) : (
        <>
          {decide.length > 0 && (
            <>
              <CardSubhead>{t("ux.l2a.today.needs.decide")}</CardSubhead>
              <ul data-decide="" className="lk-rows">{decide.map(drawRow)}</ul>
            </>
          )}
          {look.length > 0 && (
            <>
              {!lookOnly && <CardSubhead>{t("ux.l2a.today.needs.look")}</CardSubhead>}
              <ul className="lk-rows">{look.map(drawRow)}</ul>
            </>
          )}
        </>
      )}
      {moreHere && <CardFoot expanded={false} onPress={() => { setHeld(null); onExpand(); }}>{t("ux.l2a.today.needs.more", { n: hidden + needs.unnamed })}</CardFoot>}
      {moreToDoor && <CardFoot onPress={onOpenDoor}>{t("ux.l2a.today.needs.more", { n: needs.unnamed })}</CardFoot>}
      {rest && <CardFoot onPress={onOpenDoor}>{t("ux.l2a.today.needs.rest")}</CardFoot>}
      {expanded && mode === "calm" && <CardFoot expanded onPress={() => { setHeld(null); onCollapse(); }}>{t("ux.l2a.today.needs.less")}</CardFoot>}
    </section>
  );
}
