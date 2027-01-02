// The bot's computer, in the right-side slot. Where it runs decides the
// whole flow: cloud → provision the box on open (idempotent) and preview
// via SSE frames or a ~4s screenshot poll. macOS local mode keeps the legacy
// in-panel capture. Linux local mode is an automation readiness state and its
// separate preview remains explicitly user-initiated. Auto never selects a
// Linux user's desktop.
import { localeCode, t } from "@/lib/i18n";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { z } from "zod";
import {
  CalendarClock,
  CalendarDays,
  Cloud,
  Box,
  Columns2,
  Globe,
  Hand,
  Loader2,
  Maximize2,
  Monitor,
  Moon,
  Plus,
  Power,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { api, useStore, type Bot } from "@/state/store";
import type { Routine } from "@/lib/routines";
import { withoutViewerUrl } from "@/lib/local-vm-viewer";
import { callNative, nativeHas } from "@/lib/native-shell";
import { possessive, withPossessive } from "@/lib/possessive";
import "@/lib/settings-copy";
import { canHandleLayerEscape } from "@/lib/focus-trap";
import { sw } from "@/lib/settings-words";
import { PanelHead, PANEL_OVER, TakeOverButton } from "./SidePanelHead";
import { ApiKeyRow } from "./ApiKeys";
import { BotAvatar, type BotAvatarProps } from "./Avatar";
import { cn } from "@/lib/cn";
import { useSidePanelRoom } from "@/lib/side-panel-room";
import { RadioRows } from "./ui/RadioRow";
import { Lead } from "./ui/Row";
import { useNarrowViewport } from "@/lib/media-query";
import { usePageVisible } from "@/lib/page-visible";
import { isPhoneClient, phonePollMs } from "@/lib/phone-client";
import { CloudBackendPicker } from "./CloudBackendPicker";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { RoutineEditor } from "./RoutinesPage";
import { AndroidDevicePanel, useAndroidUsbDevices } from "./AndroidDevicePanel";
import { BrowserPanel } from "./BrowserPanel";
import { builtInBrowserEnabled } from "@/lib/feature-flags";
import { transitionComputerControlLease, type ComputerControlAction } from "@/lib/computer-control";
import { LocalScreenPreview } from "./LocalScreenPreview";
import { LinuxLocalControl } from "./LinuxLocalControl";
import { LocalComputerSection } from "./LocalComputerSection";
import { useOwnersComputer } from "@/lib/use-surface";
import { MacLocalControl } from "./MacLocalControl";
import { DesktopStopControl } from "./DesktopStopControl";
import { desktopStopMessage, stopDesktopControl } from "@/lib/desktop-stop";
import { LocalComputerAutoWarning } from "./LocalComputerAutoWarning";
import { Switch } from "./SettingsPrimitives";
import {
  autoMountsThisComputer,
  autoRunsOnSentence,
  autoSelectsLocalComputer,
  computerScreenOwnerLabel,
  computerSwitchNeedsLocalAutoWarning,
  instanceSupportsLocalComputer,
  windowsThisComputerText,
  localAutoHostPlatform,
  localComputerDisabledReason,
  localComputerSelectable,
  switchRevokesThisComputer,
  type HarnessAnnouncement,
} from "@/lib/local-computer";
import { selectComputerPanelView, useComputerPanelView, type ComputerPanelView } from "@/lib/computer-panel-view";
import { usePagedScreenFrame } from "@/lib/paged-screen-frame";
import { describeDesktopOnlyRouteError, routeErrorFrom } from "@/lib/desktop-only-route-error";
import { engineWithoutComputerText } from "../../shared/engine-switch";
import { useWindowDrag } from "@/hooks/use-window-drag";

export function ScreenStreamNotice({ message }: { message?: string }) {
  return message ? <p role="status" className="mt-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">{message}</p> : null;
}

type ComputerChoice = "auto" | "cloud" | "vm" | "local" | "browser" | "off";
/** What picking a destination in the "Runs on" grid does. The local-Auto
 *  warning is decided by the same rule the settings Auto switch and the
 *  composer chip use (`computerSwitchNeedsLocalAutoWarning`, mirroring the
 *  server's `autoMountsLocalComputer`), never by whether "This computer" is
 *  clickable: the server does not consult provider support, so an Auto-on
 *  Mac bot on a provider without local-computer capability still needs the
 *  acknowledgement — deciding on `localSelectable` here used to fire the
 *  PATCH without it and show a bare 400 instead of the dialog. */
export function planComputerDestinationChange({
  capabilities,
  harness,
  userAgent,
  current,
  next,
  autoApprove,
}: {
  capabilities: Pick<DesktopCapabilities, "host">;
  /** The harness's own platform from `/api/config` (`state.config.harness`);
   *  it decides over the UA — see `localAutoHostPlatform`. */
  harness?: HarnessAnnouncement | null;
  userAgent?: string;
  current: Bot["computer"];
  next: ComputerChoice;
  autoApprove: Bot["autoApprove"];
}): { kind: "warn"; choice: "local" | "auto" } | { kind: "patch"; patch: { computer: Exclude<Bot["computer"], undefined> | null; browser?: true } } | null {
  if (next === (current ?? "auto")) return null;
  const to = next === "auto" ? undefined : next;
  const platform = localAutoHostPlatform(capabilities, { harness, userAgent });
  if ((next === "auto" || next === "local") && computerSwitchNeedsLocalAutoWarning({ platform, from: current, to, autoApprove })) {
    return { kind: "warn", choice: next };
  }
  return { kind: "patch", patch: { computer: next === "auto" ? null : next, ...(next === "browser" ? { browser: true as const } : {}) } };
}

export function ComputerDestinationGrid({ value, unavailable, onSelect, bot, autoDescription }: {
  autoDescription?: string;
  bot?: string;
  value: ComputerChoice;
  unavailable: Partial<Record<ComputerChoice, string>>;
  onSelect: (choice: ComputerChoice) => void;
}) {
  const choices = [
    ["auto", "Auto", autoDescription ?? t("ux.face-g4.auto"), Sparkles],
    ["cloud", "Cloud", t("ux.face-g4.cloud"), Cloud],
    ["vm", t("ux.face-g4.vm"), t("ux.face-g4.apart"), Box],
    ["local", t("ux.face-g4.host"), bot ? t("ux.face-g4.screen", { bot }) : "Your screen and apps", Monitor],
    ["off", "Off", "No desktop access", Power],
  ] as const;
  return <div className="mt-2 [&_.lk-tick]:order-last">
    <RadioRows label="Computer destination" value={value} onPick={onSelect}
      options={choices.map(([choice, title, description, icon]) => ({
        value: choice, title, meta: unavailable[choice] ?? description, lead: <Lead icon={icon} />, off: !!unavailable[choice],
      }))} />
  </div>;
}

function DesktopSetup() {
  const owner = useOwnersComputer();
  const [open, setOpen] = useState(false);
  if (!owner) return null;
  return (
    <details className="mt-2" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-lg px-3 py-2 text-[13px] font-medium hover:bg-(--tile)">{t("ux.face-g4.setup")}</summary>
      {open && <div className="space-y-2"><LocalComputerSection /></div>}
    </details>
  );
}

interface VpsComputerStatus {
  configured: boolean;
  imageMatches: boolean;
  managed: boolean;
  container: "running" | "stopped" | "missing";
  ready: boolean;
  problem: string | null;
}

type Phase =
  | "checking"
  | "unconfigured"
  | "starting"
  | "ready"
  | "vm"
  | "vm-unavailable"
  | "vps-unconfigured"
  | "vps-incompatible"
  | "vps-stopped"
  | "local"
  | "local-unavailable"
  | "engine-unsupported"
  | "windows-computer"
  | "off"
  | "error";

/** The phases whose screen is the owner's own computer, not the bot's. */
export function screenIsThisComputer(phase: string): boolean {
  return phase === "local" || phase === "local-unavailable" || phase === "windows-computer";
}

interface LocalVmStatus {
  mode: "shared" | "per-bot";
  max_instances: number;
  image: boolean;
  create_supported: boolean;
  container: "running" | "stopped" | "missing";
  imageMatches: boolean;
  managed: boolean;
  network: "loopback" | "unsafe" | "unknown";
  security: "hardened" | "unsafe" | "unknown";
  persistence: "durable" | "unsafe" | "unknown";
  desktopReady: boolean;
  ready: boolean;
  problem: string | null;
}

const computerControlSnapshotSchema = z.object({
  held: z.boolean().optional().default(false),
  helpReason: z.string().nullable().optional().default(null),
}).passthrough();

const routineHints: Record<string, { setup: string; off: string }> = {
  en: { setup: "Choose This computer for the bot and keep the bot’s current setup in the routine editor. Cloud VM can’t run routines yet.", off: "Routines have no desktop access while the bot’s computer is off." },
  de: { setup: "Wähle für den Bot „Dieser Computer“ und behalte im Routineneditor die aktuelle Einrichtung des Bots bei. Die Cloud-VM kann noch keine Routinen ausführen.", off: "Ist der Computer des Bots aus, haben Routinen keinen Zugriff auf den Desktop." },
  es: { setup: "Elige Este equipo para el bot y mantén su configuración actual en el editor de rutinas. La máquina virtual en la nube aún no admite rutinas.", off: "Las rutinas no tienen acceso al escritorio si el equipo del bot está desactivado." },
  fr: { setup: "Choisis Cet ordinateur pour le bot et garde sa configuration actuelle dans l’éditeur de routines. La machine virtuelle cloud ne peut pas encore exécuter de routines.", off: "Les routines n’ont pas accès au bureau quand l’ordinateur du bot est désactivé." },
  hi: { setup: "बॉट के लिए यह कंप्यूटर चुनें और रूटीन एडिटर में बॉट का मौजूदा सेटअप रखें। क्लाउड वीएम अभी रूटीन नहीं चला सकती।", off: "बॉट का कंप्यूटर बंद होने पर रूटीन डेस्कटॉप का इस्तेमाल नहीं कर सकते।" },
  ja: { setup: "ボットで「このコンピュータ」を選び、ルーチンの編集画面ではボットの現在の設定を使ってください。クラウド VM ではまだルーチンを実行できません。", off: "ボットのコンピュータがオフの間、ルーチンはデスクトップにアクセスできません。" },
  "pt-BR": { setup: "Escolha Este computador para o bot e mantenha a configuração atual do bot no editor de rotinas. A máquina virtual na nuvem ainda não executa rotinas.", off: "As rotinas não têm acesso à área de trabalho enquanto o computador do bot está desativado." },
  zh: { setup: "为机器人选择“此电脑”，并在例程编辑器中保留机器人当前的设置。云虚拟机暂时无法运行例程。", off: "机器人的电脑关闭时，例程无法访问桌面。" },
};

function routineScheduleLabel(routine: Routine) {
  if (routine.schedule.type === "once") {
    return new Date(routine.schedule.at).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }
  if (routine.schedule.type === "interval") {
    return `Every ${routine.schedule.everyMinutes} min`;
  }
  if (routine.schedule.type === "limit_reset") return t("slik.scheduleLimitReset");
  if (routine.schedule.type === "app_event") return "When a connected app sends an event";
  const days = routine.schedule.weekdays;
  const cadence =
    days.length === 7
      ? "Every day"
      : days.join(",") === "1,2,3,4,5"
        ? "Weekdays"
        : days.map((day) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day]).join(", ");
  const [hour, minute] = routine.schedule.time.split(":").map(Number);
  return `${cadence} · ${new Date(2000, 0, 1, hour, minute).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

function nextRunLabel(at: number | null) {
  if (at == null) return "Paused";
  const date = new Date(at);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return `${sameDay ? "Today" : date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}

const PANEL_WIDTH_KEY = "murage-computer-panel-width";
const PANEL_MIN_WIDTH = 360;
const PANEL_MAX_WIDTH = 960;
const PANEL_DEFAULT_WIDTH = 420;

function readPanelWidth(): number {
  try {
    const stored = Number(localStorage.getItem(PANEL_WIDTH_KEY));
    if (Number.isFinite(stored) && stored >= PANEL_MIN_WIDTH && stored <= PANEL_MAX_WIDTH) return stored;
  } catch {
    /* storage blocked — default width */
  }
  return PANEL_DEFAULT_WIDTH;
}

/** Whether the head offers the choice between Browser, Computer and Android. It only makes sense with a live desktop
 *  behind it, so a phone always gets the plain title, whatever is attached or switched on. */
export function computerPanelHeaderMode({ phone, androidConnected, browserEnabled }: { phone: boolean; androidConnected: boolean; browserEnabled: boolean }): "tabs" | "title" {
  if (phone) return "title";
  return androidConnected || browserEnabled ? "tabs" : "title";
}

/** The explanation a phone gets instead of the Computer/Browser panel's live
 *  views and settings (spec §6): both are desktop-only, the door refuses
 *  them, and a raw route error or a grid of controls that can't work here
 *  is not an answer. The app's one possessive rule (src/lib/possessive.ts)
 *  decides the first sentence, so a name ending in ")" or "s" still reads
 *  correctly. */
export function phoneComputerNoticeSentences(botName: string): [string, string] {
  return [
    `Watching or taking over ${possessive(botName)} computer and browser happens on your Mac.`,
    `${botName} can still use them when you ask from here.`,
  ];
}

export function phoneComputerNoticeText(botName: string): string {
  return phoneComputerNoticeSentences(botName).join(" ");
}

/** Shape BotAvatar already accepts (Avatar.tsx), narrowed to a required name
 *  since the empty state's copy names the bot on both sides. */
type PhoneEmptyStateBot = BotAvatarProps["bot"] & { name: string };

const LAPTOP_WIDTH = 168;
const LAPTOP_HEIGHT = 132;
// The screen's inner bounds, shared between the outline path below and the
// avatar overlay so the mascot sits exactly inside the drawn bezel.
const LAPTOP_SCREEN = { left: 20, top: 6, width: 128, height: 82 };

/** A laptop outline, drawn (no new image asset) in the theme's muted line
 *  colour via `currentColor`, with the bot's own avatar sitting on its
 *  screen. Purely decorative: the heading and body beside it already say
 *  the same thing in words. */
function PhoneComputerIllustration({ bot }: { bot: PhoneEmptyStateBot }) {
  return (
    <div
      aria-hidden="true"
      className="relative mx-auto shrink-0 text-ink-secondary/70"
      style={{ width: LAPTOP_WIDTH, height: LAPTOP_HEIGHT }}
    >
      <svg
        aria-hidden="true"
        viewBox={`0 0 ${LAPTOP_WIDTH} ${LAPTOP_HEIGHT}`}
        width={LAPTOP_WIDTH}
        height={LAPTOP_HEIGHT}
        fill="none"
        className="absolute inset-0"
      >
        <rect
          x={LAPTOP_SCREEN.left}
          y={LAPTOP_SCREEN.top}
          width={LAPTOP_SCREEN.width}
          height={LAPTOP_SCREEN.height}
          rx="7"
          stroke="currentColor"
          strokeWidth="2.5"
        />
        <path d="M6 112 L162 112 L150 128 L18 128 Z" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" />
        <line x1="20" y1="98" x2="20" y2="112" stroke="currentColor" strokeWidth="2.5" />
        <line x1="148" y1="98" x2="148" y2="112" stroke="currentColor" strokeWidth="2.5" />
      </svg>
      <div
        className="absolute flex items-center justify-center"
        style={{
          left: LAPTOP_SCREEN.left,
          top: LAPTOP_SCREEN.top,
          width: LAPTOP_SCREEN.width,
          height: LAPTOP_SCREEN.height,
        }}
      >
        <BotAvatar bot={bot} size={56} animated={false} />
      </div>
    </div>
  );
}

export function PhoneComputerPanelBody({ bot }: { bot: PhoneEmptyStateBot }) {
  const [first, second] = phoneComputerNoticeSentences(bot.name);
  return (
    // The scroller itself only sets height/overflow; `justify-center` on a
    // scrolling flex container is the trap where content taller than the
    // panel can center around a virtual box bigger than the viewport and
    // clip its own top out of scroll reach in some browsers. `my-auto` on
    // the inner block gets the same centred look when there is room, and
    // simply collapses to 0 (content starts at the top, fully reachable by
    // scrolling) once it doesn't fit.
    <div className="flex flex-1 flex-col overflow-y-auto">
      <div className="my-auto flex flex-col items-center gap-4 px-6 py-6 text-center">
        <PhoneComputerIllustration bot={bot} />
        <div className="max-w-[260px]">
          {/* The panel's own "Computer" title is a styled <span> in its
              header, not a heading, so this is the only heading in the
              panel's subtree — h1 fits its structure, not a nested h2. */}
          <h1 className="text-[15px] font-semibold text-ink">On your Mac</h1>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-secondary">{first}</p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-ink-secondary">{second}</p>
        </div>
      </div>
    </div>
  );
}

/** How often the open viewer tells the harness the owner is still there (well inside the shortest idle window). */
const VIEWER_KEEPALIVE_MS = 5 * 60_000;

interface ComputerProps {
  bot: Bot;
  onOpenVmWorkspace?: (botId: string) => void;
  onExpandBrowser?: (botId: string) => void;
}

export function ComputerPanel({ bot, onOpenVmWorkspace, onExpandBrowser }: ComputerProps) {
  const [creating, setCreating] = useState(false);
  const windowDrag = useWindowDrag();
  // The panel is a fixed column by default; a drag handle on its left edge
  // makes it wide enough to actually read a page in the Browser tab.
  const [panelWidth, setPanelWidth] = useState(readPanelWidth);
  // Below md the panel *is* the screen, not a column beside it. The width is an
  // inline style, which beats every Tailwind class, so `max-md:w-full` alone
  // cannot reach it — a persisted 400px desktop width would stay a 400px column
  // on a 390px phone and take the chat to 0px wide.
  const narrow = useNarrowViewport();
  const resizeFrom = useRef<{ x: number; width: number } | null>(null);
  const onResizeStart = (event: React.PointerEvent<HTMLDivElement>) => {
    resizeFrom.current = { x: event.clientX, width: panelWidth };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResizeMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeFrom.current) return;
    const next = Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, resizeFrom.current.width + (resizeFrom.current.x - event.clientX)));
    setPanelWidth(next);
  };
  const onResizeEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeFrom.current) return;
    resizeFrom.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    try {
      localStorage.setItem(PANEL_WIDTH_KEY, String(panelWidth));
    } catch {
      /* storage blocked — width lives for this session */
    }
  };
  const { state, dispatch } = useStore();
  const { capabilities, ready: capabilitiesReady } = useDesktopCapabilities();
  const localAvailable = capabilities.localComputer.available;
  const isLinux = capabilities.host.platform === "linux";
  const hostPlatform = localAutoHostPlatform(capabilities, { harness: state.config?.harness });
  // Where Auto hands a bot this computer (macOS, Linux, Windows: MAIN-RULING n4:13486 B), the same rule as the harness.
  const autoReachesHost = autoMountsThisComputer({ platform: hostPlatform, computer: undefined });
  const providerSupportsLocal = instanceSupportsLocalComputer(state.instances, bot);
  const localSelectable = localComputerSelectable({ capabilities, providerSupportsLocal });
  const [localAutoWarning, setLocalAutoWarning] = useState(false);
  const [localAutoWarningChoice, setLocalAutoWarningChoice] = useState<"local" | "auto">("local");
  const localDisabledReason = localComputerDisabledReason({ capabilities, providerSupportsLocal });
  const [phase, setPhase] = useState<Phase>("checking");
  const [boxState, setBoxState] = useState<string | null>(null);
  const [polledFrame, setPolledFrame] = useState<{ png: string; mime: string } | null>(null);
  const [vmFrame, setVmFrame] = useState<string | null>(null);
  // Whether the Local VM offers its interactive noVNC viewer. The preview below
  // is a periodic screenshot that swallows clicks, so that viewer is the only
  // way a person can drive the VM. Its address holds the desktop password:
  // openDesktop asks for it at the click and nothing here keeps it.
  const [vmViewable, setVmViewable] = useState(false);
  const [vmStatus, setVmStatus] = useState<LocalVmStatus | null>(null);
  const [vpsStatus, setVpsStatus] = useState<VpsComputerStatus | null>(null);
  const [localFrame, setLocalFrame] = useState<string | null>(null);
  const [pending, setPending] = useState<
    "join" | "sleep" | "provision" | "vps-replace" | "vm-create" | "vm-recreate" | "vm-delete" | null
  >(null);
  const [controlPending, setControlPending] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelView = useComputerPanelView(bot.id);
  const [headSlot, setHeadSlot] = useState<HTMLElement | null>(null);
  // Close gives focus back to the panel's own button in the bar, or to "..." where the bar keeps it.
  const close = () => {
    (document.querySelector<HTMLElement>('[data-chat-header-tools] [aria-pressed="true"]') ?? document.querySelector<HTMLElement>("[data-chat-header-more]"))?.focus();
    dispatch({ type: "toggleComputer", open: false });
  };
  const { over, props } = useSidePanelRoom(panelWidth, true, "computer");
  const titleId = useId();
  const androidStatus = useAndroidUsbDevices();
  const androidConnected = androidStatus.devices.length > 0;
  // the built-in browser: a per-bot switch in Settings, and only the desktop app has one
  const browserEnabled = builtInBrowserEnabled(state.config) && bot.browser !== false;
  // bumped when a Box API key is saved inline, to re-run the spin-up flow
  const [retry, setRetry] = useState(0);
  const vmReadinessAttempts = useRef(0);
  const selectedInstance = state.instances.find(
    (instance) => instance.instanceId === bot.modelSelection.instanceId,
  );

  const selectPanelView = (view: ComputerPanelView) => selectComputerPanelView(bot.id, view);

  // Pause the screenshot poll while this bot's viewer is open; seed from the
  // live viewer so a remount/switch mid-session doesn't wrongly resume it.
  useEffect(() => {
    let alive = true;
    const dv = window.muragebox?.desktopViewer;
    if (dv?.currentState) {
      void dv
        .currentState()
        .then((s) => {
          if (alive) setViewerOpen(s.open && s.contextId === bot.id);
        })
        .catch(() => {});
    }
    const off = dv?.onState((viewer) => {
      if (viewer.contextId === bot.id) setViewerOpen(viewer.open);
    });
    return () => {
      alive = false;
      off?.();
    };
  }, [bot.id]);

  useEffect(() => {
    if ((!androidConnected && panelView === "android") || (!browserEnabled && panelView === "browser")) {
      selectComputerPanelView(bot.id, "computer");
    }
  }, [androidConnected, bot.id, browserEnabled, panelView]);
  useEffect(() => {
    vmReadinessAttempts.current = 0;
  }, [bot.id, bot.computer]);
  const vmSupported = Boolean(
    selectedInstance?.snapshot.state === "available" &&
      selectedInstance.capabilities?.computerMcp &&
      selectedInstance.driverKind !== "boxAgent",
  );
  const computerToolSupported = selectedInstance?.capabilities?.computerMcp === true;
  const vpsSupported = Boolean(computerToolSupported && selectedInstance?.driverKind !== "boxAgent");
  const cloudBackend = bot.cloudBackend ?? "box";
  const cloudSupported = cloudBackend === "vps"
    ? vpsSupported
    : computerToolSupported || selectedInstance?.driverKind === "boxAgent";
  const botRoutines = state.routines
    .filter((routine) => routine.botId === bot.id)
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
  const routineCopy = routineHints[localeCode()] ?? routineHints.en;
  const activeRoutineRun = state.routineRuns.find(
    (run) => run.botId === bot.id && ["queued", "running", "waiting", "needs-you"].includes(run.status),
  );
  const autoCanUseLocal = localSelectable && bot.hostComputerConsent !== "declined";
  const autoDescription = autoRunsOnSentence({ platform: hostPlatform, localSelectable: autoCanUseLocal, vps: cloudBackend === "vps" });
  const computerDestination =
    bot.computer === "cloud"
      ? cloudBackend === "vps" ? "this self-hosted VPS" : "this cloud box"
      : bot.computer === "vm"
        ? "the Local VM"
      : bot.computer === "local"
        ? "this computer"
        : bot.computer === "off" || bot.computer === "browser"
          ? null
          : phase === "ready"
            ? cloudBackend === "vps" ? "the self-hosted VPS selected by Auto" : "the cloud box selected by Auto"
            : autoMountsThisComputer({ platform: hostPlatform, computer: undefined }) ? "this computer selected by Auto" : "the cloud computer Auto picks when one is set up";

  // resolve the mode on open; box endpoints are only ever hit on the
  // cloud path, so local/off can never render a JSON error as an image
  useEffect(() => {
    // Browser and Android own their own live surfaces. Do not provision a VM,
    // wake a box, or churn preview state behind either tab.
    if (panelView !== "computer") return;
    let alive = true;
    setPhase("checking");
    setPolledFrame(null);
    setVmFrame(null);
    setVmViewable(false);
    setVmStatus(null);
    setVpsStatus(null);
    setLocalFrame(null);
    setError(null);
    if (bot.computer === "off" || bot.computer === "browser") {
      setPhase("off");
      return;
    }
    if (bot.computer === "local") {
      if (capabilities.host.platform === "win32") {
        setPhase("windows-computer");
        return;
      }
      if (!providerSupportsLocal) {
        setPhase("engine-unsupported");
        return;
      }
      setPhase(capabilitiesReady && localAvailable ? "local" : "local-unavailable");
      return;
    }
    if (bot.computer === "vm") {
      if (!vmSupported) {
        setPhase("engine-unsupported");
        return;
      }
      let retryTimer: number | undefined;
      api(`/api/bots/${bot.id}/local-computer`)
        .then((rawStatus) => {
          if (!alive) return;
          const status: LocalVmStatus = withoutViewerUrl<LocalVmStatus>(rawStatus);
          setVmStatus(status);
          if (String(rawStatus.viewer_url ?? "").startsWith("http")) setVmViewable(true);
          if (status.ready) {
            vmReadinessAttempts.current = 0;
            setPhase("vm");
          } else if (
            status.container === "running" &&
            status.imageMatches &&
            status.managed &&
            status.network === "loopback" &&
            status.security === "hardened" &&
            status.persistence === "durable" &&
            !status.desktopReady &&
            vmReadinessAttempts.current < 15
          ) {
            vmReadinessAttempts.current += 1;
            setError(null);
            setPhase("checking");
            retryTimer = window.setTimeout(() => setRetry((n) => n + 1), 2000);
          }
          else {
            const canCreateHere =
              status.mode === "per-bot" &&
              status.container === "missing" &&
              status.image &&
              status.create_supported;
            setError(canCreateHere ? null : `${status.problem ?? "The Local VM is not ready"}. Open Settings → Computer.`);
            setPhase("vm-unavailable");
          }
        })
        .catch((e) => {
          if (!alive) return;
          setError(e.message);
          setPhase("vm-unavailable");
        });
      return () => {
        alive = false;
        if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      };
    }
    if (bot.computer === "cloud" && !cloudSupported) {
      setPhase("engine-unsupported");
      return;
    }
    if (bot.computer !== "cloud" && !capabilitiesReady) return;
    if (cloudBackend === "vps") {
      const autoLocal =
        autoReachesHost && bot.computer !== "cloud" && capabilitiesReady && localSelectable;
      if (!vpsSupported) {
        if (autoLocal) setPhase("local");
        else {
          setPhase("engine-unsupported");
        }
        return;
      }
      api(`/api/bots/${bot.id}/computer`)
        .then((rawStatus) => {
          if (!alive) return;
          const status: VpsComputerStatus = rawStatus;
          setVpsStatus(status);
          if (!status.configured) {
            if (autoLocal) setPhase("local");
            else {
              setError("Add the VPS SSH config alias in Settings → Computer.");
              setPhase("vps-unconfigured");
            }
            return;
          }
          if (status.ready) {
            setBoxState(status.container ?? null);
            setPhase("ready");
            return;
          }
          // App updates can bump IMAGE_LAYER_VERSION while this bot still has
          // a managed container from the previous release. Provision refuses
          // to overwrite it by design, so surface the explicit replacement
          // path instead of automatically issuing a request that can only 409.
          if (status.managed && status.container !== "missing" && !status.imageMatches) {
            setError(status.problem);
            setPhase("vps-incompatible");
            return;
          }
          if (bot.computer === "cloud") {
            setPhase("starting");
            return api(`/api/bots/${bot.id}/computer/provision`, { method: "POST" }).then((result) => {
              if (!alive) return;
              setBoxState(result.container ?? null);
              if (result.ready) setPhase("ready");
              else {
                setError(result.problem ?? "The VPS Cua desktop is not ready yet");
                setPhase("error");
              }
            });
          }
          if (autoLocal) {
            setPhase("local");
            return;
          }
          setBoxState(status.container ?? null);
          setError(
            bot.autoStartVps
              ? `${status.problem ?? "No ready VPS container"}. Auto will prepare or wake it when this bot next works.`
              : `${status.problem ?? "No ready VPS container"}. Enable Start hosted computer automatically below, or choose Cloud to provision it.`,
          );
          setPhase(status.container === "stopped" ? "vps-stopped" : "vps-unconfigured");
        })
        .catch((e) => {
          if (!alive) return;
          setError(describeDesktopOnlyRouteError(routeErrorFrom(e)));
          setPhase("error");
        });
      return () => {
        alive = false;
      };
    }
    // cloud, or auto (cloud box wins when one exists, else local in-app)
    api(`/api/bots/${bot.id}/computer`)
      .then((status) => {
        if (!alive) return;
        const autoLocal = autoSelectsLocalComputer({
          platform: capabilities.host.platform,
          computer: bot.computer,
          capabilitiesReady,
          localSelectable,
        });
        if (!status.configured) {
          setPhase(autoLocal ? "local" : "unconfigured");
          return;
        }
        if (!status.box && autoLocal) {
          setPhase("local");
          return;
        }
        setPhase("starting");
        return api(`/api/bots/${bot.id}/computer/provision`, { method: "POST" }).then((r) => {
          if (!alive) return;
          setBoxState(r.state ?? null);
          setPhase("ready");
        });
      })
      .catch((e) => {
        if (!alive) return;
        setError(describeDesktopOnlyRouteError(routeErrorFrom(e)));
        setPhase("error");
      });
    return () => {
      alive = false;
    };
  }, [
    bot.id,
    bot.computer,
    bot.autoStartVps,
    cloudBackend,
    retry,
    capabilitiesReady,
    localSelectable,
    isLinux,
    providerSupportsLocal,
    vmSupported,
    cloudSupported,
    vpsSupported,
    state.config?.vps?.sshAlias,
    panelView,
  ]);

  // cloud preview: SSE frames win while the bot works; otherwise poll.
  // Every preview poll below gates on visibility and slows way down for an
  // idle bot — a drawer left open overnight must not keep shooting.
  const pageVisible = usePageVisible();
  // A phone also gets no live frames (store: screens off), so the poll below
  // is its only feed; half the rate keeps a drawer left open off the radio.
  const phone = isPhoneClient();
  const live = state.screens[bot.id];
  const liveNotice = state.screenNotices?.[bot.id];
  const sseFlowing = Boolean(bot.busy && live);
  const inFlight = useRef(false);
  useEffect(() => {
    if (panelView !== "computer" || phase !== "ready" || sseFlowing || viewerOpen || !pageVisible) return;
    let alive = true;
    const shoot = async () => {
      if (inFlight.current) return;
      inFlight.current = true;
      try {
        const { png, format } = await api(`/api/bots/${bot.id}/computer/screenshot`, { method: "POST" });
        if (alive) setPolledFrame({ png, mime: format === "jpeg" ? "image/jpeg" : "image/png" });
      } catch {
        /* box mid-command or asleep — next tick */
      } finally {
        inFlight.current = false;
      }
    };
    void shoot();
    const timer = setInterval(shoot, phonePollMs(bot.busy ? 4000 : 30_000, phone));
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [panelView, phase, sseFlowing, bot.id, viewerOpen, pageVisible, bot.busy]);

  // Local VM preview comes directly from Cua Driver through the harness. It
  // does not use the password-protected noVNC viewer or cloud endpoints.
  const vmInFlight = useRef(false);
  useEffect(() => {
    if (panelView !== "computer" || phase !== "vm" || viewerOpen || !pageVisible) return;
    let alive = true;
    const shoot = async () => {
      if (vmInFlight.current) return;
      vmInFlight.current = true;
      try {
        const { image } = await api(`/api/bots/${bot.id}/local-computer/screenshot`, { method: "POST" });
        if (alive && typeof image === "string") setVmFrame(image);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      } finally {
        vmInFlight.current = false;
      }
    };
    void shoot();
    const timer = window.setInterval(() => void shoot(), phonePollMs(bot.busy ? 3000 : 30_000, phone));
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [panelView, phase, bot.id, viewerOpen, pageVisible, bot.busy]);

  // The interactive viewer connects straight to the container and the preview poll above pauses while it is open, so tell the
  // harness the owner is still there; it stops with the viewer.
  useEffect(() => {
    if (panelView !== "computer" || phase !== "vm" || !viewerOpen) return;
    const beat = () => { void api(`/api/bots/${bot.id}/local-computer/keepalive`, { method: "POST" }).catch(() => undefined); };
    beat();
    const timer = window.setInterval(beat, VIEWER_KEEPALIVE_MS);
    return () => window.clearInterval(timer);
  }, [panelView, phase, viewerOpen, bot.id]);

  // local preview: frames from the Electron main process. The FIRST capture
  // attempt is what makes macOS show the Screen Recording prompt (there is
  // no reliable pre-grant flow on macOS 15+), so repeated empty frames mean
  // the user denied — surface the Settings repair path instead of spinning.
  const [localMisses, setLocalMisses] = useState(0);
  useEffect(() => {
    if (panelView !== "computer" || phase !== "local" || !window.muragebox || isLinux || !pageVisible) return;
    let alive = true;
    setLocalMisses(0);
    const shoot = async () => {
      try {
        const url = await window.muragebox!.screenFrame();
        if (alive && url) setLocalFrame(url);
        else if (alive) setLocalMisses((n) => n + 1);
      } catch {
        if (alive) setLocalMisses((n) => n + 1);
      }
    };
    void shoot();
    // A real ScreenCaptureKit capture + PNG encode per tick: idle bots get a
    // slow heartbeat, working ones the live cadence.
    const timer = setInterval(shoot, bot.busy ? 3000 : 30_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [panelView, phase, isLinux, pageVisible, bot.busy, bot.id]);

  const lastScreenMessage = [...bot.messages].reverse().find((m) => m.kind === "screen" && (m.png || m.hasImage));
  // A hydrated page carries the last frame's row without its pixels
  // (upstream #1527); fetch them so the panel still opens on that frame.
  const pagedFrame = usePagedScreenFrame(bot.threadId, lastScreenMessage && !lastScreenMessage.png ? lastScreenMessage.id : undefined);
  const cloudFrame =
    live ??
    polledFrame ??
    (lastScreenMessage?.png ? { png: lastScreenMessage.png, mime: lastScreenMessage.mime ?? "image/png" } : pagedFrame);
  const frameSrc =
    phase === "vm"
      ? vmFrame
      : phase === "local" && !isLinux
      ? localFrame
      : phase === "ready" || phase === "starting"
        ? cloudFrame && `data:${cloudFrame.mime};base64,${cloudFrame.png}`
        : null;
  const previewOpensDesktop = Boolean(
    frameSrc &&
      ((phase === "vm" && vmViewable) || phase === "ready"),
  );

  // who-is-driving: SSE keeps this fresh; the mount fetch covers a panel
  // opened after the last frame (e.g. an app reload mid-hold)
  const control = state.computerControl[bot.id] ?? { held: false, helpReason: null };
  useEffect(() => {
    let alive = true;
    api(`/api/bots/${bot.id}/computer/control`)
      .then((raw) => {
        if (!alive) return;
        const snap = computerControlSnapshotSchema.parse(raw);
        dispatch({
          type: "computerControl",
          botId: bot.id,
          held: snap.held === true,
          helpReason: snap.helpReason,
        });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bot.id]);
  const requestControl = useCallback(async (action: ComputerControlAction) => {
    const snap = computerControlSnapshotSchema.parse(await api(`/api/bots/${bot.id}/computer/control`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }));
    dispatch({
      type: "computerControl",
      botId: bot.id,
      held: snap.held === true,
      helpReason: snap.helpReason,
    });
    return snap;
  }, [bot.id, dispatch]);

  const setNativeBrowserControl = useCallback(async (held: boolean): Promise<boolean> => {
    const setter = window.muragebox?.browser?.setHumanControl;
    if (!setter) return true;
    const profile = bot.browserProfile === "guest" ? "guest" : bot.browserProfile ?? "";
    return (await setter(bot.id, held, profile)) === true;
  }, [bot.browserProfile, bot.id]);

  const transitionControl = useCallback(async (action: ComputerControlAction) => {
    // BrowserPanel performs the same two-phase transition itself. Every
    // other computer surface must also gate Electron's direct browser host:
    // the server hold is bot-wide, and a shell-capable agent can otherwise
    // bypass the server proxy while the person drives Local VM/Box/VPS.
    return transitionComputerControlLease({
      action,
      syncNativeBrowser: panelView !== "browser",
      requestControl,
      setNativeBrowserControl,
    });
  }, [panelView, requestControl, setNativeBrowserControl]);

  const controlAction = useCallback(async (action: ComputerControlAction): Promise<boolean> => {
    setControlPending(true);
    setError(null);
    try {
      await transitionControl(action);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setControlPending(false);
    }
  }, [transitionControl]);

  // ── stopping a bot that is driving THIS screen ──────────────────────────
  // The harness platform decides, not the browser's: the same announcement
  // `planComputerDestinationChange` consults, for the same reason.
  // Auto is the default and on macOS it mounts this very desktop, so "is this
  // bot on my screen" is not the same question as `bot.computer === "local"`.
  const usingThisScreen = Boolean(bot.busy) && autoMountsThisComputer({ platform: hostPlatform, computer: bot.computer });
  const takeScreen = useCallback(async () => (await transitionControl("take")).held === true, [transitionControl]);
  // Names no run, on purpose: this is "off my screen", and it counts as done only when the bot is idle (confirmIdle).
  const stopTurn = useCallback(async () => {
    await api(`/api/bots/${bot.id}/interrupt`, { method: "POST", body: JSON.stringify({ threadId: bot.threadId, queueIds: [] }) });
  }, [bot.id, bot.threadId]);
  // A 200 from the stop is not proof the bot stopped; the bot list is.
  const confirmIdle = useCallback(async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const bots: Array<{ id: string; busy?: boolean }> = (await api("/api/bots?messages=0")).bots ?? [];
      if (bots.find((candidate) => candidate.id === bot.id)?.busy !== true) return true;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  }, [bot.id]);
  // Choosing a destination that takes this screen away IS "stop using my
  // computer". The harness only interrupts for a bot explicitly on "local"
  // (server/index.ts), so on the default Auto the click changed a label and
  // stopped nothing; this makes the gesture mean what it says.
  const revokeThisScreen = useCallback(async () => {
    const outcome = await stopDesktopControl({ takeScreen, stopTurn, confirmIdle });
    if (outcome.kind !== "stopped") setError(desktopStopMessage(outcome, bot.name));
  }, [bot.name, confirmIdle, stopTurn, takeScreen]);

  const expandBrowser = useCallback(() => {
    onExpandBrowser?.(bot.id);
  }, [bot.id, onExpandBrowser]);

  const openDesktop = async () => {
    setPending("join");
    setControlPending(true);
    setError(null);
    let tookControl = false;
    // A plain-web development session still needs a synchronous blank tab;
    // the packaged app uses the reliable Electron viewer window below.
    let fallbackTab: Window | null = null;
    if (!window.muragebox?.desktopViewer && !window.muragebox?.openExternal && !nativeHas("openExternal")) {
      fallbackTab = window.open("", "_blank");
      if (fallbackTab) fallbackTab.opener = null;
    }
    try {
      if (!control.held) {
        await transitionControl("take");
        tookControl = true;
      }

      // The Local VM's viewer address carries its desktop password: ask at the click and keep it nowhere.
      const viewerUrl = phase === "ready"
        ? (await api(`/api/bots/${bot.id}/computer/join`, { method: "POST" })).joinUrl
        : phase === "vm" ? (await api(`/api/bots/${bot.id}/local-computer`)).viewer_url : null;
      if (typeof viewerUrl !== "string" || !viewerUrl.startsWith("http")) throw new Error("The computer did not return a live desktop link");

      if (window.muragebox?.desktopViewer) {
        const opened = await window.muragebox.desktopViewer.open(viewerUrl, `${bot.name}'s live desktop`, bot.id);
        if (!opened) throw new Error("Murage could not open the live desktop");
      } else if (fallbackTab) {
        fallbackTab.location.replace(viewerUrl);
      } else if (nativeHas("openExternal")) {
        // The phone app: the live desktop opens in the system browser.
        await callNative("openExternal", viewerUrl);
      } else if (window.muragebox?.openExternal) {
        const opened = await window.muragebox.openExternal(viewerUrl);
        if (!opened) throw new Error("Murage could not open the live desktop link");
      } else if (!window.open(viewerUrl, "_blank", "noopener")) {
        throw new Error("Your browser blocked the live desktop tab");
      }
    } catch (e) {
      fallbackTab?.close();
      // Release the bot before waiting on best-effort tunnel cleanup. A sick
      // SSH process must never leave the agent paused indefinitely.
      if (tookControl) await transitionControl("release").catch(() => {});
      if (phase === "ready" && cloudBackend === "vps") {
        await api(`/api/bots/${bot.id}/computer/viewer-close`, { method: "POST", body: "{}" }).catch(() => {});
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(null);
      setControlPending(false);
    }
  };

  const run = (kind: "sleep" | "provision") => {
    setPending(kind);
    setError(null);
    api(`/api/bots/${bot.id}/computer/${kind}`, { method: "POST" })
      .then((result) => {
        if (kind === "provision") {
          setBoxState(result.container ?? null);
          if (result.ready) setPhase("ready");
          else {
            setError(result.problem ?? "The VPS Cua desktop is not ready yet");
            setPhase("error");
          }
        }
        if (kind === "sleep") {
          setBoxState(cloudBackend === "vps" ? "stopped" : "archived");
          if (cloudBackend === "vps") setPhase("vps-stopped");
        }
      })
      .catch((e) => {
        setError(e.message);
      })
      .finally(() => setPending(null));
  };

  const runVmAction = async (action: "vm-create" | "vm-recreate" | "vm-delete") => {
    if (
      (action === "vm-recreate" || action === "vm-delete") &&
      !window.confirm(
        action === "vm-delete"
          ? `Delete ${bot.name}'s Local VM? Its private durable workspace will remain.`
          : `Replace ${bot.name}'s Local VM? Its private durable workspace will remain.`,
      )
    ) return;
    setPending(action);
    setError(null);
    setVmStatus(null);
    vmReadinessAttempts.current = 0;
    try {
      if (action !== "vm-create") {
        await api(`/api/bots/${bot.id}/local-computer/remove`, {
          method: "POST",
          body: "{}",
        });
      }
      if (action !== "vm-delete") {
        const status: LocalVmStatus = withoutViewerUrl<LocalVmStatus>(await api(`/api/bots/${bot.id}/local-computer/run`, {
          method: "POST",
          body: "{}",
        }));
        setVmStatus(status);
        setPhase(status.ready ? "vm" : "checking");
      } else {
        setVmStatus((current) => current ? { ...current, container: "missing", ready: false } : current);
        setPhase("vm-unavailable");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("vm-unavailable");
    } finally {
      setPending(null);
      setRetry((n) => n + 1);
    }
  };

  const replaceVpsComputer = async () => {
    if (!window.confirm(`Replace ${bot.name}'s VPS computer with the version required by this Murage update? Files stored only inside the disposable container will be deleted.`)) return;
    setPending("vps-replace");
    setError(null);
    try {
      await api(`/api/bots/${bot.id}/computer/remove`, { method: "POST", body: "{}" });
      const result: VpsComputerStatus = await api(`/api/bots/${bot.id}/computer/provision`, {
        method: "POST",
        body: "{}",
      });
      setVpsStatus(result);
      setBoxState(result.container ?? null);
      setPhase(result.ready ? "ready" : "error");
      if (!result.ready) setError(result.problem ?? "The replacement VPS Cua desktop is not ready yet");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPhase("error");
    } finally {
      setPending(null);
      setRetry((n) => n + 1);
    }
  };

  const openVmSettings = () => {
    dispatch({ type: "toggleAppSettings", open: true, section: "computer" });
  };

  // The VPS connection lives with the other computers (0.1.62).
  const openConnectionSettings = () => {
    dispatch({ type: "toggleAppSettings", open: true, section: "computer" });
  };

  const emptyState = {
    checking: "Checking…",
    starting: "Starting your bot's computer…",
    unconfigured: "No cloud computer configured",
    "vps-unconfigured": "No managed VPS computer is configured for this bot",
    "vps-incompatible": "This VPS computer belongs to an earlier Murage version",
    "vps-stopped": "The managed VPS computer is stopped",
    "local-unavailable": localDisabledReason ?? "Local computer control isn't ready.",
    "vm-unavailable": "The Local VM isn't available for this bot",
    "windows-computer": windowsThisComputerText({ localReady: localAvailable, disabledReason: localDisabledReason }),
    "engine-unsupported": engineWithoutComputerText(selectedInstance?.displayName),
    off: "This bot's computer is off",
    error: "Couldn't reach the computer",
  } satisfies Record<Exclude<Phase, "ready" | "local" | "vm">, string>;

  const shown: ComputerPanelView = panelView === "browser" && browserEnabled ? "browser" : panelView === "android" && androidConnected ? "android" : "computer";
  const title = withPossessive(!phone && shown === "browser" ? t("browser.ownBrowser", { name: bot.name }) : sw("botSide.computer", { name: bot.name }), bot.name);
  const tabs = ([
    browserEnabled && (["browser", Globe, t("settings.bot.browser.title")] as const),
    ["computer", Monitor, t("settings.bot.computer.title")],
    androidConnected && (["android", Smartphone, "Android"] as const),
  ] as const).filter((tab) => tab !== false);
  // A bot that asked for help has the same button in its own card below, with the reason.
  const canTakeOver = shown === "computer" && (phase === "ready" || phase === "vm") && !control.held && !control.helpReason;

  return (
    <>
    <aside
      {...props}
      aria-labelledby={titleId}
      className={cn(
        "animate-panel-in relative flex h-full flex-col border-l border-hairline/40 bg-panel",
        "md:shrink-0",
        over && PANEL_OVER,
        "max-md:absolute max-md:inset-0 max-md:z-40 max-md:w-full",
        // Covering the chat means covering its header's status-bar inset too.
        "max-md:pt-[var(--inset-top)] max-md:pb-[var(--inset-bottom)]",
      )}
      style={narrow ? undefined : { width: panelWidth }}
      onKeyDown={(event) => {
        // While you drive, Escape belongs to the page or the screen in here.
        if (event.key !== "Escape" || !over || control.held || !canHandleLayerEscape(null, event.nativeEvent)) return;
        event.preventDefault();
        close();
      }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize panel"
        onPointerDown={onResizeStart}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeEnd}
        onPointerCancel={onResizeEnd}
        // a drag handle on a touch screen fights the scroll gesture, and there
        // is no column left to resize once the panel is full-width
        data-no-window-drag="" className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize hover:bg-accent/40 max-md:hidden"
      />
      {/* The head: whose browser or computer it is, and Close. Under it the choice between them, and the one way to
          take the wheel. The bot's settings are in the bar. */}
      <PanelHead id={titleId} title={title} closeName={t("computerPanel.closeAria")} onClose={close} drag={windowDrag}>
        {!phone && (
          computerPanelHeaderMode({ phone, androidConnected, browserEnabled }) === "tabs" && (
            <div role="group" aria-label={title} className="lk-seg min-w-0">
              {tabs.map(([view, Icon, word]) => (
                <button
                  key={view}
                  type="button"
                  onClick={() => { setError(null); selectPanelView(view); }}
                  aria-pressed={shown === view}
                  title={word}
                  className={cn("flex min-w-0 items-center gap-1.5", shown === view && "bg-(--sel) text-ink [box-shadow:inset_0_0_0_1px_var(--sel-line)]")}
                >
                  <Icon size={15} className="shrink-0" aria-hidden="true" /> <span className="truncate">{word}</span>
                </button>
              ))}
            </div>
          )
        )}
      </PanelHead>
      {!phone && (
        <div className="flex px-3 pb-2 has-[>:only-child:empty]:hidden">
          <div ref={setHeadSlot} className="ml-auto flex min-w-0 items-center gap-2">
            {canTakeOver && (
              <TakeOverButton busy={pending === "join"} disabled={controlPending || pending === "join" || (phase === "vm" && !vmViewable)} onClick={() => void openDesktop()}
                title={phase === "vm" ? "Pause the bot's hands and open the Local VM's live desktop" : "Pause the bot's hands and drive this computer yourself"}>{sw("browser.takeOver")}</TakeOverButton>
            )}
          </div>
        </div>
      )}

      {phone ? (
        <PhoneComputerPanelBody bot={bot} />
      ) : panelView === "browser" && browserEnabled ? (
        <div className="flex min-h-0 flex-1 flex-col px-4 pb-4">
          <BrowserPanel
            bot={bot}
            control={control}
            controlPending={controlPending}
            onControl={controlAction}
            controlSlot={headSlot}
            onExpand={onExpandBrowser ? expandBrowser : undefined}
          />
          {error && (
            <div role="alert" className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
              {error}
            </div>
          )}
        </div>
      ) : panelView === "android" && androidConnected ? (
        <div className="flex-1 overflow-y-auto px-4 pt-2">
          <AndroidDevicePanel status={androidStatus} />
        </div>
      ) : (
      <div className="flex-1 overflow-y-auto px-3 pb-5">
          <ScreenStreamNotice message={liveNotice} />
          {/* Screen preview */}
          <div className="mb-1.5 mt-2 flex items-center justify-between text-[13px] text-ink-secondary">
            <span>{computerScreenOwnerLabel({ onThisComputer: screenIsThisComputer(phase), botName: bot.name })}</span>
            {screenIsThisComputer(phase) && <span className="text-[11px]">{t("ux.face-g4.host")}</span>}
            {phase === "vm" && <span className="text-[11px]">{t("ux.face-g4.vm")}</span>}
            {cloudBackend === "vps" && (phase === "ready" || phase === "starting") && <span className="text-[11px]">self-hosted VPS</span>}
        </div>
        <div className={cn("flex w-full items-center justify-center overflow-hidden rounded-[14px] border border-(--lk-line) bg-inset", frameSrc ? "aspect-[16/10]" : "min-h-[150px]")}>
          {frameSrc && previewOpensDesktop ? (
            <button
              type="button"
              onClick={() => void openDesktop()}
              disabled={controlPending || pending === "join"}
              className="group relative flex h-full w-full cursor-pointer items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-wait"
              aria-label={`Open ${bot.name}'s live desktop`}
              title="Open live desktop"
            >
              <img
                src={frameSrc}
                alt={computerScreenOwnerLabel({ onThisComputer: screenIsThisComputer(phase), botName: bot.name })}
                className="h-full w-full object-contain transition group-hover:brightness-75 group-focus-visible:brightness-75"
              />
              <span className="pointer-events-none absolute right-2 top-2 flex items-center gap-1 rounded-md bg-black/70 px-2 py-1 text-[11px] font-medium text-white opacity-80 shadow-sm transition group-hover:opacity-100 group-focus-visible:opacity-100">
                {pending === "join" ? <Loader2 size={12} className="animate-spin" /> : <Maximize2 size={12} />}
                Open
              </span>
            </button>
          ) : frameSrc ? (
            <img
              src={frameSrc}
              alt={computerScreenOwnerLabel({ onThisComputer: screenIsThisComputer(phase), botName: bot.name })}
              className="h-full w-full object-contain"
              title={phase === "vm" ? "Watch-only preview" : undefined}
            />
          ) : (
            <div className="flex flex-col items-center gap-2 px-6 text-center text-ink-secondary">
              {phase === "checking" || phase === "starting" || phase === "vm" || (phase === "local" && !isLinux) ? (
                <Loader2 size={18} className="animate-spin" />
              ) : phase === "off" ? (
                <Power size={22} />
              ) : (
                <Monitor size={22} />
              )}
              <span className="text-[12px]">
                {phase === "ready"
                  ? "Waiting for the first frame…"
                  : phase === "vm"
                    ? "Capturing the Local VM screen…"
                  : phase === "local"
                    ? isLinux
                      ? "Ready for approved bot actions. Start the separate preview below when you want to watch the screen."
                      : localMisses >= 3
                      ? "No frames yet; the preview needs Screen Recording permission. After granting, relaunch the app."
                      : "Capturing this computer's screen…"
                    : emptyState[phase]}
              </span>
              {phase === "local" && !isLinux && localMisses >= 3 && (
                <button
                  onClick={() => window.muragebox?.permOpenSettings?.("screen")}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  Open Settings
                </button>
              )}
              {phase === "vm-unavailable" && (
                vmStatus?.mode === "per-bot" && vmStatus.image && vmStatus.create_supported ? (
                  <button
                    onClick={() => void runVmAction(vmStatus.container === "missing" ? "vm-create" : "vm-recreate")}
                    disabled={pending !== null}
                    className="mt-1 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
                  >
                    {(pending === "vm-create" || pending === "vm-recreate") && (
                      <Loader2 size={13} className="mr-1.5 inline animate-spin" />
                    )}
                    {vmStatus.container === "missing" ? `Create ${bot.name}'s VM` : `Replace ${bot.name}'s VM`}
                  </button>
                ) : (
                  <button
                    onClick={openVmSettings}
                    className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                  >
                    Open Local VM setup
                  </button>
                )
              )}
              {(phase === "vps-unconfigured" || phase === "vps-stopped") && (
                <button
                  onClick={openConnectionSettings}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover"
                >
                  Open VPS settings
                </button>
              )}
              {(phase === "vps-stopped" || (phase === "vps-unconfigured" && vpsStatus?.configured)) &&
                (bot.computer === "cloud" || bot.autoStartVps) && (
                <button
                  onClick={() => run("provision")}
                  disabled={pending === "provision"}
                  className="mt-1 rounded-lg bg-control px-3 py-1.5 text-[12px] text-ink hover:bg-raised-hover disabled:opacity-50"
                >
                  {pending === "provision" && <Loader2 size={13} className="mr-1.5 inline animate-spin" />}
                  {phase === "vps-stopped" ? "Start VPS computer" : "Prepare VPS computer"}
                </button>
              )}
              {phase === "vps-incompatible" && vpsStatus?.managed &&
                (bot.computer === "cloud" || bot.autoStartVps) && (
                <button
                  onClick={() => void replaceVpsComputer()}
                  disabled={pending === "vps-replace"}
                  className="mt-1 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white hover:brightness-110 disabled:opacity-50"
                >
                  {pending === "vps-replace" && <Loader2 size={13} className="mr-1.5 inline animate-spin" />}
                  Replace VPS computer
                </button>
              )}
            </div>
          )}
        </div>

        {error && (
          <div className="mt-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12px] text-danger">
            {error}
          </div>
        )}
        {phase === "unconfigured" && (
          <div className="mt-3 rounded-xl bg-card p-4">
            <div className="mb-3 text-[13px] text-ink-secondary">
              Add a Box API key to give this bot a cloud computer; it spins up right here.
            </div>
            <ApiKeyRow
              section="box"
              onSaved={(configured) => configured && setRetry((n) => n + 1)}
            />
          </div>
        )}
        {phase === "vps-unconfigured" && (
          <div className="mt-3 rounded-xl bg-card p-4">
            <div className="mb-3 text-[13px] text-ink-secondary">
              Configure the VPS SSH alias in Settings → Computer. Auto only reuses an existing ready container.
            </div>
            <button
              onClick={openConnectionSettings}
              className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover"
            >
              Open VPS settings
            </button>
          </div>
        )}

        {phase === "vm" &&
          vmStatus?.mode === "per-bot" &&
          window.muragebox?.desktopWorkspace &&
          onOpenVmWorkspace && (
            <button
              type="button"
              onClick={() => onOpenVmWorkspace(bot.id)}
              disabled={pending !== null}
              className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg border border-accent/30 bg-accent/10 py-2 text-[13px] font-medium text-ink hover:bg-accent/15 disabled:opacity-50"
              title="Watch two Local VM desktops together without pausing either bot"
            >
              <Columns2 size={14} />
              Open two desktops
            </button>
          )}

        {/* Who is driving — take the wheel / hand it back */}
        {(phase === "ready" || phase === "vm") && control.helpReason && !control.held && (
          <div className="mt-3 rounded-xl border border-warning/25 bg-warning/10 p-4">
            <div className="text-[13px] leading-relaxed text-warning">
              <b>{bot.name}</b> asked for your hands: {control.helpReason}
            </div>
            <div className="mt-2 flex gap-2">
              <button
                onClick={() =>
                  phase === "vm" || phase === "ready" ? void openDesktop() : controlAction("take")
                }
                disabled={controlPending || pending === "join"}
                className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50"
              >
                {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Hand size={14} />}
                {sw("browser.takeOver")}
              </button>
              <button
                onClick={() => controlAction("dismiss-help")}
                disabled={controlPending}
                className="rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {(phase === "ready" || phase === "vm") && control.held && (
          <div className="mt-3 rounded-xl border border-accent/25 bg-accent/10 p-4">
            <div className="text-[13px] leading-relaxed text-ink">
              You have the wheel; the bot's clicks and keystrokes are refused until you hand it back.
              {phase === "ready" && " Use Open desktop to drive."}
              {phase === "vm" && " Use Open desktop to drive; the preview here is watch-only."}
            </div>
            <button
              onClick={() => {
                controlAction("release");
                void window.muragebox?.desktopViewer?.close(bot.id);
              }}
              disabled={controlPending}
              className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg bg-accent py-2 text-[13px] font-medium text-white hover:brightness-110 disabled:opacity-50"
            >
              <Hand size={14} />
              Hand control back
            </button>
          </div>
        )}
        {phase === "vm" && vmViewable && control.held && (
          <button
            onClick={() => void openDesktop()}
            disabled={pending === "join"}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
            title="Open the Local VM's live desktop inside Murage"
          >
            {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Monitor size={14} />}
            Open live desktop
          </button>
        )}
        {phase === "vm" && vmStatus?.mode === "per-bot" && (
          <button
            onClick={() => void runVmAction("vm-delete")}
            disabled={pending !== null || bot.busy}
            className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-danger/30 py-2 text-[13px] text-danger hover:bg-danger/10 disabled:opacity-50"
            title={bot.busy ? "Stop this bot's turn before deleting its VM" : `Delete ${bot.name}'s Local VM`}
          >
            {pending === "vm-delete" ? <Loader2 size={14} className="animate-spin" /> : <Power size={14} />}
            Delete this bot's VM
          </button>
        )}
        {/* Cloud-only actions */}
        {phase === "ready" && (
          <div className="mt-3 flex gap-2">
            {control.held && (
              <button
                onClick={() => void openDesktop()}
                disabled={pending === "join"}
                className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-control py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
              >
                {pending === "join" ? <Loader2 size={14} className="animate-spin" /> : <Monitor size={14} />}
                Open live desktop
              </button>
            )}
            {(cloudBackend === "vps" || boxState !== "archived") && (
              <button
                onClick={() => run("sleep")}
                disabled={pending === "sleep"}
                className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover disabled:opacity-50"
                title="Put the computer to sleep"
              >
                {pending === "sleep" ? <Loader2 size={14} className="animate-spin" /> : <Moon size={14} />}
                Sleep
              </button>
            )}
          </div>
        )}

        <LocalScreenPreview />
        {/* Above the readiness cards and the destination grid: while a bot is
            on this screen, stopping it is the only thing in this panel the
            person is here for. */}
        <DesktopStopControl
          botName={bot.name}
          usingThisScreen={usingThisScreen}
          held={control.held}
          takeScreen={takeScreen}
          stopTurn={stopTurn}
          confirmIdle={confirmIdle}
        />
        <LinuxLocalControl />
        <MacLocalControl />

        {/* Computer source */}
          <div className="mt-4">
            <details className="text-[12.5px] text-ink-secondary">
              <summary className="flex min-h-8 cursor-pointer items-center justify-between">
                <span className="font-semibold">{t("ux.face-g4.runsOn")}</span>
                <span className="text-ink underline underline-offset-4">{t("ux.face-g4.how")}</span>
              </summary>
              {!bot.computer && `${autoDescription} `}
              Pick where this bot's computer lives. <b className="text-ink">{t("ux.face-g4.vm")}</b> is a Cua-controlled Linux desktop
              in a container on this machine, kept apart from your own desktop. Set it up in App
              Settings → Computer.
            </details>
          <ComputerDestinationGrid autoDescription={autoReachesHost && autoCanUseLocal ? undefined : autoDescription} bot={bot.name} value={bot.computer ?? "auto"} unavailable={{
            ...(!cloudSupported ? { cloud: "This engine cannot use cloud computer tools" } : {}),
            ...(!vmSupported ? { vm: "This engine cannot use the Local VM" } : {}),
            ...(!localSelectable ? { local: localDisabledReason ?? "Local control is not ready" } : {}),
            ...(!builtInBrowserEnabled(state.config)
              ? { browser: !builtInBrowserEnabled(state.config) ? "Enable Browser in Settings" : "Browser setup required on this host" } : {}),
          }} onSelect={(mode) => {
            const plan = planComputerDestinationChange({ capabilities, harness: state.config?.harness, current: bot.computer, next: mode, autoApprove: bot.autoApprove });
            if (!plan) return;
            if (plan.kind === "warn") { setLocalAutoWarningChoice(plan.choice); setLocalAutoWarning(true); return; }
            dispatch({ type: "updateBot", botId: bot.id, patch: plan.patch });
            // "Off" on a bot that is on this screen means stop, not just
            // "stop next time". The harness covers only the explicit-"local"
            // case, so Auto — the default — is revoked from here.
            if (bot.busy && switchRevokesThisComputer({ platform: hostPlatform, from: bot.computer, to: mode === "auto" ? undefined : mode })) {
              void revokeThisScreen();
            }
          }} />
          {bot.computer === "vm" && vmSupported && <DesktopSetup />}
          {!bot.computer && autoReachesHost && localSelectable && (
            <div className="mt-3 flex items-center justify-between gap-4 rounded-lg bg-inset px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[13px] text-ink">Using this computer on Auto</div>
                <div className="mt-0.5 text-[11.5px] text-ink-secondary">
                  {bot.hostComputerConsent === "allowed"
                    ? "Allowed for this bot."
                    : bot.hostComputerConsent === "declined"
                      ? "Not allowed. Auto keeps this bot off your screen."
                      : "Asks you the first time this bot would use your screen."}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {/* MAIN-RULING n4:13841 M1: one click to Allow from here, never a dead end (No limits never shows the card itself). */}
                {bot.hostComputerConsent !== "allowed" && (
                  <button
                    type="button"
                    onClick={() => dispatch({ type: "updateBot", botId: bot.id, patch: { hostComputerConsent: "allowed" } })}
                    className="shrink-0 rounded-full border border-hairline/50 px-3 py-1 text-[12px] text-ink hover:bg-control"
                  >
                    Allow
                  </button>
                )}
                {(bot.hostComputerConsent === "allowed" || bot.hostComputerConsent === "declined") && (
                  <button
                    type="button"
                    onClick={() => dispatch({ type: "updateBot", botId: bot.id, patch: { hostComputerConsent: "ask" } })}
                    className="shrink-0 rounded-full border border-hairline/50 px-3 py-1 text-[12px] text-ink hover:bg-control"
                  >
                    Ask again
                  </button>
                )}
              </div>
            </div>
          )}
          {bot.computer === "browser" && <p role="status" className="mt-3 text-[12px] text-ink-secondary">
            Browser tools can work with web pages without desktop access. {browserEnabled ? "Open the Browser tab above to view it." : "An interactive browser preview is unavailable here."}
          </p>}
          {(!bot.computer || bot.computer === "cloud") && (
            <>
              <CloudBackendPicker
                value={cloudBackend}
                vpsSupported={vpsSupported}
                onChange={(backend) => dispatch({ type: "updateBot", botId: bot.id, patch: { cloudBackend: backend } })}
              />
              {!bot.computer && cloudBackend === "vps" && (
                <div className="mt-3 flex items-center justify-between gap-4 rounded-lg bg-inset px-3 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[13px] text-ink">Start hosted computer automatically</div>
                    <div className="mt-0.5 text-[11.5px] text-ink-secondary">
                      Off by default. When enabled, Auto may create or wake this bot's managed container.
                    </div>
                  </div>
                  <Switch
                    checked={Boolean(bot.autoStartVps)}
                    aria-label="Start hosted computer automatically"
                    onClick={() => dispatch({
                      type: "updateBot",
                      botId: bot.id,
                      patch: { autoStartVps: !bot.autoStartVps },
                    })}
                  />
                </div>
              )}
            </>
          )}
        </div>

        {/* Routines */}
        <div className="mt-4 rounded-xl bg-card p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[15px] font-medium text-ink">
              <CalendarClock size={16} className="text-accent" />
              Routines
            </div>
            {botRoutines.length > 0 && (
              <span className="rounded-full bg-control px-2 py-0.5 text-[10px] font-medium text-ink-secondary">
                {botRoutines.length}
              </span>
            )}
          </div>
          <div className="mt-0.5 text-[13px] text-ink-secondary">{t("routines.scheduleHere", { bot: bot.name })}</div>
          {capabilitiesReady && localAvailable && localSelectable && selectedInstance?.snapshot.state === "available" && selectedInstance.driverKind !== "boxAgent" && (
            <div className="mt-0.5 text-[13px] text-ink-secondary">{routineCopy.setup}</div>
          )}
          {!computerDestination && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-[11.5px] leading-relaxed text-warning">
              <Power size={13} className="mt-0.5 shrink-0" />
              {routineCopy.off}
            </div>
          )}
          {activeRoutineRun && (
            <button
              onClick={() => dispatch({ type: "showRoutines" })}
              className="mt-3 flex w-full items-center gap-2 rounded-lg border border-accent/25 bg-accent/10 px-3 py-2 text-left text-[12px] text-accent hover:bg-accent/15"
            >
              <Loader2 size={13} className={activeRoutineRun.status === "queued" ? "" : "animate-spin"} />
              <span className="min-w-0 flex-1 truncate">
                {activeRoutineRun.routineName} · {activeRoutineRun.status === "waiting" ? "needs you" : activeRoutineRun.status === "needs-you" ? "waiting on you" : activeRoutineRun.status}
              </span>
            </button>
          )}
          {botRoutines.length > 0 && (
            <div className="mt-3 space-y-1.5">
              {botRoutines.slice(0, 3).map((routine) => (
                <button
                  key={routine.id}
                  onClick={() => dispatch({ type: "showRoutines" })}
                  className="flex w-full items-center gap-2 rounded-lg bg-inset px-3 py-2 text-left hover:bg-control/60"
                >
                  <span className={cn("size-1.5 shrink-0 rounded-full", routine.enabled ? "bg-success" : "bg-ink-secondary/40")} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium text-ink">{routine.name}</span>
                    <span className="block truncate text-[10.5px] text-ink-secondary">
                      {routineScheduleLabel(routine)}{routine.runOn === "cloud" && ` · ${t("routines.cloudUnavailable")}`}
                    </span>
                  </span>
                  <span className="shrink-0 text-[10px] text-ink-secondary">{nextRunLabel(routine.nextRunAt)}</span>
                </button>
              ))}
            </div>
          )}
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => setCreating(true)}
              className="lk-btn flex-1 gap-1.5" data-kind="quiet"
            >
              <Plus size={14} />
              New routine
            </button>
            <button
              onClick={() => dispatch({ type: "showRoutines" })}
              className="flex items-center justify-center gap-1.5 rounded-lg bg-control px-3 py-2 text-[13px] text-ink hover:bg-raised-hover"
              title="Open Routines"
            >
              <CalendarDays size={14} />
              Routines
            </button>
          </div>
        </div>
      </div>
      )}
    </aside>
    {creating && <RoutineEditor bots={[bot]} lockedBotId={bot.id} onClose={() => setCreating(false)} />}
    <LocalComputerAutoWarning
      open={localAutoWarning}
      onCancel={() => setLocalAutoWarning(false)}
      onConfirm={() => {
        dispatch({ type: "updateBot", botId: bot.id, patch: { computer: localAutoWarningChoice === "auto" ? null : "local", acknowledgeLocalAuto: true } });
        setLocalAutoWarning(false);
      }}
    />
    </>
  );
}
