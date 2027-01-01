/** @vitest-environment jsdom */
import { act, createElement as h, useState } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import { BotSettingsHeader } from "../BotSettingsHeader";
import { VoiceSettings } from "../VoiceSettings";
import { BotProfileAvatarCard } from "../BotProfileAvatarCard";
import { BotPermissionDefault } from "../BotPermissionDefault";
import { VoicePicker } from "../VoicePicker";
import { HistoryPart } from "./BotHistoryPage";
import { IdentityPart } from "./BotIdentityPage";
import { ModelPart } from "./BotModelPage";
import { MemoryPart } from "./BotMemoryPage";
import { LearningView, emptyLearningData, type LearningHandlers } from "../LearningSettings";
import { api, type Bot } from "@/state/store";
import { BotShapesView } from "../BotShapesPanel";

const replies = vi.hoisted(() => ({ config: null as object | null, memoryCount: 0, problems: null as object | null, nextVoices: null as Promise<unknown> | null }));
vi.mock("@/state/store", async (original) => {
  const store = await original<typeof import("@/state/store")>();
  return {
    ...store,
    useStore: () => ({ state: { ...store.initialState, config: replies.config }, dispatch: vi.fn(), refreshInstances: vi.fn() }),
    api: vi.fn(async (path: string) => {
      if (path === "/api/bots/fern/memory") return { text: "Verify the totals.", revision: "first", topics: [] };
      if (path === "/api/bots/fern/learning/counts") return { counts: { lessons: replies.memoryCount ? 4 : 0, memories: replies.memoryCount }, unseen: 0 };
      if (path.startsWith("/api/tts/voices?")) return replies.nextVoices ?? { voices: [{ id: "eve", label: "Maya", provider: "grok" }] };
      return {};
    }),
  };
});
vi.mock("../settings/settings-problems", async (original) => ({
  ...await original<typeof import("../settings/settings-problems")>(),
  useSettingsProblems: () => replies.problems,
}));
vi.mock("../SettingsAskLine", () => ({ SettingsAskLine: () => null }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); replies.config = null; replies.memoryCount = 0; replies.problems = null; replies.nextVoices = null; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const pictureBot = {
  id: "fern", name: "Fern", title: "Editor", color: "blue", avatarCrop: "circle",
  avatarUrl: "/api/attachments/fern.png", mascotBody: "ember",
} as const;

it("undoes two mascot resets back to the original appearance", async () => {
  const original = { ...pictureBot, mascotExpression: "happy", mascotProp: "glasses" } as Bot;
  const patched = vi.fn();
  function Studio() {
    const [bot, setBot] = useState(original);
    return h(BotProfileAvatarCard, { bot, activeState: "idle", mascotMotion: null, onPatch: patch => {
      patched(patch);
      setBot(current => ({ ...current, ...patch }));
    } });
  }
  mount(h(Studio));
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(node => node.textContent === label);
    expect(button, label).toBeInstanceOf(HTMLButtonElement);
    await act(async () => { button!.click(); });
  };
  await click("Reset mascot");
  expect(patched).toHaveBeenLastCalledWith(expect.objectContaining({ avatarCrop: "mascot" }));
  await click("Reset mascot");
  await click("Undo");
  expect(patched).toHaveBeenLastCalledWith(expect.objectContaining({
    avatarCrop: "circle", color: "blue", mascotBody: "ember", mascotExpression: "happy", mascotProp: "glasses",
  }));
});

it("undoes a series of personality starters back to the owner's original text", async () => {
  const original = "Ask me before changing the outline.";
  function Studio() {
    const [persona, setPersona] = useState(original);
    return h(IdentityPart, { ctx: { bot: { ...pictureBot, tasks: [] }, persona, section: "identity", activeState: "idle",
      patch: (change: { persona: string }) => setPersona(change.persona) } as never });
  }
  mount(h(Studio));
  const field = document.querySelector<HTMLTextAreaElement>('[data-setting="bot.identity.personality"] textarea')!;
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(node => node.textContent === label);
    expect(button, label).toBeInstanceOf(HTMLButtonElement);
    await act(async () => { button!.click(); });
  };
  await click("Brief");
  expect(field.value).not.toBe(original);
  const brief = field.value;
  await click("Warm");
  expect(field.value).not.toBe(brief);
  await click("Undo");
  expect(field.value).toBe(original);
});

it.each([
  ["Use the Star body", { mascotBody: "star" }],
  ["Happy", { mascotExpression: "happy" }],
  ["None", { mascotProp: null }],
])("keeps %s available on a picture and switches the preview to the mascot", async (label, selection) => {
  const patch = vi.fn();
  mount(h(BotProfileAvatarCard, { bot: pictureBot as never, activeState: "idle", mascotMotion: null, onPatch: patch }));
  await settle();
  const tile = [...document.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === label);
  expect(tile?.disabled, "the wardrobe tile can be pressed on a picture bot").toBe(false);
  await act(async () => { tile!.click(); });
  expect(patch).toHaveBeenCalledWith({ avatarCrop: "mascot", ...selection });
});

it("marks the current level for the named bot and sends another card through the existing chooser", async () => {
  const choose = vi.fn();
  mount(h(BotPermissionDefault, { bot: {}, botName: "Fern", onThisComputer: false, onChoose: choose, onOption: vi.fn() }));
  const current = document.querySelector('[role="radio"][aria-checked="true"]');
  expect(current?.textContent).toContain("Fern is here");
  const noLimits = document.querySelector<HTMLButtonElement>('[data-level-option="unlimited"]')!;
  expect(noLimits.getAttribute("aria-checked")).toBe("false");
  await act(async () => { noLimits.click(); });
  expect(choose).toHaveBeenCalledExactlyOnceWith("unlimited");
  expect(noLimits.getAttribute("aria-checked")).toBe("false");
});

it("shows today, yesterday and older dates, loads more conversations and opens the selected chat", async () => {
  vi.spyOn(Date, "now").mockReturnValue(new Date(2026, 11, 8, 1).getTime());
  const dispatch = vi.fn();
  const loadMore = vi.fn();
  const older = { threadId: "older", title: "Earlier draft", createdAt: new Date(2026, 11, 6, 14).getTime() };
  const draft = { threadId: "draft", title: "New draft", createdAt: new Date(2026, 11, 7, 10).getTime() };
  const review = { threadId: "review", title: "Review", createdAt: new Date(2026, 11, 7, 14).getTime() };
  const current = { threadId: "current", title: "Current draft", createdAt: new Date(2026, 11, 8, 0, 15).getTime() };
  mount(h(HistoryPart, { ctx: { bot: { ...pictureBot, threadId: current.threadId, tasks: [draft, review, current], extraTasks: [older] }, section: "history", olderHistory: { hasMore: true, loadMore }, state: {}, dispatch } as never }));
  const days = [...document.querySelectorAll("#bot-setting-history h3")];
  const format = (at: number) => new Date(at).toLocaleDateString("en", { dateStyle: "long" });
  expect(days.map((day) => day.textContent)).toEqual(["Today", "Yesterday", format(older.createdAt)]);
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("#bot-setting-history button")];
  expect(buttons.slice(0, -1).map((button) => button.querySelector("p")?.textContent)).toEqual(["Current draft", "Review", "New draft", "Earlier draft"]);
  expect(buttons.at(-1)?.textContent).toBe("Show older conversations");
  await act(async () => { buttons.at(-1)!.click(); });
  expect(loadMore).toHaveBeenCalledOnce();
  await act(async () => { buttons[3]!.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "fern", threadId: "older" });
});

it("labels only conversations with a known starter, including older routine runs", () => {
  const thread = (threadId: string, title: string) => ({ threadId, title, createdAt: 1 });
  const active = thread("current", "Owner draft");
  const routine = thread("routine", "Friday report");
  const retainedRoutine = thread("retained", "Weekly triage");
  const channel = thread("channel", "Earlier draft");
  const render = (seq: number) => h(HistoryPart, { ctx: {
    bot: { ...pictureBot, threadId: active.threadId, tasks: [active, channel], extraTasks: [routine, retainedRoutine],
      messages: [{ id: "opening", seq, role: "user", kind: "text", actorKind: "owner" }] },
    section: "history", olderHistory: {}, state: {
      routines: [{ id: "triage", botId: "fern", target: "bot", threadId: "retained" }],
      routineRuns: [
        { botId: "fern", threadId: "routine", target: "bot", triggerSource: "schedule" },
        { botId: "fern", threadId: "channel", target: "bot", triggerSource: "channel" },
      ],
    }, dispatch: vi.fn(),
  } as never });
  const view = mount(render(1));
  const row = (title: string) => [...view.container.querySelectorAll("li")].find(li => li.textContent?.includes(title))!;
  expect(row("Owner draft").textContent).toContain("Started by you");
  expect(row("Friday report").textContent).toContain("Started by a routine");
  expect(row("Weekly triage").textContent).toContain("Started by a routine");
  expect(row("Earlier draft").textContent).not.toContain("Started by");
  view.rerender(render(4));
  expect(row("Owner draft").textContent).not.toContain("Started by");
});

it("omits a phone app count when the desktop inventory is unavailable", () => {
  const view = mount(h(BotSettingsHeader, {
    bot: { ...pictureBot, modelSelection: { instanceId: "", model: "" } } as never,
    section: "history", desktop: false, emailOff: false, openChip: vi.fn(), personalise: vi.fn(),
  }));
  expect(view.container.querySelector('[data-bot-header-chip="apps"]')?.textContent).toBe("Apps");
});

it("marks a working bot visually and clears the marker when idle", () => {
  const render = (activity: "working" | "idle") => h(BotSettingsHeader, {
    bot: { ...pictureBot, activity, modelSelection: { instanceId: "", model: "" } } as never,
    section: "history", desktop: false, emailOff: false, openChip: vi.fn(), personalise: vi.fn(),
  });
  const view = mount(render("working"));
  const status = view.container.querySelector('[role="status"]');
  expect(status?.textContent).toBe("Working");
  expect(status?.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  view.rerender(render("idle"));
  expect(status?.firstElementChild).toBeNull();
});

it("visibly identifies the Voice Library choices that use an account slot", () => {
  mount(h(VoicePicker, {
    voices: [{ id: "local", label: "Saved voice", provider: "elevenlabs" },
      { id: "library", label: "Library voice", provider: "elevenlabs", publicOwnerId: "public-owner" }],
    value: "local", accountLabel: "ElevenLabs", label: "Fern's voice",
    onChange: vi.fn(), onPreview: vi.fn(), preview: () => ({ state: "idle" as const }),
  }));
  const label = document.querySelector('[data-voice="library"] [data-testid="voice-library-row"]');
  expect(label?.textContent).toBe("Voice Library");
  expect(label?.classList.contains("sr-only")).toBe(false);
  expect(document.querySelector('[data-voice="local"] [data-testid="voice-library-row"]')).toBeNull();
});

it("keeps voice picks inside their account group and plays a sample separately from choosing", async () => {
  const onChange = vi.fn();
  const onPreview = vi.fn();
  mount(h(VoicePicker, {
    voices: [{ id: "dawn", label: "Dawn", provider: "grok" }, { id: "tide", label: "Tide", provider: "openai" }],
    accountLabel: "Flux Router", value: "dawn", onChange, onPreview, label: "Fern's voice",
    preview: () => ({ state: "idle" }),
  } as Parameters<typeof VoicePicker>[0]));
  const group = document.querySelector('[aria-label="Flux Router"]');
  expect(group?.textContent ?? "").toContain("Tide");
  const play = group!.querySelector<HTMLButtonElement>('button[aria-label="Play Tide"]')!;
  await act(async () => { play.click(); });
  expect(onPreview).toHaveBeenCalledExactlyOnceWith("tide");
  expect(onChange).not.toHaveBeenCalled();
  const option = group!.querySelector<HTMLElement>('[data-voice="tide"]')!;
  await act(async () => { option.click(); });
  expect(onChange).toHaveBeenCalledExactlyOnceWith("tide");
});

it("shows instruction sources as one ordered stack and expands only the requested source", async () => {
  const onToggle = vi.fn();
  const rows = [
    { id: "rules", group: "rules", label: "Shared rules", what: "Workspace rules", text: "Check claims.", locked: true, switchable: false },
    { id: "about", group: "identity", label: "About Fern", what: "Profile", text: "Edit reports.", locked: false, switchable: true, on: true },
  ] as const;
  mount(h(BotShapesView, { view: { botId: "fern", botName: "Fern", rows: [...rows], team: { section: "", label: "" }, lastTurn: null }, busy: null, error: "", onToggle, onEdit: vi.fn() }));
  const list = document.querySelector("ol");
  expect([...list?.querySelectorAll("h4") ?? []].map((heading) => heading.textContent)).toEqual(["Shared rules", "About Fern"]);
  expect([...list!.querySelectorAll("li")].map(row => row.querySelector('[aria-hidden="true"]')?.textContent?.trim())).toEqual(["1", "2"]);
  const view = [...list!.querySelectorAll("button")].find((button) => button.textContent?.trim() === "View About Fern")!;
  await act(async () => { view.click(); });
  expect(list!.textContent).toContain("Edit reports.");
  expect(list!.textContent).not.toContain("Check claims.");
});

it("shows model, payer, limit and the configured backup as one ordered summary", () => {
  const engine = { instanceId: "main", displayName: "Claude", driverKind: "claudeAgent", snapshot: { state: "available", billing: "subscription" }, models: { options: [{ id: "sonnet", label: "Sonnet" }], default: "sonnet" } };
  const bot = { ...pictureBot, tasks: [], modelSelection: { instanceId: "main", model: "sonnet" }, limitBackup: { selection: { instanceId: "backup", model: "Second model" }, routines: false } };
  const state = { instances: [engine] };
  mount(h(ModelPart, { ctx: { bot, state, engine, desktop: false, section: "model", dispatch: vi.fn() } as never }));
  const steps = document.querySelectorAll("ol[aria-label='Model, at a glance'] li");
  expect([...steps].map((step) => step.querySelector("span")?.textContent)).toEqual(["Model", "Paid by", "Backup"]);
  expect(steps[0]?.textContent).toContain("Sonnet");
  expect(steps[1]?.textContent).toContain("Claude subscription");
  expect(steps[2]?.textContent).toContain("Second model");
});

it("keeps each learned note with its edit and undo controls", async () => {
  const lesson = { id: "lesson", version: 1, kind: "note", text: "Use short summaries.", origin: "typed", state: "active", createdAt: 123, learningEventId: "event" } as const;
  const undoLesson = vi.fn(async () => {});
  mount(h(LearningView, { botName: "Fern", tasks: [], handlers: { undoLesson } as unknown as LearningHandlers,
    data: { ...emptyLearningData, loading: false, state: { settings: { enabled: true, askFirst: false, prospectLearning: false, prospectThreadIds: [] }, revision: 1, readiness: { ready: false, outcomes: 0, examples: 0 } }, lessons: { lessons: [lesson], revision: 1 } } }));
  const card = document.querySelector("article[aria-label='Use short summaries.']");
  expect(card?.textContent ?? "").toContain("Use short summaries.");
  const undo = [...card!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Undo");
  expect(undo).toBeDefined();
  await act(async () => { undo!.click(); });
  expect(undoLesson).toHaveBeenCalledExactlyOnceWith(lesson);
});

it("names Fern's memory and notebook and reads the notebook on disclosure", async () => {
  vi.mocked(api).mockClear();
  mount(h(MemoryPart, { ctx: { bot: pictureBot, section: "memory", desktop: false } as never }));
  const card = document.querySelector("section#bot-setting-notebook[aria-labelledby]");
  expect(card?.querySelector('[id]')?.textContent).toBe("Notebook");
  expect(card?.textContent).toContain("Notes Fern always has at hand");
  expect(document.querySelector("#bot-setting-memory")?.textContent).toContain("Open Fern's memory");
  expect(card?.querySelector('[aria-expanded="false"]')).toBeInstanceOf(HTMLButtonElement);
  expect(vi.mocked(api).mock.calls.some(([path]) => path === "/api/bots/fern/memory")).toBe(false);
  await act(async () => { card!.querySelector<HTMLButtonElement>("button")!.click(); });
  expect(card!.querySelector("textarea")?.value).toBe("Verify the totals.");
});

const fluxVoice = {
  tts: { provider: "flux", configured: true, voice: "eve", routes: { speech: "flux" } },
};
const fernWithVoice = { ...pictureBot, voice: "eve", voiceProvider: "flux", messages: [] };

it("r1974 uses the studio as the only identity hero and keeps the quick links", () => {
  mount(h(BotSettingsHeader, { bot: { ...pictureBot, modelSelection: { instanceId: "", model: "" } } as never,
    section: "identity", emailOff: false, openChip: vi.fn(), personalise: vi.fn() }));
  expect(document.querySelector(".bot-settings-hero")).toBeNull();
  expect(document.querySelectorAll("[data-bot-header-chip]")).toHaveLength(5);
});

it("r1974 shows the saved voice in the studio and plays it on the current bot's account", async () => {
  replies.config = fluxVoice;
  const payloads: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/tts/prepare") return Response.json({ ready: true, utterances: ["Sample."] });
    if (url === "/api/tts/speak") payloads.push(JSON.parse(String(init?.body)));
    return Response.json({ error: "Fixture sample ended." }, { status: 503 });
  }));
  const change = vi.fn();
  const studio = () => h(BotProfileAvatarCard, { bot: fernWithVoice as never, activeState: "idle", mascotMotion: null, onPatch: vi.fn(), onVoice: change } as never);
  const app = mount(studio());
  await settle();
  const play = document.querySelector<HTMLButtonElement>('.bot-studio-stage button[aria-label="Play Maya"]');
  expect(play?.disabled, "the current voice can be played from the studio").toBe(false);
  await act(async () => { play!.click(); });
  expect(payloads).toEqual([{ text: "Sample.", botId: "fern", voiceId: "eve", preview: true }]);
  const changeButton = [...document.querySelectorAll<HTMLButtonElement>(".bot-studio-stage button")].find(button => button.textContent === "Change");
  expect(changeButton).toBeInstanceOf(HTMLButtonElement);
  await act(async () => { changeButton!.click(); });
  expect(change).toHaveBeenCalledTimes(1);

  const pending = Promise.withResolvers<{ voices: [] }>();
  replies.nextVoices = pending.promise;
  replies.config = { tts: { ...fluxVoice.tts, routes: { speech: "openai" } } };
  app.rerender(studio());
  await settle();
  expect(document.querySelector('.bot-studio-stage button[aria-label="Play Maya"]')).toBeNull();
  pending.resolve({ voices: [] });
  await settle();
});

it("r1974 keeps long permission wording one disclosure away from the readable cards", async () => {
  mount(h(BotPermissionDefault, { bot: { autoApprove: true, fullAccess: true }, botName: "Fern",
    onThisComputer: false, onChoose: vi.fn(), onOption: vi.fn() }));
  const full = document.querySelector('[data-level-option="full"]');
  expect(full?.textContent).not.toContain("delete files outside its folder");
  const detail = [...document.querySelectorAll("details")].find((item) => item.querySelector("summary")?.textContent === "What this means");
  expect(detail?.open).toBe(false);
  const examples = [...document.querySelectorAll("table")].find((table) => table.textContent?.includes("What each level does"));
  expect(examples?.closest("details")).toBe(detail);
  await act(async () => { detail!.querySelector("summary")!.click(); });
  expect(detail?.open).toBe(true);
  expect(detail?.textContent).toContain("delete files outside its folder");
});

it("r1974 leaves an unknown payer and limit out of the model steps", () => {
  const unknown = { ...pictureBot, tasks: [], modelSelection: { instanceId: "old", model: "Saved model" }, limitBackup: { selection: { instanceId: "backup", model: "Second model" }, routines: false } };
  mount(h(ModelPart, { ctx: { bot: unknown, state: { instances: [] }, desktop: false, section: "model", dispatch: vi.fn() } as never }));
  const summary = document.querySelector("ol[aria-label='Model, at a glance']");
  expect([...summary!.querySelectorAll("li")].map((step) => step.querySelector("span")?.textContent)).toEqual(["Model", "Backup"]);
});

it("r2134 the Model card itself opens the model picker of the row below", async () => {
  const engine = { instanceId: "main", displayName: "Claude", driverKind: "claudeAgent", snapshot: { state: "available", billing: "subscription" }, models: { options: [{ id: "sonnet", label: "Sonnet" }], default: "sonnet" } };
  const bot = { ...pictureBot, tasks: [], modelSelection: { instanceId: "main", model: "sonnet" } };
  mount(h(ModelPart, { ctx: { bot, state: { instances: [engine] }, engine, desktop: false, section: "model", dispatch: vi.fn() } as never }));
  const cards = [...document.querySelectorAll<HTMLButtonElement>(".bot-model-flow li > button")];
  expect(cards.map((card) => card.closest("li")?.querySelector("span")?.textContent)).toEqual(["Model"]);
  expect(cards[0]!.getAttribute("aria-haspopup")).toBe("dialog");
  expect([...cards[0]!.querySelectorAll("span:not([aria-hidden])")].at(-1)?.textContent).toBe("Change");
  const row = document.querySelector('#bot-setting-model button[aria-haspopup="dialog"]')!;
  expect(row.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { cards[0]!.click(); });
  expect(row.getAttribute("aria-expanded")).toBe("true");
});

it("r1974 uses the local minute for a known model reset, with a weekday after today", () => {
  const localNow = new Date(2026, 11, 31, 14).getTime();
  const engine = { instanceId: "main", displayName: "Claude", driverKind: "claudeAgent", snapshot: { state: "available", billing: "subscription" }, models: { options: [{ id: "sonnet", label: "Sonnet" }], default: "sonnet" } };
  const bot = { ...pictureBot, tasks: [], modelSelection: { instanceId: "main", model: "sonnet" } };
  const view = (resetsAt: number) => {
    const account = { id: "main", name: "Claude", payer: "subscription", engines: [engine], connections: [] };
    replies.problems = {
      botProblems: new Map([[bot.id, { action: "relief", account, title: `Claude has reached its limit until ${new Date(resetsAt).toLocaleString("en")}` }]]),
      reading: { health: null }, now: localNow,
      usage: [{ instanceId: "main", status: "current", freshUntil: null, bot: null,
        windows: [{ label: "Plan", limitReached: true, resetsAt, usedPercent: 100 }] }],
    };
    return h(ModelPart, { ctx: { bot, state: { instances: [engine] }, engine, desktop: false, section: "model", dispatch: vi.fn() } as never });
  };
  const app = mount(view(new Date(2026, 11, 31, 15, 6, 37).getTime()));
  const limit = () => [...document.querySelectorAll(".bot-model-flow li")].find(step => step.querySelector("span")?.textContent === "At its limit")?.querySelector("b")?.textContent;
  expect(limit()).toBe("Until 15:06 today");
  app.rerender(view(new Date(2027, 0, 1, 15, 6, 37).getTime()));
  expect(limit()).toMatch(/^Until Fri,? 15:06$/);
  expect(() => app.rerender(view(Number.MAX_SAFE_INTEGER))).not.toThrow();
  expect(limit()).toBe("Limit reached");
});

it("r1974 quotes the sample from the picked voice in its player", async () => {
  replies.config = fluxVoice;
  mount(h(VoiceSettings, { bot: fernWithVoice as never, onPatch: vi.fn() }));
  await settle();
  const quoted = document.querySelector(".bot-voice-current q");
  expect(quoted?.textContent ?? "").toBe("Morning. Overnight I finished the report, and I left two notes for you in the thread.");
  expect(document.querySelector('.bot-voice-current button[aria-label="Play Maya"]')).toBeInstanceOf(HTMLButtonElement);
});

it("r1974 shows a Memory fact only when a bot-specific real count arrived", async () => {
  replies.memoryCount = 13;
  const app = mount(h(MemoryPart, { ctx: { bot: pictureBot, section: "memory", desktop: false } as never }));
  await settle();
  expect(document.querySelector(".bot-memory-facts")?.textContent ?? "").toContain("13");
  app.unmount();
  replies.memoryCount = 0;
  mount(h(MemoryPart, { ctx: { bot: pictureBot, section: "memory", desktop: false } as never }));
  await settle();
  expect(document.querySelector(".bot-memory-facts")).toBeNull();
});
