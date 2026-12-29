// @vitest-environment jsdom
// W1 (TEACH-ENTRY 1.0.23 D1): the chat header's Teach row, mounted on the real
// ChatHeader. It shows only where the recorder is available (desktop app, macOS,
// not Cloud, switch on: the real skillRecorderAvailable over the four inputs),
// and opens the recorder for THIS bot. Since 1.0.28 it is a row of the "..." menu at every width.
import { act, createElement, createRef } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";

const fixture = vi.hoisted(() => ({
  desktop: true as boolean | undefined,
  cloud: false,
  platform: "darwin",
  dispatch: vi.fn(),
  menu: null as null | { items: Array<{ id: string; label: string; description?: string; onSelect: () => void }> },
  state: {
    config: { features: { skillRecorder: true } } as { features: { skillRecorder: boolean } },
    instances: [], computerOpen: false, inspectorOpen: false, workspacePane: { open: false } as { open: boolean; width?: number; section?: string; filesRequest?: { botId: string } },
  },
}));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => fixture.desktop }));
vi.mock("@/lib/cloud-workspace", async (original) => ({ ...(await original<typeof import("@/lib/cloud-workspace")>()), isCloudOrigin: () => fixture.cloud }));
vi.mock("./DesktopCapabilities", async (original) => {
  const real = await original<typeof import("./DesktopCapabilities")>();
  return { ...real, useDesktopCapabilities: () => ({ ready: true, capabilities: { ...real.useDesktopCapabilities().capabilities, host: { platform: fixture.platform } } }) };
});
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => null }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));
vi.mock("./CallControls", () => ({ CallButton: () => null }));
vi.mock("./Files", () => ({ openFiles: vi.fn() }));
vi.mock("./MemoryLauncher", () => ({ MemoryLauncher: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./TaskPicker", () => ({ TaskPicker: () => null }));
vi.mock("./ChatHeaderMenu", () => ({ ChatHeaderMenu: (props: NonNullable<typeof fixture.menu>) => { fixture.menu = props; return null; } }));

const { ChatHeader } = await import("./ChatHeader");
const { BotListDrawerProvider } = await import("./OpenBotListButton");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  Object.assign(fixture, { desktop: true, cloud: false, platform: "darwin", menu: null });
  fixture.state.config = { features: { skillRecorder: true } };
  Object.assign(fixture.state, { computerOpen: false, workspacePane: { open: false } });
  fixture.dispatch.mockClear();
});
afterEach(() => cleanup());

function renderHeader() { return mount(header(false)); }
function header(busy: boolean) {
  const bot = { id: "dax", name: "Dax", threadId: "t1", busy, turnStartedAt: 123, modelSelection: { instanceId: "engine", model: "m" }, messages: [], createdAt: 1 };
  const control = { expanded: false, open: () => {}, buttonRef: createRef<HTMLButtonElement>(), takeFocusReturn: () => false };
  return createElement(BotListDrawerProvider, {
    value: control,
    children: createElement(ChatHeader, { bot, messages: [], mascotMotion: null, findOpen: false, onToggleFind: () => {}, settingsPanelOpen: false, onToggleSettingsPanel: () => {} } as never),
  });
}
const teachRow = () => fixture.menu?.items.find((item) => item.id === "teach");

describe("W1 header Teach row", () => {
  it("available: named, with its one line, right after Memory, and opens the recorder for this bot", () => {
    renderHeader();
    expect(teachRow()).toMatchObject({ label: "Teach", description: "Show Dax how you like things done" });
    expect(fixture.menu!.items.map((item) => item.id).slice(0, 2)).toEqual(["memory", "teach"]);
    act(() => teachRow()!.onSelect());
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showSkillRecorder", via: "entry", forBotId: "dax" });
  });

  const gates: Array<[string, () => void]> = [
    ["Cloud", () => { fixture.cloud = true; }],
    ["Windows", () => { fixture.platform = "win32"; }],
    ["not the desktop app", () => { fixture.desktop = false; }],
    ["switch off", () => { fixture.state.config = { features: { skillRecorder: false } }; }],
  ];
  it.each(gates)("%s: no Teach row", (_name, apply) => {
    apply();
    renderHeader();
    expect(fixture.menu).not.toBeNull();
    expect(teachRow()).toBeUndefined();
  });
});

describe("Files, Browser and Computer share the available room", () => {
  const chip = (container: HTMLElement, name: RegExp) => [...container.querySelectorAll<HTMLButtonElement>("[data-chat-header-tools] button")].find((button) => name.test(button.getAttribute("aria-label")!))!;
  const opened = vi.fn();
  beforeEach(() => { opened.mockClear(); window.addEventListener("murage:open-files", opened); });
  afterEach(() => window.removeEventListener("murage:open-files", opened));

  afterEach(() => vi.unstubAllGlobals());

  const rooms = [
    { width: 1024, files: 440 },
    { width: 1440, files: 440 },
    { width: 1739, files: 440 },
    { width: 1740, files: 440 },
    { width: 1920, files: 440 },
    { width: 1920, files: 700 },
  ];
  beforeEach(() => {
    const rail = mount(createElement("aside", { "data-native-view-overlay": "" })).container.firstElementChild!;
    rail.getBoundingClientRect = () => new DOMRect(0, 0, 280, 900);
  });

  it.each(["files", "computer"])("narrows an open pair during a turn, keeping the older %s panel and keeping Stop", first => {
    vi.stubGlobal("innerWidth", 1920);
    vi.stubGlobal("matchMedia", (media: string) => ({ matches: media.includes("max-height"), addEventListener() {}, removeEventListener() {} }));
    fixture.state.workspacePane = { open: false, section: "files", width: 440 };
    const page = mount(header(true));
    for (const name of first === "files" ? [/files/i, /computer/i] : [/computer/i, /files/i]) {
      act(() => chip(page.container, name).click());
      if (name.test("Files")) {
        expect(opened).toHaveBeenCalled();
        fixture.state.workspacePane.open = true;
      } else {
        expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true });
        fixture.state.computerOpen = true;
      }
      page.rerender(header(true));
    }
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "toggleComputer", open: true }]);
    vi.stubGlobal("innerWidth", 1440);
    act(() => window.dispatchEvent(new Event("resize")));
    const stop = page.container.querySelector<HTMLButtonElement>('button[aria-label="Stop this turn"]')!;
    act(() => stop.click());
    expect(fixture.dispatch.mock.calls.slice(1).map(([action]) => action)).toEqual([
      { type: "interrupt", botId: "dax", threadId: "t1", queueIds: [], turnStartedAt: 123 },
    ]);
  });

  it.each(rooms)("Computer keeps chat reachable with $files px Files at $width", ({ width, files }) => {
    vi.stubGlobal("innerWidth", width);
    fixture.state.workspacePane = { open: true, section: "files", width: files };
    const { container } = renderHeader();
    expect(chip(container, /files/i).getAttribute("aria-pressed")).toBe("true");
    act(() => chip(container, /computer/i).click());
    const openComputer = { type: "toggleComputer", open: true };
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toEqual([openComputer]);
  });

  it.each(rooms)("Files keeps chat reachable beside Computer at $width with $files px", ({ width, files }) => {
    vi.stubGlobal("innerWidth", width);
    fixture.state.computerOpen = true;
    fixture.state.workspacePane = { open: false, width: files };
    const { container } = renderHeader();
    act(() => chip(container, /files/i).click());
    expect(opened).toHaveBeenCalledTimes(1);
    expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual({ botId: "dax", threadId: "t1" });
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toEqual([]);
  });

  it.each([["memory", { open: true, section: "memory" }], ["another bot's files", { open: true, section: "files", filesRequest: { botId: "wren" } }]])("Files is not pressed while the pane shows %s, and turns it to this bot's files", (_what, pane) => {
    fixture.state.workspacePane = pane;
    const { container } = renderHeader();
    expect(chip(container, /files/i).getAttribute("aria-pressed")).toBe("false");
    act(() => chip(container, /files/i).click());
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect((opened.mock.calls[0]![0] as CustomEvent).detail).toEqual({ botId: "dax", threadId: "t1" });
  });
});
