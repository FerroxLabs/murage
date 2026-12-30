// The bar as it is drawn for 1.0.28: what stands in it, in what order and with
// what words, and which of its buttons show that their panel is open.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

Object.assign(globalThis, { window: (globalThis as { window?: unknown }).window ?? {} });
const LAYOUT = vi.hoisted(() => ({ chips: "full", toolWords: true, settingsWords: true, toolsInMenu: false, phone: false }));
const header = vi.hoisted(() => ({
  dispatch: vi.fn(),
  state: {
    config: { features: { browser: true } },
    instances: [{ instanceId: "engine", capabilities: { browserMcp: true }, snapshot: {} }],
    computerOpen: false,
    inspectorOpen: false,
    workspacePane: { open: false },
  },
}));
vi.mock("@/state/store", () => ({ useStore: () => header }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/lib/chat-header-layout", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-header-layout")>()),
  useChatHeaderLayout: () => ({ layout: LAYOUT }),
}));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
vi.mock("./CallControls", () => ({ CallButton: () => null }));
vi.mock("./Files", () => ({ openFiles: vi.fn() }));
vi.mock("./MemoryLauncher", () => ({ MemoryLauncher: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./TaskPicker", () => ({ TaskPicker: () => null }));
const { selectComputerPanelView } = await import("@/lib/computer-panel-view");
const { ChatHeader } = await import("./ChatHeader");

beforeEach(() => {
  header.dispatch.mockClear();
  header.state.config.features.browser = true;
  header.state.instances[0].capabilities.browserMcp = true;
  header.state.computerOpen = false;
  header.state.workspacePane.open = false;
  Object.assign(LAYOUT, { toolWords: true, settingsWords: true, toolsInMenu: false, phone: false });
  selectComputerPanelView("bot", "computer");
});

function renderHeader(overrides: Partial<Bot> = {}, props: { settingsPanelOpen?: boolean } = {}) {
  const bot = {
    id: "bot", name: "Browser bot", threadId: "thread", busy: true, browserMounted: true,
    computer: "browser", browser: true, modelSelection: { instanceId: "engine", model: "model" },
    messages: [], createdAt: 1, ...overrides,
  } as Bot;
  return renderToStaticMarkup(createElement(ChatHeader, {
    bot, messages: [], mascotMotion: null, findOpen: false, onToggleFind: () => {}, settingsPanelOpen: false, onToggleSettingsPanel: () => {}, ...props,
  }));
}

/** The names of the bar's buttons, in the order they are read. */
const names = (html: string) => [...html.matchAll(/<button[^>]*?aria-label="([^"]*)"/g)].map((match) => match[1]!.replaceAll("&#x27;", "'"));
const button = (html: string, name: string) => html.match(new RegExp(`<button[^>]*aria-label="${name.replaceAll("'", "&#x27;")}"[^>]*>.*?</button>`, "s"))?.[0] ?? "";

it("holds the bot, a new chat, Files, Browser, Computer, the bot's settings and the menu, in that order, and nothing else", () => {
  const html = renderHeader({ name: "Sable", busy: false });
  expect(names(html)).toEqual([
    "Open Sable's profile", "New chat with Sable",
    "Open files: No dedicated workspace folder; files saved for this bot are listed instead.",
    "Sable's browser", "Bot's computer", "Sable's settings", "More actions",
  ]);
  for (const [name, word] of [["Sable's browser", "Browser"], ["Bot's computer", "Computer"], ["Sable's settings", "Sable&#x27;s settings"]] as const) expect(button(html, name)).toContain(`>${word}</span>`);
});

it("gives New chat its keyboard hint", () => {
  expect(renderHeader({ name: "Sable" })).toMatch(/title="New chat with Sable \((?:Ctrl\+Shift\+N|⌘⇧N)\)"/);
});

it("folds words to icons without losing a button or its name", () => {
  const wide = names(renderHeader());
  Object.assign(LAYOUT, { toolWords: false, settingsWords: false });
  const html = renderHeader();
  expect(names(html)).toEqual(wide);
  expect(html).not.toContain(">Browser</span>");
  expect(html).not.toContain("settings</span>");
  LAYOUT.toolsInMenu = true;
  expect(names(renderHeader())).toEqual(["Open Browser bot's profile", "New chat with Browser bot", "Browser bot's settings", "More actions"]);
});

it("shows which panel is open, and only that one", () => {
  const pressed = (html: string) => names(html).filter((name) => /aria-pressed="true"|aria-expanded="true"/.test(button(html, name)));
  expect(pressed(renderHeader({ busy: false }))).toEqual([]);
  header.state.computerOpen = true;
  expect(pressed(renderHeader({ busy: false }))).toEqual(["Bot's computer"]);
  header.state.computerOpen = false;
  Object.assign(header.state.workspacePane, { open: true, section: "files" });
  expect(pressed(renderHeader({ busy: false }))[0]).toMatch(/^Open files/);
  header.state.workspacePane.open = false;
  expect(pressed(renderHeader({ busy: false }, { settingsPanelOpen: true }))).toEqual(["Browser bot's settings"]);
});

it("has no Browser button where this bot has no browser of its own", () => {
  expect(names(renderHeader({ browser: false })).join()).not.toContain("bot's browser");
  header.state.config.features.browser = false;
  expect(names(renderHeader()).join()).not.toContain("bot's browser");
});

it("says a name that ends in s the English way", () => {
  expect(names(renderHeader({ name: "Numbers", busy: false }))).toEqual(expect.arrayContaining(["Numbers' browser", "Numbers' settings"]));
});

it.each(["off", "browser"] as const)("marks the browser as in use in a busy browser conversation, %s mode", computer => {
  const markup = renderHeader({ computer });
  expect(markup).toContain('data-testid="computer-button-live"');
  expect(markup).toMatch(/aria-label="Browser bot&#x27;s browser, in use now" aria-pressed="false"/);
  expect(markup).toMatch(/data-testid="computer-button-live" aria-hidden="true" class="[^"]*\bbg-success\b/);
  // Nobody knows whether the computer is being used, so its button never says so.
  expect(button(markup, "Bot's computer")).not.toContain("computer-button-live");
  expect(header.dispatch).not.toHaveBeenCalled();
  expect(header.state.computerOpen).toBe(false);
});

it.each([
  { busy: false }, { browserMounted: false }, { browserMounted: undefined }, { computer: "local" }, { computer: "vm" }, { computer: "cloud" },
  { computer: undefined }, { browser: false },
] satisfies Partial<Bot>[])("omits the live dot when the browser is not the busy place: %j", overrides => {
  const markup = renderHeader(overrides);
  expect(markup).not.toContain('data-testid="computer-button-live"');
  expect(markup).toContain('aria-label="Bot&#x27;s computer"');
  expect(markup).not.toContain("in use now");
});

it("omits the dot when browser tools are unavailable", () => {
  header.state.instances[0].capabilities.browserMcp = false;
  expect(renderHeader()).not.toContain('data-testid="computer-button-live"');
  header.state.instances[0].capabilities.browserMcp = true;
  header.state.config.features.browser = false;
  expect(renderHeader()).not.toContain('data-testid="computer-button-live"');
});

