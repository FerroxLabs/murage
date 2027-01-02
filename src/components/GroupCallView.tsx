import { isFluxCheckReason, type FluxCheckReason } from "../../shared/flux-refusal";
import { fluxCheckLine } from "../../shared/flux-refusal-copy";
import { isSkillSwitchAction } from "../../shared/skill-request";
// Conference call mode — one microphone, several room members.
//
// Capture stays half-duplex for the same reason as one-to-one calls: the
// native recognizer has no acoustic echo cancellation. Bot replies are
// explicitly queued so a fast second member never cuts off the first.
import { Button } from "./ui/Button";
import { CallColumn, type CallStripState } from "./CallControls";
import { CallEngineLimits } from "./EngineLimitRow";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { keepWordsAtCallSource } from "@/lib/drafts";
import { createPortal } from "react-dom";

import { currentCall, deferCallCleanup, endCall } from "@/lib/call";
import { publishCallBarState } from "@/lib/call-bar";
import { freshAuthCodeOf, freshAuthSpoken, type DeliveryCode, type FreshAuthCode } from "@/lib/fresh-auth";
import { CallBarContent } from "./CallBarContent";
import { useCallSlot } from "@/lib/call-slot";
import { CALL_ENDPOINT_LONG_MS, CALL_ENDPOINT_MS, groupBusyStep } from "@/lib/call-turns";
import { dictationDisabledNote, isDictationDisabled } from "@/lib/dictation-notes";
import { OwnerLine } from "@/lib/group-call";
import { newSendId } from "@/lib/send-id";
import { holdCallSession, onCallSpeechReply, type CallSpeechReply } from "@/lib/bot-call-session";
import { blockStamp, groupTurnTiming, RoomReplyVoice, type ReplyVoice } from "@/lib/group-call-stream";
import { cueMemberFor, routeSpokenGroupMessage } from "@/lib/group-call";
import { HOST_OFF_FOR_CALL, hostTurn, isBudgetFailure, plainFailure, warmHost, type CallHandDown } from "@/lib/voice-host";
import { cancelWaitingHandDowns, expireFloorLine, FLOOR_MAX_MS, handDownMessage, interruptHandDowns, OwnerFloor, RoomHostMemory, roomHostMember, runToCancel, spokenToMember, type RoomRecord } from "@/lib/room-host";
import { runStart } from "@/lib/run-start";
import { roomThreadWorking } from "@/lib/room-thread-work";
import { ACK_KEYS, AckGate, cueMayPlay, phaseAfterCue, roomOtherSpeech, type AckKey } from "@/lib/call-ack";
import { languageCode, t } from "@/lib/i18n";
import { CueCache } from "@/lib/tts/cue-cache";
import { unheardMessages } from "@/lib/scrollback";
import { normalizeState } from "@/lib/mascot";
import { speaker, type CallReplyHeard } from "@/lib/tts";
import { useSpeech } from "@/lib/tts/useSpeech";
import { usePushToTalk } from "@/lib/push-to-talk";
import { cardQuestions, spokenQuestionAction } from "./QuestionCard";
import { pressOnly } from "../../shared/press-only";
import { olderOpenCards, useStore, useStreaming, type Bot, type Group, type Message, type OptionCardData } from "@/state/store";
import { cn } from "@/lib/cn";
import { MemberCallAvatar } from "./CallAvatar";
import { stillSignals, useAvatarAura } from "./CallAura";
import { CallMood } from "./CallMood";
import { ReadAlong } from "./ReadAlong";
import { botVoice } from "@/lib/audio-level";
import { auraPhaseFor } from "@/lib/call-aura";
import { useKeyboardHints } from "@/lib/use-keyboard-hints";
import { allowNeedsPress, isRoutineApproval, isSkillApproval, callQuestions, pendingApprovals, spokenApprovalPrompt, spokenQueueItem, spokenQueueList, QUEUE_OFFER, QUEUE_WHICH, type Pending } from "@/lib/pending-approval";
import { ANSWER_NEEDS_BUTTON, ANSWER_ON_SCREEN, answersRequest, approvalAnswer, askAgain, promptSaid, questionLine, questionPrompted, remind, speechStarted, type AskedAloud } from "@/lib/call-answers";
import { CallAudio, micFor } from "@/lib/call-audio";
import { createFallbackMic, type CallMic, type MicEnd, type MicLine } from "@/lib/call-mic";
import { followingRequest, nextSelection, queueCommand, requestsWaiting, selectRequest, type QueueSelection } from "@/lib/approval-queue";
import { holdForPlainWords, usePlainApprovalSettled } from "@/lib/plain-approval";
import { useScreenAwake } from "@/lib/screen-awake";

/** Pre-synthesized acknowledgement clips, kept across calls (see call-ack.ts). */
const cueCache = new CueCache((text, o) => speaker.fetchClip(text, { ...o, call: true }));

type Phase = "listening" | "sending" | "working" | "speaking";

function questionIn(messages: Message[]): Message | undefined {
  return callQuestions(messages)[0];
}

export function GroupCall({
  group,
  members,
  collapsed = false,
  onExpand,
}: {
  group: Group;
  members: Bot[];
  /** Another thread or screen is on top; the call keeps running (App.tsx
   *  mounts this once per call, not once per selected chat — see Call in
   *  CallView.tsx for the same pattern). */
  collapsed?: boolean;
  onExpand?: () => void;
}) {
  useScreenAwake();
  const { state, dispatch } = useStore();
  const liveText = useStreaming().streaming;
  // Fixed for the call's lifetime, never the live group.threadId — the same
  // freeze as CallView.tsx's threadRef, for the same reason
  // (callbar-rereview.md N3).
  const threadRef = useRef(group.threadId);
  // A push for another of this room's own tasks moves `group.threadId`
  // while the call is still about its own thread: collapse rather than
  // leaving the full screen up over the approval it was opened for, same
  // as CallView.tsx's bot calls (callbar-rereview2.md G1).
  const threadDrifted = group.threadId !== threadRef.current;
  const effectiveCollapsed = collapsed || threadDrifted;
  const speech = useSpeech();
  const working = roomThreadWorking(group);
  const initialPhase: Phase = working ? "working" : "listening";
  const [phase, setPhase] = useState<Phase>(initialPhase);
  const [textReply, setTextReply] = useState("");
  const [heard, setHeard] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [speakingMemberId, setSpeakingMemberId] = useState<string | null>(null);
  // The live voices the visuals read (CallAura.tsx, CallMood.tsx). A room
  // call always plays through the window's own player, so the bot's clips
  // are tapped for the call's lifetime. The owner's level here comes from
  // dictation pulses only (signals.owner.pulse() below): the room is the Mac
  // bridge, which reports words, not levels. A browser room would wire the
  // capture's onLevel into signals.owner.push, as CallView does.
  const [signals] = useState(() => stillSignals());
  useEffect(() => botVoice.attach(), []);
  const readAlongProgress = useCallback((chars: number) => botVoice.progress(chars), []);
  const pushToTalk = usePushToTalk(group.id, phase === "listening", () => {
    setNote("Push to talk couldn't start. Check Microphone and Speech Recognition access.");
  });

  const messages = group.messages;
  const messagesRef = useRef(messages);
  // the call's own transcript: while another chat is open, the last one it had
  if (!threadDrifted) messagesRef.current = messages;
  // Rule 83: every open request in the room, and the one the call presents, by
  // its own id: new cards append without moving it, a settled one hands over.
  const approvals = pendingApprovals(olderOpenCards(group, messages));
  const approvalsRef = useRef<Pending[]>(approvals);
  approvalsRef.current = approvals;
  const presented = useRef<QueueSelection>({ order: [] });
  presented.current = nextSelection(presented.current, approvals);
  const approval = approvals.find((pending) => pending.requestId === presented.current.id);
  /** "next" or a number moved the call to another request: ask it. */
  const [, presentAnother] = useReducer((n: number) => n + 1, 0);
  /** The list was read and no single request is presented until one is picked. */
  const choosingRequest = useRef(false);
  /** The presented request settled elsewhere: the next ask says so with the new count. */
  const announceCount = useRef(false);
  const routinesRef = useRef(state.routines);
  routinesRef.current = state.routines;
  // the plain words an approval is spoken in (loaded after the first paint)
  const approvalWordsSettled = usePlainApprovalSettled();
  /** Questions a line cannot answer: the owner was told to answer on screen. */
  const leftToScreen = useRef<Set<string>>(new Set());
  /** Any open question keeps the room busy: the owner can go on talking. */
  const waitingRef = useRef(false);
  waitingRef.current = Boolean(questionIn(olderOpenCards(group, messages)));
  const question = questionIn(olderOpenCards(group, messages).filter((message) => !leftToScreen.current.has(message.card?.requestId ?? "")));
  const membersRef = useRef(members);
  const busyRef = useRef(working);
  const busyBotRef = useRef<string | null>(group.busyBotId ?? null);
  // who speaks in the call's own thread; `busyBotId` is the open thread's speaker, which may be another chat's (an older server sends only that)
  busyBotRef.current = (group.workingThreads ? group.workingThreads[threadRef.current]?.botId : group.busyBotId) ?? null;
  /** The run working in the call's own thread (src/lib/run-start.ts). */
  const runRef = useRef<number | undefined>(undefined);
  runRef.current = runStart({ group }, threadRef.current);
  /** The acknowledgement gate of the owner's newest line, and whether the
   *  reply has started writing (then no cue); the cue used last. */
  const ackGate = useRef<AckGate | null>(null);
  const ackTurn = useRef(0);
  const replyStarted = useRef(false);
  const lastAck = useRef<AckKey | null>(null);
  /** The voice host answers a line meant for one member (src/lib/room-host.ts);
   *  off for the rest of the call after a failure that will not fix itself. */
  const configRef = useRef(state.config);
  configRef.current = state.config;
  const hostDisabled = useRef(false);
  /** Read per turn: a call started before the config loads still gets the fast voice once it does. */
  const hostEnabled = useCallback(() => Boolean(configRef.current?.tts?.routes?.host) && !hostDisabled.current, []);
  const hostMemory = useRef(new RoomHostMemory());
  const hostAbort = useRef<AbortController | null>(null);
  /** The owner has the floor while their words come in: the room's speech
   *  waits for it (src/lib/room-host.ts OwnerFloor). */
  const expireOwnerLine = useRef<(line: string) => void>(() => {});
  const floor = useRef(new OwnerFloor(FLOOR_MAX_MS, (line) => expireOwnerLine.current(line)));
  const defaultResponderRef = useRef(group.defaultResponder);
  membersRef.current = members;
  if (group.threadId === threadRef.current) busyRef.current = working;
  defaultResponderRef.current = group.defaultResponder;

  const spokenIds = useRef<Set<string>>(new Set());
  const started = useRef(false);
  // A room whose first page is not held yet starts once it is: the page landing after the call began is backlog, not news.
  if (!started.current && !group.messagesUnloaded && !group.firstPageEvents) {
    started.current = true;
    for (const message of messages) spokenIds.current.add(message.id);
  }

  const askedApproval = useRef<(AskedAloud & {
    requestId: string;
    /** The card as read aloud: the proof is checked against exactly this. */
    card?: OptionCardData;
    member?: Bot;
    routine: boolean;
    skill: boolean;
    /** Its Allow is remembered for the bot: only the button gives it. */
    needsButton: boolean;
    submitted: boolean;
  }) | null>(null);
  const askedQuestion = useRef<AskedAloud & { card: OptionCardData; requestId: string; member?: Bot } | null>(null);
  useEffect(() => speaker.onStart((text) => {
    speechStarted(askedApproval.current, text);
  }), []);
  const phaseRef = useRef<Phase>(initialPhase);
  const alive = useRef(true);
  const budgetStopped = useRef(false);
  const sayGeneration = useRef(0);
  const queueGeneration = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const queuedJobs = useRef(new Set<number>());
  const nextJobId = useRef(0);
  const listenWhenDrained = useRef(false);
  const listenTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const allowBargeIn = useRef(false);
  /** The handed-down engine turn: seen working, and finished again. A turn
   *  that ended before the host's reply resolved must not reopen barge-in. */
  const handDownWork = useRef({ seen: false, done: false });
  // The owner's line, held while it sounds unfinished so its second half
  // joins it into ONE message to the room (src/lib/group-call.ts OwnerLine).
  const sendSpokenRef = useRef<(said: string) => void>(() => {});
  const ownerLine = useRef<OwnerLine | null>(null);
  if (!ownerLine.current) ownerLine.current = new OwnerLine((said) => sendSpokenRef.current(said));
  // The member's reply spoken as it is written (src/lib/group-call-stream.ts).
  const playReplyRef = useRef<(member: Bot, reply: CallSpeechReply) => void>(() => {});
  const roomVoice = useRef<RoomReplyVoice<Bot> | null>(null);
  /** Stamps for the `[call-diag] group turn timing` line: when the owner's
   *  line was sent, and when the member now writing first wrote text. */
  const turnStamps = useRef<{ sentAt: number; block: { memberId: string; at: number } | null } | null>(null);
  if (!roomVoice.current) roomVoice.current = new RoomReplyVoice<Bot>((member, reply) => playReplyRef.current(member, reply));

  const move = useCallback((next: Phase) => {
    phaseRef.current = next;
    if (alive.current) setPhase(next);
  }, []);

  // The page's own capture feeds the recognizer, as on a bot call: it hears
  // when the owner began to speak, also over a member's last words. Null until
  // it is open. Nothing is recognised while a member speaks.
  const micRef = useRef<CallMic | null>(null);
  const hush = useCallback(() => {
    void micRef.current?.stop();
  }, []);

  const stopForBudget = useCallback((reason: "budget" | FluxCheckReason = "budget") => {
    if (budgetStopped.current || !alive.current || currentCall() !== group.id) return;
    budgetStopped.current = true;
    // the call is over: what it asked of any member waits for the owner (so it names no run, on purpose)
    dispatch({ type: "interruptGroup", groupId: group.id, threadId: threadRef.current, queueIds: [] });
    hostDisabled.current = true;
    ackGate.current?.cancel();
    hostAbort.current?.abort();
    queueGeneration.current += 1;
    sayGeneration.current += 1;
    queuedJobs.current.clear();
    listenWhenDrained.current = false;
    ownerLine.current!.drop();
    floor.current.release();
    hush();
    speaker.stop();
    move("speaking");
    if (isFluxCheckReason(reason)) {
      endCall(group.id);
      dispatch({ type: "error", message: fluxCheckLine(reason) });
      return;
    }
    endCall(group.id, "budget");
    // If the closing line cannot be spoken, the same words show in the app's banner (the store's, so it outlives the call view that
    // endCall just closed), and the person still reads why the call ended.
    void speaker.speak(t("call.budgetStop"), { budgetClosing: true }).catch(() => dispatch({ type: "error", message: t("call.budgetStop") }));
  }, [dispatch, group.id, hush, move]);

  const enqueueSpeechRef = useRef<(text: string, member?: Bot, answerAfter?: boolean) => void>(() => {});
  const listen = useCallback(() => {
    if (budgetStopped.current || !alive.current || currentCall() !== group.id) return;
    // The helper's own microphone never tells when speech began, so no yes can
    // count there: the owner hears that first, once for a request.
    const asked = askedApproval.current;
    if (micRef.current?.duplex === false && asked && !asked.submitted && asked.remindedAt === undefined && !askedQuestion.current) {
      const reminder = askAgain(asked, false, approvalsRef.current.length === 1);
      if (reminder) return enqueueSpeechRef.current(reminder, asked.member, true);
    }
    move("listening");
    setSpeakingMemberId(null);
    setHeard("");
    setNote(null);
    void micRef.current?.start({ endpointMs: CALL_ENDPOINT_MS, endpointLongMs: CALL_ENDPOINT_LONG_MS }).catch(() => {
      if (alive.current && currentCall() === group.id) {
        setNote("The microphone couldn't start. Check Microphone and Speech Recognition access.");
      }
    });
  }, [group.id, move]);

  const scheduleListen = useCallback(
    (force = false, delay = 140) => {
      if (listenTimer.current) clearTimeout(listenTimer.current);
      listenTimer.current = setTimeout(() => {
        listenTimer.current = null;
        if (!alive.current || currentCall() !== group.id || queuedJobs.current.size) return;
        if (force || allowBargeIn.current || waitingRef.current || !busyRef.current) listen();
      }, delay);
    },
    [group.id, listen],
  );

  const say = useCallback(
    async (text: string, member?: Bot) => {
      if (budgetStopped.current || !alive.current || currentCall() !== group.id) return false;
      const mine = ++sayGeneration.current;
      move("speaking");
      setSpeakingMemberId(member?.id ?? null);
      hush();
      const asked = askedApproval.current;
      const spokenQuestion = askedQuestion.current;
      questionPrompted(spokenQuestion, text, asked);
      const full = await speaker.speak(text, { botId: member?.id, voiceId: member?.voice, call: true, onBudget: stopForBudget });
      const stillMine = alive.current && currentCall() === group.id && sayGeneration.current === mine;
      promptSaid(asked, text, stillMine && full);
      promptSaid(spokenQuestion, text, stillMine && full);
      return stillMine;
    },
    [group.id, hush, move, stopForBudget],
  );

  const enqueueJob = useCallback(
    (run: () => Promise<unknown>, answerAfter = false, discarded?: () => void) => {
      const generation = queueGeneration.current;
      const jobId = ++nextJobId.current;
      queuedJobs.current.add(jobId);
      if (answerAfter) listenWhenDrained.current = true;
      queue.current = queue.current
        .catch(() => {})
        .then(async () => {
          // `discarded`: the job will never run (an interrupt or hang-up cleared the queue first)
          if (generation !== queueGeneration.current) return void discarded?.();
          await floor.current.wait();
          if (generation !== queueGeneration.current) return void discarded?.();
          await run();
        })
        .finally(() => {
          if (generation !== queueGeneration.current) return;
          queuedJobs.current.delete(jobId);
          if (queuedJobs.current.size) return;
          setSpeakingMemberId(null);
          const force = listenWhenDrained.current;
          listenWhenDrained.current = false;
          scheduleListen(force);
        });
    },
    [scheduleListen],
  );

  const enqueueSpeech = useCallback(
    (text: string, member?: Bot, answerAfter = false) => enqueueJob(() => say(text, member), answerAfter),
    [enqueueJob, say],
  );
  enqueueSpeechRef.current = enqueueSpeech;

  /** A member's voice for one text block: a speaker stream that opens when
   *  its turn in the queue comes (so the member before is never cut off),
   *  with whatever was written meanwhile waiting for it. */
  const openVoice = useCallback(
    (member?: Bot, answerAfter = false) => {
      const buffered: string[] = [];
      let finished = false;
      let live: ReturnType<typeof speaker.stream> | null = null;
      // the timing line's stamps, taken when this block's first clip is asked for
      const stamps = turnStamps.current;
      const firstTextAt = stamps?.block?.memberId === member?.id ? stamps?.block?.at ?? null : null;
      const firstClipAt = Date.now();
      let firstChars = 0;
      enqueueJob(async () => {
        if (budgetStopped.current || !alive.current || currentCall() !== group.id) return;
        sayGeneration.current += 1;
        move("speaking");
        setSpeakingMemberId(member?.id ?? null);
        hush();
        live = speaker.stream({ botId: member?.id, voiceId: member?.voice, call: true, onBudget: stopForBudget });
        for (const sentence of buffered.splice(0)) live.push(sentence);
        if (finished) live.end();
        await live.done;
        if (stamps && alive.current) {
          console.warn(
            groupTurnTiming({ sentAt: stamps.sentAt, firstTextAt, firstClipAt, playingAt: live.playingAt(), piece: firstChars ? "sentence" : null, pieceChars: firstChars }),
          );
        }
      }, answerAfter);
      return {
        push: (sentence: string) => {
          firstChars ||= sentence.length;
          return live ? live.push(sentence) : buffered.push(sentence);
        },
        end: () => {
          finished = true;
          live?.end();
        },
      };
    },
    [enqueueJob, group.id, hush, move, stopForBudget],
  );

  playReplyRef.current = (member, reply) => {
    enqueueJob(async () => {
      if (!alive.current || currentCall() !== group.id || reply.threadId !== threadRef.current) return;
      move("speaking"); setSpeakingMemberId(member.id); hush();
      await speaker.playCallReply(reply, { botId: member.id, messageId: reply.messageId, call: true, onBudget: stopForBudget });
    });
  };
  useEffect(() => {
    holdCallSession(group.id, threadRef.current);
    return onCallSpeechReply(reply => {
      if (!alive.current || currentCall() !== group.id) return;
      if (!reply) {
        queueGeneration.current += 1; queue.current = Promise.resolve(); queuedJobs.current.clear(); speaker.stop();
        return;
      }
      if (reply.threadId !== threadRef.current) return;
      const member = membersRef.current.find(candidate => candidate.id === reply.botId);
      roomVoice.current!.ready(member, reply);
    });
  }, [group.id]);

  const interruptSpeech = useCallback(() => {
    const wasBusy = busyRef.current;
    ackGate.current?.cancel();
    hostAbort.current?.abort();
    hostAbort.current = null;
    floor.current.release();
    ackTurn.current += 1;
    queueGeneration.current += 1;
    queue.current = Promise.resolve();
    queuedJobs.current.clear();
    listenWhenDrained.current = false;
    sayGeneration.current += 1;
    // the rest of the interrupted turn (deltas still on their way) is not
    // spoken, and nothing may close the microphone this opens
    roomVoice.current!.interrupt(wasBusy);
    ownerLine.current!.drop();
    speaker.stop();
    setSpeakingMemberId(null);
    allowBargeIn.current = true;
    if (wasBusy) dispatch({ type: "interruptGroup", groupId: group.id, threadId: threadRef.current, speakerOnly: true, turnStartedAt: runRef.current });
    listen();
  }, [dispatch, group.id, listen]);

  useEffect(() => {
    alive.current = true;
    // wake the host model once; any member's route reaches the same one
    if (hostEnabled() && membersRef.current[0]) warmHost(membersRef.current[0].id);
    return () => {
      alive.current = false;
      queueGeneration.current += 1;
      sayGeneration.current += 1;
      ackGate.current?.cancel();
      hostAbort.current?.abort();
      floor.current.release();
      if (listenTimer.current) clearTimeout(listenTimer.current);
      ownerLine.current?.drop();
      roomVoice.current?.end();
      deferCallCleanup(group.id, () => alive.current);
    };
  }, [group.id]);

  /** A short acknowledgement in the voice of the member answering, when the
   *  reply is slow. Only once that voice is known, and only into an idle
   *  room (never over a member speaking). A cue-only stream through the
   *  speech queue: it is not a message and goes nowhere near the thread. */
  const cueRoom = useCallback((key: AckKey, member: Bot | undefined, turnId: number) => {
    if (!member) return;
    const firedAt = Date.now();
    const voiceId = member.voice;
    const cached = cueCache.get({ botId: member.id, voiceId, locale: languageCode(), key });
    lastAck.current = key;
    console.warn(`[call-diag] group ack ${key} cached=${cached ? "yes" : "no"}`);
    const mayPlay = (inJob: boolean) =>
      cueMayPlay({
        live: alive.current && currentCall() === group.id && ackTurn.current === turnId,
        superseded: false,
        held: false,
        realStarted: replyStarted.current,
        otherSpeech: roomOtherSpeech({ queuedJobs: queuedJobs.current.size, inJob, speaking: speaker.isSpeaking() }),
        closed: false,
        ageMs: Date.now() - firedAt,
      });
    const play = (clip: Blob) => {
      if (!mayPlay(false)) return;
      enqueueJob(async () => {
        if (!alive.current || currentCall() !== group.id || !mayPlay(true)) return;
        // the owner has the floor: a cue must never close an open mic
        if (phaseRef.current === "listening") return;
        sayGeneration.current += 1;
        move("speaking");
        setSpeakingMemberId(member.id);
        hush();
        const cueStream = speaker.stream({ botId: member.id, voiceId });
        cueStream.cue(clip);
        cueStream.end();
        await cueStream.done;
        // out of "speaking" once the cue is over: a member still busy is
        // "working", and the mic reopens from there when the turn ends
        const back = phaseAfterCue({ live: alive.current && currentCall() === group.id && ackTurn.current === turnId, realStarted: replyStarted.current, phase: phaseRef.current, busy: busyRef.current });
        if (back) move(back);
      });
    };
    if (cached) play(cached);
    else
      void speaker.fetchClip(t(key), { botId: member.id, voiceId, call: true, onBudget: stopForBudget }).then((clip) => {
        cueCache.put({ botId: member.id, voiceId, locale: languageCode(), key }, clip);
        play(clip);
      }, () => undefined);
  }, [enqueueJob, group.id, hush, move]);

  /** The owner's line to the room engines, as before the voice host. */
  const sendToRoom = useCallback(
    (text: string) => {
      if (budgetStopped.current || !alive.current || currentCall() !== group.id) return;
      allowBargeIn.current = false;
      move(busyRef.current ? "working" : "sending");
      hush();
      const sentAt = Date.now();
      turnStamps.current = { sentAt, block: null };
      // a slow reply is cued (call-ack.ts); the gate starts from the send
      ackGate.current?.cancel();
      replyStarted.current = false;
      const turnId = ++ackTurn.current;
      const gate = new AckGate({ fire: (key) => cueRoom(key, cueMemberFor(text, membersRef.current, busyBotRef.current), turnId), last: lastAck.current, keys: ACK_KEYS });
      ackGate.current = gate;
      gate.start(sentAt);
      dispatch({
        type: "sendGroup", groupId: group.id, text, threadId: threadRef.current,
        keep: { draftId: `group:${group.id}:${threadRef.current ?? ""}`, text },
        onError: (_error, undelivered) => { if (undelivered) keepWordsAtCallSource(undelivered); },
      });
      scheduleListen(false, 600);
    },
    [cueRoom, dispatch, group.id, hush, move, scheduleListen],
  );

  /** One member answers through the voice host (server/voice/voice-host.ts):
   *  its sentences go through the room's speech queue, a hand-down becomes an
   *  ordinary room message to that member, and any failure sends the owner's
   *  words to the room engines as before. */
  const hostReply = useCallback(
    async (routedText: string, member: Bot, ownerWords: string) => {
      if (budgetStopped.current || !alive.current || currentCall() !== group.id) return;
      allowBargeIn.current = false;
      move("sending");
      hush();
      const controller = new AbortController();
      hostAbort.current?.abort();
      hostAbort.current = controller;
      const sentAt = Date.now();
      turnStamps.current = { sentAt, block: null };
      ackGate.current?.cancel();
      replyStarted.current = false;
      const turnId = ++ackTurn.current;
      const gate = new AckGate({ fire: (key) => cueRoom(key, member, turnId), last: lastAck.current, keys: ACK_KEYS });
      ackGate.current = gate;
      gate.start(sentAt);
      const memory = hostMemory.current;
      const owner = spokenToMember(routedText, member);
      const runAtWords = runRef.current;
      const live = () => alive.current && currentCall() === group.id && ackTurn.current === turnId;
      // heard: what the owner heard of the server audio when it did not play to the end (null: all of it, or not yet);
      // recorded: the exchange memory.record kept, which heardReply corrects
      const turn = { voice: null as ReplyVoice | null, spoken: "", handed: null as { id: string; request: string; sendId: string } | null, failed: false, heard: null as string | null, recorded: null as RoomRecord | null };
      // once per turn: the room remembers what the owner heard, not the reply as sent (record and playback in either order)
      const settleHeard = (text: string) => {
        if (turn.heard !== null) return;
        turn.heard = text;
        if (turn.recorded) memory.heardReply(member.id, turn.recorded, text);
      };
      await hostTurn(
        member.id,
        {
          text: owner,
          groupId: group.id,
          threadId: threadRef.current,
          history: memory.history(member.id),
          handDowns: memory.handDowns(member.id),
          roomHeard: memory.heardBy(member.id),
        },
        (event) => {
          if (!live()) return;
          if (budgetStopped.current) return;
          if (event.type === "error" && (event.reason === "budget" || isFluxCheckReason(event.reason))) { gate.cancel(); stopForBudget(event.reason); return; }
          if (event.type === "sentence") {
            replyStarted.current = true;
            gate.realPiece();
            turn.spoken += `${event.text} `;
          } else if (event.type === "audio" && event.threadId === threadRef.current) {
            enqueueJob(async () => {
              if (!live() || controller.signal.aborted) return settleHeard("");
              move("speaking"); setSpeakingMemberId(member.id); hush();
              const heard: CallReplyHeard = { heard: [], playingAt: null, ended: 0, cut: false, refused: false };
              if (await speaker.playCallReply(event, { botId: member.id, call: true, onBudget: stopForBudget }, controller.signal, heard)) return;
              if (heard.refused && live() && !controller.signal.aborted && !budgetStopped.current) {
                setTextReply(`${member.name}: ${turn.spoken.trim()}`);
                return;
              }
              // cut off or failed part-way
              settleHeard(heard.heard.join(" "));
            }, false, () => settleHeard(""));
          } else if (event.type === "lookup") {
            gate.slow("lookup");
          } else if (event.type === "hand_down" && !turn.handed) {
            // What is sent is the owner's own words for this turn, verbatim
            // (handDownMessage): the host's request is model output and never
            // decides it. No owner words behind it, nothing is sent.
            const message = handDownMessage(ownerWords, event.request);
            if (!message) return;
            const handed = { id: event.id, request: message.text, sendId: newSendId() };
            turn.handed = handed;
            handDownWork.current = { seen: false, done: false };
            const record: CallHandDown = { ...handed, at: Date.now(), state: "sending" };
            memory.addHandDown(member.id, record);
            dispatch({
              type: "sendGroup",
              groupId: group.id,
              text: message.text,
              sendId: handed.sendId,
              threadId: threadRef.current,
              responderId: member.id,
              keep: { draftId: `group:${group.id}:${threadRef.current ?? ""}`, text: message.text, responderId: member.id },
              onReceipt: (receipt) => {
                // keep the receipt on the record: the harness reconciles it
                memory.updateHandDown(member.id, handed.id, { state: "accepted", queued: receipt.queued, ...(receipt.requestId ? { requestId: receipt.requestId } : {}) });
              },
              onError: (error, undelivered) => {
                if (undelivered) keepWordsAtCallSource(undelivered);
                const details = error instanceof Error ? error.message : String(error);
                if (isBudgetFailure((error as { providerError?: unknown })?.providerError)) { stopForBudget(); return true; }
                const reason = plainFailure(details);
                memory.updateHandDown(member.id, handed.id, { state: "refused", reason });
                if (alive.current && currentCall() === group.id) enqueueSpeech(`I couldn't start that. ${reason}`, member, true);
                return true;
              },
            });
          } else if (event.type === "cancel") {
            // this member's own work only: its running turn, or its request
            // still waiting in the room's queue (another member may be busy)
            const act = dispatch as (action: Record<string, unknown>) => void;
            cancelWaitingHandDowns(memory, member.id, { groupId: group.id, threadId: threadRef.current ?? group.threadId }, act);
            const turnStartedAt = runToCancel(memory.handDowns(member.id), messagesRef.current, runAtWords, runRef.current);
            if (busyBotRef.current === member.id) interruptHandDowns(memory, member.id, { groupId: group.id, threadId: threadRef.current, turnStartedAt }, messagesRef.current, act);
          } else if (event.type === "error") {
            turn.failed = true;
            if (HOST_OFF_FOR_CALL.has(event.reason)) hostDisabled.current = true;
          }
        },
        controller.signal,
      );
      if (hostAbort.current === controller) hostAbort.current = null;
      gate.cancel();
      if (budgetStopped.current || !live()) return;
      if (turn.failed && !turn.handed && !turn.spoken.trim()) return void sendToRoom(routedText);
      if (turn.handed && !turn.spoken.trim()) {
        turn.voice = openVoice(member, true);
        turn.voice.push("On it.");
        turn.spoken = "On it.";
      }
      turn.voice?.end();
      if (turn.failed && !turn.handed) enqueueSpeech("Sorry, I lost my train of thought.", member, true);
      const recorded = memory.record(member, owner, { role: "host", text: turn.spoken.trim(), ...(turn.handed ? { handDown: turn.handed } : {}) });
      turn.recorded = recorded;
      if (turn.heard !== null) memory.heardReply(member.id, recorded, turn.heard);
      // the member's engine is on it: the owner may talk to the room meanwhile
      if (turn.handed && !handDownWork.current.done) allowBargeIn.current = true;
      if (!turn.voice) scheduleListen(true);
    },
    [cueRoom, dispatch, enqueueJob, enqueueSpeech, group.id, hush, move, openVoice, scheduleListen, sendToRoom, stopForBudget],
  );

  /** Send what the owner said, whole: to one member's voice, or to the room. */
  const sendSpoken = useCallback(
    (said: string) => {
      try {
        if (budgetStopped.current || !alive.current || currentCall() !== group.id) return;
        setTextReply("");
        const routed = routeSpokenGroupMessage(said, membersRef.current);
        if (defaultResponderRef.current.kind === "mentions" && !routed.addressed) {
          listen();
          const names = membersRef.current.map((member) => member.name).join(", ");
          setNote("Say a member's name" + (names ? " (" + names + ")" : "") + ", or say everyone.");
          return;
        }
        const member = hostEnabled() ? roomHostMember(routed.text, membersRef.current, { defaultResponder: defaultResponderRef.current, dm: group.dm }) : null;
        if (member) return void hostReply(routed.text, member, said);
        sendToRoom(routed.text);
        if (waitingRef.current) listen();
      } finally {
        floor.current.release();
      }
    },
    [group.dm, group.id, hostEnabled, hostReply, listen, sendToRoom],
  );
  sendSpokenRef.current = sendSpoken;
  // The floor's quiet cap: the line heard so far is finalised, never dropped.
  expireOwnerLine.current = (line) => {
    // An open approval or question keeps the line (expireFloorLine): the
    // recognizer's own final line still reaches its handler.
    expireFloorLine({
      live: alive.current && currentCall() === group.id,
      listening: phaseRef.current === "listening",
      approvalOpen: Boolean(askedApproval.current),
      questionOpen: Boolean(askedQuestion.current),
      line,
      final: (l) => ownerLine.current!.final(l),
      send: (said) => sendSpokenRef.current(said),
    });
  };

  useEffect(() => {
    const bridge = window.muragebox;
    if (!bridge) return;
    const onLine = (line: MicLine) => {
      if (!alive.current || currentCall() !== group.id || phaseRef.current !== "listening") return;
      if (line.error) {
        setNote("Dictation stopped unexpectedly. Check Microphone and Speech Recognition access.");
        return;
      }
      if (typeof line.text !== "string") return;
      setHeard(line.text);
      // a new partial: the owner is talking (the aura's listening ripple)
      if (line.partial !== false) signals.owner.pulse();
      if (line.partial !== false) ownerLine.current!.partial(line.text);
      // words are coming in: a reply waits for the owner's line
      if (line.partial !== false && line.text.trim()) floor.current.take(line.text);
      if (line.partial !== false) return;
      const said = line.text.trim();
      // the line is over unless it waits for its second half (OwnerLine),
      // which sendSpoken releases when it goes out
      if (!said || askedApproval.current || askedQuestion.current) floor.current.release();
      if (!said) return listen();

      const openApproval = askedApproval.current;
      if (openApproval) {
        if (openApproval.submitted) {
          move("working");
          hush();
          return;
        }
        // Rule 83c: a line answers only the presented request while it is still pending.
        const queue = approvalsRef.current;
        if (!queue.some((pending) => pending.requestId === openApproval.requestId)) {
          askedApproval.current = null;
          setHeard("");
          enqueueSpeech(`That request was already answered.${queue.length ? ` ${requestsWaiting(queue.length)}.` : ""}`, openApproval.member, true);
          return;
        }
        const memberOf = (pending: Pending) => membersRef.current.find((candidate) => candidate.id === pending.message.from?.botId);
        // With more than one waiting, the owner can move, list or pick; none of it answers a request.
        const command = queue.length > 1 ? queueCommand(said) : null;
        if (command) {
          setHeard("");
          if (command.kind === "read") {
            choosingRequest.current = true;
            enqueueSpeech(
              spokenQueueList(
                queue,
                (pending) => memberOf(pending)?.name ?? pending.message.from?.name ?? "A channel member",
                (pending) => routinesRef.current.find((routine) => routine.id === pending.message.card?.routineId)?.name,
              ),
              openApproval.member,
              true,
            );
            return;
          }
          const target = command.kind === "next" ? followingRequest(queue, openApproval.requestId) : queue[command.index - 1]?.requestId;
          if (!target) {
            enqueueSpeech(`There are ${requestsWaiting(queue.length)}. Say a number from 1 to ${queue.length}.`, openApproval.member, true);
            return;
          }
          choosingRequest.current = false;
          presented.current = selectRequest(presented.current, queue, target);
          askedApproval.current = null;
          presentAnother();
          return;
        }
        const answer = approvalAnswer(said, openApproval.member?.name);
        // After the list was read, a yes or no does not say which request it is for.
        if (answer && choosingRequest.current && queue.length > 1) {
          setHeard("");
          enqueueSpeech(QUEUE_WHICH, openApproval.member, true);
          return;
        }
        // A plain no to the only thing waiting counts whenever it was said: a wrong no costs nothing.
        const alone = queue.length === 1 && !askedQuestion.current;
        const plainNo = answer === "deny" && alone && !openApproval.waiting;
        if (answer && (plainNo || answersRequest(openApproval, line.beganAt))) {
          const allow = answer === "allow";
          // with more than one thing waiting, a yes does not say which it is for
          if (allow && (openApproval.needsButton || queue.length > 1 || askedQuestion.current)) {
            setHeard("");
            const card = queue.find((pending) => pending.requestId === openApproval.requestId)!;
            const routine = routinesRef.current.find((r) => r.id === card.message.card?.routineId)?.name;
            const name = openApproval.member?.name ?? card.message.from?.name ?? "A channel member";
            enqueueSpeech(remind(openApproval, openApproval.needsButton ? ANSWER_NEEDS_BUTTON : `${spokenQueueItem(card, name, routine)}. ${ANSWER_NEEDS_BUTTON}`), openApproval.member, true);
            return;
          }
          if (allow && openApproval.skill) {
            setHeard("");
            enqueueSpeech(
              remind(openApproval, "Open the channel chat to review the complete skill before enabling it. You can say no now to deny it."),
              openApproval.member,
              true,
            );
            return;
          }
          // Hold this approval in-flight until its server patch arrives so a
          // slow response cannot reopen the microphone and submit it twice.
          openApproval.submitted = true;
          allowBargeIn.current = false;
          move("working");
          hush();
          setHeard("");
          dispatch({
            type: "decideRequest",
            threadId: threadRef.current,
            requestId: openApproval.requestId,
            behavior: allow ? "allow" : "deny",
            message: allow ? undefined : "Denied by the user, on a group call.",
            spoken: true,
            card: openApproval.card,
            botName: openApproval.member?.name,
            onError: (error: string, answerCode?: FreshAuthCode | DeliveryCode) => {
              const code = freshAuthCodeOf(answerCode);
              const pending = askedApproval.current;
              if (
                !alive.current ||
                currentCall() !== group.id ||
                pending?.requestId !== openApproval.requestId ||
                !pending.submitted
              ) return;
              pending.submitted = false;
              // A refused or cancelled phone prompt (SEC-006 Decision 7): said plainly, the card stays pending.
              if (code) {
                enqueueSpeech(freshAuthSpoken(code), openApproval.member, true);
                return;
              }
              const detail = error.trim().slice(0, 240);
              const decision = openApproval.routine ? "routine decision" : "approval";
              enqueueSpeech(
                `I couldn't save that ${decision}${detail ? `: ${detail}` : "."} Please try again.`,
                openApproval.member,
                true,
              );
            },
          });
          return;
        }
        // Not a decision: the card stays open.
        const again = askAgain(openApproval, answer !== null, alone && micRef.current?.duplex === false);
        if (!again) return listen();
        enqueueSpeech(again, openApproval.member, true);
        return;
      }

      const openQuestion = askedQuestion.current;
      const action = openQuestion ? spokenQuestionAction(openQuestion.card, said) : undefined;
      if (openQuestion && cardQuestions(openQuestion.card).length > 1) {
        // more than a line can answer
        askedQuestion.current = null;
        leftToScreen.current.add(openQuestion.requestId);
        setHeard("");
        enqueueSpeech("I couldn't send that answer from the call. You can answer it on screen.", openQuestion.member, true);
        return;
      }
      // a card without display handles goes to the server as it always did, and is checked there
      const clear = Boolean(action) || !openQuestion?.card.requestHandle?.startsWith("q.");
      const kind = openQuestion ? questionLine(openQuestion, clear, line.beganAt) : "speech";
      if (openQuestion && kind === "again") {
        setHeard("");
        enqueueSpeech(openQuestion.prompt!, openQuestion.member, true);
        return;
      }
      if (openQuestion && kind === "answer") {
        askedQuestion.current = null;
        allowBargeIn.current = false;
        if (action) dispatch({ type: "answerQuestion", threadId: threadRef.current, requestId: openQuestion.requestId, behavior: "answer", displayAction: action, spoken: true });
        else dispatch({
          type: "decideRequest",
          threadId: threadRef.current,
          requestId: openQuestion.requestId,
          behavior: "answer",
          message: said,
          spoken: true,
        });
        move("working");
        return;
      }

      // A line that stops mid-clause waits for the rest. The microphone is
      // already reopening (onSpeechEnd below), so the second half is heard
      // and joins it; a line that is whole goes straight out.
      const whole = ownerLine.current!.final(said);
      if (whole === null) return;
      sendSpokenRef.current(whole);
    };
    const onEnd = ({ code, reason }: MicEnd) => {
      if (reason === "budget" || isFluxCheckReason(reason)) { stopForBudget(reason); return; }
      if (budgetStopped.current || !alive.current || currentCall() !== group.id) return;
      if (code === 2) {
        setNote("Calls need macOS dictation, which isn't available here yet.");
        return;
      }
      if (code === 1) {
        setNote(
          reason === "helper-build-failed"
            ? "The dictation helper couldn't be built. Install Apple's Command Line Tools and try again."
            : reason === "helper-stop-pending"
              ? "The previous dictation session is still closing. Try again in a moment."
              : isDictationDisabled(reason)
                ? dictationDisabledNote()
                : "Dictation needs Microphone + Speech Recognition access in System Settings.",
        );
        return;
      }
      if (phaseRef.current === "listening") listen();
    };
    const capture = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);
    const audio = new CallAudio({ kindFor: () => "apple", web: capture ? micFor("apple") : createFallbackMic() });
    let left = false;
    let offMic = () => {};
    const opened = () => {
      if (left) return;
      micRef.current = audio.mic;
      const offLine = audio.mic.onLine(onLine);
      const offEnd = audio.mic.onEnd(onEnd);
      offMic = () => { offLine(); offEnd(); };
      if (phaseRef.current === "listening") listen();
    };
    void audio.open().then(opened, () => {
      if (left) return;
      // no capture here: the helper opens the microphone itself
      audio.mic.close();
      audio.mic = createFallbackMic();
      opened();
    });
    if (working && !approval && !question) move("working");
    else listen();
    return () => {
      left = true;
      offMic();
      void micRef.current?.stop();
      micRef.current = null;
      audio.close();
    };
    // Live busy/card changes are handled below without restarting native capture.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch, enqueueSpeech, group.id, hush, listen, move, scheduleListen]); // threadRef is a ref

  const writing = liveText[threadRef.current] ?? "";
  useEffect(() => {
    // The member's text as it is written: each finished sentence is spoken
    // at once, so first audio follows the first sentence, not the whole
    // block. Only the call's own thread, and only for the member working.
    if (group.threadId !== threadRef.current) return;
    if (writing && (askedApproval.current || askedQuestion.current)) return;
    if (writing) {
      replyStarted.current = true;
      ackGate.current?.realPiece();
    }
    const member = members.find((candidate) => candidate.id === group.busyBotId);
    const stamps = turnStamps.current;
    if (stamps) blockStamp(stamps, member?.id, writing, Date.now());
    // Raw writing is display and timing data only. Speech waits for a sealed server identity.
  }, [group.busyBotId, group.threadId, members, writing]);

  useEffect(() => {
    // `approval`/`question`/`messages` are read from the room's LIVE
    // thread, not necessarily the call's own (frozen) one. While drifted,
    // asking about or deciding one of those would send the call's own
    // threadId alongside a requestId that belongs to the OTHER thread —
    // worse than doing nothing (CallView.tsx's identical guard,
    // callbar-rereview2.md G1). The call is already collapsed to the bar
    // for exactly this case.
    if (group.threadId !== threadRef.current) return;
    if (started.current && unheardMessages(messages, spokenIds.current).some(message => message.kind === "activity" && message.tool?.ok === false && isBudgetFailure(message.tool.providerError))) {
      stopForBudget();
      return;
    }
    let resumeAfterRoutine = false;
    if (askedApproval.current && approval?.requestId !== askedApproval.current.requestId) {
      resumeAfterRoutine = askedApproval.current.routine && askedApproval.current.submitted;
      // Rule 83a: it settled somewhere else; the next one is asked with the new count.
      if (!askedApproval.current.submitted) announceCount.current = true;
      askedApproval.current = null;
    }
    if (!approval) {
      announceCount.current = false;
      choosingRequest.current = false;
    }
    if (askedQuestion.current && question?.card?.requestId !== askedQuestion.current.requestId) askedQuestion.current = null;
    // Another request was asked after it and is settled: ask it again.
    if (!approval && askedQuestion.current?.displaced) askedQuestion.current = null;

    if (resumeAfterRoutine && !approval && !question && !working) {
      scheduleListen(true);
      return;
    }
    // Keep the voice queue and microphone closed until this exact decision
    // is settled or its request reports an error.
    if (askedApproval.current?.submitted) return;
    // A new approval is asked in plain words: wait for them (they load after
    // the first paint) before anything is said.
    if (holdForPlainWords(approval?.requestId, askedApproval.current?.requestId, approvalWordsSettled)) return;

    if (approval && askedApproval.current?.requestId !== approval.requestId) {
      const member = members.find((candidate) => candidate.id === approval.message.from?.botId);
      // a prompt must never wait behind a reply still being written
      roomVoice.current!.end();
      askedApproval.current = {
        requestId: approval.requestId,
        card: approval.message.card,
        member,
        routine: isRoutineApproval(approval),
        skill: isSkillApproval(approval),
        needsButton: allowNeedsPress(approval),
        submitted: false,
        waiting: true,
      };
      const asked = askedApproval.current;
      spokenIds.current.add(approval.message.id);
      const name = member?.name ?? approval.message.from?.name ?? "A channel member";
      const skillPrompt = isSkillSwitchAction(approval.message.card?.skillRequest?.action)
        ? `${approval.message.card?.title} Open this chat to review the complete skill. You can say no to deny it.`
        : approval.message.card?.skillRequest?.action === "update"
        ? `${name} wants to update a learned skill. Open the channel chat to review the complete skill before replacing the current version. You can say no to deny it.`
        : `${name} wants to enable a new learned skill. Open the channel chat to review the complete skill before enabling it. You can say no to deny it.`;
      // Rule 83c: with more than one waiting the count leads and every request is offered.
      const waiting = approvalsRef.current.length;
      const lead = announceCount.current
        ? `That request was answered elsewhere. ${requestsWaiting(waiting)}. `
        : waiting > 1 ? `${requestsWaiting(waiting)}. ` : "";
      announceCount.current = false;
      choosingRequest.current = false;
      const prompt = `${lead}${isSkillApproval(approval) ? skillPrompt : spokenApprovalPrompt(approval, name)}${waiting > 1 ? ` ${QUEUE_OFFER}` : ""}`;
      asked.prompt = prompt;
      enqueueJob(
        () => {
          asked.waiting = false;
          return say(prompt, member);
        },
        true,
        () => { asked.waiting = false; },
      );
    }

    if (question?.card?.requestId && askedQuestion.current?.requestId !== question.card.requestId) {
      const member = members.find((candidate) => candidate.id === question.from?.botId);
      roomVoice.current!.end();
      spokenIds.current.add(question.id);
      const name = member?.name ?? question.from?.name ?? "A channel member";
      const detail = question.card.subtitle.trim();
      const choices = question.card.options.length
        ? " The options are " + question.card.options.join(", ") + "."
        : "";
      const asks = name + " asks: " + detail + (/[.!?]$/.test(detail) ? "" : ".");
      if (pressOnly(question.card)) {
        leftToScreen.current.add(question.card.requestId);
        enqueueSpeech(`${asks} ${ANSWER_ON_SCREEN}`, member, true);
        return;
      }
      const prompt = asks + choices;
      askedQuestion.current = { requestId: question.card.requestId, card: question.card, member, prompt };
      enqueueSpeech(prompt, member, true);
    }

    // unheardMessages: a scrollback page loaded mid-call is not news.
    if (!started.current) return;
    const fresh = unheardMessages(messages, spokenIds.current);
    if (!fresh.length) return;
    for (const message of fresh) spokenIds.current.add(message.id);

    const replies = fresh.filter(
      (message) => message.role === "bot" && message.kind === "text" && !message.widget && message.text?.trim(),
    );
    // Engine replies arrive for audio through the authenticated call channel.
    if (!replies.length) {
      const chip = [...fresh].reverse().find((message) => message.kind === "activity" && message.tool?.spoken);
      if (chip?.tool?.spoken) {
        const member = members.find((candidate) => candidate.id === chip.from?.botId);
        enqueueSpeech(chip.tool.spoken, member);
      }
    }
  }, [approval, approvalWordsSettled, enqueueJob, enqueueSpeech, say, group.busyBotId, group.threadId, working, members, messages, question, scheduleListen]);

  useEffect(() => {
    // From the call's frozen thread, not the room's live one: another task
    // going busy or idle must not park the call, hush its microphone or start
    // it listening (call-turns.ts groupBusyStep, callbar-rereview3.md A3).
    const { busy, step } = groupBusyStep({
      live: { threadId: group.threadId, working, busyBotId: group.busyBotId },
      frozenThreadId: threadRef.current,
      lastBusy: busyRef.current,
      phase: phaseRef.current,
      asking: Boolean(askedApproval.current || askedQuestion.current),
      allowBargeIn: allowBargeIn.current || waitingRef.current,
    });
    busyRef.current = busy;
    if (group.threadId !== threadRef.current) return;
    if (busy) handDownWork.current.seen = true;
    else if (handDownWork.current.seen) handDownWork.current.done = true;
    if (!busy) {
      allowBargeIn.current = false;
      // the turn is over: no more sentences are coming for the reply
      roomVoice.current!.turnOver();
    }
    if (step === "work") {
      move("working");
      hush();
    } else if (step === "listen") {
      scheduleListen();
    }
  }, [group.busyBotId, group.threadId, working, hush, move, scheduleListen]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (effectiveCollapsed) return;
      if (event.key === "Escape") {
        event.preventDefault();
        endCall(group.id);
      } else if (event.code === "Space" && speaker.isSpeaking()) {
        event.preventDefault();
        interruptSpeech();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [effectiveCollapsed, group.id, interruptSpeech]);

  const speakingMember = members.find((member) => member.id === speakingMemberId);
  const workingMember = members.find((member) => member.id === group.busyBotId);
  const focusId = speakingMember?.id ?? workingMember?.id;
  const status = phase === "listening"
    ? pushToTalk ? t("calls.status.pushToTalk") : workingMember
      ? t("calls.status.listening") + " · " + t("ux.face-g6b.call.working", { name: workingMember.name })
      : t("calls.status.listening")
    : phase === "sending" ? t("ux.face-g6b.call.bringing")
    : phase === "speaking" ? t("ux.face-g6b.call.speaking", { name: speakingMember?.name ?? t("ux.face-g6b.call.member") })
    : workingMember ? t("ux.face-g6b.call.working", { name: workingMember.name }) : t("calls.status.working");

  // GroupCall has no hold/lost concept (no native call audio here): once
  // open it is simply "live" for the strip ChatView/GroupView render
  // (CallControls.tsx's CallBarStrip) whenever it isn't on screen.
  useEffect(() => {
    const bar: CallStripState = { label: status, targetId: group.id, threadId: threadRef.current, name: group.name, status: "live", kind: "group" };
    publishCallBarState(bar);
  }, [group.id, group.name, status]);
  useEffect(() => () => publishCallBarState(null), []);

  // Where the full screen portals to (src/lib/call-slot.ts), so it covers
  // exactly the room column, never the sidebar or side panels
  // (callbar-review.md I3).
  const slot = useCallSlot();
  // The mood takes the colour of whoever is talking, else the one working,
  // else the first member (CallAura.tsx).
  const auraPhase = auraPhaseFor({ phase });
  const moodAura = useAvatarAura(speakingMember ?? workingMember ?? members[0] ?? { color: "orange" });
  // No keyboard hints on a phone (use-keyboard-hints.ts).
  const keyboardHints = useKeyboardHints();

  // Fixed, not in any layout: for the rare case where no room column is
  // mounted at all (callbar-rereview.md N2, N4 — see CallView.tsx's
  // identical fallback for the full scenario list).
  const fallbackBar = (
    <div
      data-testid="call-bar"
      className="fixed inset-x-3 bottom-[calc(0.75rem+env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-md items-center gap-2.5 rounded-2xl border border-hairline/50 bg-panel px-3 py-2.5 shadow-2xl md:left-4 md:right-auto"
    >
      <CallBarContent name={group.name} status="live" onReturn={() => onExpand?.()} onHangUp={() => endCall(group.id)} />
    </div>
  );

  if (effectiveCollapsed) return slot ? null : fallbackBar;

  // pointer-events-auto: the slot it portals into (GroupView's own
  // call-slot div) is pointer-events-none so an EMPTY slot never blocks the
  // room underneath, and pointer-events is inherited — without this the
  // whole call screen would silently stop taking clicks.
  const fullScreen = (
    <div className="pointer-events-auto absolute inset-0 isolate z-30 flex flex-col items-center justify-center gap-6 bg-app/95 px-8 backdrop-blur-sm">
      <CallMood phase={auraPhase} color={moodAura.mood} signals={signals} />
      <CallColumn name={group.name} status={status} waiting={phase === "working" || phase === "sending"}
        faces={<>
          {textReply && <div role="status" className="max-h-32 w-full max-w-[620px] overflow-y-auto break-words text-center text-[15px] text-ink">{textReply}</div>}
          <CallEngineLimits messages={messages} room />
          <div className="max-w-full overflow-x-auto px-4 py-3">
            <div className="flex min-w-max items-start justify-center gap-3">
              {members.map((member) => {
                const focused = member.id === focusId;
                const state = speakingMember?.id === member.id ? "sending"
                  : workingMember?.id === member.id ? "working"
                  : phase === "listening" ? "listening" : normalizeState(member.mascotExpression) ?? "happy";
                return (
                  <div key={member.id} className="flex w-12 flex-col items-center gap-2">
                    <MemberCallAvatar member={member} state={state} phase={auraPhase} size={48}
                      focused={focused} working={workingMember?.id === member.id} signals={signals} />
                    <span className={cn("w-full truncate text-[12.5px]/[18px]", !focused && "text-ink-secondary")} title={member.name}>{member.name}</span>
                  </div>
                );
              })}
            </div>
          </div>
        </>}
        caption={
          <div className="h-[9.5rem] w-full max-w-[520px] overflow-y-auto text-[16px]/6 max-[520px]:text-[14px]/5 [&_[data-read-along=queued]]:text-ink-secondary">
            {phase === "listening" ? (
              <>
                <p className="mb-0.5 text-[12px]/4 font-semibold text-ink-secondary">{t("nav.you")}</p>
                {heard || <span className="text-ink-secondary">{pushToTalk ? t("ux.face-g6b.call.release") : t("ux.face-g6b.call.channel")}</span>}
              </>
            ) : phase === "speaking" && speech.caption ? (
              <>
                <p className="mb-0.5 text-[12px]/4 font-semibold text-ink-secondary">{speakingMember?.name ?? group.name}</p>
                <ReadAlong spoken={speech.spoken} current={speech.caption} queued={speech.queued} progress={readAlongProgress} />
              </>
            ) : phase !== "speaking" && workingMember && <span className="text-ink-secondary">{t("ux.face-g6b.call.turn")}</span>}
          </div>
        }
        note={note} retry={listen} error={speech.error}
        controls={speaker.isSpeaking() && <Button onClick={interruptSpeech}>{t("ux.face-g6b.call.interrupt")}</Button>}
        onHangUp={() => endCall(group.id)}
        hint={keyboardHints && t("ux.face-g6b.call.groupHint")}
      />
    </div>
  );

  // The full screen wants to show but no room column is mounted — see
  // CallView.tsx's identical fallback for when this can happen.
  if (!slot) return fallbackBar;

  return createPortal(fullScreen, slot);
}
