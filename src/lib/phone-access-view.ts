// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What Phone and other devices says at the top (settings-page-2 DESIGN.md section 6): what is true now and, when the
// secure link is not on, why and what to do. The cause is the reason the desktop shell gives
// (electron/companion-remote-access.mjs); "conflict" covers three causes there, told apart by the shell's own sentence.
// A sentence this file does not know is shown as the shell wrote it, never replaced by a guess.
import type { CompanionRemoteAccess } from "@/components/PhoneSetupFlow";
import { sw } from "./settings-words";

export type LinkCause = "unreadable" | "inUse" | "funnel" | "loggedOut" | "noCertificates" | "tooOld" | "missing" | "other";

export const TAILSCALE_SERVE_GUIDE = "https://tailscale.com/kb/1312/serve";

/** Why the secure link is not on, or null while it is on or nothing went wrong. */
export function linkCause(remote: CompanionRemoteAccess): LinkCause | null {
  if (remote.on) return null;
  switch (remote.reason) {
    case "missing": return "missing";
    case "logged-out": return "loggedOut";
    case "no-certificates": return "noCertificates";
    case "unsupported": return "tooOld";
    case "conflict": {
      const said = remote.problem ?? "";
      if (/funnel/i.test(said)) return "funnel";
      if (/could not be read|unknown shape|invalid HTTPS host/i.test(said)) return "unreadable";
      if (/already serving|already has a listener|routes occupy port/i.test(said)) return "inUse";
      return "other";
    }
    default: return remote.problem ? "other" : remote.available === false ? "missing" : null;
  }
}

export function causeWords(cause: LinkCause, remote: CompanionRemoteAccess): { text: string; remedy: string } {
  return {
    text: cause === "other" ? remote.problem ?? sw("settings.phone.cause.other") : sw(`settings.phone.cause.${cause}`),
    remedy: sw(`settings.phone.remedy.${cause}`),
  };
}

export interface PhoneAccessFacts {
  enabled: boolean;
  /** The helper itself failed: its sentence. */
  error?: string | null;
  devices: number;
  /** The browser door has an address. */
  browser: boolean;
  remote: CompanionRemoteAccess;
  /** Pairing really listens on the local network. */
  wifi: boolean;
  /** A hosted address stands on the internet: then nothing is said about the public internet. */
  hosted: boolean;
}

export interface PhoneAccessView {
  tone?: "warn" | "bad";
  title: string;
  text?: string;
  remedy?: string;
  cause: LinkCause | null;
}

export function phoneAccessView(facts: PhoneAccessFacts): PhoneAccessView {
  const { enabled, error, devices, browser, remote, wifi, hosted } = facts;
  if (error) return { tone: "bad", title: sw("settings.phone.state.failed"), text: error, cause: null };
  if (!enabled) return { title: sw("settings.phone.state.off"), text: sw("settings.phone.state.offText"), cause: null };
  const cause = linkCause(remote);
  // With Wi-Fi pairing on the phone app gets in without the secure link, so its absence is said on its own row; it comes to
  // the top only when the person asked for the link.
  if (cause && (!wifi || remote.desired)) {
    return { tone: "warn", title: sw(browser ? "settings.phone.state.browserOnly" : "settings.phone.state.noLink"), ...causeWords(cause, remote), cause };
  }
  const app = remote.on || wifi;
  if (!browser && !app) return { title: sw("settings.phone.state.starting"), cause };
  const how = sw(app && browser ? "settings.phone.state.both" : app ? "settings.phone.state.appOnly" : "settings.phone.state.browserText");
  return {
    title: devices === 0 ? sw("settings.phone.state.onNone") : devices === 1 ? sw("settings.phone.state.onOne") : sw("settings.phone.state.onMany", { count: devices }),
    // A port that Tailscale Funnel holds is open to the internet, and the link's own row says so.
    text: hosted || cause === "funnel" ? how : `${how} ${sw("settings.phone.state.private")}`,
    cause,
  };
}

/** "3 weeks ago" in the page's language. */
export function agoWords(at: number, now: number, locale: string): string {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  const say = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (minutes < 2) return say.format(0, "second");
  if (minutes < 60) return say.format(-minutes, "minute");
  if (minutes < 1_440) return say.format(-Math.floor(minutes / 60), "hour");
  const days = Math.floor(minutes / 1_440);
  if (days < 14) return say.format(-days, "day");
  if (days < 61) return say.format(-Math.floor(days / 7), "week");
  return say.format(-Math.floor(days / 30.44), "month");
}
