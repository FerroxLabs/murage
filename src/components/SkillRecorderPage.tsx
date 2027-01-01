import { useFrameDraft } from "@/lib/settings-drafts";
import "@/lib/face-g5-words";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Circle,
  Clipboard,
  Cloud,
  Download,
  EyeOff,
  FileText,
  Keyboard,
  Mic,
  MonitorUp,
  MousePointer2,
  ScrollText,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  X,
} from "lucide-react";

import {
  mergeAssemblyAITurn,
  startAssemblyAITranscription,
  type AssemblyAITranscript,
  type AssemblyAITranscriptionSession,
} from "@/lib/assemblyai-transcription";
import {
  appendNativeEvent,
  eventLabel,
  formatRecordingTime,
  type RecordedSkillEvent,
} from "@/lib/skill-recorder";
import { Microphone } from "@/lib/microphone";
import { requestScreenPreview, stopScreenPreview } from "@/lib/screen-preview";
import { recorderTranscription } from "@/lib/own-transcription-key";
import { TRANSCRIPTION_STATUS_EVENT } from "@/lib/transcription-status";
import { useStore } from "@/state/store";
import { t } from "@/lib/i18n";
import { Badge } from "./ui/Badge";
import { Button, IconButton } from "./ui/Button";
import { Card } from "./ui/Card";
import { Field, Select, TextArea } from "./ui/Field";
import { Notice } from "./ui/Notice";
import { PageArea, PageHead, Tiles } from "./ui/PageArea";
import { PickRow } from "./ui/PickRow";
import { Lead, Row, Rows } from "./ui/Row";
import { OpenBotListButton } from "./OpenBotListButton";
import { postClip } from "./PushToTalk";

type Phase = "idle" | "starting" | "recording" | "review" | "saving" | "saved";

const iconFor = (type: RecordedSkillEvent["type"]) => {
  if (type === "click") return MousePointer2;
  if (type === "scroll") return ScrollText;
  if (type === "typing" || type === "shortcut") return Keyboard;
  if (type === "clipboard") return Clipboard;
  if (type === "download") return Download;
  return MonitorUp;
};

const originHost = (url?: string): string | undefined => {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
};

function blobDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error(t("ux.face-g5.skill.readError")));
    reader.readAsDataURL(blob);
  });
}

/** TEACH-ENTRY D9.4 (r3 Opus M2): how long a card Start waits for the page to be ready; inside the click's activation. */
export const START_READY_WAIT_MS = 3_000;

export function SkillRecorderPage() {
  const { state, dispatch } = useStore();
  const bridge = window.muragebox?.skillRecorder;
  const [phase, setPhase] = useState<Phase>("idle");
  const phaseRef = useRef<Phase>("idle");
  useFrameDraft(phase !== "idle" && phase !== "saved");
  const [events, setEvents] = useState<RecordedSkillEvent[]>([]);
  const eventsRef = useRef<RecordedSkillEvent[]>([]);
  const [elapsed, setElapsed] = useState(0);
  const [transcript, setTranscript] = useState("");
  const transcriptRef = useRef("");
  const [partialTranscript, setPartialTranscript] = useState("");
  const [transcriptionConfigured, setTranscriptionConfigured] = useState<boolean | null>(null);
  // Flux (or any engine that transcribes) takes the narration when you stop, with no extra key (Sean 11-06); a key saved
  // by an older version keeps live narration working when no engine transcribes.
  const transcribeWith = recorderTranscription(state.config?.tts?.routes?.transcribe, transcriptionConfigured);
  const transcribeWithRef = useRef(transcribeWith);
  const [name, setName] = useState(state.skillRecorderTask ?? "");
  const [description, setDescription] = useState("");
  // TEACH-ENTRY D5 t("ux.face-g5.skill.scope"): Only the bot the page was opened from, else All my bots (today's behaviour).
  const [scope, setScope] = useState<"only" | "all">(state.skillRecorderFor ? "only" : "all");
  const [onlyBot, setOnlyBot] = useState(state.skillRecorderFor ?? state.bots[0]?.id ?? "");
  const botNames = useRef(new Map<string, string>());
  for (const bot of state.bots) botNames.current.set(bot.id, bot.name);
  // An entry click while the page is open states its own bot (and task); a Back return keeps both, so nothing changes.
  const lastFor = useRef(state.skillRecorderFor);
  if (lastFor.current !== state.skillRecorderFor) {
    lastFor.current = state.skillRecorderFor;
    setScope(state.skillRecorderFor ? "only" : "all");
    setOnlyBot(state.skillRecorderFor ?? state.bots[0]?.id ?? "");
  }
  const lastTask = useRef(state.skillRecorderTask);
  if (lastTask.current !== state.skillRecorderTask) {
    lastTask.current = state.skillRecorderTask;
    if (state.skillRecorderTask) setName(state.skillRecorderTask);
  }
  const onlyExists = state.bots.some((bot) => bot.id === onlyBot);
  const [startNotice, setStartNotice] = useState("");
  const [error, setError] = useState("");
  const [permission, setPermission] = useState<"screen" | "mic" | "accessibility">();
  const [saved, setSaved] = useState<{ id: string; path: string; events: number } | null>(null);
  const [savedScope, setSavedScope] = useState<{ only?: string } | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const screenRef = useRef<MediaStream | null>(null);
  const micRef = useRef<Microphone | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const transcriptionSessionRef = useRef<AssemblyAITranscriptionSession | null>(null);
  const cloudTranscriptRef = useRef<AssemblyAITranscript>({ turns: new Map(), finalText: "", partialText: "" });
  const audioChunksRef = useRef<Blob[]>([]);
  const audioDataRef = useRef("");
  const startedRef = useRef(0);
  const stoppingRef = useRef(false);

  const updatePhase = (next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  };

  const takeScreenshot = useCallback((): string | undefined => {
    const video = videoRef.current;
    if (!video?.videoWidth || !video.videoHeight) return undefined;
    const width = Math.min(1120, video.videoWidth);
    const height = Math.round(video.videoHeight * (width / video.videoWidth));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.drawImage(video, 0, 0, width, height);
    return canvas.toDataURL("image/webp", 0.68);
  }, []);

  useEffect(() => {
    if (!bridge) return;
    const offEvent = bridge.onEvent((native) => {
      if (phaseRef.current !== "recording") return;
      const result = appendNativeEvent(eventsRef.current, native);
      if (result.addedId) {
        // A frame is worth keeping for visual/context-changing moments (clicks,
        // app switches, scrolls, downloads) but not for typing bursts or
        // clipboard ops — those add no visual evidence and a typing frame can
        // catch field contents. Secure-field typing never reaches here (the
        // native helper suppresses it), but skip typing frames regardless.
        const noFrame = native.type === "typing" || native.type === "clipboard";
        const screenshot = noFrame ? undefined : takeScreenshot();
        if (screenshot) {
          const index = result.events.findIndex((event) => event.id === result.addedId);
          if (index >= 0) result.events[index] = { ...result.events[index]!, screenshot };
        }
      }
      eventsRef.current = result.events;
      setEvents(result.events);
    });
    const offEnd = bridge.onEnd((info) => {
      // During startup the helper also rejects start() with the actual cause.
      if (info.code !== 0 && phaseRef.current === "recording") {
        setError(`${info.reason || t("ux.face-g5.skill.ended")} ${t("recording.actionsStopped")}`);
      }
    });
    return () => { offEvent(); offEnd(); };
  }, [bridge, takeScreenshot]);

  useEffect(() => {
    let alive = true;
    const onStatus = (event: CustomEvent<{ configured: boolean }>) => {
      setTranscriptionConfigured(event.detail.configured);
    };
    window.addEventListener(TRANSCRIPTION_STATUS_EVENT, onStatus);
    window.muragebox?.transcription?.status()
      .then((status) => alive && setTranscriptionConfigured(status.configured))
      .catch(() => alive && setTranscriptionConfigured(false));
    return () => {
      alive = false;
      window.removeEventListener(TRANSCRIPTION_STATUS_EVENT, onStatus);
    };
  }, []);

  useEffect(() => {
    if (phase !== "recording") return;
    const tick = () => setElapsed(Date.now() - startedRef.current);
    tick();
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, [phase]);

  const releaseStreams = useCallback(() => {
    micRef.current?.close();
    micRef.current = null;
    stopScreenPreview(screenRef.current);
    screenRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  useEffect(() => () => {
    releaseStreams();
    void bridge?.stop().catch(() => {});
    void transcriptionSessionRef.current?.stop().catch(() => {});
  }, [bridge, releaseStreams]);

  // TEACH-ENTRY D9.4: the chat card's one-shot start token. Consumed before start() runs, latched by a ref so a
  // StrictMode second effect cannot start twice; a remount finds the store's token already gone.
  const tokenTaken = useRef<number | undefined>(undefined);
  const autoStart = useRef(false);
  const takeToken = (): number | undefined => {
    const token = state.skillRecorderStart;
    if (token === undefined || tokenTaken.current === token) return undefined;
    tokenTaken.current = token;
    dispatch({ type: "skillRecorderStartConsumed", token });
    return token;
  };
  const start = async () => {
    setError("");
    setStartNotice("");
    setPermission(undefined);
    if (!bridge || !window.muragebox?.beginScreenPreviewIntent || !navigator.mediaDevices?.getDisplayMedia) {
      setError(t("ux.face-g5.skill.desktop"));
      return;
    }
    const using = transcribeWith === "own-key" && !window.muragebox.transcription ? "none" : transcribeWith;
    if (using === "none") {
      setError(t("ux.face-g5.skill.needs"));
      return;
    }
    transcribeWithRef.current = using;
    if (micRef.current) return;
    updatePhase("starting");
    const interrupted = () => {
      if (capture.closed) return;
      setError(t("recording.interrupted"));
      if (phaseRef.current === "recording") void stop();
      else {
        releaseStreams();
        void bridge.stop().catch(() => {});
        updatePhase("idle");
      }
    };
    const capture = micRef.current = new Microphone(interrupted);
    try {
      const nextPermission = await bridge.permissions();
      if (capture.closed) return;
      if (!nextPermission.supported) throw new Error(t("ux.face-g5.skill.platform"));
      const selected = await requestScreenPreview({
        beginIntent: () => window.muragebox!.beginScreenPreviewIntent(),
        getDisplayMedia: (constraints) => navigator.mediaDevices.getDisplayMedia(constraints),
      });
      if (!selected.ok) {
        if (selected.phase === "cancelled") setPermission("screen");
        throw new Error(selected.message);
      }
      if (capture.closed) return stopScreenPreview(selected.stream);
      screenRef.current = selected.stream;
      for (const track of selected.stream.getTracks()) track.onended = interrupted;
      const video = videoRef.current;
      if (!video) throw new Error(t("ux.face-g5.skill.preview"));
      video.srcObject = selected.stream;
      await video.play();

      const mic = await capture.open().catch(error => {
        if (error?.name === "NotAllowedError") setPermission("mic");
        throw error;
      });
      if (!mic || capture.closed) return;
      const chunks = audioChunksRef.current = [] as Blob[];
      const preferredAudio = "audio/webm;codecs=opus";
      const recorder = new MediaRecorder(
        mic,
        MediaRecorder.isTypeSupported(preferredAudio) ? { mimeType: preferredAudio } : undefined,
      );
      recorder.ondataavailable = (event) => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = interrupted;
      recorder.start(1_000);
      mediaRecorderRef.current = recorder;

      try {
        await bridge.start();
      } catch (error) {
        if (/Accessibility|Input Monitoring/i.test(String(error))) setPermission("accessibility");
        throw error;
      }
      if (capture.closed) return;
      eventsRef.current = [];
      setEvents([]);
      transcriptRef.current = "";
      setTranscript("");
      setPartialTranscript("");
      cloudTranscriptRef.current = { turns: new Map(), finalText: "", partialText: "" };
      audioDataRef.current = "";
      startedRef.current = Date.now();
      setElapsed(0);
      updatePhase("recording");
      const transcriptionError = (message: string) => { if (!capture.closed) setError(message); };
      const session = using === "own-key" && await startAssemblyAITranscription({
        stream: mic,
        getToken: () => window.muragebox!.transcription!.streamingToken(),
        onTurn: (turn) => {
          const next = mergeAssemblyAITurn(cloudTranscriptRef.current, turn);
          cloudTranscriptRef.current = next;
          transcriptRef.current = next.finalText;
          setTranscript(next.finalText);
          setPartialTranscript(next.partialText);
        },
        onError: transcriptionError,
      }).catch((caught) => transcriptionError(caught instanceof Error ? caught.message : String(caught)));
      if (capture.closed) { if (session) await session.stop(); return; }
      transcriptionSessionRef.current = session || null;
    } catch (caught) {
      if (capture.closed) return;
      releaseStreams();
      mediaRecorderRef.current = null;
      await bridge.stop().catch(() => {});
      updatePhase("idle");
      setError(caught instanceof Error ? caught.message : String(caught));
      // The card's click may have lost its activation by the time the picker opened (r3 Opus M2): one tap here.
      if (autoStart.current) setStartNotice(t("ux.face-g5.skill.prompt"));
    } finally {
      autoStart.current = false;
    }
  };

  const startByHand = () => {
    takeToken();
    void start();
  };

  useEffect(() => {
    if (state.skillRecorderStart === undefined || tokenTaken.current === state.skillRecorderStart) return;
    // Any phase but idle (a take made by hand, a review): the token is spent without a second capture.
    if (phaseRef.current !== "idle") { takeToken(); return; }
    if (transcriptionConfigured === null) {
      // Not ready soon enough: spend the token and leave the page's own Start one tap away (fail closed, never a late start).
      const timer = setTimeout(() => { if (takeToken() !== undefined) setStartNotice(t("ux.face-g5.skill.prompt")); }, START_READY_WAIT_MS);
      return () => clearTimeout(timer);
    }
    if (takeToken() === undefined) return;
    autoStart.current = true;
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.skillRecorderStart, phase, transcriptionConfigured]);

  const stop = async () => {
    if (stoppingRef.current || phaseRef.current !== "recording") return;
    stoppingRef.current = true;
    setElapsed(Date.now() - startedRef.current);
    try {
      const recorder = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      let stopped;
      if (recorder && recorder.state !== "inactive") {
        stopped = new Promise<void>((resolve) => recorder.addEventListener("stop", () => resolve(), { once: true }));
        recorder.stop();
      }
      releaseStreams();
      await bridge?.stop("review").catch((caught) => {
        setError(caught instanceof Error ? caught.message : String(caught));
      });
      await transcriptionSessionRef.current?.stop().catch(() => {
        setError(t("ux.face-g5.skill.unfinished"));
      });
      transcriptionSessionRef.current = null;
      const capturedTranscript = [
        cloudTranscriptRef.current.finalText,
        cloudTranscriptRef.current.partialText,
      ].filter(Boolean).join(" ");
      transcriptRef.current = capturedTranscript;
      setTranscript(capturedTranscript);
      setPartialTranscript("");
      await stopped;
      if (audioChunksRef.current.length) {
        const mime = recorder?.mimeType.split(";")[0] || "audio/webm";
        const audio = new Blob(audioChunksRef.current, { type: mime });
        audioDataRef.current = await blobDataUrl(audio);
        if (transcribeWithRef.current === "engine") {
          // The same route dictation uses (POST /api/voice/transcribe); a failure keeps the audio and says so.
          const heard = await postClip(audio, 120_000).then((result) => result.text.trim(), () => {
            setError(previous => previous || t("ux.face-g5.skill.failed"));
            return "";
          });
          transcriptRef.current = heard;
          setTranscript(heard);
        }
      }
      updatePhase("review");
    } catch (caught) {
      releaseStreams();
      void bridge?.stop().catch(() => {});
      await transcriptionSessionRef.current?.stop().catch(() => {});
      transcriptionSessionRef.current = null;
      updatePhase("review");
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      stoppingRef.current = false;
    }
  };

  const discard = async () => {
    releaseStreams();
    let failed = false;
    try { await bridge?.stop(); } catch { failed = true; }
    try { await transcriptionSessionRef.current?.stop(); } catch { failed = true; }
    try {
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== "inactive") recorder.stop();
    } catch { failed = true; }
    if (failed) {
      setError(t("ux.face-g5.skill.discardFailed"));
      return;
    }
    transcriptionSessionRef.current = null;
    mediaRecorderRef.current = null;
    eventsRef.current = [];
    setEvents([]);
    setTranscript("");
    setPartialTranscript("");
    setName("");
    setDescription("");
    setSaved(null);
    setError("");
    updatePhase("idle");
  };

  const removeEvent = (id: string) => {
    const next = eventsRef.current.filter((event) => event.id !== id);
    eventsRef.current = next;
    setEvents(next);
  };

  const save = async () => {
    if (!bridge || !name.trim()) return;
    // F3: the chosen bot was deleted since: refuse, never fall back to All my bots.
    if (scope === "only" && !state.bots.some((bot) => bot.id === onlyBot)) {
      setError(t("ux.face-g5.skill.deleted", { name: botNames.current.get(onlyBot) ?? t("ux.face-g5.skill.bot") }));
      return;
    }
    updatePhase("saving");
    setError("");
    try {
      const result = await bridge.save({
        name,
        description,
        ...(scope === "only" ? { bots: [onlyBot] } : {}),
        durationMs: elapsed,
        transcript: transcriptRef.current,
        transcription: transcribeWithRef.current === "own-key" ? { provider: "assemblyai", model: "u3-rt-pro" } : undefined,
        audio: audioDataRef.current || undefined,
        events: eventsRef.current,
      });
      setSaved(result);
      setSavedScope(scope === "only" ? { only: botNames.current.get(onlyBot) ?? onlyBot } : {});
      updatePhase("saved");
    } catch (caught) {
      updatePhase("review");
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const restart = () => void discard();
  const recording = phase === "recording";

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-app text-ink">
      <video ref={videoRef} muted playsInline className="pointer-events-none absolute size-px opacity-0" />
      <header className="min-h-[calc(60px+env(safe-area-inset-top))] shrink-0 pt-[env(safe-area-inset-top)]">
        <PageArea head narrow>
          <PageHead title={t("nav.teachSkill")} before={<OpenBotListButton />}>
            {recording && <Button icon={Square} kind="danger" onClick={() => void stop()}>
              {t("chatHeader.stopShort")} · {formatRecordingTime(elapsed)}
            </Button>}
          </PageHead>
        </PageArea>
      </header>
      <div className="flex-1 overflow-y-auto">
        <PageArea narrow>
          {startNotice && <Notice title={startNotice} />}
          {error && <div role="alert"><Notice title={error} tone="bad"
            text={permission && t(`ux.face-g5.skill.${permission}`)}
            action={permission && <Button onClick={startByHand}>{t("gatewayBusy.tryAgain")}</Button>}>
            {permission && window.muragebox?.permOpenSettings && <Button kind="quiet"
              onClick={() => void window.muragebox?.permOpenSettings(permission).catch(() => setError(t("ux.face-g5.skill.settingsFailed")))}>
              {t("ux.face-g5.skill.open")}
            </Button>}
          </Notice></div>}
          {phase === "idle" || phase === "starting" ? (
            <>
              <p className="lk-meta">{t("ux.face-g5.skill.lead")}</p>
              <Card title={t("ux.face-g5.skill.task")} pad>
                <p className="lk-meta mb-4">{t("ux.face-g5.skill.explain")}</p>
                <Tiles>
                  {[
                    { Icon: MousePointer2, label: t("ux.face-g5.skill.actions"), copy: t("ux.face-g5.skill.clicks") },
                    { Icon: MonitorUp, label: t("ux.face-g5.skill.visuals"), copy: t("ux.face-g5.skill.frames") },
                    { Icon: Mic, label: t("ux.face-g5.skill.narration"), copy: t("ux.face-g5.skill.transcript") },
                  ].map(({ Icon, label, copy }) => (
                    <div key={label} className="rounded-[14px] bg-inset p-4">
                      <Icon aria-hidden size={18} className="text-ink-secondary" />
                      <div className="mt-3 text-[14px] font-medium">{label}</div>
                      <div className="lk-meta mt-1">{copy}</div>
                    </div>
                  ))}
                </Tiles>
              </Card>
              <div id="skill-privacy"><Notice icon={EyeOff} title={t("ux.face-g5.skill.privacy")} /></div>
              <Card>
                <Rows>
                  <Row wrap lead={<Lead icon={Cloud} />}
                    title={<>{t("ux.face-g5.skill.cloud")}{transcribeWith !== "none" && <Badge tone="ok">{t("ux.face-g5.skill.ready")}</Badge>}</>}
                    meta={transcribeWith === "engine" ? t("ux.face-g5.skill.after") : transcribeWith === "own-key" ? t("ux.face-g5.skill.live") : t("ux.face-g5.skill.connect")}
                    actions={<Button onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "voice" })}>
                      {transcribeWith !== "none" ? t("ux.face-g5.skill.manage") : t("ux.face-g5.skill.settings")}
                    </Button>} />
                </Rows>
              </Card>
              <div>
                <Button kind="primary" icon={Circle} aria-describedby="skill-privacy" disabled={phase === "starting" || transcribeWith === "none"} onClick={startByHand}>
                  {phase === "starting" ? t("ux.face-g5.skill.starting") : t("ux.face-g5.skill.start")}
                </Button>
                <p className="lk-meta mt-2">{t("ux.face-g5.skill.mac")}</p>
              </div>
            </>
          ) : recording ? (
            <div className="mx-auto max-w-2xl">
              <div className="lk-card p-6 text-center">
                <div className="mx-auto flex size-16 items-center justify-center rounded-full bg-danger/12">
                  <span className="size-4 animate-pulse rounded-full bg-danger" />
                </div>
                <h2 className="mt-5 text-[22px] leading-7 font-semibold">{t("ux.face-g5.skill.teaching")}</h2>
                <p className="mt-2 text-[14px] text-ink-secondary">{t("ux.face-g5.skill.guide")}</p>
                <div className="mx-auto mt-6 max-w-lg rounded-2xl bg-inset p-4 text-left">
                  <div className="flex items-center justify-between text-[12px] font-semibold text-ink-secondary">
                    <span className="flex items-center gap-2"><Volume2 size={14} /> {transcribeWithRef.current === "engine" ? t("ux.face-g5.skill.narration") : t("ux.face-g5.skill.liveTitle")}</span>
                    <span>{t("ux.face-g5.skill.moments", { n: events.length })}</span>
                  </div>
                  <p className="mt-3 min-h-12 text-[13px] leading-5 text-ink">
                    {[transcript, partialTranscript].filter(Boolean).join(" ") || (transcribeWithRef.current === "engine" ? t("ux.face-g5.skill.speakAfter") : t("ux.face-g5.skill.speak"))}
                  </p>
                </div>
                <Button icon={Square} kind="danger" className="mt-6" onClick={() => void stop()}>{t("ux.face-g5.skill.stop")}</Button>
              </div>
            </div>
          ) : phase === "review" || phase === "saving" ? (
            <div>
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div>
                  {!error && <div className="text-[12px] font-semibold text-success">{t("ux.face-g5.skill.complete")}</div>}
                  <h2 className="mt-1 text-[22px] font-semibold leading-7">{t("ux.face-g5.skill.review")}</h2>
                  <p className="mt-1 text-[13px] text-ink-secondary">{t("ux.face-g5.skill.clean")}</p>
                </div>
                <Button kind="quiet" icon={Trash2} onClick={() => void discard()}>{t("ux.face-g5.skill.discard")}</Button>
              </div>

              <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
                <section className="min-w-0 space-y-3">
                  {events.map((event, index) => {
                    const Icon = iconFor(event.type);
                    const context = [
                      event.name,
                      event.app,
                      event.windowTitle,
                      event.type === "download" ? originHost(event.whereFroms?.[0]) : undefined,
                    ].filter(Boolean).join(" · ") || formatRecordingTime(event.atMs);
                    return (
                      <article key={event.id} className="lk-card">
                        {event.screenshot && <img src={event.screenshot} alt={t("ux.face-g5.skill.image", { n: index + 1 })} className="aspect-[16/9] w-full bg-inset object-cover object-top" />}
                        <div className="flex items-center gap-3 px-4 py-3">
                          <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-card text-ink-secondary"><Icon size={15} /></span>
                          <div className="min-w-0 flex-1">
                            <div className="text-[12px] font-medium">{index + 1}. {eventLabel(event)}</div>
                            <div className="truncate text-[10.5px] text-ink-secondary">{context}</div>
                          </div>
                          <IconButton name={t("ux.face-g5.skill.remove", { n: index + 1 })} icon={X} onClick={() => removeEvent(event.id)} />
                        </div>
                      </article>
                    );
                  })}
                  {!events.length && <div className="rounded-2xl border border-dashed border-hairline p-8 text-center text-[12px] text-ink-secondary">{t("ux.face-g5.skill.empty")}</div>}
                </section>

                <aside className="lk-card h-fit p-5 lg:sticky lg:top-0">
                  <label className="lk-meta" htmlFor="skill-name">{t("ux.face-g5.skill.name")}</label>
                  <Field id="skill-name" label={t("ux.face-g5.skill.name")} value={name} onChange={(event) => setName(event.target.value)} placeholder={t("ux.face-g5.skill.example")} maxLength={100} className="mt-1" />
                  <label className="lk-meta mt-4 block" htmlFor="skill-description">{t("ux.face-g5.skill.when")}</label>
                  <TextArea id="skill-description" label={t("ux.face-g5.skill.when")} value={description} onChange={(event) => setDescription(event.target.value)} placeholder={t("ux.face-g5.skill.usage")} maxLength={300} rows={4} className="mt-1 min-h-24" />
                  <fieldset className="mt-4 min-w-0">
                    <legend className="lk-meta">{t("ux.face-g5.skill.scope")}</legend>
                    <PickRow title={t("ux.face-g5.skill.only")} type="radio" name="skill-scope" value="only" checked={scope === "only"} disabled={!state.bots.length} onChange={() => setScope("only")} />
                    <Select label={t("ux.face-g5.skill.which")} value={onlyExists ? onlyBot : ""} disabled={!state.bots.length} onChange={(event) => { setOnlyBot(event.target.value); setScope("only"); }}>
                      {!onlyExists && <option value="" disabled>{t("ux.face-g5.skill.choose")}</option>}
                      {state.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                    </Select>
                    {!state.bots.length && state.hydrated && <p className="lk-meta">{t("ux.face-g5.skill.noBots")}</p>}
                    <PickRow title={t("ux.face-g5.skill.all")} type="radio" name="skill-scope" value="all" checked={scope === "all"} onChange={() => setScope("all")} />
                    <p className="lk-meta">{t("ux.face-g5.skill.change")}</p>
                  </fieldset>
                  <div className="mt-4 space-y-2 rounded-xl bg-inset p-3 text-[11px] text-ink-secondary">
                    <div className="flex items-center justify-between"><span className="flex items-center gap-2"><FileText size={13} /> {t("ux.face-g5.skill.steps")}</span><span>{events.length}</span></div>
                    <div className="flex items-center justify-between"><span className="flex items-center gap-2"><Mic size={13} /> {t("ux.face-g5.skill.narration")}</span><span>{transcript ? t("ux.face-g5.skill.included") : t("ux.face-g5.skill.audio")}</span></div>
                    <div className="flex items-center justify-between"><span className="flex items-center gap-2"><ShieldCheck size={13} /> {t("ux.face-g5.skill.storage")}</span><span>{t("ux.face-g5.skill.local")}</span></div>
                  </div>
                  <Button kind="primary" icon={Sparkles} disabled={!name.trim() || phase === "saving"} onClick={() => void save()} className="mt-4">
                    {phase === "saving" ? t("ux.face-g5.skill.creating") : t("ux.face-g5.skill.create")}
                  </Button>
                </aside>
              </div>
            </div>
          ) : (
            <div className="lk-card mx-auto max-w-xl p-6 text-center">
              <div className="mx-auto flex size-14 items-center justify-center rounded-full bg-success/15 text-success"><Check size={27} /></div>
              <h2 className="mt-5 text-[22px] leading-7 font-semibold">{t("ux.face-g5.skill.done")}</h2>
              <p className="mt-2 text-[13px] leading-5 text-ink-secondary">
                {savedScope?.only
                  ? t("ux.face-g5.skill.savedOnly", { bot: savedScope.only, name })
                  : t("ux.face-g5.skill.savedAll", { name })}
              </p>
              <p className="mt-1 text-[13px] leading-5 text-ink-secondary">{t("ux.face-g5.skill.find")}</p>
              <div className="mt-5 rounded-2xl bg-inset p-4 text-left">
                <div className="lk-meta">{t("ux.face-g5.skill.saved")}</div>
                <div className="mt-1 break-all text-[11px] text-ink">{saved?.path}</div>
              </div>
              <Button onClick={restart} className="mt-6">{error ? t("ux.face-g5.skill.discard") : t("ux.face-g5.skill.another")}</Button>
            </div>
          )}
        </PageArea>
      </div>
    </main>
  );
}
