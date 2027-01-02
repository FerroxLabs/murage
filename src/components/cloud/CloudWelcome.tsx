// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { z } from "zod";
import { CircleCheck, Cloud, Moon, Power, ShieldCheck, Smartphone } from "lucide-react";
import { languageCode, subscribeLocale, t } from "@/lib/i18n";
import type { CloudHomeBridge } from "@/lib/cloud-workspace";
import en from "@/locales/lazy/cloud/en.json";
import de from "@/locales/lazy/cloud/de.json";
import es from "@/locales/lazy/cloud/es.json";
import fr from "@/locales/lazy/cloud/fr.json";
import hi from "@/locales/lazy/cloud/hi.json";
import ja from "@/locales/lazy/cloud/ja.json";
import pt from "@/locales/lazy/cloud/pt-br.json";
import zh from "@/locales/lazy/cloud/zh.json";

const address = z.email().max(254);
const packs: Record<string, typeof en> = { en, de, es, fr, hi, ja, pt, "pt-br": pt, zh };
const benefits = [
  [Power, "cloudConnect.empty.alwaysOn"],
  [Moon, "cloudConnect.empty.whileOff"],
  [Smartphone, "cloudConnect.empty.phone"],
  [ShieldCheck, "cloudConnect.empty.private"],
] as const;
const card = "flex min-h-64 min-w-0 flex-col rounded-2xl bg-card px-6 pt-[22px] pb-6 ring-1 ring-inset ring-hairline/50";
const button = "min-h-10 rounded-[10px] px-4 py-2 text-sm font-semibold disabled:opacity-50";
const heading = "mt-1 text-lg leading-6 font-[650]";
const description = "mt-1.5 text-sm leading-[21px] text-ink-secondary";

type Props = {
  disabled: boolean;
  onConnect(): void;
  joinWaitlist: CloudHomeBridge["joinWaitlist"];
  children: ReactNode;
};

export function CloudWelcome({ disabled, onConnect, joinWaitlist, children }: Props) {
  const copy = packs[useSyncExternalStore(subscribeLocale, languageCode, languageCode)] ?? en;
  const input = useRef<HTMLInputElement>(null);
  const sending = useRef(false);
  const [state, setState] = useState<"idle" | "pending" | "invalid" | "limit" | "error">("idle");
  const [joined, setJoined] = useState("");
  const pending = state === "pending";
  const error = state === "invalid" || state === "limit" || state === "error" ? copy[state] : "";

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || sending.current || !input.current) return;
    const email = input.current.value.trim();
    if (!address.safeParse(email).success) {
      setState("invalid");
      input.current.focus();
      return;
    }
    sending.current = true;
    setState("pending");
    try {
      const result = await joinWaitlist(email);
      if (result === "joined") {
        setJoined(email);
        setState("idle");
      } else setState(result === "rate-limited" ? "limit" : result === "invalid" ? "invalid" : "error");
    } catch {
      setState("error");
    } finally {
      sending.current = false;
    }
  }

  return (
    <div data-cloud-empty="" className="flex flex-col items-center pb-7 text-ink">
      <div className="grid size-14 place-items-center rounded-2xl bg-ink/[0.06] text-ink-secondary ring-1 ring-inset ring-hairline/30">
        <Cloud size={28} aria-hidden="true" />
      </div>
      <h1 className="mt-[18px] text-center text-[28px] leading-[34px] font-[650] tracking-[-0.015em]">{t("cloudConnect.empty.title")}</h1>
      <p className="mt-1.5 text-center text-[15px] text-ink-secondary">{t("cloudConnect.notConnected")} {copy.pick}</p>
      <ul className="mt-7 grid w-full gap-x-8 gap-y-3.5 rounded-2xl bg-ink/[0.06] px-6 py-5 text-[14.5px] leading-[21px] min-[960px]:grid-cols-2">
        {benefits.map(([Icon, key]) => (
          <li key={key} className="flex items-start gap-3">
            <Icon size={17} aria-hidden="true" className="mt-0.5 shrink-0 text-accent-text" />
            <span>{t(key)}</span>
          </li>
        ))}
      </ul>
      <div className="mt-5 grid w-full grid-cols-1 gap-5 min-[960px]:grid-cols-2">
        <section className={card} aria-labelledby="cloud-connect-title">
          <span className="text-[12.5px] font-semibold text-ink-secondary">{copy.have}</span>
          <h2 id="cloud-connect-title" className={heading}>{copy.connect}</h2>
          <p className={description}>{copy.signIn}</p>
          {children}
          <div className="mt-auto pt-[18px]">
            <button type="button" className={`${button} w-full bg-ink/[0.06] ring-1 ring-inset ring-hairline/50 hover:bg-ink/10`} disabled={disabled} onClick={onConnect}>{copy.connect}</button>
          </div>
        </section>
        <section className={card} aria-labelledby="cloud-list-title">
          <span className="mb-2 self-start rounded-full bg-ink/10 px-2.5 py-0.5 text-xs font-semibold text-ink-secondary">{copy.badge}</span>
          <h2 id="cloud-list-title" className={heading}>{joined ? copy.joined : copy.join}</h2>
          <p className={description}>{joined ? copy.closed : `${copy.closed} ${copy.description}`}</p>
          <div role="status" aria-atomic="true" className={joined ? "mt-auto flex gap-2.5 rounded-xl bg-success-soft px-3.5 py-3 text-sm" : "sr-only"}>
            {joined ? <><CircleCheck size={17} aria-hidden="true" className="mt-0.5 shrink-0 text-success" /><span className="wrap-anywhere">{copy.confirmed.replace("{email}", () => joined)}</span></> : pending ? copy.joining : ""}
          </div>
          {joined ? <p className="mt-3 text-[13px] text-ink-secondary">{copy.leave}</p> : (
            <form noValidate onSubmit={submit} className="mt-auto flex flex-col gap-1.5 pt-3 text-[12.5px] text-ink-secondary">
              <p id="cloud-consent">{copy.consent}</p>
              <p id="cloud-privacy">{copy.privacy}</p>
              <label className="mt-1 font-medium" htmlFor="cloud-email">{copy.email}</label>
              <div className="flex flex-wrap gap-2">
                <input ref={input} id="cloud-email" type="email" autoComplete="email" required readOnly={pending}
                  className="h-10 min-w-0 flex-[1_1_150px] rounded-[10px] bg-inset px-3 text-sm text-ink ring-1 ring-inset ring-hairline focus:ring-2 focus:ring-accent-border"
                  aria-invalid={state === "invalid"} aria-describedby={error ? "cloud-consent cloud-privacy cloud-list-error" : "cloud-consent cloud-privacy"}
                  onInput={() => { if (error) setState("idle"); }} placeholder="you@example.com" />
                <button type="submit" data-kind="primary" disabled={disabled || pending} className={`${button} grow bg-accent text-accent-ink hover:brightness-110`}>{pending ? copy.joining : copy.join}</button>
              </div>
              {error && <p id="cloud-list-error" role="alert" className="text-danger">{error}</p>}
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
