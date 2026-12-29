// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUp, Clock, ExternalLink, Mic, Phone, X } from "lucide-react";
import { localeVersion, subscribeLocale, t } from "@/lib/i18n";
import { BotAvatar } from "@/components/Avatar";
import murageMark from "@/assets/brand/murage-mark.svg";
import { AttentionCard } from "../attention-ui/AttentionCard";
import { deliveryMessage } from "../attention-ui/AttentionCard";
import { cleanAttentionText, type FloatBot } from "../attention-ui/bridge";
import { useAttentionItems } from "../attention-ui/useAttentionItems";
import { usePanelClickGuard } from "../attention-ui/usePanelClickGuard";
import { escapeCancels } from "@/lib/composer-enter";
import "../attention-ui/attention-panel.css";
import "./float.css";

const botName = (bot: FloatBot) => bot.name || t("float.bot");
const stateLabels = { idle: "float.idle", working: "float.working", "needs-you": "float.needsYou", problem: "notificationSettings.attentionLabel" } as const;
const problemLabels = { "sign-in": "modelSignIn.signInAgain", "no-signal": "ux.l2a.today.bot.noSignal", stopped: "ux.l2a.today.bot.stopped" } as const;
const botStatus = (bot: FloatBot) => t(bot.problem ? problemLabels[bot.problem] : stateLabels[bot.state]);
function Face({ bot, size }: { bot: FloatBot; size: number }) {
  return <span className="float-avatar" aria-hidden="true">
    {bot.name
      ? <BotAvatar bot={{ ...bot.avatar, color: bot.avatar?.color ?? "orange", name: bot.name }} size={size} label="" animated={false} photoDataUrl={bot.avatar?.photo} />
      : <img src={murageMark} alt="" />}
  </span>;
}
function BotButton({ bot, size, onClick, disabled }: { bot: FloatBot; size: number; onClick: () => void; disabled: boolean }) {
  const name = botName(bot);
  const count = bot.needsYouCount ?? (bot.state === "needs-you" ? 1 : 0);
  const chip = count > 99 ? "99+" : String(count);
  const state = botStatus(bot);
  const label = `${name}: ${state}${count ? ` (${bot.state === "problem" ? `${t("float.needsYou")} ` : ""}${chip})` : ""}`;
  const previousCount = useRef(0);
  const [arrival, setArrival] = useState(0);
  useEffect(() => {
    if (count > previousCount.current) setArrival(previous => previous + 1);
    previousCount.current = count;
  }, [count]);
  return <button type="button" className="float-bot" data-state={bot.state} disabled={disabled} onClick={onClick} title={label} aria-label={label}>
    <Face bot={bot} size={size} />
    {arrival > 0 && count > 0 && <span key={arrival} className="float-arrival" aria-hidden="true" />}
    {count > 0 && <span className="float-chip" aria-hidden="true">{chip}</span>}
    {bot.state === "working" && <span className="float-glyph" aria-hidden="true">···</span>}
    {bot.state === "problem" && <span className="float-glyph" aria-hidden="true">!</span>}
  </button>;
}

/** Both packaged entries use this tree. Only the gated attention bridge is used. */
export function FloatPanel({ kind }: { kind: "bubble" | "dock" }) {
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const { data, refreshing, failed, stalled, drafts, refresh, setDraft, clearDraft } = useAttentionItems("float");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selected = data?.bots?.find(bot => bot.key === selectedKey) ?? null;
  const selectedCard = selected?.item ?? null;
  const [menu, setMenu] = useState(false), [error, setError] = useState("");
  // Each edit is a new draft with its own send id; sending the same draft again is the same message.
  const [messages, setMessages] = useState<Record<string, { text: string; sendId: string }>>({});
  const [busy, setBusy] = useState(false), [sent, setSent] = useState(false);
  const sending = useRef(false), selecting = useRef(false), revision = useRef(0), inputId = useId();
  const content = useRef<HTMLDivElement>(null);
  const expanded = !!(selected || menu);
  const guard = usePanelClickGuard(selectedCard?.cardId ?? selected?.key ?? (menu ? "menu" : null));
  useEffect(() => window.attentionWindow?.onPanelState?.(open => {
    if (open) return;
    revision.current++;
    setSelectedKey(null); setMenu(false); setSent(false); setError("");
  }), []);
  useLayoutEffect(() => {
    const node = content.current, bridge = window.attentionWindow;
    if (!expanded || !node || !bridge?.resizeFloat || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const height = Math.min(560, Math.max(1, Math.ceil(node.getBoundingClientRect().height)));
      void bridge.resizeFloat?.(height).catch(() => {});
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded]);
  useEffect(() => {
    if ((selectedKey && !selected) || (failed && menu)) {
      revision.current++;
      setSelectedKey(null); setMenu(false); setSent(false);
      void window.attentionWindow?.setExpanded?.(false).catch(() => {});
    }
  }, [selectedKey, selected, failed, menu]);
  useEffect(() => {
    setMessages(previous => {
      const entries = Object.entries(previous);
      const kept = entries.filter(([key]) => data?.bots?.some(bot => bot.key === key));
      return kept.length === entries.length ? previous : Object.fromEntries(kept);
    });
  }, [data]);
  useEffect(() => {
    return () => { revision.current++; };
  }, []);
  const expand = async (bot: FloatBot | null) => {
    if (refreshing || selecting.current) return;
    selecting.current = true;
    const ticket = revision.current;
    try {
      // Read at the click boundary too: a different card may replace an older
      // request without changing the bot's status indicator.
      let current = bot;
      if (bot) {
        const latest = await refresh();
        if (ticket !== revision.current) return;
        if (!latest) return;
        current = latest.bots?.find(row => row.key === bot.key) ?? null;
        if (!current) return;
      }
      const result = await window.attentionWindow?.setExpanded?.(true);
      if (ticket !== revision.current) return;
      if (!result?.ok) { setError(t("float.error")); return; }
      if (current?.key !== selectedKey) revision.current++;
      setSelectedKey(current?.key ?? null); setMenu(bot === null); setError(""); setSent(false);
    } catch { setError(t("float.error")); } finally { selecting.current = false; }
  };
  const collapse = async () => {
    revision.current++;
    setSelectedKey(null); setMenu(false);
    try { await window.attentionWindow?.setExpanded?.(false); } catch { setError(t("float.error")); }
  };
  // N13: Dictate and Call open this bot's chat in Murage and start the composer mic or the call there.
  const open = async (token: string | undefined) => {
    if (refreshing || !token) return;
    const ticket = revision.current;
    try {
      const result = await window.attentionWindow?.open(token);
      if (ticket !== revision.current) return;
      if (result?.ok) await collapse(); else setError(t("float.error"));
    } catch { if (ticket === revision.current) setError(t("float.error")); }
  };
  const hide = async () => {
    try {
      if (!(await window.attentionWindow?.hideForAnHour?.())?.ok) setError(t("float.error"));
    } catch { setError(t("float.error")); }
  };
  const draft = selected ? messages[selected.key] : undefined, text = draft?.text ?? "";
  const chat = cleanAttentionText(text);
  const messageLabel = selected?.name ? t("float.messageBot", { name: selected.name }) : t("float.message");
  const bots = kind === "bubble" ? data?.bots?.slice(0, 1) : data?.bots;
  return <main className={`attention-panel float-panel float-${kind} ${expanded ? "float-expanded" : ""}`}
    data-edge={data?.floatEdge ?? "right"}
    aria-label={t(kind === "bubble" ? "float.bubble" : "float.dock")}
    onContextMenu={event => { event.preventDefault(); void expand(null); }}
    onKeyDown={event => {
      if (escapeCancels(event)) { event.preventDefault(); void collapse(); }
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); void expand(null); }
    }}>
    <div className="float-strip">{bots?.map(bot => <BotButton key={bot.key} bot={bot} size={kind === "bubble" ? 48 : 44} disabled={refreshing} onClick={() => void expand(bot)} />)}</div>
    {expanded && <div className="float-card" onClickCapture={guard}><div ref={content} className="float-card-content">
      {menu && <div role="menu" aria-label={t(kind === "bubble" ? "float.bubble" : "float.dock")}>
        <button type="button" role="menuitem" onClick={() => void hide()}><Clock size={16} aria-hidden="true" />{t("float.hideHour")}</button>
        <button type="button" role="menuitem" onClick={() => void collapse()}><X size={16} aria-hidden="true" />{t("float.collapse")}</button>
      </div>}
      {selected && <header className="float-card-header">
        <Face bot={selected} size={28} />
        <div className="float-card-identity"><strong>{botName(selected)}</strong><span>{botStatus(selected)}</span></div>
        <button type="button" aria-label={t("float.hideHour")} title={t("float.hideHour")} onClick={() => void hide()}><Clock size={15} aria-hidden="true" /></button>
        <button type="button" aria-label={t("float.collapse")} title={t("float.collapse")} onClick={() => void collapse()}><X size={15} aria-hidden="true" /></button>
      </header>}
      {selected && (selectedCard
        ? <AttentionCard key={selectedCard.cardId} item={selectedCard} showBotName={!selected.name} refreshing={refreshing || stalled} onAnswered={() => void refresh()}
          draft={drafts[selectedCard.cardId]} onDraft={next => next ? setDraft(selectedCard.cardId, next) : clearDraft(selectedCard.cardId)} />
        : <form onSubmit={async event => {
          event.preventDefault();
          const bridge = window.attentionWindow;
          if (refreshing || stalled || sending.current || !bridge || !draft || chat.length < 1 || chat.length > 4000) return;
          const token = selected.messageToken;
          const send = kind === "bubble" ? () => bridge.sendToPinned(chat, draft.sendId)
            : token && bridge.sendToFloatBot ? () => bridge.sendToFloatBot?.(token, chat, draft.sendId) : null;
          if (!send) return;
          const ticket = revision.current;
          sending.current = true; setBusy(true); setSent(false); setError("");
          try {
            const result = await send();
            if (result?.ok) setMessages(({ [selected.key]: current, ...rest }) => current && current !== draft ? { ...rest, [selected.key]: current } : rest);
            if (ticket !== revision.current) return;
            if (result?.ok) setSent(true); else setError(deliveryMessage(result?.reason) ?? t("float.error"));
            if (kind === "dock") void refresh();
          } catch { if (ticket === revision.current) setError(t("float.error")); }
          finally { sending.current = false; setBusy(false); }
        }}>
          <label htmlFor={inputId} className="sr-only">{messageLabel}</label>
          <div className="float-compose">
            <input id={inputId} autoFocus placeholder={messageLabel} maxLength={4000} value={text}
              disabled={refreshing || busy} onChange={event => {
                const value = event.target.value;
                setMessages(previous => ({ ...previous, [selected.key]: { text: value, sendId: crypto.randomUUID() } }));
              }} />
            <button type="submit" aria-label={t("trayPanel.send")} title={t("trayPanel.send")}
              disabled={refreshing || stalled || busy || chat.length < 1 || chat.length > 4000 || (kind === "dock" && !selected.messageToken)}><ArrowUp size={16} aria-hidden="true" /></button>
          </div>
          {sent && <p role="status">{t("float.sent")}</p>}
        </form>)}
      {selected && <footer className="float-voice">
        <button type="button" aria-label={t("float.dictate", { name: botName(selected) })} disabled={refreshing || !selected.dictateToken}
          onClick={() => void open(selected.dictateToken)}><Mic size={16} aria-hidden="true" /><span>{t("float.dictateShort")}</span></button>
        <button type="button" aria-label={t("calls.call", { name: botName(selected) })} disabled={refreshing || !selected.callToken}
          onClick={() => void open(selected.callToken)}><Phone size={16} aria-hidden="true" /><span>{t("float.callShort")}</span></button>
        <button type="button" disabled={refreshing} onClick={() => void open(selected.openToken)}><ExternalLink size={16} aria-hidden="true" /><span>{t("projects.tabs.chat")}</span></button>
      </footer>}
      {error && <p role="alert">{error}</p>}
    </div></div>}
    {(failed || (!expanded && error)) && <p role="alert">{failed ? t("float.error") : error}</p>}
  </main>;
}
