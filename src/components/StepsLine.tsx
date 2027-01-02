// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bot did in one turn (1.0.28, spec/STEPS.md): the line, and the card that opens under it. Its own chunk, loaded with the
// first steps line (LazyStepsLine.tsx). No row is mounted while the line is closed. A row opens only when the server kept
// something behind it (`tool.kept`, StepDetail.tsx); any other says nothing that looks like it would.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { AppWindow, Ban, ChevronRight, CircleAlert, CircleX, LoaderCircle, Ellipsis, FilePen, FileText, FolderOpen, Globe, ListTodo, Mail, Monitor, Pause, Plug, Search, SquareTerminal, Trash2, TriangleAlert, Users, Wrench, type LucideIcon } from "lucide-react";
import "./steps.css";
import { useStepLabels } from "@/lib/use-step-labels";
import { focusApprovalPanel } from "@/lib/approval-focus";
import { stepIsOpen } from "@/lib/activity-runs";
import type { StepLabel } from "../../shared/step-detail";
import type { Message } from "@/state/store";
import type { StepsItem } from "@/lib/activity-runs";
import { cn } from "@/lib/cn";
import { formatElapsed } from "@/lib/working-time";
import { WorkingDots, WorkingTimer } from "./WorkingIndicator";
import { HelperRows } from "./HelpersLine";
import { StepDetail } from "./StepDetail";
import { CLAUDE_BLOCKS, toolFailureSummary } from "../../shared/tool-failure-summary";
import { capital, labelHint, labelText, plain, rowsOf, statusesOf, stepMs, stepOf, stepsIn, stepWords, summarise, useStepsCopy, words, type StepKind, type StepRow, type StepsCopy, type StepsKey, type TurnState, type Words } from "@/lib/step-words";

const LIVE_ROWS = 12, FINISHED_ROWS = 14, MORE_ROWS = 200;
const ICON: Record<StepKind, LucideIcon> = {
  read: FileText, list: FolderOpen, search: Search, webSearch: Globe, webPage: Globe, write: FileText, edit: FilePen, delete: Trash2, move: FolderOpen,
  command: SquareTerminal, email: Mail, app: Plug, ask: Users, browser: AppWindow, computer: Monitor, plan: ListTodo, other: Wrench,
};

export interface StepsLineProps {
  item: StepsItem;
  helperTranscript?: readonly Message[];
  threadId: string;
  /** whose steps these are: the line's spoken label names the bot */
  botName: string;
  /** the item's turn is the one that runs now */
  live: boolean;
  /** that turn is held on a question to the owner */
  waiting: boolean;
  reviewId?: string;
  reviewMessageId?: string;
  /** when the turn began, for the one clock */
  since?: number | null;
  narrow?: boolean;
  /** Settings, Show tool calls: the list starts open */
  toolCalls: boolean;
  /** a search hit or a jump lands on a row in here */
  focusedId?: string | null;
}

export function StepsLine({ item, helperTranscript, threadId, botName, live, waiting: held, reviewId, reviewMessageId, since, narrow = false, toolCalls, focusedId }: StepsLineProps) {
  const copy = useStepsCopy();
  const steps = useMemo(() => item.messages.filter((message) => message.kind === "activity"), [item.messages]);
  const helpers = item.helpers?.length ? item.helpers : undefined;
  // one step and nothing else to list: the line is the step itself
  const single = steps.length === 1 && item.messages.length === 1 && !helpers && item.complete ? steps[0]! : undefined;
  const pending = steps.filter(message => stepIsOpen(message, live));
  const labels = useStepLabels(threadId, single ? [single] : pending, live, reviewMessageId);
  const waitingId = held && reviewMessageId ? pending.find(message => labels[message.id]?.reviewMessageId === reviewMessageId)?.id : undefined;
  const current = single ?? pending.findLast(message => message.id !== waitingId);
  const waiting = held && !(waitingId && pending.length > 1);
  const turn = useMemo(() => ({ live, waiting: held, waitingId }), [live, held, waitingId]);
  const line = useMemo(() => {
    if (steps.length) return summarise(copy, steps, turn, { narrow, complete: item.complete });
    return { text: capital(plain(words(copy, "ask", "past", { n: helpers?.length ?? 1 }))), total: 0, showTotal: false, failed: 0, denied: 0, blocked: 0, notRun: 0, unfinished: 0, didntWork: 0 };
  }, [copy, steps, turn, narrow, item.complete, helpers]);
  const label = current && labels[current.id];
  const cleared = label?.action === "cleared";
  const reason = single && detailOf(single);
  // the line of a single step opens to what is kept of it
  const direct = single && !reason && single.tool?.kept ? single : undefined;
  const opens = !single || Boolean(reason || direct || (label && !waiting));
  const holdsFocus = Boolean(focusedId) && item.messages.some((message) => message.id === focusedId);
  const [chosen, setOpen] = useState<boolean | undefined>(holdsFocus || undefined);
  const open = chosen ?? (toolCalls && !direct && !(single && live));
  const savedHelpers = open && helpers && helperTranscript?.find(message => helpers[0].id === `${message.id}:0`)?.turnHelpers;
  useEffect(() => { if (holdsFocus) setOpen(true); }, [holdsFocus]);
  const button = useRef<HTMLButtonElement>(null);
  const cardId = useId();

  const status = single ? statusesOf(steps, turn)[0]! : undefined;
  const named = label && !cleared && (!waiting || single);
  const said: Words = named ? { before: labelText(copy, label, status ?? "running"), object: "", after: "" }
    : cleared && single ? stepWords(copy, { kind: stepOf(single).kind }, status!)
    : waiting ? { before: copy("steps.waiting"), object: "", after: "" }
    : single ? stepWords(copy, stepOf(single), status!) : { before: line.text, object: "", after: "" };
  const Single = single ? ICON[stepOf(single).kind] : undefined;
  const glyph = waiting ? <Pause size={14} className="text-warning" />
    : live ? <WorkingDots size={3.5} />
      : line.failed ? <TriangleAlert size={14} className="text-danger" />
        : line.denied || line.blocked || line.notRun ? <Ban size={14} />
        : line.unfinished || line.didntWork ? <CircleAlert size={14} />
          : !item.complete ? <Ellipsis size={14} />
          : Single ? <Single size={14} /> : null;
  const counts: ReactNode[] = [];
  const spoken = [plain(said)];
  const add = (key: string, text: string, className?: string) => { counts.push(<Part key={key} className={className}>{text}</Part>); spoken.push(text); };
  if (cleared) add("cleared", copy("steps.label.cleared"));
  if (named && waiting) add("waiting", copy("steps.label.waiting"), "text-accent-text");
  if (named && !waiting && !single && !narrow) {
    const commands = steps.filter(step => stepOf(step).kind === "command").length;
    const files = steps.filter(step => ["read", "write", "edit"].includes(stepOf(step).kind)).length;
    const parts = [];
    if (commands) parts.push(copy(commands === 1 ? "steps.label.command" : "steps.label.commands", { n: commands }));
    if (files) parts.push(copy(files === 1 ? "steps.label.file" : "steps.label.files", { n: files }));
    if (parts.length) add("counts", parts.join(", "), "steps-counts");
  }
  if (single && named && label.folder) add("folder", labelHint(copy, label)!, "steps-counts");
  if (!waiting && line.showTotal) add("total", copy("steps.steps", { n: line.total }));
  if (!waiting && line.failed && !(named && live && !single)) add("failed", single ? copy(label ? "steps.label.failed" : "steps.failed") : copy("steps.nFailed", { n: line.failed }), "text-danger");
  if (!waiting && line.didntWork) add("didntWork", single ? copy("steps.didntWork") : copy("steps.nDidntWork", { n: line.didntWork }));
  if (!waiting && line.denied) add("denied", single ? copy("steps.denied") : copy("steps.nDenied", { n: line.denied }));
  if (!waiting && line.blocked) add("blocked", single ? copy("steps.blocked") : copy("steps.nBlocked", { n: line.blocked }));
  if (!waiting && line.notRun) add("notRun", single ? copy("steps.notRun") : copy("steps.nNotRun", { n: line.notRun }));
  if (!waiting && !live && line.unfinished) add("unfinished", single ? copy("steps.unfinished") : copy("steps.nUnfinished", { n: line.unfinished }));
  if (!live && !waiting && item.elapsedMs !== undefined && item.elapsedMs >= 1_000) add("time", formatElapsed(item.elapsedMs), "tabular-nums");
  const body = (
    <>
      {glyph && <span aria-hidden="true" className="steps-glyph">{glyph}</span>}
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
      ) : <div className="steps-line" data-mid={single?.id}>{body}{status === "waiting" && reviewId && <Review copy={copy} id={reviewId} />}</div>}
      {(live || waiting) && <span className="sr-only" aria-live="polite">{plain(said)}</span>}
      {open && opens && (
        <div id={cardId} className="steps-card">
          {direct ? <StepDetail copy={copy} threadId={threadId} message={direct} label={label} />
            : <StepsCard copy={copy} item={item} threadId={threadId} turn={turn} reviewId={reviewId} focusedId={focusedId} />}
          {helpers && <div className="steps-helpers"><HelperRows helpers={helpers.map((row, i) => {
            const saved = savedHelpers ? savedHelpers[i] : undefined;
            return saved ? { ...row, activity: saved.activity, result: saved.result } : row;
          })} /></div>}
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

function StepsCard({ copy, item, threadId, turn, reviewId, focusedId }: { reviewId?: string; copy: StepsCopy; item: StepsItem; threadId: string; turn: TurnState; focusedId?: string | null }) {
  const { live } = turn;
  const rows = useMemo(() => rowsOf(item.messages, turn), [item.messages, turn]);
  const [more, setMore] = useState(0);
  const focusAt = focusedId ? rows.findIndex((row) => holds(row, focusedId)) : -1;
  const base = live ? LIVE_ROWS : FINISHED_ROWS;
  // a landing on a row further down draws the list up to it
  const take = Math.max(base + more, focusAt < 0 ? 0 : live ? rows.length - focusAt : focusAt + 1);
  const drawn = live ? rows.slice(-take) : rows.slice(0, take);
  const labels = useStepLabels(threadId, drawn.flatMap(row => row.kind === "note" ? [] : [row.kind === "fold" ? telling(row.rows).message : row.message]), live);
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
        ? <Fold key={row.id} copy={copy} threadId={threadId} row={row} reviewId={reviewId} label={labels[telling(row.rows).message.id]} openAt={focusedId && holds(row, focusedId) ? focusedId : undefined} />
        : <Row key={row.message.id} copy={copy} threadId={threadId} row={row} reviewId={reviewId} label={labels[row.message.id]} />)}
      {!live && button}
    </ul>
  );
}
function holds(row: StepRow, id: string): boolean {
  return row.kind === "fold" ? row.rows.some((one) => one.message.id === id) : row.message.id === id;
}

function Review({ copy, id }: { copy: StepsCopy; id: string }) {
  return <button type="button" className="steps-review" data-step-stop onClick={() => focusApprovalPanel(id)}>{copy("steps.label.review")}</button>;
}

type RowProps = { copy: StepsCopy; threadId: string; label?: StepLabel; reviewId?: string };
function Row({ copy, threadId, row, label, reviewId }: RowProps & { row: Exclude<StepRow, { kind: "fold" }> }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (row.kind === "note") return <li className="steps-note" data-mid={row.message.id} data-testid="step-note">{row.message.text}</li>;
  const ms = stepMs(row.message);
  const refused = row.status === "denied" || row.status === "blocked" || row.status === "notRun";
  const wrong = row.status === "failed" || row.status === "didntWork";
  const running = row.status === "running", waiting = row.status === "waiting";
  const cleared = label?.action === "cleared";
  const Icon = refused ? Ban : ICON[row.step.kind];
  const word = wrong && label ? copy("steps.label.failed") : waiting ? copy("steps.label.waiting")
    : wrong || row.status === "unfinished" || refused ? copy(`steps.${row.status}` as StepsKey) : undefined;
  const hint = label && labelHint(copy, label);
  const body = (
    <>
      <Icon size={16} aria-hidden="true" className="steps-icon" />
      <span className="steps-caption">
        <span className={cn("steps-words", cleared && "steps-cleared")}>
          {cleared ? plain(stepWords(copy, { kind: row.step.kind }, row.status)) : label ? labelText(copy, label, row.status) : plain(stepWords(copy, row.step, row.status))}
        </span>
        {hint && <span className="steps-hint">{hint}</span>}
        {cleared && <span className="steps-state steps-cleared">{copy("steps.label.cleared")}</span>}
        {word && <span className={cn("steps-state", wrong && "text-danger", waiting && "steps-wait")}>{wrong && <CircleX size={14} aria-hidden="true" />}{word}</span>}
      </span>
      {running ? <><LoaderCircle size={14} className="animate-spin motion-reduce:animate-none text-accent-text" aria-hidden="true" /><WorkingTimer since={row.message.at} /></>
        : ms !== undefined && ms >= 1_000 && <span className="tabular-nums">{formatElapsed(ms)}</span>}
    </>
  );
  const reason = detailOf(row.message) !== undefined && <Reason copy={copy} message={row.message} />;
  if (waiting || (!row.message.tool?.kept && !label)) return (
    <li className="steps-row" data-mid={row.message.id} data-testid="step-row" data-status={row.status}>
      {body}{waiting && reviewId && <Review copy={copy} id={reviewId} />}{reason}
    </li>
  );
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
      {open && <StepDetail copy={copy} threadId={threadId} message={row.message} label={label} />}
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
type FoldRow = Extract<StepRow, { kind: "fold" }>;
function telling(rows: FoldRow["rows"]) {
  return rows.find(row => row.status === "waiting") ?? rows.find(row => row.status === "failed")
    ?? rows.findLast(row => row.status === "running") ?? rows.at(-1)!;
}

function Fold({ copy, threadId, row, label, reviewId, openAt }: RowProps & { row: FoldRow; openAt?: string }) {
  const [shown, setShown] = useState(openAt ? row.rows.length : 0);
  useEffect(() => { if (openAt) setShown(row.rows.length); }, [openAt, row.rows.length]);
  const Icon = ICON[row.step.kind];
  const button = useRef<HTMLButtonElement>(null);
  const pick = telling(row.rows);
  const waiting = pick.status === "waiting", failed = pick.status === "failed", running = pick.status === "running";
  const children = row.rows.slice(0, shown);
  const labels = useStepLabels(threadId, children.map(one => one.message), true);
  const opens = row.rows.some(one => one.step.object !== undefined || one.message.tool?.kept || one.status !== "done");
  const count = waiting ? words(copy, row.step.kind, "past", { n: row.rows.length }).object
    : plain(stepWords(copy, row.step, running ? "running" : "done", row.rows.length));
  const body = (
    <>
      <Icon size={16} aria-hidden="true" className="steps-icon" />
      <span className="steps-caption">
        <span className="steps-words">{count}</span>
        {!shown && <span className="steps-hint steps-telling">
          {(waiting || failed) && <span className={waiting ? "text-accent-text" : "text-danger"}>{copy(waiting ? "steps.label.nWaiting" : "steps.label.nFailed", { n: row.rows.filter(one => one.status === pick.status).length })} </span>}
          {label && label.action !== "cleared" && labelText(copy, label, pick.status)}
        </span>}
      </span>
      {!shown && running && <LoaderCircle size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none text-accent-text" />}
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
        <button ref={button} type="button" data-step-stop className="steps-row steps-fold" aria-expanded={shown > 0} onClick={() => setShown(shown ? 0 : MORE_ROWS)}>
          {body}
          <ChevronRight size={14} aria-hidden="true" className="steps-chevron" />
        </button>
      ) : <div className="steps-row">{body}</div>}
      {opens && shown > 0 && (
        <ul className="steps-inner">
          {children.map((one) => <Row key={one.message.id} copy={copy} threadId={threadId} row={one} label={labels[one.message.id]} reviewId={reviewId} />)}
          {left > 0 && <li><button type="button" className="steps-more" data-step-stop onClick={() => setShown(shown + MORE_ROWS)}>{copy("steps.more", { n: Math.min(MORE_ROWS, left) })}</button></li>}
        </ul>
      )}
    </li>
  );
}
