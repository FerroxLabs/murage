// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Cloud home door. Wraps the app on a Cloud home (the server tells the page it is one with a murage-home-id meta tag):
// a browser that holds this home's device key signs in with it; "/enter#t=" spends a one-time link made for that key; a browser
// with no sign-in goes back to murage.ai, which mints a link for its key. No sign-in form exists, so there is nothing here to type a password into.
import { ErrorCard } from "../ui/ErrorCard";
import { CloudOff } from "lucide-react";
import { t } from "@/lib/i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { StorageBlocked, StorageRefused, bindOf, bounceUrl, doorCopy, enterWithTicket, ensureDevice, homeMeta, onBackRestore, refreshRefusedIdle, refreshSession, reportDoorProblem, ticketFromHash, type EnterResult, type StoredDevice } from "@/lib/cloud-door";

export type DoorState = { kind: "working"; text: string } | { kind: "app" } | { kind: "message"; text: string } | { kind: "openFromSite"; button: boolean }
  /** Another tab of this home holds the key store; "Try again" runs the door once more. */
  | { kind: "blocked" };

const ENTER_TEXT: Record<Exclude<EnterResult, "signed-in" | { readOnly: string }>, string> = {
  expired: doorCopy.expired, "too-many": doorCopy.tooManyBrowsers, "too-many-tries": doorCopy.tooManyTries, hold: doorCopy.computerConnected, idle: doorCopy.idle, failed: doorCopy.badLink,
};
// A site origin the bounce would accept, judged without a key (the key's hash is only known after ensureDevice).
const PLACEHOLDER_BIND = "0".repeat(64);

/** What the door reads and does. The component passes the real page and the real cloud-door functions; tests pass fakes. */
export interface DoorEnv {
  meta: { homeId: string | null; siteOrigin: string | null };
  pathname: string;
  hash: string;
  replaceHistory(path: string): void;
  /** Leaves the page for the site (location.replace). */
  bounce(url: string): void;
  enterWithTicket(ticket: string): Promise<EnterResult>;
  ensureDevice(): Promise<Pick<StoredDevice, "deviceId" | "publicKey">>;
  bindOf(device: Pick<StoredDevice, "publicKey">): Promise<string>;
  refreshSession(): Promise<boolean | { readOnly: string }>;
  /** True when the last refreshSession was refused as idle: the bounce then asks the site for the emailed code step. */
  refreshRefusedIdle?(): boolean;
  report: typeof reportDoorProblem;
}

/**
 * One pass of the door. Returns the screen to show, or null after it bounced to the site.
 * Only "/enter" (the path every Open Murage press uses) ever leaves the origin by itself; any other path offers the way back.
 */
export async function runDoor(env: DoorEnv): Promise<DoorState | null> {
  try { return await runDoorSteps(env); } catch (error) {
    const storage = storageState(error);
    if (storage) return storage;
    throw error;
  }
}
/** The screen for a key store that would not open or answer (already reported by cloud-door), or null for any other error. */
function storageState(error: unknown): DoorState | null {
  if (error instanceof StorageBlocked) return { kind: "blocked" };
  if (error instanceof StorageRefused) return { kind: "message", text: doorCopy.storage };
  return null;
}
async function runDoorSteps(env: DoorEnv): Promise<DoorState | null> {
  // A key store that does not open is the storage screen (rethrown to runDoor), not a failed refresh.
  const refreshed = () => env.refreshSession().catch((error: unknown) => { if (error instanceof StorageRefused) throw error; env.report("refresh", error); return false; });
  if (env.pathname === "/enter") {
    const ticket = ticketFromHash(env.hash);
    const hadFragment = env.hash.length > 0;
    // The ticket leaves the address bar before anything else happens.
    env.replaceHistory("/enter");
    if (ticket) {
      let result: EnterResult;
      try { result = await env.enterWithTicket(ticket); } catch (error) {
        const storage = storageState(error);
        if (storage) return storage;
        env.report("unexpected", error); result = "failed";
      }
      if (result === "signed-in") { env.replaceHistory("/"); return { kind: "app" }; }
      return { kind: "message", text: typeof result === "object" ? result.readOnly : ENTER_TEXT[result] };
    }
    if (hadFragment) { env.report("no_ticket"); return { kind: "message", text: doorCopy.badLink }; }
    let device;
    try { device = await env.ensureDevice(); } catch (error) {
      const storage = storageState(error);
      if (storage) return storage;
      env.report("unexpected", error); return { kind: "message", text: doorCopy.badLink };
    }
    if (device.deviceId) {
      const signedIn = await refreshed();
      if (signedIn === true) return { kind: "app" };
      // A read-only home refuses every sign-in write in its own words; a link from the site would be refused the same way.
      if (signedIn) return { kind: "message", text: signedIn.readOnly };
    }
    // Canonical (d) D1: an idle device never leaves on its own, even on /enter (a tab the browser restores on day 31): it shows
    // the one button back, and the emailed-code page opens only from that press.
    if (device.deviceId && env.refreshRefusedIdle?.() === true) return { kind: "openFromSite", button: bounceUrl(env.meta.siteOrigin, env.meta.homeId, PLACEHOLDER_BIND) !== null };
    const target = bounceUrl(env.meta.siteOrigin, env.meta.homeId, await env.bindOf(device));
    if (!target) { env.report("bounce"); return { kind: "openFromSite", button: false }; }
    env.bounce(target);
    return null;
  }
  // Any other path: never leave the origin on our own; a browser without a sign-in is offered the way back.
  const signedIn = await refreshed();
  if (signedIn === true) return { kind: "app" };
  if (signedIn) return { kind: "message", text: signedIn.readOnly };
  return { kind: "openFromSite", button: bounceUrl(env.meta.siteOrigin, env.meta.homeId, PLACEHOLDER_BIND) !== null };
}

/** The door's own screen (everything but the app). */
/** `going`: the Go press is being handled (the button is off, aria-busy, and says so); `goFailed`: it failed, one plain line under it. */
export function CloudDoorView({ state, onGo, onRetry, slow = false, going = false, goFailed = false }: { state: Exclude<DoorState, { kind: "app" }>; onGo(): void; onRetry?(): void; slow?: boolean; going?: boolean; goFailed?: boolean }) {
  const text = state.kind === "openFromSite" ? doorCopy.openFromSite : state.kind === "blocked" ? doorCopy.tabOpen : state.text;
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-[488px] flex-col items-center justify-center gap-4 p-6 text-center text-ink" aria-live="polite" data-murage-door={state.kind === "openFromSite" ? "continue" : state.kind}>
      {state.kind === "blocked" ? <div className="text-left">
        <ErrorCard tone="warn" icon={CloudOff} title={t("ux.face-g6c.err.page.title")} text={text}
          action={<button type="button" className="lk-btn" onClick={onRetry}>{doorCopy.tryAgain}</button>} />
      </div> : <h1 className="text-[22px] font-semibold leading-7">{text}</h1>}
      {state.kind === "working" && slow ? <p className="text-[13.5px] text-ink-secondary">{doorCopy.stillOpening}</p> : null}
      {state.kind === "openFromSite" && state.button && <>
        <button type="button" className="lk-btn" data-kind="primary" disabled={going} aria-busy={going || undefined} onClick={onGo}>{going ? doorCopy.goBusy : doorCopy.goButton}</button>
        {goFailed && !going && <div className="text-left"><ErrorCard tone="warn" icon={CloudOff} title={t("ux.face-g6c.err.page.title")} text={<p role="alert">{doorCopy.goFailed}</p>} /></div>}
      </>}
    </main>
  );
}

/** How long the opening screen waits before it says it is still working. */
export const STILL_OPENING_MS = 8000;

/** True once the door has been in the working state for STILL_OPENING_MS. The timer restarts on each new working state and is cleared on leaving it and on unmount. */
export function useStillOpening(working: boolean, attempt: number): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!working) return undefined;
    const timer = setTimeout(() => setSlow(true), STILL_OPENING_MS);
    return () => { clearTimeout(timer); };
  }, [working, attempt]);
  return slow;
}

/** After a Go press left for the site, how long the button stays at Opening... while this page is still here. A navigation the browser
 *  cancelled (Stop, Esc, a 204 answer) leaves the page as it was; the button then comes back (homedoor1r Medium 1). */
export const GO_REARM_MS = 10_000;

export function CloudDoor({ children }: { children: ReactNode }) {
  const meta = homeMeta(document);
  const [state, setState] = useState<DoorState>({ kind: "working", text: doorCopy.opening });
  // Bumped by "Try again": the door runs once more from the start.
  const [attempt, setAttempt] = useState(0);
  const pressing = useRef(false);
  const [go, setGo] = useState<"idle" | "going" | "failed">("idle");
  useEffect(() => {
    // A stable mark that the bundle loaded and React mounted; the home's own render check keys on it.
    document.documentElement.dataset.murageMounted = "1";
    let alive = true;
    const set = (next: DoorState | null) => { if (alive && next) setState(next); };
    runDoor({
      meta, pathname: location.pathname, hash: location.hash,
      replaceHistory: (path) => history.replaceState(null, "", path),
      bounce: (url) => location.replace(url),
      enterWithTicket, ensureDevice, bindOf, refreshSession, refreshRefusedIdle, report: reportDoorProblem,
    }).then(set, (error: unknown) => { reportDoorProblem("unexpected", error); set({ kind: "message", text: doorCopy.badLink }); });
    return () => { alive = false; };
  }, [attempt]);
  useEffect(() => {
    const refreshed = () => refreshSession().catch((error: unknown) => { reportDoorProblem("refresh", error); return false; });
    // The cookie lasts 15 minutes; this device key renews it while the page is open.
    const timer = setInterval(() => { void refreshed(); }, 12 * 60_000);
    return () => { clearInterval(timer); };
  }, []);
  const slow = useStillOpening(state.kind === "working", attempt);
  // Set once location.assign ran for a Go press: the page is leaving for the site, or the browser cancelled that.
  const leaving = useRef(false);
  const rearm = useRef<ReturnType<typeof setTimeout> | null>(null);
  const release = () => {
    if (rearm.current) clearTimeout(rearm.current);
    rearm.current = null;
    leaving.current = false;
    pressing.current = false;
    setGo("idle");
  };
  // Back from the site after a Go press restores this page from the back/forward cache as it was left ("Opening..."): the button is on again.
  useEffect(() => onBackRestore(window, release), []);
  // homedoor1r Medium 1: the owner comes back to this tab and the page is still here after the press left: the button is on again.
  useEffect(() => {
    const back = () => { if (leaving.current && document.visibilityState === "visible") release(); };
    document.addEventListener("visibilitychange", back);
    return () => { document.removeEventListener("visibilitychange", back); if (rearm.current) clearTimeout(rearm.current); };
  }, []);
  if (state.kind === "app") return <>{children}</>;
  // One Go press at a time, decided before React renders (a second press while the first works does nothing). It stays off once the
  // page is leaving for the site (until Back restores the page, the tab is shown again, or GO_REARM_MS passes with the page still
  // here); a failure turns it on again with one line.
  const goToSite = async () => {
    if (pressing.current) return;
    pressing.current = true;
    setGo("going");
    const failed = () => { release(); setGo("failed"); };
    try {
      const target = bounceUrl(meta.siteOrigin, meta.homeId, await bindOf(await ensureDevice()), refreshRefusedIdle() === true);
      if (!target) { reportDoorProblem("bounce"); failed(); return; }
      leaving.current = true;
      rearm.current = setTimeout(release, GO_REARM_MS);
      location.assign(target);
    } catch (error) {
      failed();
      const storage = storageState(error);
      if (storage) return setState(storage);
      reportDoorProblem("unexpected", error);
    }
  };
  const retry = () => {
    if (pressing.current) return;
    // homedoor1r Medium 2: a new pass of the door starts with no failed line from the press before it.
    setGo("idle");
    setState({ kind: "working", text: doorCopy.opening }); setAttempt(n => n + 1);
  };
  return <CloudDoorView state={state} slow={slow} onGo={() => { void goToSite(); }} onRetry={retry} going={go === "going"} goFailed={go === "failed"} />;
}
