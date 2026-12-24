// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, MessageSquare, Mic, Phone } from "lucide-react";
import { localeVersion, subscribeLocale, t } from "@/lib/i18n";
import { AttentionCard, refusalMessage } from "../attention-ui/AttentionCard";
import type { AttentionItems } from "../attention-ui/bridge";
import { useAttentionItems } from "../attention-ui/useAttentionItems";
import { usePanelClickGuard } from "../attention-ui/usePanelClickGuard";
import "../attention-ui/attention-panel.css";
import "./pill.css";

// v2 item 6: who is waiting, by name, in host order (oldest first); several bots read "Aria, Max and 1 more".
export function pillLabel(names: string[]): string {
  const [first, second] = names;
  if (!first) return t("trayPanel.needsYou");
  if (!second) return t("pill.needsYou", { bot: first });
  if (names.length === 2) return t("pill.needsYouTwo", { first, second });
  return t("pill.needsYouMore", { first, second, count: names.length - 2 });
}
// The finished line names the bot and the job (r195 (5)), the bot alone without a job title, and nobody with previews off.
const finishedLine = ({ text, bot, job }: AttentionItems["receipts"][number]) =>
  text || (bot ? job ? t("pill.finishedJob", { bot, job }) : t("pill.finishedBy", { bot }) : t("pill.finished"));
const chip = (count: number) => count > 99 ? "99+" : String(count);
const initial = (name: string) => (Array.from(name)[0] ?? "").toUpperCase();
// The host hands a photo over as a data: URL (floatPhoto); writing the scheme here means the pill can load nothing else.
function Face({ name, photo, home = false }: { name: string; photo?: string; home?: boolean }) {
  const [failedPhoto, setFailedPhoto] = useState<string>();
  return <span className={home ? "pill-avatar" : "pill-face"} aria-hidden="true">
    {photo && photo !== failedPhoto ? <img src={`data:${photo.slice(5)}`} alt="" draggable={false} onError={() => setFailedPhoto(photo)} /> : initial(name)}
  </span>;
}
// v2 item 6: the problem state speaks the floats' words; previews off says only that something needs attention.
const problemLabels = { "sign-in": "modelSignIn.signInAgain", "no-signal": "ux.l2a.today.bot.noSignal", stopped: "ux.l2a.today.bot.stopped" } as const;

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
  // v2 item 6: open, the window fits the content (main takes it only while expanded and caps it at 560, then this page scrolls).
  // Each open reports again: a collapse makes main forget the fitted height.
  const body = useRef<HTMLDivElement>(null), fitted = useRef(0);
  useLayoutEffect(() => {
    const node = body.current, bridge = window.attentionWindow;
    fitted.current = 0;
    if (!expanded || !node || typeof bridge?.fitHeight !== "function") return;
    const report = () => {
      const height = Math.ceil(node.getBoundingClientRect().height);
      if (height <= 0 || height === fitted.current) return;
      fitted.current = height;
      void bridge.fitHeight!(height).catch(() => {});
    };
    report();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(report);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded]);
  const guard = usePanelClickGuard(expanded ? data?.items[0]?.cardId ?? "pill" : null);
  if (state === "hidden" && !error) return null;
  // Previews off: no names and no faces, the count still shows (DESIGN shared kit).
  const faces = new Map<string, string | undefined>();
  for (const item of data?.items ?? []) {
    const name = item.display?.botName;
    if (name && !faces.has(name)) faces.set(name, item.photo);
  }
  const names = [...faces.keys()];
  const receipt = data?.receipts.at(-1);
  // The pill is black in both skins (the notch's hardware colour), so its tokens are the dark skin's.
  return <main className="attention-panel pill" data-skin="dark" data-state={state ?? "loading"} aria-label={t("pill.title")}><div className="pill-body" ref={body}>
    {data?.pill && state !== "finished" && state !== "home" && state !== "problem" && <button type="button" className="pill-capsule" aria-expanded={expanded}
      disabled={refreshing} onClick={() => void toggle()}>
      {names.length > 0 && <span className="pill-faces">{names.slice(0, 3).map(name => <Face key={name} name={name} photo={faces.get(name)} />)}</span>}
      <span className="pill-label">{pillLabel(names)}</span>
      {expanded ? <span className="attention-secondary">{t("pill.collapse")}</span>
        : data.pill.count > 0 && <span className="pill-count">{chip(data.pill.count)}</span>}
    </button>}
    {/* v2 item 6: the finished line names the bot and its job for 6 s; previews off keeps the generic line. */}
    {state === "finished" && receipt && <p role="status" className="pill-finished">
      <Check aria-hidden="true" size={16} className="pill-check" />
      {receipt.bot && <Face name={receipt.bot} photo={receipt.photo} />}
      <span className="pill-label">{finishedLine(receipt)}</span>
    </p>}
    {state === "problem" && data?.trouble && <button type="button" className="pill-problem" disabled={refreshing}
      onClick={() => void voice(data.openToken)}>
      <span className="pill-glyph" aria-hidden="true">!</span>
      {data.trouble.name ? <><Face name={data.trouble.name} photo={data.trouble.photo} /><span className="pill-label">{`${data.trouble.name}: ${t(problemLabels[data.trouble.kind])}`}</span></>
        : <span className="pill-label">{t("notificationSettings.attentionLabel")}</span>}
    </button>}
    {/* r170: the mock-up's capsule (chief's avatar and name, then mic and phone); the long labels name the icons, never paint as text. */}
    {data?.home && <div className="pill-home">
      {/* A refused Dictate or Call takes the name's place: below the capsule it would fall outside the 72 px window. */}
      {error ? <span role="alert" className="pill-chief" title={error}>{error}</span> : data.chief?.name && <>
        <Face name={data.chief.name} photo={data.chief.photo} home />
        <span className="pill-chief">{data.chief.name}</span>
      </>}
      <button type="button" className="pill-voice" aria-label={t("pill.dictate")} title={t("pill.dictate")} disabled={refreshing}
        onClick={() => void voice(data.home?.dictateToken)}><Mic aria-hidden="true" size={14} /></button>
      <button type="button" className="pill-voice" aria-label={t("pill.call")} title={t("pill.call")} disabled={refreshing}
        onClick={() => void voice(data.home?.callToken)}><Phone aria-hidden="true" size={14} /></button>
      <button type="button" className="pill-voice" aria-label={t("pill.chat")} title={t("pill.chat")} disabled={refreshing}
        onClick={() => void voice(data.home?.chatToken)}><MessageSquare aria-hidden="true" size={14} /></button>
    </div>}
    {expanded && <ol className="pill-stack" onClickCapture={guard} aria-label={t("pill.requests")}>
      {data?.items.map(item => <li key={item.cardId}>
        <AttentionCard item={item} refreshing={refreshing || stalled} onAnswered={() => void refresh()} openLabel={t("pill.open")}
          draft={drafts[item.cardId]} onDraft={next => next ? setDraft(item.cardId, next) : clearDraft(item.cardId)}
          replyTyping={Boolean(item.replyFocusToken)} requestReplyFocus={async () => {
            if (!item.replyFocusToken || !window.attentionWindow) return false;
            return (await window.attentionWindow.open(item.replyFocusToken)).ok;
          }} />
      </li>)}
    </ol>}
    {expanded && data?.receipts.map((receipt, index) => <p role="status" key={index}>
      {finishedLine(receipt)}
    </p>)}
    {!data && !failed && !error && <p>{t("pill.loading")}</p>}
    {(failed || (error && !data?.home)) && <p role="alert">{failed ? t("pill.loadError") : error}</p>}
  </div></main>;
}
