import { Loader2, Mic, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useDraftRecording } from "@/lib/drafts";
import { Microphone } from "@/lib/microphone";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { desktopCallerHeaders } from "@/lib/live-events";
import { cleanupEnabled, type CleanupTarget } from "@/lib/dictation-cleanup";
import { useStoreIfAny } from "@/state/store";

// Voice typing for every surface the native macOS helper cannot reach.
//
// WHAT THIS IS NOT
// ----------------
// It is not a replacement for `window.muragebox.speechStart`. On a Mac the
// Swift helper (`electron/resources/Murage Speech.app`) is faster, free, runs
// on-device and streams partials word by word into the composer. Nothing here
// should ever displace it. This is the path for the surfaces that have no
// helper at all: a phone browser through the companion door, a browser tab on
// another computer, and a Windows or Linux desktop.
//
// So the ENGINE CHOICE is not made in this file. It is made by the one flag
// that already distinguishes those surfaces — `capabilities.dictation.
// available` from `src/lib/desktop.ts`, which is true only when
// `window.muragebox.platform === "darwin"`. Composer.tsx already gates its
// native mic button on exactly that flag; this component is the else-branch
// of the same condition. One decision, in one place, and no surface can end
// up with two microphones or none.
//
// BATCH, NOT STREAMING — AND THE UI HAS TO SAY SO
// -----------------------------------------------
// Flux rejects `stream: true`. So this is hold-to-record, release, one round
// trip. Pretending otherwise would be the cruellest possible interface: the
// person speaks, nothing appears, and they assume it is broken. The two
// states are therefore visually different and both are named out loud —
// "Listening" while the mic is open, "Transcribing" while the clip is in
// flight — rather than one indicator doing double duty.
//
// CONTAINERS — MEASURED, NOT ASSUMED
// -----------------------------------
// `flux-voice.ts` prefers `.ogg` because the `flux-voice` auto-picker cannot
// probe the duration of a Matroska header and so always falls to the slow
// accuracy arm. That is real, and it does not apply here: the route pins
// `flux-voice-fast`, so no duration probe runs and the container no longer
// chooses the model.
//
// Which is fortunate, because ogg is not available. Measured on this machine
// rather than assumed:
//
//   Chromium 143 (the Electron engine, and Android Chrome's)
//     audio/ogg;codecs=opus  false
//     audio/webm;codecs=opus true
//     audio/mp4              true
//
//   Safari 26.3 / WebKit 605.1.15 (the iPhone's engine)
//     audio/ogg;codecs=opus  false
//     audio/webm;codecs=opus true
//     audio/mp4              true
//
// Neither engine that matters will record ogg. Firefox is the one that does,
// which is why ogg stays first in the preference list — but it is a bonus
// case, not the plan. webm/opus is what both phones actually produce, and
// with the arm pinned it is a fully supported path rather than a silent
// downgrade. Whatever MediaRecorder actually chose is what gets sent, and the
// route names the file from that content-type — never from a guess.
//
// SECURE CONTEXT
// --------------
// `getUserMedia` does not exist outside one. Over the tailnet with
// `tailscale serve --https=443` in front, that is satisfied. On the plain
// HTTP address the door serves before remote access is turned on, it is not,
// and no amount of pressing will change that. Showing a mic that cannot work
// is worse than showing none, so this says what is wrong and what to do about
// it — the same rule `install-prompt.ts` follows for the same reason.

// 18 whole minutes at 24 kbit/s leave over 20% of the route's 4 MiB for headers and rate variation.
export const MAX_CLIP_MS = 18 * 60_000;
const SPEECH_BPS = 24_000;
const MAX_CLIP_BYTES = 4 * 1024 * 1024;
const STOP_BYTES = MAX_CLIP_BYTES - 128 * 1024;

/** Under this a press is a tap, not speech. */
export const MIN_HOLD_MS = 350;
/** A recording below this is a container header with no audio in it. Kept in
 *  step with the route's own floor (server/voice/transcribe-route.ts). */
export const MIN_CLIP_BYTES = 1024;
export const TOO_SHORT_NOTE = "That was too short to hear. Hold the button and try again.";
const UNREADABLE_NOTE = "That recording couldn’t be read. Hold the button a little longer and try again.";

const appleWebKit = () => typeof navigator !== "undefined" && isAppleWebKit(navigator.userAgent ?? "");

/**
 * Containers to try, best first.
 *
 * ogg leads for Firefox, which is the only engine that offers it. webm/opus
 * is what Chromium and WebKit both actually give. mp4 is the fallback for a
 * WebKit old enough to predate its webm recorder. `null` means this browser
 * records nothing we can send, and the honest answer is no button.
 */
export const PREFERRED_TYPES = [
  "audio/ogg;codecs=opus",
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/webm",
] as const;

/** Apple WebKit (iPhone, iPad, Safari): the recorder there makes audio/mp4 with
 *  AAC natively, and it is the recording the speech service reads most
 *  reliably, so it leads for that engine. Chromium and Electron are not Apple
 *  WebKit even when their user agent says "Safari". */
export const APPLE_PREFERRED_TYPES = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"] as const;

export function isAppleWebKit(userAgent: string): boolean {
  if (/iPhone|iPad|iPod/.test(userAgent)) return true;
  return /AppleWebKit/.test(userAgent) && !/Chrome|Chromium|Electron|Edg|Firefox|Android/.test(userAgent);
}

/** Pure so the preference order can be tested without a browser. */
export function pickMimeType(
  isTypeSupported: (type: string) => boolean,
  options: { appleWebKit?: boolean } = {},
): string | null {
  for (const type of options.appleWebKit ? APPLE_PREFERRED_TYPES : PREFERRED_TYPES) {
    if (isTypeSupported(type)) return type;
  }
  return null;
}

/** What this browser can be told about voice typing. */
export interface PushToTalkFacts {
  /** The native macOS helper is available. It is better; do not compete. */
  nativeDictation: boolean;
  /** A Flux key is configured on the workspace. */
  fluxConfigured: boolean;
  /** `window.isSecureContext`. */
  secure: boolean;
  /** MediaRecorder and getUserMedia both exist, and a container was found. */
  canRecord: boolean;
}

export type PushToTalkGate = "hidden" | "needs-key" | "insecure" | "ready";
/**
 * Gather the four facts from the browser this is actually running in.
 *
 * Here rather than in the composer so the mount site is one element with two
 * props, and so `window.isSecureContext` and `MediaRecorder.isTypeSupported`
 * are read at the moment they are asked about — a module-level read would run
 * before anything and be wrong in a test rig that has no window at all.
 */
export function browserPushToTalkFacts(known: {
  nativeDictation: boolean;
  fluxConfigured: boolean;
}): PushToTalkFacts {
  const recorder = typeof MediaRecorder !== "undefined";
  const microphone = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);
  return {
    nativeDictation: known.nativeDictation,
    fluxConfigured: known.fluxConfigured,
    secure: typeof window !== "undefined" && window.isSecureContext,
    // A container we can name matters as much as a recorder existing: without
    // one the route would answer 415 and the button would be decoration.
    canRecord: recorder && microphone && pickMimeType((type) => MediaRecorder.isTypeSupported(type), { appleWebKit: appleWebKit() }) !== null,
  };
}


/**
 * Whether to offer voice typing, and if not, whether to say why.
 *
 * Only `insecure` gets a sentence, and that asymmetry is the point. Silence
 * is right when there is nothing the person can do — the native helper is
 * already handling it, or this browser simply cannot record — because an
 * explanation there is just noise attached to a control they never asked for.
 * An insecure context is the one case where something IS wrong, the fix is on
 * their own computer, and without being told they would conclude the feature
 * is broken. Same split `installInvite` draws, for the same reason.
 */
export function pushToTalkGate(facts: PushToTalkFacts): PushToTalkGate {
  if (facts.nativeDictation) return "hidden";
  if (!facts.canRecord) return "hidden";
  // NOT "hidden". This app has an explicit, tested rule that nothing is gated
  // on a Flux key — `src/lib/flux-invite.test.ts` enforces it and states the
  // bar: with no key, keep the existing path and add a POINTER TO SETTINGS.
  // Hiding the control cleared half of that and failed the other half, and it
  // also made `noteForReason("key")` unreachable: the route's 409 could never
  // arrive because the button that would ask was never drawn. Same shape as
  // `insecure` — the fix is on their own computer, and without being told they
  // would conclude the feature does not exist.
  if (!facts.fluxConfigured) return "needs-key";
  if (!facts.secure) return "insecure";
  return "ready";
}

/** The sentence for an insecure context. Names the setting as the settings
 *  page names it, so the instruction is followable.
 *
 *  It is reported through `onNote` rather than rendered as its own paragraph,
 *  because the composer already has exactly one place it puts this kind of
 *  sentence and `toggleMic` already writes into it for the same situation:
 *  "Dictation isn't available in this build." (`Composer.tsx:513`). One error
 *  surface, one voice, and no second banner competing with the first. */
/** The sentence when there is no Flux key. Deliberately the SAME words the
 *  route's `key` refusal uses (`noteForReason`), so a person who reaches this
 *  by tapping and a person who reaches it by a 409 are told one thing. */
export const NEEDS_KEY_NOTE =
  "Add a Flux key in Settings on the computer to turn on voice typing.";

export const INSECURE_NOTE =
  "Voice typing needs a secure address. Turn on “Serve on my tailnet” on your computer, then open Murage on the https link.";

/** A refusal reason from the route, mapped to something worth reading.
 *
 * The route sends `reason` alongside the status precisely so this does not
 * have to parse a sentence. `premium` is the one that must not be collapsed:
 * the key is valid and the plan is not, so "check your key" would send
 * someone round a loop they can never leave. */
export function noteForReason(reason: string | undefined, fallback: string): string {
  switch (reason) {
    case "key":
      // The SAME constant the muted mic shows, not a second copy of the
      // sentence. Reaching this by tapping and reaching it by a 409 must not
      // produce two subtly different instructions.
      return NEEDS_KEY_NOTE;
    case "premium":
      return "Voice typing is not included in your Flux Router plan yet. The key is fine.";
    case "auth":
      return "Flux rejected that key. Paste a fresh one in Settings on the computer.";
    case "unavailable":
      return "Voice typing isn’t switched on for this Flux account yet.";
    case "too_short":
      return TOO_SHORT_NOTE;
    case "format":
      return UNREADABLE_NOTE;
    case "too_large":
      return "That was too long. Try again in shorter bursts.";
    case "rate_limit":
      return "Flux is busy right now. Wait a moment and try again.";
    default:
      // An upstream audio-format complaint is never shown as it came.
      return /(unsupported|unrecognized|invalid|unknown).*(audio|format|codec)/i.test(fallback) ? UNREADABLE_NOTE : fallback;
  }
}

type Phase = "idle" | "listening" | "transcribing";

/** The upload clock starts after capture, above the companion's 30s header deadline. */
export const CLIP_TIMEOUT_MS = 45_000;

/**
 * What happens to a finished clip, extracted from the component on purpose.
 *
 * The suite has no jsdom and no testing-library — `renderToStaticMarkup` is
 * the whole rig — so a decision that lives inside `MediaRecorder.onstop`
 * cannot be driven by a test at all. This is the decision that MUST be
 * driven: it is the one that used to throw away two minutes of speech.
 */
export interface ClipDelivery {
  transcribe: (clip: Blob) => Promise<{ text: string; raw?: string }>;
  /** Where the finished utterance goes. Called whether or not the button is
   *  still on screen — see below. */
  onTranscript: (text: string, raw?: string) => void;
  onNote?: (note: string | null) => void;
  /** Is the button still mounted? Gates the SPINNER, and nothing else. */
  mounted: () => boolean;
  setPhase: (phase: Phase) => void;
  /** How long the button was held, when known. A tap never goes upstream. */
  heldMs?: number;
}

/**
 * Deliver a recorded clip, mounted or not.
 *
 * WHY `mounted` GATES THE SPINNER AND NOTHING ELSE
 * ------------------------------------------------
 * This used to be one `if (!alive.current) return;` covering the whole
 * branch, which was harmless for the native macOS helper — that path streams
 * partials into the composer as the person speaks, so an unmount loses at
 * most the last word. This path is BATCH. The composer's mount condition
 * drops this button the moment the draft has content, the bot goes busy, or
 * an attachment lands; a single character typed while the clip is in flight
 * therefore unmounted the button and silently discarded up to two minutes of
 * speech — no note, no error, nothing.
 *
 * The transcript belongs to the person, not to the button. `onTranscript`
 * and `onNote` write into the composer, which is still mounted, so they are
 * called unconditionally. Only `setPhase` — which drives a spinner on an
 * element that may no longer exist — is gated.
 */
export async function deliverClip(clip: Blob, deps: ClipDelivery): Promise<Blob | undefined> {
  // An empty clip, a header with no audio behind it, or a tap: nothing to
  // hear, so nothing goes upstream and the person is told what to do.
  if (clip.size < MIN_CLIP_BYTES || (deps.heldMs !== undefined && deps.heldMs < MIN_HOLD_MS)) {
    if (deps.mounted()) deps.setPhase("idle");
    deps.onNote?.(TOO_SHORT_NOTE);
    return;
  }
  try {
    const result = await deps.transcribe(clip);
    if (deps.mounted()) deps.setPhase("idle");
    const text = result.text.trim();
    const raw = result.raw?.trim();
    if (text) {
      if (raw && raw !== text) deps.onTranscript(text, raw);
      else deps.onTranscript(text);
    } else {
      deps.onNote?.("Nothing was said in that recording.");
      return clip;
    }
  } catch (error) {
    if (deps.mounted()) deps.setPhase("idle");
    const fallback = error instanceof Error ? error.message : String(error);
    deps.onNote?.(noteForReason((error as { reason?: string }).reason, fallback));
    return clip;
  }
}

export interface PushToTalkProps {
  draftId?: string;
  /** Called with the finished utterance. The composer decides where it goes.
   *  `raw` is the transcript as spoken, present only when clean-up changed it. */
  onTranscript: (text: string, raw?: string) => void;
  /** Reported so the composer can show it in the same place it shows the
   *  native dictation errors, rather than inventing a second error surface. */
  onNote?: (note: string | null) => void;
  facts: PushToTalkFacts;
  /** Injected by the test; production leaves it alone. */
  transcribe?: (clip: Blob) => Promise<{ text: string; raw?: string }>;
  /** Ask the server to tidy the transcript (`?cleanup=1`), for the bot or room
   *  the message is going to. Absent means raw, which is what calls want. */
  cleanup?: CleanupTarget;
  /** Inline notice owned by the composer, with no response needed. */
  onCleanupStart?: () => void;
}

/**
 * POST the clip and read the answer.
 *
 * The Blob's own type is the content-type, unmodified, so the route names the
 * file from what MediaRecorder actually produced. Sending the bytes raw
 * rather than as multipart is what lets the route answer 413 from the
 * content-length before the upload starts.
 */
export async function postClip(
  clip: Blob,
  timeoutMs: number = CLIP_TIMEOUT_MS,
  signal?: AbortSignal,
  cleanup?: CleanupTarget,
  onCleanupStart?: () => void,
): Promise<{ text: string; raw?: string }> {
  // A deadline, because the button is DISABLED while this is outstanding. A
  // socket that never answers — a tailnet that dropped between the release
  // and the response is the ordinary way this happens — otherwise leaves
  // "Transcribing" on screen forever, and the only cure is a remount the
  // person has no way to ask for.
  const controller = new AbortController();
  if (signal?.aborted) throw new Error("Transcription cancelled locally.");
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    const tidy = cleanupEnabled() ? cleanup : undefined;
    const query = tidy
      ? `?cleanup=1${tidy.botId ? `&botId=${encodeURIComponent(tidy.botId)}` : ""}${tidy.groupId ? `&groupId=${encodeURIComponent(tidy.groupId)}` : ""}`
      : "";
    if (tidy) onCleanupStart?.();
    response = await fetch(`/api/voice/transcribe${query}`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": clip.type || "application/octet-stream", ...desktopCallerHeaders() },
      body: clip,
      signal: controller.signal,
    });
    const body = await response.json().catch((error) => { if (controller.signal.aborted) throw error; return null; });
    if (!response.ok) throw Object.assign(new Error(body?.error ?? "Transcribing failed."), { reason: body?.reason });
    return {
      text: typeof body?.text === "string" ? body.text : "",
      ...(tidy && body?.cleaned === true && typeof body?.raw === "string" ? { raw: body.raw } : {}),
    };
  } catch (error) {
    if (signal?.aborted) throw new Error("Cancelled locally. Flux may still process audio that was already uploaded.");
    // An abort is our own deadline, and it gets a sentence about what to do
    // rather than the DOM's "signal is aborted without reason".
    if (controller.signal.aborted) throw new Error("That took too long to transcribe. Try again in shorter bursts.");
    throw error;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
  }
}

/**
 * Hold to talk. One clip, one round trip, one finished utterance.
 *
 * Pointer capture is what keeps a held button honest: without it, sliding a
 * thumb off the control mid-sentence loses the pointerup and leaves the
 * microphone open with nothing listening for the release.
 */
export function PushToTalk({ draftId = "", onTranscript, onNote, facts, transcribe, cleanup, onCleanupStart }: PushToTalkProps) {
  const store = useStoreIfAny();
  const [phase, setPhase] = useState<Phase>("idle");
  const pending = useRef<Microphone | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const [recording, setRecording] = useDraftRecording(draftId);
  const [seconds, setSeconds] = useState<number>();
  const capture = useRef<Microphone | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  // The LATEST composer callbacks, not the ones captured when recording
  // started. `active.onstop` is assigned once, at the top of the press; the
  // composer's `onTranscript` closes over its own `text`, and that text can
  // change while the clip is in flight. Calling the captured one would append
  // to a stale draft and overwrite whatever the person typed in the meantime.
  const latest = useRef({ onTranscript, onNote, cleanup, onCleanupStart });
  latest.current = { onTranscript, onNote, cleanup, onCleanupStart };
  // The server also accepts an own transcription key. Read the same route
  // the call screen uses, including after a key is saved or removed.
  const gate = pushToTalkGate({ ...facts, fluxConfigured: facts.fluxConfigured || Boolean(store?.state.config?.tts?.routes?.transcribe) });

  const release = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    capture.current?.close();
    capture.current = null;
    recorder.current = null;
  }, []);

  const failed = useCallback((note = t("recording.interrupted")) => {
    // A recorder error can still be followed by final data and stop.
    release();
    if (alive.current) {
      setPhase("idle");
      latest.current.onNote?.(note);
    }
  }, [release]);

  const stop = useCallback(() => {
    const active = recorder.current;
    try {
      if (active && active.state !== "inactive") {
        if (alive.current) setPhase("transcribing");
        active.stop();
      }
    } catch {
      failed();
    } finally {
      release();
    }
  }, [failed, release]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      stop();
    };
  }, [stop]);

  useLayoutEffect(() => {
    if (gate !== "ready") return;
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("blur", stop);
      stop();
    };
  }, [gate, stop]);

  const send = useCallback(async (clip: Blob, heldMs?: number) => {
    setRecording({ clip, sending: true });
    const retry = await deliverClip(clip, {
      transcribe: transcribe ?? ((blob) => postClip(blob, CLIP_TIMEOUT_MS, undefined, latest.current.cleanup, latest.current.onCleanupStart)),
      onTranscript: (said, raw) => latest.current.onTranscript(said, raw),
      onNote: (note) => latest.current.onNote?.(note),
      mounted: () => alive.current,
      setPhase,
      heldMs,
    });
    setRecording(retry && { clip: retry, sending: false });
  }, [setRecording, transcribe]);

  const start = useCallback(async () => {
    if (gate !== "ready" || phase !== "idle" || capture.current) return;
    onNote?.(null);
    const attempt = pending.current = capture.current = new Microphone(stop);
    try {
      const mic = await attempt.open();
      if (pending.current !== attempt) return;
      pending.current = null;
      if (!mic || attempt.closed) {
        latest.current.onNote?.(t("voice.microphoneReady"));
        return;
      }
      const mimeType = pickMimeType((type) => MediaRecorder.isTypeSupported(type), { appleWebKit: appleWebKit() });
      // stop() dispatches the final data asynchronously, even after the composer unmounts.
      const chunks: Blob[] = [];
      let bytes = 0;
      let full = false;
      const startedAt = Date.now();
      let deadline = startedAt + MAX_CLIP_MS;
      const active = new MediaRecorder(mic, { mimeType: mimeType ?? undefined, audioBitsPerSecond: SPEECH_BPS });
      active.onerror = () => { if (capture.current === attempt) failed(); };
      recorder.current = active;
      const tick = () => {
        if (active.state === "inactive") return;
        const left = deadline - Date.now();
        if (left <= 0) return stop();
        setSeconds(left <= 30_000 ? Math.ceil(left / 1000) : undefined);
        timer.current = setTimeout(tick, Math.min(left, 1000));
      };
      active.ondataavailable = ({ data }) => {
        if (!data.size || full) return;
        // A delayed buffer can exceed the reserve, even on the final flush. Never split encoded data.
        if (bytes + data.size > MAX_CLIP_BYTES) {
          full = true;
          if (active.state !== "inactive") stop();
          return;
        }
        chunks.push(data);
        bytes += data.size;
        if (active.state === "inactive") return;
        // Some encoders ignore the requested rate. Count the container too and reserve the final flush.
        if (bytes >= STOP_BYTES) return stop();
        const elapsed = Date.now() - startedAt;
        if (elapsed >= 5000 && deadline - Date.now() > 30_000) {
          deadline = startedAt + Math.min(MAX_CLIP_MS, Math.floor(elapsed * STOP_BYTES / bytes));
        }
      };
      active.onstop = () => {
        const clip = new Blob(chunks, { type: active.mimeType || mimeType || "audio/webm" });
        if (capture.current === attempt) release();
        if (full) {
          latest.current.onNote?.("The recording reached its size limit. Please repeat the last part.");
          if (!bytes) { if (alive.current) setPhase("idle"); return; }
        }
        void send(clip, Date.now() - startedAt);
      };
      active.start(1000);
      setPhase("listening");
      tick();
    } catch (error) {
      if (pending.current !== attempt && capture.current !== attempt) return;
      pending.current = null;
      failed(t("recording.permission"));
    }
  }, [gate, onNote, phase, release, stop, send, failed]);

  if (recording && !recording.sending) {
    return <>
      <button type="button" className="shrink-0 rounded-lg bg-control px-2 py-1 text-sm" onClick={() => {
        onNote?.(null);
        void send(recording.clip);
      }}>{t("media.local.tryAgain")}</button>
      <button type="button" className="grid size-8 shrink-0 place-items-center" aria-label={t("voice.discardRecording")} title={t("voice.discardRecording")}
        onClick={() => { setRecording(); onNote?.(null); }}><X size={16} /></button>
    </>;
  }
  if (gate === "hidden") return null;
  if (gate === "needs-key" || gate === "insecure") {
    const note = gate === "needs-key" ? NEEDS_KEY_NOTE : INSECURE_NOTE;
    // Not a dead button, and not a hidden feature either. Pressing it says
    // what is wrong and what to do — the same thing `toggleMic` does when the
    // native helper is missing, into the same banner. Muted, and labelled as
    // unavailable, so a screen reader is told before the press rather than
    // after it.
    return (
      <button
        type="button"
        aria-label="Voice typing unavailable. Tap to find out why"
        title={note}
        onClick={() => onNote?.(note)}
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary/40 hover:text-ink-secondary focus-visible:ring-2 focus-visible:ring-accent/70"
      >
        <Mic size={18} />
      </button>
    );
  }

  const listening = phase === "listening";
  const transcribing = phase === "transcribing" || recording?.sending;
  return (
    <>
    {listening && seconds !== undefined && <span role="timer" className="shrink-0 tabular-nums text-danger">0:{String(seconds).padStart(2, "0")}</span>}
    <button
      type="button"
      disabled={transcribing}
      aria-label={listening ? "Listening. Release to transcribe" : transcribing ? "Transcribing" : "Hold to talk"}
      title={listening ? "Release to transcribe" : transcribing ? "Transcribing…" : "Hold to talk"}
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        void start();
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      // Keyboard parity: a held Space or Enter is the same gesture, and
      // without it this control is unreachable without a pointer.
      onKeyDown={(event) => {
        if (event.repeat || (event.key !== " " && event.key !== "Enter")) return;
        event.preventDefault();
        void start();
      }}
      onKeyUp={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        stop();
      }}
      onBlur={stop}
      className={cn(
        "flex size-8 shrink-0 touch-none select-none items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-accent/70",
        listening
          ? "animate-pulse bg-danger/20 text-danger"
          : transcribing
            ? "bg-raised text-ink-secondary"
            : "text-ink-secondary hover:bg-raised hover:text-ink",
      )}
    >
      {transcribing ? <Loader2 size={16} className="animate-spin" /> : <Mic size={18} />}
      <span className="sr-only">{listening ? "Listening" : transcribing ? "Transcribing" : "Hold to talk"}</span>
    </button>
    </>
  );
}
