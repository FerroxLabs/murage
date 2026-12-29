// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bot did in one turn (1.0.28, spec/STEPS.md): the line, and the card that opens under it. Its own chunk, loaded with the
// first steps line (LazyStepsLine.tsx). No row is mounted while the line is closed. A row opens only when the server kept
// something behind it (`tool.kept`, StepDetail.tsx); any other says nothing that looks like it would.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, Ban, Check, ChevronRight, CircleAlert, Ellipsis, FilePen, FileText, FolderOpen, Globe, ListTodo, Mail, Monitor, Pause, Plug, Search, SquareTerminal, Trash2, TriangleAlert, Users, Wrench, X, type LucideIcon } from "lucide-react";
import "./steps.css";
import type { Message } from "@/state/store";
import type { StepsItem } from "@/lib/activity-runs";
import { cn } from "@/lib/cn";
import { formatElapsed } from "@/lib/working-time";
import { WorkingDots, WorkingTimer } from "./WorkingIndicator";
import { HelperRows } from "./HelpersLine";
import { StepDetail } from "./StepDetail";
import { CLAUDE_BLOCKS, toolFailureSummary } from "../../shared/tool-failure-summary";
import { capital, plain, rowsOf, statusesOf, stepMs, stepOf, stepsIn, stepWords, summarise, useStepsCopy, words, type StepKind, type StepRow, type StepsCopy, type StepsKey, type TurnState, type Words } from "@/lib/step-words";

const LIVE_ROWS = 12, FINISHED_ROWS = 14, MORE_ROWS = 200;
const ICON: Record<StepKind, LucideIcon> = {
  read: FileText, list: FolderOpen, search: Search, webSearch: Globe, webPage: Globe, write: FileText, edit: FilePen, delete: Trash2, move: FolderOpen,
  command: SquareTerminal, email: Mail, app: Plug, ask: Users, browser: AppWindow, computer: Monitor, plan: ListTodo, other: Wrench,
};

export interface StepsLineProps {
  item: StepsItem;
  threadId: string;
  /** whose steps these are: the line's spoken label names the bot */
  botName: string;
  /** the item's turn is the one that runs now */
  live: boolean;
  /** that turn is held on a question to the owner */
  waiting: boolean;
  /** when the turn began, for the one clock */
  since?: number | null;
  narrow?: boolean;
  /** Settings, Show tool calls: the list starts open */
  toolCalls: boolean;
  /** a search hit or a jump lands on a row in here */
  focusedId?: string | null;
}

export function StepsLine({ item, threadId, botName, live, waiting, since, narrow = false, toolCalls, focusedId }: StepsLineProps) {
  const copy = useStepsCopy();
  const steps = useMemo(() => item.messages.filter((message) => message.kind === "activity"), [item.messages]);
  const turn = useMemo(() => ({ live, waiting }), [live, waiting]);
  const helpers = item.helpers?.length ? item.helpers : undefined;
  const line = useMemo(() => {
    if (steps.length) return summarise(copy, steps, turn, { narrow, complete: item.complete });
    return { text: capital(plain(words(copy, "ask", "past", { n: helpers?.length ?? 1 }))), total: 0, showTotal: false, failed: 0, denied: 0, blocked: 0, notRun: 0, unfinished: 0, didntWork: 0 };
  }, [copy, steps, turn, narrow, item.complete, helpers]);
  // one step and nothing else to list: the line is the step itself
  const single = steps.length === 1 && item.messages.length === 1 && !helpers && item.complete ? steps[0]! : undefined;
  const reason = single && detailOf(single);
  // the line of a single step opens to what is kept of it
  const direct = single && !reason && single.tool?.kept ? single : undefined;
  const opens = !single || Boolean(reason) || Boolean(direct);
  const holdsFocus = Boolean(focusedId) && item.messages.some((message) => message.id === focusedId);
  const [chosen, setOpen] = useState<boolean | undefined>(holdsFocus || undefined);
  const open = chosen ?? (toolCalls && !direct);
  useEffect(() => { if (holdsFocus) setOpen(true); }, [holdsFocus]);
  const button = useRef<HTMLButtonElement>(null);
  const cardId = useId();

  const status = single ? statusesOf(steps, turn)[0]! : undefined;
  const said: Words = waiting ? { before: copy("steps.waiting"), object: "", after: "" }
    : single ? stepWords(copy, stepOf(single), status!) : { before: line.text, object: "", after: "" };
  const Single = single ? ICON[stepOf(single).kind] : undefined;
  const glyph = waiting ? <Pause size={14} className="text-warning" />
    : live ? <WorkingDots size={3.5} />
      : line.failed ? <TriangleAlert size={14} className="text-danger" />
        : line.denied || line.blocked || line.notRun ? <Ban size={14} />
        : line.unfinished || line.didntWork ? <CircleAlert size={14} />
          : !item.complete ? <Ellipsis size={14} />
          : Single ? <Single size={14} /> : <Check size={14} />;
  const counts: ReactNode[] = [];
  const spoken = [plain(said)];
  const add = (key: string, text: string, className?: string) => { counts.push(<Part key={key} className={className}>{text}</Part>); spoken.push(text); };
  if (!waiting && line.showTotal) add("total", copy("steps.steps", { n: line.total }));
  if (!waiting && line.failed) add("failed", single ? copy("steps.failed") : copy("steps.nFailed", { n: line.failed }), "text-danger");
  if (!waiting && line.didntWork) add("didntWork", single ? copy("steps.didntWork") : copy("steps.nDidntWork", { n: line.didntWork }));
  if (!waiting && line.denied) add("denied", single ? copy("steps.denied") : copy("steps.nDenied", { n: line.denied }));
  if (!waiting && line.blocked) add("blocked", single ? copy("steps.blocked") : copy("steps.nBlocked", { n: line.blocked }));
  if (!waiting && line.notRun) add("notRun", single ? copy("steps.notRun") : copy("steps.nNotRun", { n: line.notRun }));
  if (!waiting && !live && line.unfinished) add("unfinished", single ? copy("steps.unfinished") : copy("steps.nUnfinished", { n: line.unfinished }));
  if (!live && !waiting && item.elapsedMs !== undefined && item.elapsedMs >= 1_000) add("time", formatElapsed(item.elapsedMs), "tabular-nums");
  const body = (
    <>
      <span aria-hidden="true" className="steps-glyph">{glyph}</span>
      <span className="steps-said">
        <span className="steps-words"><Spoken words={said} /></span>
        {counts}
        {live && !waiting && since != null && <Part><WorkingTimer since={since} /></Part>}
      </span>
    </>
  );
  const close = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !open || !opens) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    button.current?.focus();
  };
  return (
    <div className="steps" data-testid="steps" data-state={waiting ? "waiting" : live ? "live" : "done"} onKeyDown={close}>
      {opens ? (
        <button ref={button} type="button" data-run-toggle className="steps-line" aria-expanded={open} aria-controls={open ? cardId : undefined}
          aria-label={`${copy("steps.label", { bot: botName, words: spoken.join(", ") })}. ${copy(open ? "steps.hide" : "steps.show")}.`} onClick={() => setOpen(!open)}>
          {body}
          <ChevronRight size={14} aria-hidden="true" className="steps-chevron" />
        </button>
      ) : <div className="steps-line" data-mid={single?.id}>{body}</div>}
      {(live || waiting) && <span className="sr-only" aria-live="polite">{plain(said)}</span>}
      {open && opens && (
        <div id={cardId} className="steps-card">
          {direct ? <StepDetail copy={copy} threadId={threadId} message={direct} />
            : <StepsCard copy={copy} item={item} threadId={threadId} turn={turn} focusedId={focusedId} />}
          {helpers && <div className="steps-helpers"><HelperRows helpers={helpers} /></div>}
        </div>
      )}
    </div>
  );
}

function Part({ className, children }: { className?: string; children: ReactNode }) {
  return <span className="steps-part"><span aria-hidden="true">·</span><span className={className}>{children}</span></span>;
}
function Spoken({ words: said }: { words: Words }) {
  return <>{said.before}{said.object && <b>{said.object}</b>}{said.after}</>;
}

function StepsCard({ copy, item, threadId, turn, focusedId }: { copy: StepsCopy; item: StepsItem; threadId: string; turn: TurnState; focusedId?: string | null }) {
  const { live } = turn;
  const rows = useMemo(() => rowsOf(item.messages, turn), [item.messages, turn]);
  const [more, setMore] = useState(0);
  const focusAt = focusedId ? rows.findIndex((row) => holds(row, focusedId)) : -1;
  const base = live ? LIVE_ROWS : FINISHED_ROWS;
  // a landing on a row further down draws the list up to it
  const take = Math.max(base + more, focusAt < 0 ? 0 : live ? rows.length - focusAt : focusAt + 1);
  const drawn = live ? rows.slice(-take) : rows.slice(0, take);
  const rest = live ? rows.slice(0, Math.max(0, rows.length - take)) : rows.slice(take);
  const hidden = rest.reduce((sum, row) => sum + stepsIn(row), 0);
  const button = rest.length > 0 && (
    <li><button type="button" className="steps-more" data-step-stop onClick={() => setMore(more + MORE_ROWS)}>
      {rest.length > MORE_ROWS ? copy("steps.more", { n: live ? rest.slice(-MORE_ROWS).reduce((sum, row) => sum + stepsIn(row), 0) : rest.slice(0, MORE_ROWS).reduce((sum, row) => sum + stepsIn(row), 0) })
        : hidden === 1 ? copy("steps.otherOne") : copy("steps.others", { n: hidden })}
    </button></li>
  );
  const move = (event: KeyboardEvent<HTMLUListElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const stops = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-step-stop]")];
    const at = stops.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    stops[event.key === "Home" ? 0 : event.key === "End" ? stops.length - 1 : Math.min(stops.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };
  if (!rows.length) return null;
  return (
    <ul className="steps-list" aria-label={copy("steps.list")} onKeyDown={move}>
      {live && button}
      {drawn.map((row) => row.kind === "fold"
        ? <Fold key={row.id} copy={copy} threadId={threadId} row={row} openAt={focusedId && holds(row, focusedId) ? focusedId : undefined} />
        : <Row key={row.message.id} copy={copy} threadId={threadId} row={row} />)}
      {!live && button}
    </ul>
  );
}
function holds(row: StepRow, id: string): boolean {
  return row.kind === "fold" ? row.rows.some((one) => one.message.id === id) : row.message.id === id;
}

function Row({ copy, threadId, row }: { copy: StepsCopy; threadId: string; row: Exclude<StepRow, { kind: "fold" }> }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (row.kind === "note") return <li className="steps-note" data-mid={row.message.id} data-testid="step-note">{row.message.text}</li>;
  const ms = stepMs(row.message);
  const refused = row.status === "denied" || row.status === "blocked" || row.status === "notRun";
  const wrong = row.status === "failed" || row.status === "didntWork";
  const Icon = wrong ? X : refused ? Ban : ICON[row.step.kind];
  const word = wrong || row.status === "unfinished" || refused ? copy(`steps.${row.status}` as StepsKey) : undefined;
  const body = (
    <>
      <Icon size={14} aria-hidden="true" className={cn("steps-icon", row.status === "failed" && "text-danger")} />
      <span className="steps-words"><Spoken words={stepWords(copy, row.step, row.status)} /></span>
      {word && <span className={cn("shrink-0", row.status === "failed" && "font-semibold text-danger")}>{word}</span>}
      {ms !== undefined && ms >= 1_000 && <span className="shrink-0 tabular-nums">{formatElapsed(ms)}</span>}
    </>
  );
  const reason = detailOf(row.message) !== undefined && <Reason copy={copy} message={row.message} />;
  if (!row.message.tool?.kept) return <li className="steps-row" data-mid={row.message.id} data-testid="step-row" data-status={row.status}>{body}{reason}</li>;
  return (
    <li data-mid={row.message.id} data-testid="step-row" data-status={row.status} onKeyDown={(event) => {
      if (event.key !== "Escape" || !open) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    }}>
      <button ref={button} type="button" data-step-stop className="steps-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        {body}
        <ChevronRight size={14} aria-hidden="true" className="steps-chevron" />
      </button>
      {reason && <div className="px-3.5 pb-2">{reason}</div>}
      {open && <StepDetail copy={copy} threadId={threadId} message={row.message} />}
    </li>
  );
}
/** What a step that did not work out came back with, as the row keeps it. */
const detailOf = (message: Message) => (message.tool?.ok === false && message.tool.errorDetails?.trim()) || undefined;
function Reason({ copy, message }: { copy: StepsCopy; message: Message }) {
  const detail = detailOf(message);
  if (!detail) return null;
  const rule = Object.entries(CLAUDE_BLOCKS).find(([, text]) => detail === text)?.[0];
  if (rule) return <div className="steps-reason"><p data-testid="tool-chip-reason">{copy(`steps.${rule}` as StepsKey)}</p></div>;
  const reason = toolFailureSummary(detail);
  return (
    <div className="steps-reason">
      <p data-testid="tool-chip-reason">{reason}</p>
      {detail !== reason && <details><summary data-step-stop>{copy("steps.details")}</summary><pre data-testid="tool-chip-detail">{detail}</pre></details>}
    </div>
  );
}
function Fold({ copy, threadId, row, openAt }: { copy: StepsCopy; threadId: string; row: Extract<StepRow, { kind: "fold" }>; openAt?: string }) {
  const [shown, setShown] = useState(openAt ? row.rows.length : 0);
  useEffect(() => { if (openAt) setShown(row.rows.length); }, [openAt, row.rows.length]);
  const Icon = ICON[row.step.kind];
  const button = useRef<HTMLButtonElement>(null);
  // steps that say no more than the fold itself, with nothing kept behind them, have nothing to open to
  const opens = row.rows.some((one) => one.step.object !== undefined || one.message.tool?.kept);
  const body = (
    <>
      <Icon size={14} aria-hidden="true" className="steps-icon" />
      <span className="steps-words"><Spoken words={stepWords(copy, row.step, "done", row.rows.length)} /></span>
    </>
  );
  const left = row.rows.length - shown;
  return (
    <li data-testid="step-fold" data-mid={openAt} onKeyDown={(event) => {
      if (event.key !== "Escape" || !shown) return;
      event.stopPropagation();
      setShown(0);
      button.current?.focus();
    }}>
      {opens ? (
        <button ref={button} type="button" data-step-stop className="steps-row" aria-expanded={shown > 0} onClick={() => setShown(shown ? 0 : MORE_ROWS)}>
          {body}
          <ChevronRight size={14} aria-hidden="true" className="steps-chevron" />
        </button>
      ) : <div className="steps-row">{body}</div>}
      {opens && shown > 0 && (
        <ul className="steps-inner">
          {row.rows.slice(0, shown).map((one) => <Row key={one.message.id} copy={copy} threadId={threadId} row={one} />)}
          {left > 0 && <li><button type="button" className="steps-more" data-step-stop onClick={() => setShown(shown + MORE_ROWS)}>{copy("steps.more", { n: Math.min(MORE_ROWS, left) })}</button></li>}
        </ul>
      )}
    </li>
  );
}
