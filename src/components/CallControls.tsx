// The call controls that are on screen before anyone calls: the header's
// call buttons and the overlay switch. The call screens behind them (the
// turn-taking loop, the voice host, the microphone and its speech model)
// load on the first call (spec §6), so a phone that never calls never
// downloads them.
import { leaveSettingsPage } from "@/lib/settings-leave";
import { LazyOverlay } from "@/components/LazyOverlay";
import { t } from "@/lib/i18n";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Clock, Loader2, Phone, PhoneOff, Users, X } from "lucide-react";

import { useStore, viewedTaskBot, type Bot, type Group } from "@/state/store";
import { useCallBudgetEnded, dismissCallBudgetEnded, endCall, startCall, takeCallRequest, useCallRequest, useOnCall } from "@/lib/call";
import { BotAvatar } from "./Avatar";
import { useCallBarState, type CallBarState } from "@/lib/call-bar";
import { useCallSlot } from "@/lib/call-slot";
import { createPortal } from "react-dom";
import { Button, IconButton } from "./ui/Button";
import { Notice } from "./ui/Notice";
import { useClearOfComposer, useNoticeTurn } from "@/lib/notice-lane";
import { CallBarContent } from "./CallBarContent";
import { cn } from "@/lib/cn";
import { callSupport, helpPanelLeft, showsGroupCallButton } from "@/lib/call-support";
import { isPhoneClient } from "@/lib/phone-client";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { retryableLazy } from "./LazyBoundary";

const CallChunk = retryableLazy(() => import("./CallView").then((module) => ({ default: module.Call })));
const GroupCallChunk = retryableLazy(() => import("./GroupCallView").then((module) => ({ default: module.GroupCall })));
const Call = CallChunk.Component;
const GroupCall = GroupCallChunk.Component;

/** Both call screens stay mounted when collapsed. This column only draws their current state. */
export function CallColumn({ name, status, waiting, faces, activity, caption, note, retry, connecting, error, controls, onHangUp, hint }: {
  name: string;
  status: string;
  waiting: boolean;
  faces: ReactNode;
  activity?: string;
  caption?: ReactNode;
  note: string | null;
  retry?: () => void;
  connecting?: boolean;
  error?: string;
  controls: ReactNode;
  onHangUp: () => void;
  hint: string | false;
}) {
  const split = note?.indexOf(". ") ?? -1;
  return (
    <div style={{ top: "var(--inset-top)", bottom: "var(--inset-bottom)" }}
      className="absolute inset-x-0 flex flex-col items-center justify-center-safe gap-5 overflow-y-auto p-6 text-center text-ink [overflow-wrap:anywhere] max-[520px]:gap-3 max-[520px]:p-4 [&>*]:shrink-0 max-[520px]:[&_button]:min-h-11">
      {faces}
      <div className="max-w-full">
        <h2 className="text-[22px]/7 font-semibold max-[520px]:text-[16px]/[22px]">{name}</h2>
        <div role="status" className="mt-1 flex items-center justify-center gap-2 text-[14px]/5 text-ink-secondary">
          {waiting && <Loader2 aria-hidden="true" size={14} className="shrink-0 animate-spin" />}
          {status}
        </div>
      </div>
      {activity && <p className="lk-meta max-w-full truncate" title={activity}>{activity}</p>}
      {caption}
      {note && (
        <div className="w-full max-w-[520px] text-left max-[520px]:[&_.lk-notice]:flex-wrap max-[520px]:[&_.lk-notice-main]:basis-3/4">
          <Notice tone={connecting ? undefined : "warn"} icon={connecting ? Clock : undefined}
            title={split < 0 ? note : note.slice(0, split + 1)} text={split < 0 ? undefined : note.slice(split + 2)}
            action={retry && <Button className="min-[520px]:h-8 max-[520px]:ml-8" onClick={retry}>
              {connecting ? t("gatewayBusy.tryAgain") : t("ux.face-g6b.call.retryMic")}
            </Button>} />
        </div>
      )}
      {error && <div className="w-full max-w-[520px] text-left"><Notice tone="bad" title={error} /></div>}
      <div role="group" aria-label={t("ux.face-g6b.call.controls")} className="flex flex-wrap items-center justify-center gap-2">
        {controls}
        <Button kind="danger" icon={PhoneOff} aria-label={t("ux.face-g6b.call.hang")} onClick={onHangUp}>{t("ux.face-g6b.call.hang")}</Button>
      </div>
      {hint && <div className="lk-meta max-w-[46ch] max-[520px]:hidden" data-call-keyboard-hints>{hint}</div>}
    </div>
  );
}

export function CallButton({ bot }: { bot: Bot }) {
  return (
    <CallTargetButton
      targetId={bot.id}
      targetName={bot.name}
      voices={[bot.voice]}
      setupBotId={bot.id}
      requireExplicitVoices={false}
    />
  );
}

export function CallTargetButton({
  targetId,
  targetName,
  voices,
  setupBotId,
  requireExplicitVoices,
  macOnly = false,
  onStart,
}: {
  targetId: string;
  targetName: string;
  voices: Array<string | undefined>;
  /** Agent profile to open when voice setup is missing (rooms choose a member). */
  setupBotId?: string;
  /** Rooms cannot rely on one workspace fallback for multiple speakers. */
  requireExplicitVoices: boolean;
  /** Only a Mac's own speech helper can drive this call (channel calls). */
  macOnly?: boolean;
  onStart?: () => void;
}) {
  const { state, dispatch } = useStore();
  const { capabilities, ready: capabilitiesReady } = useDesktopCapabilities();
  const onCall = useOnCall();
  const active = onCall === targetId;
  // A Mac recognizes speech on the device. Windows and Linux capture the
  // microphone in the app and transcribe through the workspace's Flux key.
  const macSpeech = capabilities.dictation.available && Boolean(window.muragebox?.speechStart);
  // Windows and Linux transcribe through Flux or the owner's own Groq or
  // OpenAI key, whichever the harness reports can serve it.
  const hostedSpeech =
    Boolean(state.config?.tts?.routes?.transcribe) &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia);
  const { supported, label: unsupportedLabel, reason: unsupportedReason } = callSupport({ macSpeech, hostedSpeech, macOnly });
  const configured = Boolean(state.config?.tts?.configured);
  const everyTargetHasVoice = voices.length > 0 && voices.every((voice) => Boolean(voice));
  const voiceReady =
    configured && (requireExplicitVoices ? everyTargetHasVoice : Boolean(state.config?.tts?.ready || everyTargetHasVoice));
  const unavailable = !active && (!capabilitiesReady || !supported || !voiceReady);
  const voiceSetupRequired = capabilitiesReady && supported && !voiceReady;
  const [helpOpen, setHelpOpen] = useState(false);
  const [panelLeft, setPanelLeft] = useState(0);
  // open the panel from whichever edge keeps it on screen
  useLayoutEffect(() => {
    if (!helpOpen || !buttonRef.current) return;
    const button = buttonRef.current.getBoundingClientRect();
    const column = buttonRef.current.closest("main")?.getBoundingClientRect();
    setPanelLeft(Math.max(helpPanelLeft(button, window.innerWidth), (column?.left ?? 0) - button.left));
  }, [helpOpen]);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const helpId = useId();
  // "Call a bot" from What's new, or Call on the pill, dock or bubble: press this button once it can answer. Already on that call: keep it.
  const callRequest = useCallRequest();
  useEffect(() => {
    if (callRequest === targetId && capabilitiesReady && takeCallRequest(targetId) && !active) buttonRef.current?.click();
  }, [callRequest, targetId, capabilitiesReady, active]);
  const label = active
    ? t("calls.hangUpOn", { name: targetName })
    : !capabilitiesReady
      ? t("calls.checkingAvailability")
      : !supported
        ? unsupportedLabel ?? "Add a Flux key, or an OpenAI or Groq key, in Settings to make calls on this computer"
        : !configured
          ? "Set up a voice in a bot's settings to make calls"
          : !voiceReady
            ? "Pick a voice in a bot's settings to make calls"
            : t("calls.call", { name: targetName });

  const reason = !capabilitiesReady
    ? "Checking whether this device can make calls."
    : !supported
      ? unsupportedReason ?? (capabilities.dictation.available
        ? "The speech service is unavailable in this app build. Restart or update Murage."
        : "Calls on this computer understand you through Flux, or your own OpenAI or Groq key. Add one in Settings.")
      : !configured
          ? t("ux.face-g6b.call.noVoice")
          : !voiceReady
            ? voices.length > 1
              ? t("ux.face-g6b.call.pickAll")
              : t("ux.face-g6b.call.pickVoice")
            : "";

  useEffect(() => {
    if (!helpOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setHelpOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setHelpOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [helpOpen]);

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={buttonRef}
        data-testid={`call-button-${targetId}`}
        onClick={() => {
          if (active) return endCall(targetId);
          if (unavailable) {
            setHelpOpen((open) => !open);
            return;
          }
          onStart?.();
          // A call is already running elsewhere: end it first, with no
          // confirm dialog, so the new call never shares the old one's
          // Call instance and state (App.tsx's `key={activeCallId}`
          // handles the remount; this is what actually changes the key).
          if (onCall && onCall !== targetId) endCall(onCall);
          startCall(targetId);
        }}
        aria-expanded={unavailable ? helpOpen : undefined}
        aria-controls={unavailable ? helpId : undefined}
        aria-label={label}
        title={label}
        className={cn(
          "relative flex size-9 items-center justify-center rounded-full transition-colors max-[520px]:size-11",
          active
            ? "bg-danger text-white hover:brightness-110"
            : unavailable
              ? "text-ink-secondary/50 hover:bg-raised hover:text-ink-secondary"
              : "text-ink-secondary hover:bg-raised hover:text-ink",
        )}
      >
        {active ? <PhoneOff size={17} /> : <Phone size={17} />}
        {unavailable && (
          <span className="absolute right-1 top-1 size-1.5 rounded-full bg-warning ring-2 ring-app" aria-hidden="true" />
        )}
      </button>

      {unavailable && helpOpen && (
        <div
          id={helpId}
          role="group"
          aria-label={t("ux.face-g6b.call.help")}
          className="animate-pop-in absolute z-30 mt-1.5 w-[280px] max-w-[calc(100vw-1.5rem)] text-left shadow-2xl"
          style={{ left: panelLeft }}
        >
          <Notice title={t("ux.face-g6b.call.help")} text={reason}>
            {voiceSetupRequired && (
              <Button className="mt-2 h-auto min-h-9 max-w-full whitespace-normal py-1 [overflow-wrap:anywhere] max-[520px]:min-h-11"
                onClick={() => {
                  setHelpOpen(false);
                  if (setupBotId && setupBotId !== targetId) dispatch({ type: "select", id: setupBotId });
                  dispatch({ type: "toggleSettings", open: true });
                }}>
                {t("ux.face-g6b.call.settings", { bot: state.bots?.find(b => b.id === setupBotId)?.name ?? targetName })}
              </Button>
            )}
          </Notice>
        </div>
      )}
    </div>
  );
}

export function GroupCallButton({ group, members }: { group: Group; members: Bot[] }) {
  if (group.dm) return null;
  if (!showsGroupCallButton({ desktopBridge: Boolean(window.muragebox), phone: isPhoneClient() })) return null;
  return (
    <CallTargetButton
      targetId={group.id}
      targetName={group.name}
      voices={members.map((member) => member.voice)}
      setupBotId={members.find((member) => !member.voice)?.id ?? members[0]?.id}
      requireExplicitVoices
      macOnly
    />
  );
}

/** Mounted once, at Shell level, for whichever bot is on the call — not
 * inside the selected chat. `collapsed` only changes what's rendered; the
 * call itself (`Call`, in CallView.tsx) never unmounts on a thread switch,
 * which is the fix for the moss-approval-bug silent hang-up. */
export function CallOverlay({
  bot,
  collapsed = false,
  onExpand,
}: {
  bot: Bot;
  collapsed?: boolean;
  onExpand?: () => void;
}) {
  const active = useOnCall() === bot.id;
  if (!active) return null;
  // Close ends the call: a call screen that cannot load must not leave the
  // app covered with a call still running.
  return (
    <LazyOverlay name="call" kind="dialog" covers="while-loading" onRetry={CallChunk.retry} onDismiss={() => endCall(bot.id)}>
        <Call bot={bot} collapsed={collapsed} onExpand={onExpand} />
    </LazyOverlay>
  );
}

export function GroupCallOverlay({
  group,
  members,
  collapsed = false,
  onExpand,
}: {
  group: Group;
  members: Bot[];
  collapsed?: boolean;
  onExpand?: () => void;
}) {
  const active = useOnCall() === group.id;
  if (!active) return null;
  return (
    <LazyOverlay name="group-call" kind="dialog" covers="while-loading" onRetry={GroupCallChunk.retry} onDismiss={() => endCall(group.id)}>
        <GroupCall group={group} members={members} collapsed={collapsed} onExpand={onExpand} />
    </LazyOverlay>
  );
}

type Store = ReturnType<typeof useStore>;

/** Mounts the call in progress, if any, keyed to the bot or room actually on
 * the line rather than to whatever is selected (App.tsx's `Shell`,
 * moss-approval-bug.md): switching threads must never unmount it, and
 * calling a different target while one call is collapsed must never reuse
 * its `Call`/`GroupCall` instance (`key={activeCallId}`, callbar-review.md
 * I1). Lives here rather than in App.tsx so the call-host e2e harness can
 * mount this exact block for real (callbar-rereview.md I7) instead of
 * hand-copying it — a revert of the `key`, or of CallView.tsx/
 * GroupCallView.tsx's portal, now fails that suite too, not just App.tsx's
 * own behavior. */
export function CallOverlaySlot({
  state,
  dispatch,
  isCallTargetCovered,
  uncoverCallTarget,
}: {
  state: Store["state"];
  dispatch: Store["dispatch"];
  /** True while some other full-screen surface (a workspace panel) is
   * covering the call's own bot/room, so the call must show its bar
   * instead of its full screen (callbar-rereview.md N4). App.tsx passes
   * its LocalVm/Browser workspace state; nothing else needs to. */
  isCallTargetCovered?: (id: string) => boolean;
  /** Closes whatever is covering the call's target, so returning to the
   * call actually shows it instead of leaving the bar in place. */
  uncoverCallTarget?: (id: string) => void;
}) {
  const activeCallId = useOnCall();
  const budgetEnded = useCallBudgetEnded();
  const activeCallGroup = activeCallId ? state.groups.find((g) => g.id === activeCallId) : undefined;
  const activeCallBotRaw = !activeCallGroup && activeCallId ? state.bots.find((b) => b.id === activeCallId) : undefined;
  // Projected through the same task-thread view ChatView gives every other
  // conversation control (busy, activity, auto-approve), or the call's
  // narration and approval speech can read a different state than the
  // thread it is actually a call about (callbar-review.md I6).
  const activeCallBot = useMemo(() => (activeCallBotRaw ? viewedTaskBot(activeCallBotRaw) : undefined), [activeCallBotRaw]);
  const activeCallGroupMembers = useMemo(
    () =>
      activeCallGroup
        ? activeCallGroup.memberIds.map((id) => state.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b))
        : undefined,
    [activeCallGroup, state.bots],
  );
  // Full screen only while that call's own thread is the one on screen; any
  // other selection (or another view entirely) shows the bar instead.
  const callIsSelected =
    state.activeView === "chat" &&
    state.selectedId === activeCallId &&
    !(activeCallId && isCallTargetCovered?.(activeCallId));
  const bar = useCallBarState();
  const returnToCall = () => {
    if (!activeCallId) return;
    leaveSettingsPage(() => {
      // Close whatever workspace was covering the call, or re-selecting the
      // same bot/room (already selected) would leave callIsSelected false
      // and the bar right back where it started (N4).
      uncoverCallTarget?.(activeCallId);
      dispatch({ type: "select", id: activeCallId });
      // Bring the call's own (frozen) thread back into view too — a push may
      // have moved what this bot/room currently shows, and selecting alone
      // leaves it on that thread, collapsed, with a second tap (on the
      // strip) needed to actually reach the call (callbar-rereview2.md G2;
      // the same restore CallBarStrip's own tap already does, below).
      if (bar && bar.targetId === activeCallId) {
        if (bar.kind === "bot") dispatch({ type: "switchTask", botId: bar.targetId, threadId: bar.threadId });
        else dispatch({ type: "switchGroupTask", groupId: bar.targetId, threadId: bar.threadId });
      }
    });
  };
  return (
    <>
      <CallBudgetNotice wants={Boolean(budgetEnded && !activeCallId)} />
      {activeCallBot && (
        <CallOverlay key={activeCallId} bot={activeCallBot} collapsed={!callIsSelected} onExpand={returnToCall} />
      )}
      {activeCallGroup && activeCallGroupMembers && (
        <GroupCallOverlay
          key={activeCallId}
          group={activeCallGroup}
          members={activeCallGroupMembers}
          collapsed={!callIsSelected}
          onExpand={returnToCall}
        />
      )}
    </>
  );
}

/** A call the Flux budget stopped: one of the corner notices (lib/notice-lane.ts), so it waits its turn instead of stacking on
 * another one, keeps its own close, and never covers the composer. */
export function CallBudgetNotice({ wants }: { wants: boolean }) {
  const turn = useNoticeTurn("call-budget", wants);
  const frame = useRef<HTMLDivElement>(null);
  const slot = useCallSlot();
  const clear = useClearOfComposer(frame, !slot && wants && turn);
  if (!wants || !turn) return null;
  const notice = (
    <div ref={frame} data-testid="call-budget-notice" style={clear}
      className={cn("pointer-events-auto inset-x-4 z-[60] mx-auto max-w-[520px]", slot ? "absolute top-4" : "fixed bottom-4")}>
      <Notice title={t("ux.face-g6b.call.endedTitle")} text={t("ux.face-g6b.call.ended")}
        action={<IconButton icon={X} name={t("projects.dialog.close")} onClick={dismissCallBudgetEnded} className="max-[520px]:size-11" />} />
    </div>
  );
  return slot ? createPortal(notice, slot) : notice;
}

/** The live label is the call's own phase, never guessed from microphone or playback activity. */
export type CallStripState = CallBarState & { label?: string };

/** The call's status strip: rendered by ChatView/GroupView at the top of
 * their own column, under the header, in normal document flow — never by
 * Call/GroupCall itself, which would either float it over the composer on
 * a phone or over the sidebar on desktop (callbar-review.md I4, I5).
 * Hidden on the call's own conversation: the full screen already covers
 * that (or, briefly, nothing does, while it portals in). */
export function CallBarStrip({ ownId, ownThreadId }: { ownId: string; ownThreadId?: string }) {
  const { state, dispatch } = useStore();
  const bar: CallStripState | null = useCallBarState();
  // Hide only on the call's OWN thread, not on any thread of that bot
  // (callbar-rereview.md N3): a push for a different task of the same bot
  // changes what thread is on screen without changing which bot it is.
  if (!bar || (bar.targetId === ownId && bar.threadId === ownThreadId)) return null;
  const returnToCall = () => leaveSettingsPage(() => {
    dispatch({ type: "select", id: bar.targetId });
    if (bar.kind === "bot") dispatch({ type: "switchTask", botId: bar.targetId, threadId: bar.threadId });
    else dispatch({ type: "switchGroupTask", groupId: bar.targetId, threadId: bar.threadId });
  });
  const hangUp = () => endCall(bar.targetId);
  const bot = bar.kind === "bot" ? state.bots?.find(b => b.id === bar.targetId) : undefined;
  const label = bar.status === "live" ? bar.label ?? t("ux.face-g6b.call.live")
    : bar.status === "connecting" ? t("calls.status.connecting") : t("calls.status.paused");
  return (
    <div data-testid="call-bar" className="flex min-h-9 flex-wrap items-center gap-2 border-b border-hairline/40 bg-panel px-3 max-[520px]:py-1 max-[520px]:[&_button]:min-h-11">
      {bar.kind === "bot" && !bot ? (
        <CallBarContent name={bar.name} status={bar.status} onReturn={returnToCall} onHangUp={hangUp} />
      ) : (
        <>
          <button type="button" className="flex min-h-8 min-w-0 flex-auto items-center gap-2 text-left text-[13px]/[18px]" onClick={returnToCall}>
            {bot ? <BotAvatar bot={bot} label="" size={20} /> : <Users size={20} aria-hidden="true" />}
            <span className="truncate">{bar.name} · {label}</span>
          </button>
          <Button className="min-[520px]:h-8" onClick={returnToCall}>{t("ux.face-g6b.call.back")}</Button>
          <Button className="min-[520px]:h-8" kind="danger" onClick={hangUp}>{t("ux.face-g6b.call.hang")}</Button>
        </>
      )}
    </div>
  );
}
