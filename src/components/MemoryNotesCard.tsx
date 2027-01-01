// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Saved notes" on the Memory page of Settings (1.0.26 memory core; MAIN-RULING 2026-12-01T12:39:46Z, lane q1026-memsettings). The owner sees every
// note a bot was asked to keep, forgets one, and keeps or turns down a save that waits for them, through the owner actions of
// server/memcore/door.ts (src/lib/memory-notes.ts). Simple on the surface: the waiting saves first, then the notes, newest first.
// Fine control: one bot at a time, older pages, the note's place and state. With the core switched off the card draws nothing.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api, useStore } from "@/state/store";
import { t } from "@/lib/memory-words-pack";
import { ForgetSimilar, useSimilarForget } from "./ForgetSimilar";
import { linesResult, coreSwitchedOff, decideHeld, forgetLines, forgetNotes, forgetSentence, listNotes, notePlace, noteReadback, type AlsoLine, type CoreNote, type HeldSave } from "@/lib/memory-notes";
import { forgotten, memoryRevision, useMemoryRows } from "@/lib/memory-rows";
import { Card } from "./SettingsPrimitives";
import { landing, SetRow } from "./settings/SettingRows";
import { Button } from "./ui/Button";
import { sw } from "@/lib/settings-words";
import { memoryButtonClass, memoryInputClass } from "./MemoryReview";

const PAGE = 50;
type Loaded = { notes: CoreNote[]; before?: number; waiting: HeldSave[] };

export function MemoryNotesCard({ row = false }: { row?: boolean } = {}) {
  const { state } = useStore();
  const targeted = state.appSettingsAnchor === "memory-notes-heading";
  const [open, setOpen] = useState(targeted);
  const region = useId();
  useLayoutEffect(() => { if (targeted) setOpen(true); }, [targeted]);
  const [loaded, setLoaded] = useMemoryRows<Loaded | null>(null), [off, setOff] = useState(false), [failed, setFailed] = useState(false);
  const [botId, setBotId] = useState(""), [busy, setBusy] = useState(false), [line, setLine] = useState<{ text: string; alert?: boolean } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null), [also, setAlso] = useMemoryRows<AlsoLine[] | null>(null);
  const similar = useSimilarForget(change => { if (also) setAlso(also, change); });
  const generation = useRef(0), mounted = useRef(true);
  // set again on every mount: StrictMode (src/main.tsx) runs mount, cleanup, mount, and a ref left false would drop every answer
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const load = useCallback(async (bot: string) => {
    const mine = ++generation.current;
    setLoaded(null); setFailed(false);
    try {
      const page = await listNotes(api, { ...(bot ? { botId: bot } : {}), limit: PAGE });
      if (mounted.current && mine === generation.current) { setLoaded(page); setFailed(false); }
    } catch (cause) {
      if (!mounted.current || mine !== generation.current) return;
      if (coreSwitchedOff(cause)) setOff(true); else setFailed(true);
    }
  }, [setLoaded]);
  useEffect(() => { void load(botId); }, [botId, load]);
  if (off) return null;
  const when = (at: number) => new Date(at).toLocaleDateString();
  // One action at a time; the list is read again after it, so what is shown is what the core holds.
  const run = async (work: () => Promise<string>, item?: CoreNote | HeldSave) => {
    if (busy) return;
    setBusy(true); setLine(null);
    try { const done = await work(); if (mounted.current) setLine({ text: done }); }
    catch {
      if (item && "noteId" in item) forgotten(item.noteId);
      setLoaded(null);
      const text = item ? await noteReadback(api, item) : t("memoryPanel.waiting.unsure");
      if (mounted.current) setLine({ text, alert: true });
    }
    finally { if (mounted.current) { setBusy(false); setConfirming(null); if (!item || "heldId" in item) await load(botId); } }
  };
  const forget = (note: CoreNote) => run(async () => {
    const before = memoryRevision();
    const answer = await forgetNotes(api, [note.noteId]);
    const fresh = before === memoryRevision();
    const change = forgotten(note.noteId);
    // section C: other lines that still hold its words are listed, with one action on exactly those; never removed without the owner
    if (mounted.current && fresh) {
      similar.present(answer, note.text, change);
      setAlso(answer.also?.length ? answer.also : null, change);
    }
    return forgetSentence(answer);
  }, note);
  const forgetToo = (lines: AlsoLine[]) => run(async () => {
    const answer = await forgetLines(api, lines);
    if (mounted.current) setAlso(null);
    return linesResult(answer);
  });
  const decide = (held: HeldSave, keep: boolean) => run(async () => {
    const answer = await decideHeld(api, keep ? "held-approve" : "held-decline", [held.heldId]);
    const result = answer.results.find(row => row.heldId === held.heldId);
    if (!result || result.error) throw new Error(result?.error ?? "MEMORY_HELD_UNKNOWN");
    return keep ? t("memoryReview.kept") + " " + notePlace(held, state) : t("memoryNotes.declined");
  }, held);
  const more = async () => {
    if (loaded?.before === undefined || busy) return;
    const mine = generation.current;
    setBusy(true);
    try {
      const page = await listNotes(api, { ...(botId ? { botId } : {}), before: loaded.before, limit: PAGE });
      if (mounted.current && mine === generation.current) setLoaded(previous => previous && { ...previous, notes: [...previous.notes, ...page.notes.filter(note => !previous.notes.some(row => row.noteId === note.noteId))], before: page.before });
    } catch { if (mounted.current) setLine({ text: t("memoryNotes.failed"), alert: true }); }
    finally { if (mounted.current) setBusy(false); }
  };
  const contents = <section aria-labelledby="memory-notes-title" data-testid="memory-notes"><Card>
    <h2 id="memory-notes-title" data-setting-control={!row ? "memory-notes-heading" : undefined} tabIndex={-1} className="text-[15px] font-medium">{t("memoryNotes.title")}</h2>
    <p className="mt-1 text-[13px] text-ink-secondary">{t("memoryNotes.subtitle")}</p>
    {similar.dialog}
    {similar.result}
    {line && (!similar.result || line.text !== t("memoryNotes.forgotten")) && <p role={line.alert ? "alert" : "status"} className={`mt-2 whitespace-pre-wrap break-words text-[13px] ${line.alert ? "text-danger" : "text-ink-secondary"}`}>{line.text}</p>}
    {also && !similar.dialog && <div data-testid="memory-notes-also"><ForgetSimilar lines={also} busy={busy} said={line?.text} onKeep={() => setAlso(null)} onForget={forgetToo} /></div>}
    {!loaded && !failed && <p role="status" className="mt-3 text-[13px] text-ink-secondary">{t("memoryNotes.loading")}</p>}
    {failed && <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px]"><p role="alert" className="text-danger">{t("memoryNotes.loadFailed")}</p><button type="button" className={memoryButtonClass} onClick={() => { setFailed(false); void load(botId); }}>{t("memoryNotes.tryAgain")}</button></div>}
    {loaded && <div className="mt-3 space-y-4 text-[13px]">
      {loaded.waiting.length > 0 && <div className="space-y-2">
        <h3 className="text-[14px] font-medium">{t("memoryNotes.waiting.title", { count: loaded.waiting.length })}</h3>
        <p className="text-ink-secondary">{t("memoryNotes.waiting.subtitle")}</p>
        <ul aria-label={t("memoryNotes.waiting.listLabel")} className="space-y-2">{loaded.waiting.map(held => <li key={held.heldId} data-held-id={held.heldId} className="rounded-lg border border-hairline/40 p-3">
          <p className="break-words">{held.text}</p>
          <p id={`settings-place-${held.heldId}`} className="mt-1 break-words text-[12px] text-ink-secondary">{notePlace(held, state)} · {when(held.at)}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => void decide(held, true)} aria-describedby={`settings-place-${held.heldId}`} aria-label={t("memoryNotes.keepLabel", { text: held.text })}>{t("memoryNotes.keep")}</button>
            {confirming === `held:${held.heldId}`
              ? <><p className="basis-full">{t("memoryNotes.declineConfirm")}</p>
                  <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => void decide(held, false)}>{t("memoryNotes.declineYes")}</button>
                  <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => setConfirming(null)}>{t("memoryNotes.cancel")}</button></>
              : <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => setConfirming(`held:${held.heldId}`)} aria-label={t("memoryNotes.declineLabel", { text: held.text })}>{t("memoryNotes.decline")}</button>}
          </div>
        </li>)}</ul>
      </div>}
      {state.bots.length > 1 && <label className="block space-y-1">{t("memoryNotes.filter")}<select className={`${memoryInputClass} min-h-11`} value={botId} disabled={busy} onChange={event => { setLoaded(null); setAlso(null); setLine(null); setConfirming(null); setBotId(event.target.value); }}>
        <option value="">{t("memoryNotes.allBots")}</option>{state.bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
      </select></label>}
      {loaded.notes.length === 0 && loaded.before === undefined ? <p className="text-ink-secondary">{t("memoryNotes.empty")}</p> : <ul aria-label={t("memoryNotes.listLabel")} className="space-y-2">{loaded.notes.map(note => <li key={note.noteId} data-note-id={note.noteId} className="rounded-lg border border-hairline/40 p-3">
        <p className="break-words">{note.text}</p>
        <p className="mt-1 text-[12px] text-ink-secondary">{notePlace(note, state)} · {when(note.at)}{note.state === "replaced" ? ` · ${t("memoryNotes.state.replaced")}` : note.state === "archived" ? ` · ${t("memoryNotes.state.archived")}` : ""}</p>
        {confirming === note.noteId
          ? <div className="mt-2 space-y-2"><p>{t("memoryNotes.confirm")}</p><div className="flex flex-wrap gap-2">
              <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => void forget(note)}>{t("memoryNotes.forgetConfirm")}</button>
              <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => setConfirming(null)}>{t("memoryNotes.cancel")}</button>
            </div></div>
          : <button type="button" className={`${memoryButtonClass} mt-2`} disabled={busy} onClick={() => setConfirming(note.noteId)} aria-label={t("memoryNotes.forgetLabel", { text: note.text })}>{t("memoryNotes.forget")}</button>}
      </li>)}</ul>}
      {loaded.before !== undefined && <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => void more()}>{t("memoryNotes.more")}</button>}
    </div>}
  </Card></section>;
  const needsReview = (loaded?.waiting.length ?? 0) > 0;
  return row ? <SetRow title={needsReview ? sw("settings.lookc.memory.notes") : t("memoryNotes.title")} actions={
    <Button {...landing("memory-notes-heading")} aria-controls={region} aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? sw("settings.view.fewer") : needsReview ? sw("settings.skills.review") : sw("memorySettings.show")}
    </Button>
  }><div id={region} hidden={!open}>{contents}</div></SetRow> : contents;

}
