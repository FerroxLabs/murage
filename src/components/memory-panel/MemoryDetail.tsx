// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An opened memory (design memory-files-2, 2.3 to 2.7; pictures m-open, m-change, m-forget, m-more, m-share). Forget asks once, is sent at
// once and says what the server answered. Change keeps the typed words until the server has taken them. Nothing is shown as done before it is.
import { imeComposing } from "@/lib/composer-enter";
import type { OfferSimilar } from "../ForgetSimilar";
import { DraftConflict, type DraftCopies } from "../DraftConflict";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Archive, ArrowLeft, Bot, ChevronDown, ChevronRight, Clock, Copy, Folder, GraduationCap, MessageSquare, MoreHorizontal, Pencil, Pin, PinOff, RotateCcw, Share2, Trash2, Users } from "lucide-react";
import { cn } from "@/lib/cn";
import { managedInContinuity } from "@/lib/continuity";
import { t } from "@/lib/i18n";
import { clearingHere, forgetLeft } from "@/lib/memory-notes";
import { errorSentence } from "@/lib/memory-review";
import { isPast, keptAt, panelState, quoteWhen, whenWords } from "@/lib/memory-panel";
import { managedEditor, recordForget, candidateApproval, memoryDropOrigin, memoryRecordText, type CorrectionPinChoice, type MemoryAudience, type MemoryInspection } from "../MemoryReview";
import { memoryAudienceLabel } from "../MemorySettings";
import { forgotten as announceForget, editConflict, memoryRevision } from "@/lib/memory-rows";
import { refusedBy, askMemory, errorText, inspectMemory, isForgotten, markForget, newestMemory } from "./ask-memory";
import { movedToCore } from "./use-saved-notes";
import { groupHeading, keptLabel, lineButton, Menu, MenuItem, MenuLine, MenuTitle, NoteCard, PinChoice, quietButton, strongButton } from "./parts";

export interface Notice { text: string; alert?: boolean; stay?: boolean; clearing?: boolean; /** the memory a clean-up still running is about */ about?: { id: string; version: number } }
export interface MemoryDetailProps {
  onSimilar: OfferSimilar;
  copies: DraftCopies; draft: string; conflict?: boolean; version: number; type: (text?: string, conflict?: boolean) => void;
  botId: string; inspection: MemoryInspection; name: string; audiences: MemoryAudience[]; focusTitle?: boolean;
  /** The new store is on: this older memory can be forgotten, put away and unpinned, nothing else (design 2.10). */
  core?: boolean; onCore: () => void;
  /** Another version, or the same one read again, takes the place of the one on screen. */
  onShow: (next: MemoryInspection, notice?: Notice) => void;
  /** Back to the list, saying what happened. */
  onLeave: (notice?: Notice) => void;
  /** Something changed on the server: the list and the status are read again. */
  onChanged: () => void;
  listedBot?: string;
  onSettings: (botId: string) => void;
  onShowPinned: () => void;
  onLostForget: (cause: unknown) => Promise<void>;
}
const tool = cn(lineButton, "min-h-8 px-3");
const pill = "inline-flex min-h-6 items-center gap-1.5 rounded-full bg-raised px-2.5 text-[12.5px] font-medium text-ink-secondary";
type Evidence = MemoryInspection["evidence"][number] & { at?: number | string };
type Problem = "failed" | "unsure" | "gone" | "pinRoom" | "moved" | { text: string };

function quoteSource(source: Evidence): string {
  if (source.who === "drop") return memoryDropOrigin(source.name ?? "the file");
  const who = source.who === "you" ? t("memoryReview.speakerYou") : source.who === "person" ? source.name ?? t("memoryPanel.somebody") : source.who === "bot" ? source.name ?? t("memoryReview.speakerBot") : t(source.speaker === "owner" ? "memoryReview.speakerYou" : "memoryReview.speakerBot");
  return source.path ?? who;
}
function Fold({ label, aside, children }: { label: string; aside?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false), id = useId();
  return <div>
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)} className="flex min-h-9 w-full items-center gap-2 rounded-lg px-1.5 text-left text-[13px] font-medium text-ink-secondary hover:bg-card focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus">
      {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}<span className="min-w-0 break-words">{label}{aside && ` · ${aside}`}</span></button>
    {open && <div id={id} className="space-y-1.5 pt-1 pb-2 text-[13px]">{children}</div>}
  </div>;
}
const scopeIcon = (kind: string) => kind === "bot" ? Bot : kind === "team" ? Users : kind === "project" ? Folder : MessageSquare;

export function MemoryDetail({ onSimilar, listedBot, copies, draft, conflict, version, type, botId, inspection, name, audiences, focusTitle = true, core = false, onCore, onShow, onLeave, onChanged, onSettings, onShowPinned, onLostForget }: MemoryDetailProps) {
  const { record } = inspection, evidence = inspection.evidence as Evidence[], earlier = (inspection as { earlier?: Array<{ version: number; text: string; replacedAt: number | null }> }).earlier ?? [];
  const canEdit = record.state === "active" && !core && !managedInContinuity(record.kind);
  const [mode, setMode] = useState<"open" | "forget" | "change">((conflict || draft !== record.text) && canEdit ? "change" : "open"), [busy, setBusy] = useState(false);
  const [room, setRoom] = useState(false), [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [pinChoice, setPinChoice] = useState<CorrectionPinChoice | "">("");
  const [copied, setCopied] = useState<boolean | null>(null);
  const title = useRef<HTMLHeadingElement>(null), cancel = useRef<HTMLButtonElement>(null), forgetButton = useRef<HTMLButtonElement>(null), changeButton = useRef<HTMLButtonElement>(null), box = useRef<HTMLTextAreaElement>(null);
  const live = useRef(true), hint = useId(), asking = useId();
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { if (focusTitle) title.current?.focus(); }, []);
  useEffect(() => { if (mode === "forget") cancel.current?.focus(); if (mode === "change") { box.current?.focus(); box.current?.setSelectionRange(box.current.value.length, box.current.value.length); } }, [mode, conflict]);

  const forgotten = isForgotten(inspection), active = record.state === "active", waiting = record.state === "candidate", note = record.kind === "checkpoint";
  const managed = managedInContinuity(record.kind), scope = audiences.find(item => item.id === record.scopeId);
  const editor = managedEditor(scope, listedBot);
  const past = isPast(record), proposal = waiting ? inspection.correction ?? null : null, approval = candidateApproval(record, proposal, pinChoice);
  const stop = () => { setMode("open"); setProblem(null); };
  const run = async (work: () => Promise<void>) => { if (busy) return; setBusy(true); setError(null); setRoom(false); try { await work(); } finally { if (live.current) setBusy(false); } };

  // ── Forget (2.4) ──
  const forgottenNotice = (answer: { derivedCleanup?: string; pending?: string[]; stored?: boolean; fluxOpen?: boolean } | null): Notice => {
    const left = forgetLeft(answer, t("memoryPanel.forget.pending", { name }));
    if (!left) return { text: t("memoryPanel.forget.done") };
    const clearing = clearingHere(answer) && !(answer as { rescueCopies?: unknown } | null)?.rescueCopies;
    return { text: left, stay: !clearing, clearing, about: { id: record.id, version: record.version } };
  };
  const finishForget = (notice?: Notice, notebook = false) => {
    markForget(botId, record, false);
    const change = announceForget(record.id, notebook);
    if (live.current) onLeave(notice);
    return change;
  };
  const forget = () => run(async () => {
    markForget(botId, record, true);
    try {
      const before = memoryRevision();
      const answer = await askMemory(recordForget(inspection));
      const fresh = before === memoryRevision();
      const change = finishForget(forgottenNotice(answer));
      if (live.current && fresh) onSimilar(answer, record.text, change);
    } catch (cause) {
      const text = errorText(cause);
      if (/MEMORY_NOTEBOOK_NOT_CLEANED/.test(text)) { finishForget(undefined, true); return; }
      await onLostForget(cause);
    }
  });

  // ── Change (2.5) ──
  const startChange = () => { setProblem(null); setError(null); setRoom(false); setMode("change"); };
  const endChange = () => { type(); stop(); requestAnimationFrame(() => changeButton.current?.focus()); };
  const saved = async (version: number) => {
    type();
    if (!live.current) return;
    onChanged();
    const next = await inspectMemory(record.id, version).catch(() => null);
    if (!live.current) return;
    stop();
    if (next) onShow(next, { text: t("memoryPanel.change.saved") }); else onLeave({ text: t("memoryPanel.change.saved") });
  };
  const copy = async () => { try { await navigator.clipboard.writeText(draft); if (live.current) setCopied(true); } catch { if (live.current) setCopied(false); } };
  const save = () => run(async () => {
    const words = draft.trim();
    /** What the server holds now. True when that settles it: the words are in, or this memory can no longer be changed. */
    const settled = async (after: Problem, changed = false): Promise<boolean> => {
      setChecking(true);
      const now = await newestMemory(record.id, record.version, true).finally(() => { if (live.current) setChecking(false); });
      if (!live.current) return true;
      if (!changed && now.record.version > version && now.record.text === words) { await saved(now.record.version); return true; }
      if (isForgotten(now)) { type(draft, true); finishForget({ text: t("memoryReview.error.conflict") }); return true; }
      if (now.record.state !== "active") { setProblem("gone"); onChanged(); return true; }
      if (changed && now.record.version !== version) { type(draft, true); onShow(now); onChanged(); return true; }
      setProblem(after);
      return false;
    };
    try {
      // a try after one that failed reads the memory first: another window may have changed it, or the first try may have been saved after all
      if (problem === "failed" || problem === "unsure") { setProblem(null); if (await settled(problem)) return; setProblem(null); }
      const answer = await askMemory({ action: "correct", id: record.id, version, text: words });
      await saved(answer.record.version);
    } catch (cause) {
      if (!live.current) return;
      const text = errorText(cause);
      if (movedToCore(cause)) { onCore(); setProblem("moved"); }
      else if (/MEMORY_PIN_BUDGET/.test(text)) setProblem("pinRoom");
      else if (/INVALID_MEMORY_TEXT/.test(text)) setProblem({ text: errorSentence(cause) });
      else if (await settled("failed", editConflict(cause)).then(() => false, () => true) && live.current) setProblem("unsure");
    }
  });

  // ── Pin, and what sits under the dots ──
  const act = (action: Record<string, unknown> & { action: string }, done: (answer: any) => void | Promise<void>, refuse?: (text: string) => string | null | undefined) => run(async () => {
    try { const answer = await askMemory(action); if (!live.current) return; onChanged(); await done(answer); }
    catch (cause) {
      if (!live.current) return;
      if (action.action === "approve") {
        const now = await inspectMemory(record.id, record.version).catch(() => null);
        onChanged();
        if (!live.current) return;
        if (!now) setError(t("memoryPanel.waiting.unsure"));
        else if (isForgotten(now)) finishForget(forgottenNotice(now as { fluxOpen?: boolean }));
        else if (now.record.state === "candidate" && refusedBy(cause)) setError(errorSentence(cause));
        else onShow(now, { text: now.record.state === "active" ? t("memoryReview.kept") : panelState(now.record.state), stay: true });
        return;
      }
      if (/MEMORY_PIN_BUDGET/.test(errorText(cause))) { setRoom(true); return; }
      if (movedToCore(cause)) { onCore(); setError(t("memoryPanel.older.moved", { name })); return; }
      const own = refuse?.(errorText(cause));
      if (own) { setError(own); return; }
      if (/MEMORY_VERSION_CONFLICT/.test(errorText(cause))) { const now = await newestMemory(record.id, record.version).catch(() => null); if (now && live.current) { onChanged(); onShow(now, { text: errorSentence(cause), alert: true, stay: true }); return; } }
      setError(errorSentence(cause));
    }
  });
  const again = async (text?: string) => { const next = await inspectMemory(record.id, record.version).catch(() => null); if (live.current) { if (next) onShow(next, text ? { text } : undefined); else onLeave(text ? { text } : undefined); } };
  const pin = () => act({ action: "pin", id: record.id, version: record.version, pinned: !record.ownerPinned }, () => again());

  const words = memoryRecordText(record);
  const quotes = <section aria-label={t("memoryPanel.cameFrom")} className="space-y-1.5 pt-2">
    <h4 className={cn(groupHeading, "px-1")}>{t("memoryPanel.cameFrom")}</h4>
    {inspection.incomplete && <p className="px-1 text-[12.5px] text-ink-secondary">{t("memoryPanel.partOnly")}</p>}
    {!evidence.length && <p className="px-1 text-[12.5px] text-ink-secondary">{t("memoryPanel.noSource")}</p>}
    {evidence.map(source => <figure key={`${source.sourceId}:${source.revision}:${source.startByte}`} className="rounded-xl bg-card px-3 py-2.5">
      <blockquote dir="auto" className="text-[13.5px] leading-[20px] whitespace-pre-wrap break-words">“{source.text}”</blockquote>
      <figcaption dir="auto" className="mt-1 text-[12.5px] break-words text-ink-secondary">{[quoteSource(source), quoteWhen(source.at)].filter(Boolean).join(" · ")}</figcaption>
    </figure>)}
  </section>;

  if (mode === "change") return <article data-memory-detail-id={record.id} aria-label={t("memoryPanel.change.title", { name })} className="space-y-2.5">
    {!conflict && <>
    <label className="block space-y-2.5"><span className={cn(groupHeading, "block px-1")}>{t("memoryPanel.change.title", { name })}</span>
      <textarea ref={box} dir="auto" rows={Math.min(10, Math.max(2, Math.ceil(draft.length / 44)))} maxLength={4096} readOnly={busy} value={draft} aria-describedby={hint} onChange={event => type(event.target.value)}
        onKeyDown={event => { if (imeComposing(event.nativeEvent)) return; if (event.key === "Escape") { event.stopPropagation(); if (!busy && draft === record.text) endChange(); } }}
        className="block w-full resize-y rounded-xl border border-focus bg-card px-3 py-2.5 text-[15px] leading-[21px] font-medium text-ink outline-none read-only:opacity-70" /></label>
    <p id={hint} role={problem ? "alert" : undefined} className={cn("px-1 text-[13px] leading-[18px]", problem ? "text-ink" : "text-ink-secondary")}>
      {problem === null ? t("memoryPanel.change.hint", { name }) : typeof problem === "object" ? problem.text : problem === "moved" ? `${t("memoryPanel.older.moved", { name })} ${t("memoryPanel.older.stay")}` : t(`memoryPanel.change.${problem}`, { name })}</p>
    <div className="flex flex-wrap items-center gap-2 px-1">
      {problem === "moved" && <button type="button" className={cn(lineButton, "min-h-8 px-3")} onClick={() => void copy()}><Copy size={14} aria-hidden="true" />{t(copied === true ? "common.copied" : "memoryPanel.copyWords")}</button>}
      {problem !== "gone" && problem !== "moved" && <button type="button" className={cn(strongButton, "min-h-8 px-3")} disabled={busy || !draft.trim() || draft.trim() === record.text} onClick={() => void save()}>{checking ? t("common.checking") : busy ? t("memoryPanel.change.saving") : problem ? t("memoryPanel.tryAgain") : t("memoryPanel.change.save")}</button>}
      <button type="button" className={quietButton} disabled={busy} onClick={endChange}>{t("memoryPanel.cancel")}</button>
    </div>
    {copied === false && <p role="alert" className="px-1 text-[13px]">{t("memoryPanel.copyFailed")}</p>}
    </>}
    <DraftConflict copies={copies} text={draft} current={record.text} onReload={conflict ? () => type() : undefined} />
    {quotes}
  </article>;

  const off = managed || forgotten ? null : core ? t(waiting ? "memoryPanel.older.waiting" : active ? "memoryPanel.older.line" : record.state === "archived" ? "memoryPanel.older.away" : "memoryPanel.change.offReplaced", { name }) : record.state === "archived" ? t("memoryPanel.change.offAway") : record.state === "superseded" ? t("memoryPanel.change.offReplaced") : null;
  return <article data-memory-detail-id={record.id} aria-label={words} className="space-y-2.5">
    <h3 ref={title} tabIndex={-1} dir="auto" data-testid="memory-record-text" className="px-1 pt-1 text-[17px] leading-[25px] font-semibold whitespace-pre-wrap break-words outline-none">{words}</h3>
    {canEdit && <DraftConflict copies={copies} />}
    <p className="flex flex-wrap gap-1.5 px-1">
      {(!active || past) && <span className={pill}>{past ? t("memoryReview.statePast") : panelState(forgotten ? "deleted" : record.state)}</span>}
      {note && <span className={pill}>{t("memoryPanel.workingNote")}</span>}
      <span className={pill}><Clock size={13} aria-hidden="true" />{waiting || forgotten ? whenWords(keptAt(record)) : t("memoryPanel.kept", { when: whenWords(keptAt(record)) })}</span>
    </p>
    {managed && !forgotten && <p className="px-1 text-[13px] text-ink-secondary">{t("memoryReview.managed")} {editor && <button type="button" className={lineButton} onClick={() => onSettings(editor)}>{t("memoryPanel.settings")}</button>}</p>}
    {!managed && !forgotten && <div className="flex flex-wrap items-center gap-1.5 px-1 pt-1">
        {waiting && !core && <button type="button" className={cn(strongButton, "min-h-8 px-3")} disabled={busy || !approval} onClick={() => { if (approval) void act(approval, () => again()); }}>{t("memoryNeeds.keep")}</button>}
        {!waiting && <button ref={changeButton} type="button" className={tool} disabled={busy || !canEdit} aria-describedby={off ? hint : undefined} onClick={startChange}><Pencil size={14} aria-hidden="true" />{t("memoryPanel.change")}</button>}
        <button ref={forgetButton} type="button" className={cn(tool, mode === "forget" && "bg-raised")} aria-expanded={mode === "forget"} disabled={busy} onClick={() => { setError(null); setRoom(false); setMode(mode === "forget" ? "open" : "forget"); }}><Trash2 size={14} aria-hidden="true" />{t("memoryPanel.forget")}</button>
        {!waiting && <button type="button" className={tool} disabled={busy || !active || (core && !record.ownerPinned)} aria-describedby={hint} onClick={() => void pin()}>{record.ownerPinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}{t(record.ownerPinned ? "memoryPanel.unpin" : "memoryPanel.pin")}</button>}
        {(active || record.state === "archived") && <More core={core} name={name} record={record} audiences={audiences} busy={busy} act={act} again={again} onLeave={onLeave} />}
      </div>}
    {mode === "forget" && <div role="alertdialog" data-box-exempt="inline confirmation inside the memory detail" aria-labelledby={asking} aria-describedby={`${asking}-text`} className="rounded-xl bg-card px-3 py-2.5"
      onKeyDown={event => { if (imeComposing(event.nativeEvent)) return; if (event.key === "Escape" && !busy) { event.stopPropagation(); setMode("open"); forgetButton.current?.focus(); } }}>
      <p id={asking} className="text-[14px] font-medium">{t(note ? "memoryPanel.forget.titleNote" : "memoryPanel.forget.title")}</p>
      <p id={`${asking}-text`} className="mt-0.5 text-[12.5px] leading-[1.4] text-ink-secondary">{t("memoryPanel.forget.text", { name })}</p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button type="button" className={strongButton} disabled={busy} onClick={() => void forget()}>{t(busy ? "memoryPanel.forget.busy" : "memoryPanel.forget.yes")}</button>
        <button ref={cancel} type="button" className={quietButton} disabled={busy} onClick={() => { setMode("open"); forgetButton.current?.focus(); }}>{t("memoryPanel.cancel")}</button>
      </div>
    </div>}
    {error && <p role="alert" className="rounded-xl bg-raised px-3 py-2.5 text-[13px]">{error}</p>}
    {room && <NoteCard alert title={t("memoryPanel.pinRoom.title")} actions={<button type="button" className={lineButton} onClick={onShowPinned}>{t("memoryPanel.pinRoom.show")}</button>}>{t("memoryPanel.pinRoom.text")}</NoteCard>}
    {proposal && !core && <NoteCard title={t("memoryCorrection.title")}>
      {proposal.target && <p dir="auto">{t("memoryNeeds.was", { text: proposal.target.text })}</p>}
      {proposal.status !== "current" && <p role="alert">{t(proposal.status === "changed" ? "memoryCorrection.changed" : "memoryCorrection.unavailable")}</p>}
      {proposal.status === "current" && proposal.target?.ownerPinned && <PinChoice id={record.id} value={pinChoice} disabled={busy} onChange={setPinChoice} />}
    </NoteCard>}
    {off ? <p id={hint} className="px-1 text-[13px] leading-[18px] text-ink-secondary">{off}</p>
      : active && !managed && !forgotten && mode === "open" && !room && <p id={hint} className="px-1 text-[13px] leading-[18px] text-ink-secondary">{t("memoryPanel.pinLine", { name })}</p>}
    {!forgotten && <>
      {quotes}
      <div>
        {earlier.length > 0 && <Fold label={t("memoryPanel.earlier")} aside={inspection.incomplete ? undefined : String(earlier.length)}>{earlier.map(item => <div key={item.version} className="rounded-xl bg-card px-3 py-2.5">
          <p dir="auto" className="whitespace-pre-wrap break-words">{item.text}</p>
          {item.replacedAt !== null && <p className="mt-0.5 text-[12.5px] text-ink-secondary">{t("memoryPanel.earlierUntil", { when: quoteWhen(item.replacedAt) })}</p>}
        </div>)}</Fold>}
        {scope && <Fold label={t("memoryPanel.keptIn")} aside={keptLabel(scope)}><p className="px-2 text-ink-secondary">{t("memoryPanel.keptInText", { label: keptLabel(scope) })}</p></Fold>}
      </div>
    </>}
  </article>;
}

type Act = (action: Record<string, unknown> & { action: string }, done: (answer: any) => void | Promise<void>, refuse?: (text: string) => string | null | undefined) => Promise<void>;
/** The dots: share a copy, put away or use again, turn into a skill (m-more, m-share). */
function More({ core, name, record, audiences, busy, act, again, onLeave }: { core: boolean; name: string; record: MemoryInspection["record"]; audiences: MemoryAudience[]; busy: boolean; act: Act; again: (text?: string) => Promise<void>; onLeave: (notice?: Notice) => void }) {
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"menu" | "share" | "skill">("menu"), [picked, setPicked] = useState("");
  const named = { id: record.id, version: record.version };
  return <Menu name={t("memoryPanel.more")} icon={MoreHorizontal} className={cn(tool, "px-2")} disabled={busy} width="17.5rem" onClose={() => { setView("menu"); setPicked(""); setQuery(""); }}>{close => {
    if (view === "menu") return <>
      {record.state === "active" && <>
        {!core && <MenuItem icon={Share2} more note={t("memoryPanel.shareNote")} onPick={() => setView("share")}>{t("memoryPanel.share")}</MenuItem>}
        <MenuItem icon={Archive} disabled={record.ownerPinned} note={t(record.ownerPinned ? "memoryPanel.awayPinned" : "memoryPanel.awayNote")} onPick={() => { close(); void act({ action: "archive", ...named }, () => onLeave({ text: t("memoryPanel.awayDone") })); }}>{t("memoryPanel.away")}</MenuItem>
        {!core && <MenuItem icon={GraduationCap} more note={t("memoryPanel.skillNote")} onPick={() => setView("skill")}>{t("memoryPanel.skill")}</MenuItem>}
      </>}
      {record.state === "archived" && <MenuItem icon={RotateCcw} disabled={core} note={core ? t("memoryPanel.older.useAgain", { name }) : undefined} onPick={() => { close(); void act({ action: "restore-archive", ...named }, () => again(t("memoryPanel.useAgainDone"))); }}>{t("memoryPanel.useAgain")}</MenuItem>}
    </>;
    const sharing = view === "share", choices = sharing ? audiences.filter(item => item.id !== record.scopeId) : audiences.filter(item => item.kind === "bot");
    const chosen = choices.find(item => item.id === picked), label = chosen ? memoryAudienceLabel(chosen) : "";
    const go = () => {
      if (!chosen) return;
      close();
      if (sharing) void act({ action: "promote", ...named, scopeId: chosen.id }, () => again(t("memoryPanel.shared", { name: label })));
      else void act({ action: "review-as-skill", ...named, botId: chosen.ownerKey }, () => again(t("memoryReview.skillRequested")), text => /SKILL_AUDIENCE_DENIED/.test(text) ? t("memoryPanel.skillDenied", { name: label }) : /REVIEW_BOT_BUSY/.test(text) ? t("memoryPanel.skillBusy", { name: label }) : null);
    };
    return <>
      <MenuItem icon={ArrowLeft} onPick={() => { setView("menu"); setPicked(""); setQuery(""); }}>{t("memoryPanel.back")}</MenuItem>
      <MenuTitle>{t(sharing ? "memoryPanel.shareWith" : "memoryPanel.skillWith")}</MenuTitle>
      {sharing && <input autoFocus type="search" aria-label={t("memorySettings.search")} placeholder={t("memorySettings.search")} className="w-full rounded-lg bg-inset px-2.5 py-2 text-[13px]" value={query}
        onKeyDown={event => { if (imeComposing(event.nativeEvent) || (event.key !== "Escape" && event.key !== "Tab" && event.key !== "ArrowDown")) event.stopPropagation(); }}
        onChange={event => { setQuery(event.target.value); setPicked(""); }} />}
      {choices.filter(item => memoryAudienceLabel(item).toLowerCase().includes(query.trim().toLowerCase())).map(item => <MenuItem key={item.id} icon={scopeIcon(item.kind)} checked={item.id === picked} onPick={() => setPicked(item.id)}>{memoryAudienceLabel(item)}</MenuItem>)}
      <MenuLine />
      {chosen && <p role="status" className="px-2.5 py-1 text-[12.5px] text-ink-secondary">{t(sharing ? "memoryPanel.shareText" : "memoryPanel.skillText", { name: label })}</p>}
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button type="button" role="menuitem" tabIndex={-1} className={strongButton} disabled={!chosen} onClick={go}>{t(sharing ? "memoryPanel.share" : "memoryPanel.skill")}</button>
        <button type="button" role="menuitem" tabIndex={-1} className={quietButton} onClick={close}>{t("memoryPanel.cancel")}</button>
      </div>
    </>;
  }}</Menu>;
}
