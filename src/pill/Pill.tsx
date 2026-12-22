// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useRef, useState, useSyncExternalStore } from "react";
import { Mic, Phone } from "lucide-react";
import { localeVersion, subscribeLocale, t } from "@/lib/i18n";
import { AttentionCard, refusalMessage } from "../attention-ui/AttentionCard";
import { useAttentionItems } from "../attention-ui/useAttentionItems";
import "../attention-ui/attention-panel.css";
import "./pill.css";

export function Pill() {
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const { data, refreshing, failed, stalled, drafts, refresh, setDraft, clearDraft } = useAttentionItems("pill");
  const [error, setError] = useState("");
  const toggling = useRef(false);
  const toggle = async () => {
    if (refreshing || toggling.current || !data?.pill || !window.attentionWindow) return;
    toggling.current = true;
    try {
      const result = await window.attentionWindow.open(data.pill.toggleToken);
      if (!result.ok) setError(refusalMessage(result.reason));
    } catch { setError(refusalMessage()); } finally { toggling.current = false; }
  };
  // N12: Dictate and Call reach the chief of staff from the pill; main opens her chat and starts the mic or the call.
  const voice = async (token: string | undefined) => {
    if (refreshing || toggling.current || !token || !window.attentionWindow) return;
    toggling.current = true;
    try {
      const result = await window.attentionWindow.open(token);
      if (!result.ok) setError(refusalMessage(result.reason));
    } catch { setError(refusalMessage()); } finally { toggling.current = false; }
  };
  const state = data?.pill?.state;
  const expanded = state === "expanded" || state === "stacked";
  if (state === "hidden" && !error) return null;
  return <main className="attention-panel pill" data-state={state ?? "loading"} aria-label={t("pill.title")}>
    {data?.pill && state !== "finished" && state !== "home" && <button type="button" className="pill-capsule" aria-expanded={expanded}
      disabled={refreshing} onClick={() => void toggle()}>
      <span>{t("pill.capsule", { bot: data.items[0]?.display?.botName || t("pill.waiting"), count: data.pill.count })}</span>
      {expanded && <span className="attention-secondary">{t("pill.collapse")}</span>}
    </button>}
    {/* r170: the mock-up's capsule (chief's avatar and name, then mic and phone); the long labels name the icons, never paint as text. */}
    {data?.home && <div className="pill-home">
      {/* A refused Dictate or Call takes the name's place: below the capsule it would fall outside the 72 px window. */}
      {error ? <span role="alert" className="pill-chief" title={error}>{error}</span> : data.chief?.name && <>
        <span className="pill-avatar" aria-hidden="true">{Array.from(data.chief.name)[0]!.toUpperCase()}</span>
        <span className="pill-chief">{data.chief.name}</span>
      </>}
      <button type="button" className="pill-voice" aria-label={t("pill.dictate")} title={t("pill.dictate")} disabled={refreshing}
        onClick={() => void voice(data.home?.dictateToken)}><Mic aria-hidden="true" size={18} /></button>
      <button type="button" className="pill-voice" aria-label={t("pill.call")} title={t("pill.call")} disabled={refreshing}
        onClick={() => void voice(data.home?.callToken)}><Phone aria-hidden="true" size={18} /></button>
    </div>}
    {expanded && <ol className="pill-stack" aria-label={t("pill.requests")}>
      {data?.items.map(item => <li key={item.cardId}>
        <AttentionCard item={item} refreshing={refreshing || stalled} onAnswered={() => void refresh()} openLabel={t("pill.open")}
          draft={drafts[item.cardId]} onDraft={next => next ? setDraft(item.cardId, next) : clearDraft(item.cardId)}
          replyTyping={Boolean(item.replyFocusToken)} requestReplyFocus={async () => {
            if (!item.replyFocusToken || !window.attentionWindow) return false;
            return (await window.attentionWindow.open(item.replyFocusToken)).ok;
          }} />
      </li>)}
    </ol>}
    {(expanded || state === "finished") && data?.receipts.map((receipt, index) => <p role="status" key={index}>
      {receipt.text || t("pill.finished")}
    </p>)}
    {!data && !failed && !error && <p>{t("pill.loading")}</p>}
    {(failed || (error && !data?.home)) && <p role="alert">{failed ? t("pill.loadError") : error}</p>}
  </main>;
}
