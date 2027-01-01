import { useLayerOwner } from "./LayerSlot";
import { canHandleLayerEscape, useFocusTrap } from "@/lib/focus-trap";
import { LayerSurface } from "@/components/LayerSurface";
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Loader2,
  Monitor,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  X,
} from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
  companionAccountActionError,
  companionBridge,
  companionDoorUrl,
  doorAddressLabel,
  PairingGuidance,
  typedCodeInstruction,
  loadCompanionBridgeState,
  PhoneSetupFlowView,
  shouldHydrateCompanionEmail,
  type CompanionBridge,
  type CompanionRemovalStatus,
  type CompanionRemoteAccess,
  type CompanionState,
  type PhoneDevice,
  type PhoneSetupController,
  usePhoneSetupController,
} from "./PhoneSetupFlow";
import { t } from "@/lib/i18n";
import { companionPairingMode } from "../lib/phone-setup";
import { outcomeCanCheckAgain, outcomeKey, phoneRemovalOutcome } from "../lib/phone-removal-outcome";
import { tailnetHttpsHelp } from "../lib/tailnet-https";
import { KEEP_AWAKE_DETAIL } from "../lib/keep-awake";
import type { SettingsMode } from "@/lib/settings-mode";
import { sw } from "@/lib/settings-words";
import { newSettingsPages } from "@/lib/settings-new-pages";
import { useDesktopSurface } from "../lib/use-surface";
import { Card, HowThisWorks, SetInAdvancedButton, Switch } from "./SettingsPrimitives";
import { KeepAwakeOffer } from "./KeepAwakeOffer";
import { LanPairing } from "./LanPairing";
import { ReplaceOldDevice } from "./ReplaceOldDevice";
import { PhonePage, PHONE_ROWS } from "./PhonePage";
import { PhonePreviewSwitches, type PhoneOfferAnswer } from "./PhonePreviewSwitches";
import { TailnetHttpsHelpCard } from "./TailnetHttpsHelp";
import { useCopyFeedback } from "@/lib/copy-text";
import { BOX_FRAME, BoxBody, BoxFoot, BoxHead } from "./ui/BoxShell";

export {
  companionAccountActionError,
  companionPairingMode,
  loadCompanionBridgeState,
  shouldHydrateCompanionEmail,
};

/** The page's name, and the Settings tab's. The phone's first run tells
 * people to open Settings, then this, so the two must never drift apart
 * (apps/mobile's screenshot of this page checks the same three strings). */
export const COMPANION_PAGE_TITLE = "Phone and other devices";
/** The one switch: the browser door and remote access together. */
export const TURN_ON_LABEL = "Turn on";
/** The card with the QR and the code, at the top of the page once it is on. */
export const SIGN_IN_CARD_TITLE = "Sign in on another device";
/** The line under the switch while it is on (also in the phone's picture). */
export const TURN_ON_SUBTITLE = "On. Scan the code below with the Murage app on your phone.";
/** The line under the switch while it is off, as Advanced and a standalone mount show it. */
export const TURN_ON_OFF_SUBTITLE_ADVANCED = "Lets your phone, a tablet or another computer open Murage. Turn it on and a code appears.";

type TurnOnBridge = Pick<CompanionBridge, "state" | "start" | "remoteAccess">;
type TurnOffBridge = Pick<CompanionBridge, "stop" | "remoteAccess">;

const REMOTE_ACCESS_OFF: CompanionRemoteAccess = { on: false, desired: false, url: null, available: null, reason: null, problem: null };

/** The state with a sentence about remote access, shown where its problems already show. */
const withRemoteProblem = (state: CompanionState, problem: string): CompanionState => ({
  ...state,
  remoteAccess: { ...(state.remoteAccess ?? REMOTE_ACCESS_OFF), problem: state.remoteAccess?.problem ?? problem },
});

/** Turning it on is one decision with two halves: the browser door, then
 * `tailscale serve` in front of it. A door that could not start is the
 * answer, and nothing is asked of Tailscale. A remote-access refusal (no
 * Tailscale on this computer, no certificates) comes back as state with the
 * problem in it, and the door stays on: plain HTTP on the tailnet, or the
 * local network, still gets a code. */
export async function turnOnPhoneAccess(companion: TurnOnBridge): Promise<CompanionState> {
  const started = await companion.start();
  if (!started.enabled || started.error) return started;
  if (started.remoteAccess?.on) return started;
  try {
    return await companion.remoteAccess(true);
  } catch {
    // The door is running whatever happened to its second half: read what is
    // true now rather than leaving the switch drawn Off (review fix 1).
    return withRemoteProblem(
      await companion.state(),
      "Remote access could not be turned on. The door is on; try Allow remote access again.",
    );
  }
}

/** The switch's turn-on, and the code it promises. `forget` drops the
 * pending "open the code" request whenever the door did not end up on, so a
 * later start (Check Tailscale again) never opens a code nobody asked for. */
export async function turnOnForCode(companion: TurnOnBridge, forget: () => void): Promise<CompanionState> {
  let next: CompanionState;
  try {
    next = await turnOnPhoneAccess(companion);
  } catch (cause) {
    forget();
    throw cause;
  }
  if (!next.enabled || next.error) forget();
  return next;
}

/** Off is both halves too: our serve config first, so nothing is left in
 * front of a door that has stopped answering. */
export async function turnOffPhoneAccess(companion: TurnOffBridge, remote: CompanionRemoteAccess): Promise<CompanionState> {
  let failed = false;
  try {
    if (remote.on || remote.desired) await companion.remoteAccess(false);
  } catch {
    failed = true;
  }
  // The door goes off whatever the serve config did (review fix 2).
  const stopped = await companion.stop();
  return failed ? withRemoteProblem(stopped, "Remote access could not be turned off. Turn it on and off again to clear it.") : stopped;
}

/** "Turn it on and a code appears": once the switch was turned on here and
 * the door answers, open a pairing window without a second click. */
export function shouldOpenCodeAfterTurnOn(asked: boolean, state: CompanionState | null, busy: boolean): boolean {
  return asked && !busy && Boolean(state?.enabled) && !state?.error && !state?.pairing;
}

export interface CompanionPanelStatus {
  label: string;
  good: boolean;
}

export function deriveCompanionPanelStatus(
  state: Pick<CompanionState, "enabled" | "devices" | "error">,
): CompanionPanelStatus | null {
  if (state.error) return { label: "Phone access needs attention", good: false };
  if (!state.enabled) return { label: "Phone access off", good: false };
  const pairedCount = state.devices.length;
  if (!pairedCount) return null;
  return {
    label: `${pairedCount} ${pairedCount === 1 ? "device" : "devices"} paired`,
    good: true,
  };
}

const relative = (at: number) => {
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 90) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

const clockTime = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

// ── the three steps ────────────────────────────────────────────────────
// Setup is three decisions and they have an order: nothing listens until the
// door is open, there is no address until it is listening, and the secure
// address is a choice you make about an address that already exists. Naming
// them is what turns "why is the button disabled" into "you are on step one".

export type WebUiStepState = "done" | "current" | "waiting";

export interface WebUiStep {
  label: string;
  state: WebUiStepState;
  detail: string;
}

/** The strip, derived rather than tracked.
 *
 * There is no wizard cursor here on purpose. Every one of these can go
 * backwards without the app being told — the sidecar exits, Tailscale signs
 * out, somebody runs `tailscale serve off` in a terminal — and a remembered
 * step number would keep claiming progress that stopped being true. */
export function webUiSteps(source: {
  state: CompanionState | null;
  remoteAccess: CompanionRemoteAccess;
  doorAddress: string | null;
}): WebUiStep[] {
  const enabled = Boolean(source.state?.enabled) && !source.state?.error;
  const addressed = enabled && Boolean(source.doorAddress);
  const remote = source.remoteAccess.on;
  return [
    {
      label: "Open the browser door",
      state: enabled ? "done" : "current",
      detail: enabled ? "Running on this computer." : "Not running yet.",
    },
    {
      label: "Get the address",
      state: addressed ? "done" : enabled ? "current" : "waiting",
      detail: source.doorAddress ?? (enabled ? "Waiting for an address." : "Turn the door on first."),
    },
    {
      label: "Reach it from anywhere",
      state: remote ? "done" : addressed ? "current" : "waiting",
      detail: remote
        ? "Secure address, over your tailnet."
        : addressed
          ? "Optional: plain HTTP inside your tailnet works now."
          : "Needs an address first.",
    },
  ];
}

/** What the second toggle should say about itself right now.
 *
 * Three different sentences for three different truths, and the failure one
 * is the reason this is a function: "could not turn it on" is not a state
 * anybody can act on, and the reason always exists — Tailscale missing,
 * signed out, no certificates on the tailnet, or somebody else already on
 * 443. */
export function remoteAccessSummary(remote: CompanionRemoteAccess, doorAddress: string | null, mode: SettingsMode = "advanced"): string {
  if (mode === "simple") {
    const parts = remoteAccessSummaryParts(remote, doorAddress, mode);
    return parts.lead + parts.value + parts.tail;
  }
  if (remote.on) {
    return `On. Any device signed into your tailnet can open ${remote.url ?? doorAddress ?? "this computer"}.`;
  }
  if (remote.reason === "no-certificates") return "Off. Your tailnet needs HTTPS turned on first. The steps are below.";
  if (remote.problem) return remote.problem;
  if (remote.available === false) {
    return "Tailscale is not installed on this computer, so there is no secure address to serve.";
  }
  return (
    "Off. Murage is reachable at a plain HTTP address inside your tailnet. Turning this on puts your "
    + "tailnet's own HTTPS certificate in front, so the link has no port to type and works on any browser."
  );
}

/** SIMPLE-COPY 3 and 9 B4: the same sentence in three pieces, so an address inside it can be its own marked span
 *  (`lead + value + tail` is the string `remoteAccessSummary` returns). Only the Simple "on" branch has a value. */
export function remoteAccessSummaryParts(remote: CompanionRemoteAccess, doorAddress: string | null, mode: SettingsMode = "advanced"): { lead: string; value: string; tail: string } {
  if (mode !== "simple") return { lead: remoteAccessSummary(remote, doorAddress, "advanced"), value: "", tail: "" };
  if (remote.on) return { lead: "On. Your devices on Tailscale can open ", value: remote.url ?? doorAddress ?? "this computer", tail: "." };
  const whole = (lead: string) => ({ lead, value: "", tail: "" });
  if (remote.reason === "no-certificates") return whole("Off. Tailscale needs secure links turned on first. The steps are above.");
  if (remote.problem) return whole("Remote access could not turn on. Details are in Advanced.");
  if (remote.available === false) return whole("Tailscale is not on this computer yet. Install it to use remote access.");
  return whole("Off. Turn on for a secure link your phone app can use.");
}

/** SIMPLE-COPY 3 and A2: the Simple page's remote problem line and remote-on note (Advanced shows `remote.problem` and the long note). */
export const REMOTE_PROBLEM_SIMPLE = "Remote access could not turn on. Details are in Advanced.";
export const REMOTE_ON_NOTE_SIMPLE = "Remote access is on until you turn it off. It never opens Murage to the public internet.";

/** B1 and R1: the phone app connects over the secure link, or over Wi-Fi pairing when the door really listens on the
 *  local network (`lanPairing.mode`, never the saved switch `lanPairing.on`, which stays true under an operator bind). */
export function phoneAppReady(state: CompanionState | null | undefined, remote: CompanionRemoteAccess): boolean {
  return remote.on === true || state?.lanPairing?.mode === "lan";
}

/** The line under the Turn on switch. With a `mode` it applies in both modes (a correctness fix, no jargon); with none
 *  the component keeps today's subtitle. First match wins. */
export function turnOnSubtitle(input: { enabled: boolean; doorAddress: string | null; remote: CompanionRemoteAccess; lanOn: boolean }, mode: SettingsMode = "advanced"): string {
  const { enabled, doorAddress, remote, lanOn } = input;
  if (!enabled) return mode === "simple" ? "Open Murage on your phone, tablet or another computer." : TURN_ON_OFF_SUBTITLE_ADVANCED;
  if (remote.on === true || lanOn) return TURN_ON_SUBTITLE;
  if (!doorAddress) return "On. Starting, waiting for an address.";
  if (remote.reason === "no-certificates") return "On. A browser can sign in now. The phone app needs a secure link: steps below.";
  if (remote.available === false) return "On. To add your phone, pair over Wi-Fi under Sign in on another device.";
  return "On. A browser can sign in now. For the phone app, turn on Allow remote access below.";
}

/** The Status card's re-check link. Simple says what it does; the product's name stays in Advanced (UX bar 1). */
export function checkAgainLabel(mode?: SettingsMode): string {
  return mode === "simple" ? "Check the connection again" : "Check Tailscale again";
}

/** The Simple status line, replacing the three-step strip. */
export function simpleStatusLine(steps: readonly WebUiStep[]): string {
  if (steps[0]?.state !== "done") return "Off. Turn on to pair a device.";
  if (steps[1]?.state !== "done") return "Starting. Waiting for an address.";
  if (steps[2]?.state !== "done") return "On. A browser on your devices can open it now.";
  return "On, with a secure link for your devices.";
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const { mark, copy } = useCopyFeedback();
  return (
    <button
      onClick={() => void copy(value)}
      aria-label={mark === "failed" ? t("copy.failed") : label}
      title={mark === "failed" ? t("copy.failed") : undefined}
      className={`shrink-0 rounded p-1.5 hover:bg-control hover:text-ink ${mark === "failed" ? "text-danger" : "text-ink-secondary"}`}
    >
      {mark === "copied" ? <Check size={13} className="text-success" /> : mark === "failed" ? <X size={13} /> : <Copy size={13} />}
    </button>
  );
}

/** The consequence, asked as a question, before anything changes.
 *
 * The primary button repeats the action rather than saying OK: a dialog whose
 * confirm button is "OK" makes the reader reconstruct what they are agreeing
 * to from the title they have already scrolled past. */
/** SIMPLE-COPY 3 and A2: the Simple dialog's title (by which switch asked) and its two lines. */
export const CONFIRM_SIMPLE_TITLE: Record<"both" | "remote", string> = { both: "Let your devices open Murage?", remote: "Turn on remote access?" };
export const CONFIRM_SIMPLE_LINES = [
  "Only your own devices that sign in with a code can use it, never the public internet.",
  "It stays on until you turn it off, even after a restart.",
] as const;

export function ConfirmRemoteAccess({
  onCancel,
  onConfirm,
  busy,
  mode,
  from = "both",
}: {
  onCancel: () => void;
  onConfirm: () => void;
  busy: boolean;
  mode?: SettingsMode;
  from?: "both" | "remote";
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const layer = useFocusTrap(dialogRef, true, { name: "confirm-remote-access", kind: "dialog", onEscape: () => { if (!busy) onCancel(); } });
  const simple = mode === "simple";
  const title = simple ? CONFIRM_SIMPLE_TITLE[from] : "Serve Murage on your tailnet?";
  return <LayerSurface handle={layer}><div className="overlay-inset fixed inset-0 flex items-center justify-center bg-black/40 p-4">
      <div ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={simple ? title : "Serve Murage on your tailnet"} className={`${BOX_FRAME} max-h-[calc(var(--vvh,100dvh)-2rem)] w-full max-w-[440px] rounded-2xl bg-card shadow-xl`}>
        <BoxHead className="px-5 pt-5"><h3 className="text-[16px] font-semibold text-ink">{title}</h3></BoxHead>
        <BoxBody className="px-5">
        {simple && CONFIRM_SIMPLE_LINES.map((line) => <p key={line} className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{line}</p>)}
        {!simple && <>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
          This turns on the part of Murage that answers your other devices, and asks Tailscale to
          serve it on your tailnet. If Tailscale is not on this computer, the first half still works
          and this page says what is missing.
        </p>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
          Tailscale will put your tailnet’s own HTTPS certificate in front of Murage on this computer,
          and Murage will listen only on loopback behind it. Every device signed into your tailnet (a
          phone, a laptop, a tablet) can then open it at a plain address with nothing to install.
        </p>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">
          Nothing is published to the public internet: this uses <span className="text-ink">tailscale serve</span>,
          which is tailnet-only, never Funnel. Traffic stays encrypted end to end. It stays on until you
          turn it off, including after a restart.
        </p>
        </>}
        </BoxBody>
        <BoxFoot className="px-5 pb-5 pt-5">
          <button
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-hairline/50 px-3.5 py-2 text-[13px] text-ink hover:bg-control disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={busy}
            className="rounded-lg bg-accent px-3.5 py-2 text-[13px] font-medium text-white hover:opacity-90 disabled:opacity-40"
          >
            {busy ? "Turning on…" : simple ? "Turn on" : "Serve on my tailnet"}
          </button>
        </BoxFoot>
      </div>
    </div></LayerSurface>;
}

/** Asked inline under the device's row, before a revoke. Same shape as the
 * team delete panel: the consequence in one sentence, a destructive confirm
 * that repeats the action, Cancel focused so a stray Enter backs out, and
 * Escape cancels (without closing the Settings dialog behind it). */
export function RevokeDeviceConfirm({
  name,
  busy,
  onCancel,
  onConfirm,
}: {
  name: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const layerOwner = useLayerOwner();
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (layerOwner?.handle?.active) cancelRef.current?.focus(); }, [layerOwner]);
  return (
    <div
      role="alertdialog"
      data-box-exempt="inline confirm under a device row"
      aria-label={t("phone.revoke.title", { name })}
      onKeyDown={(event) => {
        if (!canHandleLayerEscape(layerOwner?.handle, event.nativeEvent)) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      className="mt-3 rounded-lg border border-danger/40 bg-danger/5 p-3"
    >
      <div className="text-[13px] font-medium text-ink">{t("phone.revoke.title", { name })}</div>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-secondary">{t("phone.revoke.body", { name })}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          ref={cancelRef}
          disabled={busy}
          onClick={onCancel}
          className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] text-ink hover:bg-control disabled:opacity-40"
        >
          {t("phone.revoke.cancel")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="rounded-lg bg-danger px-3 py-1.5 text-[12.5px] font-medium text-white hover:opacity-90 disabled:opacity-40"
        >
          {t("phone.revoke.confirm")}
        </button>
      </div>
    </div>
  );
}

function StepStrip({ steps }: { steps: WebUiStep[] }) {
  return (
    <ol className="flex flex-col gap-2 sm:flex-row sm:gap-3">
      {steps.map((step, index) => (
        <li
          key={step.label}
          // `min-w-0` is load-bearing. A flex item keeps `min-width: auto`,
          // which refuses to shrink below its content's intrinsic width — so
          // the longest detail line ("Optional — plain HTTP inside your
          // tailnet works now.") pushed this item past its third of the row,
          // overflowed the strip, and put a horizontal scrollbar on the whole
          // settings modal. The inner span already had it; the item did not,
          // and the item is the one that gets a flex basis.
          className={`flex min-w-0 flex-1 items-start gap-2.5 rounded-xl px-3 py-2.5 ${
            step.state === "current" ? "bg-accent/10" : "bg-inset"
          }`}
        >
          <span
            className={`mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-medium ${
              step.state === "done"
                ? "bg-success/20 text-success"
                : step.state === "current"
                  ? "bg-accent text-white"
                  : "bg-control text-ink-secondary"
            }`}
          >
            {step.state === "done" ? <Check size={12} /> : index + 1}
          </span>
          <span className="min-w-0">
            <span className="block text-[12.5px] font-medium text-ink">{step.label}</span>
            <span className="mt-0.5 block truncate text-[11.5px] text-ink-secondary" title={step.detail}>
              {step.detail}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}

/** SIMPLE-COPY 3.1 and A2: the Phone page's How this works, in plain words (a pure component, so tests render every line).
 *  The keep-awake sentence is the full `KEEP_AWAKE_DETAIL`, moved here word for word from the card. */
export const PHONE_HOW_THIS_WORKS_LINES = [
  "Turning this on lets your own devices open Murage from this computer. Murage shows a code, and a device that scans or types it signs in.",
  "Your devices reach Murage through Tailscale, an app that links your own devices privately, or over the same Wi-Fi if you turn that on. Nothing is put on the public internet.",
  "Without Tailscale, a phone on the same Wi-Fi can pair instead. Wi-Fi pairing is not encrypted, so Murage asks first.",
  "Allow remote access gives your devices a secure link with nothing extra to type. The Murage phone app needs it. It stays on until you turn it off, even after a restart.",
  `Keep this computer awake: ${KEEP_AWAKE_DETAIL}`,
  "Remove a device under Paired devices to end its sessions at once.",
] as const;

/** `moved` is the Simple-only sentences that left the card for this explanation, word for word (SIMPLE-COPY 10.2). */
export function PhoneHowThisWorks({ moved = [] }: { moved?: readonly string[] } = {}) {
  return <>{PHONE_HOW_THIS_WORKS_LINES.map((line) => <p key={line}>{line}</p>)}{moved.map((line) => <p key={line}>{line}</p>)}</>;
}

/** The Simple card-2 line (B1): what a scan can do depends on whether the phone app can connect. */
export const QR_LINE_SIMPLE_READY = "Scan with your phone's camera or the Murage app.";
export const QR_LINE_SIMPLE_NOT_READY = "Scan with your phone's camera, or type the code in a browser.";

/** The sentence naming the Tailscale account the phone has to use, or null
 * when the sidecar could not read it, in which case nothing extra is shown. */
export function tailscaleAccountLine(state: Pick<CompanionState, "tailnetLogin"> | null): string | null {
  const login = state?.tailnetLogin?.trim();
  return login ? `On your phone, sign in to Tailscale as ${login}.` : null;
}

function QrLogin({ c, mode, id }: { c: PhoneSetupController; mode?: SettingsMode; id?: string }) {
  const link = c.browserLink;
  const pairing = c.state?.pairing ?? null;
  const appReady = phoneAppReady(c.state, c.remoteAccess);
  const showCode = pairing && (link || (appReady && c.pairingLink));
  const account = tailscaleAccountLine(c.state);
  // The code was already printed here, with nowhere to type it. A person at a
  // second laptop needs the address as much as the digits.
  const typed = typedCodeInstruction(companionDoorUrl(c.browserDoor));
  return (
    <div id={id}>
      {(!showCode || link) && <>
        <div className="text-[13px] text-ink">Scan it, or type the code</div>
        {mode === "simple" ? (
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-secondary">
            {appReady ? QR_LINE_SIMPLE_READY : QR_LINE_SIMPLE_NOT_READY}
          </p>
        ) : (
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-ink-secondary">
            Scan it with the Murage app on your phone, or with your phone's camera, and Murage opens
            signed in. A tablet or another laptop can scan it with its camera and use its browser, and a
            computer with no camera types the code instead. Either way that device has to be signed into
            the same tailnet as this one.
          </p>
        )}
      </>}
      {account && <p className="mt-1.5 text-[12px] leading-relaxed text-ink">{account}</p>}
      {showCode && mode !== "simple" && <PairingGuidance />}
      {showCode ? (
        <div className="mt-3 flex flex-col items-start gap-3 sm:flex-row">
          {link && <div className="rounded-2xl bg-white p-3" aria-label="Browser sign-in QR code">
            <QRCodeSVG value={link} size={148} level="M" bgColor="#ffffff" fgColor="#111111" />
          </div>}
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-medium uppercase tracking-wide text-ink-secondary">
              {link ? "Or type this code" : sw("settings.phone.code.typeTitle")}
            </div>
            <div className="mt-1 font-mono text-[22px] tracking-[0.25em] text-ink">{pairing.code}</div>
            {link && <div className="mt-1 text-[11.5px] leading-relaxed text-ink-secondary">
              {typed.lead}
              {typed.url && <span data-copy-value="address" className="font-mono text-ink">{typed.url}</span>}
              {typed.tail}
            </div>}
            <div className="mt-3 flex items-center gap-1.5">
              <span className="text-[11.5px] text-ink-secondary">
                Expires at {clockTime(pairing.expiresAt)}
                {c.secondsLeft > 0 ? ` · ${c.secondsLeft}s` : ""}
              </span>
              {link && <CopyButton value={link} label="Copy sign-in link" />}
              <button
                onClick={c.refreshCode}
                disabled={c.busy}
                aria-label="Create a new code"
                className="shrink-0 rounded p-1.5 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-40"
              >
                <RefreshCw size={13} />
              </button>
            </div>
          </div>
        </div>
      ) : (
        <button
          // Straight to a pairing window, never through the email sign-in.
          // That flow provisions a hosted internet route, which is a
          // different product decision from "let my own devices reach this
          // machine on my own tailnet" — and this page is entirely the
          // second one. Tailscale when there is a tailnet, the local network
          // when there is not; both open a code without asking for an email.
          onClick={c.tailscaleAvailable ? c.useTailscale : c.useLocal}
          disabled={!c.state?.enabled || c.busy || c.accountBusy}
          className="mt-3 rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-white hover:opacity-90 disabled:opacity-40"
        >
          {c.state?.devices.length ? "Add another device" : "Show me the code"}
        </button>
      )}
      <LanPairing c={c} className="mt-3" />
      {pairing && (
        <ReplaceOldDevice
          candidates={c.state?.replaceCandidates ?? []}
          max={c.state?.maxDevices}
          busy={c.busy}
          onReplace={(id) => void c.act((companion) => companion.revoke(id))}
        />
      )}
    </div>
  );
}

/** The per-phone row shows only when this computer offers share and ask (independent of phone tools) and the sidecar reports the phone's state. */
/** Shown on a device row whose removal has not finished. The row stays until the computer confirms the removal. */
export function RemovalPendingNote({ name, busy, onRetry, status, onCheckAgain }: { name: string; busy: boolean; onRetry: () => void; status?: CompanionRemovalStatus | null; onCheckAgain?: () => void }) {
  // This note is drawn only while the phone is still on the list, so a "removed" step is not the whole removal: its jobs and share-and-ask
  // access may still be live. It says so, and Try again stays.
  const recorded = phoneRemovalOutcome(status);
  const outcome = recorded === "removed" || recorded === "removed-no-notifications" ? "finishing" : recorded;
  if (status) {
    return (
      <div role="status" className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-hairline/40 bg-control/40 p-3">
        <p className="min-w-0 text-[12px] leading-relaxed text-ink-secondary">{t(outcomeKey(outcome))}</p>
        <div className="flex shrink-0 gap-2">
          {outcomeCanCheckAgain(outcome) && onCheckAgain && (
            <button type="button" disabled={busy} onClick={onCheckAgain} aria-label={`${t("phone.removal.checkAgain")}: ${name}`}
              className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] text-ink hover:bg-control disabled:opacity-40">
              {t("phone.removal.checkAgain")}
            </button>
          )}
          <button type="button" disabled={busy} onClick={onRetry} aria-label={`${t("phone.removal.retry")}: ${name}`}
            className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] text-ink hover:bg-control disabled:opacity-40">
            {t("phone.removal.retry")}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div role="status" className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-hairline/40 bg-control/40 p-3">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-ink">{t("phone.removal.pending")}</div>
        <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">{t("phone.removal.pendingBody")}</p>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={onRetry}
        aria-label={`${t("phone.removal.retry")}: ${name}`}
        className="shrink-0 rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] text-ink hover:bg-control disabled:opacity-40"
      >
        {t("phone.removal.retry")}
      </button>
    </div>
  );
}

export function shareAskRowVisible(offered: boolean | null, shareAsk: PhoneDevice["shareAsk"]): boolean {
  return offered === true && shareAsk !== undefined;
}

/** "Share and ask from this phone". The off line appears only once Murage has answered "off"; a phone that was never set up shows the switch off and disabled. */
export function ShareAskRow({
  name,
  shareAsk,
  busy,
  onChange,
}: {
  name: string;
  shareAsk: NonNullable<PhoneDevice["shareAsk"]>;
  busy: boolean;
  onChange: (allowed: boolean) => void;
}) {
  const checked = shareAsk === "on" || shareAsk === "turning-off";
  return (
    <div className="mt-3 border-t border-hairline/30 pt-3">
      <div className="flex items-center justify-between gap-3">
        <div className="text-[12px] text-ink">{t("phone.ask.settingTitle")}</div>
        <Switch
          checked={checked}
          aria-label={`${t("phone.ask.settingTitle")}: ${name}`}
          disabled={busy || shareAsk === "not-set-up" || shareAsk === "turning-off"}
          onClick={() => onChange(!checked)}
        />
      </div>
      {shareAsk === "off" && (
        <div className="mt-0.5 text-[11px] text-ink-secondary">{t("phone.ask.settingOff")}</div>
      )}
    </div>
  );
}

export function CompanionSection({ profileEmail = "", mode, arrival, settingsPage }: { profileEmail?: string; mode?: SettingsMode; settingsPage?: "phone" | "computers"; /** The row a link or a search result named. */ arrival?: string | null }) {
  // SIMPLE-COPY 3 and A11: with no `mode` this renders exactly as it did before; `simple` is the plain page and
  // `advanced` keeps today's text (plus How this works, open).
  const simple = mode === "simple";
  const desktop = useDesktopSurface();
  // Settings clears the anchor as soon as it lands. Keep a requested unavailable row in view.
  const [requested, setRequested] = useState(arrival);
  useEffect(() => { if (arrival) setRequested(arrival); }, [arrival]);
  const c = usePhoneSetupController(profileEmail);
  const state = c.state;
  const [hostedReconnect, setHostedReconnect] = useState(false);
  // Share and ask has its own offer; it does not follow phone tools. The Preview card below asks GET /api/phones/offered
  // (on mount and after each switch) and hands every answer here, so a switch change shows on each device row at once.
  const [shareAskOffered, setShareAskOffered] = useState<boolean | null>(null);
  const onOfferAnswer = (answer: PhoneOfferAnswer | null) => setShareAskOffered(answer?.shareAsk === true);
  // "both": the main switch (the door and remote access). "remote": the
  // separate remote-access switch below, with the door already on.
  const [confirming, setConfirming] = useState<"both" | "remote" | null>(null);
  // The device whose removal is being asked about; nothing is revoked until
  // its confirm button is pressed.
  const [revoking, setRevoking] = useState<string | null>(null);
  // The last recorded removal per device (the answer to Remove, then to Check again).
  const [removals, setRemovals] = useState<Record<string, CompanionRemovalStatus>>({});
  const revokeAndRecord = (deviceId: string) => c.act(async (companion) => {
    const answer = await companion.revoke(deviceId);
    if (answer.removal) setRemovals((current) => ({ ...current, [deviceId]: answer.removal! }));
    return answer;
  });
  const checkAgain = (deviceId: string) => c.act(async (companion) => {
    const recorded = await companion.removalStatus(deviceId);
    setRemovals((current) => ({ ...current, [deviceId]: recorded }));
    return companion.state();
  });
  // Set when the switch is turned on here, cleared once a code was asked for.
  const [codeWanted, setCodeWanted] = useState(false);
  const openCode = c.tailscaleAvailable ? c.useTailscale : c.useLocal;
  useEffect(() => {
    if (!shouldOpenCodeAfterTurnOn(codeWanted, state, c.busy || c.accountBusy)) return;
    setCodeWanted(false);
    openCode();
  }, [codeWanted, state, c.busy, c.accountBusy, openCode]);

  // Settings → this pane, seen FROM a paired device, was a list of things to
  // do to a computer it cannot see: every switch writes over the Electron
  // bridge, which does not exist on this side of the door. The pane goes
  // rather than becoming a disabled copy of itself.
  if (desktop === false) {
    return (
      <Card
        // The exact sentence `RemoteSurface.test.ts` pins across every gated
        // component. It reads as being about phones and is not: this pane is
        // about any device, and the subtitle says so.
        title="Phone setup happens on the computer"
        subtitle="You are already using Murage in a browser. To pair another device (a phone, a tablet, another laptop) or to change how devices reach Murage, open Settings on the computer running it."
      />
    );
  }

  if (desktop !== true) return null;

  const redrawn = settingsPage || (mode && newSettingsPages(desktop));
  const target = Object.entries(PHONE_ROWS).find(([, id]) => id === requested)?.[0];
  const title = target && sw(target === "tools" ? "settings.phone.new" : `settings.phone.${target}`);
  if (!companionBridge()) {
    return <Card title={COMPANION_PAGE_TITLE} subtitle="Open Settings in the Murage desktop app to set this up.">
      {redrawn && title && <div id={requested ?? undefined}>{title}</div>}
    </Card>;
  }

  if (!state) {
    return (
      <Card title={COMPANION_PAGE_TITLE} subtitle="Checking this computer…">
        <Loader2 size={15} className="animate-spin text-ink-secondary" />
      </Card>
    );
  }

  const remote = c.remoteAccess;
  const doorAddress = doorAddressLabel(c.browserDoor);
  const doorUrl = companionDoorUrl(c.browserDoor);
  const steps = webUiSteps({ state, remoteAccess: remote, doorAddress });
  const summaryParts = remoteAccessSummaryParts(remote, doorAddress, "simple");
  const httpsHelp = tailnetHttpsHelp(remote, mode);
  const pairedCount = state.devices.length;
  const accountActionError = companionAccountActionError(c.account, c.accountError);
  const connected = new Set(state.connectedDeviceIds ?? []);
  const activity = [...state.devices]
    .sort((left, right) => right.lastSeenAt - left.lastSeenAt)
    .slice(0, 5);
  const confirm = confirming && (
    <ConfirmRemoteAccess
      busy={c.busy}
      mode={mode}
      from={confirming}
      onCancel={() => setConfirming(null)}
      onConfirm={() => {
        const both = confirming === "both";
        setConfirming(null);
        if (both) {
          setCodeWanted(true);
          void c.act((companion) => turnOnForCode(companion, () => setCodeWanted(false)));
        } else {
          c.setRemoteAccess(true);
        }
      }}
    />
  );

  const missing = target === "awake" ? !state.enabled || state.error || !pairedCount
    : target === "wifi" ? !state.enabled || !state.lanPairing
    : target === "link" && !settingsPage && !state.enabled;
  const unavailable = redrawn && missing && <div id={requested ?? undefined}>
    <Card title={title} subtitle={sw(!state.enabled ? "settings.phone.devicesOff" : state.error ? "settings.phone.devicesUnread"
      : target === "awake" ? "settings.phone.noneOn" : "settings.models.unread")} />
  </div>;
  if (redrawn) return (
    <>
      {confirm}
      {unavailable}
      <PhonePage
        c={c} state={state} arrival={arrival} settingsPage={settingsPage} mode={mode}
        onTurnOn={() => setConfirming("both")} onTurnOff={() => { setCodeWanted(false); void c.act((companion) => turnOffPhoneAccess(companion, remote)); }} onAskLink={() => setConfirming("remote")} openCode={openCode}
        hosted={{ open: hostedReconnect, start: () => { setHostedReconnect(true); c.start(); }, close: () => setHostedReconnect(false) }}
        revoking={revoking} onRevoking={setRevoking} onRemove={(id) => void revokeAndRecord(id)} onCheckRemoval={(id) => void checkAgain(id)} removals={removals}
        shareAskOffered={shareAskOffered} onOfferAnswer={onOfferAnswer} accountActionError={accountActionError}
      />
    </>
  );

  // Legacy search links land on existing content without adding a status message.
  const tools = <PhonePreviewSwitches onAnswer={onOfferAnswer} mode={mode} />;
  const hasAwake = pairedCount > 0 && state.enabled && !state.error;
  const awake = pairedCount > 0 && <KeepAwakeOffer c={c} mode={mode} className="mt-3 border-t border-hairline/30 pt-3" />;
  return (
    <div className="flex flex-col gap-4">
      {confirm}

      {!simple && (
      <div>
        <h2 className="text-[19px] font-semibold text-ink">{COMPANION_PAGE_TITLE}</h2>
        <p className="mt-1 max-w-[560px] text-[13px] leading-relaxed text-ink-secondary">
          Use Murage from any device you own. Hand it work from a phone on the sofa, a laptop in
          another city, or a browser tab next to this one. Over your own tailnet, never the internet.
        </p>
      </div>
      )}

      <Card>
        <div id={target && (!state.enabled || hostedReconnect) ? PHONE_ROWS.wifi : undefined} className="flex items-center justify-between gap-4">
          <div id={target && !hasAwake ? PHONE_ROWS.awake : undefined} className="min-w-0">
            <div className="text-[13px] text-ink">{TURN_ON_LABEL}</div>
            <div className="mt-0.5 text-[11.5px] leading-relaxed text-ink-secondary">
              {mode
                ? turnOnSubtitle({ enabled: state.enabled, doorAddress, remote, lanOn: state.lanPairing?.mode === "lan" }, mode)
                : state.enabled
                  ? TURN_ON_SUBTITLE
                  : TURN_ON_OFF_SUBTITLE_ADVANCED}
            </div>
          </div>
          <Switch
            checked={state.enabled}
            data-setting-control="companion-heading"
            aria-label={`${TURN_ON_LABEL}: ${COMPANION_PAGE_TITLE}`}
            disabled={c.busy}
            onClick={() => {
              if (state.enabled) {
                setCodeWanted(false);
                void c.act((companion) => turnOffPhoneAccess(companion, remote));
              } else {
                setConfirming("both");
              }
            }}
          />
        </div>

        {state.enabled && (httpsHelp ? (
          <TailnetHttpsHelpCard help={httpsHelp} className="mt-4" hideAfter={mode === "simple"} />
        ) : (
          !remote.on && remote.problem && (
            <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-hairline/40 px-3 py-2.5">
              <AlertTriangle size={15} className="mt-0.5 shrink-0 text-ink-secondary" />
              <div className="text-[11.5px] leading-relaxed text-ink-secondary">
                {simple ? REMOTE_PROBLEM_SIMPLE : remote.problem}
                {simple && <> <SetInAdvancedButton anchor="companion-heading" /></>}
              </div>
            </div>
          )
        ))}

        {(c.error || state.error) && (
          <div className="mt-3 text-[12px] text-danger">{c.error ?? state.error}</div>
        )}

        {mode && (
          <HowThisWorks id="phone-how-this-works" mode={mode}>
            {simple && state.pairing && <PairingGuidance />}
            <PhoneHowThisWorks moved={mode === "simple" ? [...(state.enabled && httpsHelp ? [httpsHelp.after] : []), ...(remote.on ? [REMOTE_ON_NOTE_SIMPLE] : [])] : []} />
          </HowThisWorks>
        )}
      </Card>

      {(state.enabled || c.account?.requiresSignIn || hostedReconnect) && (
        <Card title={SIGN_IN_CARD_TITLE}>
          {hostedReconnect ? (
            <PhoneSetupFlowView
              controller={{ ...c, cancel: () => { c.cancel(); setHostedReconnect(false); } }}
              variant="settings"
              onComplete={() => setHostedReconnect(false)}
            />
          ) : (
            <>
              {state.enabled && <QrLogin c={c} mode={mode} id={target ? PHONE_ROWS.wifi : undefined} />}
              {accountActionError && <div className="mt-3 text-[12px] text-danger">{accountActionError}</div>}
              {c.account?.requiresSignIn && (
                <button
                  type="button"
                  disabled={c.busy || c.accountBusy}
                  onClick={() => { setHostedReconnect(true); c.start(); }}
                  className="mt-3 rounded-lg bg-accent px-4 py-2 text-[13px] font-medium text-white hover:opacity-90 disabled:opacity-40"
                >
                  Sign in to pair securely
                </button>
              )}
            </>
          )}
        </Card>
      )}

      <Card title="Status">
        {simple ? (
          <div role="status" className="text-[13px] text-ink">{simpleStatusLine(steps)}</div>
        ) : (
          <StepStrip steps={steps} />
        )}

        <div id={target ? PHONE_ROWS.link : undefined} className="mt-4 flex items-center justify-between gap-4 border-t border-hairline/30 pt-4">
          <div className="min-w-0">
            <div className="text-[13px] text-ink">Allow remote access</div>
            <div className="mt-0.5 text-[11.5px] leading-relaxed text-ink-secondary">
              {simple ? (
                <>
                  {summaryParts.lead}
                  {summaryParts.value && (summaryParts.value === "this computer" ? summaryParts.value : <span data-copy-value="address" className="font-mono text-ink">{summaryParts.value}</span>)}
                  {summaryParts.tail}
                </>
              ) : remoteAccessSummary(remote, doorAddress)}
            </div>
            {!simple && (
            <a
              href="https://tailscale.com/kb/1312/serve"
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-block text-[11.5px] text-accent hover:opacity-80"
            >
              View guide
            </a>
            )}
          </div>
          <Switch
            checked={remote.on}
            aria-label="Allow remote access"
            disabled={c.busy || !state.enabled}
            onClick={() => {
              if (remote.on) c.setRemoteAccess(false);
              else setConfirming("remote");
            }}
          />
        </div>

        {state.enabled && (
          <div className="mt-4 border-t border-hairline/30 pt-4">
            <div className="text-[11px] font-medium uppercase tracking-wide text-ink-secondary">
              Murage address
            </div>
            {doorUrl ? (
              <div className="mt-1.5 flex items-center gap-2">
                <a
                  href={doorUrl}
                  data-copy-value="address"
                  target="_blank"
                  rel="noreferrer"
                  className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-warning hover:underline"
                >
                  {doorUrl}
                </a>
                <CopyButton value={doorUrl} label="Copy address" />
              </div>
            ) : (
              <div className="mt-1.5 text-[12px] text-ink-secondary">
                No address yet. Murage is starting, or Tailscale is not running on this computer.
              </div>
            )}
          </div>
        )}

        {remote.on && !simple && (
          <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5">
            <ShieldCheck size={15} className="mt-0.5 shrink-0 text-warning" />
            <div className="text-[11.5px] leading-relaxed text-ink-secondary">
              {simple ? REMOTE_ON_NOTE_SIMPLE : (
              <>
              Remote access is on. Any device signed into your tailnet can open{" "}
              <span data-copy-value="address" className="font-mono text-ink">{remote.url ?? doorUrl}</span> and, with a code from
              above, sign in. Nothing is exposed to the public internet, and it stays on until you turn
              it off, including after a restart.
              </>
              )}
            </div>
          </div>
        )}

        <div className="mt-3 flex items-center gap-3">
          <button
            onClick={c.refreshTailscale}
            disabled={c.busy}
            className="flex items-center gap-1.5 text-[12px] text-accent hover:opacity-80 disabled:opacity-40"
          >
            <RefreshCw size={12} /> {checkAgainLabel(mode)}
          </button>
        </div>
      </Card>

      <Card
        title="Paired devices"
        subtitle={
          pairedCount
            ? "Removing one ends its sessions immediately."
            : "No devices paired yet."
        }
      >
        {pairedCount > 0 && (
          <ul className="flex flex-col gap-2">
            {state.devices.map((device) => (
              <li key={device.id} className="rounded-xl bg-inset px-3 py-3">
                <div className="flex items-center gap-3">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-control text-ink-secondary">
                    {connected.has(device.id) ? <Monitor size={15} /> : <Smartphone size={15} />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13.5px] font-medium text-ink">{device.name}</div>
                    <div className="text-[11.5px] text-ink-secondary">
                      Added {relative(device.createdAt)} · last seen {relative(device.lastSeenAt)}
                      {connected.has(device.id) ? " · connected now" : ""}
                    </div>
                  </div>
                  {!device.removalPending && (
                    <button
                      disabled={c.busy}
                      onClick={() => setRevoking(device.id)}
                      aria-label={sw("settings.phone.removeName", { name: device.name })}
                      className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded px-2 py-1.5 text-[11.5px] text-ink-secondary hover:bg-control hover:text-danger disabled:opacity-40"
                    >
                      <Trash2 size={14} aria-hidden="true" />{sw("settings.phone.remove")}
                    </button>
                  )}
                </div>
                {device.removalPending && (
                  <RemovalPendingNote
                    name={device.name}
                    busy={c.busy}
                    onRetry={() => void revokeAndRecord(device.id)}
                    status={removals[device.id] ?? null}
                    onCheckAgain={() => void checkAgain(device.id)}
                  />
                )}
                {revoking === device.id && (
                  <RevokeDeviceConfirm
                    name={device.name}
                    busy={c.busy}
                    onCancel={() => setRevoking(null)}
                    onConfirm={() => {
                      setRevoking(null);
                      void revokeAndRecord(device.id);
                    }}
                  />
                )}
                {!device.removalPending && (
                  <>
                <div className="mt-3 flex items-center justify-between gap-3 border-t border-hairline/30 pt-3">
                  <div>
                    <div className="text-[12px] text-ink">Can view and control a bot's computer</div>
                    <div className="mt-0.5 text-[11px] text-ink-secondary">
                      Also lets this device add and change routines.
                    </div>
                  </div>
                  <Switch
                    checked={device.cloudDesktopAccess}
                    aria-label={`Computer view access for ${device.name}`}
                    disabled={c.busy}
                    onClick={() =>
                      void c.act((companion) => companion.cloudDesktop(device.id, !device.cloudDesktopAccess))
                    }
                  />
                </div>
                {shareAskRowVisible(shareAskOffered, device.shareAsk) && (
                  <ShareAskRow
                    name={device.name}
                    shareAsk={device.shareAsk!}
                    busy={c.busy}
                    onChange={(allowed) => void c.act((companion) => companion.shareAsk(device.id, allowed))}
                  />
                )}
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {target && hasAwake ? <div id={PHONE_ROWS.awake}>{awake}</div> : awake}
      </Card>

      {simple ? <details id={PHONE_ROWS.tools} open={target === "tools" || undefined} className="lk-card px-4">
        <summary className="min-h-11 cursor-pointer py-3 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-focus">{sw("settings.phone.new")}</summary>
        <div className="pb-4">{tools}</div>
      </details> : target ? <div id={PHONE_ROWS.tools}>{tools}</div> : tools}

      {!simple && (
      <Card title="Recent activity">
        <div className="-mt-2 mb-3 flex items-center justify-between gap-3">
          <span className="text-[11.5px] text-ink-secondary">
            {activity.length ? "When each device last reached this computer." : "No activity recorded yet."}
          </span>
          <button
            onClick={() => void c.act((companion) => companion.state())}
            disabled={c.busy}
            className="flex shrink-0 items-center gap-1.5 text-[12px] text-accent hover:opacity-80 disabled:opacity-40"
          >
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
        {activity.length > 0 && (
          <ul className="flex flex-col gap-1.5">
            {activity.map((device) => (
              <li key={device.id} className="flex items-baseline justify-between gap-3">
                <span className="truncate text-[12.5px] text-ink">{device.name}</span>
                <span className="shrink-0 text-[11.5px] text-ink-secondary">
                  {connected.has(device.id) ? "connected now" : relative(device.lastSeenAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      )}
    </div>
  );
}
