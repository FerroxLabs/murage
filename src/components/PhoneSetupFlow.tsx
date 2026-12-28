import "@/lib/face-g6b-words";
import { classifyLocalHostname } from "../../shared/local-models";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { ArrowLeft, Check, Loader2, RefreshCw, ShieldCheck, Wifi } from "lucide-react";
import { Button } from "./ui/Button";
import { Card } from "./ui/Card";
import { Dialog } from "./ui/Dialog";
import { EmptyState } from "./ui/EmptyState";
import { Field } from "./ui/Field";
import { Notice } from "./ui/Notice";
import { QRCodeSVG } from "qrcode.react";
import {
  companionPairingAddressText,
  companionPairingLink,
  companionPairingRoute,
  companionPairingRouteIsHosted,
  companionPairingRoutePin,
  companionPairingRoutePinAvailable,
  type CompanionEndpoint,
  type CompanionPairingRoutePin,
  type CompanionPairingRouteMode,
} from "../lib/companion-pairing";
import {
  PHONE_SETUP_PROVISIONING_TIMEOUT_MS,
  claimPhonePairingAttempt,
  closePhonePairingIfOwned,
  closePhonePairingOutcome,
  completePhonePairingAttempt,
  companionPairingMode,
  companionPairingOpenFailure,
  companionStartFailure,
  derivePhoneSetupPhase,
  initialPhoneSetupFlowState,
  keepPhonePairingIfCurrent,
  invalidatePhonePairingAttempt,
  newlyPairedDeviceForFlow,
  normalizePhoneSetupActionError,
  phonePairingCodeVisible,
  phonePairingGate,
  phoneSetupBaseline,
  phoneSetupReducer,
  queuePhonePairingAttempt,
  releasePhonePairingAttempt,
  shouldArmPhoneSetupProvisioningTimeout,
  startNonOverlappingPhoneSetupPoll,
  type PhoneSetupPhase,
  type PhonePairingAttemptLock,
  type PhonePairingAttemptQueue,
} from "../lib/phone-setup";
import { companionBridge } from "../lib/companion-bridge";
import { t } from "../lib/i18n";
import { tailnetHttpsHelp } from "../lib/tailnet-https";
import { useDesktopSurface } from "../lib/use-surface";
import type { CompanionAccountState } from "../types/muragebox";
import { ComputerLimitList } from "./ComputerLimitList";
import { ConnectionDetail } from "./ConnectionDetail";
import { KeepAwakeOffer } from "./KeepAwakeOffer";
import { LanPairing } from "./LanPairing";
import { ReplaceOldDevice } from "./ReplaceOldDevice";
import { TailnetHttpsHelpCard } from "./TailnetHttpsHelp";
import { enterSaves } from "@/lib/composer-enter";

export interface PhoneDevice {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  cloudDesktopAccess: boolean;
  /** The phone holds a key for phone tools (set a passcode, then pair again, when false). Absent from an older sidecar. */
  phoneJobsReady?: boolean;
  /** Share and ask for this phone. Absent from an older sidecar. "turning-off" holds until Murage acknowledges the switch-off. */
  shareAsk?: "on" | "off" | "not-set-up" | "turning-off";
  /** The removal was asked for and has not finished. The computer keeps trying; the row stays until it is really gone. Absent from an older sidecar. */
  removalPending?: boolean;
}

/** P3: one shape for Remove and Check again. `uncertain` means the companion could not tell whether the request landed. */
export interface CompanionRemovalStatus {
  state: "pending" | "removed" | "abandoned" | "unknown";
  notifications: "not-sent" | "harness-queued" | "confirmed" | "abandoned" | "nothing" | "unknown";
  removalId?: string;
  uncertain: boolean;
}

export interface CompanionState {
  /** Set only on the answer to a revoke. */
  removal?: CompanionRemovalStatus;
  enabled: boolean;
  keepAwake: boolean;
  port: number;
  devices: PhoneDevice[];
  /** The companion's device cap. Optional: an older sidecar does not say. */
  maxDevices?: number;
  /** Every paired device, least recently seen first — sent only once the
   * fleet is full, and rendered as "Replace an old device" while a pairing
   * window is open. Empty or absent means there is room. */
  replaceCandidates?: PhoneDevice[];
  connectedDeviceIds?: string[];
  pairing: { code: string; token: string; expiresAt: number } | null;
  addresses?: string[];
  tailscale?: string;
  tailnetName?: string;
  /** The Tailscale account this computer is signed in to, e.g.
   * `sean@example.com`. Absent when the sidecar could not read it. Shown to
   * its owner so the phone signs in to the same one; never logged. */
  tailnetLogin?: string;
  lan?: string | null;
  hosts?: string[];
  endpoints?: CompanionEndpoint[];
  discovery?: { advertising: boolean; name: string };
  /** Where the browser door is answering, or null when it is not listening.
   *
   * Reported by the sidecar (`companion/src/control.ts`) rather than derived
   * here, and that is not fussiness. The door's port is an env override, its
   * scheme decides a cookie attribute rather than describing one, and its
   * dialable host is not its bind host — under `tailscale serve` it binds
   * loopback and answers on the MagicDNS name. Three decisions taken in
   * another process; a renderer that reassembled them would be wrong the
   * first time any one of them changed.
   *
   * Optional because an older sidecar predates the field. Null because a
   * newer one distinguishes "not listening" from "did not say". */
  browser?: CompanionBrowserDoor | null;
  /** Whether `tailscale serve` is in front of the browser door, and what it
   * cost if it is not.
   *
   * `on` is the only field that says the secure address is live — it is true
   * only when serve is running AND the sidecar was told about it, because a
   * proxy the door does not know about produces the exact bug this feature
   * was built to fix: a link advertising the door's own socket behind a
   * certificate that does not cover it. `desired` is what the user asked for,
   * and it differs from `on` while a toggle is failing. */
  remoteAccess?: CompanionRemoteAccess;
  /** Where the device door listens. `lan` is plain HTTP on the local network. */
  deviceDoor?: { mode: "off" | "lan" | "tailnet" | "loopback"; unencrypted: boolean };
  /** Pairing over the local network is a choice (audit C6). `on` when the door
   * is there; `note` is "narrowed" once, for an install that never chose and
   * has phones paired, until they choose. */
  lanPairing?: { on: boolean; chosen: boolean; mode: string | null; unencrypted: boolean; note: "narrowed" | null };
  error?: string;
}

/** The state of the secure address in front of the door. */
export interface CompanionRemoteAccess {
  on: boolean;
  desired: boolean;
  /** `https://<name>` when serve is fronting the door, else null. */
  url: string | null;
  /** Whether the Tailscale CLI could be found at all. Null until asked. */
  available: boolean | null;
  reason: "missing" | "logged-out" | "no-certificates" | "conflict" | "unsupported" | "failed" | null;
  /** The honest sentence, when there is one. */
  problem: string | null;
}

/** Where a phone points its browser to reach this computer. */
export interface CompanionBrowserDoor {
  scheme: "http" | "https";
  host: string;
  port: number;
}

/** The default port for a scheme, which a URL does not spell out. */
const DEFAULT_PORT: Record<CompanionBrowserDoor["scheme"], number> = { http: 80, https: 443 };

/**
 * The link a phone actually follows: `<scheme>://<host>:<port>/enter#<token>`.
 *
 * This is the other half of `companionPairingLink`, and it exists because
 * that one hands out a `murage://` URL for an app this repository no longer
 * contains. Scanning it on a phone opens nothing. The browser door's
 * first-contact page is a real destination that a real camera app can open,
 * and this is its address.
 *
 * The credential rides in the **fragment**, which is the entire security
 * design of `/enter` and not a formatting choice. A fragment is never sent to
 * a server, so it cannot reach an access log, a proxy, or a `Referer` header —
 * and the page's first act, before any network call, is to strip it out of
 * the address bar and the session history. Putting the same token in a query
 * string would undo all of that silently.
 *
 * Everything is validated before a URL is built, on the same principle
 * `companionPairingLink` uses: a malformed link is a QR code someone points a
 * phone at and gets a blank page from, with no way to tell what went wrong.
 * `null` is a state the caller can render — "the door is not ready" — and a
 * broken string is not.
 */
export function companionBrowserLink(
  door: CompanionBrowserDoor | null | undefined,
  token: string | undefined | null,
): string | null {
  const origin = companionDoorUrl(door);
  if (!origin || !token) return null;
  // The same token the pairing window issued, and the same shape `devices.ts`
  // will accept at `POST /session`. Checked here so a phone is never sent to
  // a page that can only tell it the code is wrong.
  if (!/^murage_pair_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return `${origin}/enter#${token}`;
}

/** The address to READ OUT to somebody sitting at another computer.
 *
 * The door's own origin, with no path and no credential in it. That is not a
 * simplification of `/enter`: any HTML GET without a session answers 401 with
 * the sign-in page, and that page carries the typed-code field
 * (`signInPage` / `codeEntryMarkup` in `companion/src/browser.ts`). So the
 * origin IS the instruction — open it, type the six digits. `/enter` is for
 * the QR, whose token rides in the fragment; a keyboard sent there reaches
 * the same field by a longer road.
 *
 * Validated for the same reason `companionBrowserLink` is: the host arrives
 * over IPC from the sidecar, and one `/` or `@` in it turns an address
 * somebody is about to type into a different machine's.
 */
export function companionDoorUrl(door: CompanionBrowserDoor | null | undefined): string | null {
  if (!door) return null;
  if (door.scheme !== "http" && door.scheme !== "https") return null;
  if (!Number.isInteger(door.port) || door.port < 1 || door.port > 65_535) return null;
  const host = door.host.trim();
  if (!host || /[\s/\\?#@]/.test(host)) return null;
  // A bare IPv6 literal has colons of its own and has to be bracketed, or the
  // first one reads as the port separator.
  const dialable = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const port = door.port === DEFAULT_PORT[door.scheme] ? "" : `:${door.port}`;
  return `${door.scheme}://${dialable}${port}`;
}

/** A loopback link opened on another device would point back to that device. */
export function phonePageDoor(door: CompanionBrowserDoor | null | undefined): CompanionBrowserDoor | null {
  const url = companionDoorUrl(door);
  if (!url || !door) return null;
  try {
    const name = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return classifyLocalHostname(name) === "loopback" ? null : door;
  } catch { return null; }
}

/** The second way in, said in the order a person needs it: where to go, then
 * what to type.
 *
 * There are two routes through the same single-use credential and only one of
 * them was ever named on screen. A laptop cannot photograph its own screen and
 * a browser pointed at a cloud instance has no camera at all, so "scan this"
 * is not advice either of them can take. The typed field has been on the
 * door's pages since the browser door learned to accept six digits; this is
 * the desktop finally admitting it exists.
 *
 * Split into parts rather than one string so the address can be rendered as
 * an address. Joined, it is one sentence — this is a step in a flow, not
 * documentation.
 */
export function typedCodeInstruction(doorUrl: string | null): {
  lead: string;
  url: string | null;
  tail: string;
} {
  // No address to give yet — the door is still coming up, or this is the
  // local-network fallback. Still say the code can be typed, because the
  // alternative is the old dead end where the only named route was a camera.
  if (!doorUrl) return { lead: t("ux.face-g6b.pair.noCamera"), url: null, tail: "" };
  return { lead: t("ux.face-g6b.pair.open") + " ", url: doorUrl, tail: " " + t("ux.face-g6b.pair.type") };
}

export type CompanionBridge = {
  state: () => Promise<CompanionState>;
  start: () => Promise<CompanionState>;
  stop: () => Promise<CompanionState>;
  keepAwake: (enabled: boolean) => Promise<CompanionState>;
  /** Pair over the local network (not encrypted), or stop. */
  lanPairing: (enabled: boolean) => Promise<CompanionState>;
  pairing: (open: boolean, expectedToken?: string) => Promise<CompanionState>;
  cloudDesktop: (deviceId: string, allowed: boolean) => Promise<CompanionState>;
  /** Switch share and ask on or off for one phone. Off answers "off" only once Murage has acknowledged it. */
  shareAsk: (deviceId: string, allowed: boolean) => Promise<CompanionState>;
  /** Removes a phone. The answer carries `removal`: the recorded steps, and `uncertain` when the request may have landed without a reply. */
  revoke: (deviceId: string) => Promise<CompanionState>;
  /** Check again: reads the recorded removal of one phone (read only; still answers after the device row is gone). */
  removalStatus: (deviceId: string) => Promise<CompanionRemovalStatus>;
  /** Re-read Tailscale now, rather than trusting what was true at boot.
   *
   * The sidecar used to read the MagicDNS name once at startup and cache it
   * for the process lifetime, so bringing Tailscale up after Murage was
   * already running left the tailnet route reading as permanently
   * unavailable. The door back in exists as of the #669 port; this is the
   * declaration that lets the renderer actually open it. */
  refreshTailscale: () => Promise<CompanionState>;
  /** Put `tailscale serve` in front of the door — or take it away.
   *
   * The main process does both halves: the serve config AND the door's bind,
   * because they are one decision. It refuses rather than overwriting a serve
   * config somebody else set up. */
  remoteAccess: (enabled: boolean) => Promise<CompanionState>;
};

type AccountBridge = NonNullable<NonNullable<Window["muragebox"]>["companionAccount"]>;
type StateBridge<T> = { state: () => Promise<T> };
const DIRECT_PAIRING_UNAVAILABLE =
  "Direct Wi-Fi pairing isn’t available on this computer right now. Connect this computer to Wi-Fi, then try again.";
/** Shown when Cancel could not close the pairing window, so the code may still pair a phone until it expires. */
export const PAIRING_STILL_OPEN = "The pairing code is still open. Try closing it again, or it will expire on its own.";
const PROTECTED_PAIRING_UNAVAILABLE =
  "The HTTPS pairing route became unavailable. Check secure access, then create a new code.";

interface OwnedCompanionPairingRoutePin extends CompanionPairingRoutePin {
  generation: number;
  token: string;
}

interface PhonePairingRequest {
  routeMode: CompanionPairingRouteMode;
  accountOverride?: CompanionAccountState | null;
  generation: number;
}

/** Before the main process has answered. Not "off": nothing has been asked
 * yet, and rendering a confident "off" for an unasked question is how the
 * readiness panel came to tell a phone that its own working tailnet did not
 * exist. */
export const REMOTE_ACCESS_UNKNOWN: CompanionRemoteAccess = {
  on: false,
  desired: false,
  url: null,
  available: null,
  reason: null,
  problem: null,
};

export { companionBridge };

export const companionAccountBridge = (): AccountBridge | null =>
  // SAFETY: Electron exposes only these account operations and never sends credentials to the renderer.
  (globalThis as { muragebox?: { companionAccount?: AccountBridge } }).muragebox?.companionAccount ?? null;

export const loadCompanionBridgeState = async (
  companion: StateBridge<CompanionState> | null,
  remote: StateBridge<CompanionAccountState> | null,
): Promise<{ companion: CompanionState | null; account: CompanionAccountState | null }> => {
  const [companionResult, accountResult] = await Promise.allSettled([
    companion ? Promise.resolve().then(() => companion.state()) : Promise.resolve(null),
    remote ? Promise.resolve().then(() => remote.state()) : Promise.resolve(null),
  ]);
  return {
    companion: companionResult.status === "fulfilled" ? companionResult.value : null,
    account: accountResult.status === "fulfilled" ? accountResult.value : null,
  };
};

export interface CompanionStateMutationEpoch {
  current: number;
}

/** Polls capture the epoch before reading. A mutation advances it both before
 * and after the IPC call, invalidating snapshots taken before or during that
 * mutation while leaving the independently loaded account result usable. */
export const mutateCompanionBridgeState = async <State,>(
  epoch: CompanionStateMutationEpoch,
  mutate: () => Promise<State>,
): Promise<State> => {
  epoch.current += 1;
  try {
    return await mutate();
  } finally {
    epoch.current += 1;
  }
};

export const companionStateRefreshIsCurrent = (
  epoch: CompanionStateMutationEpoch,
  refreshEpoch: number,
): boolean => epoch.current === refreshEpoch;

export const shouldHydrateCompanionEmail = (
  userEdited: boolean,
  account: CompanionAccountState,
): boolean => !userEdited && Boolean(account.email);

export const companionAccountActionError = (
  account: CompanionAccountState | null,
  actionError: string | null,
): string | null => {
  if (actionError) return actionError;
  return account?.status === "signed-out" ? account.message ?? null : null;
};

export interface PhoneSetupController {
  state: CompanionState | null;
  account: CompanionAccountState | null;
  phase: PhoneSetupPhase;
  email: string;
  code: string;
  codeSent: boolean;
  busy: boolean;
  accountBusy: boolean;
  error: string | null;
  pairingCloseFailed: boolean;
  retryPairingClose: () => void;
  accountError: string | null;
  pairingLink: string | null;
  secondsLeft: number;
  address: string | undefined;
  /** What to read out: https://host for a hosted route, host:port otherwise. */
  addressText: string | null;
  /** The hosted route needs only the typed code, no direct address. */
  routeHosted: boolean;
  pairingPort: number;
  hostedReady: boolean;
  localFallback: boolean;
  tailscaleFallback: boolean;
  tailscaleAvailable: boolean;
  /** The `/enter#<token>` URL a phone's camera can open, or null while there
   * is no pairing window or no door to send it to. */
  browserLink: string | null;
  /** Where the door is answering, for saying so honestly before there is a
   * link to show. */
  browserDoor: CompanionBrowserDoor | null;
  /** The secure address in front of the door, as it actually is. */
  remoteAccess: CompanionRemoteAccess;
  /** Turn the secure address on or off. */
  setRemoteAccess: (enabled: boolean) => void;
  pairingExpired: boolean;
  setupTimedOut: boolean;
  setEmail: (email: string) => void;
  setCode: (code: string) => void;
  changeEmail: () => void;
  start: () => void;
  useLocal: () => void;
  askWifi: () => void;
  /** The warning that Wi-Fi pairing is not encrypted is showing. */
  lanPrompt: boolean;
  /** Turn Wi-Fi pairing on, then carry on with the pairing that asked for it. */
  confirmLan: () => void;
  dismissLan: () => void;
  useTailscale: () => void;
  requestCode: () => void;
  verifyCode: () => void;
  retryAccount: () => void;
  cancel: () => void;
  /** Ask the sidecar to look for Tailscale again, and to move the browser
   * door onto the tailnet if it has appeared since startup. */
  refreshTailscale: () => void;
  refreshCode: () => void;
  finish: () => void;
  skip: () => void;
  act: (call: (companion: CompanionBridge) => Promise<CompanionState>) => Promise<void>;
  accountAct: (call: (remote: AccountBridge) => Promise<CompanionAccountState>) => Promise<void>;
}

export function usePhoneSetupController(profileEmail = ""): PhoneSetupController {
  const [state, setState] = useState<CompanionState | null>(null);
  const [account, setAccount] = useState<CompanionAccountState | null>(null);
  const [email, setEmailState] = useState(profileEmail);
  const [code, setCodeState] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [pairingBusy, setPairingBusy] = useState(false);
  const [accountBusy, setAccountBusy] = useState(false);
  const [provisioning, setProvisioning] = useState(false);
  const [setupTimedOut, setSetupTimedOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [flow, dispatchFlow] = useReducer(phoneSetupReducer, initialPhoneSetupFlowState);
  const emailEdited = useRef(false);
  const pairingUiOwner = useRef<PhonePairingAttemptLock>({ generation: null });
  const pairingAttemptQueue = useRef<PhonePairingAttemptQueue<PhonePairingRequest>>({
    active: null,
    pending: null,
  });
  const runPairingAttemptRef = useRef<(request: PhonePairingRequest) => Promise<void>>(
    async () => {},
  );
  const pairingRoutePinRef = useRef<OwnedCompanionPairingRoutePin | null>(null);
  const [pairingRoutePinState, setPairingRoutePinState] =
    useState<OwnedCompanionPairingRoutePin | null>(null);
  const setupGeneration = useRef(0);
  const mounted = useRef(true);
  const companionMutationEpoch = useRef(0);
  // Closing the pairing window can fail (the helper says so). The screen must not look cancelled while the code still pairs a phone.
  const [pairingCloseFailed, setPairingCloseFailed] = useState(false);
  const lastPairingClose = useRef<{ snapshot: CompanionState; companion: NonNullable<ReturnType<typeof companionBridge>>; mayClose: () => boolean } | null>(null);
  const closeOwnedPairing = useCallback(async (snapshot: CompanionState, companion: NonNullable<ReturnType<typeof companionBridge>>, mayClose: () => boolean) => {
    lastPairingClose.current = { snapshot, companion, mayClose };
    setPairingCloseFailed(false);
    const outcome = await closePhonePairingOutcome(
      snapshot,
      () => companion.state(),
      () => mutateCompanionBridgeState(companionMutationEpoch, () => companion.pairing(false, snapshot.pairing?.token)),
      mayClose,
    );
    if (outcome === "failed") { setPairingCloseFailed(true); setError(PAIRING_STILL_OPEN); }
    else { lastPairingClose.current = null; setError((current) => (current === PAIRING_STILL_OPEN ? null : current)); }
    return outcome;
  }, []);
  const retryPairingClose = useCallback(() => {
    const last = lastPairingClose.current;
    if (last) void closeOwnedPairing(last.snapshot, last.companion, last.mayClose);
  }, [closeOwnedPairing]);
  const loadInFlight = useRef<Promise<void> | null>(null);

  const publishPairingRoutePin = useCallback((pin: OwnedCompanionPairingRoutePin | null) => {
    pairingRoutePinRef.current = pin;
    setPairingRoutePinState(pin);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      setupGeneration.current += 1;
    };
  }, []);

  const load = useCallback((): Promise<void> => {
    if (loadInFlight.current) return loadInFlight.current;
    const refreshEpoch = companionMutationEpoch.current;
    const pending = (async () => {
      const next = await loadCompanionBridgeState(companionBridge(), companionAccountBridge());
      if (!mounted.current) return;
      if (
        next.companion
        && companionStateRefreshIsCurrent(companionMutationEpoch, refreshEpoch)
      ) {
        setState(next.companion);
      }
      if (next.account) {
        setAccount(next.account);
        if (shouldHydrateCompanionEmail(emailEdited.current, next.account)) {
          setEmailState(next.account.email ?? "");
        }
      }
    })().finally(() => {
      if (loadInFlight.current === pending) loadInFlight.current = null;
    });
    loadInFlight.current = pending;
    return pending;
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!emailEdited.current && profileEmail) setEmailState(profileEmail);
  }, [profileEmail]);

  const act = useCallback(async (call: (companion: CompanionBridge) => Promise<CompanionState>) => {
    const companion = companionBridge();
    if (!companion) return;
    setActionBusy(true);
    setError(null);
    try {
      const next = await mutateCompanionBridgeState(
        companionMutationEpoch,
        () => call(companion),
      );
      if (mounted.current) setState(next);
    } catch (cause) {
      if (mounted.current) setError(
        normalizePhoneSetupActionError(
          cause,
          "Phone access could not be updated. Open Advanced & troubleshooting and try again.",
        ),
      );
      // Whatever half of the action ran, the switches show what is running
      // now, not what was true before it.
      const fresh = await companion.state().catch(() => null);
      if (fresh && mounted.current) setState(fresh);
    } finally {
      if (mounted.current) setActionBusy(false);
    }
  }, []);

  const accountAct = useCallback(
    async (call: (remote: AccountBridge) => Promise<CompanionAccountState>) => {
      const remote = companionAccountBridge();
      if (!remote) return;
      setAccountBusy(true);
      setAccountError(null);
      try {
        const next = await mutateCompanionBridgeState(
          companionMutationEpoch,
          () => call(remote),
        );
        if (!mounted.current) return;
        setAccount(next);
        await load();
      } catch (cause) {
        if (mounted.current) setAccountError(normalizePhoneSetupActionError(
          cause,
          "Secure phone access could not be updated. Try again.",
        ));
      } finally {
        if (mounted.current) setAccountBusy(false);
      }
    },
    [load],
  );

  const runPairingAttempt = useCallback(
    async ({ routeMode, accountOverride, generation }: PhonePairingRequest) => {
      const finishAttempt = () => {
        if (releasePhonePairingAttempt(pairingUiOwner.current, generation) && mounted.current) {
          setPairingBusy(false);
        }
        const next = completePhonePairingAttempt(pairingAttemptQueue.current, generation);
        if (next) void runPairingAttemptRef.current(next);
      };
      const isCurrent = () => mounted.current && setupGeneration.current === generation;
      if (!isCurrent()) {
        finishAttempt();
        return;
      }
      const companion = companionBridge();
      if (!companion) {
        if (mounted.current && setupGeneration.current === generation) {
          setError("Phone setup is only available in the desktop app.");
        }
        finishAttempt();
        return;
      }
      const staleAttemptMayClose = () => {
        const activePin = pairingRoutePinRef.current;
        return !activePin || activePin.generation === generation;
      };
      const previousPin = pairingRoutePinRef.current;
      if (previousPin && previousPin.generation !== generation) {
        publishPairingRoutePin(null);
        setState((current) => current?.pairing?.token === previousPin.token
          ? { ...current, pairing: null }
          : current);
      }
      setError(null);
      try {
        const started = state?.enabled
          ? await companion.state()
          : await mutateCompanionBridgeState(
              companionMutationEpoch,
              () => companion.start(),
            );
        if (!isCurrent()) return;
        setState(started);
        const startFailure = companionStartFailure(started);
        if (startFailure) {
          setProvisioning(false);
          setError(startFailure);
          dispatchFlow({ type: "reset" });
          return;
        }
        const explicitRoute = routeMode !== "automatic";
        const gate = phonePairingGate(accountOverride ?? account, started, explicitRoute);
        if (gate !== "open") {
          setProvisioning(gate === "wait" || gate === "start");
          return;
        }
        if (explicitRoute && !companionPairingRoute(started, routeMode)) {
          setProvisioning(false);
          setError(routeMode === "tailscale"
            ? "Tailscale pairing isn’t available right now. Make sure Tailscale is connected and MagicDNS is on."
            : DIRECT_PAIRING_UNAVAILABLE);
          dispatchFlow({ type: "reset" });
          return;
        }
        const paired = await keepPhonePairingIfCurrent(
          () => mutateCompanionBridgeState(
            companionMutationEpoch,
            () => companion.pairing(true),
          ),
          (opened) => closePhonePairingIfOwned(
            opened,
            () => companion.state(),
            () => mutateCompanionBridgeState(
              companionMutationEpoch,
              () => companion.pairing(false, opened.pairing?.token),
            ),
            staleAttemptMayClose,
          ),
          isCurrent,
        );
        if (!paired) return;

        const pairingWindow = paired.pairing;
        const pairingFailure = companionPairingOpenFailure(
          paired,
          started.pairing?.token ?? null,
        );
        const routePin = pairingFailure ? null : companionPairingRoutePin(paired, routeMode);
        if (pairingFailure || !routePin || !pairingWindow) {
          await closePhonePairingIfOwned(
            paired,
            () => companion.state(),
            () => mutateCompanionBridgeState(
              companionMutationEpoch,
              () => companion.pairing(false, paired.pairing?.token),
            ),
            isCurrent,
          );
          if (!isCurrent()) return;
          publishPairingRoutePin(null);
          setState({ ...paired, pairing: null });
          setProvisioning(false);
          setError(pairingFailure ?? (routeMode === "local"
            ? DIRECT_PAIRING_UNAVAILABLE
            : routeMode === "tailscale"
              ? "Tailscale pairing isn’t available right now. Make sure Tailscale is connected and MagicDNS is on."
              : PROTECTED_PAIRING_UNAVAILABLE));
          dispatchFlow({ type: "reset" });
          return;
        }
        publishPairingRoutePin({
          ...routePin,
          generation,
          token: pairingWindow.token,
        });
        setState(paired);
        setProvisioning(false);
        setSetupTimedOut(false);
        dispatchFlow({
          type: "pairing-opened",
          deviceIds: paired.devices.map((device) => device.id),
        });
      } catch (cause) {
        if (!isCurrent()) return;
        publishPairingRoutePin(null);
        setProvisioning(false);
        setError(normalizePhoneSetupActionError(
          cause,
          "Phone pairing could not be prepared. Open Advanced & troubleshooting and try again.",
        ));
        dispatchFlow({ type: "reset" });
      } finally {
        finishAttempt();
      }
    },
    [account, publishPairingRoutePin, state],
  );

  useLayoutEffect(() => {
    runPairingAttemptRef.current = runPairingAttempt;
  }, [runPairingAttempt]);

  const openPairing = useCallback((
    routeMode: CompanionPairingRouteMode,
    accountOverride?: CompanionAccountState | null,
    generation = setupGeneration.current,
  ) => {
    const request = { routeMode, accountOverride, generation };
    const decision = queuePhonePairingAttempt(pairingAttemptQueue.current, request);
    if (decision === "duplicate") return;
    claimPhonePairingAttempt(pairingUiOwner.current, generation);
    setPairingBusy(true);
    if (decision === "start") void runPairingAttemptRef.current(request);
  }, []);

  const start = useCallback(() => {
    const baseline = phoneSetupBaseline(state?.devices ?? null);
    if (!baseline) return;
    const generation = ++setupGeneration.current;
    dispatchFlow({ type: "start", deviceIds: baseline });
    setError(null);
    setAccountError(null);
    setSetupTimedOut(false);
    if (
      phonePairingGate(account, state, false) === "open"
      || (account?.available && (account.status === "ready" || account.status === "connecting"))
    ) {
      setProvisioning(true);
      void openPairing("automatic", account, generation);
    }
  }, [account, openPairing, state]);

  const startLocal = useCallback(() => {
    const baseline = phoneSetupBaseline(state?.devices ?? null);
    if (!baseline) return;
    if (!flow.active) {
      dispatchFlow({ type: "start", deviceIds: baseline });
    }
    const generation = ++setupGeneration.current;
    dispatchFlow({ type: "use-local" });
    setProvisioning(true);
    setSetupTimedOut(false);
    setAccountError(null);
    void openPairing("local", undefined, generation);
  }, [flow.active, openPairing, state?.devices]);

  // The local network is plain HTTP, so the door is not there until the person
  // says so (audit C6): ask first, with the warning, then pair.
  const [lanPrompt, setLanPrompt] = useState<"pair" | "enable" | null>(null);
  const lanOff = state?.lanPairing ? !state.lanPairing.on : false;
  const useLocal = useCallback(() => {
    if (lanOff) { setLanPrompt("pair"); return; }
    startLocal();
  }, [lanOff, startLocal]);
  const confirmLan = useCallback(() => {
    const carryOn = lanPrompt === "pair";
    setLanPrompt(null);
    void act((companion) => companion.lanPairing(true)).then(() => { if (carryOn) startLocal(); });
  }, [act, lanPrompt, startLocal]);
  const dismissLan = useCallback(() => setLanPrompt(null), []);

  const useTailscale = useCallback(() => {
    const baseline = phoneSetupBaseline(state?.devices ?? null);
    if (!baseline) return;
    if (!flow.active) {
      dispatchFlow({ type: "start", deviceIds: baseline });
    }
    const generation = ++setupGeneration.current;
    dispatchFlow({ type: "use-tailscale" });
    setProvisioning(true);
    setSetupTimedOut(false);
    setAccountError(null);
    void openPairing("tailscale", undefined, generation);
  }, [flow.active, openPairing, state?.devices]);

  const requestCode = useCallback(() => {
    const remote = companionAccountBridge();
    const normalized = email.trim().toLowerCase();
    if (!remote || !normalized) return;
    const generation = setupGeneration.current;
    setAccountBusy(true);
    setAccountError(null);
    void remote
      .requestCode(normalized)
      .then((next) => {
        if (!mounted.current || setupGeneration.current !== generation) return;
        setAccount(next);
        setCodeSent(true);
      })
      .catch((cause: unknown) => {
        if (!mounted.current || setupGeneration.current !== generation) return;
        setAccountError(
          normalizePhoneSetupActionError(cause, "We could not send the code. Try again."),
        );
      })
      .finally(() => {
        if (mounted.current && setupGeneration.current === generation) setAccountBusy(false);
      });
  }, [email]);

  const verifyCode = useCallback(() => {
    const remote = companionAccountBridge();
    const normalized = email.trim().toLowerCase();
    if (!remote || code.length !== 8) return;
    const generation = setupGeneration.current;
    setAccountBusy(true);
    setProvisioning(true);
    setSetupTimedOut(false);
    setAccountError(null);
    void mutateCompanionBridgeState(
      companionMutationEpoch,
      () => remote.verifyCode(normalized, code),
    )
      .then(async (next) => {
        if (!mounted.current || setupGeneration.current !== generation) return;
        setAccount(next);
        setCodeState("");
        setCodeSent(false);
        await openPairing("automatic", next, generation);
      })
      .catch((cause: unknown) => {
        if (!mounted.current || setupGeneration.current !== generation) return;
        setProvisioning(false);
        setAccountError(
          normalizePhoneSetupActionError(cause, "That code could not be verified. Try again."),
        );
      })
      .finally(() => {
        if (mounted.current && setupGeneration.current === generation) setAccountBusy(false);
      });
  }, [code, email, openPairing]);

  const retryAccount = useCallback(() => {
    const remote = companionAccountBridge();
    if (!remote) return;
    const baseline = flow.active ? phoneSetupBaseline(state?.devices ?? null) : null;
    const generation = ++setupGeneration.current;
    if (baseline) dispatchFlow({ type: "start", deviceIds: baseline });
    setAccountBusy(true);
    setProvisioning(true);
    setSetupTimedOut(false);
    setAccountError(null);
    void mutateCompanionBridgeState(
      companionMutationEpoch,
      () => remote.retry(),
    )
      .then(async (next) => {
        if (!mounted.current || setupGeneration.current !== generation) return;
        setAccount(next);
        if (flow.active) await openPairing("automatic", next, generation);
        else {
          await load();
          if (mounted.current && setupGeneration.current === generation) setProvisioning(false);
        }
      })
      .catch((cause: unknown) => {
        if (!mounted.current || setupGeneration.current !== generation) return;
        setProvisioning(false);
        setAccountError(
          normalizePhoneSetupActionError(cause, "Secure access could not be restored. Try again."),
        );
      })
      .finally(() => {
        if (mounted.current && setupGeneration.current === generation) setAccountBusy(false);
      });
  }, [flow.active, load, openPairing, state?.devices]);

  const phase = derivePhoneSetupPhase(flow, {
    accountStatus: account?.available ? account.status : "unavailable",
    accountBusy,
    provisioning,
    provisioningTimedOut: setupTimedOut,
    pairingOpen: Boolean(
      state?.pairing
      && pairingRoutePinState?.token === state.pairing.token,
    ),
  });

  useEffect(() => {
    if (
      !flow.active
      || flow.localFallback
      || flow.tailscaleFallback
      || !account
      || (account.available && account.status !== "signed-out" && account.status !== "error")
    ) {
      return;
    }
    setProvisioning(false);
  }, [account, flow.active, flow.localFallback, flow.tailscaleFallback]);

  useEffect(() => {
    if (!shouldArmPhoneSetupProvisioningTimeout(flow, {
      provisioning,
      provisioningTimedOut: setupTimedOut,
    })) return;
    const timer = window.setTimeout(() => {
      const timedOutGeneration = setupGeneration.current;
      setupGeneration.current += 1;
      invalidatePhonePairingAttempt(pairingAttemptQueue.current, timedOutGeneration);
      releasePhonePairingAttempt(pairingUiOwner.current, timedOutGeneration);
      setPairingBusy(false);
      setAccountBusy(false);
      setProvisioning(false);
      setSetupTimedOut(true);
    }, PHONE_SETUP_PROVISIONING_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [flow, provisioning, setupTimedOut]);

  useEffect(() => {
    const pin = pairingRoutePinState;
    if (!pin || !state) return;
    if (!state.pairing) {
      publishPairingRoutePin(null);
      return;
    }

    const tokenMatches = state.pairing.token === pin.token;
    const routeAvailable = companionPairingRoutePinAvailable(state, pin);
    if (tokenMatches && routeAvailable) return;

    const companion = companionBridge();
    if (setupGeneration.current === pin.generation) setupGeneration.current += 1;
    invalidatePhonePairingAttempt(pairingAttemptQueue.current, pin.generation);
    releasePhonePairingAttempt(pairingUiOwner.current, pin.generation);
    setPairingBusy(false);
    publishPairingRoutePin(null);
    setState((current) => current ? { ...current, pairing: null } : current);
    setProvisioning(false);
    setSetupTimedOut(false);
    setError(tokenMatches
      ? PROTECTED_PAIRING_UNAVAILABLE
      : "The pairing code changed before setup finished. Create a new code and try again.");
    dispatchFlow({ type: "reset" });

    if (tokenMatches && companion && state) {
      void closeOwnedPairing(state, companion, () => {
        const activePin = pairingRoutePinRef.current;
        return !activePin || activePin.generation === pin.generation;
      });
    }
  }, [pairingRoutePinState, publishPairingRoutePin, state]);

  useEffect(() => {
    if (!state) return;
    const device = newlyPairedDeviceForFlow(flow, state.devices);
    if (device) dispatchFlow({ type: "paired", deviceName: device.name });
  }, [flow, state]);

  useEffect(() => {
    if (
      !flow.active ||
      flow.localFallback ||
      flow.tailscaleFallback ||
      flow.pairingAttempted ||
      setupTimedOut ||
      !state ||
      phonePairingGate(account, state, false) !== "open"
    ) {
      return;
    }
    void openPairing("automatic");
  }, [account, flow.active, flow.localFallback, flow.pairingAttempted, flow.tailscaleFallback, openPairing, setupTimedOut, state]);

  const shouldPoll = flow.active || Boolean(state?.pairing);
  useEffect(() => {
    return startNonOverlappingPhoneSetupPoll(
      () => {
        setNow(Date.now());
        return load();
      },
      shouldPoll ? 1_000 : 10_000,
    );
  }, [load, shouldPoll]);

  const pairingRouteMode: CompanionPairingRouteMode = flow.localFallback
    ? "local"
    : flow.tailscaleFallback
      ? "tailscale"
      : "automatic";
  const pairingRoute = useMemo(
    () => {
      if (!state) return null;
      if (state.pairing) {
        return pairingRoutePinState?.token === state.pairing.token
          ? pairingRoutePinState.route
          : null;
      }
      return companionPairingRoute(state, pairingRouteMode);
    },
    [pairingRouteMode, pairingRoutePinState, state],
  );
  const pairingLink = useMemo(() => {
    if (!state?.pairing || !pairingRoute) return null;
    return companionPairingLink({
      ...pairingRoute,
      code: state.pairing.code,
      token: state.pairing.token,
      name: state.discovery?.name,
    });
  }, [pairingRoute, state]);

  /** The URL the QR should carry. Built from the door the sidecar reported
   * and the token the pairing window just issued — never from the route the
   * `murage://` link uses, which addresses the device port and an app that
   * is not in this repository. */
  const browserLink = useMemo(
    () => companionBrowserLink(state?.browser, state?.pairing?.token),
    [state],
  );

  /** Look for Tailscale again, now.
   *
   * The sidecar reads the MagicDNS name at boot, and installing or signing
   * into Tailscale afterwards used to leave a perfectly working tailnet
   * reading as permanently unavailable. This asks again — and the sidecar
   * moves the browser door onto the tailnet in the same call, because a
   * correctly spelled name for a door still on loopback is not the fix
   * anybody wanted. */
  const refreshTailscale = useCallback(() => {
    void act((companion) => companion.refreshTailscale());
  }, [act]);

  const cancel = useCallback(() => {
    const cancelledGeneration = setupGeneration.current;
    setupGeneration.current += 1;
    invalidatePhonePairingAttempt(pairingAttemptQueue.current, cancelledGeneration);
    releasePhonePairingAttempt(pairingUiOwner.current, cancelledGeneration);
    setPairingBusy(false);
    const snapshot = state;
    const companion = companionBridge();
    publishPairingRoutePin(null);
    setState((current) => current ? { ...current, pairing: null } : current);
    if (companion && snapshot?.pairing) {
      void closeOwnedPairing(snapshot, companion, () => pairingRoutePinRef.current === null);
    }
    setProvisioning(false);
    setAccountBusy(false);
    setSetupTimedOut(false);
    setCodeSent(false);
    setCodeState("");
    dispatchFlow({ type: "reset" });
  }, [publishPairingRoutePin, state]);

  return {
    state,
    account,
    phase,
    email,
    code,
    codeSent,
    busy: actionBusy || pairingBusy,
    accountBusy,
    error,
    pairingCloseFailed,
    retryPairingClose,
    accountError,
    pairingLink,
    secondsLeft: state?.pairing
      ? Math.max(0, Math.round((state.pairing.expiresAt - now) / 1000))
      : 0,
    address: pairingRoute?.address,
    addressText: companionPairingAddressText(pairingRoute),
    routeHosted: companionPairingRouteIsHosted(pairingRoute),
    pairingPort: pairingRoute?.port ?? state?.port ?? 8810,
    hostedReady: Boolean(state?.endpoints?.some((endpoint) => endpoint.kind === "hosted")),
    localFallback: flow.localFallback,
    tailscaleFallback: flow.tailscaleFallback,
    tailscaleAvailable: Boolean(state && companionPairingRoute(state, "tailscale")),
    browserLink,
    browserDoor: state?.browser ?? null,
    remoteAccess: state?.remoteAccess ?? REMOTE_ACCESS_UNKNOWN,
    setRemoteAccess: (enabled: boolean) => {
      void act((companion) => companion.remoteAccess(enabled));
    },
    pairingExpired: flow.pairingAttempted && !state?.pairing,
    setupTimedOut,
    setEmail: (next) => {
      emailEdited.current = true;
      setEmailState(next);
    },
    setCode: (next) => setCodeState(next.replaceAll(/\D/g, "").slice(0, 8)),
    changeEmail: () => {
      setCodeState("");
      setCodeSent(false);
      setAccountError(null);
    },
    start,
    useLocal,
    askWifi: () => setLanPrompt("enable"),
    lanPrompt: lanPrompt !== null,
    confirmLan,
    dismissLan,
    useTailscale,
    requestCode,
    verifyCode,
    retryAccount,
    cancel,
    refreshTailscale,
    refreshCode: () => {
      const generation = ++setupGeneration.current;
      void openPairing(pairingRouteMode, undefined, generation);
    },
    finish: () => {
      const generation = setupGeneration.current;
      setupGeneration.current += 1;
      invalidatePhonePairingAttempt(pairingAttemptQueue.current, generation);
      releasePhonePairingAttempt(pairingUiOwner.current, generation);
      setPairingBusy(false);
      publishPairingRoutePin(null);
      setSetupTimedOut(false);
      dispatchFlow({ type: "reset" });
    },
    skip: () => {
      const generation = setupGeneration.current;
      setupGeneration.current += 1;
      invalidatePhonePairingAttempt(pairingAttemptQueue.current, generation);
      releasePhonePairingAttempt(pairingUiOwner.current, generation);
      setPairingBusy(false);
      publishPairingRoutePin(null);
      dispatchFlow({ type: "skip" });
    },
    act,
    accountAct,
  };
}

/** The one sentence this screen is allowed to make.
 *
 * It used to say "Use Murage from your phone" over a phone icon and a button
 * reading "Set up my phone", which described a native app. There is no native
 * app — `ios/` was removed from this repository, and the `murage://` link the
 * old QR carried opens nothing on a phone that never installed one. What
 * exists is the browser door: the sidecar serves this same app over the
 * tailnet, and a phone reaches it with a camera and a browser.
 *
 * Exported so `CompanionSection` can say the same thing. Two screens leading
 * into one flow with two different promises is how the old copy survived a
 * rewrite of the thing underneath it. */
export const WEB_UI_TITLE = "Open Murage in your browser";
export const WEB_UI_SUBTITLE =
  "Scan a code and Murage opens in the browser on your phone, tablet, or another computer: "
  + "over your own Tailscale network. Nothing to install, and nothing exposed to the internet.";

/** What still has to be true before there is anything to scan.
 *
 * Named rather than inferred at the button, because each of these is a
 * different thing to go and do and "it didn't work" is not one of them.
 * Ordered by what a person fixes first: the app has to be able to ask at all,
 * then the sidecar has to be running, then Tailscale, then the door. */
export interface WebUiReadiness {
  ready: boolean;
  /** The single next thing to do, when there is one. */
  blocker: string | null;
  tailnetName: string | null;
  /** The address the door is answering on, as a browser would type it —
   * portless when the scheme's default port is what is in front. */
  doorAddress: string | null;
  /** Whether re-probing Tailscale could plausibly change the answer. */
  canRecheck: boolean;
}

/** The default port for a scheme, which a browser never shows. */
const DEFAULT_DOOR_PORT: Record<CompanionBrowserDoor["scheme"], number> = { http: 80, https: 443 };

/** The door as a person would read it out: `name.ts.net` behind serve,
 * `name.ts.net:8813` on the plain tailnet. Dropping the default port is the
 * whole visible difference between a working link and a broken one. */
export function doorAddressLabel(door: CompanionBrowserDoor | null): string | null {
  if (!door) return null;
  return door.port === DEFAULT_DOOR_PORT[door.scheme] ? door.host : `${door.host}:${door.port}`;
}

export function webUiReadiness(source: {
  state: CompanionState | null;
  browserDoor: CompanionBrowserDoor | null;
}): WebUiReadiness {
  const { state, browserDoor } = source;
  const tailnetName = state?.tailnetName ?? null;
  const doorAddress = doorAddressLabel(browserDoor);
  const base = { tailnetName, doorAddress, canRecheck: Boolean(state?.enabled) };
  if (!state) {
    return { ...base, ready: false, blocker: "Checking this computer…", canRecheck: false };
  }
  if (!state.enabled) {
    // Ready, deliberately. The sidecar is off, and pressing the button is
    // what turns it on — everything below is a question only a running
    // sidecar can answer, so refusing here would be refusing to let anyone
    // find out. The rows still say "not found" and "not listening yet",
    // which is true and is not a promise that they will stay that way.
    return { ...base, ready: true, blocker: null };
  }
  if (!tailnetName) {
    return {
      ...base,
      ready: false,
      blocker:
        "Tailscale isn’t signed in on this computer yet. Install it, sign in, then check again: "
        + "your phone needs to be signed into the same tailnet.",
    };
  }
  if (!browserDoor) {
    return {
      ...base,
      ready: false,
      blocker: "The browser door isn’t listening yet. Check again in a moment.",
    };
  }
  return { ...base, ready: true, blocker: null };
}

/** The preconditions, said out loud.
 *
 * A row per thing that has to be true, each either satisfied and specific —
 * the actual tailnet name, the actual address the door answers on — or
 * unsatisfied with the action next to it. This is the "say what is true and
 * leave the affordance disabled with an honest reason" rule made visible
 * rather than left to a tooltip. */
export interface WebUiReadinessRow {
  label: string;
  value: string;
  good: boolean;
}

/** What this renderer has NOT looked at, said as such.
 *
 * "not found" and "not listening yet" are findings. They are only true if
 * somebody went and looked, and the only renderer that can look is the one
 * running on the machine: the tailnet name and the door's address both arrive
 * over the Electron bridge, which does not exist on the other side of the
 * browser door. On a phone this panel reported BOTH negatives while the user
 * was reading it in a browser, over Tailscale — every word of it disproved by
 * the fact that it was on screen.
 *
 * So the negative belongs to the desktop and nobody else. The panel does not
 * render at all once the surface is known to be remote; while the surface is
 * still unknown it renders, because hiding it would flash the desktop's own
 * settings pane, and it says "checking…" — absence of evidence reported as
 * absence of evidence, not as evidence of absence. */
export function webUiReadinessRows(
  readiness: WebUiReadiness,
  desktop: boolean | undefined,
): WebUiReadinessRow[] {
  const unknown = desktop === undefined;
  return [
    {
      label: "Tailscale on this computer",
      value: readiness.tailnetName ?? (unknown ? "checking…" : "not found"),
      good: Boolean(readiness.tailnetName),
    },
    {
      label: "Murage in a browser",
      value: readiness.doorAddress ?? (unknown ? "checking…" : "not listening yet"),
      good: Boolean(readiness.doorAddress),
    },
  ];
}

function WebUiReadinessPanel({
  readiness,
  busy,
  onRecheck,
  desktop,
}: {
  readiness: WebUiReadiness;
  busy: boolean;
  onRecheck: () => void;
  desktop: boolean | undefined;
}) {
  // Confirmed remote: there is no computer here to report on. Nothing to
  // disable, nothing to caveat — the rows simply are not this device's rows.
  if (desktop === false) return null;
  const rows = webUiReadinessRows(readiness, desktop);
  return (
    <Card pad>
      {rows.map((row) => (
        <div key={row.label} className="lk-meta flex flex-wrap items-baseline justify-between gap-2 py-1">
          <span>{row.label}</span>
          <span className={row.good ? "text-ink [overflow-wrap:anywhere]" : "[overflow-wrap:anywhere]"}>{row.value}</span>
        </div>
      ))}
      {readiness.canRecheck && !readiness.ready && (
        <Button disabled={busy} onClick={onRecheck} icon={RefreshCw}>{t("ux.face-g6b.pair.check")}</Button>
      )}
    </Card>
  );
}

export function PhoneSetupFlowView({
  controller,
  variant,
  onSkip,
  onComplete,
}: {
  controller: PhoneSetupController;
  variant: "settings" | "onboarding";
  onSkip?: () => void;
  onComplete?: () => void;
}) {
  const c = controller;
  // THE PHONE IS THE PHONE.
  //
  // This whole flow is "how do I get Murage onto a phone" — a QR code to point
  // a camera at, a tailnet to join, a pairing to approve. It was rendered ON
  // the paired phone, which had already done all of it. Confirmed remote gets
  // nothing here rather than a disabled version of it: a greyed-out wizard for
  // a job you have already finished is still the wrong screen.
  //
  // `undefined` keeps rendering. On the desktop this component's own callers
  // (Onboarding, CompanionSection) have already established the surface, so
  // the only renderer that reaches here unknowing is the dev server's — and
  // blanking the settings pane for a fetch would be a change to the desktop.
  const desktop = useDesktopSurface();
  const actionError = companionAccountActionError(c.account, c.accountError);
  const canSubmitEmail = /^\S+@\S+\.\S+$/.test(c.email.trim());
  // Both ways in need the door's address: the QR carries it, and the person
  // typing the code has to be told it.
  const doorUrl = companionDoorUrl(c.browserDoor);
  const typed = typedCodeInstruction(doorUrl);

  if (desktop === false) return null;

  if (c.phase === "intro") {
    const readiness = webUiReadiness(c);
    const httpsHelp = tailnetHttpsHelp(c.remoteAccess);
    const leave = () => {
      if (variant === "settings") return c.cancel();
      c.skip();
      onSkip?.();
    };
    return (
      <Dialog size={560} title={WEB_UI_TITLE} text={WEB_UI_SUBTITLE} onClose={leave} actions={
        <>
          {variant === "onboarding" && <Button kind="quiet" onClick={leave}>{t("phone.lan.notNow")}</Button>}
          <Button kind="primary" onClick={c.start} disabled={!c.state || c.busy || c.accountBusy || !readiness.ready}>
            {variant === "settings" && c.state?.devices.length ? t("ux.face-g6b.pair.another") : t("ux.face-g6b.pair.show")}
          </Button>
        </>
      }>
        <WebUiReadinessPanel readiness={readiness} busy={c.busy || c.accountBusy} onRecheck={c.refreshTailscale} desktop={desktop} />
        {httpsHelp && <TailnetHttpsHelpCard help={httpsHelp} />}
        {!readiness.ready && <p className="lk-meta">{readiness.blocker}</p>}
        {c.error && <div role="alert"><Notice tone="bad" title={c.error} /></div>}
        {c.pairingCloseFailed && <Button onClick={c.retryPairingClose}>{t("ux.face-g6b.pair.again")}</Button>}
        {variant === "onboarding" && <p className="lk-meta">{t("ux.face-g6b.pair.later")}</p>}
      </Dialog>
    );
  }

  if (c.phase === "sign-in") {
    const unavailable = !c.account?.available;
    const failed = c.account?.status === "error" || c.setupTimedOut;
    const message = unavailable ? t("ux.face-g6b.pair.off")
      : c.setupTimedOut ? t("ux.face-g6b.pair.slow")
      : failed ? c.account?.message ?? t("ux.face-g6b.pair.failed")
      : t("ux.face-g6b.pair.once");
    return (
      <Dialog size={560} title={unavailable || failed ? t("ux.face-g6b.pair.attention") : t("ux.face-g6b.pair.signin")}
        text={<span role={c.setupTimedOut ? "alert" : undefined}>{message}</span>} onClose={c.cancel} actions={
          <>
            <Button kind="quiet" className="mr-auto" disabled={c.busy || c.accountBusy} onClick={c.useLocal} icon={Wifi}>
              {t("ux.face-g6b.pair.wifi")}
            </Button>
            {unavailable || failed ? (
              <Button disabled={c.accountBusy} onClick={c.retryAccount}>
                {c.accountBusy ? t("ux.face-g6b.pair.trying") : t("ux.face-g6b.pair.retry")}
              </Button>
            ) : (
              <Button kind="primary" disabled={c.accountBusy || (c.codeSent ? c.code.length !== 8 : !canSubmitEmail)}
                onClick={c.codeSent ? c.verifyCode : c.requestCode}>
                {c.accountBusy ? t("ux.face-g6b.pair.working") : c.codeSent ? t("ux.face-g6b.pair.verify") : t("ux.face-g6b.pair.send")}
              </Button>
            )}
          </>
        }>
        <Button kind="quiet" icon={ArrowLeft} onClick={c.cancel}>{t("publish.connect.back")}</Button>
        {failed && c.account?.computerLimit && <ComputerLimitList bridge={companionAccountBridge()} onFreed={c.retryAccount} />}
        {!unavailable && !failed && (
          <div className="flex flex-col gap-2">
            <label htmlFor="pair-email" className="lk-sub">{t("ux.face-g6b.pair.email")}</label>
            <Field label={t("ux.face-g6b.pair.email")} id="pair-email" autoFocus autoComplete="email" inputMode="email"
              value={c.email} disabled={c.accountBusy || c.codeSent} onChange={(event) => c.setEmail(event.target.value)}
              onKeyDown={(event) => {
                if (enterSaves(event) && !c.codeSent && canSubmitEmail) c.requestCode();
              }} placeholder="you@example.com" />
            {c.codeSent && (
              <>
                <label htmlFor="pair-code" className="lk-sub">{t("ux.face-g6b.pair.digits")}</label>
                <Field id="pair-code" label={t("ux.face-g6b.pair.digits")} autoFocus autoComplete="one-time-code" inputMode="numeric"
                  value={c.code} disabled={c.accountBusy} onChange={(event) => c.setCode(event.target.value)}
                  onKeyDown={(event) => {
                    if (enterSaves(event) && c.code.length === 8) c.verifyCode();
                  }} placeholder="12345678" />
                {!actionError && <p className="lk-meta">{t("ux.face-g6b.pair.ten")}</p>}
                <Button className="self-start" kind="quiet" disabled={c.accountBusy} onClick={c.changeEmail}>{t("ux.face-g6b.pair.change")}</Button>
              </>
            )}
          </div>
        )}
        {actionError && <div role="alert"><Notice tone="bad" title={actionError} /></div>}
        {c.tailscaleAvailable ? (
          <>
            <Button disabled={c.busy || c.accountBusy} onClick={c.useTailscale} icon={ShieldCheck}>{t("ux.face-g6b.pair.tailscale")}</Button>
            <p className="lk-meta">{t("ux.face-g6b.pair.tailnet")}</p>
          </>
        ) : (
          <Button disabled={c.busy || c.accountBusy} onClick={c.refreshTailscale} icon={RefreshCw}>{t("ux.face-g6b.pair.check")}</Button>
        )}
        <LanPairing c={c} />
        <p className="lk-meta">{t("ux.face-g6b.pair.network")}</p>
      </Dialog>
    );
  }

  const cancel = <Button kind="quiet" onClick={c.cancel}>{t("projects.common.cancel")}</Button>;
  if (c.phase === "verifying") {
    return (
      <Dialog size={560} onClose={c.cancel} actions={cancel} title={c.localFallback ? t("ux.face-g6b.pair.preparing")
        : c.tailscaleFallback ? t("ux.face-g6b.pair.preparingTail") : t("ux.face-g6b.pair.creating")}>
        <div role="status" className="lk-meta flex items-center gap-2">
          <Loader2 aria-hidden="true" size={16} className="shrink-0 animate-spin" />
          {c.localFallback ? t("ux.face-g6b.pair.wait") : c.tailscaleFallback ? t("ux.face-g6b.pair.private") : t("ux.face-g6b.pair.away")}
        </div>
        {(c.error || c.accountError) && <div role="alert"><Notice tone="bad" title={c.error ?? c.accountError} /></div>}
      </Dialog>
    );
  }

  if (c.phase === "success") {
    const finish = () => { c.finish(); onComplete?.(); };
    return (
      <Dialog size={560} title={t("ux.face-g6b.pair.ready")} onClose={finish} actions={
        <Button kind="primary" onClick={finish}>{variant === "onboarding" ? t("ux.face-g6b.pair.begin") : t("projects.sheet.action.done")}</Button>
      }>
        <EmptyState icon={Check} title={t("ux.face-g6b.pair.access")} text={t("ux.face-g6b.pair.limits")} />
        <p className="lk-meta">{t("ux.face-g6b.pair.alerts")}</p>
        <KeepAwakeOffer c={c} />
      </Dialog>
    );
  }

  const link = c.browserLink ?? c.pairingLink;
  const showCode = phonePairingCodeVisible({ pairingOpen: Boolean(c.state?.pairing), expired: c.pairingExpired, pairingLink: c.pairingLink, browserLink: c.browserLink });
  return (
    <Dialog size={560} onClose={c.cancel}
      title={c.pairingExpired ? t("ux.face-g6b.pair.expired") : c.tailscaleFallback ? t("ux.face-g6b.pair.tailscale") : t("ux.face-g6b.pair.scan")}
      text={c.pairingExpired ? t("ux.face-g6b.pair.fresh") : t("ux.face-g6b.pair.camera")}
      actions={<>{cancel}{c.pairingExpired && <Button kind="primary" onClick={c.refreshCode}>{t("ux.face-g6b.pair.new")}</Button>}</>}>
      {!c.pairingExpired && link && (
        <Card pad className="text-center [overflow-wrap:anywhere]">
          <div className="mx-auto w-fit rounded-xl bg-white p-3.5" aria-label="Phone pairing QR code">
            <QRCodeSVG value={link} size={180} level="M" bgColor="#ffffff" fgColor="#111111" />
          </div>
          {c.browserLink && c.browserDoor && <p className="lk-meta mt-2">{doorAddressLabel(c.browserDoor)} · {t("ux.face-g6b.pair.tailnet")}</p>}
          {showCode && c.state?.pairing && (
            <>
              <p className="lk-meta mt-2">
                {typed.lead}{typed.url && <span className="font-mono text-ink">{typed.url}</span>}{typed.tail}
              </p>
              <p className="mt-1.5 font-mono text-[22px] tracking-[0.25em] text-ink">{c.state.pairing.code}</p>
              <p className="lk-meta">{t("ux.face-g6b.pair.expires", { seconds: c.secondsLeft })}</p>
            </>
          )}
        </Card>
      )}
      {!c.pairingExpired && c.state?.pairing && c.address && c.addressText && !c.routeHosted && (
        <details className="max-[520px]:[&_button]:min-h-11 max-[520px]:[&_button]:min-w-11">
          <summary className="flex min-h-11 cursor-pointer items-center text-[13px] underline underline-offset-2">{t("ux.face-g6b.pair.trouble")}</summary>
          <ConnectionDetail label={t("phoneSetup.pairingAddress")} value={c.addressText} />
        </details>
      )}
      {!c.pairingExpired && c.state?.pairing && (
        <ReplaceOldDevice
          candidates={c.state?.replaceCandidates ?? []}
          max={c.state?.maxDevices}
          busy={c.busy}
          onReplace={(id) => void c.act((companion) => companion.revoke(id))}
        />
      )}
    </Dialog>
  );
}

export function PhoneSetupFlow({
  profileEmail,
  variant,
  onSkip,
  onComplete,
}: {
  profileEmail?: string;
  variant: "settings" | "onboarding";
  onSkip?: () => void;
  onComplete?: () => void;
}) {
  const controller = usePhoneSetupController(profileEmail);
  return (
    <PhoneSetupFlowView
      controller={controller}
      variant={variant}
      onSkip={onSkip}
      onComplete={onComplete}
    />
  );
}

export { companionPairingMode };
