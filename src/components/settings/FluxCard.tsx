// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Brain, Check, ExternalLink, Gauge, Globe, Megaphone, Mic, Receipt, X, Zap } from "lucide-react";
import { FLUX_INVITE_DISMISSED_KEY } from "@/lib/flux-invite";
import { languageCode, localeCode, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { savedLimit } from "@/lib/spend-meter";
import { api, useStore } from "@/state/store";
import type { FluxConnectionStatus, FluxLimitReading } from "../../../shared/flux-connection";
import FluxWordmark from "../FluxWordmark";
import gmail from "@/assets/brand/gmail.svg";
import calendar from "@/assets/brand/google-calendar.png";
import poster from "@/assets/flux-launch.webp";
import { Button, IconButton } from "../ui/Button";
import en from "@/locales/lazy/flux-settings/en.json";
import de from "@/locales/lazy/flux-settings/de.json";
import es from "@/locales/lazy/flux-settings/es.json";
import fr from "@/locales/lazy/flux-settings/fr.json";
import hi from "@/locales/lazy/flux-settings/hi.json";
import ja from "@/locales/lazy/flux-settings/ja.json";
import pt from "@/locales/lazy/flux-settings/pt-br.json";
import zh from "@/locales/lazy/flux-settings/zh.json";

const packs: Record<string, typeof en> = { en, de, es, fr, hi, ja, pt, "pt-br": pt, zh };
export const fluxWords = () => packs[languageCode()] ?? en;

function useOpenFlux() {
  const { dispatch } = useStore();
  return () => dispatch({ type: "toggleAppSettings", open: true, section: "models" });
}

export function FluxPointer() {
  const open = useOpenFlux();
  const words = fluxWords();
  return <div data-flux-pointer="" className="flex flex-wrap items-center gap-3 rounded-xl bg-card p-4 text-sm text-ink-secondary">
    <FluxWordmark height={16} />
    <span className="min-w-0 flex-1 basis-52"><strong className="text-ink">{words.pointer}</strong> {words.adds}</span>
    <Button aria-label={sw("settings.models.openName", { name: "Flux Router" })} onClick={open}>{sw("settings.models.open")}</Button>
  </div>;
}

const features = [[Mic, "dictation"], [Megaphone, "speech"], [Globe, "web"], [Receipt, "bill"], [Gauge, "limit"]] as const;

function FluxExamples({ overview }: { overview: boolean }) {
  const words = fluxWords();
  const bubble = "rounded-[10px] rounded-es-[3px] bg-card px-2 py-1 text-ink inset-ring inset-ring-hairline/30";
  const line = "flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-ink-secondary";
  const moments = [
    ["models", <div className="flex flex-col gap-1.5">
      {([[words.sort, words.fast, Zap], [words.contract, words.strong, Brain]] as const).map(([question, answer, Icon]) =>
        <div key={question} className={line}>
          <span className={bubble}>{question}</span>
          <span className="inline-flex items-center gap-1.5"><ArrowRight size={13} aria-hidden />
            <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${Icon === Zap ? "bg-card text-ink" : "bg-accent-soft text-accent-text"}`}>
              <Icon size={12} aria-hidden />{answer}
            </span>
          </span>
        </div>)}
    </div>],
    ["apps", <div className="flex flex-col gap-1.5">
      {([["gmail", <img width={22} height={22} src={gmail} alt="" className="rounded-md bg-white p-1" />, words.mail],
        ["calendar", <img width={22} height={22} src={calendar} alt="" className="rounded-md bg-white p-1" />, words.booked]] as const).map(([id, icon, action]) =>
        <div key={id} className={line}>
          {icon}
          <span className="min-w-0 text-ink">{action}</span><Check size={13} aria-hidden />
        </div>)}
    </div>],
    ["pictures", <div className="flex items-center justify-center gap-2 text-[13px] leading-5">
      <span className={bubble}>{words.poster}</span><ArrowRight size={13} className="shrink-0" aria-hidden />
      <img src={poster} width={44} height={56} className="shrink-0 rounded-md" alt="" />
    </div>],
  ] as const;
  return <div className={`grid min-w-0 gap-2 ${overview ? "" : "min-[901px]:grid-cols-3"}`}>
    {moments.map(([name, example]) => <div key={name} className={`grid min-w-0 gap-2 rounded-xl bg-control p-3 ${overview ? "items-center min-[901px]:grid-cols-[150px_minmax(0,1fr)]" : "content-start min-[901px]:grid-rows-[minmax(104px,auto)_auto]"}`}>
      <div className="grid min-w-0 items-center">{example}</div>
      <div className={overview ? "order-first" : ""}>
        <strong className="block text-[13px] leading-5 font-semibold">{words[name]}</strong>
        {!overview && <span className="block text-[13px] leading-[18px] text-ink-secondary">{words[`${name}Detail`]}</span>}
      </div>
    </div>)}
  </div>;
}

export function FluxOffer({ overview, busy, waiting, signin, cancel, paste, failure, alternative }: {
  overview: boolean; busy: boolean; waiting: boolean; signin?: () => void; cancel?: () => void; paste: () => void; failure: string; alternative?: ReactNode;
}) {
  const words = fluxWords();
  const open = useOpenFlux();
  const [hidden, setHidden] = useState(() => {
    try { return overview && localStorage.getItem(FLUX_INVITE_DISMISSED_KEY) === "1" ? "saved" : false; }
    catch { return "saved"; }
  });
  const [error, setError] = useState(false);
  const focus = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (restoreFocus.current) focus.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
    restoreFocus.current = false;
  }, [hidden]);
  const change = (hide: boolean) => {
    try {
      if (hide) localStorage.setItem(FLUX_INVITE_DISMISSED_KEY, "1");
      else localStorage.removeItem(FLUX_INVITE_DISMISSED_KEY);
      setHidden(hide ? "undo" : false);
      setError(false);
      restoreFocus.current = true;
    } catch { setError(true); }
  };
  const choices = alternative && <div className="flex flex-wrap gap-2">
    {signin && <Button onClick={signin} disabled={busy}>{t("jobConnect.calGo")}</Button>}
    {alternative}
  </div>;
  if (hidden === "saved") return choices;
  if (hidden) return <div ref={focus} className="flex flex-wrap items-center gap-3 text-sm text-ink">
    <span role="status">{words.hidden}</span>
    <Button onClick={() => change(false)}>{t("outcome.undo")}</Button>
    {error && <span role="alert">{words.storage}</span>}
    {choices}
  </div>;
  return <section aria-labelledby="flux-offer-title" data-flux-card="" className="flex min-w-0 flex-col gap-4 rounded-2xl border border-accent/40 bg-card px-5 pt-4 pb-5 text-ink [overflow-wrap:anywhere] max-[900px]:px-4 max-[900px]:pt-3.5 max-[900px]:pb-4">
    <div className="flex min-h-8 items-center justify-between gap-2">
      <FluxWordmark height={24} />
      {overview && <IconButton icon={X} name={words.hide} disabled={busy} onClick={() => change(true)} />}
    </div>
    <div className={`grid gap-6 ${overview ? "min-[1241px]:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]" : ""}`}>
      <div>
        <h2 id="flux-offer-title" className="text-[22px] leading-7 font-semibold tracking-[-.01em] text-balance max-[900px]:text-[20px] max-[900px]:leading-[26px]">{words.title}</h2>
        <p className="mt-2 max-w-[52ch] text-sm leading-5">{words.intro}</p>
        <div ref={focus} className={alternative ? "mt-4 grid w-fit max-w-full gap-2" : "mt-4 flex flex-wrap items-center gap-2"}>
          {signin && <Button kind="primary" icon={ExternalLink} className="h-10 px-4 text-sm" disabled={busy} onClick={signin}>
            {waiting ? sw("picker.connect.working") : sw("settings.models.connectName", { name: "Flux Router" })}
          </Button>}
          {waiting && <Button onClick={cancel}>{t("modelSignIn.cancel")}</Button>}
          {alternative}
          <Button kind={signin ? "secondary" : "primary"} className={alternative ? "justify-self-start" : "h-10 px-4 text-sm"} disabled={busy} onClick={paste}>{words.paste}</Button>
        </div>
        <div className="mt-3 max-w-[56ch] space-y-1 text-xs leading-4 text-ink-secondary">
          <p>{words.cost}</p>
          {!alternative && <p>{words.only}</p>}
        </div>
        {error && <span role="alert">{words.storage}</span>}
        {failure && <p role="alert" className="mt-2 text-sm text-danger">{failure}</p>}
      </div>
      <FluxExamples overview={overview} />
    </div>
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-hairline/50 pt-3 text-xs leading-4 text-ink-secondary">
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
        <strong className="font-semibold text-ink">{words.also}</strong>
        <ul className="contents">{features.map(([Icon, name]) =>
          <li key={name} className="inline-flex items-center gap-1"><Icon size={14} aria-hidden />{words[name]}</li>)}</ul>
      </div>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
        <strong className="rounded-full border border-hairline px-2 text-[11px] font-semibold">{words.soon}</strong>
        {[words.memory, words.email, words.voice, words.computer].map(name => <span key={name}>{name}</span>)}
      </div>
      {overview && <button type="button" className="text-[13px] text-ink underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-focus min-[901px]:ms-auto" onClick={open}>{words.more}</button>}
    </div>
  </section>;
}

const usd = (n: number, digits = 0) => new Intl.NumberFormat(localeCode(), {
  style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: digits,
}).format(n);

function limitDetails(reading: FluxLimitReading | undefined, words: typeof en) {
  if (!reading) return { status: sw("settings.models.checking") };
  if (reading.state !== "ok") return { status: reading.state === "unknown" ? words.failed : words[reading.state] };
  const { maxBudget, spend, validUntil } = reading;
  if (!Number.isFinite(validUntil)) return { status: words.failed };
  if (Date.now() >= validUntil) return { status: words.old };
  if (maxBudget === null || maxBudget === 0) return { status: words.connected };
  if (!Number.isFinite(maxBudget) || maxBudget < 0 || spend === null || !Number.isFinite(spend) || spend < 0) return { status: words.failed };
  const line = words.left.replace("{left}", usd(Math.max(0, maxBudget - spend), 2)).replace("{limit}", usd(maxBudget));
  return { status: words.connected, limit: { line, spend, maxBudget } };
}

export function FluxStatus({ revision, actions, accountLink, compact = false }: { revision: string; actions?: ReactNode; accountLink?: ReactNode; compact?: boolean }) {
  const { state, dispatch } = useStore();
  const keyState = state.config?.flux?.keyState;
  const [reading, setReading] = useState<FluxLimitReading>();
  useEffect(() => {
    let request = 0;
    const read = async () => {
      const current = ++request;
      let next: FluxLimitReading | undefined;
      try {
        const status: FluxConnectionStatus = await api("/api/flux-connection?limit=1");
        if (status.configured && !status.conflict && status.revision === revision) next = status.reading;
      } catch { /* a failed read replaces any previous figures */ }
      if (current === request) setReading(next ?? { state: "unknown" });
    };
    void read();
    window.addEventListener("focus", read);
    window.addEventListener("murage:provider-connections-changed", read);
    return () => {
      request++;
      window.removeEventListener("focus", read);
      window.removeEventListener("murage:provider-connections-changed", read);
    };
  }, [revision, keyState]);
  useEffect(() => {
    if (reading?.state !== "ok") return;
    const delay = reading.validUntil - Date.now();
    if (!(delay > 0)) return;
    const timer = setTimeout(() => setReading({ state: "old" }), delay);
    return () => clearTimeout(timer);
  }, [reading]);
  const words = fluxWords();
  const { status, limit } = limitDetails(reading, words);
  if (compact) return <div data-flux-card="" className="min-w-0 space-y-0.5">
    {limit ? <>
      <p className="text-ink [font:var(--lk-t-strong)]">{words.keyBudget}</p>
      <p>{limit.line}</p>
      <progress className="block h-1.5 w-full accent-ink-secondary" aria-label={words.keyBudget} value={limit.spend} max={limit.maxBudget} />
      <p className="text-[12px] text-ink-secondary">{words.keyBudgetSource}</p>
      <p className="text-[12px] text-ink-secondary">{words.pays}</p>
    </> : <p>{status}</p>}
  </div>;
  const spend = actions ? state.config?.spend : undefined;
  const murageLimit = savedLimit(spend?.monthlyLimitUsd);
  return <div data-flux-card="" className={`grid min-w-0 gap-3 text-ink [overflow-wrap:anywhere] ${limit || spend ? "min-[901px]:grid-cols-2" : ""}`}>
    <div className={`${actions ? "lk-card" : "rounded-2xl bg-card"} min-w-0 border border-accent/40 px-5 py-4`}>
      <FluxWordmark height={18} />
      <div role="status">
        <p className="mt-2 text-[22px] leading-7 font-semibold">{status}</p>
        {limit && <p className="mt-1 text-[13px] text-ink-secondary">{words.pays}</p>}
      </div>
      {actions}
      {!limit && accountLink && <div className="mt-2">{accountLink}</div>}
    </div>
    {(limit || spend) && <div className={`${actions ? "lk-card" : "rounded-2xl bg-card"} min-w-0 divide-y divide-hairline/50`}>
      {limit && <section aria-label={actions ? words.keyBudget : words.month} className="px-5 py-4">
        <strong className="text-[13px] font-semibold">{actions ? words.keyBudget : words.month}</strong>
        <p role="status" className="mt-2 text-[15px] leading-[22px] font-semibold">{limit.line}</p>
        <progress className={`mt-3 h-1.5 w-full ${actions ? "[&::-moz-progress-bar]:bg-ink-secondary! [&::-webkit-progress-value]:bg-ink-secondary!" : "accent-accent"}`} aria-label={actions ? words.keyBudget : words.month} value={limit.spend} max={limit.maxBudget} />
        {actions && <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[13px] text-ink-secondary">
          <p>{words.keyBudgetSource}</p>
          {accountLink}
        </div>}
      </section>}
      {spend && <section aria-label={words.murageLimit} className="flex flex-wrap items-center justify-between gap-2 px-5 py-4">
        <div>
          <strong className="text-[13px] font-semibold">{words.murageLimit}</strong>
          <p className="text-[15px] font-semibold">{murageLimit === null ? words.noMurageLimit : usd(murageLimit)}</p>
        </div>
        <Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage", anchor: "spend-limit-heading" })}>{words.changeLimit}</Button>
      </section>}
    </div>}
  </div>;
}
