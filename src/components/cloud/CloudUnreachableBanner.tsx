// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B3 WP4: the Cloud window's "Your Cloud home isn't reachable". While it shows, every write fails at once (main's proxy
// answers 502 the moment the home does not answer) and NOTHING is queued or replayed when the home comes back: this banner
// says so. It only ever READS reachability from main; it never re-sends anything.
//
// Door v2: after the computer wakes from sleep or the network changes, main reattaches this computer to its home by
// itself. For that short while the banner says "Reconnecting to your Cloud home" instead. Only a refused sign-in
// ("disconnected", the home said this computer was removed) ends it another way: main closes this window and the local
// window shows the Connect panel. A paused account ("suspended") keeps this computer connected and says so.
import { CloudOff, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Band } from "../ui/Band";
import { Button } from "../ui/Button";
import { cloudCopy } from "@/lib/cloud-copy";
import { t } from "@/lib/i18n";
import { checkReachable, isCloudOrigin, type Reachability } from "@/lib/cloud-workspace";
import { api } from "@/state/store";

export const REACHABLE_POLL_MS = 30_000;
export const UNREACHABLE_POLL_MS = 8_000;
/** How long after a wake or a network change a failed answer still reads as "reconnecting". */
export const REATTACH_WINDOW_MS = 60_000;
/** A home can wait 120 seconds for a backup before booting. Include time for it to start answering. */
export const RECONNECT_GRACE_MS = 150_000;
export const REATTACH_POLL_MS = 3_000;
/** A heartbeat that arrives this late means the computer was asleep. */
export const WAKE_HEARTBEAT_MS = 5_000;
export const WAKE_GAP_MS = 30_000;

/** Pure: how long to wait before asking again. */
export const nextReachabilityCheckMs = (reachable: boolean, reattaching = false) => (reachable ? REACHABLE_POLL_MS : reattaching ? REATTACH_POLL_MS : UNREACHABLE_POLL_MS);

export type BannerState = { kind: "ok" } | { kind: "waiting" } | { kind: "reconnecting" } | { kind: "unreachable"; message?: string; pointer?: boolean } | { kind: "disconnected" } | { kind: "suspended"; message: string } | { kind: "readOnly"; message: string };

// Only transport failures and the client's startup/proxy status codes receive grace. A reported refusal stays visible.
const canReconnect = (answer: Reachability) => !answer.ok && (answer.code === "unreachable" || answer.code === undefined);

/** Pure: what the banner shows for main's answer, given until when a reattach is under way. */
export function bannerState(answer: Reachability, reattachingUntil: number, now: number, waiting = false): BannerState {
  // The home answers: the only thing left to say is that some activity updates are waiting to be saved (the home's opsAlertsWaiting above 0).
  if (answer.ok) return waiting ? { kind: "waiting" } : { kind: "ok" };
  if (answer.code === "disconnected") return { kind: "disconnected" };
  // The account is paused: this computer stays connected and comes back by itself.
  if (answer.code === "suspended") return { kind: "suspended", message: answer.message };
  // A full-disk (read-only) home refused the sign-in: its own disk words, alone (MAIN-RULING 2026-12-06T21:44:54Z). It answers, so not "isn't reachable".
  if (answer.code === "home-read-only") return { kind: "readOnly", message: answer.message };
  if (canReconnect(answer) && now < reattachingUntil) return { kind: "reconnecting" };
  // Only a home that did not answer gets the pointer to My Cloud; an answered refusal keeps its own words.
  return { kind: "unreachable", message: answer.message, pointer: canReconnect(answer) };
}

/** Pure: a heartbeat this late means the computer slept in between. */
export const wokeFromSleep = (lastBeat: number, now: number) => now - lastBeat > WAKE_GAP_MS;

export function CloudUnreachableBannerView({ message, pointer = false, onRetry }: { message?: string; pointer?: boolean; onRetry?: () => void }) {
  const reason = message && message !== cloudCopy.homeUnreachable ? message : "";
  return <Band priority="cloud" tone="warn" icon={CloudOff} title={cloudCopy.homeUnreachable + "."}
    text={[cloudCopy.homeUnreachableDetail, reason, pointer && cloudCopy.myCloudPointer].filter(Boolean).join(" ")}
    action={onRetry && <Button onClick={onRetry}>{t("gatewayBusy.tryAgain")}</Button>} />;
}

export function CloudReconnectingBannerView({ text, spinner = true, onRetry }: { text?: string; spinner?: boolean; onRetry?: () => void }) {
  return <Band priority="cloud" tone="warn" icon={spinner ? Loader2 : CloudOff} spin={spinner}
    title={text ?? cloudCopy.reconnecting} text={!text && t("ux.face-g6c.band.cloud.works")}
    action={onRetry && <Button onClick={onRetry}>{t("gatewayBusy.tryAgain")}</Button>} />;
}

/** Renders nothing outside a Cloud window, and nothing while the home answers. */
export function CloudUnreachableBanner() {
  const [state, setState] = useState<BannerState>({ kind: "ok" });
  const cloud = isCloudOrigin();
  const retry = useRef<() => void>(undefined);
  useEffect(() => {
    if (!cloud) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    // Opening the desktop while the home boots gets the same bounded grace as losing a working home.
    let reattachingUntil = performance.now() + RECONNECT_GRACE_MS;
    let wasReachable = false;
    let checking = false;
    let lastAnswer: Reachability = { ok: true };
    let waiting = false;
    let healthMisses = 0;
    let healthPending = false;
    const showAnswer = () => {
      const next = bannerState(lastAnswer, reattachingUntil, performance.now(), waiting);
      setState(next);
      return next;
    };
    const refreshHealth = async () => {
      if (healthPending) return;
      healthPending = true;
      try {
        const health = await api("/api/health");
        if (stopped) return;
        waiting = typeof health?.opsAlertsWaiting === "number" && health.opsAlertsWaiting > 0;
        healthMisses = 0;
      } catch {
        if (stopped) return;
        healthMisses += 1;
        if (healthMisses > 1) waiting = false;
      } finally {
        healthPending = false;
      }
      if (!stopped) showAnswer();
    };
    const tick = async () => {
      if (checking) return;
      checking = true;
      const answer = await checkReachable();
      checking = false;
      if (stopped) return;
      if (answer.ok || !canReconnect(answer)) reattachingUntil = 0;
      else if (wasReachable) reattachingUntil = performance.now() + RECONNECT_GRACE_MS;
      wasReachable = answer.ok;
      lastAnswer = answer;
      const next = showAnswer();
      if (expiry !== undefined) clearTimeout(expiry);
      // Expire independently of polling: even a slow or hanging check cannot hide an outage past the deadline.
      if (next.kind === "reconnecting") expiry = setTimeout(showAnswer, reattachingUntil - performance.now());
      if (next.kind === "disconnected") return; // main closes this window and shows the Connect panel
      timer = setTimeout(() => void tick(), nextReachabilityCheckMs(answer.ok, next.kind === "reconnecting"));
      if (answer.ok) void refreshHealth();
    };
    // After a wake or a network change: say "Reconnecting" and ask at once, so main reattaches this computer without a click.
    const reattach = () => {
      // Keep the existing 60-second wake path. Repeated network events during an outage cannot renew its grace.
      if (wasReachable) {
        reattachingUntil = performance.now() + REATTACH_WINDOW_MS;
        wasReachable = false;
      }
      showAnswer();
      if (timer !== undefined) clearTimeout(timer);
      void tick();
    };
    retry.current = () => {
      if (timer !== undefined) clearTimeout(timer);
      void tick();
    };
    void tick();
    let lastBeat = Date.now();
    const heartbeat = setInterval(() => {
      const now = Date.now();
      if (wokeFromSleep(lastBeat, now)) reattach();
      lastBeat = now;
    }, WAKE_HEARTBEAT_MS);
    window.addEventListener("online", reattach);
    window.addEventListener("offline", reattach);
    return () => {
      retry.current = undefined;
      stopped = true; if (timer !== undefined) clearTimeout(timer); if (expiry !== undefined) clearTimeout(expiry); clearInterval(heartbeat);
      window.removeEventListener("online", reattach); window.removeEventListener("offline", reattach);
    };
  }, [cloud]);
  if (!cloud || state.kind === "ok") return null;
  if (state.kind === "waiting") return <CloudReconnectingBannerView text={t("cloud.eventsWaiting")} spinner={false} />;
  if (state.kind === "reconnecting") return <CloudReconnectingBannerView onRetry={retry.current} />;
  if (state.kind === "disconnected") return <CloudReconnectingBannerView text={cloudCopy.disconnected} />;
  if (state.kind === "suspended") return <CloudReconnectingBannerView text={state.message} />;
  if (state.kind === "readOnly") return <CloudReconnectingBannerView text={state.message} spinner={false} />;
  return <CloudUnreachableBannerView message={state.message} pointer={state.pointer} onRetry={retry.current} />;
}
