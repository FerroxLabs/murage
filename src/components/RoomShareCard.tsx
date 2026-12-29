// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CROSS-CHAT-READ-1019 3.1 + 8a.1: a bot's share request in a room. The room row carries only the query; the excerpts are fetched for the
// owner's session (GET /api/room-shares/:id) and shown exactly as they would be shared. The owner unticks, then Share or Don't share;
// Share sends the draft's nonce and digest back, so a changed preview is refused. The composer's "Use private excerpts..." link is gone
// in 1.0.26 (DESIGN-PROJECTS-1026 r4 8.1); a member asks the same picker from the paperclip menu's "Add from a private chat"
// (UI-SIDEBAR-PILLS-1222 4.4, ComposerAttachMenu.tsx).
import { useEffect, useRef, useState } from "react";

import { MessageSquareLock } from "lucide-react";
import { ChatCard } from "./ChatCard";
import { Checkbox } from "./ui/Checkbox";
import { api, type Bot, type Group } from "@/state/store";
import { t } from "@/lib/i18n";

const button = "min-h-9 rounded-lg border border-hairline/50 bg-control px-3 text-[12.5px] text-ink hover:bg-raised disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2";

type CardView = { id: string; botName: string; query: string; status: string; copy: string; nonce: string; digest: string;
  excerpts: { messageId: string; source: string; text: string }[] };

/** The card's row. The server's own 404 means the row is gone (a downgrade and a reinstall drop the table, the card message stays): `gone`
 *  lets the card show the neutral closed line. Any other failure keeps the old behaviour: no card, the bare ask text. A 404 from a
 *  door that does not forward the route ("no route: ...") says nothing about the request, so it never reads as closed (SWEEP-1210 SC01). */
export const SHARE_GONE_ERROR = "no such share request";
export async function loadRoomShare(shareId: string): Promise<{ share: CardView | null; gone: boolean }> {
  try {
    const body = await api(`/api/room-shares/${encodeURIComponent(shareId)}`) as { share: CardView };
    return { share: body.share, gone: false };
  } catch (cause) {
    const failure = cause as { status?: unknown; body?: { error?: unknown } } | null;
    return { share: null, gone: failure?.status === 404 && failure.body?.error === SHARE_GONE_ERROR };
  }
}
/** The line under the ask text once the card is answered or closed; a card whose row is gone reads as closed. */
export function RoomShareStatusLine({ card, gone }: { card: Pick<CardView, "status" | "botName"> | null; gone: boolean }) {
  if (card && card.status !== "pending") return <span className="text-ink-secondary">{card.status === "shared" ? t("roomShare.shared", { name: card.botName }) : card.status === "declined" ? t("roomShare.declined") : t("roomShare.closed")}</span>;
  if (!card && gone) return <span className="text-ink-secondary">{t("roomShare.closed")}</span>;
  return null;
}

export function RoomShareCard({ shareId, text }: { shareId: string; text: string }) {
  const [card, setCard] = useState<CardView | null>(null);
  const [gone, setGone] = useState(false);
  const [keep, setKeep] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  useEffect(() => {
    let live = true;
    void loadRoomShare(shareId).then(({ share, gone: missing }) => {
      if (!live) return;
      setCard(share);
      setGone(missing);
      if (share) setKeep(new Set(share.excerpts.map((e) => e.messageId)));
    });
    return () => { live = false; };
  }, [shareId]);
  const answer = async (action: "share" | "decline") => {
    if (!card) return;
    setBusy(true); setNote("");
    try {
      const body = action === "share" ? { nonce: card.nonce, digest: card.digest, keep: [...keep] } : {};
      const result = await api(`/api/room-shares/${encodeURIComponent(card.id)}/${action}`, { method: "POST", body: JSON.stringify(body) }) as { status: string };
      setCard({ ...card, status: result.status, excerpts: [] });
    } catch (cause) {
      setNote(cause instanceof Error ? cause.message : t("roomShare.failed"));
    } finally { setBusy(false); }
  };
  const open = card?.status === "pending";
  return (
    <ChatCard className="max-w-[560px]" icon={MessageSquareLock} data-room-share={shareId}
      title={card ? t("roomShare.askRow", { name: card.botName }) : text}
      settled={!open && (card || gone) && <RoomShareStatusLine card={card} gone={gone} />}>
      {!open && card && <p className="mt-2 break-words">{text}</p>}
      {open && card && (
        <>
          <p className="mt-2 text-[12px] text-ink-secondary">{t("roomShare.cardCopy")}</p>
          {card.excerpts.length === 0 && <p className="mt-2 text-[12px] text-ink-secondary">{t("roomShare.empty")}</p>}
          <ul className="mt-2 space-y-2">
            {card.excerpts.map((e) => (
              <li key={e.messageId}>
                <Checkbox checked={keep.has(e.messageId)} disabled={busy} label={<span className="whitespace-pre-wrap">{e.text}</span>} meta={e.source}
                  onChange={checked => { const next = new Set(keep); if (checked) next.add(e.messageId); else next.delete(e.messageId); setKeep(next); }} />
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <button type="button" className="lk-btn order-last" data-kind="primary" disabled={busy || keep.size === 0} onClick={() => void answer("share")}>{t("roomShare.share")}</button>
            <button type="button" className="lk-btn" data-kind="quiet" disabled={busy} onClick={() => void answer("decline")}>{t("roomShare.decline")}</button>
          </div>
        </>
      )}
      {note && <p role="status" className="mt-2 text-[12px] text-ink-secondary">{note}</p>}
    </ChatCard>
  );
}

/** The member's own ask: which bot's private chats to look in and what for. Drawn above the composer only while open. */
export function RoomShareAsk({ group, members, onClose }: { group: Group; members: Bot[]; onClose: () => void }) {
  const [botId, setBotId] = useState(members[0]?.id ?? "");
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const queryRef = useRef<HTMLInputElement>(null);
  useEffect(() => { queryRef.current?.focus(); }, []);
  if (!members.length) return null;
  const ask = async () => {
    setBusy(true); setNote("");
    try {
      const result = await api(`/api/groups/${encodeURIComponent(group.id)}/room-shares`, { method: "POST", body: JSON.stringify({ botId, query }) }) as { shareId: string | null; text: string };
      if (result.shareId) onClose(); else setNote(result.text);
    } catch (cause) {
      setNote(cause instanceof Error ? cause.message : t("roomShare.failed"));
    } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-hairline bg-app px-4 py-2 text-[13px]">
      <select aria-label={t("roomShare.fromChatsOf")} value={botId} onChange={(event) => setBotId(event.target.value)} className="rounded border border-hairline bg-control px-2 py-1">
        {members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
      </select>
      <input ref={queryRef} aria-label={t("roomShare.lookFor")} maxLength={200} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("roomShare.lookFor")}
        className="min-w-[180px] flex-1 rounded border border-hairline bg-control px-2 py-1" />
      <button type="button" className={button} disabled={busy || !query.trim() || !botId} onClick={() => void ask()}>{t("roomShare.find")}</button>
      <button type="button" className={button} disabled={busy} onClick={onClose}>{t("roomShare.cancel")}</button>
      {note && <p role="status" className="w-full text-[12px] text-ink-secondary">{note}</p>}
    </div>
  );
}
