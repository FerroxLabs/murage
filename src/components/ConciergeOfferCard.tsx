// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H67 "Meet Concierge" (server/concierge-offer.ts). Owner: q1026-features. Same layout as DayWatchOfferCard.
import { useState } from "react";
import { useDesktopSurface } from "@/lib/use-surface";
import { api, type Message } from "@/state/store";
import { CONCIERGE_OFFER_WORDS, type ConciergeOfferPhase } from "../../shared/concierge-offer";

export function ConciergeOfferCard({ card }: { card: NonNullable<Message["card"]> }) {
  const desktop = useDesktopSurface();
  const [busy, setBusy] = useState(false);
  const [settled, setSettled] = useState<ConciergeOfferPhase>();
  const [failed, setFailed] = useState(false);
  const phase = settled ?? card.conciergeOffer?.phase ?? "open";

  async function resolve(choice: "add" | "not-now") {
    setBusy(true);
    setFailed(false);
    try {
      const reply = (await api("/api/concierge-offer", { method: "POST", body: JSON.stringify({ choice }) })) as { phase?: ConciergeOfferPhase };
      setSettled(reply.phase === "added" || reply.phase === "declined" ? reply.phase : undefined);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="w-full max-w-[840px] rounded-2xl border border-hairline/50 bg-card p-4" aria-busy={busy}>
      <div className="text-[15px] font-semibold text-ink">{CONCIERGE_OFFER_WORDS.title}</div>
      {phase === "open" && <p className="mt-2 text-[13px] text-ink-secondary">{CONCIERGE_OFFER_WORDS.body}</p>}
      {phase === "added" && <p className="mt-2 text-[13px] text-ink-secondary">{CONCIERGE_OFFER_WORDS.added}</p>}
      {phase === "declined" && <p className="mt-2 text-[13px] text-ink-secondary">{CONCIERGE_OFFER_WORDS.declined}</p>}
      {phase === "open" && failed && <p role="alert" className="mt-2 text-[13px] text-warning">{CONCIERGE_OFFER_WORDS.failed}</p>}
      {phase === "open" && desktop === true && (
        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void resolve("add")} className="min-h-9 rounded-lg bg-accent px-3 text-[13px] font-medium text-white disabled:opacity-60">{failed ? CONCIERGE_OFFER_WORDS.retry : CONCIERGE_OFFER_WORDS.add}</button>
          <button type="button" disabled={busy} onClick={() => void resolve("not-now")} className="min-h-9 rounded-lg bg-control px-3 text-[13px] font-medium text-ink disabled:opacity-60">{CONCIERGE_OFFER_WORDS.notNow}</button>
        </div>
      )}
    </div>
  );
}
