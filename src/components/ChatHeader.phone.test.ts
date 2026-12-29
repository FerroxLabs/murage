// @vitest-environment jsdom
// The phone chat header: a back circle, the bot's name pill and one round
// "..." menu. The model, the bot's computer and the bot's profile move into
// that menu with everything the row would otherwise fold.
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

import { installDOMHarness, mount, settle } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({
  phone: false,
  /** The phone app or a phone's browser (phone-client.ts), not a desktop window dragged narrow. */
  phoneClient: false,
  dispatch: vi.fn(),
  api: vi.fn(),
  menu: null as null | { items: Array<{ id: string; label: string; checked?: boolean; onSelect: () => void }>; variant?: string; label: string; menuLabel: string },
  model: null as null | Record<string, unknown>,
  state: {
    config: { features: { browser: true } },
    instances: [{ instanceId: "engine", driverKind: "claudeAgent", displayName: "Claude", capabilities: { browserMcp: true }, snapshot: { state: "available", authenticated: true, billing: "subscription" }, models: { default: "", options: [] } }],
    computerOpen: false,
    inspectorOpen: false,
    workspacePane: { open: false },
  },
}));
vi.mock("@/state/store", () => ({ api: fixture.api, useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => false }));
vi.mock("@/lib/phone-client", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/phone-client")>()), isPhoneClient: () => fixture.phoneClient }));
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => null }));
vi.mock("@/lib/media-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/media-query")>()),
  useNarrowViewport: () => fixture.phone,
}));
// The widest layout: on a phone the menu must hold every control whatever the measured layout says.
vi.mock("@/lib/chat-header-layout", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/chat-header-layout")>();
  return { ...real, useChatHeaderLayout: () => ({ layout: real.HEADER_LAYOUTS[0] }) };
});
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
vi.mock("./CallControls", () => ({ CallButton: () => createElement("span", { "data-call-button": "" }) }));
vi.mock("./Files", () => ({ openFiles: vi.fn() }));
vi.mock("./MemoryLauncher", () => ({ MemoryLauncher: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: (props: Record<string, unknown>) => { fixture.model = props; return null; } }));
vi.mock("./TaskPicker", () => ({ TaskPicker: () => createElement("span", { "data-task-picker": "" }) }));
vi.mock("./ChatHeaderMenu", () => ({ ChatHeaderMenu: (props: NonNullable<typeof fixture.menu>) => { fixture.menu = props; return createElement("button", { "data-menu-stub": props.variant ?? "header" }); } }));

const { ChatHeader } = await import("./ChatHeader");
const { selectComputerPanelView } = await import("@/lib/computer-panel-view");
const { BotListDrawerProvider } = await import("./OpenBotListButton");

beforeEach(() => {
  fixture.phone = false;
  fixture.phoneClient = false;
  fixture.menu = null;
  fixture.model = null;
  fixture.dispatch.mockClear();
  fixture.state.computerOpen = false;
});

function header(overrides: Partial<Bot> = {}) {
  const bot = {
    id: "bot", name: "Ember", threadId: "thread", busy: false, computer: "browser",
    modelSelection: { instanceId: "engine", model: "model-x" }, messages: [], createdAt: 1, ...overrides,
  } as Bot;
  const control = { expanded: false, open: () => {}, buttonRef: createRef<HTMLButtonElement>(), takeFocusReturn: () => false };
  return createElement(BotListDrawerProvider, {
    value: control,
    children: createElement(ChatHeader, { bot, messages: [], mascotMotion: null, findOpen: false, onToggleFind: () => {}, settingsPanelOpen: false, onToggleSettingsPanel: () => {} }),
  });
}

function renderHeader(overrides: Partial<Bot> = {}) {
  return renderToStaticMarkup(header(overrides));
}

describe("the phone chat header", () => {
  it("is a back circle, a name pill and the round ... menu", async ({ onTestFinished }) => {
    fixture.phone = true;
    onTestFinished(installDOMHarness());
    fixture.api.mockResolvedValue({ subscriptions: ["engine"] });
    const { container } = mount(header());
    expect(container.querySelector("[data-chip-line]")?.textContent).toBe("Uses Custom model · Claude. Change");
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/instances?billingFor=thread");
    const html = container.innerHTML;
    expect(html).toContain("data-chat-header-phone");
    expect(html).toContain("data-chat-header-pill");
    // the pill is the way into the model list: the bot over the model it uses and who pays, and never a private model's id (H109)
    expect(html).toMatch(/data-chat-header-pill="[^"]*" aria-haspopup="dialog"/);
    expect(html.slice(html.indexOf("data-chip-line")).replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]*>/g, "|")).toMatch(/^[^|]*\|+Uses \|+Custom model · Claude subscription\|+\. Change/);
    expect(html).not.toContain("model-x");
    // the drawer button, drawn as the circle (same button, same focus return)
    expect(html).toContain('aria-label="Open bot list"');
    expect(html).toContain("data-bot-list-circle");
    expect(html).toContain('data-menu-stub="phone-more"');
    expect(fixture.menu?.label).toBe("More actions");
    expect(fixture.menu?.menuLabel).toBe("More header actions");
  });

  it("moves the profile, the model and the bot's computer into the menu, with the folded controls", () => {
    fixture.phone = true;
    renderHeader();
    const ids = fixture.menu?.items.map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining(["profile", "model", "new-chat", "browser", "computer", "find", "usage", "inspector", "memory"]));
    expect(ids?.slice(0, 2)).toEqual(["profile", "model"]);
    const entry = (id: string) => fixture.menu!.items.find((item) => item.id === id)!;
    entry("profile").onSelect();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true });
    entry("computer").onSelect();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true });
    entry("new-chat").onSelect();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "newTask", botId: "bot" });
  });

  it("offers no Browser on a phone, whose panel shows only where the computer is", () => {
    fixture.phone = true;
    fixture.phoneClient = true;
    renderHeader();
    const ids = fixture.menu!.items.map((item) => item.id);
    expect(ids).not.toContain("browser");
    expect(ids).toContain("computer");
    // Chosen on this phone before: the open panel is the computer's.
    selectComputerPanelView("bot", "browser");
    fixture.state.computerOpen = true;
    renderHeader();
    expect(fixture.menu!.items.find((item) => item.id === "computer")!.checked).toBe(true);
    selectComputerPanelView("bot", "computer");
  });

  it("opens the model list from its menu entry, with the chip hidden and focus returning to the ... button", () => {
    fixture.phone = true;
    const heard = vi.fn();
    (globalThis as { window: Window }).window.dispatchEvent = ((event: Event) => { heard(event.type); return true; }) as never;
    renderHeader();
    expect(fixture.model).toMatchObject({ hideTrigger: true });
    expect(fixture.model?.returnFocusRef).toBeDefined();
    fixture.menu!.items.find((item) => item.id === "model")!.onSelect();
    expect(heard).toHaveBeenCalledWith("murage:open-model-picker");
  });

  it("drops the model chip, the profile click targets and the bot's computer button from the row", () => {
    fixture.phone = true;
    const html = renderHeader();
    expect(html).not.toContain('data-header-labelled="model"');
    expect(html).not.toContain('title="All of Ember&#x27;s settings"');
    expect(html).toMatch(/<span data-chat-header-name[^>]*>Ember<\/span>/);
    expect(html).toContain('data-chat-header-name="plain"');
    expect(html).not.toContain("data-rename");
    expect(html).not.toContain("Open Ember&#x27;s profile");
    expect(html).not.toContain("Bot&#x27;s computer");
    expect(html).not.toContain('aria-label="Find in this chat"');
  });

  it("keeps the chat picker and the call button on the row; Stop is in the message box", () => {
    fixture.phone = true;
    const html = renderHeader({ busy: true });
    expect(html).toContain("data-task-picker");
    expect(html).toContain("data-call-button");
    // One Stop, where the owner types: chat-bar-widths.human.spec presses it on a rendered page at every chat width.
    expect(html).not.toContain("Stop this turn");
  });
});

describe("the desktop and tablet chat header", () => {
  it("has the model button in the row, the profile button and no phone form; the menu holds what is not in the row", () => {
    fixture.phone = false;
    const html = renderHeader();
    expect(html).not.toContain("data-chat-header-phone");
    expect(html).not.toContain("data-chat-header-pill");
    expect(html).not.toContain("data-bot-list-circle");
    expect(html).toContain('data-header-labelled="model"');
    expect(html).toContain('title="All of Ember&#x27;s settings"');
    expect(html).toContain("Open Ember&#x27;s profile");
    expect(fixture.model?.hideTrigger).toBeFalsy();
    expect(html).toContain('data-menu-stub="header"');
    expect(fixture.menu?.items.map((item) => item.id)).toEqual(["memory", "find", "usage", "settings", "inspector"]);
  });

  it("opens the usage page of this bot's settings from Usage", () => {
    renderHeader();
    fixture.menu!.items.find((item) => item.id === "usage")!.onSelect();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, intent: { section: "usage" } });
  });
});

describe("the header menu's keyboard contract", () => {
  const source = readFileSync("src/components/ChatHeaderMenu.tsx", "utf8");

  it("is a labelled menu button whose Escape and Tab close it and return focus to the trigger", () => {
    expect(source).toContain('aria-haspopup="menu"');
    expect(source).toContain("aria-label={label}");
    expect(source).toContain('role="menu"');
    expect(source).toContain("aria-label={menuLabel}");
    expect(source).toMatch(/event\.key === "Escape" \|\| event\.key === "Tab"\) close\(true\)/);
    expect(source).toMatch(/if \(restore\) triggerRef\.current\?\.focus\(\)/);
    // choosing an entry also hands focus back to the trigger before the action runs
    expect(source).toMatch(/close\(true\);[\s\S]{0,200}item\.onSelect\(\)/);
  });

  it("gives the phone ... and the composer + their own looks without touching the header's", () => {
    expect(source).toMatch(/"phone-more"/);
    expect(source).toMatch(/"composer-plus"/);
    expect(source).toContain('trigger: "size-8 rounded-[10px] text-ink-secondary hover:bg-(--tile) hover:text-ink"');
    expect(source).toContain('menu: "bottom-full left-0 mb-2"');
  });

  it("returns focus for the phone model picker to the ... button, not the hidden chip", () => {
    const picker = readFileSync("src/components/ModelPicker.tsx", "utf8");
    expect(picker).toContain("(returnFocus.current?.current??trigger.current)?.focus()");
    expect(picker).toContain("returnFocus.current=returnFocusRef;");
    expect(picker).toContain("hideTrigger&&'sr-only'");
  });

  it("keeps one model picker across the phone and wide layouts, so an open picker survives a rotation", () => {
    const header = readFileSync("src/components/ChatHeader.tsx", "utf8");
    expect(header).not.toContain("model-phone-");
    expect(header.match(/<ModelPicker\b/g)).toHaveLength(1);
    expect(header).toContain("hideTrigger={phone}");
  });
});
