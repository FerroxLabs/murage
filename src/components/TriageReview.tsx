// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CHIEF-TRIAGE-1023 section 6: the Chief's proposal card and the review panel it opens. The panel is T5's own (desktop and
// phone): one native checkbox per card, EMPTY at open, no Approve button until a card is ticked, and Approve answers exactly
// the ticked cards through the shared applyApproveAll (the phone signs exactly those). It never mounts from the Inbox or the
// chat's Approve all, and ApproveAllButton / ApproveAllSheet are untouched. Nothing here decides eligibility: the server's
// frozen batch is the list.
import { useEffect, useRef, useState } from "react";
import { api, useStoreIfAny, type Message } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { applyApproveAll, batchReason, cardDetail, previewGate, resultLine, type ApplyResult, type EligibleCard } from "@/lib/approve-all";
import { lowerFirst } from "@/lib/approval-row";
import { localizeOutsideNote } from "@/lib/outside-note";
import { useApproveAllSurface } from "./ApproveAll";

const button = "min-h-11 rounded-lg px-3 py-1.5 text-[13px] font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-60";
const kindWords = (kind: string) => t(`ux.l2b.door.kind.${["command", "edit", "app"].includes(kind) ? kind : "other"}` as LocaleKey);
const plural = (n: number) => (n === 1 ? "one" : "other");

interface TriageExcluded { threadId: string; requestId: string; botId?: string; summary: string; reasonKey: string }
interface TriagePreview { batchId: string | null; eligible: EligibleCard[]; excluded: TriageExcluded[]; more: number; triage?: { proposalId: string }; deviceId?: string }
export interface TriageView {
  proposalId: string; proposed: number; groups: Array<{ label: string; n: number }>; note: string; state: "issued" | "open"; approved: number;
  batchable: number; own: number; more: number; rows: Array<{ botId: string; botName: string; kind: string; ageSeconds: number; state: "batch" | "own" }>;
}
type Step =
  | { at: "previewing" }
  | { at: "review"; preview: TriagePreview; note?: string }
  | { at: "applying" }
  | { at: "result"; line: string }
  | { at: "note"; line: string };

const statusOf = (e: unknown) => (e as { status?: number; body?: { code?: string } } | undefined);
const errorLine = (e: unknown) => (e instanceof Error && e.message ? e.message : t("triage.unavailable"));

/** Section 6: the panel. Opens with zero ticks; `closedLine` (the proposal closed under it) closes it before any apply. */
export function TriageReview({ proposalId, closedLine, botName, onOpen, onDone, onClose }: {
  proposalId: string; closedLine?: string | null; botName: (id?: string) => string; onOpen?: (botId: string | undefined) => void;
  onDone?: () => void; onClose?: () => void;
}) {
  const [step, setStep] = useState<Step>({ at: "previewing" });
  const [ticks, setTicks] = useState<ReadonlySet<string>>(() => new Set());
  const gate = useRef(previewGate()).current;
  const live = useRef({ mounted: true, batchId: null as string | null });
  const heading = useRef<HTMLHeadingElement>(null);

  const preview = async (keep?: { ticks: ReadonlySet<string>; digests: ReadonlyMap<string, string> }) => {
    const token = gate.begin();
    if (token === null) return;
    setStep({ at: "previewing" });
    let next: TriagePreview;
    try {
      next = await api("/api/inbox/approve-all/preview", { method: "POST", body: JSON.stringify({ triage: { proposalId } }) }) as TriagePreview;
    } catch (e) {
      if (!gate.accepts(token) || !live.current.mounted) return;
      const code = statusOf(e)?.body?.code;
      setStep({ at: "note", line: statusOf(e)?.status === 410 ? t("triage.closed.expired") : code === "preview_unavailable" ? t("triage.unavailable") : errorLine(e) });
      return;
    }
    if (!gate.accepts(token) || !live.current.mounted) return;
    live.current.batchId = next.batchId;
    // A re-preview keeps each tick whose card is still listed with the same digest and drops the rest.
    const listed = new Map(next.eligible.map((card) => [card.requestId, card.digest]));
    setTicks(new Set(keep ? [...keep.ticks].filter((id) => listed.has(id) && keep.digests.get(id) === listed.get(id)) : []));
    if (!next.batchId || next.eligible.length === 0) { setStep({ at: "note", line: t("triage.panel.nothing") }); return; }
    setStep({ at: "review", preview: next, ...(keep ? { note: t("triage.panel.timedOut") } : {}) });
  };

  useEffect(() => {
    live.current.mounted = true;
    void preview();
    return () => { live.current.mounted = false; gate.retire(); };
  }, [proposalId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (step.at === "review") heading.current?.focus(); }, [step.at]);
  useEffect(() => { if (closedLine && step.at !== "applying") setStep({ at: "note", line: closedLine }); }, [closedLine]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (id: string) => setTicks((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  const approve = async (shown: TriagePreview) => {
    const cards = shown.eligible.filter((card) => ticks.has(card.requestId));
    if (cards.length === 0 || !gate.sign()) return;
    const asTicked = ticks;
    const digests = new Map(shown.eligible.map((card) => [card.requestId, card.digest] as const));
    setStep({ at: "applying" });
    try {
      const done = await applyApproveAll(
        (body) => api("/api/inbox/approve-all/apply", { method: "POST", body: JSON.stringify(body) }) as Promise<{ approved: number; results: ApplyResult[] }>,
        { batchId: shown.batchId, eligible: shown.eligible, excluded: [], more: 0, ...(shown.deviceId ? { deviceId: shown.deviceId } : {}) },
        cards, batchReason(cards.length, [...new Set(cards.map((card) => botName(card.botId)))]));
      if (!live.current.mounted) return;
      const owner = new Map(shown.eligible.map((card) => [card.threadId, card.botId]));
      setStep({ at: "result", line: resultLine(done.results, (threadId) => botName(owner.get(threadId))) });
      onDone?.();
    } catch (e) {
      if (!live.current.mounted) return;
      const status = statusOf(e);
      if (status?.status === 409 && status.body?.code === "batch_unknown") {
        // expired, or burned by the other surface: check again at once and wait for a new press, never apply on our own
        gate.done();
        await preview({ ticks: asTicked, digests });
        return;
      }
      if (status?.status === 409) setStep({ at: "note", line: t("triage.panel.changed") });
      else if (status?.status === 410) setStep({ at: "note", line: t("triage.closed.expired") });
      else setStep({ at: "note", line: errorLine(e) });
    } finally {
      gate.done();
    }
  };

  if (step.at === "previewing" || step.at === "applying") return <p role="status" aria-busy="true" className="mt-2 text-[13px] text-ink-secondary">{t("approveAll.busy", { n: ticks.size })}</p>;
  if (step.at === "note" || step.at === "result") {
    return <div className="mt-2"><p role="status" data-triage-line className="text-[13px] text-ink">{step.line}</p>
      <button type="button" className={`${button} mt-2 bg-inset text-ink`} onClick={onClose}>{t("triage.panel.cancel")}</button></div>;
  }
  const shown = step.preview;
  const groups = [...new Set(shown.eligible.map((card) => card.botId ?? ""))];
  return <div role="group" data-triage-review aria-labelledby={`triage-${proposalId}`} className="mt-3 rounded-xl bg-card p-4">
    <h2 id={`triage-${proposalId}`} ref={heading} tabIndex={-1} className="text-[15px] font-semibold outline-none">{t(`triage.panel.heading.${plural(shown.eligible.length)}` as LocaleKey, { n: shown.eligible.length })}</h2>
    {step.note && <p role="status" className="mt-1 text-[13px] text-ink-secondary">{step.note}</p>}
    <ul className="mt-3 space-y-3">
      {groups.map((botId) => <li key={botId || "none"} className="text-[13px]">
        <div className="font-medium">{botName(botId || undefined)}</div>
        <ul className="mt-1 space-y-2">
          {shown.eligible.filter((card) => (card.botId ?? "") === botId).map((card) => {
            const d = cardDetail(card);
            const name = botName(card.botId);
            return <li key={`${card.threadId}:${card.requestId}`} data-request-id={card.requestId} data-digest={card.digest} className="flex items-start gap-2 break-words">
              <input type="checkbox" className="mt-1" aria-label={`${name} ${d.tool}`} checked={ticks.has(card.requestId)} onChange={() => toggle(card.requestId)} />
              <span>
                <span className="text-ink">{t("ux.l2b.door.wants", { bot: name, wants: card.wants ? lowerFirst(card.wants) : t(`ux.l2b.door.wantsKind.${["command", "edit", "app"].includes(card.kindLine) ? card.kindLine : "other"}` as LocaleKey) })}</span>
                <span className="block text-[12px] text-ink-secondary">{kindWords(card.kindLine)}</span>
                {d.tool && <span className="block text-[12px] text-ink-secondary">{d.tool}</span>}
                {d.subtitle && <span className="block text-[12px] text-ink-secondary">{d.subtitle}</span>}
                {d.summary && <span className="block text-[12px] text-ink-secondary">{d.summary}</span>}
                {d.held && <span data-testid="approve-all-held" className="block text-[12px] text-ink-secondary">{localizeOutsideNote(d.held)}</span>}
              </span>
            </li>;
          })}
        </ul>
      </li>)}
    </ul>
    {shown.excluded.length > 0 && <div className="mt-3 text-[13px]">
      <h3 className="font-medium">{t("triage.panel.ownHeading")}</h3>
      <ul data-testid="triage-own" className="mt-1 space-y-1">
        {shown.excluded.map((card) => <li key={`${card.threadId}:${card.requestId}`} className="break-words">
          <span>{botName(card.botId)}{card.summary ? `: ${card.summary}` : ""}</span>{" "}
          {card.reasonKey === "out-of-scope" ? <span className="text-ink-secondary">{t("triage.panel.outOfScope")}</span>
            : <button type="button" className="underline" onClick={() => onOpen?.(card.botId)}>{t("triage.panel.open")}</button>}
        </li>)}
      </ul>
    </div>}
    <div className="mt-3 flex justify-end gap-2">
      <button type="button" className={`${button} bg-inset text-ink`} onClick={onClose}>{t("triage.panel.cancel")}</button>
      {ticks.size > 0 && <button type="button" className={`${button} bg-accent text-accent-ink`} onClick={() => void approve(shown)}>{t("triage.panel.approve", { n: ticks.size })}</button>}
    </div>
  </div>;
}

/** The proposal message's body: the Chief's suggestion as plain text under a fixed heading, then rows the SERVER derived. */
export function TriageCard({ message, botName }: { message: Message; botName: (id?: string) => string }) {
  const triage = message.triage!;
  const [surface] = useApproveAllSurface(triage.proposalId);
  const store = useStoreIfAny();
  const [view, setView] = useState<TriageView | "expired" | null>(null);
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const closed = triage.closed;
  useEffect(() => {
    if (closed) { setView(null); setOpen(false); return; }
    let live = true;
    api(`/api/triage/${triage.proposalId}`).then((v: TriageView) => { if (live) setView(v); }, (e: unknown) => { if (live) setView(statusOf(e)?.status === 410 ? "expired" : null); });
    return () => { live = false; };
  }, [triage.proposalId, closed, tick]);
  const closedLine = closed ? (closed.reason === "applied" && closed.counts ? t("triage.approvedOnly", { approved: closed.counts.approved }) : t(`triage.closed.${closed.reason}` as LocaleKey))
    : view === "expired" ? t("triage.closed.expired") : null;
  const v = view && view !== "expired" ? view : null;
  return <div data-triage-card className="rounded-xl bg-card p-3 text-[13px]">
    <p>{message.text}</p>
    <h3 className="mt-2 font-medium">{t("triage.title")}</h3>
    {triage.groups.length > 0 && <ul className="mt-1 list-disc pl-5">{triage.groups.map((g, i) => <li key={i}>{g.label} ({g.n})</li>)}</ul>}
    {triage.note && <p className="mt-1 text-ink-secondary">{triage.note}</p>}
    {closedLine && <p role="status" className="mt-2 text-ink-secondary">{closedLine}</p>}
    {!closedLine && v && <>
      <ul data-testid="triage-rows" className="mt-2 space-y-1">{v.rows.map((r, i) => <li key={i}>{r.botName}: {kindWords(r.kind)} · {r.state === "batch" ? t("triage.row.batch") : t("triage.panel.ownHeading")}</li>)}</ul>
      {v.approved > 0 && <p className="mt-1">{t("triage.progress", { approved: v.approved, left: v.batchable + v.own + v.more })}</p>}
      {v.own > 0 && <p className="mt-1">{t("triage.own", { m: v.own })}</p>}
      {v.more > 0 && <p className="mt-1">{t("triage.more", { n: v.more })}</p>}
      {surface.show
        ? v.batchable > 0 && !open && <button type="button" data-triage-review-button className={`${button} mt-2 bg-accent text-accent-ink`} onClick={() => setOpen(true)}>{t(`triage.review.${plural(v.batchable)}` as LocaleKey, { n: v.batchable })}</button>
        : <p className="mt-2 text-ink-secondary">{t("triage.desktopOnly")}</p>}
    </>}
    {open && !closedLine && <TriageReview proposalId={triage.proposalId} botName={botName}
      onOpen={(botId) => { if (botId) store?.dispatch({ type: "select", id: botId }); }} onDone={() => setTick((n) => n + 1)} onClose={() => { setOpen(false); setTick((n) => n + 1); }} />}
  </div>;
}
