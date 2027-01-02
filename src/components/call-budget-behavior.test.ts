// Execute the views and their effects with a deterministic hook scheduler and
// isolated audio/bridge fixtures. No DOM layout or provider calls are involved.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { launchVerificationServer } from "../../scripts/control-murage.ts";
const h = vi.hoisted(() => ({ slots: [] as any[], cursor: 0, effects: [] as (() => void)[], dirty: false, state: {} as any, dispatch: vi.fn(), speak: vi.fn(), fetchClip: vi.fn(), close: vi.fn(), start: vi.fn(async () => {}), transcript: null as any, micEnd: null as any, micError: null as any, native: false, player: {} as any, playCallReply: vi.fn(), sockets: [] as any[], hostTurn: vi.fn(async (..._args: any[]) => {}), streamBudget: true }));
vi.mock("react", async original => {
  const real = await original<any>();
  const memo = (factory: () => any, deps?: any[]) => {
    const i = h.cursor++;
    const old = h.slots[i];
    if (!old || !deps || deps.some((d, n) => !Object.is(d, old.deps?.[n]))) h.slots[i] = { value: factory(), deps };
    return h.slots[i].value;
  };
  const state = (initial: any) => {
    const i = h.cursor++;
    if (!h.slots[i]) h.slots[i] = { value: typeof initial === "function" ? initial() : initial };
    return [h.slots[i].value, (next: any) => { const value = typeof next === "function" ? next(h.slots[i].value) : next; if (!Object.is(value, h.slots[i].value)) { h.slots[i].value = value; h.dirty = true; } }];
  };
  return { ...real, useState: state, useReducer: (f: any, initial: any) => { const [v, set] = state(initial); return [v, (a: any) => set((s: any) => f(s, a))]; }, useRef: (v: any) => memo(() => ({ current: v }), []), useCallback: (f: any, d: any[]) => memo(() => f, d), useMemo: memo,
    useEffect: (f: any, deps: any[]) => { const i = h.cursor++; const old = h.slots[i]; if (!old || !deps || deps.some((d, n) => !Object.is(d, old.deps?.[n]))) { h.slots[i] = { deps, cleanup: old?.cleanup }; h.effects.push(() => { old?.cleanup?.(); h.slots[i].cleanup = f(); }); } },
  };
});
vi.mock("@/state/store", () => ({ useStore: () => ({ state: h.state, dispatch: h.dispatch }), useStreaming: () => ({ streaming: {} }), visibleMessages: (b: any) => b.messages, olderOpenCards: (_b: any, m: any) => m }));
vi.mock("@/lib/call-slot", () => ({ useCallSlot: vi.fn(() => null) }));
vi.mock("@/lib/voice-host", async original => ({ ...(await original<any>()), hostTurn: (botId: string, input: unknown, onEvent: unknown, signal?: AbortSignal) => h.hostTurn(botId, input, onEvent, signal), warmHost: vi.fn(async () => {}) }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { dictation: { available: true }, capture: { available: true } } }) }));
vi.mock("@/lib/tts/useSpeech", () => ({ useSpeech: () => ({ status: "idle" }) }));
vi.mock("@/lib/push-to-talk", () => ({ usePushToTalk: () => ({}) }));
vi.mock("@/lib/plain-approval", () => ({ usePlainApprovalSettled: () => true, holdForPlainWords: () => false }));
vi.mock("@/lib/use-keyboard-hints", () => ({ useKeyboardHints: () => false }));
vi.mock("@/lib/tts", () => ({ onClipElement: () => () => {}, speaker: { onStart: () => () => {}, stream: (o: any) => { queueMicrotask(() => { if (h.streamBudget) o.onBudget?.(); }); return { push: vi.fn(), end: vi.fn(), done: Promise.resolve(false), heard: () => [], playingAt: () => null, firstClip: () => null, player: () => null }; }, speak: h.speak, playCallReply: h.playCallReply, fetchClip: h.fetchClip, stop: vi.fn(), resetBudgetHold: vi.fn(), isSpeaking: () => false, state: { status: "idle" }, setPlayer: vi.fn(), useOutput: vi.fn(), onChange: () => () => {} } }));
vi.mock("@/lib/call-audio", () => {
  const mic = { kind: "apple", duplex: true, start: h.start, stop: vi.fn(async () => {}), close: h.close, open: async () => {}, onLine: (f: any) => { h.transcript = f; return () => {}; }, onEnd: (f: any) => { h.micEnd = f; return () => {}; }, onError: (f: any) => { h.micError = f; return () => {}; }, onVoice: () => () => {}, onLevel: () => () => {}, speechWithin: () => true, speechShare: () => 1 };
  return { micFor: () => mic, offerResumeWhenHeld: () => () => {}, CallAudio: class { path = h.native ? "native" : "web"; source = h.native ? { onEvent: () => () => {} } : null; player = () => h.player; pulse = vi.fn(); chosen = async () => this.path; setMuted = vi.fn(); mic = mic; open = async () => ({ kind: "web" }); close = h.close; } };
});
import { Call as CallView } from "./CallView";
import { useCallSlot } from "@/lib/call-slot";
import { GroupCall as GroupCallView } from "./GroupCallView";
import { callBudgetEnded, currentCall, endCall, startCall } from "@/lib/call";
let render: () => unknown;
async function flush() {
  for (let i = 0; i < 12; i++) {
    h.cursor = 0; h.dirty = false; render();
    const effects = h.effects.splice(0); effects.forEach(f => f());
    for (let j = 0; j < 10; j++) await Promise.resolve();
    if (!h.dirty) break;
  }
}
function stubPage() {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn(), muragebox: { speechStart: h.start, speechStop: h.close, onSpeechTranscript: (f: any) => { h.transcript = f; return () => {}; }, onSpeechEnd: () => () => {}, onSpeechError: (f: any) => { h.micError = f; return () => {}; } } });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url === "/api/calls/sessions" ? { callId: "fixture-session" } : {}))));
  vi.stubGlobal("location", { protocol: "http:", host: "fixture.invalid" });
  h.sockets = [];
  vi.stubGlobal("WebSocket", class { readyState = 0; onmessage: ((event: { data: string }) => void) | null = null; constructor() { h.sockets.push(this); } close() { this.readyState = 3; } send() {} });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn(), removeEventListener: vi.fn() });
}
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); h.close.mockReset(); h.slots = []; h.effects = []; h.cursor = 0; h.native = false;
  stubPage();
  h.state = { config: { tts: {} }, routines: [], bots: [], groups: [] };
  h.speak.mockImplementation(async () => {}); h.fetchClip.mockImplementation(async () => new Blob(["cue"]));
  // Since D24 B.2 a bot answer is heard through the server-issued reply (call.speech.ready, then /api/tts/call/reply);
  // a budget refusal there reaches the view as onBudget (speaker.playCallReply on a voice_budget_reached frame).
  h.playCallReply.mockImplementation(async (_identity: unknown, options: any) => { options?.onBudget?.(); return false; });
  h.streamBudget = true; h.hostTurn.mockImplementation(async () => {});
});
afterEach(() => { h.slots.forEach(s => s?.cleanup?.()); endCall(); vi.useRealTimers(); vi.unstubAllGlobals(); });
for (const group of [false, true]) for (const source of ["engine", "speech"]) it(`${group ? "group" : "bot"} ${source} budget ends immediately even when closing speech stalls`, async () => {
  const bot: any = { id: "b", name: "Bot", threadId: "t", messages: [], tasks: [], busy: false };
  const room: any = { id: "g", name: "Room", threadId: "t", messages: [], members: ["b"] };
  h.state.bots = [bot]; h.state.groups = [room];
  const target = group ? room : bot;
  startCall(target.id);
  render = () => group ? GroupCallView({ group: room, members: [bot], collapsed: true }) : CallView({ bot, collapsed: true });
  await flush();
  let finishClosing!: () => void;
  h.speak.mockImplementation((_text: string, options: any) => {
    if (options.call) options.onBudget?.();
    return options.budgetClosing ? new Promise<void>(resolve => { finishClosing = resolve; }) : Promise.resolve();
  });
  const startsBeforeBudget = h.start.mock.calls.length;
  if (!group) h.close.mockImplementationOnce(() => h.micEnd?.({ code: 0 }));
  target.messages = [{ id: "budget", role: "bot", kind: "activity", text: "refusal", at: Date.now(), tool: { ok: false, providerError: { fluxBudget: true, provider: "flux-router" } } }];
  if (source === "speech") target.messages = [{ id: "answer", role: "bot", kind: "text", text: "Hello from the bot.", at: Date.now(), from: { id: "b", name: "Bot" } }];
  await flush();
  if (source === "speech") {
    // the server announces the settled answer on the call's live socket, as production does
    const socket = h.sockets.at(-1);
    expect(socket?.onmessage).toBeTypeOf("function");
    socket.onmessage({ data: JSON.stringify({ type: "call.speech.ready", callId: "fixture-session", threadId: "t", botId: "b", messageId: "answer", replyId: "fixture-reply", bootId: "fixture-boot" }) });
    await flush();
    const [identity, played] = h.playCallReply.mock.calls.at(-1) ?? [];
    expect(identity).toMatchObject({ replyId: "fixture-reply", threadId: "t" });
    expect(played).toMatchObject({ call: true, onBudget: expect.any(Function) });
  }
  await vi.advanceTimersByTimeAsync(2000);
  await flush();
  expect(currentCall()).toBeNull();
  expect(callBudgetEnded()).toBe(target.id);
  expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: group ? "interruptGroup" : "interrupt", threadId: "t" }));
  expect(h.close).toHaveBeenCalled();
  if (!group) expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/fixture-session/end"))).toHaveLength(1);
  expect(h.start).toHaveBeenCalledTimes(startsBeforeBudget);
  expect(h.speak).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ budgetClosing: true }));
  const starts = h.start.mock.calls.length;
  await flush();
  expect(h.start).toHaveBeenCalledTimes(starts);
  endCall(target.id); // Hanging up again must retain the reason.
  expect(callBudgetEnded()).toBe(target.id);
  startCall(target.id); // An independent call can even have the same target.
  finishClosing();
  await flush();
  expect(currentCall()).toBe(target.id);
  expect(callBudgetEnded()).toBeNull();
});

it("a 1:1 host turn's server audio ends the call on budget without reopening the mic", async () => {
  const bot: any = { id: "host-b", name: "Bot", threadId: "t", messages: [], tasks: [], busy: false };
  h.state.config.tts.routes = { host: "flux" };
  h.streamBudget = false; // only the host turn's own audio may report the budget here
  h.hostTurn.mockImplementation(async (_botId: string, input: any, onEvent: (event: any) => void) => {
    onEvent({ type: "audio", callSessionId: "fixture-session", threadId: input.threadId, replyId: "host-reply" });
  });
  startCall(bot.id);
  render = () => CallView({ bot, collapsed: true });
  await flush();
  expect(h.transcript).toBeTypeOf("function");
  const starts = h.start.mock.calls.length;
  h.transcript({ text: "What is the weather in Paris today?", partial: false, endedAt: Date.now() });
  await flush();
  await vi.advanceTimersByTimeAsync(3000);
  await flush();
  expect(h.hostTurn).toHaveBeenCalled();
  const [identity, played] = h.playCallReply.mock.calls.at(-1) ?? [];
  expect(identity).toMatchObject({ replyId: "host-reply", threadId: "t" });
  expect(played).toMatchObject({ call: true, onBudget: expect.any(Function) });
  expect(currentCall()).toBeNull();
  expect(callBudgetEnded()).toBe(bot.id);
  expect(h.start).toHaveBeenCalledTimes(starts);
});

it("cue prewarming ends its call on budget and aborts when the view unmounts", async () => {
  const bot: any = { id: "prewarm-b", name: "Bot", threadId: "t", messages: [], tasks: [], busy: false };
  h.state.config.tts.routes = { host: "flux" };
  let options: any;
  h.fetchClip.mockImplementation((_text: string, o: any) => { options = o; return new Promise(() => {}); });
  startCall(bot.id);
  render = () => CallView({ bot, collapsed: true });
  await flush();
  expect(h.fetchClip).toHaveBeenCalledTimes(1);
  expect(options.signal.aborted).toBe(false);
  expect(currentCall()).toBe(bot.id);
  options.onBudget();
  expect(currentCall()).toBeNull();
  expect(callBudgetEnded()).toBe(bot.id);
  expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "interrupt" }));
  h.slots.forEach(s => { s?.cleanup?.(); if (s) s.cleanup = undefined; });
  expect(options.signal.aborted).toBe(true);
  startCall("owner-key-b");
  options.onBudget();
  expect(currentCall()).toBe("owner-key-b");
  expect(callBudgetEnded()).toBeNull();
  expect(h.fetchClip).toHaveBeenCalledTimes(1);
});

it.each(["fetch", "playback"])("native budget closing survives unmount and stops stalled %s at the five second deadline without reopening the mic", async stalled => {
  const { Speaker, HtmlAudioPlayer } = await vi.importActual<typeof import("@/lib/tts")>("@/lib/tts");
  const { speaker: viewSpeaker } = await import("@/lib/tts");
  const real = new Speaker();
  const play = vi.spyOn(HtmlAudioPlayer.prototype, "play").mockImplementation(() => new Promise(() => {}));
  const teardown = vi.spyOn(HtmlAudioPlayer.prototype, "teardown");
  h.native = true;
  h.player = { teardown: vi.fn(), stop: vi.fn(), render: vi.fn(), play: vi.fn(), pause: vi.fn(), resume: vi.fn() };
  const stop = vi.mocked(viewSpeaker.stop).mockImplementation(() => real.stop());
  const output = vi.mocked(viewSpeaker.useOutput).mockImplementation(player => real.useOutput(player));
  h.speak.mockImplementation((text, options) => {
    if (options.budgetClosing) {
      expect(currentCall()).toBeNull();
      expect(callBudgetEnded()).toBe("native-b");
    }
    return real.speak(text, options);
  });
  let signal: AbortSignal | undefined;
  const bot: any = { id: "native-b", name: "Bot", threadId: "t", messages: [], tasks: [], busy: false };
  startCall(bot.id);
  render = () => CallView({ bot, collapsed: true });
  try {
    await flush();
    expect(output).toHaveBeenCalledWith(h.player);
    const starts = h.start.mock.calls.length;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url) === "/api/tts/speak") {
        signal = init?.signal as AbortSignal;
        if (stalled === "fetch") return new Promise(() => {});
        return new Response(new Blob(["fixture audio"], { type: "audio/mpeg" }));
      }
      return new Response("{}");
    });
    bot.messages = [{ id: "budget", role: "bot", kind: "activity", text: "refusal", at: Date.now(), tool: { ok: false, providerError: { fluxBudget: true, provider: "flux-router" } } }];
    await flush();
    expect(signal).toBeDefined();
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    if (stalled === "playback") expect(play).toHaveBeenCalledTimes(1);
    expect(h.player.play).not.toHaveBeenCalled();
    const stops = teardown.mock.calls.length;
    h.slots.forEach(s => { s?.cleanup?.(); if (s) s.cleanup = undefined; });
    expect(teardown).toHaveBeenCalledTimes(stops);
    expect(signal!.aborted).toBe(false);
    expect(output).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(4999);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal!.aborted).toBe(true);
    expect(real.state.status).toBe("idle");
    expect(teardown).toHaveBeenCalledTimes(stops + 1);
    expect(h.start).toHaveBeenCalledTimes(starts);
    expect(callBudgetEnded()).toBe(bot.id);
  } finally {
    real.stop(); stop.mockReset(); output.mockReset(); play.mockRestore(); teardown.mockRestore();
  }
});

it("ends a direct call with a connection error on unknown stream admission", async () => {
  h.streamBudget = false;
  const bot: any = { id: "fixture-bot", name: "Bot", threadId: "t", messages: [], tasks: [], busy: false };
  startCall(bot.id);
  render = () => CallView({ bot, collapsed: true });
  await flush();
  const starts = h.start.mock.calls.length;
  h.micEnd({ code: 1, reason: "call_admission_unknown" });
  expect(currentCall()).toBeNull();
  expect(callBudgetEnded()).toBeNull();
  expect(h.close).toHaveBeenCalled();
  expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "interrupt" }));
  expect(h.dispatch).toHaveBeenCalledWith({ type: "error", message: "Flux is temporarily unavailable" });
  await flush();
  expect(h.start).toHaveBeenCalledTimes(starts);
  expect(h.speak).not.toHaveBeenCalled();
});

for (const own of [false, true]) it(`a group call ${own ? "waits while its own thread works" : "listens while only another thread of the room works"}`, async () => {
  const bot: any = { id: "b", name: "Bot", threadId: "b1", messages: [], tasks: [], busy: true };
  const room: any = { id: "g", name: "Room", threadId: "t", messages: [], members: ["b"], working: true, busyBotId: null,
    workingThreads: { [own ? "t" : "elsewhere"]: { botId: null, startedAt: null } } };
  h.state.bots = [bot]; h.state.groups = [room];
  startCall(room.id);
  render = () => GroupCallView({ group: room, members: [bot], collapsed: true });
  const starts = h.start.mock.calls.length;
  await flush();
  await vi.advanceTimersByTimeAsync(2000);
  await flush();
  expect(h.start.mock.calls.length > starts).toBe(!own);
});

// q1026-auditui (MAIN r280 item 4): a voice hand-off runs in the chat the call was started in. With another chat open, "cancel" must reach
// the member at work in the call's chat, and nobody else: `busyBotId` and `messages` are the open chat's.
const CANCEL_ROWS: [string, Record<string, unknown>, unknown[]][] = [
  ["the worker, while the other chat is idle", { threadId: "b", busyBotId: null, workingThreads: { a: { botId: "moss", startedAt: 1 } } }, [{ type: "interruptGroup", groupId: "g", threadId: "a", speakerOnly: true, turnStartedAt: 1 }]],
  ["the worker, while another bot speaks in the other chat", { threadId: "b", busyBotId: "wren", workingThreads: { a: { botId: "moss", startedAt: 1 }, b: { botId: "wren", startedAt: 1 } } }, [{ type: "interruptGroup", groupId: "g", threadId: "a", speakerOnly: true, turnStartedAt: 1 }]],
  ["nobody, while another bot speaks in the call's chat and the member speaks in the other", { threadId: "b", busyBotId: "moss", workingThreads: { a: { botId: "wren", startedAt: 1 }, b: { botId: "moss", startedAt: 1 } } }, []],
  ["the worker, with the call's own chat open", { threadId: "a", busyBotId: "moss", workingThreads: { a: { botId: "moss", startedAt: 1 } } }, [{ type: "interruptGroup", groupId: "g", threadId: "a", speakerOnly: true, turnStartedAt: 1 }]],
];
it.each(CANCEL_ROWS)("a voice cancel stops %s", async (_name, live, stops) => {
  const moss: any = { id: "moss", name: "Moss", threadId: "tm", messages: [], tasks: [], busy: false }, wren: any = { ...moss, id: "wren", name: "Wren", threadId: "tw" };
  const room: any = { id: "g", name: "Room", threadId: "a", messages: [], memberIds: ["moss", "wren"], defaultResponder: { kind: "bot", botId: "moss" }, busyBotId: null, workingThreads: {} };
  h.state.config.tts.routes = { host: "flux" };
  h.streamBudget = false;
  h.playCallReply.mockImplementation(async () => true);
  h.state.bots = [moss, wren]; h.state.groups = [room];
  const events: any[] = [{ type: "hand_down", id: "first", request: "draft the seating plan" }, { type: "hand_down", id: "second", request: "draft the menu" }, { type: "cancel" }, null];
  const told: any[] = [];
  h.hostTurn.mockImplementation(async (_botId: any, input: any, onEvent: any) => { told.push(input.handDowns); const event = events.shift(); if (event) onEvent(event); });
  h.dispatch.mockImplementation((action: any) => { if (action.type === "sendGroup") action.onReceipt?.({ queued: false }); });
  startCall(room.id);
  render = () => GroupCallView({ group: room, members: [moss, wren], collapsed: true });
  const say = async (text: string) => {
    await flush();
    h.transcript({ text, partial: false, endedAt: Date.now() });
    for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(1500); await flush(); }
  };
  await flush();
  const sends = () => h.dispatch.mock.calls.map(([action]) => action).filter((action: any) => action.type === "sendGroup");
  await say("Moss, please draft the seating plan for Friday.");
  await say("Moss, please draft the menu for Friday.");
  expect(sends().map((action: any) => action.threadId), "setup: two hand-offs into the call's chat").toEqual(["a", "a"]);
  // both lines are in the call's chat; the second is the one at work, the first is finished
  room.messages = sends().map((action: any, i: number) => ({ id: `line-${i}`, role: "user", kind: "text", text: action.text, sendId: action.sendId, at: i + 1 }));
  await flush();
  Object.assign(room, live, live.threadId === "b" ? { messages: [{ id: "elsewhere", role: "user", kind: "text", text: "Another chat", at: 9 }] } : {});
  await say("Moss, cancel that please.");
  const actions = h.dispatch.mock.calls.map(([action]) => action).filter((action: any) => action.type === "interruptGroup");
  expect(actions).toEqual(stops);
  // what the voice is told next: only the work that was stopped reads cancelled
  await say("Moss, how is it going now?");
  expect(told.at(-1).map((handDown: any) => handDown.state)).toEqual(["accepted", stops.length ? "cancelled" : "accepted"]);
  endCall(room.id);
});

// STOPGEN-1029: "cancel that" means the run that worked when the owner said it. The voice takes a moment to answer: a run that
// began meanwhile goes on, unless it is the work this call asked for.
type Late = [string, { before: number | null; after: number; own?: boolean }, number | undefined];
const LATE: Late[] = [
  ["run A, when run B began before the voice answered", { before: 11, after: 22 }, 11],
  ["run B, when it is said while B works", { before: 22, after: 22 }, 22],
  ["run B, when B is the work this call handed down", { before: 11, after: 22, own: true }, 22],
  ["the run it finds, when none worked as it was said", { before: null, after: 22 }, 22],
];
for (const inRoom of [false, true]) it.each(LATE)(`"cancel that" in a ${inRoom ? "room" : "bot"} call stops %s`, async (_name, { before, after, own }, named) => {
  const moss: any = { id: "moss", name: "Moss", threadId: inRoom ? "tm" : "a", messages: [], tasks: [], busy: false };
  const room: any = { id: "g", name: "Room", threadId: "a", messages: [], memberIds: ["moss"], defaultResponder: { kind: "bot", botId: "moss" }, busyBotId: null, workingThreads: {} };
  const chat = inRoom ? room : moss;
  const work = (startedAt: number | null) => Object.assign(chat, inRoom ? { workingThreads: startedAt ? { a: { botId: "moss", startedAt } } : {} } : { busy: Boolean(startedAt), turnStartedAt: startedAt });
  h.state.config.tts.routes = { host: "flux" };
  h.streamBudget = false;
  h.playCallReply.mockImplementation(async () => true);
  h.state.bots = [moss]; h.state.groups = [room];
  let answer: any[] = [{ type: "hand_down", id: "first", request: "draft the plan" }];
  h.hostTurn.mockImplementation(async (_botId: any, _input: any, onEvent: any) => {
    const event = answer.shift();
    if (event?.type === "cancel") { work(after); await flush(); }
    if (event) onEvent(event);
  });
  h.dispatch.mockImplementation((action: any) => { if (action.type === "sendGroup") action.onReceipt?.({ queued: false }); if (action.type === "send") action.onSent?.(); });
  startCall(chat.id);
  render = () => inRoom ? GroupCallView({ group: room, members: [moss], collapsed: true }) : CallView({ bot: moss, collapsed: true });
  const say = async (text: string) => {
    await flush();
    h.transcript({ text, partial: false, endedAt: Date.now() });
    for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(1500); await flush(); }
  };
  await flush();
  await say("Moss, please draft the plan for Friday.");
  const sent: any = h.dispatch.mock.calls.map(([action]) => action).find((action: any) => action.type === (inRoom ? "sendGroup" : "send"));
  expect(sent?.sendId, "setup: one hand-off from the call").toBeTypeOf("string");
  chat.messages = [{ id: "asked", role: "user", kind: "text", text: sent.text, sendId: sent.sendId, at: 1 },
    ...(own ? [] : [{ id: "typed", role: "user", kind: "text", text: "Water the beans", at: 2 }])];
  work(before);
  answer = [{ type: "cancel" }];
  await say("Moss, cancel that please.");
  const stops = h.dispatch.mock.calls.map(([action]) => action).filter((action: any) => action.type.startsWith("interrupt"));
  expect(stops).toEqual([inRoom ? { type: "interruptGroup", groupId: "g", threadId: "a", speakerOnly: true, turnStartedAt: named }
    : { type: "interrupt", botId: "moss", threadId: "a", queueIds: [], turnStartedAt: named }]);
  endCall(chat.id);
});

it("talking over a member in a room call names the run working in the call's own thread", async () => {
  const moss: any = { id: "moss", name: "Moss", threadId: "tm", messages: [], tasks: [], busy: false };
  const room: any = { id: "g", name: "Room", threadId: "a", messages: [], memberIds: ["moss"], busyBotId: "moss", workingThreads: {} };
  h.state.bots = [moss]; h.state.groups = [room];
  const speaking = vi.spyOn((await import("@/lib/tts")).speaker, "isSpeaking").mockReturnValue(true);
  startCall(room.id);
  render = () => GroupCallView({ group: room, members: [moss], collapsed: false });
  const stops: any[] = [];
  for (const startedAt of [11, 22, null]) {
    room.workingThreads = { a: { botId: "moss", startedAt }, b: { botId: "moss", startedAt: 99 } };
    await flush();
    const keys = vi.mocked(window.addEventListener).mock.calls.filter(([type]) => type === "keydown").at(-1)![1] as (event: unknown) => void;
    keys({ key: " ", code: "Space", repeat: false, target: null, preventDefault: vi.fn(), stopPropagation: vi.fn() });
    stops.push(h.dispatch.mock.calls.map(([action]) => action).filter((action: any) => action.type === "interruptGroup").at(-1));
  }
  expect(stops).toEqual([11, 22, undefined].map(turnStartedAt => ({ type: "interruptGroup", groupId: "g", threadId: "a", speakerOnly: true, turnStartedAt })));
  speaking.mockRestore();
  endCall(room.id);
});

it.each([false, true])("a spent voice budget ends whatever works in the call's chat, so it names no run (room: %s)", async inRoom => {
  const bot: any = { id: "b", name: "Bot", threadId: "t", messages: [], tasks: [], busy: true, turnStartedAt: 11 };
  const room: any = { id: "g", name: "Room", threadId: "t", messages: [], memberIds: ["b"], workingThreads: { t: { botId: "b", startedAt: 11 } } };
  h.state.bots = [bot]; h.state.groups = [room];
  const chat = inRoom ? room : bot;
  startCall(chat.id);
  render = () => inRoom ? GroupCallView({ group: room, members: [bot], collapsed: true }) : CallView({ bot, collapsed: true });
  await flush();
  chat.messages = [{ id: "budget", role: "bot", kind: "activity", text: "refusal", at: Date.now(), tool: { ok: false, providerError: { fluxBudget: true, provider: "flux-router" } } }];
  await flush();
  expect(h.dispatch.mock.calls.map(([action]) => action).filter((action: any) => action.type.startsWith("interrupt"))).toEqual([inRoom
    ? { type: "interruptGroup", groupId: "g", threadId: "t", queueIds: [] } : { type: "interrupt", botId: "b", threadId: "t", queueIds: [] }]);
});

it("a channel shows the refused answer after listening resumes and keeps it in the room", async () => {
  const bot: any = { id: "reader", name: "Reader", threadId: "other", messages: [], tasks: [], busy: false };
  const room: any = { id: "g", name: "Room", threadId: "t", messages: [], memberIds: [bot.id], defaultResponder: { kind: "bot", botId: bot.id }, workingThreads: {} };
  h.state.config.tts.routes = { host: "flux" };
  h.state.bots = [bot]; h.state.groups = [room]; h.streamBudget = false;
  h.hostTurn.mockImplementation(async (_bot, _input, emit) => {
    emit({ type: "sentence", text: "The board is ready." });
    emit({ type: "sentence", text: "Bring a pen." });
    emit({ type: "audio", threadId: "t", callSessionId: "call", replyId: "reply" });
  });
  h.playCallReply.mockImplementation(async (_id, _opts, _signal, heard) => { heard.refused = true; return false; });
  vi.mocked(useCallSlot).mockReturnValue({ nodeType: 1 } as HTMLElement);
  try {
    startCall(room.id);
    let view = "";
    render = () => { view = JSON.stringify(GroupCallView({ group: room, members: [bot] }), ["children", "props", "faces"]); };
    await flush();
    const say = async (text: string) => {
      h.transcript({ text, partial: false, endedAt: Date.now() });
      await vi.advanceTimersByTimeAsync(3000); await flush();
    };
    await say("Reader, is the board ready?");
    expect(h.playCallReply).toHaveBeenCalledOnce();
    expect(view).toContain("Reader: The board is ready. Bring a pen.");
    room.threadId = "elsewhere"; await flush();
    expect(view).not.toContain("Bring a pen.");
    room.threadId = "t"; await flush();
    await say("Reader, what should I bring?");
    expect(h.hostTurn.mock.calls[1][1].history).toContainEqual({ role: "host", text: "The board is ready. Bring a pen." });
  } finally { vi.mocked(useCallSlot).mockReturnValue(null); }
});

it("a collapsed channel plays the ordinary Flux voice after a refused preview", async () => {
  const tts = await import("../../server/tts/index.ts");
  const { voicedText } = await import("../../server/tts/speech-source.ts");
  const { FLUX_VOICE_MOVES } = await import("../../server/tts/flux-speech.ts");
  const move = FLUX_VOICE_MOVES.find(row => row.to === "ara")!;
  const original = move.proven;
  const bot: any = { id: "reader", name: "Reader", threadId: "other", messages: [], tasks: [], busy: false, voice: "marin" };
  const room: any = { id: "g", name: "Room", threadId: "t", messages: [], memberIds: [bot.id], defaultResponder: { kind: "bot", botId: bot.id }, workingThreads: {} };
  h.state.config.tts = { provider: "flux", routes: { host: "flux" } };
  h.state.bots = [bot]; h.state.groups = [room]; h.streamBudget = false;
  const speech: string[][] = [], played: number[] = [];
  const previous = fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url !== "https://voice.invalid/audio/speech") return previous(url, init);
    const { input, model, voice } = JSON.parse(String(init.body));
    speech.push([input, model, voice]);
    if (model === "flux-voice-speak-grok") return Response.json({ error: "model_not_allowed" }, { status: 403 });
    return new Response(Uint8Array.of(7), { headers: { "content-type": "audio/mpeg" } });
  });
  const describe = () => ({ host: null, lookup: null, speech: null, transcribe: null });
  tts.useVoiceRoutes({ describe, speech: () => [{ via: "flux", baseUrl: "https://voice.invalid", model: "flux-voice-speak", key: "fixture", label: "fixture" }] });
  try {
    move.proven = true;
    await tts.speak(h.state.config, "Preview.", "eve", undefined, "flux", { preview: true }).catch(() => {});
    const answer = "The board is ready.";
    h.hostTurn.mockImplementation(async (_bot, _input, emit) => {
      emit({ type: "sentence", text: answer });
      emit({ type: "audio", threadId: "t", callSessionId: "call", replyId: "reply" });
    });
    h.playCallReply.mockImplementation(async (_id, _opts, signal) => {
      const clip = await tts.speakCallClip(h.state.config, voicedText(answer), bot.voice, "flux", signal).catch(() => null);
      if (!clip) return false;
      played.push(...("stream" in clip ? new Uint8Array(await new Response(clip.stream).arrayBuffer()) : clip.bytes));
      return true;
    });
    startCall(room.id);
    render = () => GroupCallView({ group: room, members: [bot], collapsed: true });
    await flush();
    h.transcript({ text: "Reader, is the board ready?", partial: false, endedAt: Date.now() });
    await vi.advanceTimersByTimeAsync(3000); await flush();
    expect(h.playCallReply).toHaveBeenCalledOnce();
    expect(played).toEqual([7]);
    expect(speech).toEqual([["Preview.", "flux-voice-speak-grok", "eve"], [answer, "flux-voice-speak", "marin"]]);
  } finally { move.proven = original; tts.useVoiceRoutes({ describe, speech: () => [] }); }
});
it.each(["voice cancel", "unknown admission"])("a call's %s keeps what waits in the chat from running", async how => {
  const bot: any = { id: "b", name: "Bot", threadId: "t", messages: [], tasks: [], busy: false };
  h.state.config.tts.routes = { host: "flux" };
  h.streamBudget = false;
  h.playCallReply.mockImplementation(async () => true);
  h.state.bots = [bot];
  const events: any[] = [{ type: "cancel" }];
  h.hostTurn.mockImplementation(async (_botId: any, _input: any, onEvent: any) => { const event = events.shift(); if (event) onEvent(event); });
  startCall(bot.id);
  render = () => CallView({ bot, collapsed: true });
  await flush();
  if (how === "voice cancel") {
    h.transcript({ text: "Please cancel that work now.", partial: false, endedAt: Date.now() });
    for (let i = 0; i < 4; i++) { await vi.advanceTimersByTimeAsync(1500); await flush(); }
  } else h.micEnd({ code: 1, reason: "call_admission_unknown" });
  expect(h.dispatch.mock.calls.map(([action]) => action).filter((action: any) => action.type === "interrupt")).toEqual([{ type: "interrupt", botId: "b", threadId: "t", queueIds: [] }]);
  endCall(bot.id);
});

it("a spent voice budget in a room call starts nothing the owner had asked another member", async () => {
  vi.unstubAllGlobals(); vi.useRealTimers();
  const { fetch } = globalThis;
  const server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.reader={driver:'piAgent',displayName:'Reader',config:{cli:${JSON.stringify(fileURLToPath(new URL("../../server/testing/fake-pi-cli.ts", import.meta.url)))},fullAuto:true},environment:{FAKE_PI_MODE:'hold'}};
    fs.writeFileSync(file,JSON.stringify(cfg));` });
  try {
    const { secret } = await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
    const api = async (method: string, path: string, body?: unknown) => (await fetch(server.info.url + path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: body === undefined ? undefined : JSON.stringify(body) })).json() as Promise<any>;
    const bots: any[] = [];
    for (const name of ["Moss", "Wren"]) {
      const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "reader", model: "ollama-cloud/glm-5.2" } });
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      bots.push(bot);
    }
    const { group } = await api("POST", "/api/groups", { name: "Garden", memberIds: bots.map(bot => bot.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0].id } } });
    const roster = () => api("GET", "/api/bots?messages=0");
    const speaker = async () => (await roster()).groups.find((item: any) => item.id === group.id).busyBotId;
    await api("POST", `/api/groups/${group.id}/messages`, { text: "Read the garden plan" });
    await vi.waitFor(async () => expect(await speaker()).toBe(bots[0].id), { timeout: 15000, interval: 100 });
    const text = "Read the second plan";
    expect((await api("POST", `/api/groups/${group.id}/messages`, { text, responderId: bots[1].id, sendId: "second-room-question" })).queued).toBe(true);

    stubPage();
    const stops: Promise<any>[] = [];
    h.dispatch.mockImplementation((action: any) => {
      if (action.type === "interruptGroup") stops.push(api("POST", `/api/groups/${action.groupId}/interrupt`, { threadId: action.threadId, queueIds: action.queueIds, turnStartedAt: action.turnStartedAt, speakerOnly: action.speakerOnly }));
    });
    const members: any[] = bots.map(bot => ({ ...bot, messages: [], tasks: [] })), room: any = { ...group, messages: [], members: bots.map(bot => bot.id) };
    h.state.bots = members; h.state.groups = [room];
    startCall(room.id);
    render = () => GroupCallView({ group: room, members, collapsed: true });
    await flush();
    room.messages = [{ id: "budget", role: "bot", kind: "activity", text: "refusal", at: Date.now(), tool: { ok: false, providerError: { fluxBudget: true, provider: "flux-router" } } }];
    await flush();
    expect(callBudgetEnded()).toBe(room.id);
    expect(await Promise.all(stops)).toEqual([expect.objectContaining({ ok: true })]);
    const seen = new Set<string | null>();
    for (let i = 0; i < 15; i++) { await new Promise(resolve => setTimeout(resolve, 200)); seen.add(await speaker()); }
    const chips = ((await roster()).pendingSends?.[group.threadId] ?? []).map((row: any) => [row.text, row.state]);
    expect({ started: seen.has(bots[1].id), chips }).toEqual({ started: false, chips: [[text, "refused"]] });
  } finally { h.dispatch.mockReset(); vi.stubGlobal("fetch", fetch); await server.close(); }
}, 60000);
