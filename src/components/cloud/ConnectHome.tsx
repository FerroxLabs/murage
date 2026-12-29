// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Cloud Door v2: connect this computer to your Cloud home from the browser. The app makes its own key, opens murage.ai,
// and the site hands a one-time link back through murage://. "Use copied link" is the same hand-over by hand: main reads
// the clipboard itself, so this window never holds the link. BUYCONNECT: a computer that is not connected gets Connect my Cloud
// (bought on the site) and Get Murage Cloud (buy now); both wait for the purchase, up to two hours (G4). G8: Use copied link is off
// the main path, behind "Having trouble?". Runs in the MAIN (local) window only. Nothing secret is ever
// held here: no key, no ticket, no token. What happened last (a refusal, a lost answer, a Connect that took too long) stays
// on the panel whether or not a Connect is still pending.
import { ErrorCard } from "../ui/ErrorCard";
import { CloudOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Moon, Power, ShieldCheck, Smartphone, type LucideIcon } from "lucide-react";

import { cloudCopy } from "@/lib/cloud-copy";
import { isStoreBuild } from "@/lib/star-prompt";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { cloudHomeBridge, type CloudHomeBridge, type PairedHome } from "@/lib/cloud-workspace";
import { EngineSignIns, type SignInRequest } from "./EngineSignIns";

export const CONNECT_WINDOW_MS = 10 * 60_000;
export const CONNECT_POLL_MS = 2_000;

/** Whole seconds left of the window main reports (10 minutes for a plain Connect, never below 0). */
export const connectSecondsLeft = (startedAt: number, now: number, windowMs = CONNECT_WINDOW_MS) => Math.max(0, Math.ceil((startedAt + windowMs - now) / 1000));
const pad = (n: number) => String(n).padStart(2, "0");
export const formatCountdown = (seconds: number) => (seconds >= 3600
  ? `${Math.floor(seconds / 3600)}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`
  : `${Math.floor(seconds / 60)}:${pad(seconds % 60)}`);
export type ConnectVia = "buy" | "cloud";
/** G4: how long a Connect started from Get Murage Cloud or Connect my Cloud waits (main's SETUP_WINDOW_MS). */
export const SETUP_WINDOW_MS = 2 * 60 * 60_000;

/**
 * "closed": this build cannot verify a Cloud home yet (main reports connectStatus().open === false); the panel says so.
 * "pending": a key is made and the browser is open, with the ten-minute countdown.
 * "attempted": the home was asked and its answer may be lost; no countdown, the key is kept for the next Connect.
 */
/** A home as the owner can name it: the host of its address. */
const hostOf = (origin: string): string | undefined => { try { return new URL(origin).host || undefined; } catch { return undefined; } };

export type ConnectPhase = "idle" | "pending" | "attempted" | "paired" | "closed";

export interface ConnectResult { code: string; message: string; at: number; retryAfterMs?: number }

/** Every outcome main reports has its own words in en.json; an unknown code (and "home-read-only", the home's own disk words) falls back to main's own message. */
const RESULT_KEYS: Record<string, LocaleKey> = {
  "expired": "cloudConnect.result.expired",
  "hold-required": "cloudConnect.result.holdRequired",
  "too-many-devices": "cloudConnect.result.tooManyDevices",
  "refused": "cloudConnect.result.refused",
  "too-many-tries": "cloudConnect.result.tooManyTries",
  "home-busy": "cloudConnect.result.homeBusy",
  "lost": "cloudConnect.result.lost",
  "took-too-long": "cloudConnect.result.tookTooLong",
  "remove-on-my-cloud": "cloudConnect.result.removeOnMyCloud",
  "other-connect": "cloudConnect.result.otherConnect",
  "bad-link": "cloudConnect.result.badLink",
  "pin-mismatch": "cloudConnect.result.pinMismatch",
  "unreachable": "cloudConnect.result.unreachable",
};
export const resultText = (result: ConnectResult) => (RESULT_KEYS[result.code] ? t(RESULT_KEYS[result.code]!) : result.message);
/** Seconds until a 429 lets the person try again, or 0. */
export const retrySecondsLeft = (result: ConnectResult | null, now: number) => (result?.retryAfterMs ? Math.max(0, Math.ceil((result.at + result.retryAfterMs - now) / 1000)) : 0);
/** A refusal is an alert; "what happened" lines (lost answer, too long, remove on My Cloud) are a polite status. */
/** The home did not answer (or its answer was lost): one more line, the way to My Cloud. Answered refusals keep their own words. */
const POINTER_CODES = new Set(["unreachable", "lost"]);
const ALERT_CODES = new Set(["expired", "hold-required", "too-many-devices", "refused", "too-many-tries", "home-busy", "home-read-only", "other-connect", "bad-link", "pin-mismatch", "clock-off"]);

export interface ConnectHomeViewProps {
  phase: ConnectPhase;
  secondsLeft: number;
  paired: PairedHome[];
  /** What happened last; shown in every phase but paired. */
  lastResult: ConnectResult | null;
  /** Seconds before a 429 lets Connect run again (0: no wait). */
  retrySeconds: number;
  busy: boolean;
  error: string;
  /** A revoked computer: shown above the Connect button. */
  notice: string;
  /** Set while the pending Connect waits for a purchase (Get Murage Cloud or Connect my Cloud). */
  via?: ConnectVia;
  /** A Mac App Store or Windows Store build: no Get Murage Cloud (no purchase link in store builds). */
  storeBuild?: boolean;
  /** Plain Connect again keeps how the pending Connect started; the idle panel names one of the two ways in. */
  onConnect(via?: ConnectVia): void;
  onCancel(): void;
  onPaste(): void;
  onOpen(homeId: string): void;
  onDisconnect(homeId: string, deviceId: string): void;
  /** B3 WP5: the engine sign-ins under a connected home's row (EngineSignIns). Absent: the row has Open and Disconnect only. */
  signIns?(homeId: string, homeName?: string): ReactNode;
}

const button = "lk-btn max-w-full h-auto min-h-[var(--lk-h)] whitespace-normal";

/** What Cloud does, one icon per line (the site's own claims). */
const EMPTY_LINES: { icon: LucideIcon; key: LocaleKey }[] = [
  { icon: Power, key: "cloudConnect.empty.alwaysOn" },
  { icon: Moon, key: "cloudConnect.empty.whileOff" },
  { icon: Smartphone, key: "cloudConnect.empty.phone" },
  { icon: ShieldCheck, key: "cloudConnect.empty.private" },
];

/** A cloud outline over a sleeping laptop (a moon on its screen), drawn in the theme's muted line colour like the phone panel's laptop (no image
 *  asset). Purely decorative: the headline says the same thing in words. */
function CloudIllustration() {
  return (
    <svg aria-hidden="true" viewBox="0 0 168 120" width={168} height={120} fill="none" className="shrink-0 text-ink-secondary/70">
      <path d="M52 62 a22 22 0 0 1 4-43.6 a30 30 0 0 1 56.4 6.2 a19 19 0 0 1 3.6 37.4 Z" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" />
      <rect x="50" y="74" width="68" height="34" rx="4" stroke="currentColor" strokeWidth="2.5" />
      <path d="M40 114 L128 114" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
      <g transform="translate(75.6 82.6) scale(0.7)" className="text-accent-text"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" /></g>
      <path d="M84 62 v10" stroke="currentColor" strokeWidth="2" strokeDasharray="2 3" strokeLinecap="round" />
    </svg>
  );
}

export function ConnectHomeView(props: ConnectHomeViewProps) {
  const { phase, busy, error, notice, lastResult, retrySeconds, via } = props;
  const [trouble, setTrouble] = useState(false);
  const waiting = retrySeconds > 0;
  // The ten minutes are up here before main's next status read has said so (main discards the key then): never a live wait at 0:00.
  const expiredNow = phase === "pending" && props.secondsLeft <= 0;
  const result = lastResult && phase !== "paired" && phase !== "closed" ? (
    <div className="flex flex-col gap-1">
      {ALERT_CODES.has(lastResult.code) ? <div className="text-left"><ErrorCard tone="warn" icon={CloudOff} title={t("ux.face-g6c.err.page.title")} text={<p role="alert">{resultText(lastResult)}</p>} /></div> : <p role="status">{resultText(lastResult)}</p>}
      {POINTER_CODES.has(lastResult.code) ? <p className="text-ink-secondary">{t("cloudConnect.myCloudPointer")}</p> : null}
      {waiting ? <p className="text-ink-secondary" aria-live="off">{t("cloudConnect.retryIn")}: <span className="font-mono">{formatCountdown(retrySeconds)}</span></p> : null}
    </div>
  ) : null;
  return (
    <div data-connect-home="" className="mx-auto flex w-full max-w-[440px] flex-col gap-3 py-4 text-[13.5px] text-ink">
      {notice && phase !== "paired" ? <p role="status" className="text-ink-secondary">{notice}</p> : null}
      {phase === "paired" ? (
        <ul className="flex flex-col gap-2">
          {props.paired.map((home) => (
            <li key={home.homeId} className="flex flex-col gap-2 rounded-md bg-inset p-3">
              <span className="text-accent-text">{cloudCopy.pairPaired}</span>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={button} disabled={busy} onClick={() => props.onOpen(home.homeId)}>{cloudCopy.connectOpen}</button>
                <button type="button" className={button} disabled={busy} onClick={() => props.onDisconnect(home.homeId, home.deviceId ?? "")}>{cloudCopy.connectDisconnect}</button>
              </div>
              {props.signIns?.(home.homeId, hostOf(home.origin)) ?? null}
            </li>
          ))}
        </ul>
      ) : phase === "closed" ? (
        <p role="status" className="text-ink-secondary">{cloudCopy.cloudNotOpen}</p>
      ) : phase === "idle" ? (
        // r171 (Sean, 1.0.26): a picture, a headline, what Cloud does in the site's own words (no prices), then the two ways in
        // (BUYCONNECT G2). Connect my Cloud is the one primary button. A store build shows no purchase link.
        <div data-cloud-empty="" className="flex flex-col items-center gap-5 px-2 py-4 text-center">
          <CloudIllustration />
          <div>
            <h1 className="text-[22px] leading-7 font-semibold text-ink">{t("cloudConnect.empty.title")}</h1>
            <p className="mt-1.5 text-ink-secondary">{t("cloudConnect.notConnected")}</p>
          </div>
          <ul className="flex w-full flex-col gap-2.5 rounded-md bg-inset p-4 text-left">
            {EMPTY_LINES.map(({ icon: Icon, key }) => (
              <li key={key} className="flex items-start gap-3">
                <Icon aria-hidden="true" className="mt-px size-4 shrink-0 text-accent-text" />
                <span>{t(key)}</span>
              </li>
            ))}
          </ul>
          {result}
          <div className="flex w-full flex-col gap-2">
            <button type="button" className={button} data-kind="primary" disabled={busy || waiting} onClick={() => props.onConnect("cloud")}>{cloudCopy.connectMyCloud}</button>
            {props.storeBuild ? null : <button type="button" className={button} data-kind="quiet" disabled={busy || waiting} onClick={() => props.onConnect("buy")}>{cloudCopy.getMurageCloud}</button>}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {expiredNow ? (
            <p role="alert" data-connect-expired="" className="text-danger">{t("cloudConnect.result.expired")}</p>
          ) : phase === "pending" ? (
            <>
              <p>{via ? cloudCopy.connectWaitingForCloud : cloudCopy.connectPending}</p>
              {via ? null : <p className="text-ink-secondary">{cloudCopy.connectBrowserNote}</p>}
              <p className="text-ink-secondary" aria-live="off">{cloudCopy.connectCountdown}: <span className="font-mono">{formatCountdown(props.secondsLeft)}</span></p>
            </>
          ) : null}
          {result}
          <div className="flex flex-wrap gap-2">
            {phase === "attempted" || expiredNow ? <button type="button" className={button} disabled={busy || waiting} onClick={() => props.onConnect(via)}>{cloudCopy.connectAgain}</button> : null}
            <button type="button" className={button} disabled={busy} onClick={props.onCancel}>{cloudCopy.connectCancel}</button>
          </div>
          {/* G8: the hand-over by hand is off the main path; the app finishes by itself when the link arrives. */}
          {expiredNow ? null : trouble ? (
            <div data-connect-trouble="" className="flex flex-col gap-2">
              <div><button type="button" className={button} disabled={busy} onClick={props.onPaste}>{t("cloudConnect.useCopiedLink")}</button></div>
              <p className="text-ink-secondary">{t("cloudConnect.useCopiedLinkNote")}</p>
            </div>
          ) : (
            <div><button type="button" className={button} data-kind="quiet" onClick={() => setTrouble(true)}>{cloudCopy.havingTrouble}</button></div>
          )}
        </div>
      )}
      {error ? <ErrorCard icon={CloudOff} tone="warn" title={t("ux.face-g6c.err.page.title")} text={<p role="alert">{error}</p>} /> : null}
    </div>
  );
}

const messageOf = (cause: unknown) => (cause instanceof Error && cause.message ? cause.message : "Something went wrong. Try again.");

/** `onChanged` runs after the computer connects or disconnects so the switch can reread what is paired. */
export function ConnectHome({ bridge = cloudHomeBridge(), paired, onChanged, onCancelled, signInRequest, onSignInRequestHandled }: { bridge?: CloudHomeBridge; paired: PairedHome[]; onChanged?: () => void; onCancelled?: () => void; signInRequest?: SignInRequest | null; onSignInRequestHandled?: () => void }) {
  const [pendingSince, setPendingSince] = useState<number | null>(null);
  const [windowMs, setWindowMs] = useState(CONNECT_WINDOW_MS);
  const [via, setVia] = useState<ConnectVia | undefined>(undefined);
  const [attempted, setAttempted] = useState(false);
  const [op, setOp] = useState(""); // door2s I9: the attempt this card shows; Cancel names it
  const [lastResult, setLastResult] = useState<ConnectResult | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [open, setOpen] = useState(true); // false only when main says Cloud is not open on this build yet
  const changed = useRef(onChanged);
  changed.current = onChanged;

  const readStatus = useCallback(async () => {
    if (!bridge) return;
    try {
      const status = await bridge.connectStatus();
      setOpen(status.open !== false);
      setPendingSince(status.pending ? status.startedAt : null);
      setWindowMs(status.pending && typeof status.windowMs === "number" && status.windowMs > 0 ? status.windowMs : CONNECT_WINDOW_MS);
      setVia(status.pending && (status.via === "buy" || status.via === "cloud") ? status.via : undefined);
      setAttempted(status.pending && status.attempted === true);
      setOp(status.pending && typeof status.op === "string" ? status.op : "");
      setLastResult(status.lastResult ?? null);
      setNotice(status.disconnected ? cloudCopy.disconnected : "");
      if (status.paired && paired.length === 0) changed.current?.();
      return status;
    } catch { return null; /* a status that cannot be read leaves the panel as it is */ }
  }, [bridge, paired.length]);

  useEffect(() => { void readStatus(); }, [readStatus]);
  // A link main handled (door, connect-cloud, open-cloud) changes what the panel shows: read it again at once.
  useEffect(() => bridge?.onLinkEvent?.(() => { void readStatus(); }), [bridge, readStatus]);
  // While a Connect is pending the app finishes it by itself when the link arrives; look for that every couple of seconds.
  // A 429 wait counts down on its own.
  const counting = pendingSince !== null || Boolean(lastResult?.retryAfterMs);
  useEffect(() => {
    if (!counting) return;
    const timer = pendingSince !== null ? setInterval(() => { setNow(Date.now()); void readStatus(); }, CONNECT_POLL_MS) : null;
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => { if (timer) clearInterval(timer); clearInterval(tick); };
  }, [counting, pendingSince, readStatus]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await work(); } catch (cause) { setError(messageOf(cause)); } finally { setBusy(false); }
  };
  if (!bridge) return null;
  const secondsLeft = pendingSince === null ? 0 : connectSecondsLeft(pendingSince, now, windowMs);
  const phase: ConnectPhase = paired.length > 0 ? "paired" : !open ? "closed" : pendingSince === null ? "idle" : attempted ? "attempted" : "pending";
  return (
    <ConnectHomeView
      phase={phase} secondsLeft={secondsLeft} paired={paired} lastResult={lastResult} retrySeconds={retrySecondsLeft(lastResult, now)}
      busy={busy} error={error} notice={notice} via={via} storeBuild={isStoreBuild()}
      onConnect={(how) => void run(async () => {
        const started = await bridge.connectStart(how);
        setNotice(""); setLastResult(null); setNow(Date.now()); setPendingSince(started.startedAt);
        setVia(how); setWindowMs(how ? SETUP_WINDOW_MS : CONNECT_WINDOW_MS);
        await readStatus(); // main's own window and way in win over this first guess
      })}
      onCancel={() => void run(async () => { await bridge.connectCancel(op); setPendingSince(null); await readStatus(); onCancelled?.(); })}
      onPaste={() => void run(async () => {
        let done: { homeId: string };
        try { done = await bridge.connectPaste(); }
        catch (cause) {
          // The home's answer is already on the panel as lastResult; say it once, not twice. Once paired the panel hides
          // lastResult, so a home that enrolled this computer and then did not answer shows main's words (the pointer) here.
          const status = await readStatus();
          if (status?.lastResult && !status.paired) return;
          throw cause;
        }
        setPendingSince(null);
        await bridge.open(done.homeId);
        changed.current?.();
        await readStatus();
      })}
      onOpen={(homeId) => void run(async () => { await bridge.open(homeId); })}
      onDisconnect={(homeId, deviceId) => void run(async () => { await bridge.disconnect(homeId, deviceId); changed.current?.(); })}
      signIns={(homeId, homeName) => <EngineSignIns bridge={bridge} homeId={homeId} homeName={homeName} busy={busy} onError={setError} request={signInRequest} onRequestHandled={onSignInRequestHandled} />}
    />
  );
}
