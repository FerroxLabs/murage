// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement, Suspense } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import App from "@/App";
import { EngineSetup } from "../EngineSetup";
import { useStore, type AppSettingsSection } from "@/state/store";
import { settingsDrafts } from "@/lib/settings-drafts";
import { SETTINGS_FRAME_KEY } from "@/lib/settings-frame";
import { setSettingsMode } from "@/lib/settings-mode";
import { chatsGenHello } from "@/lib/chats-gen";
import { openCommandPalette } from "@/lib/app-events";
import { defaultPhoneSettings } from "@/lib/phone-calls";
import { readComposerDraft, setDraftSubject } from "@/lib/drafts";
import { openLayers } from "@/lib/layers";
import { TERMS_VERSION } from "@/lib/terms";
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
const puts: string[] = [];
const posts: string[] = [];
const introduction = '[data-settings-page="calls"] input[maxlength="300"]';
const keep = "[data-keep]";
const leave = '[role="alertdialog"] button:last-child';
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const ready = (selector: string) => vi.waitFor(async () => {
  await settle();
  expect(!!find(selector), selector).toBe(true);
});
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

let restore: () => void;
beforeAll(async () => {
  restore = installDOMHarness();
  await Promise.all([import("../SettingsModal"), import("../BotSettingsPane"), import("../BotTeamsSection"), import("../PhoneCallsSettings"), import("./pages/SearchImagesDictationPage")]);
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
  puts.length = 0;
  posts.length = 0;
  let phone = defaultPhoneSettings("one", "Owner");
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(url, location.href).pathname;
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
        const { action } = JSON.parse(String(init?.body));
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
        configuration: { extractorInstanceId: null, excludedThreadIds: [] }, learning: { ceiling: { input: 1000000, output: 1000000, inputUsed: 0, outputUsed: 0 } } });
      case "/api/flux-connection": return Response.json({ configured: false, choices: [], conflict: false, revision: "1" });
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

it.each([
  ["introduction", introduction, 0],
  ["recording notice", introduction, 1],
  ["owner name", '[data-settings-page="calls"] input[maxlength="80"]', 0],
] as const)("Cmd+N protects the Calls %s", async (_, selector, index) => {
  await open("calls");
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
  ["general", '[aria-labelledby="notification-settings-title"] input[type=text]'],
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
  await open("calls");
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
  await open("calls");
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
  await open("calls");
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
  await click("[data-memory-inspect]");
  const selector = '#memory-browser-heading textarea[rows="4"]';
  const field = await type(selector, "Tea");
  await click('button[data-settings-section="general"]');
  expect(find(keep)).toBeNull();
  await ready('[aria-label="Your name"]');
  expect(field.isConnected).toBe(false);
  await open("memory", "memory-browser-heading");
  await click("[data-memory-inspect]");
  await ready(selector);
  expect((find(selector) as HTMLTextAreaElement).value).toBe("Tea");
  expect(confirm).not.toHaveBeenCalled();
});

it("Ask the Chief checks the notebook once before selecting or prefilling", async () => {
  await act(async () => store.dispatch({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "memory" } }));
  await click("#bot-setting-notebook button[aria-expanded]");
  const field = await type("#bot-setting-notebook textarea", "Keep this");
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const ask = 'section[data-settings-section="memory"] [data-settings-ask-line] button';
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
  await click("#backup-open-copy");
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
