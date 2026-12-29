// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useId, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { cleanAttentionText, type AttentionItem } from "./bridge";

/** What is known about a message that is not simply sent: it is on hold, it was taken back, its bot is gone, it arrived and its turn is over,
 * or nobody can tell yet. */
export function deliveryMessage(reason?: string) {
  return reason === "held" ? t("trayPanel.sendHeld") : reason === "taken-back" ? t("ux.l1.added.takenBack") : reason === "gone" ? t("trayPanel.sendGone") : reason === "arrived" ? `${t("ux.l4b.submittedFailed")} ${t("ux.l4b.missing")}` : reason === "delivery-unknown" ? t("send.checkFailed") : null;
}
export function refusalMessage(reason?: string) {
  return reason === "locked" ? t("trayPanel.refusedLocked") : reason === "card" ? t("trayPanel.refusedCard") : t("trayPanel.refusedOpen");
}

/** The unsent Reply is controlled: `draft` / `onDraft` live in the items reader, keyed by cardId, so the
 * words survive this card unmounting (pill collapse, float reselect) and a refresh that keeps its cardId. */
export function AttentionCard({ item, onAnswered, refreshing = false, replyTyping = true, requestReplyFocus, openLabel, singleRequest = true, showBotName = true, draft, onDraft }: {
  item: AttentionItem; onAnswered: () => void; refreshing?: boolean; replyTyping?: boolean;
  requestReplyFocus?: () => Promise<boolean>; openLabel?: string; singleRequest?: boolean; showBotName?: boolean;
  draft?: { text: string; replying: boolean }; onDraft?: (next: { text: string; replying: boolean } | null) => void;
}) {
  const replying = draft?.replying ?? false, text = draft?.text ?? "";
  // The reader owns the draft; `latest` only mirrors what the card last saw or sent, so a non-keystroke write never carries stale text.
  const replyInput = useRef<HTMLTextAreaElement>(null), replyButton = useRef<HTMLButtonElement>(null);
  const latest = useRef(draft);
  latest.current = draft;
  // S8R rev 2.2 (E1): an async continuation writes only while it still owns what it writes. `mounted` is true between this instance's
  // mount and unmount; `replyReq` numbers Reply requests; `itemNow` / `refreshingNow` give continuations call-time reads.
  const mounted = useRef(false), replyReq = useRef(0), itemNow = useRef(item), refreshingNow = useRef(refreshing);
  itemNow.current = item; refreshingNow.current = refreshing;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Focus intent: live (non-null) from Reply being pressed, or the caret being put in the field, until focus goes elsewhere.
  // Restoring a draft mints none, so restoration never takes focus.
  const intent = useRef<number | null>(null), intentSeq = useRef(0);
  const [busy, setBusy] = useState(false), [spentToken, setSpentToken] = useState<string | null>(null), [error, setError] = useState("");
  const [openedToken, setOpenedToken] = useState<string | null>(null);
  const actionStarted = useRef<string | null>(null), opening = useRef<string | null>(null), replyStarted = useRef<string | null>(null);
  const spent = busy || spentToken === item.actionToken;
  const locked = refreshing || spent;
  const lockedNow = useRef(locked), spentNow = useRef(spent);
  lockedNow.current = locked; spentNow.current = spent;
  const [focusNonce, setFocusNonce] = useState(0);
  // One path for Reply-press focus and refresh-recovery refocus; only while the intent is live.
  useEffect(() => {
    const input = replyInput.current;
    if (replying && !locked && intent.current !== null && input && document.activeElement !== input) input.focus();
  }, [replying, locked, focusNonce]);
  // Focus or a click going anywhere else cancels the intent. The Reply button is exempt from focusin: Electron hands focus back to it
  // when the pill window becomes focusable during the focus request. Handlers read only event.target.
  useEffect(() => {
    const onFocusIn = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target !== replyInput.current && target !== replyButton.current) intent.current = null;
    };
    const onPointerDown = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target !== replyInput.current) intent.current = null;
    };
    document.addEventListener("focusin", onFocusIn, true); document.addEventListener("pointerdown", onPointerDown, true);
    return () => { document.removeEventListener("focusin", onFocusIn, true); document.removeEventListener("pointerdown", onPointerDown, true); intent.current = null; };
  }, []);
  // SU12: a refused Allow/Deny/Reply/Open re-reads the card (`onAnswered`), and the read mints fresh single-use tokens, so the buttons come back.
  // The refusal line outlives that one re-read; any other new token clears it.
  const keepError = useRef(false);
  useEffect(() => { if (keepError.current) { keepError.current = false; return; } setError(""); }, [item.actionToken, item.openToken]);
  const refused = (reason?: string) => { keepError.current = true; setError(refusalMessage(reason)); onAnswered(); };
  const replyId = useId(), remainingId = useId();
  const reply = cleanAttentionText(text);
  const answer = async (action: "allow" | "deny" | "reply") => {
    const bridge = window.attentionWindow;
    if (!bridge || refreshing || busy || !item.actionToken || actionStarted.current === item.actionToken || (action === "reply" && (reply.length < 1 || reply.length > 2000))) return;
    const token = item.actionToken;
    actionStarted.current = token; setBusy(true); setSpentToken(token); setError("");
    // A refusal for a token a refresh has replaced is not about the card now showing. The success branch and `finally` are not guarded:
    // the host consumed that token, so its draft is dead for every instance, and this instance's own lock is always released.
    const owns = () => mounted.current && itemNow.current.actionToken === token;
    try {
      const result = await bridge.act(token, action, action === "reply" ? reply : undefined);
      if (result.ok) { intent.current = null; onDraft?.(null); onAnswered(); } else if (owns()) refused(result.reason);
    } catch { if (owns()) refused(); } finally { setBusy(false); }
  };
  const open = async () => {
    const now = itemNow.current;
    if (refreshingNow.current || opening.current === now.openToken || !window.attentionWindow) return;
    const token = now.openToken;
    opening.current = token; setOpenedToken(token);
    const owns = () => mounted.current && itemNow.current.openToken === token;
    try {
      const result = await window.attentionWindow.open(token);
      if (!result.ok && owns()) refused(result.reason);
    } catch { if (owns()) refused(); }
  };
  const startReply = async () => {
    if (refreshing) return;
    if (!replyTyping) { intent.current = null; await open(); return; }
    if (replyStarted.current === item.actionToken) return;
    replyStarted.current = item.actionToken ?? null;
    const req = ++replyReq.current, mine = ++intentSeq.current; intent.current = mine;
    const owns = () => mounted.current && replyReq.current === req;
    let ok: boolean;
    try { ok = !requestReplyFocus || await requestReplyFocus(); } catch { ok = false; }
    // Refusal, throw and success alike: a request this instance no longer owns (unmounted, or a newer Reply started) writes nothing.
    if (!owns()) return;
    if (!ok) { intent.current = null; await open(); return; }
    // A Send during the request spent the card: a late write would reopen an empty field.
    if (spentNow.current) return;
    onDraft?.({ text: latest.current?.text ?? "", replying: true });
    if (intent.current === mine) setFocusNonce(n => n + 1);
  };
  // Cancel discards the words and brings the button row back. It ends any Reply still asking for focus, frees Reply for another press,
  // and hands focus to Reply (never Allow) once the row is back.
  const refocusReply = useRef(false);
  const cancelReply = () => {
    replyReq.current++; replyStarted.current = null; intent.current = null; refocusReply.current = true;
    onDraft?.(null);
  };
  useEffect(() => {
    if (!replying && refocusReply.current) { refocusReply.current = false; replyButton.current?.focus(); }
  }, [replying]);
  const actionRow = <div className="attention-actions">
    {item.actionToken && <>
      <button type="button" className={singleRequest && !replying ? "attention-primary" : undefined} disabled={refreshing || spent} onClick={() => void answer("allow")}>{t("trayPanel.allow")}</button>
      <button type="button" className="attention-quiet" disabled={refreshing || spent} onClick={() => void answer("deny")}>{t("trayPanel.deny")}</button>
      <button type="button" ref={replyButton} disabled={refreshing || spent} onClick={() => void startReply()}>{t("trayPanel.reply")}</button>
    </>}
    <button type="button" className="attention-link" disabled={refreshing || openedToken === item.openToken} onClick={() => void open()}>{openLabel ?? t("trayPanel.open")}</button>
  </div>;
  return <article className="attention-card" aria-busy={busy}>
    {item.display ? <>
      {showBotName && <p className="attention-secondary attention-bot">{item.display.botName}</p>}
      <h3>{item.display.title}</h3>
      {item.level && <p>{t("trayPanel.level", { level: item.level })}</p>}
      <p className="sr-only">{t("trayPanel.willRun")}</p>
      <pre className="attention-detail">{item.display.willRun}</pre>
    </> : <p>{t("trayPanel.requestWaiting")}</p>}
    {/* Notify me v2 item 2: only a single request highlights Allow, Open as a link at the end; Reply swaps this row for field + Send + Cancel.
      A card whose field needs a focus request first (the pill, typing gated off until DESIGN item 3) keeps the row: pressing Reply
      again is how a restored draft gets focus there (S8R P2-P9). */}
    {(!replying || requestReplyFocus) && actionRow}
    {replying && <form className="attention-reply" onSubmit={event => { event.preventDefault(); void answer("reply"); }}>
      <label className="sr-only" htmlFor={replyId}>{t("trayPanel.replyLabel")}</label>
      <div className="attention-reply-row">
        <textarea id={replyId} ref={replyInput} rows={1} maxLength={2000} value={text} disabled={locked} placeholder={t("trayPanel.replyLabel")}
          onFocus={() => { if (intent.current === null) intent.current = ++intentSeq.current; }}
          onBlur={event => {
            if (event.relatedTarget !== null) { intent.current = null; return; }
            // Chromium blurs a field that becomes disabled during a refresh, and a window switch blurs it too: neither is the user leaving.
            if (!lockedNow.current && document.hasFocus()) intent.current = null;
          }}
          aria-describedby={remainingId} onChange={event => { const next = { text: event.target.value, replying: true }; latest.current = next; onDraft?.(next); }} />
        <button type="submit" className="attention-primary" disabled={refreshing || spent || reply.length === 0 || reply.length > 2000}>{t("trayPanel.sendReply")}</button>
        <button type="button" disabled={locked} onClick={cancelReply}>{t("projects.common.cancel")}</button>
      </div>
      <p id={remainingId} className="attention-secondary attention-remaining">{t("trayPanel.remaining", { count: 2000 - text.length })}</p>
    </form>}
    {error && <p role="alert">{error}</p>}
  </article>;
}
