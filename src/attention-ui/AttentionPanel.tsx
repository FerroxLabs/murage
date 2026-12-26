// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { CloudOff, RefreshCw } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { localeVersion, subscribeLocale, t } from "@/lib/i18n";
import { AttentionCard, deliveryMessage, refusalMessage } from "./AttentionCard";
import { cleanAttentionText, type AttentionResult } from "./bridge";
import { useAttentionItems } from "./useAttentionItems";
import { usePanelClickGuard } from "./usePanelClickGuard";
import "./attention-panel.css";

/** Shared by attention entries. All privileged effects use the narrow bridge.
 * Other kinds may omit tray controls; the IPC gate remains the authority. */
export function AttentionPanel({ trayControls = true }: { trayControls?: boolean }) {
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const { data, refreshing, failed, stalled, drafts, refresh, setDraft, clearDraft } = useAttentionItems("panel");
  const [error, setError] = useState("");
  const [{ text, sendId }, setChief] = useState({ text: "", sendId: "" }), [busy, setBusy] = useState(false), [status, setStatus] = useState("");
  const setText = (text: string) => setChief({ text, sendId: crypto.randomUUID() });
  const sending = useRef(false), needsSection = useRef<HTMLElement>(null);
  // MAIN-RULING r197 item 12: the global shortcut opens this panel with focus. When the window gains focus with nothing inside it
  // focused, the first request takes it (its section, never its Allow button).
  const focusFirst = () => {
    const active = document.activeElement;
    if (!active || active === document.body) needsSection.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    window.addEventListener("focus", focusFirst);
    return () => window.removeEventListener("focus", focusFirst);
  }, []);
  const chiefId = useId(), needsId = useId(), runningId = useId(), receiptsId = useId();
  // A failed read (no data) and a read main could not make (data.problem) both forget the Chief draft, as a refusal always has.
  useEffect(() => {
    if (!data || data.problem) { setText(""); setStatus(""); setError(""); }
  }, [data]);
  const run = async (effect: () => Promise<AttentionResult>, done: () => void) => {
    if (sending.current || refreshing || !data) return;
    sending.current = true; setBusy(true); setError(""); setStatus("");
    try {
      const result = await effect();
      if (result.ok) done(); else setError(deliveryMessage(result.reason) ?? refusalMessage(result.reason));
    } catch { setError(refusalMessage()); } finally { sending.current = false; setBusy(false); }
  };
  const guard = usePanelClickGuard(data?.items[0]?.cardId ?? "panel");
  const chiefText = cleanAttentionText(text);
  // Notify v2 item 4: a read main could not make (data.problem) or a read that failed shows one problem line in
  // the middle with Open Murage (when main minted its token) and Try again, the step that fixes it; empty sections are not drawn; nothing waiting is one
  // "Nothing needs you" heading (the Today page's words for the same state; the mock's "All clear" needs new copy).
  const problem = failed || data?.problem === true, ready = Boolean(data) || failed;
  const waiting = Boolean(data?.items[0] || data?.needsYou?.count);
  // On a cold open the window has focus before the first read answers: the request takes it when it is drawn.
  useEffect(() => { if (waiting && !problem && document.hasFocus()) focusFirst(); }, [waiting, problem]);
  const body = useRef<HTMLDivElement>(null), scroll = useRef<HTMLDivElement>(null), sections = useRef<HTMLDivElement>(null), fitted = useRef(0);
  useLayoutEffect(() => {
    const node = body.current, bridge = window.attentionWindow;
    if (!ready || !node || typeof bridge?.fitHeight !== "function") return;
    // The window fits the content once it has something to say, then follows its size (main caps it at 560). The body never
    // grows past the window (r195 (4) below), so the part of the sections hidden in their scroll region is added back.
    const report = () => {
      const hidden = scroll.current ? scroll.current.scrollHeight - scroll.current.clientHeight : 0;
      const height = Math.ceil(node.getBoundingClientRect().height + Math.max(0, hidden));
      if (height <= 0 || height === fitted.current) return;
      fitted.current = height;
      void bridge.fitHeight!(height).catch(() => {});
    };
    report();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(report);
    observer.observe(node);
    if (sections.current) observer.observe(sections.current);
    // A status or error line below the sections takes its room from the scroll region.
    if (scroll.current) observer.observe(scroll.current);
    return () => observer.disconnect();
  }, [ready, problem]);
  const openMurage = <button type="button" disabled={refreshing || busy || !data?.openToken} onClick={() => {
    const bridge = window.attentionWindow;
    if (bridge && data) void run(() => bridge.open(data.openToken), () => void refresh());
  }}>{t("trayPanel.openMurage")}</button>;
  // MAIN-RULING r195 (4): past the window's cap only the sections scroll; the Chief box and the buttons below them stay on the
  // panel however long a request card is.
  return <main className="attention-panel" onClickCapture={guard} aria-label={t("trayPanel.title")}><div className="attention-panel-body attention-panel-split" ref={body}>
    {!ready ? <p>{t("trayPanel.loading")}</p> : problem ? <section className="attention-problem">
      <span className="attention-mark" aria-hidden="true"><CloudOff /></span>
      <p role="alert">{t("trayPanel.loadError")}</p>
      <div className="attention-actions">
        {openMurage}
        <button type="button" className="attention-primary" disabled={refreshing || busy} onClick={() => { setError(""); void refresh(); }}><RefreshCw aria-hidden="true" />{t("gatewayBusy.tryAgain")}</button>
      </div>
    </section> : <>
      <div className="attention-panel-scroll" ref={scroll}><div ref={sections}>
      {waiting ? <section ref={needsSection} tabIndex={-1} aria-labelledby={needsId}>
        <h2 id={needsId}>{t("trayPanel.needsYou")}</h2>
        {data!.items[0]
          ? <AttentionCard key={data!.items[0].cardId} item={data!.items[0]} refreshing={refreshing || stalled} onAnswered={() => void refresh()}
            draft={drafts[data!.items[0].cardId]} onDraft={next => next ? setDraft(data!.items[0]!.cardId, next) : clearDraft(data!.items[0]!.cardId)} />
          : <>
            <p className="attention-secondary">{t("trayPanel.requestWaiting")}</p>
            <button type="button" disabled={refreshing || busy} onClick={() => {
              const bridge = window.attentionWindow, token = data?.needsYou?.openToken;
              if (bridge && token) void run(() => bridge.open(token), () => void refresh());
            }}>{t("badgeSurfaces.openNeedsYou")}</button>
          </>}
      </section> : <section className="attention-all-clear" aria-labelledby={needsId}>
        <h2 id={needsId}>{t("ux.l2a.today.needs.none")}</h2>
      </section>}
      {data!.running.length > 0 && <section aria-labelledby={runningId}>
        <h2 id={runningId}>{t("trayPanel.running")}</h2>
        <ul>{data!.running.map((row, index) => <li key={index}>{row.botName}<p className="attention-secondary">{row.doing}</p></li>)}</ul>
      </section>}
      {data!.receipts.length > 0 && <section aria-labelledby={receiptsId}>
        <h2 id={receiptsId}>{t("trayPanel.receipts")}</h2>
        <ul>{data!.receipts.slice(-3).map((row, index) => <li key={index}>{row.text}</li>)}</ul>
      </section>}
      </div></div>
      {trayControls && data!.chief && <form onSubmit={event => {
        event.preventDefault(); const bridge = window.attentionWindow;
        if (bridge && data?.chief && chiefText.length >= 1 && chiefText.length <= 4000)
          void run(() => bridge.sendToChief(chiefText, sendId), () => { setText(""); setStatus(t("trayPanel.sent")); });
      }}>
        <label htmlFor={chiefId}>{t("trayPanel.talkChief")}</label>
        <input id={chiefId} type="text" value={text} maxLength={4000} disabled={refreshing || busy} onChange={event => setText(event.target.value)} />
        <button type="submit" disabled={refreshing || busy || chiefText.length === 0 || chiefText.length > 4000}>{t("trayPanel.send")}</button>
      </form>}
      <footer className="attention-actions">
        {openMurage}
        {trayControls && <button type="button" disabled={refreshing || busy} onClick={() => {
          const bridge = window.attentionWindow;
          if (bridge) void run(() => bridge.pauseAutomations(), () => setStatus(t("trayPanel.paused")));
        }}>{t("trayPanel.pause")}</button>}
      </footer>
    </>}
    {status && <p role="status">{status}</p>}
    {error && !problem && <p role="alert">{error}</p>}
  </div></main>;
}
