// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// An opened saved note of the new store (design memory-files-2, 2.10; picture m-stores): it can be forgotten here and nothing else. The
// forget is the one Settings uses (memory-notes.ts), with the same step for other lines that still hold its words.
import { useEffect, useId, useRef, useState } from "react";
import { Clock, FileText, Pin, Trash2 } from "lucide-react";
import { api } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { noteReadback, forgetLines, forgetNotes, forgetSentence, rescueNotice, type AlsoLine, type CoreNote } from "@/lib/memory-notes";
import { whenWords } from "@/lib/memory-panel";
import { forgotten, memoryRevision } from "@/lib/memory-rows";
import { errorText } from "./ask-memory";
import type { Notice } from "./MemoryDetail";
import { lineButton, NoteCard, quietButton, strongButton } from "./parts";

const pill = "inline-flex min-h-6 items-center gap-1.5 rounded-full bg-raised px-2.5 text-[12.5px] font-medium text-ink-secondary";
export type Also = { lines: AlsoLine[]; said: string };
export function SavedNote({ note, place, name, onLeave, onAlso, onResult }: { note: CoreNote & { also?: Also }; place: string; name: string; onLeave: (notice?: Notice) => void; onAlso: (also: Also, change: ReturnType<typeof forgotten>) => void; onResult: (notice: Notice) => void }) {
  const [asking, setAsking] = useState(false), [busy, setBusy] = useState(false);
  const { also } = note;
  const title = useRef<HTMLHeadingElement>(null), cancel = useRef<HTMLButtonElement>(null), opener = useRef<HTMLButtonElement>(null), next = useRef<HTMLButtonElement>(null), live = useRef(true), id = useId();
  useEffect(() => { live.current = true; title.current?.focus(); return () => { live.current = false; }; }, []);
  useEffect(() => { if (asking) cancel.current?.focus(); }, [asking]);
  useEffect(() => { if (also) next.current?.focus(); }, [also]);
  const stop = () => { setAsking(false); opener.current?.focus(); };
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await work(); }
    catch (cause) {
      if (also) { onResult({ text: t("memoryPanel.waiting.unsure"), alert: true, stay: true }); return; }
      const notebook = /MEMORY_NOTEBOOK_NOT_CLEANED/.test(errorText(cause));
      if (live.current) onLeave({ text: t("memoryPanel.waiting.unsure"), alert: true, stay: true });
      forgotten(note.noteId, notebook);
      onResult({ text: await noteReadback(api, note), alert: true, stay: true });
    } finally { if (live.current) setBusy(false); }
  };
  const forget = () => run(async () => {
    const before = memoryRevision();
    const answer = await forgetNotes(api, [note.noteId]);
    const fresh = before === memoryRevision();
    const change = forgotten(note.noteId);
    if (!live.current) return;
    const said = forgetSentence(answer);
    setAsking(false);
    if (fresh && answer.also?.length) onAlso({ lines: answer.also, said }, change); else onLeave({ text: said, stay: said !== t("memoryNotes.forgotten") });
  });
  const forgetToo = () => run(async () => {
    const answer = await forgetLines(api, also!.lines);
    onResult({ text: rescueNotice(answer) ?? t(answer.stored ? "memoryNotes.forgotten" : "memoryNotes.notFullyForgotten"), stay: !!answer.rescueCopies || !answer.stored });
  });
  if (also) return <article className="space-y-2.5" aria-label={t("memoryPanel.saved.one")}>
    <NoteCard title={<span role="status" className="whitespace-pre-wrap">{also.said}</span>} actions={<>
      <button ref={next} type="button" className={strongButton} disabled={busy} onClick={() => void forgetToo()}>{t("memoryNotes.forgetTheseToo")}</button>
      <button type="button" className={quietButton} disabled={busy} onClick={() => onLeave()}>{t("memoryPanel.saved.leave")}</button></>}>
      <ul className="space-y-1">{also.lines.map(line => <li key={line.id} dir="auto" className="break-words">{t("memoryNotes.alsoRemembered", { line: line.text })}</li>)}</ul>
    </NoteCard>
  </article>;
  return <article className="space-y-2.5" aria-label={note.text}>
    <h3 ref={title} tabIndex={-1} dir="auto" data-testid="memory-record-text" className="px-1 pt-1 text-[17px] leading-[25px] font-semibold whitespace-pre-wrap break-words outline-none">{note.text}</h3>
    <p className="flex flex-wrap gap-1.5 px-1">
      <span className={pill}><FileText size={13} aria-hidden="true" />{t("memoryPanel.saved.one")}</span>
      <span className={pill}>{place}</span>
      <span className={pill}><Clock size={13} aria-hidden="true" />{t("memoryPanel.kept", { when: whenWords(note.at) })}</span>
      {note.pinned && <span className={pill}><Pin size={13} aria-hidden="true" />{t("memoryPanel.pinned")}</span>}
      {note.state !== "active" && <span className={pill}>{t(note.state === "replaced" ? "memoryNotes.state.replaced" : "memoryNotes.state.archived")}</span>}
    </p>
    <div className="px-1 pt-1"><button ref={opener} type="button" className={cn(lineButton, "min-h-8 px-3", asking && "bg-raised")} aria-expanded={asking} disabled={busy} onClick={() => { setAsking(value => !value); }}><Trash2 size={14} aria-hidden="true" />{t("memoryPanel.forget")}</button></div>
    {asking && <div role="alertdialog" aria-labelledby={id} className="rounded-xl bg-card px-3 py-2.5" onKeyDown={event => { if (event.key === "Escape" && !busy) { event.stopPropagation(); stop(); } }}>
      <p id={id} className="text-[14px] font-medium">{t("memoryNotes.confirm")}</p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button type="button" className={strongButton} disabled={busy} onClick={() => void forget()}>{t(busy ? "memoryPanel.forget.busy" : "memoryPanel.forget.yes")}</button>
        <button ref={cancel} type="button" className={quietButton} disabled={busy} onClick={stop}>{t("memoryPanel.cancel")}</button>
      </div>
    </div>}
    <p className="px-1 text-[13px] leading-[18px] text-ink-secondary">{t("memoryPanel.saved.change", { name })}</p>
  </article>;
}
