// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Use a plan you already have": Sign in with ChatGPT, and a Grok plan through Grok's own program (GrokPlan.tsx).
// Ported from Wayland's ChatGptButton.tsx and XGrokButton.tsx (the Grok paste
// box included). Lazy-loaded by ModelsSettings, so none of this reaches the
// first paint. No token ever reaches this component: main returns status and
// display fields only.
import { useEffect, useRef, useState } from "react";
import GrokPlan from "./GrokPlan";
import { Part } from "./SettingsPrimitives";
import { api, useStoreIfAny } from "@/state/store";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import type { LocaleKey } from "@/locales";
import type { PublicProviderConnection, SignInPreset } from "../../shared/provider-connections";
import type { SignInError, SignInProviderStatus } from "../../shared/model-signin";

const focus = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";
const button = `min-h-11 rounded-lg bg-control px-3 text-[12px] text-ink disabled:opacity-50 ${focus}`;
const input = `min-h-11 min-w-0 w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink ${focus}`;
const CONNECTION_ID: Record<SignInPreset, string> = { chatgpt: "signin-chatgpt", supergrok: "signin-grok" };
/** Reveal the Grok paste box only if the loopback has not finished (Wayland). */
const PASTE_DELAY_MS = 12_000;

const ERROR_KEY: Record<SignInError, LocaleKey> = {
  cancelled: "modelSignIn.error.cancelled", timeout: "modelSignIn.error.timeout", unauthorized: "modelSignIn.error.unauthorized",
  offline: "modelSignIn.error.offline", headless: "modelSignIn.error.headless", disabled: "modelSignIn.error.disabled",
  storage: "modelSignIn.error.storage", keyring: "modelSignIn.error.keyring", "desktop-only": "modelSignIn.error.desktopOnly", port: "modelSignIn.error.port",
  browser: "modelSignIn.error.browser", unknown: "modelSignIn.error.unknown",
};
const COPY: Record<SignInPreset, { button: LocaleKey; note?: LocaleKey; ended: LocaleKey; unauthorized: LocaleKey }> = {
  chatgpt: { button: "modelSignIn.chatgpt.button", note: "modelSignIn.chatgpt.note", ended: "modelSignIn.chatgpt.ended", unauthorized: "modelSignIn.chatgpt.unauthorized" },
  supergrok: { button: "modelSignIn.grok.button", ended: "modelSignIn.grok.ended", unauthorized: "modelSignIn.grok.unauthorized" },
};

export function errorLine(provider: SignInPreset, error: SignInError): string {
  return t(error === "unauthorized" ? COPY[provider].unauthorized : ERROR_KEY[error] ?? "modelSignIn.error.unknown");
}

/** Wait for the server to list the new sign-in, then fetch its model list. */
async function refreshAfterSignIn(provider: SignInPreset, mounted: { current: boolean }): Promise<void> {
  const id = CONNECTION_ID[provider];
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 300));
    if (!mounted.current) return;
    const snapshot: { connections: PublicProviderConnection[] } = await api("/api/provider-connections");
    if (mounted.current && snapshot.connections.some(connection => connection.id === id && connection.enabled)) {
      await api(`/api/provider-connections/${encodeURIComponent(id)}/refresh`, { method: "POST" });
      return;
    }
  }
}

export function ProviderRow({ status, connection, busy, grokPress, onGrokDone, onStart, onStartDevice, onSignOut, onCancel, onGone }: {
  status: SignInProviderStatus; connection?: PublicProviderConnection; busy: boolean; grokPress?: number; onGrokDone?: () => void;
  onStart: () => void; onStartDevice?: () => void; onSignOut: () => void | Promise<void>; onCancel: () => void; onGone?: () => void;
}) {
  const { provider } = status;
  const grok = Boolean(useStoreIfAny()) && provider === "supergrok" && status.state !== "waiting";
  const [showPaste, setShowPaste] = useState(false), [code, setCode] = useState(""), [codeError, setCodeError] = useState("");
  useEffect(() => {
    setShowPaste(false); setCode(""); setCodeError("");
    if (status.state !== "waiting" || !status.acceptsCode) return;
    const timer = setTimeout(() => setShowPaste(true), PASTE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [status.state, status.acceptsCode]);
  const submit = async () => {
    const value = code.trim();
    if (!value) return;
    const accepted = await window.muragebox?.modelSignIn?.submitCode(provider, value).catch(() => false);
    if (!accepted) setCodeError(t("modelSignIn.codeRefused"));
  };
  const { pausedUntil, retryAt } = connection?.signIn ?? {};
  const pauseEnds = pausedUntil ?? retryAt;
  const account = status.email ? t("modelSignIn.signedInAs", { email: status.email }) : t("modelSignIn.signedIn");
  return <div className="rounded-lg border border-hairline/40 p-3" data-signin-provider={provider}>
    {/* The card below names the earlier Grok sign-in and holds its one press. */}
    {grok && status.state === "connected" ? null : status.state === "connected" ? <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <p className="break-words text-[13px] text-ink">{t(COPY[provider].button)} · {account}</p>
        {status.plan && <p className="text-[12px] text-ink-secondary">{t("modelSignIn.plan", { plan: status.plan.charAt(0).toUpperCase() + status.plan.slice(1) })}</p>}
      </div>
      <button type="button" className={button} disabled={busy} onClick={() => void onSignOut()}>{t("modelSignIn.signOut")}</button>
    </div> : status.state === "waiting" ? <div className="space-y-2">
      {status.device ? <div className="space-y-1" data-signin-device>
        <p role="status" className="text-[12px] text-ink-secondary">{status.device.renewed ? t("modelSignIn.device.renewed") : t("modelSignIn.device.open")}</p>
        <p className="break-all text-[12px]"><a href={status.device.verificationUrl} target="_blank" rel="noreferrer noopener" className="underline">{status.device.verificationUrl}</a></p>
        <p className="text-[12px] text-ink-secondary">{t("modelSignIn.device.enter")}</p>
        <p className="select-all font-mono text-[20px] tracking-widest text-ink" aria-label={t("modelSignIn.device.codeLabel")}>{status.device.userCode}</p>
      </div> : <p role="status" className="text-[12px] text-ink-secondary">{t("modelSignIn.waiting")}</p>}
      {showPaste && <form className="space-y-2" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <p role="status" className="text-[12px] text-ink-secondary">{t("modelSignIn.pasteHint")}</p>
        <div className="flex flex-wrap gap-2">
          <input value={code} onChange={event => { setCode(event.target.value); setCodeError(""); }} aria-label={t("modelSignIn.pastePlaceholder")} placeholder={t("modelSignIn.pastePlaceholder")} autoComplete="off" spellCheck={false} maxLength={4096} className={`${input} flex-1`} />
          <button type="submit" className={button} disabled={!code.trim()}>{t("modelSignIn.pasteSubmit")}</button>
        </div>
        {codeError && <p role="alert" className="text-[12px] text-danger">{codeError}</p>}
      </form>}
      <button type="button" className={button} onClick={onCancel} autoFocus>{t("modelSignIn.cancel")}</button>
    </div> : <div className="space-y-2">
      {status.state === "needs-sign-in" && <p role="alert" className="text-[12px] text-danger">{t(COPY[provider].ended)}</p>}
      {provider !== "supergrok" && <><button type="button" className={`${button} w-full sm:w-auto`} disabled={busy} onClick={onStart}>{status.state === "needs-sign-in" ? t("modelSignIn.signInAgain") : t(COPY[provider].button)}</button>
      {onStartDevice && <button type="button" className={`${button} ml-0 w-full sm:ml-2 sm:w-auto`} disabled={busy} onClick={onStartDevice}>{t("modelSignIn.device.button")}</button>}</>}
    </div>}
    {grok && <div className={status.state === "connected" ? undefined : "mt-2"}><GrokPlan startOpen={grokPress} onSignedIn={onGrokDone} onGone={onGone} onRemove={onSignOut} /></div>}
    {COPY[provider].note && <p className="mt-2 text-[11px] leading-relaxed text-ink-secondary">{t(COPY[provider].note)}</p>}
    {pauseEnds !== undefined && pauseEnds > Date.now() && status.state === "connected" && <p role="status" className="mt-2 text-[12px] text-warning">
      {pausedUntil === undefined ? sw("picker.status.used") : t("modelSignIn.paused", { time: new Date(pausedUntil).toLocaleString() })}
    </p>}
  </div>;
}

// Keep the sign-in and its consumed press on the page. Only the controls move between account slots.
export default function SubscriptionSignIn({ connections, onChanged, split, startNow, onAvailable, only }: {
  connections: readonly PublicProviderConnection[]; onChanged: () => void; split?: true;
  onAvailable?: (plans: SignInPreset[]) => void;
  startNow?: { plan: SignInPreset; press: number } | null;
  only?: SignInPreset;
}) {
  const bridge = typeof window === "undefined" ? undefined : window.muragebox?.modelSignIn;
  const [providers, setProviders] = useState<SignInProviderStatus[] | null>(null);
  const [busy, setBusy] = useState<SignInPreset | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const mounted = useRef(true);
  const read = async () => {
    if (!bridge) return;
    try { const status = await bridge.status(); if (mounted.current) setProviders(status.providers); }
    catch { if (mounted.current) setMessage({ tone: "error", text: t("modelSignIn.error.unknown") }); }
  };
  useEffect(() => { mounted.current = true; void read(); return () => { mounted.current = false; }; }, [bridge]);
  useEffect(() => { onAvailable?.((providers ?? []).filter(row => row.enabled).map(row => row.provider)); }, [providers, onAvailable]);
  // A sign-in started before this page was opened (or in another window)
  // still finishes in the browser: follow it until it settles.
  const waitingElsewhere = busy === null && Boolean(providers?.some(status => status.state === "waiting"));
  useEffect(() => {
    if (!waitingElsewhere || !bridge) return;
    const before = new Set(providers?.filter(status => status.state === "waiting").map(status => status.provider));
    const timer = setInterval(() => {
      void bridge.status().then(status => {
        if (!mounted.current) return;
        setProviders(status.providers);
        for (const row of status.providers) if (before.has(row.provider) && row.state === "connected") { onChanged(); void refreshAfterSignIn(row.provider, mounted).catch(() => {}).then(() => { if (mounted.current) onChanged(); }); }
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [waitingElsewhere]);
  const begin = useRef<((provider: SignInPreset) => void) | null>(null), begun = useRef(0);
  const [grokPress, setGrokPress] = useState(0);
  useEffect(() => {
    const row = startNow && startNow.press > begun.current ? providers?.find(status => status.enabled && status.provider === startNow.plan) : undefined;
    if (!row || !startNow) return;
    begun.current = startNow.press;
    if (row.provider === "supergrok") setGrokPress(startNow.press);
    else if (row.state !== "waiting" && row.state !== "connected") begin.current?.(row.provider);
  }, [startNow, providers]);
  if (!bridge) return split ? null : <section aria-labelledby="signin-heading" className="rounded-xl border border-hairline/40 p-4">
    <h3 id="signin-heading" className="text-[15px] font-medium text-ink">{t("modelSignIn.heading")}</h3>
    <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("modelSignIn.remote")}</p>
  </section>;
  const visible = (providers ?? []).filter(status => status.enabled && (!only || status.provider === only));
  if (providers && !visible.length) return null;
  const start = async (provider: SignInPreset, device = false) => {
    setBusy(provider); setMessage(null);
    // show "waiting" right away; the promise resolves when the browser finishes
    setProviders(current => current?.map(status => status.provider === provider ? { ...status, state: "waiting", acceptsCode: !device && provider === "supergrok" } : status) ?? current);
    // A code sign-in has to show its code as soon as the vendor hands it over.
    const follow = device ? setInterval(() => { void read(); }, 1500) : undefined;
    try {
      const result = await (device ? bridge.startDevice(provider) : bridge.start(provider));
      if (!mounted.current) return;
      if (result.ok) {
        setMessage({ tone: "ok", text: t("modelSignIn.connected") });
        onChanged();
        await refreshAfterSignIn(provider, mounted).catch(() => {});
        if (mounted.current) onChanged();
      } else if (result.error !== "cancelled") setMessage({ tone: "error", text: errorLine(provider, result.error) });
    } catch { if (mounted.current) setMessage({ tone: "error", text: t("modelSignIn.error.unknown") }); }
    finally { if (follow) clearInterval(follow); if (mounted.current) { setBusy(null); await read(); } }
  };
  begin.current = provider => { void start(provider); };
  const signOut = async (provider: SignInPreset) => {
    setBusy(provider); setMessage(null);
    try {
      const result = await bridge.signOut(provider);
      if (!result.ok) setMessage({ tone: "error", text: "error" in result ? errorLine(provider, result.error) : t("modelSignIn.signOutFailed") });
      onChanged();
    } catch { setMessage({ tone: "error", text: t("modelSignIn.signOutFailed") }); }
    finally { if (mounted.current) { setBusy(null); await read(); } }
  };
  const row = (status: SignInProviderStatus) => <ProviderRow key={status.provider} status={status} grokPress={grokPress} onGrokDone={() => { setGrokPress(0); onChanged(); }} connection={connections.find(connection => connection.id === CONNECTION_ID[status.provider])}
        busy={busy !== null && busy !== status.provider || busy === status.provider && status.state !== "waiting"}
        onStart={() => void start(status.provider)} onStartDevice={() => void start(status.provider, true)} onSignOut={() => signOut(status.provider)}
        onCancel={() => { void bridge.cancel(status.provider); }} onGone={() => { onChanged(); void read(); }} />;
  const notice = message && <p role={message.tone === "error" ? "alert" : "status"} className={`mt-3 text-[12px] ${message.tone === "error" ? "text-danger" : "text-success"}`}>{message.text}</p>;
  if (split) return <><Part id="models.said">{notice}</Part>{visible.map(status => <Part key={status.provider} id={`models.signin.${status.provider}`}>
    <section aria-label={t("modelSignIn.heading")}>{row(status)}</section>
  </Part>)}</>;
  return <section aria-labelledby="signin-heading" className="rounded-xl border border-hairline/40 p-4">
    <h3 id="signin-heading" className="text-[15px] font-medium text-ink">{t("modelSignIn.heading")}</h3>
    <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("modelSignIn.note")}</p>
    <div className="mt-3 space-y-3">{visible.map(row)}</div>
    {notice}
  </section>;
}
