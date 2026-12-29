// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Needs you": what a bot would like to remember, answerable where it is shown
// (PROPOSAL-v2 sections 3 and 9.2, items 0.4 to 0.8). Keep, Not now, Edit and Drop sit
// above each memory, sources below. An answer takes the row off the list at once
// and says so in a toast with Undo; nothing here has a global busy state, a
// "Working" line, a history reload or a status reload, so the page around the
// list never moves. The View is plain props in, markup out, so a test can look
// at the same markup a person sees.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "@/state/store";
import { t } from "@/lib/memory-words-pack";
import { useDraftRows, useMemoryRefresh, useMemoryWaiting } from "@/lib/use-memory-waiting";
import {
  applyWaitingSummary, batchSentence, errorSentence, keepAllTargets, memoryAction, newActionId, subjectCount, takeExpandRequest, withoutItems,
  headline, itemsForTab, keepAllLabel, keepTogetherLine, newArrivals, reasonSentence, type ItemResult, type PinChoice, type ReviewItem, type ReviewSubject,
} from "@/lib/memory-review";
import { escapeCancels } from "@/lib/composer-enter";
import { DraftConflict, type DraftCopies } from "./DraftConflict";
import { editConflict, forgotten, type MemoryDraft, shownDraft, startDraft, useMemoryDrafts, useMemoryRows } from "@/lib/memory-rows";
import { inspectMemory, isForgotten, refusedBy } from "./memory-panel/ask-memory";
import { Disclosure } from "./MemoryLearningControls";

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus";
const BUTTON = `min-h-11 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover ${FOCUS}`;
const PRIMARY = `min-h-11 rounded-lg border border-accent bg-accent px-3 py-2 text-[13px] font-medium text-accent-ink hover:brightness-110 ${FOCUS}`;
const INLINE_ROWS = 3;

export interface SourceLine { where: { kind: "chat" | "room" | "other"; name: string }; who: "you" | "person" | "bot" | "tool"; at: number | null; excerpt: string }
export interface Counts { waiting: number; later: number; everyday: number }
/** Words being typed over a waiting item. `attempt` names the save already sent for exactly these words. */
export interface Editing extends MemoryDraft { row?: ReviewItem; saving?: boolean; problem?: string; attempt?: { actionId: string; version: number; pin?: PinChoice } }
export interface Toast { message: string; undo?: () => void }

export interface Handlers {
  keep(item: ReviewItem): void; later(item: ReviewItem): void; drop(item: ReviewItem): void; back(item: ReviewItem): void; edit(item: ReviewItem): void;
  draft(id: string, text: string): void; saveEdit(item: ReviewItem): void; cancel(id: string): void; pinKeep(item: ReviewItem, choice: PinChoice): void;
  keepAll(): void; expand(): void; collapse(): void; tab(tab: "waiting" | "later"): void; showNew(): void; sources(item: ReviewItem): void;
  dismissToast(): void;
}
const noop = () => undefined;
export const idleHandlers: Handlers = { keep: noop, later: noop, drop: noop, back: noop, edit: noop, draft: noop, saveEdit: noop, cancel: noop, pinKeep: noop, keepAll: noop, expand: noop, collapse: noop, tab: noop, showNew: noop, sources: noop, dismissToast: noop };

export interface ViewProps {
  copies?: (id: string) => DraftCopies;
  subject: ReviewSubject; counts: Counts; items: readonly ReviewItem[]; tab: "waiting" | "later"; expanded: boolean;
  pending: ReadonlySet<string>; editing: ReadonlyMap<string, Editing>; pinAsk: string | null; newCount: number;
  error: string | null; loading?: boolean; more?: boolean; loadMore?: () => void; sources: Readonly<Record<string, readonly SourceLine[] | "loading" | "error">>; toast: Toast | null; now?: number; on?: Handlers;
}

function RowActions({ item, view, on }: { item: ReviewItem; view: ViewProps; on: Handlers }) {
  const editing = view.editing.get(item.id), asking = view.pinAsk === item.id;
  if (editing && !asking) return <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
    <button type="button" className={`${PRIMARY} col-span-2`} onClick={() => on.saveEdit(item)} disabled={!editing.text.trim() || editing.saving}>{t("memoryNeeds.saveAndKeep")}</button>
    <button type="button" className={BUTTON} disabled={editing?.saving} onClick={() => on.cancel(item.id)}>{t("memoryNeeds.cancel")}</button>
  </div>;
  if (asking) return <div className="space-y-2">
    <p className="text-[13px]">{t("memoryNeeds.pinAsk", { text: item.correction?.targetText ?? t("memoryNeeds.earlierMemory") })}</p>
    <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap">
      <button type="button" className={PRIMARY} onClick={() => on.pinKeep(item, "transfer")}>{t("memoryNeeds.pinTransfer")}</button>
      <button type="button" className={BUTTON} onClick={() => on.pinKeep(item, "unpin")}>{t("memoryNeeds.pinRemove")}</button>
      <button type="button" className={BUTTON} disabled={editing?.saving} onClick={() => on.cancel(item.id)}>{t("memoryNeeds.cancel")}</button>
    </div>
  </div>;
  if (item.later) return <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
    <button type="button" className={PRIMARY} onClick={() => on.keep(item)}>{t("memoryNeeds.keep")}</button>
    <button type="button" className={BUTTON} onClick={() => on.back(item)}>{t("memoryNeeds.backToWaiting")}</button>
  </div>;
  return <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
    <button type="button" className={`${PRIMARY} col-span-2 sm:col-span-1`} onClick={() => on.keep(item)}>{t("memoryNeeds.keep")}</button>
    <button type="button" className={BUTTON} onClick={() => on.later(item)}>{t("memoryNeeds.notNow")}</button>
    <button type="button" className={BUTTON} onClick={() => on.edit(item)}>{t("memoryNeeds.edit")}</button>
    <button type="button" className={BUTTON} onClick={() => on.drop(item)}>{t("memoryNeeds.drop")}</button>
  </div>;
}

function Row({ item, view, on }: { item: ReviewItem; view: ViewProps; on: Handlers }) {
  const editing = view.editing.get(item.id), known = view.sources[item.id];
  if (editing?.conflict && editing.version !== item.version) return <li data-memory-item={item.id} className="space-y-2 border-t border-hairline/40 py-3 first:border-t-0">
    {view.copies && <DraftConflict copies={view.copies(item.id)} text={editing.text} current={item.text} onReload={() => on.edit(item)} />}
  </li>;
  return <li data-memory-item={item.id} aria-busy={view.pending.has(item.id) || undefined} className="space-y-2 border-t border-hairline/40 py-3 first:border-t-0">
    <RowActions item={item} view={view} on={on} />
    {editing
      ? <label className="block space-y-1 text-[13px]">{t("memoryNeeds.editLabel", { name: view.subject.name })}
          <textarea autoFocus readOnly={editing.saving} rows={3} maxLength={4096} className="w-full min-w-0 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
            value={editing.text} onChange={event => on.draft(item.id, event.target.value)} onKeyDown={event => { if (escapeCancels(event) && !editing.saving) on.cancel(item.id); }} />
          {editing.problem && <span role="alert" className="block text-danger">{editing.problem}</span>}
        </label>
      : <p className="whitespace-pre-wrap break-words text-[13px]" data-testid="memory-waiting-text">{item.text}</p>}
    {view.copies && <DraftConflict copies={view.copies(item.id)} />}
    <p className="text-[12px] text-ink-secondary">{editing ? t("memoryNeeds.was", { text: item.text }) : reasonSentence(item, view.subject.name, view.now)}</p>
    <Disclosure label={<span className="text-[12px] font-normal text-ink-secondary">{t("memoryNeeds.whyThis")}</span>} onOpenChange={open => { if (open) on.sources(item); }}>
      <div className="mt-1 space-y-1 text-[12px] text-ink-secondary">
        {known === undefined || known === "loading" ? <p>{t("memoryNeeds.lookingUp")}</p>
          : known === "error" ? <p>{t("memoryNeeds.lookupError")}</p>
          : !known.length ? <p>{t("memoryNeeds.noLonger")}</p>
          : known.map((line, index) => <p key={index} className="break-words">
              {t("memoryNeeds.sourceLine", {
                where: line.where.kind === "room" ? `${line.where.name}` : line.where.kind === "chat" ? t("memoryNeeds.sourceChat", { name: line.where.name }) : t("memoryNeeds.sourceOther"),
                date: line.at ? `, ${new Date(line.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : "",
                tail: line.excerpt ? t("memoryNeeds.sourceExcerpt", { excerpt: line.excerpt }) : ".",
              })}
            </p>)}
        <p>{t("memoryNeeds.usedIn", { name: view.subject.name })}</p>
      </div>
    </Disclosure>
  </li>;
}

/** The whole block, as markup. Everything that can change on a press changes inside the list or in text; the frame around it is the same elements every time. */
export function MemoryNeedsYouView(view: ViewProps) {
  const on = view.on ?? idleHandlers;
  const { counts, expanded } = view;
  const shown = itemsForTab(view.items, view.tab);
  const rows = expanded ? shown : shown.slice(0, INLINE_ROWS);
  const oneByOne = rows.filter(item => item.rank < 2), everyday = rows.filter(item => item.rank >= 2);
  const grouped = expanded && view.tab === "waiting";
  // Nothing waiting, nothing in Later, nothing to report: no box. An error, a list still being read or rows on screen keep it.
  const nothing = !view.more && !view.loading && !view.error && !view.items.length && counts.waiting === 0 && counts.later === 0;
  return <>
    {!nothing && <section aria-label={t("memoryNeeds.title")} data-testid="memory-needs-you" className="rounded-xl border border-hairline/50 bg-panel">
      <header className="sticky top-0 z-10 space-y-3 rounded-t-xl border-b border-hairline/40 bg-panel p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-[15px] font-medium" data-testid="memory-needs-you-count">{expanded ? t("memoryNeeds.headingPrefix", { name: view.subject.name }) : ""}{headline(counts.waiting)}</h3>
            <p className="min-h-[18px] text-[12px] text-ink-secondary">{keepTogetherLine(counts.everyday, counts.waiting)}</p>
          </div>
          <div className="flex min-h-11 flex-wrap items-center gap-2 max-sm:w-full">
            {counts.everyday > 0 && <button type="button" className={`${PRIMARY} max-sm:flex-1`} disabled={!keepAllTargets(view.items).some(item => !view.editing.has(item.id))} onClick={on.keepAll}>{keepAllLabel(counts.everyday)}</button>}
            {!expanded && counts.waiting > INLINE_ROWS && <button type="button" className={`${BUTTON} max-sm:flex-1`} onClick={on.expand}>{t("memoryNeeds.reviewAll", { count: counts.waiting })}</button>}
            {expanded && <button type="button" className={BUTTON} onClick={on.collapse}>{t("memoryNeeds.showLess")}</button>}
          </div>
        </div>
        {expanded && <div role="tablist" aria-label={t("memoryNeeds.filter")} className="flex gap-2">
          <button type="button" role="tab" aria-selected={view.tab === "waiting"} className={BUTTON} onClick={() => on.tab("waiting")}>{t("memoryNeeds.tabWaiting", { count: counts.waiting })}</button>
          <button type="button" role="tab" aria-selected={view.tab === "later"} className={BUTTON} onClick={() => on.tab("later")}>{t("memoryNeeds.tabLater", { count: counts.later })}</button>
        </div>}
      </header>
      <div className="px-4 pb-2">
        <p role="alert" className="min-h-0 text-[13px] text-danger">{view.error}</p>
        {view.newCount > 0 && <button type="button" className={`${BUTTON} my-2`} onClick={on.showNew}>{newArrivals(view.newCount)}</button>}
        <ul aria-label={t("memoryNeeds.listLabel")}>
          {grouped && oneByOne.length > 0 && <li role="presentation" className="pt-3 text-[12px] font-medium text-ink-secondary">{t("memoryNeeds.oneByOne")}</li>}
          {(grouped ? oneByOne : rows).map(item => <Row key={item.id} item={item} view={view} on={on} />)}
          {grouped && everyday.length > 0 && <li role="presentation" className="pt-3 text-[12px] font-medium text-ink-secondary">{t("memoryNeeds.everyday")}</li>}
          {grouped && everyday.map(item => <Row key={item.id} item={item} view={view} on={on} />)}
        </ul>
        {view.more && <button className={BUTTON} disabled={view.loading} onClick={view.loadMore}>{t("memoryPanel.showMore")}</button>}
        {view.loading && <p role="status">{t("memoryPanel.loading")}</p>}
        {!rows.length && !view.loading && !view.more && !view.error && (view.tab === "later" || counts.later > 0) && <p className="py-3 text-[13px] text-ink-secondary">{view.tab === "later" ? t("memoryNeeds.emptyLater") : t("memoryNeeds.inLater", { count: counts.later })}</p>}
      </div>
    </section>}
    <div className="fixed inset-x-4 bottom-4 z-50 mx-auto max-w-md" role="status" aria-live="polite">
      {view.toast && <div className="flex items-center justify-between gap-3 rounded-xl border border-hairline bg-card px-4 py-3 text-[13px] shadow-xl">
        <span className="min-w-0 break-words">{view.toast.message}</span>
        {view.toast.undo && <button type="button" className={BUTTON} onClick={view.toast.undo}>{t("memoryNeeds.undo")}</button>}
      </div>}
    </div>
  </>;
}

const keptMessage = (subject: ReviewSubject) => subject.kind === "bot" ? t("memoryNeeds.keptBot", { name: subject.name }) : t("memoryNeeds.keptOther", { name: subject.name });

/** What is said after a press. The older screen and the memory panel word the same outcomes differently; neither says more than the server did. */
export interface ReviewWords {
  kept(pinned: boolean): string; backInWaiting(): string; undone(archived: number, of: number): string; dropped(): string; movedLater(): string; savedKept(): string;
  /** A press the server did not take, or did not answer (`refused` false). */
  failed(cause: unknown, refused: boolean, typed: boolean): string;
}
export const olderWords = (subject: ReviewSubject): ReviewWords => ({
  kept: pinned => pinned ? t("memoryNeeds.keptPin") : keptMessage(subject), backInWaiting: () => t("memoryNeeds.backInNeeds"),
  undone: (archived, of) => archived === 0 ? t("memoryNeeds.backInNeeds") : archived === of ? t("memoryNeeds.undoneAll", { name: subject.name }) : t("memoryNeeds.undoneSome", { count: archived }),
  dropped: () => t("memoryNeeds.dropped"), movedLater: () => t("memoryNeeds.movedLater"), savedKept: () => t("memoryNeeds.savedKept"),
  failed: (cause, refused, typed) => refused ? errorSentence(cause) : t(typed ? "memoryPanel.change.unsure" : "memoryPanel.waiting.unsure"),
});


type Address = Pick<ReviewItem, "id" | "version">;
const unknown = () => t("memoryPanel.waiting.unsure");
async function readState({ id, version }: Address) {
  const now = await inspectMemory(id, version).catch(() => null);
  if (!now?.record || now.record.version !== version || now.record.id !== id) return "unknown";
  if (isForgotten(now)) return "deleted";
  if (now.record.state === "superseded" && !now.record.text) return "dropped";
  return now.record.state === "candidate" && now.later ? "later" : now.record.state;
}

function describe(states: string[]) {
  const labels: Record<string, string> = {
    dropped: t("memoryPanel.waiting.dropped"), candidate: t("memoryPanel.stateWaiting"), later: t("memoryPanel.waiting.later"), active: t("memoryPanel.stateCurrent"),
    archived: t("memoryPanel.stateAway"), deleted: t("memoryPanel.stateForgotten"), superseded: t("memoryPanel.stateReplaced"),
  };
  return [...new Set(states)].map(state => {
    const label = labels[state] ?? (states.length === 1 ? unknown() : t("usageCard.unknown"));
    return states.length === 1 ? label : label + " · " + states.filter(value => value === state).length;
  }).join(" / ");
}

export async function reviewReadback(items: Address[]) {
  const states = [];
  for (const item of items) states.push(await readState(item));
  return describe(states);
}

/** Each Undo commits separately. A failed reply says nothing about the previous or following item. */
export async function undoReview(kept: Array<Address & { actionId: string }>, words: ReviewWords) {
  const states = [];
  for (const { id, version, actionId } of kept) {
    try {
      const answer = await memoryAction(api, { action: "review-undo", actionId: newActionId(), keepActionId: actionId, id, version });
      if (answer.summary) applyWaitingSummary(answer.summary);
      states.push(answer.result.status === "waiting" ? "candidate" : answer.result.status);
    } catch { states.push(await readState({ id, version })); }
  }
  if (states.some(state => state !== "candidate" && state !== "archived")) return describe(states);
  return words.undone(states.filter(state => state === "archived").length, states.length);
}

/** The list with its behaviour: loads it, answers a press at once, undoes from the line. Settings, the Inbox and the memory panel share it. */
export function useMemoryReview(subject: ReviewSubject, words = olderWords(subject)): ViewProps & { on: Handlers; more: boolean; loadMore(): void; reload(): void } {
  const snap = useMemoryWaiting();
  const [revision] = useMemoryRefresh();
  const counts: Counts = subjectCount(snap, subject) ?? { waiting: 0, later: 0, everyday: 0 };
  const [listed, setItems] = useMemoryRows<ReviewItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [cursor, setCursor] = useState<string | undefined>();
  const more = cursor !== undefined;
  const [tab, setTab] = useState<"waiting" | "later">("waiting");
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [drafts, write, copies] = useMemoryDrafts<Editing>(`review:${subject.kind}:${subject.id}`);
  const items = useDraftRows(loaded && tab === "waiting" ? listed : null, drafts, write) ?? listed;
  const editing = new Map(drafts);
  for (const item of items) {
    const draft = drafts.get(item.id);
    if (draft) editing.set(item.id, shownDraft(draft, item));
  }
  const [pinAsk, setPinAsk] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sources, setSources] = useMemoryRows<Record<string, readonly SourceLine[] | "loading" | "error">>({});
  const [toast, setToast] = useMemoryRows<Toast | null>(null);
  const mounted = useRef(true), toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined), reads = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(toastTimer.current); }; }, []);
  useEffect(() => { if (takeExpandRequest(subject)) setExpanded(true); }, [subject.kind, subject.id]);

  const say = useCallback((next: Toast | null) => {
    clearTimeout(toastTimer.current);
    setToast(next);
    if (next) toastTimer.current = setTimeout(() => { if (mounted.current) setToast(null); }, 6000);
  }, [setToast]);
  const mark = (ids: Iterable<string>, on: boolean) => setPending(current => { const next = new Set(current); for (const id of ids) { if (on) next.add(id); else next.delete(id); } return next; });

  const load = useCallback(async () => {
    const mine = ++reads.current;
    setLoaded(false); setItems([]); setCursor(undefined); setSources({}); setError(null);
    try {
      const answer = await memoryAction(api, { action: "waiting-list", subjectType: subject.kind, subjectId: subject.id, tab });
      if (!mounted.current || mine !== reads.current) return;
      setItems(answer.items); setLoaded(true); setCursor(answer.nextCursor); applyWaitingSummary(answer.summary);
    } catch { if (mounted.current && mine === reads.current) { setLoaded(true); setError(t("memoryNeeds.lookupError")); } }
  }, [subject.kind, subject.id, tab, setItems, setSources]);
  const reload = useRef(load); reload.current = load;
  useLayoutEffect(() => {
    void load();
    return () => { reads.current++; };
  }, [load, revision]);
  const loadMore = async () => {
    if (!cursor || !loaded) return;
    const mine = reads.current;
    setLoaded(false); setError(null);
    try {
      const answer = await memoryAction(api, { action: "waiting-list", subjectType: subject.kind, subjectId: subject.id, tab, cursor });
      if (!mounted.current || mine !== reads.current) return;
      setItems(current => [...current, ...answer.items.filter((item: ReviewItem) => !current.some(have => have.id === item.id))]); setCursor(answer.nextCursor);
    } catch { if (mounted.current && mine === reads.current) setError(t("memoryNeeds.lookupError")); }
    finally { if (mounted.current && mine === reads.current) setLoaded(true); }
  };

  const loadedWaiting = items.filter(item => !item.later).length;
  const newCount = loaded && tab === "waiting" && !more ? Math.max(0, counts.waiting - loadedWaiting) : 0;

  const answer = async (targets: Address[], work: () => Promise<any>, done: (result: any) => Toast) => {
    const ids = targets.map(item => item.id), gone = new Set(ids);
    setItems(current => withoutItems(current, gone)); setPinAsk(null); mark(ids, true);
    try {
      const result = await work();
      if (result.summary) applyWaitingSummary(result.summary);
      if (mounted.current) say(done(result));
    } catch (cause) {
      const message = await reviewReadback(targets);
      if (mounted.current) say({ message: refusedBy(cause) && (message === t("memoryPanel.stateWaiting") || message === t("memoryPanel.waiting.later")) ? words.failed(cause, true, false) : message });
    } finally { if (mounted.current) { mark(ids, false); void reload.current(); } }
  };

  const undoKeeps = (kept: Array<Address & { actionId: string }>) => async () => {
    say(null);
    const message = await undoReview(kept, words);
    if (mounted.current) { void reload.current(); say({ message }); }
  };
  const back = async ({ id, version }: Address) => {
    say(null);
    let message: string;
    try {
      const result = await memoryAction(api, { action: "review-back", id, version });
      if (result.summary) applyWaitingSummary(result.summary);
      message = words.backInWaiting();
    } catch {
      const state = await readState({ id, version });
      message = state === "candidate" ? words.backInWaiting() : describe([state]);
    }
    if (mounted.current) { void reload.current(); say({ message }); }
  };

  const keep = ({ id, version, correction }: ReviewItem, pin?: PinChoice) => {
    if (correction?.targetPinned && !pin) { setPinAsk(id); return; }
    const actionId = newActionId();
    void answer([{ id, version }], () => memoryAction(api, { action: "review-keep", actionId, id, version, ...(pin ? { correctionPin: pin } : {}) }),
      result => ({ message: words.kept(Boolean(pin)), undo: () => void undoKeeps([{ actionId, id, version: result.result.version }])() }));
  };
  /** The words stay in the box until the server has taken them (design memory-files-2, 2.5): nothing typed is lost to a refusal or a lost answer. */
  const saveEdit = async ({ id, correction }: ReviewItem, choice?: PinChoice) => {
    const now = editing.get(id);
    if (!now || !now.text.trim() || now.saving) return;
    const { version } = now, text = now.text.trim();
    if (correction?.targetPinned && !choice) { setPinAsk(id); return; }
    const actionId = now.attempt?.version === version && now.attempt.pin === choice ? now.attempt.actionId : newActionId();
    const saving = { ...now, saving: true, problem: undefined, attempt: { actionId, version, pin: choice } };
    setPinAsk(null); write(id, saving); mark([id], true);
    try {
      const result = await memoryAction(api, { action: "review-edit", actionId, id, version, text, keep: true, ...(choice ? { correctionPin: choice } : {}) });
      if (result.summary) applyWaitingSummary(result.summary);
      write(id, undefined, saving);
      if (!mounted.current) return;
      setItems(current => withoutItems(current, new Set([id])));
      say({ message: words.savedKept(), undo: () => void undoKeeps([{ actionId, id, version: result.result.version }])() });
    } catch (cause) {
      const next = await inspectMemory(id, version + 1).catch(() => null);
      const current = next ?? await inspectMemory(id, version).catch(() => null);
      if (current && isForgotten(current)) { write(id, undefined, saving); forgotten(id); return; }
      if (!refusedBy(cause) && next?.record.state === "active" && next.record.text === text) {
        write(id, undefined, saving);
        if (!mounted.current) return;
        void reload.current(); say({ message: words.savedKept() }); return;
      }
      const conflict = editConflict(cause);
      if (mounted.current && conflict && next?.record.state === "candidate") void reload.current();
      write(id, { ...now, conflict, attempt: { actionId, version, pin: choice }, problem: words.failed(cause, refusedBy(cause), true) }, saving);
    } finally { if (mounted.current) mark([id], false); }
  };
  const handlers: Handlers = {
    keep: item => keep(item),
    pinKeep: (item, choice) => { if (editing.has(item.id)) void saveEdit(item, choice); else keep(item, choice); },
    later: ({ id, version }) => {
      const actionId = newActionId();
      void answer([{ id, version }], () => memoryAction(api, { action: "review-later", actionId, id, version }),
        () => ({ message: words.movedLater(), undo: () => void back({ id, version }) }));
    },
    // Drop closes this proposal only (1.0.26): it leaves Needs you and the count at once; nothing kept is touched.
    drop: item => {
      void answer([item], () => memoryAction(api, { action: "review-drop", id: item.id, version: item.version }), () => ({ message: words.dropped() }));
    },
    back: item => void back(item),
    edit: item => { setPinAsk(null); write(item.id, { ...startDraft(item), row: item }); },
    // other words are another press: only a retry of the very same words reuses the action, so a save whose answer was lost is never done twice
    draft: (id, text) => write(id, { ...editing.get(id)!, text, problem: undefined, attempt: undefined }),
    cancel: id => { if (editing.get(id)?.problem) void load(); write(id); setPinAsk(null); },
    saveEdit: item => void saveEdit(item),
    keepAll: () => {
      const everyday = keepAllTargets(items);
      const targets = everyday.filter(item => !editing.has(item.id));
      for (const { id } of everyday) {
        const edit = editing.get(id);
        if (edit && !edit.saving) write(id, { ...edit, problem: t("memoryPanel.waiting.notSaved") });
      }
      if (!targets.length) return;
      const actionId = newActionId();
      void answer(targets, () => memoryAction(api, { action: "review-keep-all", actionId, items: targets }),
        result => {
          const results = result.results as ItemResult[];
          const kept = results.filter(item => item.status === "kept").map(item => ({ actionId, id: item.id, version: item.version }));
          return { message: batchSentence(results), ...(kept.length ? { undo: () => void undoKeeps(kept)() } : {}) };
        });
    },
    expand: () => setExpanded(true),
    collapse: () => { setExpanded(false); setTab("waiting"); },
    tab: next => setTab(next),
    showNew: () => void load(),
    sources: item => {
      if (sources[item.id] && sources[item.id] !== "error") return;
      const mine = reads.current;
      setSources(current => ({ ...current, [item.id]: "loading" }));
      void memoryAction(api, { action: "waiting-sources", id: item.id, version: item.version })
        .then(result => { if (mounted.current && mine === reads.current) setSources(current => ({ ...current, [item.id]: result.sources })); })
        .catch(() => { if (mounted.current && mine === reads.current) setSources(current => ({ ...current, [item.id]: "error" })); });
    },
    dismissToast: () => say(null),
  };
  return { subject, counts, items, tab, expanded, pending, editing, copies, pinAsk, newCount, error, loading: !loaded, sources, toast, on: handlers, more, loadMore: () => void loadMore(), reload: () => void load() };
}

/** The block with its behaviour. */
export function MemoryNeedsYou({ subject }: { subject: ReviewSubject }) {
  return <MemoryNeedsYouView {...useMemoryReview(subject)} />;
}
