// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The orange block on top of the memory panel (design memory-files-2, 2.6 and 2.8; picture m-wait): one item that waits for the owner's OK,
// See all for the rest. It is drawn only when something waits or sits in Later. Every answer goes through useMemoryReview.
import { imeComposing } from "@/lib/composer-enter";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { errorSentence, itemsForTab, keepAllTargets, reasonSentence, type PinChoice as Choice, type ReviewItem } from "@/lib/memory-review";
import { api, useStore } from "@/state/store";
import { decideHeld, notePlace, noteReadback, type HeldSave } from "@/lib/memory-notes";
import { movedToCore } from "./use-saved-notes";
import { DraftConflict } from "../DraftConflict";
import { useMemoryReview, type Editing, type SourceLine, type ReviewWords } from "../MemoryNeedsYou";
import { AskCard, AskItem, groupHeading, lineButton, linkButton, PinChoice, quietButton, strongButton } from "./parts";

const panelWords = (name: string, recall: boolean, onCore: () => void): ReviewWords => ({
  // "uses it from now on" is said only while the bot does use what it keeps
  kept: () => recall ? t("memoryPanel.waiting.kept", { name }) : t("memoryReview.kept"), savedKept: () => recall ? t("memoryPanel.waiting.kept", { name }) : t("memoryReview.kept"),
  backInWaiting: () => t("memoryPanel.waiting.back"), movedLater: () => t("memoryNeeds.movedLater"), dropped: () => t("memoryPanel.waiting.dropped"),
  undone: (archived, of) => archived === 0 ? t("memoryPanel.waiting.back") : of === 1 ? t("memoryPanel.waiting.putAway") : t("memoryPanel.waiting.putAwaySome", { count: archived }),
  failed: (cause, refused, typed) => {
    if (movedToCore(cause)) { onCore(); return typed ? `${t("memoryPanel.older.waiting", { name })} ${t("memoryPanel.older.stay")}` : t("memoryPanel.older.waiting", { name }); }
    if (!refused) return t(typed ? "memoryPanel.change.unsure" : "memoryPanel.waiting.unsure");
    const why = errorSentence(cause);
    return !typed ? why : why === t("memoryReview.error.generic") ? t("memoryPanel.waiting.notSaved") : `${why} ${t("memoryPanel.waiting.notSaved")}`;
  },
});
const named = (label: string, item: ReviewItem) => `${label}: ${item.text}`;

export function MemoryWaiting({ botId, name, recall, token, onDecision, core, held, onHeld, onCore, onAll, away }: { away: boolean; /** See all is open: the block has the panel to itself (picture m-wait). */ onAll: (all: boolean) => void; core: boolean; held: HeldSave[]; onHeld: () => void; onCore: () => void; botId: string; name: string; recall: boolean; token: number; onDecision: () => void }) {
  const { state } = useStore();
  const view = useMemoryReview({ kind: "bot", id: botId, name }, panelWords(name, recall, onCore));
  const { on, counts, items, tab, expanded, toast } = view;
  const [focused, setFocused] = useState<string | null>(null);
  const [why, setWhy] = useState<string | null>(null), [pins, setPins] = useState<Record<string, Choice>>({});
  const box = useRef<HTMLDivElement>(null), started = useRef(token);
  useEffect(() => { if (token !== started.current) { started.current = token; view.reload(); } }, [token]);
  // what was kept, put away or brought back changes the list under this block; the button that was pressed is gone, so the line's own takes the focus
  useEffect(() => {
    if (!toast) return;
    onDecision();
    if (document.activeElement === document.body) box.current?.querySelector<HTMLElement>("[data-undo],button")?.focus();
  }, [toast]);

  // Saves the new store holds for the owner come first: they are the ones that can still be kept.
  const [saveLine, setSaveLine] = useState<{ text: string; alert?: boolean } | null>(null), [deciding, setDeciding] = useState<string | null>(null);
  const decide = async (save: HeldSave, keep: boolean) => {
    if (deciding) return;
    setDeciding(save.heldId); setSaveLine(null);
    try {
      const answer = (await decideHeld(api, keep ? "held-approve" : "held-decline", [save.heldId])).results.find(result => result.heldId === save.heldId);
      if (!answer || answer.error) throw new Error();
      setSaveLine({ text: keep ? t("memoryReview.kept") + " " + notePlace(save, state) : t("memoryNotes.declined") });
    } catch { setSaveLine({ text: await noteReadback(api, save), alert: true }); }
    finally { setDeciding(null); onHeld(); requestAnimationFrame(() => { if (document.activeElement === document.body) box.current?.querySelector<HTMLElement>("button")?.focus(); }); }
  };
  const waiting = counts.waiting + held.length, saves = tab === "waiting" ? (expanded ? held : held.slice(0, 1)) : [];
  const all = itemsForTab(items, tab), shown = expanded ? all : saves.length ? [] : all.slice(0, 1);
  const nothing = !view.more && !items.length && waiting === 0 && counts.later === 0;
  const alone = expanded && !nothing;
  useEffect(() => { onAll(alone); return () => onAll(false); }, [alone, onAll]);
  // Keep the editor mounted during a recheck, without exposing unverified words.
  const field = (id: string, editing: Editing, original?: string) => {
    const checking = original === undefined;
    return <label hidden={checking && focused !== id} className="block space-y-2">
      <span className={cn(groupHeading, "block")}>{t("memoryPanel.change.title", { name })}</span>
      <textarea autoFocus={!checking} dir="auto" onFocus={() => setFocused(id)} onBlur={() => setFocused(null)}
        rows={Math.min(8, Math.max(2, Math.ceil(editing.text.length / 42)))} maxLength={4096} readOnly={checking || editing.saving}
        value={checking ? "" : editing.text} onChange={event => on.draft(id, event.target.value)}
        onKeyDown={event => { if (imeComposing(event.nativeEvent)) return; if (event.key === "Escape") { event.stopPropagation(); if (!editing.saving && editing.text === original) on.cancel(id); } }}
        className="block w-full resize-y rounded-xl border border-focus bg-app px-3 py-2 text-[14px] leading-[20px] font-medium text-ink outline-none read-only:opacity-70" />
    </label>;
  };
  const row = (item: ReviewItem) => {
    const editing = view.editing.get(item.id), open = why === item.id, known = view.sources[item.id];
    const choosing = !!item.correction?.targetPinned, choice = pins[item.id];
    if (editing?.conflict && editing.version !== item.version) return <AskItem key={item.id} id={item.id}>
      {view.copies && <DraftConflict copies={view.copies(item.id)} text={editing.text} current={item.text} onReload={() => on.edit(item)} />}
    </AskItem>;
    if (editing && (!core || editing.problem)) return <AskItem key={item.id} id={item.id}>
      {field(item.id, editing, item.text)}
      {view.copies && <DraftConflict copies={view.copies(item.id)} />}
      <p role={editing.problem ? "alert" : undefined} className={cn("mt-1.5 text-[12.5px]", editing.problem ? "text-ink" : "text-ink-secondary")}>{editing.problem ?? t("memoryNeeds.was", { text: item.text })}
        {editing.problem && editing.version !== item.version && <span className="block">{item.text}</span>}</p>
      {choosing && <Pins item={item} value={choice ?? ""} disabled={editing.saving} onChange={next => setPins(before => ({ ...before, [item.id]: next }))} />}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <button type="button" className={strongButton} disabled={editing.saving || !editing.text.trim() || (choosing && !choice)} onClick={() => choosing ? on.pinKeep(item, choice!) : on.saveEdit(item)}>{t(editing.saving ? "memoryPanel.change.saving" : "memoryNeeds.saveAndKeep")}</button>
        <button type="button" className={quietButton} disabled={editing.saving} onClick={() => on.cancel(item.id)}>{t("memoryPanel.cancel")}</button>
      </div>
    </AskItem>;
    return <AskItem key={item.id} id={item.id}>
      <p dir="auto" data-testid="memory-waiting-text" className="text-[14px] leading-[20px] font-medium whitespace-pre-wrap break-words">{item.text}</p>
      {view.copies && <DraftConflict copies={view.copies(item.id)} />}
      {item.scopeLabel && <p className="text-[12.5px] text-ink-secondary">{item.scopeLabel}</p>}
      <p className="mt-0.5 text-[12.5px] leading-[17px] text-ink-secondary">{core ? t("memoryPanel.older.waiting", { name }) : reasonSentence(item, name)} <button type="button" className={cn(linkButton, "text-[12.5px]")} aria-expanded={open} aria-label={named(t(open ? "memoryPanel.waiting.hide" : "memoryNeeds.whyThis"), item)}
        onClick={() => { setWhy(open ? null : item.id); if (!open) on.sources(item); }}>{t(open ? "memoryPanel.waiting.hide" : "memoryNeeds.whyThis")}</button></p>
      {open && <div className="mt-2 space-y-0.5 rounded-lg bg-raised px-2.5 py-2 text-[12.5px] leading-[17px] text-ink-secondary">
        {known === undefined || known === "loading" ? <p role="status">{t("memoryNeeds.lookingUp")}</p> : known === "error" ? <p role="alert">{t("memoryNeeds.lookupError")}</p>
          : <>{known.length ? known.map((source, index) => <p key={index} dir="auto" className="break-words">{sourceWords(source)}</p>) : <p>{t("memoryNeeds.noLonger")}</p>}
            {!core && !item.reasons.includes("shared-space") && <p>{t("memoryPanel.waiting.usedIn", { name })}</p>}</>}
      </div>}
      {choosing && !core && <Pins item={item} value={choice ?? ""} onChange={next => setPins(before => ({ ...before, [item.id]: next }))} />}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {!core && <button type="button" className={strongButton} aria-label={named(t("memoryNeeds.keep"), item)} disabled={choosing && !choice} onClick={() => choosing ? on.pinKeep(item, choice!) : on.keep(item)}>{t("memoryNeeds.keep")}</button>}
        {item.later ? <button type="button" className={lineButton} aria-label={named(t("memoryNeeds.backToWaiting"), item)} onClick={() => on.back(item)}>{t("memoryNeeds.backToWaiting")}</button> : <>
          {!core && <button type="button" className={lineButton} aria-label={named(t("memoryPanel.change"), item)} onClick={() => on.edit(item)}>{t("memoryPanel.change")}</button>}
          <button type="button" className={lineButton} aria-label={named(t("memoryNotes.decline"), item)} onClick={() => on.drop(item)}>{t("memoryNotes.decline")}</button>
          <button type="button" className={cn(quietButton, "ml-auto")} aria-label={named(t("memoryPanel.waiting.later"), item)} onClick={() => on.later(item)}>{t("memoryPanel.waiting.later")}</button></>}
      </div>
    </AskItem>;
  };
  const tabButton = (which: "waiting" | "later", label: string) => <button type="button" role="tab" aria-selected={tab === which} onClick={() => on.tab(which)} className={tab === which ? lineButton : quietButton}>{label}</button>;
  return <div ref={box} className={cn("space-y-3 empty:hidden", away && "hidden")} data-testid="memory-waiting">
    {toast && <div role="status" className="flex items-center justify-between gap-3 rounded-xl bg-raised py-2 pr-2 pl-3 text-[13.5px] font-medium">
      <span className="min-w-0 py-1 break-words">{toast.message}</span>{toast.undo && <button type="button" data-undo="" className={lineButton} onClick={toast.undo}>{t("memoryNeeds.undo")}</button>}</div>}
    {saveLine && <p role={saveLine.alert ? "alert" : "status"} className="rounded-xl bg-raised px-3 py-2.5 text-[13.5px] font-medium">{saveLine.text}</p>}
    {view.error && <p role="alert" className="px-1 text-[13px] text-ink-secondary">{view.error}</p>}
    {view.loading && <p role="status">{t("memoryPanel.loading")}</p>}
    {!nothing && <AskCard label={t("memoryPanel.waiting.region", { count: waiting })} title={waiting > 0 ? t("memoryPanel.waiting.title", { count: waiting }) : t("memoryNeeds.inLater", { count: counts.later })}
      aside={expanded ? <button type="button" className={lineButton} onClick={on.collapse}>{t("memoryNeeds.showLess")}</button>
        : (waiting > 1 || counts.later > 0) && <button type="button" className={lineButton} onClick={() => { on.expand(); if (!waiting) on.tab("later"); }}>{t("memoryPanel.waiting.seeAll", { count: waiting || counts.later })}</button>}>
      {expanded && <div className="flex flex-wrap items-center gap-1.5 px-1.5 pb-2">
        <div role="tablist" aria-label={t("memoryPanel.waiting.region", { count: waiting })} className="flex gap-1">{tabButton("waiting", t("memoryNeeds.tabWaiting", { count: waiting }))}{tabButton("later", t("memoryNeeds.tabLater", { count: counts.later }))}</div>
        {!core && tab === "waiting" && counts.everyday > 0 && <button type="button" className={cn(lineButton, "ml-auto")} disabled={!keepAllTargets(items).some(item => !view.editing.has(item.id))} onClick={on.keepAll}>{t(counts.everyday === 1 ? "memoryPanel.waiting.keepAllOne" : "memoryPanel.waiting.keepAllMany", { count: counts.everyday })}</button>}
      </div>}
      {view.newCount > 0 && items.length > 0 && <p className="px-3 pb-2 text-[12.5px] text-ink-secondary">{t("memoryPanel.waiting.new", { count: view.newCount })} <button type="button" className={cn(linkButton, "text-[12.5px]")} onClick={on.showNew}>{t("memorySettings.show")}</button></p>}
      {saves.map(save => <AskItem key={save.heldId} id={save.heldId}>
        <p dir="auto" data-testid="memory-waiting-text" className="text-[14px] leading-[20px] font-medium whitespace-pre-wrap break-words">{save.text}</p>
        <p id={`held-place-${save.heldId}`} className="mt-0.5 break-words text-[12.5px] leading-[17px] text-ink-secondary">{t("memoryPanel.held.wants", { name })} {notePlace(save, state)}</p>
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <button type="button" className={strongButton} disabled={deciding !== null} aria-describedby={`held-place-${save.heldId}`} aria-label={t("memoryNotes.keepLabel", { text: save.text })} onClick={() => void decide(save, true)}>{t("memoryNotes.keep")}</button>
          <button type="button" className={lineButton} disabled={deciding !== null} aria-label={t("memoryNotes.declineLabel", { text: save.text })} onClick={() => void decide(save, false)}>{t("memoryNotes.decline")}</button>
        </div>
      </AskItem>)}
      {view.loading ? Array.from(view.editing, ([id, edit]) => <AskItem key={id}>{field(id, edit)}</AskItem>) : shown.map(row)}
      {expanded && !shown.length && !view.error && !view.more && !view.loading && tab === "later" && <p className="px-3 pb-3 text-[12.5px] text-ink-secondary">{t("memoryPanel.waiting.laterEmpty")}</p>}
      {view.more && (expanded || !shown.length) && <div className="px-2 py-1.5"><button type="button" className={lineButton} disabled={view.loading} onClick={view.loadMore}>{t("memoryPanel.showMore")}</button></div>}
    </AskCard>}
  </div>;
}
function Pins({ item, ...rest }: { item: ReviewItem; value: string; disabled?: boolean; onChange: (choice: Choice) => void }) {
  return <PinChoice id={item.id} {...rest} />;
}
/** Where one source is from: the chat's or room's name only when the server gives it. */
function sourceWords(line: SourceLine): string {
  return t("memoryNeeds.sourceLine", {
    where: line.where.kind === "room" ? line.where.name : line.where.kind === "chat" ? t("memoryNeeds.sourceChat", { name: line.where.name }) : t("memoryNeeds.sourceOther"),
    date: line.at ? `, ${new Date(line.at).toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : "",
    tail: line.excerpt ? t("memoryNeeds.sourceExcerpt", { excerpt: line.excerpt }) : ".",
  });
}
