// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { payerOf } from "@/lib/provider-model-picker";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ArrowUp, ChevronDown, Globe, LockKeyhole } from "lucide-react";
import { flushSync } from "react-dom";
import type { SetupView } from "../../shared/setup";
import { api, useStore, type Bot, type ConfigStatus } from "@/state/store";
import { localeChoices } from "@/locales";
import { languageCode, localeVersion, subscribeLocale } from "@/lib/i18n";
import { FOCUS_COMPOSER_EVENT } from "@/lib/composer-focus";
import { imeComposing } from "@/lib/composer-enter";
import { draftKey, draftFingerprint, isDraftHeld, persistDraft, readComposerDraft, setComposerDraftText, subscribeDraft, subscribeDraftHeld, useComposerDraft } from "@/lib/drafts";
import { heldForgetStamp } from "@/lib/forget-stamp";
import { openAnnouncementLink } from "@/lib/announcements";
import { TERMS_URL, PRIVACY_URL } from "@/lib/terms";
import { useNativeDialogLayer } from "@/lib/native-dialog-layer";
import { isCloudHome } from "@/lib/cloud-workspace";
import { readKind, saveKind, starterRequest, word } from "@/lib/ember-start";
import { kinds, type Kind, type Point } from "@/lib/ember-starters";
import { startConnect } from "@/lib/start-connect";
import ember from "@/assets/brand/ember-default.svg";
import { skipSetupStep } from "./FirstRunChrome";
import { saveHelloAnswer, skipHelloAnswer } from "./FirstRunHelloCard";
import { EmberPicker } from "./EmberPicker";
import { EmberDiscovery } from "./EmberDiscovery";
import "./ember-start.css";

function Terms() {
  return <p>{word("agree").split(/(\{terms\}|\{privacy\})/).map(piece => {
    if (piece !== "{terms}" && piece !== "{privacy}") return piece;
    const terms = piece === "{terms}";
    return <button key={piece} onClick={() => void openAnnouncementLink(terms ? TERMS_URL : PRIVACY_URL)}>
      {word(terms ? "terms" : "privacy")}</button>;
  })}</p>;
}

export default function EmberStart({ bot, view, welcome }: { bot: Bot; view: SetupView; welcome: boolean }) {
  const { state, dispatch } = useStore();
  const subject = state.config?.profile?.subject ?? "";
  const id = draftKey(`bot:${bot.id}:${bot.threadId}`, subject);
  const [text, edit, attachments] = useComposerDraft(id);
  const held = useSyncExternalStore(subscribeDraftHeld, () => isDraftHeld(id), () => false);
  const dialog = useRef<HTMLDialogElement>(null);
  const layer = useNativeDialogLayer(dialog, { name: "ember-start" });
  const input = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const cloud = isCloudHome();
  const hello = view.steps.find(step => step.id === "hello");
  const nameKey = "murage-start-name:" + id;
  const [name, setName] = useState(() => {
    if (hello?.note) return hello.note;
    try { return id && localStorage.getItem(nameKey) || ""; } catch { return ""; }
  });
  const [back, setBack] = useState(false);
  const ask = view.next === "chat" && !back;
  const [kind, pick] = useState(() => readKind(subject));
  const [ideas, showIdeas] = useState(false);
  const [error, fail] = useState(false);
  const [saving, save] = useState(false);
  const [changingLanguage, setChangingLanguage] = useState(false);
  const blocked = saving || held || !!state.savingModels?.[bot.id];
  const canPick = !blocked && !text && !attachments.length;
  /** One ticket per submission. Only the current one may send: Back, leaving, other words or another AI end it for good. */
  const ticket = useRef<object>(undefined);
  const end = () => {
    if (!ticket.current) return;
    ticket.current = undefined;
    save(false);
  };
  useSyncExternalStore(subscribeLocale, localeVersion, localeVersion);
  const locale = languageCode() === "pt" ? "pt-br" : languageCode();
  useLayoutEffect(() => end, [id]);
  const { instanceId, model, connectionId } = bot.modelSelection;
  // The first AI a new bot is given is not another choice.
  useLayoutEffect(() => instanceId ? end : undefined, [instanceId, model, connectionId]);
  useLayoutEffect(() => {
    if (welcome) return;
    if (!dialog.current?.open) layer.show();
    (ask ? message : input).current?.focus();
  }, [ask, welcome, locale]);
  useEffect(() => {
    if (!welcome) return;
    const frame = requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT, { detail: { botId: bot.id } })));
    return () => cancelAnimationFrame(frame);
  }, [welcome, bot.id]);
  const choose = (next: Kind) => {
    try { saveKind(subject, next.id); pick(next); } catch { fail(true); }
  };
  const act = async (run: () => Promise<void>, setBusy = save) => {
    if (saving) return;
    setBusy(true);
    fail(false);
    try { await run(); } catch { fail(true); }
    finally { setBusy(false); }
  };
  const finish = async (action: "skip" | "paid" | "send", point?: Point) => {
    // Asking for another AI replaces a send that is still waiting.
    if (action === "paid") end();
    else if (saving) return;
    const mine = ticket.current = {};
    save(true);
    fail(false);
    let forget = () => {};
    try { await submit(action, () => ticket.current === mine, stop => { forget = stop; }, point); }
    catch { if (ticket.current === mine) fail(true); }
    finally {
      forget();
      if (ticket.current === mine) end();
    }
  };
  const submit = async (action: "skip" | "paid" | "send", current: () => boolean, watching: (stop: () => void) => void, point?: Point) => {
    const stamp = heldForgetStamp();
    if (action === "send" && (blocked || !id || point && !canPick)) return;
    const job = point && kind ? starterRequest(kind, point) : text;
    if (action === "send" && !job.trim()) return;
    if (point) flushSync(() => setComposerDraftText(id, job, point.id === "k1p2"));
    const draft = readComposerDraft(id);
    const same = () => draftFingerprint(readComposerDraft(id)) === draftFingerprint(draft);
    if (id) watching(subscribeDraft(id, () => { if (current() && !same()) end(); }));
    if (action === "send" && (draft.text !== job || draft.att.length || !await persistDraft(id))) throw new Error();
    if (action === "skip") saveKind(subject, "");
    const over = () => action !== "skip" && !current();
    if (over()) return;
    if (view.next === "hello") await skipHelloAnswer({ name: "", email: "" });
    if (over()) return;
    if (!welcome) await skipSetupStep("chat");
    if (over()) return;
    if (id) localStorage.removeItem(nameKey);
    if (action === "skip" || stamp !== heldForgetStamp() || !same() || isDraftHeld(id)) return;
    const calendar = action === "send" && draft.calendarStarter;
    const ready = cloud || view.agents.some(row => row.id === bot.modelSelection.instanceId) || view.fluxReady && payerOf(bot.modelSelection, state.instances, []) === "flux";
    startConnect({ botId: bot.id, threadId: bot.threadId, text: action === "paid" ? "" : job,
      ...(calendar ? { withoutApp: starterRequest(kinds[0], kinds[0].points[0]) } : {}) },
      action === "paid" ? "paid" : calendar ? "calendar" : ready ? "ready" : "no-ai");
  };
  const skip = () => void finish("skip");
  const send = (point?: Point) => void finish("send", point);
  const failure = error && <p role="alert">{word("failed")}</p>;
  const n = (ask || welcome) && hello?.note ? hello.note : name.trim();
  if (welcome) return <section className="ember-welcome">
    <img alt="" src={ember} width="64" />
    <h2>{n ? word("welN", { n }) : word("wel")}</h2>
    <p>{word("welS")}</p><p>{word("welQ")}</p>
    {ideas ? <EmberPicker kind={kind} choose={choose} send={send} disabled={blocked} canSend={canPick} />
      : <div className="flex flex-wrap gap-3">
          {[kinds[0], kind && kind !== kinds[0] ? kind : kinds[18]].map(item => <button key={item.id} onClick={() => { choose(item); showIdeas(true); }}>{word(item.id)}</button>)}
          <button onClick={() => showIdeas(true)}>{word("more")}</button>
        </div>}
    {failure}
  </section>;
  return <dialog ref={dialog} aria-labelledby="ember-question" className="ember-start" data-ask={ask}
    data-box-exempt="first-run page over the whole window, its header stays at the top"
    onCancel={event => event.preventDefault()}>
    <header>
      {ask && <button aria-label={word("backB")} onClick={() => { end(); setBack(true); }}><ArrowLeft size={18} /></button>}
      <label className="ember-language"><Globe size={14} />{localeChoices.find(row => row.code === locale)?.label}<ChevronDown size={14} />
        <select aria-label={word("langB")} disabled={saving || changingLanguage} value={locale} onChange={event => {
          const language = event.target.value;
          void act(async () => {
            const config: ConfigStatus = await api("/api/config", { method:"PATCH", body:JSON.stringify({ language }) });
            dispatch({ type:"configStatus", config });
          }, setChangingLanguage);
        }}>{localeChoices.map(row => <option key={row.code} value={row.code}>{row.label}</option>)}</select>
      </label>
    </header>
    {!ask ? <div className="ember-name">
      <img alt="" src={ember} />
      <h1 id="ember-question">{word("hi")}</h1>
      <form onSubmit={event => {
        event.preventDefault();
        if (!n) return;
        void act(async () => {
          if (hello?.note !== n) await saveHelloAnswer({ name:n, email:"" });
          setBack(false);
          if (id) localStorage.removeItem(nameKey);
        });
      }}>
        <input ref={input} value={name} placeholder={word("namePh")} aria-label={word("namePh")} maxLength={80}
          autoComplete="off" disabled={saving} onChange={event => {
            setName(event.target.value);
            try { if (id) localStorage.setItem(nameKey, event.target.value); } catch { fail(true); }
          }} />
        <button disabled={!n || saving}>{word("nameGo")}</button>
      </form>
      <button className="skip" disabled={saving} onClick={skip}>{word("skip")}</button>
      <Terms />
      {!cloud && <p className="ember-lock"><LockKeyhole size={15} aria-hidden />{word("priv")}</p>}
      {failure}
    </div> : <div className="ember-ask">
      <div className="ember-history"><div><img src={ember} width="26" alt="" />{word("hi")}</div><span>{n}</span></div>
      {!cloud && <EmberDiscovery bot={bot} name={n} view={view} paid={() => void finish("paid")} changed={end} />}
      <h1 id="ember-question"><img alt="" src={ember} />{n ? word("askN", { n }) : word("ask")}</h1>
      <EmberPicker kind={kind} choose={choose} send={send} skip={skip} disabled={blocked} canSend={canPick} />
      {failure}
      <div className="ember-entry">
        <textarea ref={message} rows={1} placeholder={word("askPh")} aria-label={word("askPh")} value={text}
          readOnly={blocked} onChange={event => edit(event.target.value)} onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !imeComposing(event.nativeEvent)) {
              event.preventDefault();
              send();
            }
          }} />
        {text.trim() && <button disabled={blocked} aria-label={word("send")} onClick={() => send()}><ArrowUp size={18} /></button>}
        <button className="skip" onClick={skip} disabled={saving}>{word("skip")}</button>
      </div>
    </div>}
    {!ask && !cloud && window.muragebox?.backup && <footer>{word("move")} <button onClick={() => void act(async () => {
      await window.muragebox!.backup!.restart();
    })}>{word("restore")}</button></footer>}
  </dialog>;
}
