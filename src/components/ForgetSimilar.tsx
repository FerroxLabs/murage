// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import "@/lib/face-last3-words";
import { useEffect, useLayoutEffect, useRef, useState, useId } from "react";
import { BookOpen, Brain, Check, Folder, X } from "lucide-react";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import { forgotten, memoryRevision, useMemoryRows } from "@/lib/memory-rows";
import { forgetSentence, forgetLeft } from "@/lib/memory-notes";
import { t } from "@/lib/i18n";
import { askMemory } from "./memory-panel/ask-memory";
import "./forget-similar.css";
import type { AlsoLine } from "@/lib/memory-notes";
import { Button } from "./ui/Button";
import { BOX_DIALOG, BOX_FRAME, BoxHead, BoxBody, BoxFoot } from "./ui/BoxShell";
import { Checkbox } from "./ui/Checkbox";
import { Dialog } from "./ui/Dialog";

export function ForgetSimilar({ lines, busy, onKeep, onForget, said }: {
  lines: AlsoLine[]; busy: boolean; onKeep: () => void; onForget: (chosen: AlsoLine[]) => void; said?: string;
}) {
  const [picked, setPicked] = useState<AlsoLine[]>([]);
  // Only consent for the exact lines still on screen counts.
  const chosen = lines.filter(line => picked.includes(line));
  return <Dialog size={560} title={t("ux.face-last3.similar")} text={t("ux.face-last3.choose")} onClose={onKeep}
    actions={<>
      <Button kind="quiet" disabled={busy} onClick={onKeep}>{t("ux.face-last3.keep")}</Button>
      <Button kind="primary" disabled={busy || !chosen.length} onClick={() => onForget(chosen)}>{t("memoryNotes.forgetTheseToo")}</Button>
    </>}>
    {said && <p className="whitespace-pre-wrap break-words text-[13px]">{said}</p>}
    {lines.length > 5 && <div className="flex items-center justify-between text-[13px]">
      <span>{t("ux.face-last3.selected", { selected: chosen.length, total: lines.length })}</span>
      <Button kind="quiet" disabled={busy || !chosen.length} onClick={() => setPicked([])}>{t("ux.face-last3.clear")}</Button>
    </div>}
    <ul className="lk-picks max-h-[42dvh] overflow-y-auto">{lines.map(line =>
      <li key={JSON.stringify([line.threadId, line.id])}><Checkbox label={t("memoryNotes.alsoRemembered", { line: line.text })}
        checked={chosen.includes(line)} disabled={busy} onChange={check => setPicked(check ? [...chosen, line] : chosen.filter(item => item !== line))} /></li>)}</ul>
    <p className="text-[13px] text-ink-secondary">{t("ux.face-last3.caution")}</p>
  </Dialog>;
}

type Line = { id: string; text: string; kind: "memory" | "notebook" | "project"; place: string; name?: string };
type Offer = { lines: Line[]; original: string; more?: boolean; changed?: string };
type Outcome = { lines: Line[]; count: number; warning?: string; left?: Line[] };
export type OfferSimilar = (answer: unknown, original: string, change: ReturnType<typeof forgotten>) => void;

export function useSimilarForget(keepChatOffer?: (change: ReturnType<typeof forgotten>) => void) {
  const [offer, show] = useMemoryRows<Offer | null>(null);
  const [result, finish] = useMemoryRows<Outcome | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!result || result.warning || result.lines.length || result.left?.length) return;
    const timer = setTimeout(() => finish(null), 4000);
    return () => clearTimeout(timer);
  }, [result, finish]);
  const present: OfferSimilar = (answer, original, change) => {
    const data = answer as { similar?: Line[]; similarMore?: boolean; similarLeft?: Line[] } | null;
    if (data?.similarLeft?.length) finish({ lines: [], count: 0, left: data.similarLeft }, change);
    if (data?.similar?.length) show({ lines: data.similar, original, more: data.similarMore }, change);
  };
  const submit = async (lines: Line[]) => {
    if (busy || !lines.length) return;
    const before = memoryRevision();
    setBusy(true);
    let next: Outcome, changed: Offer | undefined;
    try {
      const answer = await askMemory({ action: "forget-similar", ids: lines.map(line => line.id) });
      const removed = new Set(answer.removed);
      const left = lines.filter(line => !removed.has(line.id));
      const held = new Set(answer.stillThere);
      const changedLines = left.filter(line => !held.has(line.id));
      const pending: string[] = answer.pending ?? [];
      const cleanup = pending.includes("legacy-copy") || pending.includes("legacy-copy-removing") ? forgetSentence(answer)
        : answer.stored === false || answer.derivedCleanup === "pending" || pending.some(item => item !== "engine-sessions")
          ? t("forgetSimilar.pending") : !answer.changed && pending.includes("engine-sessions") ? t("memoryNotes.forgotten") : undefined;
      const count = (result?.count ?? 0) + lines.length - left.length;
      if (answer.changed && changedLines.length) {
        changed = { lines: changedLines, original: "", changed: t(count ? "forgetSimilar.partial" : "forgetSimilar.changed") };
      }
      const warning = (answer.rescueCopies ? forgetLeft(answer) : undefined) ?? cleanup ?? forgetLeft(answer) ?? (changedLines.length && !answer.diskMissing && !changed ? t("memoryPanel.forget.unsureText") : undefined);
      next = { lines: answer.diskMissing ? left : [], count, warning,
        left: [...(result?.left ?? []), ...left.filter(line => held.has(line.id))] };
    } catch {
      next = { lines: [], count: 0, warning: t("memoryPanel.forget.unsureText"), left: result?.left };
    } finally { setBusy(false); }
    const fresh = before === memoryRevision();
    const change = forgotten([]);
    if (fresh) {
      keepChatOffer?.(change);
      if (changed) show(changed, change);
      if (!changed || next.warning || next.left?.length) finish(next, change);
    }
  };
  return {
    present,
    dialog: offer && <Selection key={offer.changed} {...offer} busy={busy} keep={() => show(null)} submit={submit} />,
    result: result && <Receipt {...result} busy={busy} retry={() => submit(result.lines)} />,
  };
}

function placeOf(line: Line) {
  if (line.name === undefined) return line.place;
  if (!line.name) return t("forgetSimilar.memory");
  return t(line.kind === "project" ? "forgetSimilar.project" : line.kind === "notebook" ? "forgetSimilar.notebook" : "forgetSimilar.bot", { name: line.name });
}

function Receipt({ left, ...result }: Outcome & { busy: boolean; retry: () => void }) {
  if (!left?.length) return <Done {...result} />;
  return <div className="space-y-2">
    {(result.count > 0 || result.warning || result.lines.length > 0) && <Done {...result} />}
    <div role="status" className="rounded-xl bg-ink/5 px-3 py-2.5 text-[13.5px] leading-5">
      <strong className="font-medium">{t(left.length === 1 ? "forgetSimilar.leftOne" : "forgetSimilar.left", { count: left.length })}</strong>
      <ul className="max-h-40 overflow-y-auto">{left.map(line => <li key={line.id} className="mt-1 break-words text-[12px] leading-[17px] text-ink-secondary"><span dir="auto">{line.text}</span> · {placeOf(line)}</li>)}</ul>
    </div>
  </div>;
}

function Done({ lines, count, warning, busy, retry }: Outcome & { busy: boolean; retry: () => void }) {
  if (warning) return <p role="alert" className="whitespace-pre-wrap break-words text-[13px]">{warning}</p>;
  const done = t(count === 1 ? "forgetSimilar.doneOne" : "forgetSimilar.done", { count });
  if (!lines.length) return <p role="status" className="rounded-xl bg-raised px-3.5 py-2 text-[13px] font-medium shadow-(--ui-lift-shadow)">{t("forgetSimilar.more", { done })}</p>;
  return <div role="alert" className="rounded-xl bg-ink/5 px-3 py-2.5 text-[13.5px] leading-5">
    <strong className="font-medium">{count > 0 && `${done}. `}{t(lines.length === 1 ? "forgetSimilar.leftOne" : "forgetSimilar.left", { count: lines.length })}</strong>
    {lines.map(line => <p key={line.id} className="mt-1 break-words text-[12px] leading-[17px] text-ink-secondary">{t("forgetSimilar.disk", { text: line.text, place: placeOf(line) })}</p>)}
    <button className="mt-2 rounded-lg bg-ink px-3 py-2 font-semibold text-app disabled:opacity-50" type="button" disabled={busy} onClick={retry}>{t("memorySettings.forgetHeld.retry")}</button>
  </div>;
}

function Selection({ lines, original, more, changed, busy, keep, submit }: Offer & { busy: boolean; keep: () => void; submit: (lines: Line[]) => void }) {
  const [ticked, setTicked] = useState(() => new Set<string>());
  const ref = useRef<HTMLDialogElement>(null), title = useId();
  const layer = useNativeDialogLayer(ref, { name: "forget-similar" });
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const panel = dialog.closest('[data-testid="memory-panel"]');
    const align = () => {
      const rect = panel?.getBoundingClientRect();
      dialog.style.left = rect && rect.width >= 600 ? rect.left + "px" : "0";
    };
    align(); layer.show(); dialog.querySelector("h2")?.focus();
    window.addEventListener("resize", align);
    return () => window.removeEventListener("resize", align);
  }, []);
  const close = () => { if (!busy) layer.dismiss(keep); };
  const n = ticked.size, many = lines.length > 5;
  const [before, after] = t("forgetSimilar.forgot").split("{original}");
  return <dialog ref={ref} className={`${BOX_DIALOG} forget-similar`} role="dialog" aria-modal="true" aria-labelledby={title}
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => { event.stopPropagation(); if (event.key === "Escape") { event.preventDefault(); close(); } }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className={`${BOX_FRAME} fz`}>
      <BoxHead>
        <button type="button" className="absolute top-[18px] right-[18px] grid size-8 place-items-center rounded-lg text-ink-secondary hover:bg-ink/5" aria-label={t("forgetSimilar.close")} onClick={close} disabled={busy}><X size={16} /></button>
        <h2 id={title} tabIndex={-1} className="outline-none">{t("forgetSimilar.title")}</h2>
      </BoxHead>
      <BoxBody className="fz-body">
        {changed ? <p role="alert">{changed}</p> : <p>{before}<em>{original}</em>{after} {t(many ? "forgetSimilar.many" : lines.length === 1 ? "forgetSimilar.one" : "forgetSimilar.some", { count: lines.length })}</p>}
        {many && !changed && <div className="fz-top"><span aria-live="polite">{t("forgetSimilar.selected", { count: lines.length, ticked: n })}</span><button type="button" disabled={busy} onClick={() => setTicked(new Set())}>{t("forgetSimilar.untick")}</button></div>}
        <div className={many ? "fz-list many" : "fz-list"}>
          {lines.map(line => {
            const Icon = line.kind === "notebook" ? BookOpen : line.kind === "project" ? Folder : Brain;
            const checked = ticked.has(line.id);
            return <label className="fz-row" key={line.id}>
              <span className="relative mt-0.5 size-[18px] shrink-0">
                <input type="checkbox" className="peer size-full appearance-none rounded-[5px] border-[1.5px] border-hairline checked:border-accent checked:bg-accent" checked={checked} disabled={busy || !!changed} onChange={() => {
                  const next = new Set(ticked);
                  if (checked) next.delete(line.id); else next.add(line.id);
                  setTicked(next);
                }} />
                <Check className="pointer-events-none absolute inset-0 m-auto hidden text-(--color-accent-ink) peer-checked:block" size={13} strokeWidth={2.5} />
              </span>
              <span><b dir="auto" className={checked ? "" : "text-ink-secondary"}>{line.text}</b><small><Icon size={13} aria-hidden="true" />{placeOf(line)}</small></span>
            </label>;
          })}
        </div>
        {more && <p>{t("projects.details.more")}</p>}
        <p className="fz-note">{t("forgetSimilar.notice")}</p>
      </BoxBody>
      <BoxFoot className="fz-acts">
        <button type="button" disabled={busy} onClick={close} className="text-ink-secondary hover:bg-ink/5">{t("forgetSimilar.keep")}</button>
        <button type="button" disabled={busy || !n} className="bg-ink font-semibold text-app disabled:opacity-50" onClick={() => submit(lines.filter(line => ticked.has(line.id)))}>{busy ? t("memoryPanel.forget.busy") : t(n === 1 ? "forgetSimilar.removeOne" : "forgetSimilar.remove", { count: n })}</button>
      </BoxFoot>
    </div>
  </dialog>;
}
