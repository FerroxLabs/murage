// @vitest-environment jsdom
// W18 + W5 (TEACH-ENTRY 1.0.23 D9.4, D5): the recorder page under the REAL store reducer. The bridge,
// the transcription status and getDisplayMedia are faked at the window boundary only. The card's
// one-shot start token is consumed before the page's own start() runs, at most once per click, and
// never by a remount; the page waits for readiness and fails closed to its own Start button.
import { StrictMode, act, createElement as h, useReducer } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { healthReturn } from "./shell/shell-nav";

const fixture = vi.hoisted(() => ({ current: null as null | { state: unknown; dispatch: (action: unknown) => void }, log: [] as string[] }));
vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("../state/store")>()), useStore: () => fixture.current }));
const { configStatusFromFrame, initialState, reducer } = await import("../state/store");
type AppState = import("../state/store").AppState;
type Action = import("../state/store").Action;
const { SkillRecorderPage, START_READY_WAIT_MS } = await import("./SkillRecorderPage");

// Narration goes to the engine (Flux), so the page's own Start works while the key status is still loading.
const config = { ...configStatusFromFrame({
  composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 5 }, localVm: { mode: "shared", maxInstances: 2 }, features: { skillRecorder: true },
}), tts: { routes: { transcribe: "fixture-engine" } } } as never;
const bots = [{ id: "dax", name: "Dax" }, { id: "ember", name: "Ember" }];
let store: { state: AppState; dispatch: (action: Action) => void };
let statusResolve: ((value: { configured: boolean }) => void) | null = null;
let displayMedia: ReturnType<typeof vi.fn>;
let permissions: ReturnType<typeof vi.fn>;
let save: ReturnType<typeof vi.fn>;

function Harness({ seed }: { seed: AppState }) {
  const [state, raw] = useReducer(reducer, seed);
  const dispatch = (action: Action) => { fixture.log.push(action.type); raw(action); };
  store = { state, dispatch };
  fixture.current = store as never;
  return state.activeView === "skill-recorder" ? h(SkillRecorderPage) : null;
}
const seedFrom = (...actions: Action[]): AppState => actions.reduce(reducer, { ...initialState, config, bots: bots as never, activeView: "today" });
const cardStart: Action = { type: "showSkillRecorder", via: "entry", forBotId: "dax", task: "File receipts", start: true };
const headerEntry: Action = { type: "showSkillRecorder", via: "entry", forBotId: "dax" };

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  fixture.log.length = 0;
  statusResolve = null;
  displayMedia = vi.fn(async () => { fixture.log.push("getDisplayMedia"); throw new DOMException("Permission denied", "NotAllowedError"); });
  permissions = vi.fn(async () => { fixture.log.push("permissions"); return { supported: true }; });
  save = vi.fn(async () => ({ id: "x", path: "/fixture/skills/x", events: 0 }));
  Object.defineProperty(window, "muragebox", { configurable: true, value: {
    skillRecorder: { permissions, start: vi.fn(), stop: vi.fn(async () => {}), save, onEvent: () => () => {}, onEnd: () => () => {} },
    beginScreenPreviewIntent: () => true,
    transcription: { status: () => new Promise((resolve) => { statusResolve = resolve; }) },
  } });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getDisplayMedia: displayMedia, getUserMedia: vi.fn() } });
});
afterEach(() => { cleanup(); vi.useRealTimers(); Reflect.deleteProperty(window, "muragebox"); });

const ready = async () => { await act(async () => { statusResolve?.({ configured: true }); }); for (let i = 0; i < 4; i += 1) await settle(); };
const pickerCalls = () => fixture.log.filter((entry) => entry === "getDisplayMedia").length;
const text = () => document.body.textContent ?? "";

describe("W18 the card's start token on the recorder page", () => {
  it("token + ready: consumed before the first permissions() call, the picker reached exactly once", async () => {
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    const consumed = fixture.log.indexOf("skillRecorderStartConsumed");
    expect(consumed).toBeGreaterThanOrEqual(0);
    expect(consumed).toBeLessThan(fixture.log.indexOf("permissions"));
    expect(pickerCalls()).toBe(1);
    expect(store.state.skillRecorderStart).toBeUndefined();
  });

  it("under StrictMode double effects: still exactly once", async () => {
    mount(h(StrictMode, null, h(Harness, { seed: seedFrom(cardStart) })));
    await ready();
    expect(pickerCalls()).toBe(1);
  });

  it("no token: never starts by itself", async () => {
    mount(h(Harness, { seed: seedFrom(headerEntry) }));
    await ready();
    expect(permissions).not.toHaveBeenCalled();
    expect(pickerCalls()).toBe(0);
  });

  it("status still loading: nothing until it resolves, then once", async () => {
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    for (let i = 0; i < 3; i += 1) await settle();
    expect(permissions).not.toHaveBeenCalled();
    await ready();
    expect(pickerCalls()).toBe(1);
  });

  it("status never resolves in time: the token is spent, no start, and the page says to press Start", async () => {
    vi.useFakeTimers();
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await act(async () => { await vi.advanceTimersByTimeAsync(START_READY_WAIT_MS + 10); });
    expect(store.state.skillRecorderStart).toBeUndefined();
    expect(permissions).not.toHaveBeenCalled();
    expect(text()).toContain("Press Start to begin recording.");
    vi.useRealTimers();
    await ready();
    expect(pickerCalls()).toBe(0);
  });

  it("the page's own Start before the status loads spends the token: one picker call in total", async () => {
    mount(h(Harness, { seed: seedFrom({ ...cardStart, task: undefined }) }));
    await settle();
    const start = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Start recording"))!;
    expect(start).toBeDefined();
    await act(async () => { start.click(); });
    for (let i = 0; i < 4; i += 1) await settle();
    expect(store.state.skillRecorderStart).toBeUndefined();
    await ready();
    expect(pickerCalls()).toBe(1);
    expect(fixture.log.filter((entry) => entry === "skillRecorderStartConsumed")).toHaveLength(1);
  });

  it("remount after consume, and a remount through the real healthReturn: no second start", async () => {
    const app = mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    expect(pickerCalls()).toBe(1);
    const after = store.state;
    app.unmount();
    mount(h(Harness, { seed: after }));
    await ready();
    const viaHealth = [{ type: "showHealth" } as Action, healthReturn({ view: "skill-recorder" }, { bots: [], groups: [], needsYouTab: undefined }, true)].reduce(reducer, after);
    mount(h(Harness, { seed: viaHealth }));
    await ready();
    expect(pickerCalls(), "no second start after the remounts").toBe(1);
  });

  it("picker refused after the card's start: idle, the error and Press Start shown, no second call", async () => {
    const stop = vi.mocked(window.muragebox!.skillRecorder!.stop);
    stop.mockRejectedValueOnce(new Error("Nothing started"));
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    expect(pickerCalls()).toBe(1);
    expect(stop).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(text()).toContain("Press Start to begin recording.");
    expect(text()).toContain("Start recording");
  });

  it("permission unsupported: the existing error line and no picker call", async () => {
    permissions.mockImplementation(async () => ({ supported: false }));
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    expect(text()).toContain("Skill recording is currently available in the macOS desktop app.");
    expect(pickerCalls()).toBe(0);
  });
});

// ---------------------------------------------------------------- W5: Who can use it (D5)
/** A capture that works: a screen stream with a video track, a microphone and a MediaRecorder, all at the window boundary. */
function workingCapture(clip?: Blob) {
  const track = { stop: vi.fn(), kind: "video" };
  const stream = { getVideoTracks: () => [track], getTracks: () => [track], getAudioTracks: () => [] };
  displayMedia.mockImplementation(async () => { fixture.log.push("getDisplayMedia"); return stream; });
  (navigator.mediaDevices as unknown as { getUserMedia: unknown }).getUserMedia = vi.fn(async () => ({ getTracks: () => [] }));
  let active!: FakeRecorder;
  class FakeRecorder extends EventTarget {
    constructor() { super(); active = this; }
    static isTypeSupported() { return true; }
    state = "inactive"; mimeType = "audio/webm"; ondataavailable?: (event: { data: Blob }) => void;
    start() { this.state = "recording"; if (clip) this.ondataavailable?.({ data: clip }); }
    stop() { this.state = "inactive"; this.dispatchEvent(new Event("stop")); }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: async () => {} });
  return () => active;
}
async function toReview(seed: AppState, clip?: Blob) {
  workingCapture(clip);
  mount(h(Harness, { seed }));
  await ready();
  const start = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Start recording"));
  if (start) { await act(async () => { start.click(); }); for (let i = 0; i < 4; i += 1) await settle(); }
  const stop = [...document.querySelectorAll("button")].find((b) => /Stop|Finish/.test(b.textContent ?? ""));
  expect(stop, "a recording is running").toBeDefined();
  await act(async () => { stop!.click(); });
  for (let i = 0; i < 6; i += 1) await settle();
  expect(text()).toContain("Review what the bot learned");
}
const radio = (value: string) => document.querySelector<HTMLInputElement>(`input[name="skill-scope"][value="${value}"]`)!;
const botSelect = () => document.querySelector<HTMLSelectElement>('select[aria-label="Which bot can use it"]')!;
async function nameAndCreate(name = "File receipts") {
  const field = document.querySelector<HTMLInputElement>("#skill-name")!;
  if (!field.value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => { setter.call(field, name); field.dispatchEvent(new Event("input", { bubbles: true })); });
  }
  const create = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Create skill"))!;
  await act(async () => { create.click(); });
  for (let i = 0; i < 4; i += 1) await settle();
}

describe("W5 Who can use it on the review step", () => {
  afterEach(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLMediaElement.prototype, "play"); });

  it("engine narration promises transcription on stop without advertising a live transcript", async () => {
    mount(h(Harness, { seed: seedFrom(headerEntry) }));
    await ready();
    expect(text()).toContain("Your narration is turned into text when you stop.");
    expect(text()).toContain("Transcript and original audio");
    expect(text()).not.toMatch(/live transcript/i);
  });

  it("failed transcription offers to save the draft audio and only saves it on Create", async () => {
    const request = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", request);
    await toReview(seedFrom(headerEntry), new Blob(["clip"]));
    expect(request).toHaveBeenCalledWith("/api/voice/transcribe", expect.objectContaining({ method: "POST" }));
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("You can still save the audio with the skill.");
    await nameAndCreate();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ audio: "data:audio/webm;base64,Y2xpcA==", transcript: "" }));
  });

  it("opened from Dax: Only is chosen with Dax, the task names the skill, and the save sends bots [dax]", async () => {
    await toReview(seedFrom({ type: "showSkillRecorder", via: "entry", forBotId: "dax", task: "File receipts" }));
    expect(radio("only")?.checked).toBe(true);
    expect(botSelect()?.value).toBe("dax");
    expect(document.querySelector<HTMLInputElement>("#skill-name")!.value).toBe("File receipts");
    await nameAndCreate();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).toMatchObject({ name: "File receipts", bots: ["dax"] });
    expect(text()).toContain("Only Dax can use File receipts. It loads when a request matches it.");
    expect(text()).toContain("Find it in Settings → Skills → Taught by you.");
  });

  it("opened from the You menu: All my bots, and the save has no bots", async () => {
    await toReview(seedFrom({ type: "showSkillRecorder", via: "entry" }));
    expect(radio("all").checked).toBe(true);
    await nameAndCreate();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![0]).not.toHaveProperty("bots");
    expect(text()).toContain("All your bots can use File receipts. They load it when a request matches it.");
  });

  it("the chosen bot was deleted: the save is refused with the alert and never becomes All", async () => {
    await toReview(seedFrom({ type: "showSkillRecorder", via: "entry", forBotId: "dax" }));
    // Dax is deleted (the real stream action) while the review is open.
    await act(async () => { store.dispatch({ type: "botDeleted", source: "stream", botId: "dax", hidden: false }); });
    expect(store.state.bots.some((bot) => bot.id === "dax")).toBe(false);
    expect(radio("only").checked).toBe(true);
    expect(botSelect().value).toBe("");
    await nameAndCreate();
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Dax was deleted. Choose who can use this skill.");
  });
});

// H105 (MAIN-RULING :24075 (2)): the review step's "You have no bots yet" (SkillRecorderPage.tsx:589) is a claim about the roster.
describe("H105 the review step says 'You have no bots yet' only once the roster has answered", () => {
  afterEach(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLMediaElement.prototype, "play"); });
  const NONE = "You have no bots yet";

  it("the roster has not answered yet (hydrated false, no bots held): no 'no bots' claim", async () => {
    await toReview({ ...seedFrom(headerEntry), bots: [], hydrated: false });
    expect(text()).not.toContain(NONE);
  });

  it("control: the roster answered with no bots: the line is said", async () => {
    await toReview({ ...seedFrom(headerEntry), bots: [], hydrated: true });
    expect(text()).toContain(NONE);
  });
});

it("R2 review keeps a draft until discarded", async () => {
  try {
    await toReview(seedFrom(headerEntry));
    const stop = window.muragebox!.skillRecorder!.stop;
    expect(stop).toHaveBeenLastCalledWith("review");
    const discard = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Discard recording"));
    await act(async () => { discard!.click(); });
    expect(stop).toHaveBeenLastCalledWith();
    expect(text()).toContain("Start recording");
  } finally { vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLMediaElement.prototype, "play"); }
});

it("Start recording describes where microphone audio goes before capture", async () => {
  mount(h(Harness, { seed: seedFrom(headerEntry) }));
  await ready();
  const start = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Start recording"));
  const notice = document.getElementById(start?.getAttribute("aria-describedby") ?? "");
  expect(notice?.textContent).toContain("microphone audio is sent to your transcription service");
  expect(permissions).not.toHaveBeenCalled();
});

it("a denied microphone offers Settings and a deliberate retry after release", async () => {
  workingCapture();
  try {
    const settings = vi.fn(async () => {});
    Object.assign(window.muragebox!, { permOpenSettings: settings });
    const stop = vi.fn();
    displayMedia.mockResolvedValueOnce({ getVideoTracks: () => [{}], getTracks: () => [{ stop }] });
    vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    expect(stop).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Microphone");
    const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label)!;
    await act(async () => button("Open System Settings").click());
    expect(settings).toHaveBeenCalledWith("mic");
    expect(pickerCalls()).toBe(0);
    await act(async () => button("Try again").click());
    expect(pickerCalls()).toBe(1);
    expect(text()).toContain("Stop and review");
  } finally {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLMediaElement.prototype, "play");
  }
});

describe("skill capture lifetime", () => {
  afterEach(() => { vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLMediaElement.prototype, "play"); });
  it.each(["stop", "leave during permission", "close window", "lost device", "recorder error", "device loss after native error", "start failure"])("%s ends narration", async (reason) => {
    const active = workingCapture();
    const track = { stop: vi.fn(), onended: null as (() => void) | null };
    let grant!: () => void;
    let end!: (info: { code: number }) => void;
    const bridge = window.muragebox!.skillRecorder!;
    bridge.onEnd = (listener) => { end = listener; return () => {}; };
    if (reason === "stop" || reason === "start failure") vi.mocked(bridge.stop).mockImplementation(() => new Promise(() => {}));
    if (reason === "start failure") vi.mocked(bridge.start).mockRejectedValue(new Error("start"));
    navigator.mediaDevices.getUserMedia = vi.fn(async () => {
      if (reason === "leave during permission") await new Promise<void>(resolve => { grant = resolve; });
      return { getTracks: () => [track] } as unknown as MediaStream;
    });
    const app = mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    await act(async () => {
      switch (reason) {
        case "leave during permission": app.unmount(); grant(); break;
        case "stop": [...document.querySelectorAll("button")].find(b => /Stop/.test(b.textContent ?? ""))!.click(); break;
        case "close window": window.dispatchEvent(new Event("pagehide")); break;
        case "lost device": track.onended?.(); break;
        case "device loss after native error":
          end({ code: 1 });
          expect(track.stop).not.toHaveBeenCalled();
          track.onended?.();
          break;
        case "recorder error": (active() as unknown as MediaRecorder).onerror?.(new ErrorEvent("error")); break;
      }
    });
    expect(track.stop).toHaveBeenCalledOnce();
    if (reason === "leave during permission") expect(bridge.start).not.toHaveBeenCalled();
  });

  it("closing to the tray ends narration even though the page stays mounted", async () => {
    const { createBackgroundLifecycle } = await vi.importActual<{
      createBackgroundLifecycle(options: object): { handleClose(event: object): boolean; settledClose(): Promise<void>; dispose(): void };
    }>("../../electron/background-lifecycle.mjs");
    let changed: ((state: unknown) => void) | undefined;
    Object.assign(window.muragebox!, { startup: { onChange(listener: typeof changed) {
      changed = listener;
      return () => { changed = undefined; };
    } } });
    const hide = vi.fn();
    const lifecycle = createBackgroundLifecycle({
      platform: "darwin", loadPreferences: () => ({ closeExplained: true }), dockAvailable: () => true,
      window: () => ({ isDestroyed: () => false, isVisible: () => !hide.mock.calls.length, hide }),
      onChange: (state: unknown) => changed?.(state),
    });
    workingCapture();
    const track = { stop: vi.fn() };
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [track] }) as unknown as MediaStream;
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    expect(window.muragebox!.skillRecorder!.start).toHaveBeenCalledOnce();
    changed?.({ windowVisible: false });
    expect(track.stop).not.toHaveBeenCalled();
    await act(async () => {
      expect(lifecycle.handleClose({ preventDefault() {} })).toBe(true);
      await lifecycle.settledClose();
    });
    expect(hide).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(changed).toBeUndefined();
    lifecycle.dispose();
  });
});

describe("lesson interruptions", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLMediaElement.prototype, "play"); });

  function lesson() {
    const active = workingCapture();
    const bridge = window.muragebox!.skillRecorder!;
    let end!: Parameters<typeof bridge.onEnd>[0];
    let event!: Parameters<typeof bridge.onEvent>[0];
    bridge.onEnd = listener => { end = listener; return () => {}; };
    bridge.onEvent = listener => { event = listener; return () => {}; };
    const mic = { stop: vi.fn() };
    navigator.mediaDevices.getUserMedia = async () => ({ getTracks: () => [mic] }) as unknown as MediaStream;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ text: "Narration" }))));
    return {
      bridge, mic, active,
      exit: () => end({ code: 1, reason: "Input monitoring stopped." }),
      click: (atMs = 200) => event({ type: "click", atMs }),
      speak: (words = "sound") => (active() as unknown as MediaRecorder).ondataavailable?.({ data: new Blob([words]) } as BlobEvent),
    };
  }

  async function saveReview(reason?: string) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    await vi.waitFor(() => expect(document.querySelector("#skill-name")).toBeTruthy());
    if (reason) expect(document.querySelector('[role="alert"]')?.textContent).toContain(reason);
    await nameAndCreate();
    expect(save).toHaveBeenCalledOnce();
    return save.mock.calls[0]![0];
  }

  it.each([
    ["token rejection", "Could not connect."],
    ["socket failure", "Could not open the AssemblyAI transcription stream."],
    ["helper exit", "Input monitoring stopped."],
  ])("%s after teaching begins keeps the lesson until Stop", async (failure, message) => {
    const take = lesson();
    let fail = take.exit;
    const seed = seedFrom(cardStart);
    if (failure !== "helper exit") {
      seed.config = { ...seed.config!, tts: undefined };
      window.muragebox!.transcription!.streamingToken = async () => {
        if (failure === "token rejection") return new Promise((_, reject) => { fail = () => reject(new Error(message)); });
        return { token: "fixture", expiresInSeconds: 30 };
      };
      vi.stubGlobal("WebSocket", class extends EventTarget {
        constructor() { super(); fail = () => this.dispatchEvent(new Event("error")); }
        close() {}
      });
    }
    mount(h(Harness, { seed }));
    await ready();
    expect(text()).toContain("You’re teaching");
    const video = document.querySelector("video")!;
    const screen = video.srcObject as MediaStream;
    Object.defineProperties(video, { videoWidth: { value: 640 }, videoHeight: { value: 480 } });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage() {} } as never);
    const frame = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("first");
    await act(async () => { take.speak("before"); take.click(); });
    await act(async () => { fail(); });
    expect(text()).toContain("You’re teaching");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(message);
    expect(take.active().state).toBe("recording");
    expect(take.mic.stop).not.toHaveBeenCalled();
    expect(video.srcObject).toBe(screen);
    expect(screen.getTracks()[0]!.stop).not.toHaveBeenCalled();
    expect(take.bridge.stop).not.toHaveBeenCalled();
    const events = [{ atMs: 200, screenshot: "first" }];
    await act(async () => {
      take.speak("after");
      if (failure !== "helper exit") {
        frame.mockReturnValue("second");
        take.click(500);
        events.push({ atMs: 500, screenshot: "second" });
      }
    });
    await act(async () => { document.querySelector<HTMLButtonElement>("header button")!.click(); });
    expect(await saveReview(message)).toMatchObject({ audio: "data:audio/webm;base64," + btoa("beforeafter"), events });
    expect(take.mic.stop).toHaveBeenCalledOnce();
    expect(screen.getTracks()[0]!.stop).toHaveBeenCalledOnce();
    if (failure !== "helper exit") expect(fetch).not.toHaveBeenCalled();
  });

  it("a transcription disconnect keeps recording sound, screen and clicks", async () => {
    const take = lesson();
    let socket!: EventTarget;
    vi.stubGlobal("WebSocket", class extends EventTarget {
      readyState = 3;
      constructor() { super(); socket = this; queueMicrotask(() => this.dispatchEvent(new Event("open"))); }
    });
    const node = { connect() {}, disconnect() {}, gain: { value: 1 } };
    vi.stubGlobal("AudioContext", class {
      createMediaStreamSource() { return node; }
      createScriptProcessor() { return node; }
      createGain() { return node; }
      async close() {}
    });
    window.muragebox!.transcription!.streamingToken = async () => ({ token: "fixture", expiresInSeconds: 30 });
    const seed = seedFrom(cardStart);
    mount(h(Harness, { seed: { ...seed, config: { ...seed.config!, tts: undefined } } }));
    await ready();
    expect(text()).toContain("Live narration");
    const screen = document.querySelector("video")!.srcObject as MediaStream;
    await act(async () => { socket.dispatchEvent(new Event("close")); });
    expect(text()).toContain("Cloud transcription disconnected; the original audio is still being saved.");
    expect(take.active().state).toBe("recording");
    expect(take.mic.stop).not.toHaveBeenCalled();
    expect(screen.getTracks()[0]!.stop).not.toHaveBeenCalled();
    expect(take.bridge.stop).not.toHaveBeenCalled();
    await act(async () => { take.speak(); take.click(); });
    await act(async () => { document.querySelector<HTMLButtonElement>("header button")!.click(); });
    expect(await saveReview()).toMatchObject({ audio: "data:audio/webm;base64,c291bmQ=", events: [{ type: "click" }] });
    expect(take.mic.stop).toHaveBeenCalledOnce();
    expect(screen.getTracks()[0]!.stop).toHaveBeenCalledOnce();
  });

  it("a helper exit during start leaves the start error visible", async () => {
    const take = lesson();
    vi.mocked(take.bridge.start).mockImplementation(async () => { take.exit(); throw new Error("Allow Accessibility to start recording."); });
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    expect(text()).toContain("Allow Accessibility to start recording.");
    expect(text()).toContain("Start recording");
    expect(take.mic.stop).toHaveBeenCalledOnce();
  });

  it("keeps the review and offers Discard again when the recorder cannot confirm stopping", async () => {
    const take = lesson();
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    const screen = document.querySelector("video")!.srcObject as MediaStream;
    await act(async () => { document.querySelector<HTMLButtonElement>("header button")!.click(); });
    const discard = () => [...document.querySelectorAll("button")].find(button => button.textContent?.includes("Discard recording"));
    await vi.waitFor(() => expect(discard()).toBeDefined());
    vi.mocked(take.bridge.stop).mockRejectedValueOnce(new Error("not confirmed"));
    await act(async () => { discard()!.click(); });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Recording may still be running");
    expect(text()).toContain("Review what the bot learned");
    expect(text()).not.toContain("Recording complete");
    expect(take.mic.stop).toHaveBeenCalledOnce();
    expect(screen.getTracks()[0]!.stop).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();
    await act(async () => { discard()!.click(); });
    expect(take.bridge.stop).toHaveBeenCalledTimes(3);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(text()).toContain("Start recording");
  });

  it.each(["helper exit", "stop rejection"])("%s preserves narration and shows its reason", async reason => {
    const take = lesson();
    mount(h(Harness, { seed: seedFrom(cardStart) }));
    await ready();
    take.speak();
    await act(async () => {
      if (reason === "helper exit") {
        take.exit();
        expect(take.mic.stop).not.toHaveBeenCalled();
      } else vi.mocked(take.bridge.stop).mockRejectedValueOnce(new Error("The action recorder is still closing."));
      document.querySelector<HTMLButtonElement>("header button")!.click();
    });
    expect(take.mic.stop).toHaveBeenCalledOnce();
    const saved = await saveReview(reason === "helper exit" ? "Input monitoring stopped." : "The action recorder is still closing.");
    expect(saved.audio).toBe("data:audio/webm;base64,c291bmQ=");
  });
});
