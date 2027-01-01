// WHEN a spoken answer counts. Both real call screens run here with their
// effects, on the real microphones (Flux and Apple of call-mic.ts on a bot
// call, Apple in a room). Only the sound itself, the
// speech model, the network and the bot's voice are stand-ins.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  slots: [] as any[], cursor: 0, effects: [] as (() => void)[], dirty: false, state: {} as any, dispatch: vi.fn(), mic: null as any, onFrame: null as any,
  /** The bridge: what the Mac helper would send. */
  line: null as any, end: null as any,
  /** Every sentence the bot began, and the one now playing. */
  said: [] as string[], started: new Set<(text?: string) => void>(), host: null as any, handed: 0, native: false, callAudio: null as any, playing: null as null | ((full: boolean) => void),
}));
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
vi.mock("@/lib/call-slot", () => ({ useCallSlot: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { dictation: { available: true }, capture: { available: true } } }) }));
vi.mock("@/lib/tts/useSpeech", () => ({ useSpeech: () => ({ status: "idle" }) }));
vi.mock("@/lib/push-to-talk", () => ({ usePushToTalk: () => false }));
vi.mock("@/lib/voice-host", async original => ({ ...(await original<any>()), warmHost: async () => {}, hostTurn: async (_botId: string, _input: unknown, onEvent: (event: any) => void) => {
  if (h.host) return h.host(onEvent);
  onEvent({ type: "hand_down", id: `h${h.handed += 1}`, request: "Send the draft" });
  onEvent({ type: "done" });
} }));
vi.mock("@/lib/plain-approval", async original => ({ ...(await original<any>()), usePlainApprovalSettled: () => true, holdForPlainWords: () => false }));
vi.mock("@/lib/use-keyboard-hints", () => ({ useKeyboardHints: () => false }));
// speech is what is clearly loud (the real model needs a WASM runtime)
vi.mock("@/lib/silero-vad", () => ({ SileroVad: { load: async () => ({ push: async (frame: Float32Array) => (Math.abs(frame[0]) > 0.1 ? 0.95 : 0), reset: () => {} }) } }));
vi.mock("@/lib/tts", () => {
  const settle = (full: boolean) => { const done = h.playing; h.playing = null; done?.(full); };
  // like the real one (tts/index.test.ts "says when speech starts"), each kind of speech reports its start
  const play = (text?: string) => { settle(false); h.started.forEach(f => f(text)); h.said.push(text ?? "a bot's own audio"); return new Promise<boolean>(resolve => { h.playing = resolve; }); };
  return { onClipElement: () => () => {}, speaker: {
    speak: (text: string) => play(text), playCallReply: () => play(), onStart: (f: any) => { h.started.add(f); return () => h.started.delete(f); },
    stream: () => ({ push: () => {}, end: () => {}, done: Promise.resolve(true), heard: () => [], playingAt: () => null, firstClip: () => null, player: () => null }),
    fetchClip: async () => new Blob(["cue"]), stop: () => settle(false), cut: () => { settle(false); return 0; }, pause: () => h.playing !== null, resume: () => {}, isSpeaking: () => h.playing !== null,
    state: { status: "idle" }, setPlayer: () => {}, useOutput: () => {}, resetBudgetHold: () => {}, onChange: () => () => {},
  } };
});
vi.mock("@/lib/call-audio", () => ({
  micFor: () => h.mic, offerResumeWhenHeld: () => () => {},
  CallAudio: class { path = h.native ? "native" : "web"; source = h.native ? { onEvent: (f: any) => { h.callAudio = f; return () => {}; } } : null; player = () => null; mic: any; constructor(options: any) { this.mic = options.web; } pulse() {} chosen = async () => "web"; setMuted() {} open() { return this.mic.open(); } close() {} },
}));
import { createCallMic } from "@/lib/call-mic";
import { endCall, startCall } from "@/lib/call";
import { loadPlainApproval } from "@/lib/plain-approval";
import { handDownStatus } from "../../server/voice/hand-downs";
import { Call as CallView } from "./CallView";
import { GroupCall as GroupCallView } from "./GroupCallView";

type Screen = "bot" | "bot, streamed words" | "group";
const T0 = new Date("2026-01-01T10:00:00Z");
const web = (requestId: string) => ({ id: `m-${requestId}`, role: "bot", kind: "options", at: Date.now(), from: { botId: "b", name: "Ada" }, card: { title: "Approval", subtitle: "web search", options: ["Allow", "Deny"], tool: "WebSearch", requestId } });
const question = (requestId: string) => ({ ...web(requestId), id: `m-${requestId}`, card: { title: "Question", subtitle: "Which town?", options: [], kind: "question", requestId } });
const routine = (requestId: string, name: string) => ({ ...web(requestId), card: { ...web(requestId).card, title: `Create routine “${name}”?`, routineRequest: { action: "create" } } });
const computer = (requestId: string) => ({ ...web(requestId), card: { ...web(requestId).card, tool: "local_computer_consent", approvalScope: "local-computer" } });

let render: () => unknown;
let target: any;
let words: { text: string; delay: number };
let refuse = false;
/** The page is still asking for the microphone. */
let answering: Promise<void> | null = null;

async function flush() {
  for (let i = 0; i < 15; i++) {
    h.cursor = 0; h.dirty = false; render();
    h.effects.splice(0).forEach(f => f());
    await vi.advanceTimersByTimeAsync(0);
    if (!h.dirty) break;
  }
}
/** Time passes, with sound (or silence) at the microphone all the while. */
async function pass(ms: number, sound = 0) {
  for (let t = 0; t < ms; t += 64) {
    h.onFrame?.(new Float32Array(1024).fill(sound));
    await vi.advanceTimersByTimeAsync(64);
  }
  await flush();
}
const show = async (...cards: unknown[]) => { target.messages = cards; await flush(); };
const answered = (id: string) => { const card = target.messages.find((m: any) => m.card?.requestId === id); card.card = { ...card.card, answered: "Allow" }; target.messages = [...target.messages]; return flush(); };
/** The sentence now playing plays to its end. */
const finish = async () => { expect(h.playing, "a sentence is playing").not.toBeNull(); const done = h.playing!; h.playing = null; done(true); await flush(); };
const decided = () => h.dispatch.mock.calls.map(([a]) => a).filter(a => a.type === "decideRequest").map(a => `${a.requestId} ${a.behavior}`);

const bo = { id: "b2", name: "Bo", threadId: "t", messages: [], tasks: [], busy: false };
async function open(screen: Screen, others: unknown[] = []) {
  const bot: any = { id: "b", name: "Ada", threadId: "t", messages: [], tasks: [], busy: true };
  const room: any = { id: "g", name: "Room", threadId: "t", messages: [], members: ["b", ...others.map((o: any) => o.id)], defaultResponder: { kind: "mentions" } };
  h.state.bots = [bot, ...others]; h.state.groups = [room];
  target = screen === "group" ? room : bot;
  const source = { opened: false, open: async (onFrame: any) => { await answering; if (refuse) throw new Error("refused"); source.opened = true; h.onFrame = onFrame; }, close: () => { source.opened = false; } };
  h.mic = createCallMic(screen === "bot" ? "flux" : "apple", { source });
  startCall(target.id);
  render = () => screen === "group" ? GroupCallView({ group: room, members: [bot, ...others] as any[], collapsed: true }) : CallView({ bot, collapsed: true });
  await flush();
  if (source.opened) await vi.waitFor(() => expect(h.mic.speechWithin(1)).not.toBeNull());
  bot.busy = false; await flush();
  await pass(320);
}
const partial = async (text: string) => { h.line({ text, partial: true }); await flush(); };
const final = async (text: string) => { h.line({ text, partial: false }); await flush(); h.end({ code: 0, reason: "completed" }); await flush(); };
/** The owner says `text`, and it is transcribed `delay` ms after they stopped. `meanwhile` happens right after they stopped. */
async function say(screen: Screen, text: string, delay: number, meanwhile?: () => Promise<unknown>) {
  if (screen === "bot") words = { text, delay: Math.max(0, delay - 900) }; // the recording ends about 0.9 s after the voice
  await pass(384, 0.3);
  if (screen !== "bot") await partial(text);
  await meanwhile?.();
  await pass(delay);
  if (screen === "bot") await pass(320);
  else await final(text);
}

beforeAll(() => loadPlainApproval());
beforeEach(() => {
  vi.useFakeTimers({ now: T0 }); vi.clearAllMocks();
  Object.assign(h, { slots: [], effects: [], cursor: 0, said: [], host: null, handed: 0, native: false, callAudio: null, playing: null, mic: null, onFrame: null, line: null, end: null });
  words = { text: "", delay: 0 };
  refuse = false;
  answering = null;
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, muragebox: {
    speechStart: async () => {}, speechStop: async () => {}, speechFeed: () => {},
    onSpeechTranscript: (f: any) => { h.line = f; return () => {}; }, onSpeechEnd: (f: any) => { h.end = f; return () => {}; },
  } });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url !== "/api/voice/transcribe") return new Response(JSON.stringify(url === "/api/calls/sessions" ? { callId: "fixture-session" } : {}));
    const { text, delay } = words;
    await new Promise(resolve => setTimeout(resolve, delay));
    return new Response(JSON.stringify({ text }));
  }));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => {} } });
  vi.stubGlobal("location", { protocol: "http:", host: "fixture.invalid" });
  vi.stubGlobal("WebSocket", class { readyState = 0; close() {} send() {} });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  h.state = { config: { tts: {} }, routines: [], bots: [], groups: [] };
});
afterEach(() => { h.slots.forEach(s => s?.cleanup?.()); endCall(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const screens: Screen[] = ["bot", "bot, streamed words", "group"];
const PLEASE = "Please say yes or no, or use the buttons.";
const BUTTON = "That one needs the Allow button on its card in the chat. You can say no now to deny it.";

describe.each(screens)("when a spoken answer counts: %s", (screen) => {
  it.each([1_500, 3_000])("\"ja\" said before the card came, transcribed %i ms later, decides nothing; the prompt is asked, and a yes after it counts", async (delay) => {
    await open(screen);
    await say(screen, "ja", delay, () => show(web("r1")));
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toContain("search the web");
    expect(h.said.filter(s => s.startsWith(PLEASE)).length).toBeLessThanOrEqual(1);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual(["r1 allow"]);
  });

  it("\"oui\" begun before the prompt could be heard, then its final, decides nothing", async () => {
    await open(screen);
    await say(screen, "oui", 1_000, () => show(web("r1")));
    expect(decided()).toEqual([]);
  });

  it.each(["yes", "no"])("a %s begun while the prompt still plays: a yes decides nothing, a no counts", async (answer) => {
    await open(screen);
    await show(web("r1"));
    await pass(1_000);
    expect(h.said).toHaveLength(1);
    if (screen === "group") {
      // its microphone is shut while a member speaks: a line heard then is ignored
      await final(answer);
    } else await say(screen, answer, 1_500);
    expect(decided()).toEqual(answer === "no" && screen !== "group" ? ["r1 deny"] : []);
  });

  it("\"don't do it\" begun over the prompt's last word is never heard as \"do it\"", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(1_000);
    await pass(128, 0.3); // "don't"
    await finish();
    if (screen === "bot") words = { text: "Do it.", delay: 600 };
    await pass(384, 0.3); // "do it", without a pause
    if (screen !== "bot") await partial("Do it.");
    await pass(1_500);
    if (screen === "bot") await pass(320);
    else await final("Do it.");
    expect(decided()).toEqual([]);
  });

  it("a prompt that was cut off is asked again in full before a yes counts", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(500);
    h.playing!(false); h.playing = null; // the voice failed part-way
    await flush();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toBe(`${PLEASE} ${h.said[0]}`);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual(["r1 allow"]);
  });

  it("two requests in a row: the first one's late second yes never reaches the next request", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(500);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual(["r1 allow"]);
    await answered("r1");
    await pass(500);
    await say(screen, "yes", 1_500, () => show(...target.messages, web("r2")));
    expect(decided()).toEqual(["r1 allow"]);
  });

  it("a request replaced while its answer is on the way: nothing is decided for either", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(500);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500, async () => { await answered("r1"); await show(...target.messages, web("r2")); });
    expect(decided()).toEqual([]);
  });

  it("a request the server remembers for the bot is never allowed by voice, and can be denied by it", async () => {
    await open(screen);
    await show(computer("r1"));
    await pass(500);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toMatch(/button/);
    expect(h.said[0]).not.toMatch(/Should I allow/);
    await finish();
    await pass(500);
    await say(screen, "no", 1_500);
    expect(decided()).toEqual(["r1 deny"]);
  });

  it.each([["yes", "allow"], ["ja", "allow"], ["no", "deny"]])("a normal %s after the prompt counts, transcribed 3 s late", async (answer, behavior) => {
    await open(screen);
    await show(web("r1"));
    await pass(1_000);
    await finish();
    await pass(500);
    await say(screen, answer, 3_000);
    expect(decided()).toEqual([`r1 ${behavior}`]);
    expect(h.said).toHaveLength(1);
  });
});

describe.each(screens)("a start of speech that is not known: %s", (screen) => {
  it("the computer's clock set back after a yes over the prompt does not make it a yes after it", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(1_000);
    if (screen === "bot") words = { text: "yes", delay: 2_000 };
    await pass(384, 0.3);
    if (screen !== "bot") await partial("yes");
    vi.setSystemTime(Date.now() - 60_000);
    await finish();
    await pass(3_500);
    if (screen !== "bot") await final("yes");
    expect(decided()).toEqual([]);
  });

  it("sound handed over late, all at once, is not dated by when it was handed over", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(1_000);
    await vi.advanceTimersByTimeAsync(512); // the page is busy; the owner says "yes" over the prompt
    await finish();
    await vi.advanceTimersByTimeAsync(140);
    if (screen === "bot") words = { text: "yes", delay: 600 };
    for (let i = 0; i < 8; i += 1) h.onFrame(new Float32Array(1024).fill(0.3));
    await flush();
    if (screen !== "bot") await partial("yes");
    await pass(2_000);
    if (screen !== "bot") await final("yes");
    expect(decided()).toEqual([]);
  });

  it("\"don't do it\" begun after the prompt, before the microphone listens again, is never heard as \"do it\"", async () => {
    await open(screen);
    let listening = () => {};
    (window as any).muragebox.speechStart = () => new Promise<void>(resolve => { listening = resolve; });
    await show(web("r1"));
    await pass(1_000);
    await finish();
    if (screen === "bot, streamed words") { h.end({ code: 0, reason: "completed" }); await flush(); } // its session ends here, and the next one starts
    if (screen === "bot") await h.mic.start({ endpointMs: 640 });
    await pass(64);
    await pass(128, 0.3); // "don't"
    if (screen === "bot") await h.mic.start({ endpointMs: 640 });
    listening();
    await flush();
    if (screen === "bot") words = { text: "Do it.", delay: 600 };
    await pass(384, 0.3); // "do it"
    if (screen !== "bot") await partial("Do it.");
    await pass(2_000);
    if (screen !== "bot") await final("Do it.");
    expect(decided()).toEqual([]);
  });

  it.each(["***", "🎉"])("a routine whose name cannot be said (%s) needs the button", async (name) => {
    await open(screen);
    await show(routine("r1", name));
    await pass(500);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toMatch(/button/);
  });

  it("with a question waiting too, a yes decides nothing and the call names the card", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(500);
    await finish();
    await show(...target.messages, question("q1"));
    await pass(500);
    expect(h.said.at(-1)).toContain("Which town?");
    await finish();
    await pass(500);
    // the question came after the prompt: the prompt is read again first
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toBe(`${PLEASE} ${h.said[0]}`);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toMatch(/search the web\. That one needs the Allow button on its card/);
    await finish();
    await pass(500);
    await say(screen, "no", 1_500);
    expect(decided()).toEqual(["r1 deny"]);
  });
});

it("words heard before any sound was, are not dated by a cough after them", async () => {
  await open("bot, streamed words");
  await show(web("r1"));
  await pass(1_000);
  await partial("ja"); // too quiet for the speech model
  await finish();
  await pass(500);
  await pass(256, 0.3); // a cough
  await pass(1_500);
  await final("ja");
  expect(decided()).toEqual([]);
});

it("a room with two requests waiting: a yes decides nothing and the room names the card", async () => {
  await open("group");
  await show(web("r1"), web("r2"));
  await pass(500);
  await finish();
  await pass(500);
  await say("group", "yes", 1_500);
  expect(decided()).toEqual([]);
  await pass(500);
  expect(h.said.at(-1)).toMatch(/search the web\. That one needs the Allow button on its card/);
});

it("after a hold the prompt is read again before a yes counts", async () => {
  h.native = true;
  await open("bot");
  await show(web("r1"));
  await pass(500);
  await finish();
  await pass(500);
  h.callAudio({ type: "hold" });
  await flush();
  h.callAudio({ type: "resume" });
  await flush();
  expect(h.said).toHaveLength(2);
  await pass(1_000);
  await say("bot", "yes", 1_500);
  expect(decided()).toEqual([]);
  if (h.playing) await finish();
  await pass(500);
  if (h.playing) await finish();
  await pass(500);
  await say("bot", "yes", 1_500);
  expect(decided()).toEqual(["r1 allow"]);
});

it("refused work is marked by its own id: the first of two equal requests stays done", async () => {
  h.state.config.tts.routes = { host: "flux" };
  await open("bot");
  for (let i = 0; i < 2; i += 1) {
    await say("bot", "Send the draft", 1_500);
    if (h.playing) await finish();
    await pass(1_000);
  }
  const sends = h.dispatch.mock.calls.map(([a]) => a).filter(a => a.type === "send");
  expect(sends).toHaveLength(2);
  sends[0].onSent();
  sends[1].onError(new Error("The queue is full."));
  await flush();
  h.slots.splice(0).forEach(s => s?.cleanup?.());
  const note = vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/bots/b/call-note")!;
  const { log } = JSON.parse(String(note[1]!.body));
  expect(log.map((e: any) => e.outcome)).toEqual(["handed_down", "not_started"]);
  expect(log.flatMap((e: any) => Object.keys(e)).filter((k: string) => !["said", "outcome", "detail"].includes(k))).toEqual([]);
});

it("a room where the page may not open the microphone: the helper's own hears the owner, and approvals need the buttons", async () => {
  refuse = true;
  await open("group");
  await say("group", "Ada, what is new?", 1_500);
  expect(h.dispatch.mock.calls.map(([a]) => a).find(a => a.type === "sendGroup")).toMatchObject({ groupId: "g" });
  await show(web("r1"));
  await pass(1_000);
  await finish();
  await pass(500);
  expect(h.said.slice(1)).toEqual([BUTTON]); // at once, before anything is said
  await finish();
  await pass(500);
  await say("group", "yes", 1_500);
  expect(decided()).toEqual([]);
  await pass(10_000);
  await say("group", "yes", 1_500);
  expect(decided()).toEqual([]);
  await pass(500);
  expect(h.said.slice(1)).toEqual([BUTTON, BUTTON]);
});

it("two equal requests handed down in one bot call each find their own message", async () => {
  h.state.config.tts.routes = { host: "flux" };
  await open("bot");
  for (let i = 0; i < 2; i += 1) {
    await say("bot", "Send the draft", 1_500);
    if (h.playing) await finish();
    await pass(1_000);
  }
  const sends = h.dispatch.mock.calls.map(([a]) => a).filter(a => a.type === "send");
  expect(sends.map(a => a.text)).toEqual(["Send the draft", "Send the draft"]);
  // the thread as the server writes it: each message carries the id it was sent under
  const thread = sends.flatMap((a, i) => [
    { id: `q${i}`, role: "user", kind: "text", text: a.text, at: Date.now() + i * 2, ...(a.sendId ? { sendId: a.sendId } : {}) },
    { id: `a${i}`, role: "bot", kind: "text", text: `answer ${i + 1}`, at: Date.now() + i * 2 + 1 },
  ]) as never[];
  const records = h.slots.map(s => s?.value?.current).find(v => Array.isArray(v) && v[0]?.request === "Send the draft");
  expect(records).toHaveLength(2);
  expect(records.map((r: any) => handDownStatus(r, thread, false))).toEqual([{ kind: "done", answer: "answer 1" }, { kind: "done", answer: "answer 2" }]);
});

const failed = { id: "m-failed", role: "bot", kind: "activity", at: 1, tool: { ok: false, name: "error: the page did not open" } };

describe.each(["bot", "bot, streamed words"] as const)("a yes counts only for the prompt just heard: %s", (screen) => {
  it("something else said after the prompt: a yes decides nothing until the prompt is read again", async () => {
    await open(screen);
    await show(web("r1"));
    await pass(500);
    await finish();
    await show(...target.messages, failed);
    await pass(500);
    expect(h.said.at(-1)).toMatch(/^That didn't work\./);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toBe(`${PLEASE} ${h.said[0]}`);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual(["r1 allow"]);
  });

  it("with two requests waiting, a yes decides nothing and the call names the card; a no still counts", async () => {
    await open(screen);
    await show(web("r1"), web("r2"));
    await pass(500);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toMatch(/search the web\. That one needs the Allow button on its card/);
    await finish();
    await pass(500);
    await say(screen, "no", 1_500);
    expect(decided()).toEqual(["r1 deny"]);
  });
});

it("a room: another bot's audio after the prompt, and a yes decides nothing until the prompt is read again", async () => {
  h.state.config.tts.routes = { host: "flux" };
  let event: (e: any) => void = () => {};
  let over = () => {};
  h.host = (onEvent: any) => { event = onEvent; return new Promise<void>(resolve => { over = resolve; }); };
  await open("group", [bo]);
  await say("group", "Bo, when does the shop open?", 1_500);
  await show(web("r1"));
  await pass(500);
  expect(h.said.at(-1)).toContain("search the web");
  await finish();
  event({ type: "audio", callSessionId: "fixture-session", threadId: "t", replyId: "p1" });
  over();
  await pass(500);
  expect(h.said.at(-1)).toBe("a bot's own audio");
  await finish();
  await pass(500);
  await say("group", "yes", 1_500);
  expect(decided()).toEqual([]);
  await pass(500);
  expect(h.said.at(-1)).toMatch(new RegExp(`^${PLEASE} .*search the web`));
  await finish();
  await pass(500);
  await say("group", "yes", 1_500);
  expect(decided()).toEqual(["r1 allow"]);
});

it.each(screens)("a yes right after the call's own reminder counts: %s", async (screen) => {
  await open(screen);
  await show(web("r1"));
  await pass(500);
  await finish();
  await pass(500);
  await say(screen, "sounds good", 1_500);
  expect(decided()).toEqual([]);
  await pass(500);
  expect(h.said.at(-1)).toBe(PLEASE);
  await finish();
  await pass(500);
  await say(screen, "yes", 1_500);
  expect(decided()).toEqual(["r1 allow"]);
  expect(h.said).toHaveLength(2);
});

describe("the lines about long work on a bot call", () => {
  const LONG = /^(Still|This is taking a while)/;
  const work = async (...cards: unknown[]) => {
    // a server that answers the call's heartbeat, or the call ends within a minute
    vi.stubGlobal("WebSocket", class { readyState = 1; onopen = () => {}; onmessage = (_: unknown) => {}; close() {}
      constructor() { queueMicrotask(() => this.onopen()); }
      send(text: string) { this.onmessage({ data: JSON.stringify({ type: "call.live", seq: JSON.parse(text).seq }) }); } });
    h.state.config.tts.routes = { host: "flux" };
    await open("bot");
    target.busy = true;
    await show(...cards);
    // five minutes, each sentence heard to its end
    for (let i = 0; i < 60; i += 1) {
      if (h.playing) await finish();
      await vi.advanceTimersByTimeAsync(5_000);
      await flush();
    }
    return h.said.filter(s => LONG.test(s));
  };
  it.each([["request", web("r1")], ["question", question("r1")]])("stay quiet while a %s is open", async (_what, card) => {
    expect(await work(card)).toEqual([]);
    expect(h.said).toHaveLength(1); // the prompt
  });
  it("are said while nothing is", async () => {
    const lines = await work();
    expect(lines[0]).toBe("Still working on it.");
    expect(lines.at(-1)).toMatch(/^This is taking a while/);
  });
});

/** The owner's word begins over the end of what the call says, and is transcribed after it. */
async function sayOverTheEnd(screen: Screen, text: string) {
  await pass(500);
  if (screen === "bot") words = { text, delay: 600 };
  await pass(192, 0.3);
  await finish();
  await pass(192, 0.3);
  if (screen !== "bot") await partial(text);
  await pass(1_500);
  if (screen === "bot") await pass(320);
  else await final(text);
}

describe.each(screens)("a plain no to the only request: %s", (screen) => {
  it("counts when it begins over the prompt's last word", async () => {
    await open(screen);
    await show(web("r1"));
    await sayOverTheEnd(screen, "No.");
    expect(decided()).toEqual(["r1 deny"]);
    expect(h.said).toHaveLength(1);
  });

  it("counts when its save failed the first time", async () => {
    await open(screen);
    await show(web("r1"));
    await sayOverTheEnd(screen, "no");
    expect(decided()).toEqual(["r1 deny"]);
    h.dispatch.mock.calls.map(([a]) => a).find(a => a.type === "decideRequest").onError("offline");
    await pass(500);
    expect(h.said.at(-1)).toBe("I couldn't save that approval: offline Please try again.");
    await finish();
    await pass(500);
    await say(screen, "no", 1_500);
    expect(decided()).toEqual(["r1 deny", "r1 deny"]);
  });

  it.each(["no way", "no?", "no, do it", "No. Yes."])("is a plain no only: \"%s\" decides nothing", async (said) => {
    await open(screen);
    await show(web("r1"));
    await sayOverTheEnd(screen, said);
    expect(decided()).toEqual([]);
  });

  it.each([["request", web("r2")], ["question", question("q1")]])("with a %s waiting too, an early no decides nothing and is asked for again", async (what, other) => {
    await open(screen);
    await show(web("r1"), ...(what === "request" ? [other] : []));
    if (what === "question") {
      await pass(500);
      await finish();
      await show(...target.messages, other);
      expect(h.said.at(-1)).toContain("Which town?");
    }
    await sayOverTheEnd(screen, "no");
    expect(decided()).toEqual([]);
    await pass(500);
    expect(h.said.at(-1)).toContain(PLEASE);
  });

  it("an early yes that is asked for again gets no silence later: the reminder is said again, at most once per 10 seconds", async () => {
    await open(screen);
    await show(web("r1"));
    await sayOverTheEnd(screen, "yes");
    await pass(500);
    expect(h.said.slice(1)).toEqual([PLEASE]);
    await finish();
    await pass(500);
    await say(screen, "sounds good", 1_500);
    await pass(500);
    expect(h.said.slice(1)).toEqual([PLEASE]); // not yet 10 seconds
    await pass(8_000);
    await say(screen, "sounds good", 1_500);
    await pass(500);
    expect(h.said.slice(1)).toEqual([PLEASE, PLEASE]);
    expect(decided()).toEqual([]);
    await finish();
    await pass(500);
    await say(screen, "yes", 1_500);
    expect(decided()).toEqual(["r1 allow"]);
  });
});

describe.each(["bot, streamed words", "group"] as const)("a microphone that cannot tell when speech began: %s", (screen) => {
  const start = async (...cards: unknown[]) => {
    refuse = true;
    await open(screen);
    await show(...cards);
    await pass(500);
    await finish();
    await pass(500);
  };
  it("the button reminder follows the prompt at once, and a no counts", async () => {
    await start(web("r1"));
    expect(h.said.slice(1)).toEqual([BUTTON]);
    await finish();
    await pass(12_000);
    expect(h.said.slice(1)).toEqual([BUTTON]); // nobody spoke: not said again
    await final("no");
    expect(decided()).toEqual(["r1 deny"]);
  });
  it("a yes never counts there", async () => {
    await start(web("r1"));
    if (h.playing) await finish();
    await pass(12_000);
    await final("yes");
    await pass(500);
    expect(decided()).toEqual([]);
    expect(h.said.slice(1)).toEqual([BUTTON, BUTTON]);
  });
  it("with two waiting, a no decides nothing, and no sentence says it would", async () => {
    await start(web("r1"), web("r2"));
    expect(h.said.slice(1)).toEqual([PLEASE]);
    await finish();
    await pass(500);
    await final("no");
    expect(decided()).toEqual([]);
  });
});

it("a room whose microphone fails after the prompt was read gets the button reminder then", async () => {
  let fail = () => {};
  answering = new Promise<void>((_, reject) => { fail = () => reject(new Error("refused")); });
  await open("group");
  await show(web("r1"));
  await pass(500);
  await finish();
  await pass(500);
  expect(h.said).toHaveLength(1);
  fail();
  await flush();
  expect(h.said.slice(1)).toEqual([BUTTON]);
});

const serverQuestion = (id: string) => ({
  ...question("q." + id), id, card: { ...question("q." + id).card, requestHandle: "q." + id, tool: "mcp_approval",
    subtitle: id + " changed", options: ["Approve"], questions: [{ id: "q.0", question: id, options: [{ label: "Approve" }] }] },
});
function spokenAnswers() {
  const dispatched = h.dispatch.mock.calls.map(([a]) => a).filter(a => a.behavior === "answer").map(a => a.displayAction ? { ...a.displayAction, spoken: a.spoken } : a);
  const posted = vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/respond")).map(([, init]) => JSON.parse(String(init?.body)));
  return [...dispatched, ...posted];
}

const folderQuestion = (id: string) => ({
  ...serverQuestion(id), card: { ...serverQuestion(id).card, tool: "folder_trust", subtitle: "Trust /srv/demo?", options: ["Trust", "Don't trust"],
    folderTrust: { key: "/srv/demo", folder: "/srv/demo", sources: ["AGENTS.md"] },
    questions: [{ id: "q.0", question: "Trust /srv/demo?", options: [{ label: "Trust" }, { label: "Don't trust" }] }] },
});
const ON_SCREEN = "You can answer it on screen.";

// Cards as the page gets them: a display handle, and the questions behind it.
const NOT_FROM_CALL = "I couldn't send that answer from the call. You can answer it on screen.";
const dayQuestion = (id: string, more: Record<string, unknown> = {}, extra: unknown[] = []) => ({
  ...question("q." + id), id, card: { ...question("q." + id).card, requestHandle: "q." + id, tool: "AskUserQuestion", subtitle: "Which day?",
    options: ["Monday", "Tuesday"], questions: [{ id: "q.0", question: "Which day?", options: [{ label: "Monday" }, { label: "Tuesday" }], ...more }, ...extra] },
});
const picked = (id: string, option: number) => ({ spoken: true, requestHandle: "q." + id, action: "answer", answers: [{ questionHandle: "q.0", optionHandles: [`o.0.${option}`] }] });
const TALK = "Everyone, please send the draft to Bo.";
const chat = () => h.dispatch.mock.calls.map(([a]) => a).filter(a => a.type === "send" || a.type === "sendGroup");
const heardPrompt = async () => { await pass(500); await finish(); await pass(500); };
/** The voice fails part-way through what it says. */
const cutOff = async () => { const done = h.playing!; h.playing = null; done(false); await flush(); await pass(500); };
/** Whatever the call still has to say is said. */
const quiet = async () => { for (let i = 0; i < 6 && h.playing; i++) { await finish(); await pass(500); } await pass(700); };

// Every way into a call: the desktop with its voice host on and off, the phone's own audio, streamed words, a room, and a
// microphone that cannot tell when speech began.
const doors: [string, Screen, () => void][] = [
  ["desktop", "bot", () => {}],
  ["desktop, voice host on", "bot", () => { h.state.config = { tts: { routes: { host: true } } }; }],
  ["phone", "bot", () => { h.native = true; }],
  ["desktop, streamed words", "bot, streamed words", () => {}],
  ["desktop, fallback microphone", "bot, streamed words", () => { refuse = true; }],
  ["room", "group", () => {}],
  ["room, fallback microphone", "group", () => { refuse = true; }],
];
describe.each(doors)("a card that grants something is answered by a press alone: %s", (_door, screen, prepare) => {
  const speak = async (text: string) => { if (refuse) { await final(text); await flush(); } else await say(screen, text, 1500); };
  it.each([["a changed server", serverQuestion("first"), "Approve", "first changed"], ["folder trust", folderQuestion("first"), "Trust", "Trust /srv/demo?"]])("%s", async (_kind, card, yes, words) => {
    prepare();
    await open(screen);
    await show(card);
    await pass(500);
    await speak(yes); // over the line itself
    await quiet();
    expect(h.said.filter(text => text.includes(words))).toEqual([expect.stringContaining(ON_SCREEN)]);
    await speak(yes);
    await quiet();
    await speak("1");
    await quiet();
    expect([decided(), spokenAnswers()]).toEqual([[], []]);
    expect(h.said.filter(text => text.includes(words))).toHaveLength(1);
  });

  it.each([["a changed server", serverQuestion("first")], ["folder trust", folderQuestion("first")]])("%s is left to the screen while the engine waits: the next ordinary words are heard", async (_kind, card) => {
    prepare();
    await open(screen);
    const bot = h.state.bots[0];
    bot.busy = true;
    if (screen === "group") Object.assign(h.state.groups[0], { busyBotId: "b", working: true });
    await show(card);
    await quiet();
    const on = h.state.config?.tts?.routes?.host === true, name = screen === "group" ? "Ada, " : "";
    const sent = () => h.dispatch.mock.calls.map(([a]) => a).filter(a => a.type === "send" || a.type === "sendGroup").map(a => a.text);
    const count = () => on ? h.handed : sent().length;
    const before = count();
    await speak(name + "What is the weather tomorrow?");
    await quiet();
    // the engine goes on, with the card still open
    for (const busy of [false, true]) {
      bot.busy = busy;
      if (screen === "group") Object.assign(h.state.groups[0], { busyBotId: busy ? "b" : undefined, working: busy });
      await flush();
      await pass(500);
    }
    await speak(name + "And the day after?");
    await quiet();
    expect([count() - before, spokenAnswers()]).toEqual([2, []]);
  });

  it("an ordinary question behind it is still asked and answered", async () => {
    prepare();
    await open(screen);
    await show(serverQuestion("first"), dayQuestion("day"));
    await quiet();
    expect(h.said.filter(text => text.includes("Which day?"))).toHaveLength(1);
    await speak("Tuesday");
    expect(spokenAnswers()).toEqual([picked("day", 1)]);
  });
});

it("a changed server that comes up while the call is on hold is told once the call is back", async () => {
  h.native = true;
  await open("bot");
  h.callAudio({ type: "hold" });
  await flush();
  await show(serverQuestion("first"));
  expect(h.said).toEqual([]);
  h.callAudio({ type: "resume" });
  await flush();
  await quiet();
  expect(h.said).toEqual([expect.stringContaining(`first changed. ${ON_SCREEN}`)]);
});

it.each(screens)("an app or share request is never allowed by voice and can be denied by it: %s", async screen => {
  await open(screen);
  await show({ ...web("r1"), card: { ...web("r1").card, tool: "request_bot_access" } });
  expect(h.said[0]).toMatch(/use the button on its card/);
  await heardPrompt();
  await say(screen, "yes", 1500);
  expect(decided()).toEqual([]);
  await pass(500);
  expect(h.said.at(-1)).toMatch(/button/);
  await heardPrompt();
  await say(screen, "no", 1500);
  expect(decided()).toEqual(["r1 deny"]);
});

describe.each(screens)("one answer, one question, on a %s call", screen => {
  it("a late yes to a permission settled on screen never answers the question heard before it, which is asked again", async () => {
    await open(screen);
    await show(dayQuestion("day", { options: [{ label: "Approve" }, { label: "Wait" }] }));
    await heardPrompt();
    await show(...target.messages, web("r1"));
    await heardPrompt();
    await say(screen, "Approve", 1500, () => answered("r1"));
    expect([decided(), spokenAnswers()]).toEqual([[], []]);
    await quiet();
    await say(screen, "Approve", 1500);
    expect(spokenAnswers()).toEqual([picked("day", 0)]);
  });

  it("words begun before an ordinary question was asked go on as speech and do not answer it", async () => {
    await open(screen);
    await say(screen, TALK, 1500, () => show(dayQuestion("day", { allowOther: true })));
    await quiet();
    expect([chat().length, spokenAnswers()]).toEqual([1, []]);
    await say(screen, "Tuesday", 1500);
    expect(spokenAnswers()).toEqual([picked("day", 1)]);
  });

  it("a question another request spoke over is asked again once that is settled", async () => {
    await open(screen);
    await show(dayQuestion("day"));
    await heardPrompt();
    await show(...target.messages, web("r1"));
    await heardPrompt();
    await answered("r1");
    await quiet();
    expect(h.said.filter(text => text.includes("Which day?"))).toHaveLength(2);
  });

  it("talk that is no answer goes on while the bot waits for one, and the answer is still heard", async () => {
    await open(screen);
    Object.assign(target, screen === "group" ? { working: true, busyBotId: "b" } : { busy: true });
    await show(dayQuestion("day"));
    await heardPrompt();
    await say(screen, TALK, 1500);
    await pass(1500);
    expect([chat().length, spokenAnswers()]).toEqual([1, []]);
    await say(screen, "Tuesday", 1500);
    expect(spokenAnswers()).toEqual([picked("day", 1)]);
  });

  it("an answer after the prompt failed part-way counts", async () => {
    await open(screen);
    await show(dayQuestion("day"));
    await pass(500);
    await cutOff();
    await say(screen, "Tuesday.", 1500);
    expect(spokenAnswers()).toEqual([picked("day", 1)]);
  });

  it("a line that is no answer to a cut prompt gets it read once more, then goes on as speech, and the answer still counts", async () => {
    await open(screen);
    await show(dayQuestion("day"));
    await pass(500);
    await cutOff();
    await say(screen, "What was that again?", 1500);
    expect([chat(), spokenAnswers()]).toEqual([[], []]);
    expect(h.said.filter(text => text.includes("Which day?"))).toHaveLength(2);
    await cutOff();
    await say(screen, TALK, 1500);
    await quiet();
    expect(chat()).toHaveLength(1);
    expect(h.said.filter(text => text.includes("Which day?"))).toHaveLength(2);
    await say(screen, "Tuesday", 1500);
    expect(spokenAnswers()).toEqual([picked("day", 1)]);
  });

  it("a card with two questions is left to the screen, and the call carries on", async () => {
    await open(screen);
    await show(dayQuestion("day", {}, [{ id: "q.1", question: "Which hour?", options: [{ label: "Nine" }] }]));
    await heardPrompt();
    await say(screen, "Tuesday", 1500);
    expect(h.said.at(-1)).toBe(NOT_FROM_CALL);
    await quiet();
    await say(screen, TALK, 1500);
    await quiet();
    expect(chat()).toHaveLength(1);
    expect(spokenAnswers()).toEqual([]);
    expect(h.said.filter(text => text === NOT_FROM_CALL)).toHaveLength(1);
  });

});

it.each(["bot", "bot, streamed words"] as const)("an ordinary question is answered over its own prompt on a %s call", async screen => {
  await open(screen);
  await show(dayQuestion("day"));
  await pass(1000);
  expect(h.playing).not.toBeNull();
  await say(screen, "Tuesday please", 1500);
  expect(spokenAnswers()).toEqual([]);
  await pass(1000);
  await say(screen, "Tuesday", 1500);
  expect(spokenAnswers()).toEqual([picked("day", 1)]);
});

describe.each(["bot, streamed words", "group"] as const)("questions on a microphone that cannot tell when speech began: %s", screen => {
  it("a closed question does not swallow later speech, and an ordinary one can be answered", async () => {
    refuse = true;
    await open(screen);
    await show(dayQuestion("free", { options: [], allowOther: true }));
    await heardPrompt();
    await show();
    await final(TALK);
    await quiet();
    expect(chat()).toHaveLength(1);
    await show(dayQuestion("day"));
    await heardPrompt();
    await final("Tuesday");
    expect(spokenAnswers()).toEqual([picked("day", 1)]);
  });
});

it("a call's ordinary line names no question", async () => {
  await open("bot");
  await say("bot", "Please send the draft to Bo.", 1500);
  await quiet();
  expect(chat().map(a => a.questionHandle)).toEqual(["chat"]);
});
