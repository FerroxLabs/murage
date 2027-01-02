// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement, Suspense } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import App from "@/App";
import { EngineSetup } from "../EngineSetup";
import { useStore, type AppSettingsSection } from "@/state/store";
import { settingsDrafts } from "@/lib/settings-drafts";
import { SETTINGS_FRAME_KEY } from "@/lib/settings-frame";
import { setSettingsMode } from "@/lib/settings-mode";
import { chatsGenHello } from "@/lib/chats-gen";
import { OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT, openCommandPalette } from "@/lib/app-events";
import { readFirstRunPhases } from "@/lib/first-run";
import { defaultPhoneSettings } from "@/lib/phone-calls";
import { readComposerDraft, setDraftSubject } from "@/lib/drafts";
import { openLayers } from "@/lib/layers";
import { TERMS_VERSION } from "@/lib/terms";
import type { SkillSummary } from "@/lib/skills-api";
import { LazyBoundary } from "../LazyBoundary";
import { cleanup, gate, installDOMHarness, mount, press, settle } from "../../testing/dom-harness";

// Observe the real store from the shell without rendering a transcript.
let store: ReturnType<typeof useStore>;
vi.mock("../ChatView", () => ({ ChatView: () => null }));
vi.mock("../ServerLifecycleBanner", () => ({ ServerLifecycleBanner: () => { store = useStore();
  const instance = store.state.instances.find(row => row.instanceId === "fuigo-setup");
  return instance ? createElement(EngineSetup, { instance }) : null; } }));

const bot = { id: "blue", name: "Blue", color: "blue", threadId: "chat", title: "", description: "", createdAt: 1,
  messages: [], skills: [], resumeCursors: {}, tasksEpoch: "E", tasksSeq: 1, recordSeq: 1, chiefOfStaff: true, chiefScope: "workspace",
  modelSelection: { instanceId: "fixture", model: "fixture" }, tasks: [{ threadId: "chat", title: "Chat", createdAt: 1, resumeCursors: {} }] };
const gen = { epoch: "fixture", rev: 1 };
let teamName: string | null;
let mcpFixture: boolean;
let learningPaused: boolean;
let reviewSkills: SkillSummary[];
const puts: string[] = [];
const posts: string[] = [];
const memoryActions: unknown[] = [];
const introduction = '[data-settings-page="calls"] input[maxlength="300"]';
const keep = "[data-keep]";
const leave = '[role="alertdialog"] button:last-child';
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const ready = (selector: string) => vi.waitFor(async () => {
  await settle();
  expect(!!find(selector), selector).toBe(true);
});
const clickCommitted = async (selector: string) => {
  await settle();
  const button = find(selector) ?? await new Promise<HTMLElement>(resolve => {
    const observer = new MutationObserver(() => {
      const target = find(selector);
      if (!target) return;
      observer.disconnect();
      resolve(target);
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    onTestFinished(() => observer.disconnect());
  });
  await act(async () => button.click());
};
const click = async (selector: string) => {
  await ready(selector);
  await act(async () => find(selector)!.click());
};
const type = async (selector: string, value: string, index = 0) => {
  await ready(selector);
  const field = document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector)[index]!;
  expect(field?.disabled, selector).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(field.value).toBe(value);
  return field;
};
const createBot = () => press("n", window, { metaKey: true });
const open = async (section: AppSettingsSection, anchor?: string) => {
  await act(async () => store.dispatch({ type: "toggleAppSettings", open: true, section, anchor }));
  await ready("[data-settings-frame]");
};
/** The caller's words sit under "Caller settings" on the Calls page, closed at first. */
const openCalls = async () => {
  await open("calls");
  const fold = await vi.waitFor(async () => {
    await settle();
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-settings-page="calls"] button[aria-expanded]')).find(item => item.textContent?.trim() === "Caller settings");
    expect(button).toBeDefined();
    return button!;
  });
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  await act(async () => fold.click());
};

let restore: () => void;
beforeAll(async () => {
  restore = installDOMHarness();
  await Promise.all([
    import("../SettingsModal"), import("../BotSettingsPane"), import("../BotTeamsSection"), import("../PhoneCallsSettings"),
    import("./pages/SearchImagesDictationPage"), import("./pages/BotDefaultsPage"), import("./pages/AboutPage"), import("./pages/MemoryPage"),
    import("./pages/BackupsPage"),
  ]);
});
afterAll(() => restore());
beforeEach(async () => {
  localStorage.setItem(SETTINGS_FRAME_KEY, "on");
  setSettingsMode("advanced");
  vi.stubGlobal("muragebox", { phoneKey: {}, setCredential: vi.fn() });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  teamName = "Team";
  mcpFixture = false;
  learningPaused = false;
  reviewSkills = [];
  puts.length = 0;
  posts.length = 0;
  memoryActions.length = 0;
  let phone = defaultPhoneSettings("one", "Owner");
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const requestUrl = new URL(url, location.href);
    const path = decodeURIComponent(requestUrl.pathname);
    if (init?.method === "PUT") puts.push(path);
    if (init?.method === "POST") posts.push(path);
    switch (path) {
      case "/api/storage": return Response.json({ freeBytes: 12345, floorBytes: 10, attachments: { bytes: 42, inProgressBytes: 0 }, files: { bytes: 0 } });
      case "/api/terms": return Response.json({ accepted: true, version: TERMS_VERSION });
      case "/api/config": return Response.json({ surface: "desktop", computer: true, features: {}, rooms: { turnTimeoutMinutes: 5 },
        box: { configured: false }, vps: { configured: true, sshAlias: "original" }, profile: { name: "Owner" }, engines: [], webSearch: { provider: "tavily" }, notifications: { quietHours: { enabled: true, start: "20:00", end: "08:00", timeZone: "UTC" } }, composio: { configured: false } });
      case "/api/instances": return Response.json({ instances: [{ instanceId: "fixture", driverKind: "claude", displayName: "Claude", enabled: true, snapshot: { state: "available" }, models: { options: [] } }] });
      case "/api/routines": return Response.json({ routines: [], runs: [] });
      case "/api/webhooks": return Response.json({ webhooks: [] });
      case "/api/bots": return Response.json(init?.method === "POST" ? { bot: { ...bot, id: "new", threadId: "next" } } : { bots: [bot], groups: [], tasksEpoch: "E", removed: [], removedGroups: [], roomClock: 1 });
      case "/api/settings/payer/choices": return Response.json({ bots: [{ id: bot.id, confirmed: true, chats: [] }] });
      case "/api/bots/blue/memory": return Response.json({ text: "Notes", revision: "1", topics: [] });
      case "/api/phone-calls/status": return Response.json({ supported: true, keyPresent: true, active: { revision: 1, settings: phone }, olderScheduled: [] });
      case "/api/phone-calls/settings":
        if (String(init?.body).includes("Try again")) return Response.json({ error: "Unavailable" }, { status: 400 });
        phone = JSON.parse(String(init?.body));
        return Response.json({ revision: 2 });
      case "/api/slack/status":
      case "/api/discord/status": return Response.json({ state: "idle", configured: true, appConfigured: true, botConfigured: true, paired: false, enabled: false, requiresRevoke: false, busy: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, error: null, nextRetryAt: null });
      case "/api/images/library": return Response.json({ blocks: [{ id: "one", name: "One", version: 1, chars: 4, scope: "workspace" }], packs: [] });
      case "/api/images/prompt-blocks/one": return Response.json({ block: { text: "Text" } });
      case "/api/memory/action": {
        const request = JSON.parse(String(init?.body));
        const { action } = request;
        memoryActions.push(request);
        const record = { id: "coffee", version: 1, scopeId: "workspace", kind: "fact", text: "Coffee", assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1, validTo: null };
        if (action === "inspect") return Response.json({ record, lineage: [], evidence: [] });
        if (action === "list") return Response.json({ records: [record], scopeIds: ["workspace"] });
        return Response.json({ bindings: [], notes: [], waiting: [], items: [], links: [], events: [], records: [] });
      }
      case "/api/memory/status": return Response.json({
        mode: "active", model: { state: "ready", bundled: true }, semantic: { state: "ready", done: 1, total: 1 },
        records: { candidate: 0, active: 1, archived: 0, superseded: 0, deleted: 0 },
        scopes: [{ id: "workspace", kind: "workspace", ownerKey: "owner", label: "All bots" }],
        backlog: { pending: 0, deferred: 0, failed: 0, leased: 0 }, deletion: { pending: 0 }, extractors: [],
        configuration: { extractorInstanceId: null, excludedThreadIds: [] }, learning: { revision: 1, ceiling: { input: 1000000, output: 1000000, inputUsed: learningPaused ? 1000000 : 0, outputUsed: 0, paused: learningPaused } } });
      case "/api/flux-connection": return Response.json({ configured: false, choices: [], conflict: false, revision: "1" });
      case "/api/skills": return Response.json({ yours: reviewSkills, builtins: [] });
      case "/api/skills/query": return Response.json({ rid: requestUrl.searchParams.get("rid"),
        yours: reviewSkills.filter(skill => requestUrl.searchParams.get("show") !== "onBots" || skill.usedBy.some(bot => bot.enabled)),
        rows: [], total: 0, facets: [], next: null });
      case "/api/skills/collection:field-notes": {
        const skill = reviewSkills.find(skill => skill.ref === "collection:field-notes")!;
        return Response.json({ ...skill, bots: [{ botId: "blue", botName: "Blue", canUseSkills: true, enabled: skill.usedBy.length > 0 }],
          text: "", files: [], skipped: [], scan: { verdict: "review", findings: [], contentHash: "fixture-review" } });
      }
      case "/api/skills/collection:field-notes/bots/blue": {
        const skill = reviewSkills.find(skill => skill.ref === "collection:field-notes")!;
        const request = JSON.parse(String(init?.body ?? "{}"));
        if (init?.method !== "PUT" || request.on !== true || request.acknowledged !== "fixture-review") return Response.json({}, { status: 400 });
        skill.usedBy = [{ botId: "blue", botName: "Blue", enabled: true }];
        return Response.json({ skill });
      }
      case "/api/mcp/servers": return Response.json({ servers: mcpFixture ? [
        { name: "Notes", command: "notes-fixture", args: [], envKeys: [], enabled: true },
      ] : [] });
      case "/api/mcp/servers/Notes/test": return Response.json({ ok: true, tools: [], toolCount: 0 });
      case "/api/local-models": return Response.json({ servers: [], looked: [], checkedAt: 1 });
      case "/api/owner/timezone": return Response.json({ timeZone: "UTC", chosen: false, computerTimeZone: "UTC" });
      case "/api/about-me": return Response.json({ text: "<table></table>", saved: true, chars: 0, maxChars: 4000 });
      case "/api/browser-extension/clients": return Response.json({ enabled: true, profiles: [{ profileId: "one", browser: "Browser" }], clients: [] });
      case "/api/bots/blue/sharing":
        if (!teamName) return Response.json({ error: "Teams unavailable" }, { status: 400 });
        return Response.json({ enabled: true, shareable: false, home: { name: teamName }, sharedWith: { mode: "none", teams: [] }, teams: [], load: [], skills: [] });
      case "/api/bots/blue/general-notes": return Response.json({ text: "Notes", revision: "1" });
      case "/api/projects/new-options": return Response.json({ members: [bot] });
      case "/api/projects": return Response.json({ error: "Unavailable" }, { status: 400 });
      case "/api/house-rules": return Response.json({ text: "<table></table>", enabled: true, isDefault: false });
      case "/api/search": return Response.json({ gen, hits: [{ botId: bot.id, threadId: bot.threadId, name: bot.name, messageId: "m1", onActivePath: true, snippet: "sample", matchStart: 0, matchLength: 6 }] });
      default: return Response.json({ bots: [], groups: [], items: [], skills: [], devices: [], profiles: [], entries: [], notices: [], active: [], counts: {}, connections: [], memories: [], teams: [] });
    }
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => { mount(createElement(App)); });
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  vi.useRealTimers();
  await settle();
  await vi.waitFor(async () => { await settle(); expect([store?.state.settingsFrame, store?.state.bots.length]).toEqual([true, 1]); });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  store = undefined!;
  settingsDrafts.clear();
  setDraftSubject();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the chat rail mounted and takes it out of the tab order until Back", async () => {
  await ready('[data-sidebar-bot-row="blue"]');
  const railRow = find('[data-sidebar-bot-row="blue"]')!;
  await open("general");
  expect(railRow.closest("[inert]")).not.toBeNull();
  await click("[data-settings-back]");
  expect(railRow.isConnected).toBe(true);
  expect(railRow.closest("[inert]")).toBeNull();
});

it("only offers a ready update in the header and opens its existing controls", async () => {
  type UpdaterState = import("@/lib/updater").UpdaterState;
  const listeners = new Set<(state: UpdaterState) => void>();
  Object.assign(window.muragebox!, { updater: { onState: (listener: (state: UpdaterState) => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  } } });
  const send = (state: UpdaterState) => listeners.forEach(listener => listener(state));
  await open("general");
  const update = () => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-settings-frame] header button"))
    .find(button => button.getAttribute("aria-label") === "Update ready");
  await act(async () => send({ status: "available", version: "1.0.30" }));
  expect(update()).toBeUndefined();
  await act(async () => send({ status: "downloaded", version: "1.0.30" }));
  expect(update()).toBeDefined();
  await act(async () => update()!.click());
  expect(store.state.appSettingsSection).toBe("about");
  await ready("#updates-heading");
});

it.each([
  ["What's new", "#whats-new-heading button", OPEN_WHATS_NEW_EVENT],
  ["Keyboard shortcuts", "#shortcuts-heading button", OPEN_SHORTCUTS_EVENT],
  ["Set up again", "#setup-heading button", null],
] as const)("%s waits for the Settings draft decision", async (_label, target, typeOfEvent) => {
  const started = readFirstRunPhases().requests;
  const show = vi.fn();
  if (typeOfEvent) window.addEventListener(typeOfEvent, show);
  const opens = () => typeOfEvent ? show.mock.calls.length : readFirstRunPhases().requests - started;
  try {
    await open("rules");
    await type('[data-settings-page="rules"] textarea', "Keep this change");
    await open("about");
    await click(target);
    expect(opens()).toBe(0);
    await click(keep);
    expect(opens()).toBe(0);
    expect(find("[data-settings-frame]")).not.toBeNull();
    await click(target);
    await click(leave);
    expect(opens()).toBe(1);
    expect(find("[data-settings-frame]")).toBeNull();
  } finally {
    if (typeOfEvent) window.removeEventListener(typeOfEvent, show);
  }
});

it.each([
  ["introduction", introduction, 0],
  ["recording notice", introduction, 1],
  ["owner name", '[data-settings-page="calls"] input[maxlength="80"]', 0],
] as const)("Cmd+N protects the Calls %s", async (_, selector, index) => {
  await openCalls();
  const field = await type(selector, "New words", index);
  createBot();
  expect(!!find(keep)).toBe(true);
  await click(keep);
  expect([field.isConnected, field.value, posts.includes("/api/bots")]).toEqual([true, "New words", false]);
  createBot();
  await click(leave);
  expect([!!find("[data-settings-frame]"), posts.filter(path => path === "/api/bots").length]).toEqual([false, 1]);
});

it.each<[AppSettingsSection, string, (string | (() => Promise<void>))?, string?, string?]>([
  ["general", '[aria-label="Your name"]'],
  ["general", '[aria-label="Quiet hours time zone"]'],
  ["rules", "#room-turn-timeout-input", "", "7"],
  ["models", '[aria-label="Connection name (optional)"]', undefined, undefined, "models-heading"],
  ["models", '[aria-label="Server address"]', '[data-setting-control="local-models-heading"]', undefined, "local-models-heading"],
  ["webSearch", "#tavily-search-key"],
  ["webSearch", "[data-image-library] input", "#images-tab-library"],
  ["webSearch", "[data-image-library] textarea", "#images-tab-library"],
  ["usage", '[aria-describedby="memory-limit-read-current"]', '[data-setting-control="memory-limit-heading"]', "4"],
  ["computer", '[aria-label="Self-hosted VPS SSH config alias"]'],
  ["browser", 'input[placeholder="Claude Code"]'],
  ["messaging", '[name="slack-app-token"]'],
  ["messaging", '[name="discord-bot-token"]'],
  ["messaging", '[name="slack-teamId"]'],
  ["messaging", '[name="discord-applicationId"]'],
  ["models", '[data-setting-control="paste-any-keys"]', undefined, undefined, "paste-any-keys"],
  ["models", '[aria-label="Model API key"]', undefined, undefined, "models-heading"],
  ["models", 'input[placeholder="Leave blank for a new isolated directory"]', '[data-setting-control="claude-accounts-heading"]', undefined, "claude-accounts-heading"],
  ["computer", 'input[data-setting-control="vps-heading"]'],
  ["general", 'input[data-setting-control="time-zone-heading"]'],
  ["mcp", "#mcp-add-input", async () => {
    const add = await vi.waitFor(async () => {
      await settle();
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-mcp-embedded] button")).find(b => b.textContent?.trim() === "Add a server");
      expect(button).toBeDefined();
      expect(button!.disabled).toBe(false);
      return button!;
    });
    await act(async () => add.click());
  }],
  ["models", 'input[name="flux-router-key"]'],
  ["about", '[data-setting-control="news-heading"]', undefined, undefined, "news-heading"],
])("protects %s edits in %s", async (page, selector, show, value = "edited", anchor) => {
  await open(page, anchor);
  if (typeof show === "function") await show();
  else if (show) await click(show);
  const field = await type(selector, value);
  await click("[data-settings-back]");
  expect(!!find(keep)).toBe(true);
  await click(keep);
  expect([field.isConnected, field.value]).toEqual([true, value]);
});

it("protects the bot's general notes", async () => {
  await act(async () => store.dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "teams" } }));
  await ready("#bot-setting-teams");
  const field = await type('textarea[aria-labelledby="teams-general-notes"]', "Updated notes");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await click("[data-settings-back]");
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledWith("Discard unsaved changes and close bot settings?");
  expect([field.isConnected, field.value]).toEqual([true, "Updated notes"]);
});

it.each(["saved", "reverted"])("does not ask for %s Calls text", async outcome => {
  await openCalls();
  await type(introduction, "New words");
  if (outcome === "saved") {
    const save = Array.from(document.querySelectorAll("button")).find(item => item.textContent === "Save settings")!;
    await act(async () => save.click());
    expect(document.body.textContent).toContain("Settings saved.");
  } else await type(introduction, "");
  await click("[data-settings-back]");
  expect(find("[data-settings-frame]")).toBeNull();
});

it("retains a failed Calls save until the owner decides", async () => {
  await openCalls();
  const field = await type(introduction, "Try again");
  const save = Array.from(document.querySelectorAll("button")).find(item => item.textContent === "Save settings")!;
  await act(async () => save.click());
  expect(find('[data-settings-page="calls"] [role="alert"]')).toBeTruthy();
  createBot();
  expect(!!find(keep)).toBe(true);
  await click(keep);
  expect([field.isConnected, field.value]).toEqual([true, "Try again"]);
});

it("keeps local edits when a page change is declined", async () => {
  await openCalls();
  const field = await type(introduction, "Keep this");
  await click('button[data-settings-section="general"]');
  expect(!!find(keep)).toBe(true);
  await click(keep);
  expect([field.isConnected, field.value]).toEqual([true, "Keep this"]);
  await click('button[data-settings-section="general"]');
  await click(leave);
  await ready('[aria-label="Your name"]');
  await click("[data-settings-back]");
  expect(find("[data-settings-frame]")).toBeNull();
});

it("validates New Project before leaving Settings", async () => {
  await open("rules");
  const field = await type('[data-settings-page="rules"] textarea', "Keep this");
  await click("[aria-controls=sidebar-create-options]");
  const project = await vi.waitFor(async () => {
    await settle();
    const item = Array.from(document.querySelectorAll<HTMLElement>("[data-create-menu] button")).find(item => /new project/i.test(item.textContent!));
    expect(item).toBeDefined();
    return item!;
  });
  await act(async () => project.click());
  const submit = 'button[form="project-new-form"]';
  await type("#project-new-form input", "   ");
  await click(submit);
  expect([!!find(keep), !!find('[role="dialog"] [role="alert"]'), field.isConnected]).toEqual([false, true, true]);
  await type("#project-new-form input", "Plan a launch");
  await click(submit);
  await click(keep);
  expect([field.value, posts.includes("/api/projects")]).toEqual(["Keep this", false]);
  await click(submit);
  await click(leave);
  expect([field.isConnected, posts.filter(path => path === "/api/projects").length]).toEqual([false, 1]);
});

it("puts the leave question above the palette and focuses the message on Leave", async () => {
  await open("rules");
  await type('[data-settings-page="rules"] textarea', "Keep this");
  await act(async () => { chatsGenHello(gen); openCommandPalette("sample"); });
  await ready('[aria-label="Command palette"] mark');
  const hit = '[aria-label="Command palette"] mark';
  await click(hit);
  expect(openLayers()[0]?.name).toBe("settings-leave");
  await click(keep);
  expect(store.state.focusMessage).toBeFalsy();
  await click(hit);
  await click(leave);
  expect(store.state.focusMessage?.messageId).toBe("m1");
});

it("changing Settings pages never asks for a memory correction and restores it on return", async () => {
  const confirm = vi.fn(() => true);
  vi.stubGlobal("confirm", confirm);
  await open("memory", "memory-browser-heading");
  await clickCommitted("#memory-browser-heading [data-memory-inspect]");
  const selector = '#memory-browser-heading textarea[rows="4"]';
  const field = await type(selector, "Tea");
  await click('button[data-settings-section="general"]');
  expect(find(keep)).toBeNull();
  await ready('[aria-label="Your name"]');
  expect(field.isConnected).toBe(false);
  await open("memory", "memory-browser-heading");
  await clickCommitted("#memory-browser-heading [data-memory-inspect]");
  await ready(selector);
  expect((find(selector) as HTMLTextAreaElement).value).toBe("Tea");
  expect(confirm).not.toHaveBeenCalled();
});

it("Ask the Chief checks the notebook once before selecting or prefilling", async () => {
  await act(async () => store.dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "memory" } }));
  await click("#bot-setting-notebook button[aria-expanded]");
  const field = await type("#bot-setting-notebook textarea", "Keep this");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const ask = 'footer [data-settings-ask-line] a[href="#open=bot:blue&compose=1"]';
  setDraftSubject("owner");
  const draft = () => readComposerDraft("bot:blue:chat").text;
  const before = draft();
  await click(ask);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect([field.isConnected, draft()]).toEqual([true, before]);
  confirm.mockClear().mockReturnValue(true);
  await click(ask);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(field.isConnected).toBe(false);
  expect(draft()).toContain("Where in Settings");
});

it("lands on Storage with an unsaved off-site destination still editable and protected on Back", async () => {
  Object.assign(window.muragebox!, { backupRemote: { status: async () => ({ supported: true, pending: false, configured: false, state: "unconfigured" }) } });
  await open("backups");
  await clickCommitted("#backup-open-copy");
  await click("#backup-offsite-details fieldset + button");
  const field = await type("#backup-offsite-details input", "Second disk");
  const storage = async () => {
    await type("[data-settings-search] input", "Storage");
    await click('[data-settings-result="backups.storage"]');
  };
  await storage();
  await ready("#storage-heading");
  expect([field.isConnected, field.value, !!find(keep)]).toEqual([true, "Second disk", false]);
  await click("[data-settings-back]");
  expect(!!find(keep)).toBe(true);
  await click(keep);
  expect([field.isConnected, field.value]).toEqual([true, "Second disk"]);
  await click("[data-settings-back]");
  await click(leave);
  expect(field.isConnected).toBe(false);
});

it("Fuigo setup opens the Flux key editor on Flux Router", async () => {
  await act(async () => store.dispatch({ type: "instances", instances: [{
    instanceId: "fuigo-setup", driverKind: "fuigoAgent", displayName: "Fuigo",
    models: { default: "", options: [] }, snapshot: { state: "available", authenticated: false },
  }] }));
  const button = [...document.querySelectorAll("button")].find(node => node.textContent === "Open Flux Router");
  expect(button).toBeDefined();
  await act(async () => button!.click());
  await ready('[data-setting-control="flux-router-heading"]');
  await settle();
  expect(!!find('input[name="flux-router-key"]')).toBe(true);
});

it.each([
  ['[aria-label="Your name"]', "New name", "/api/config"],
  ['[aria-label="Your email"]', "new@example.com", "/api/config"],
  ['input[data-setting-control="time-zone-heading"]', "Europe/Paris", "/api/owner/timezone"],
])("leaving a focused %s makes no write", async (selector, value, path) => {
  await open("general");
  const field = await type(selector, value);
  await act(async () => field.focus());
  await click("[data-settings-back]");
  await ready(keep);
  await click(keep);
  expect([puts.includes(path), field.value]).toEqual([false, value]);
  await act(async () => { field.focus(); find("[data-settings-back]")!.focus(); });
  await click("[data-settings-back]");
  await click(leave);
  expect(puts.includes(path)).toBe(false);
});

const changeDestination = async () => {
  Object.assign(window.muragebox!, { backupRemote: { status: async () => ({
    configured: true, supported: true, pending: false, state: "disconnected", revision: 1, remoteRef: "copy", kind: "sftp",
    sftp: { host: "storage.example", port: 22, folder: "copies", user: "backup", publicKey: ["ssh-ed25519", btoa("fixture"), "murage-backup"].join(" ") },
  }) } });
  await open("backups");
  await click("#backup-open-copy");
  await click("#backup-offsite-details button[aria-expanded=false]");
  const change = Array.from(document.querySelectorAll("button")).find(item => item.textContent === "Change destination")!;
  await act(async () => change.click());
  await click("#backup-offsite-details fieldset + button");
  const folder = '#backup-offsite-details input[placeholder="murage-backups"]';
  await ready(folder);
  expect((find(folder) as HTMLInputElement).value).toBe("copies");
  return folder;
};

it.each(["opened", "reverted", "edited"])("compares the %s destination with its opening values", async state => {
  const folder = await changeDestination();
  if (state !== "opened") await type(folder, "new");
  if (state === "reverted") await type(folder, "copies");
  await click("[data-settings-back]");
  expect([!!find(keep), !!find("[data-settings-frame]")]).toEqual([state === "edited", state === "edited"]);
});

it("keeps Teams notes across section changes", async () => {
  await act(async () => store.dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "teams" } }));
  const notes = 'textarea[aria-labelledby="teams-general-notes"]';
  await type(notes, "Updated notes");
  const menu = Array.from(document.querySelectorAll<HTMLElement>("[data-bot-settings-pane] nav button"));
  await act(async () => menu.find(item => item.textContent === "History")!.click());
  await ready('[data-settings-section="teams"][hidden]');
  const teams = menu.find(item => item.textContent === "Teams")!;
  await act(async () => teams.click());
  await ready(notes);
  expect((find(notes) as HTMLTextAreaElement).value).toBe("Updated notes");
});

it("protects the next paste after a finished review", async () => {
  await open("memory");
  const paste = '[data-testid="learn-about-me"] textarea[placeholder]';
  await type(paste, "Short answers");
  const review = Array.from(document.querySelectorAll("button")).find(item => item.textContent === "Review what it found")!;
  await act(async () => review.click());
  await click('[data-lam-status="waiting"] button:last-child');
  await ready('[data-lam-status="skipped"]');
  const field = await type(paste, "Another preference");
  await click("[data-settings-back]");
  expect(!!find(keep)).toBe(true);
  await click(keep);
  expect([field.isConnected, field.value]).toEqual([true, "Another preference"]);
  await type(paste, "Short answers");
  await click("[data-settings-back]");
  expect(!!find("[data-settings-frame]")).toBe(false);
});

it.each([
  ['[aria-label="Your name"]', "New name", "/api/config"],
  ['input[data-setting-control="time-zone-heading"]', "Europe/Paris", "/api/owner/timezone"],
])("still saves %s when moving to another field", async (selector, value, path) => {
  await open("general");
  const field = await type(selector, value);
  await act(async () => { field.focus(); find('[aria-label="Your email"]')!.focus(); });
  expect(puts.filter(item => item === path)).toHaveLength(1);
});

it.each([
  ["rules", '[data-settings-page="rules"] textarea'],
  ["general", 'textarea[aria-label="About me"]'],
  ["general", '[aria-label="Your name"]'],
] as const)("a preload failure leaves %s typing in %s alone", async (page, selector) => {
  const { installChunkReload } = await import("@/lib/chunk-reload");
  const reload = vi.fn(), setItem = vi.fn();
  const stop = installChunkReload({ target: window, storage: () => ({ getItem: () => null, setItem }), reload, now: Date.now });
  const fail = () => window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
  try {
    await open(page);
    const field = await type(selector, "Part way through");
    expect(fail()).toBe(true);
    await settle();
    expect([reload.mock.calls.length, setItem.mock.calls.length]).toEqual([0, 0]);
    expect(field.value).toBe("Part way through");
    await click("[data-settings-back]");
    await click(leave);
    expect(fail()).toBe(true);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
  } finally { stop(); }
});

it.each(["companion", "skills"] as const)("recovers from a failed %s import with House rules intact", async page => {
  const { SETTINGS_V10_PAGE_LOADERS } = await import("./page-registry");
  const load = vi.spyOn(SETTINGS_V10_PAGE_LOADERS, page).mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"));
  const rules = '[data-settings-page="rules"] textarea';
  await open("rules");
  await type(rules, "Part way through");
  await click(`button[data-settings-section="${page}"]`);
  const retry = `[data-settings-page="${page}"] [role="alert"] button`;
  await ready(retry);
  expect(find(retry)!.textContent).toBe("Try again");
  if (page === "companion") {
    await click(retry);
    expect(load).toHaveBeenCalledTimes(2);
    await ready("#companion-heading");
    expect(!!find(retry)).toBe(false);
  }
  await click('button[data-settings-section="rules"]');
  await ready(rules);
  expect((find(rules) as HTMLTextAreaElement).value).toBe("Part way through");
  expect(!!find('[data-settings-page="rules"] [role="alert"] button')).toBe(false);
});


it.each(["s3", "sftp"])("protects the hidden %s draft until reverted", async kind => {
  const folder = await changeDestination();
  const select = async (value: string) => {
    const where = Array.from(document.querySelectorAll("#backup-offsite-details button")).find(item => item.textContent === "Where")!;
    await act(async () => (where as HTMLButtonElement).click());
    await click(`input[name="offsite-kind"][value="${value}"]`);
    await click("#backup-offsite-details fieldset + button");
  };
  const other = kind === "s3" ? "sftp" : "s3";
  const field = kind === "s3" ? '#backup-offsite-details input[type="password"]' : folder;
  if (kind === "s3") await select(kind);
  await type(field, "edited");
  await select(other);
  await click("[data-settings-back]");
  expect(!!find(keep)).toBe(true);
  await click(keep);
  await select(kind);
  expect((find(field) as HTMLInputElement).value).toBe("edited");
  await type(field, kind === "s3" ? "" : "copies");
  await select(other);
  await click("[data-settings-back]");
  expect(find("[data-settings-frame]")).toBeNull();
});

it("protects pinning the computer zone until saved", async () => {
  await open("general");
  const zone = 'input[data-setting-control="time-zone-heading"]';
  await type(zone, "U");
  const field = await type(zone, "UTC");
  await act(async () => { field.focus(); find("[data-settings-back]")!.focus(); });
  await click("[data-settings-back]");
  expect([!!find(keep), puts.includes("/api/owner/timezone")]).toEqual([true, false]);
  await click(keep);
  press("Enter", field);
  await settle();
  expect(puts.filter(path => path === "/api/owner/timezone")).toHaveLength(1);
  await click("[data-settings-back]");
  expect(find("[data-settings-frame]")).toBeNull();
});

const openWindow = async () => {
  localStorage.setItem(SETTINGS_FRAME_KEY, "off");
  await act(async () => store.dispatch({ type: "toggleAppSettings", open: true, section: "general" }));
  await ready(".settings-dialog");
};

it.each(["window", "frame"])("profile Enter in the %s", async surface => {
  if (surface === "window") await openWindow();
  else await open("general");
  const field = await type('[aria-label="Your name"]', "Updated");
  await act(async () => field.focus());
  press("Enter", field);
  await settle();
  expect(puts.filter(path => path === "/api/config")).toHaveLength(surface === "window" ? 0 : 1);
  if (surface === "window") {
    await act(async () => field.blur());
    expect(puts.filter(path => path === "/api/config")).toHaveLength(1);
  }
});

it.each([
  ["window", "success"], ["window", "failure"], ["frame", "success"], ["frame", "failure"],
])("refreshes Teams in the %s after %s", async (surface, initial) => {
  if (surface === "window") localStorage.setItem(SETTINGS_FRAME_KEY, "off");
  if (initial === "failure") teamName = null;
  await act(async () => store.dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "teams" } }));
  await ready(surface === "window" ? ".settings-dialog" : "[data-settings-frame]");
  const panel = "#bot-setting-teams";
  const notes = 'textarea[aria-labelledby="teams-general-notes"]';
  await vi.waitFor(async () => {
    await settle();
    expect(find(panel)?.textContent).toContain(initial === "success" ? "home team is Team." : "Teams unavailable");
  });
  if (initial === "success") await type(notes, "My changes");
  const section = async (label: string) => {
    const menu = Array.from(document.querySelectorAll<HTMLElement>("[data-bot-settings-pane] nav button"));
    await act(async () => menu.find(item => item.textContent === label)!.click());
  };
  await section("History");
  teamName = "Updated";
  await section("Teams");
  await settle();
  expect(find(panel)?.textContent).toContain("home team is Updated.");
  expect(find(panel)?.textContent).not.toContain("Teams unavailable");
  expect((find(notes) as HTMLTextAreaElement).value).toBe(surface === "frame" && initial === "success" ? "My changes" : "Notes");
});

it.each(['[aria-label="Your name"]', 'textarea[aria-label="About me"]'])("window reload after preload failure respects shared drafts in %s", async selector => {
  const { installChunkReload } = await import("@/lib/chunk-reload");
  await openWindow();
  await type(selector, "Part way through");
  const reload = vi.fn(), setItem = vi.fn();
  const stop = installChunkReload({ target: window, storage: () => ({ getItem: () => null, setItem }), reload, now: Date.now });
  try {
    const fail = () => window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
    expect(fail()).toBe(true);
    if (selector.startsWith("textarea")) {
      await settle();
      expect([reload.mock.calls.length, setItem.mock.calls.length]).toEqual([0, 0]);
      expect((find(selector) as HTMLTextAreaElement).value).toBe("Part way through");
      await type(selector, "<table></table>");
      expect(fail()).toBe(true);
    }
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(setItem.mock.calls).toEqual([
      [expect.stringMatching(/^murage-chunk-reload-chat:/), bot.id],
      ["murage-chunk-reload-at", expect.stringMatching(/^\d+$/)],
    ]);
  } finally { stop(); }
});

it("window retry reloads only after unsaved words are reverted", async () => {
  await openWindow();
  await type('textarea[aria-label="About me"]', "Part way through");
  const panel = gate(), reload = vi.fn();
  const { container } = mount(createElement(LazyBoundary, {
    inline: true, onRetry: panel.retry, reload,
    children: createElement(Suspense, null, createElement(panel.Component)),
  }));
  await panel.rejectChunk();
  await act(async () => container.querySelector("button")!.click());
  await settle();
  expect(reload).not.toHaveBeenCalled();
  expect((find('textarea[aria-label="About me"]') as HTMLTextAreaElement).value).toBe("Part way through");
  await type('textarea[aria-label="About me"]', "<table></table>");
  await act(async () => container.querySelector("button")!.click());
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
});

function pageButton(section: AppSettingsSection, label: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>(`[data-settings-page="${section}"] button`))
    .find(button => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label && !button.closest("[hidden]"));
}

it("Memory opens learning history on demand", async () => {
  await open("memory");
  await ready("#memory-how-heading");
  const history = pageButton("memory", "See all");
  expect(history, "See all opens the learning history").toBeDefined();
  await act(async () => history!.click());
  await ready('#memory-learned-heading select:not([hidden])');
  expect(find("#memory-learned-heading select")?.closest("[hidden]")).toBeNull();
});

it("Memory shows its monthly pause and recovery in the overview without opening a row", async () => {
  learningPaused = true;
  setSettingsMode("simple");
  await open("memory");
  await ready("#memory-status-heading");
  const notice = find("#memory-status-heading")!.closest(".lk-notice")!;
  expect(notice.textContent).toContain("Learning paused: it reached this month's learning limit.");
  expect(notice.getAttribute("data-tone")).toBe("warn");
  const raise = pageButton("memory", "Raise it");
  expect(raise?.closest(".lk-notice")).toBe(notice);
  await act(async () => raise!.click());
  expect(memoryActions).toContainEqual({ action: "configure", ceiling: { input: 2000000, output: 2000000 }, learningRevision: 1 });
});

it("Rules opens the existing editor from Edit rules", async () => {
  await open("rules");
  await ready("#house-rules-heading");
  const edit = pageButton("rules", "Edit rules");
  expect(edit, "Edit rules opens the House rules editor").toBeDefined();
  await act(async () => edit!.click());
  await ready('#house-rules-heading textarea');
  expect(find("#house-rules-heading textarea")?.closest("[hidden]")).toBeNull();
});

it("Skills opens the skill check explanation on demand", async () => {
  await open("skills");
  await ready("#skill-scan-rules-heading");
  const rules = pageButton("skills", "Show the rules");
  expect(rules, "Show the rules opens the skill check explanation").toBeDefined();
  await act(async () => rules!.click());
  await ready('#skill-scan-rules-heading ul');
  expect(find("#skill-scan-rules-heading ul")?.closest("[hidden]")).toBeNull();
});

const pendingSkill: SkillSummary = { ref: "collection:field-notes", name: "Field notes", description: "Keep short notes.",
  kind: "collection", verdict: "review", source: "Imported", usedBy: [] };
const skillMark = '[data-settings-section="skills"] [data-settings-problem-count]';

it("counts each pending Skills review in the sidebar", async () => {
  reviewSkills = [{ ...pendingSkill }, { ...pendingSkill, ref: "collection:status-brief", name: "Status brief" }];
  await open("skills");
  await ready(skillMark);
  expect(find(skillMark)?.dataset.settingsProblemCount).toBe("2");
});

it("clears the Skills sidebar mark after confirming the last review in place", async () => {
  reviewSkills = [{ ...pendingSkill }];
  await open("skills");
  await ready(skillMark);
  await vi.waitFor(() => expect(pageButton("skills", "Review")).toBeDefined());
  await act(async () => pageButton("skills", "Review")!.click());
  const row = () => [...document.querySelectorAll<HTMLButtonElement>('[data-settings-page="skills"] li button')]
    .find(button => button.textContent?.startsWith("Field notes"));
  await vi.waitFor(() => expect(row()).toBeDefined());
  await act(async () => row()!.click());
  await click('[role="switch"][aria-label="Use Field notes with Blue"]');
  await click('[role="alertdialog"][aria-label="Use this skill anyway?"] button:first-child');
  await ready('[role="switch"][aria-label="Stop using Field notes with Blue"][aria-checked="true"]');
  await vi.waitFor(() => expect(find(skillMark)).toBeNull());
  expect(store.state.appSettingsSection).toBe("skills");
});

it("MCP shows Check again with the expanded server details", async () => {
  mcpFixture = true;
  await open("mcp");
  const server = await vi.waitFor(() => {
    const button = pageButton("mcp", "Notes");
    expect(button).toBeDefined();
    return button!;
  });
  await act(async () => server.click());
  expect(find("[data-mcp-embedded] code")?.textContent).toBe("notes-fixture");
  const check = pageButton("mcp", "Check again");
  expect(check, "Check again is in the open server details").toBeDefined();
  await act(async () => check!.click());
  expect(posts).toContain("/api/mcp/servers/Notes/test");
});

it("Web tools opens the tool inventory from its summary", async () => {
  await open("tools");
  await ready("#search-settings-heading");
  const show = pageButton("tools", "Show all 21");
  expect(show, "Show all opens the built-in tools inventory").toBeDefined();
  await act(async () => show!.click());
  expect(find('[data-tool-row="computer"] button')?.closest("[hidden]")).toBeNull();
});

it("Computer puts the Full access and screen consent rows under Show more", async () => {
  await open("computer");
  await ready("#default-computer-heading");
  const more = pageButton("computer", "Show more");
  expect(more, "Show more opens the two additional computer rows").toBeDefined();
  await act(async () => more!.click());
  expect(pageButton("computer", "Saved choices for screen access")).toBeDefined();
});

it("Browser opens the existing browser grants from the bot list", async () => {
  await open("browser");
  await ready("#browser-settings-heading");
  const bots = pageButton("browser", "1 bot");
  expect(bots, "The bot count opens browser grants").toBeDefined();
  await act(async () => bots!.click());
  expect(find('[data-testid="browser-grant-blue"] [role="switch"]')?.closest("[hidden]")).toBeNull();
});

it("Memory opens saved notes without claiming a note needs review", async () => {
  await open("memory");
  await ready("#memory-notes-heading");
  const row = find("#memory-notes-heading");
  expect(row?.textContent).toContain("Saved notes");
  expect(row?.textContent).not.toContain("Notes waiting for you");
  const opener = row?.querySelector("button");
  expect(opener?.textContent).toBe("Show");
  await act(async () => opener!.click());
  expect(row?.querySelector('[data-testid="memory-notes"]')?.closest("[hidden]")).toBeNull();
});

it("does not call a local server Ready after it stopped and Local models was visited", async () => {
  let status = "running";
  const answer = fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => new URL(url, location.href).pathname !== "/api/local-models" ? answer(url, init)
    : Response.json({ servers: [{ id: "ollama", label: "Ollama", kind: "ollama", source: "found", status, address: "http://127.0.0.1:11434/v1", models: [] }], looked: [], checkedAt: 1 }));
  await open("overview");
  await vi.waitFor(async () => { await settle(); expect(find("[data-settings-home]")?.textContent).toContain("http://127.0.0.1:11434Ready"); });
  await click('[data-settings-section="localModels"]');
  await ready('[data-settings-page="localModels"]');
  status = "not-answering";
  await click('[data-settings-section="overview"]');
  await ready("[data-settings-home]");
  expect(find("[data-settings-home]")!.textContent).not.toMatch(/11434Ready|Nothing needs you/);
});
