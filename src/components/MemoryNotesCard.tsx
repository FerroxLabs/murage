// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Saved notes" on the Memory page of Settings (1.0.26 memory core; MAIN-RULING 2026-12-01T12:39:46Z, lane q1026-memsettings). The owner sees every
// note a bot was asked to keep, forgets one, and keeps or turns down a save that waits for them, through the owner actions of
// server/memcore/door.ts (src/lib/memory-notes.ts). Simple on the surface: the waiting saves first, then the notes, newest first.
// Fine control: one bot at a time, older pages, the note's place and state. With the core switched off the card draws nothing.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { rescueText, coreSwitchedOff, decideHeld, forgetLines, forgetNotes, listNotes, placeKind, type AlsoLine, type CoreNote, type HeldSave } from "@/lib/memory-notes";
import { Card } from "./SettingsPrimitives";
import { memoryButtonClass, memoryInputClass } from "./MemoryReview";

const PAGE = 50;
type Loaded = { notes: CoreNote[]; before?: number; waiting: HeldSave[] };

export function MemoryNotesCard() {
  const { state } = useStore();
  const [loaded, setLoaded] = useState<Loaded | null>(null), [off, setOff] = useState(false), [failed, setFailed] = useState(false);
  const [botId, setBotId] = useState(""), [busy, setBusy] = useState(false), [line, setLine] = useState<{ text: string; alert?: boolean } | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null), [also, setAlso] = useState<AlsoLine[] | null>(null);
  const generation = useRef(0), mounted = useRef(true);
  // set again on every mount: StrictMode (src/main.tsx) runs mount, cleanup, mount, and a ref left false would drop every answer
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const load = useCallback(async (bot: string) => {
    const mine = ++generation.current;
    try {
      const page = await listNotes(api, { ...(bot ? { botId: bot } : {}), limit: PAGE });
      if (mounted.current && mine === generation.current) { setLoaded(page); setFailed(false); }
    } catch (cause) {
      if (!mounted.current || mine !== generation.current) return;
      if (coreSwitchedOff(cause)) setOff(true); else setFailed(true);
    }
  }, []);
  useEffect(() => { void load(botId); }, [botId, load]);
  if (off) return null;
  // a workspace note belongs to no one bot (server/memcore/note-store.ts WORKSPACE_BOT = "")
  const botName = (id: string) => id === "" ? t("memoryNotes.allBotsNote") : state.bots.find(bot => bot.id === id)?.name ?? t("memoryNotes.unknownBot");
  const where = (place: string) => {
    const at = placeKind(place);
    if (at.kind === "direct") return t("memoryNotes.place.direct");
    if (at.kind === "workspace") return t("memoryNotes.place.workspace");
    if (at.kind === "guest") return t("memoryNotes.place.guest");
    const name = at.id ? state.groups.find(group => group.id === at.id)?.name : undefined;
    return name ? t("memoryNotes.place.named", { name }) : t("memoryNotes.place.shared");
  };
  const when = (at: number) => new Date(at).toLocaleDateString();
  // One action at a time; the list is read again after it, so what is shown is what the core holds.
  const run = async (work: () => Promise<string>) => {
    if (busy) return;
    setBusy(true); setLine(null);
    try { const done = await work(); if (mounted.current) setLine({ text: done }); }
    catch { if (mounted.current) setLine({ text: t("memoryNotes.failed"), alert: true }); }
    finally { if (mounted.current) { setBusy(false); setConfirming(null); } await load(botId); }
  };
  const forget = (note: CoreNote) => run(async () => {
    // the door never answers done (engine sessions still to end); `stored` false = the file's bytes are not proven gone yet. "Forgotten" only
    // once no other copy holds the words: a 1.0.24 copy ("legacy-copy", legacy-v14.ts legacyCopyPending) is wiped at the next start, again at each start until done (MAIN D2, ASTRA :12518),
    // unless the purge of it already failed at this start ("legacy-copy-removing", door.ts purgeFailed): it is tried again at each start, and only
    // then (MAIN :12614, no purge while running), so the line says exactly that
    const answer = await forgetNotes(api, [note.noteId]);
    // section C: other lines that still hold its words are listed, with one action on exactly those; never removed without the owner
    if (mounted.current) setAlso(answer.also?.length ? answer.also : null);
    const legacy = answer.pending.includes("legacy-copy-removing") ? t("memoryNotes.stillRemoving")
      : answer.pending.includes("legacy-copy") ? t("memoryNotes.forgottenAtNextStart") : undefined;
    if (answer.rescueCopies) return [legacy ?? t("memorySettings.forgetHeld.title"), rescueText(answer.rescueCopies)].join("\n");
    if (legacy) return legacy;
    if (!answer.stored || answer.pending.some(left => left !== "engine-sessions")) return t("memoryNotes.notFullyForgotten");
    const confirmation = t("memoryReview.forgotten");
    return answer.pending.includes("engine-sessions") ? [confirmation, t("memoryNotes.forgotten")].join("\n") : confirmation;
  });
  const forgetToo = (lines: AlsoLine[]) => run(async () => {
    const answer = await forgetLines(api, lines);
    if (mounted.current) setAlso(null);
    if (answer.rescueCopies) return [t("memorySettings.forgetHeld.title"), rescueText(answer.rescueCopies)].join("\n");
    return answer.stored ? t("memoryReview.forgotten") : t("memoryNotes.notFullyForgotten");
  });
  const decide = (held: HeldSave, keep: boolean) => run(async () => {
    const answer = await decideHeld(api, keep ? "held-approve" : "held-decline", [held.heldId]);
    const result = answer.results.find(row => row.heldId === held.heldId);
    if (!result || result.error) throw new Error(result?.error ?? "MEMORY_HELD_UNKNOWN");
    return keep ? t("memoryNotes.kept") : t("memoryNotes.declined");
  });
  const more = async () => {
    if (!loaded?.before || busy) return;
    setBusy(true);
    try {
      const page = await listNotes(api, { ...(botId ? { botId } : {}), before: loaded.before, limit: PAGE });
      if (mounted.current) setLoaded(previous => previous && { ...previous, notes: [...previous.notes, ...page.notes.filter(note => !previous.notes.some(row => row.noteId === note.noteId))], before: page.before });
    } catch { if (mounted.current) setLine({ text: t("memoryNotes.failed"), alert: true }); }
    finally { if (mounted.current) setBusy(false); }
  };
  return <section aria-labelledby="memory-notes-title" data-testid="memory-notes"><Card>
    <h2 id="memory-notes-title" data-setting-control="memory-notes-heading" tabIndex={-1} className="text-[15px] font-medium">{t("memoryNotes.title")}</h2>
    <p className="mt-1 text-[13px] text-ink-secondary">{t("memoryNotes.subtitle")}</p>
    {line && <p role={line.alert ? "alert" : "status"} className={`mt-2 whitespace-pre-wrap break-words text-[13px] ${line.alert ? "text-danger" : "text-ink-secondary"}`}>{line.text}</p>}
    {also && <div data-testid="memory-notes-also" className="mt-2 space-y-2 text-[13px]"><ul className="space-y-1">{also.map(entry => <li key={entry.id} className="break-words">{t("memoryNotes.alsoRemembered", { line: entry.text })}</li>)}</ul>
      <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => void forgetToo(also)}>{t("memoryNotes.forgetTheseToo")}</button></div>}
    {!loaded && !failed && <p role="status" className="mt-3 text-[13px] text-ink-secondary">{t("memoryNotes.loading")}</p>}
    {failed && <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px]"><p role="alert" className="text-danger">{t("memoryNotes.loadFailed")}</p><button type="button" className={memoryButtonClass} onClick={() => { setFailed(false); void load(botId); }}>{t("memoryNotes.tryAgain")}</button></div>}
    {loaded && <div className="mt-3 space-y-4 text-[13px]">
      {loaded.waiting.length > 0 && <div className="space-y-2">
        <h3 className="text-[14px] font-medium">{t("memoryNotes.waiting.title", { count: loaded.waiting.length })}</h3>
        <p className="text-ink-secondary">{t("memoryNotes.waiting.subtitle")}</p>
        <ul aria-label={t("memoryNotes.waiting.listLabel")} className="space-y-2">{loaded.waiting.map(held => <li key={held.heldId} data-held-id={held.heldId} className="rounded-lg border border-hairline/40 p-3">
          <p className="break-words">{held.text}</p>
          <p className="mt-1 text-[12px] text-ink-secondary">{botName(held.botId)} · {where(held.place)} · {when(held.at)}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => void decide(held, true)} aria-label={t("memoryNotes.keepLabel", { text: held.text })}>{t("memoryNotes.keep")}</button>
            {confirming === `held:${held.heldId}`
              ? <><p className="basis-full">{t("memoryNotes.declineConfirm")}</p>
                  <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => void decide(held, false)}>{t("memoryNotes.declineYes")}</button>
                  <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => setConfirming(null)}>{t("memoryNotes.cancel")}</button></>
              : <button type="button" className={memoryButtonClass} disabled={busy} onClick={() => setConfirming(`held:${held.heldId}`)} aria-label={t("memoryNotes.declineLabel", { text: held.text })}>{t("memoryNotes.decline")}</button>}
          </div>
        </li>)}</ul>
      </div>}
      {state.bots.length > 1 && <label className="block space-y-1">{t("memoryNotes.filter")}<select className={`${memoryInputClass} min-h-11`} value={botId} disabled={busy} onChange={event => setBotId(event.target.value)}>
        <option value="">{t("memoryNotes.allBots")}</option>{state.bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
      </select></label>}
      {loaded.notes.length === 0 ? <p className="text-ink-secondary">{t("memoryNotes.empty")}</p> : <ul aria-label={t("memoryNotes.listLabel")} className="space-y-2">{loaded.notes.map(note => <li key={note.noteId} data-note-id={note.noteId} className="rounded-lg border border-hairline/40 p-3">
        <p className="break-words">{note.text}</p>
        <p className="mt-1 text-[12px] text-ink-secondary">{botName(note.botId)} · {where(note.place)} · {when(note.at)}{note.state === "replaced" ? ` · ${t("memoryNotes.state.replaced")}` : note.state === "archived" ? ` · ${t("memoryNotes.state.archived")}` : ""}</p>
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
}
