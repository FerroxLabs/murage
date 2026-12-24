// @vitest-environment jsdom
// The star ask through its production entry points: the real <App /> (which must never put a star ask over the app,
// MAIN-RULING 2026-12-08 :18599) and the real Today page <TodayView /> (which mounts the founder card C, the only star ask), with
// the real shared state in this window's storage, the real turn counter the store calls (noteStarTurn) and the real count
// reader. Only the app's context (store state, surface answer, setup view, Cloud check, the terms gate's contents and Today's
// data hooks) is a fixture. Every row that says "never" first shows the card can go up (or comes up once the one condition
// flips), so a build without the card fails here by behaviour, never at an import.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  desktop: true,
  cloud: false,
  busy: false,
  selectedId: null as string | null,
  settingsOpen: false,
  setup: { firstRun: false, steps: [] } as { firstRun: boolean; steps: unknown[] } | null,
}));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const bot = { id: "a", name: "Atlas", threadId: "a-thread", title: "", description: "", notifications: false, color: "orange", unread: false, messages: [], modelSelection: { instanceId: "", model: "" } };
  const state = () => ({ ...real.initialState, connected: true, hydrated: true, templates: [], bots: [{ ...bot, busy: fixture.busy }], groups: [], selectedId: fixture.selectedId, settingsOpen: fixture.settingsOpen });
  return { ...real, StoreProvider: ({ children }: { children: unknown }) => children, useStore: () => ({ state: state(), dispatch: vi.fn() }), api: vi.fn(async () => ({ bots: [], templates: [] })) };
});
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useOwnersComputer: () => fixture.desktop, useDesktopSurface: () => fixture.desktop }));
vi.mock("@/components/FirstRunChrome", async (original) => ({ ...(await original<typeof import("@/components/FirstRunChrome")>()), useSetupView: () => ({ view: fixture.setup, refresh: () => {} }) }));
vi.mock("@/lib/cloud-workspace", async (original) => ({ ...(await original<typeof import("@/lib/cloud-workspace")>()), isCloudHome: () => fixture.cloud, isCloudOrigin: () => fixture.cloud }));
// App's other children are not under test: the terms gate (and the shell behind it), the owner code step, the update pop-up.
vi.mock("@/components/TermsGate", () => ({ TermsGate: () => null }));
vi.mock("@/components/cloud/OwnerCodeDialog", () => ({ OwnerCodeDialog: () => null }));
vi.mock("@/components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@/components/InstallPrompt", () => ({ InstallPrompt: () => null }));
vi.mock("@/components/DesktopCapabilities", async (original) => ({ ...(await original<typeof import("@/components/DesktopCapabilities")>()), DesktopCapabilitiesProvider: ({ children }: { children: unknown }) => children }));
// Today's data hooks (as in today-hire-layer.dom.test.ts).
vi.mock("@/components/shell/shell-nav", () => ({ useShellNav: () => new Proxy({}, { get: () => vi.fn() }) }));
vi.mock("@/components/today/use-worth-a-look", () => ({ useWorthALook: () => ({ reconnect: [], handoffs: [] }) }));
vi.mock("@/components/today/use-today-view", () => ({ useTodayView: () => ({ view: "calm", set: vi.fn() }) }));
vi.mock("@/components/today/use-engine-health", () => ({ useEngineReading: () => ({ engine: null }), useEngineHealthAnswer: () => null }));
vi.mock("@/components/shell/lane-slots", () => ({ ClientsCard: () => null, MonthCard: () => null, useClientsTag: () => null, useMonthTag: () => null }));
vi.mock("@/lib/connectivity", () => ({ useConnectivity: () => ({ online: true }) }));
vi.mock("@/lib/connected-apps-preload", () => ({ cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));
vi.mock("@/components/OpenBotListButton", () => ({ OpenBotListButton: () => null }));

const DAY = 24 * 60 * 60 * 1000;
const START = new Date(2026, 10, 20, 10, 0, 0).getTime();
let clock = START;
/** Six good tasks, first seen 20 days ago: every rule says yes. Rows change one field. */
const ready = (patch: Record<string, unknown> = {}) => ({ days: ["2026-11-01"], firstSeen: START - 20 * DAY, lastTurnOk: true, okTasks: 6, starred: false, off: false, ...patch });

let root: Root;
let host: HTMLElement;
let fetchMock: ReturnType<typeof vi.fn>;
let openExternal: ReturnType<typeof vi.fn>;
let App: typeof import("@/App").default;
let TodayView: typeof import("./today/TodayView").TodayView;
let star: typeof import("@/lib/star-prompt");
let parts: "both" | "app" | "today" = "app";

/** Renders the app, the Today page (card) or both, then waits past any short timer (build #3's modal waited 300 ms) and the count read. */
async function render(which: "both" | "app" | "today" = parts) {
  parts = which;
  const today = createElement(TodayView, { needs: { count: 0, stale: false, top: [], rows: [] } as never, health: "ok" as never, firstRun: false, chiefBotId: null, remote: false });
  await act(async () => {
    root.render(createElement("div", null, which !== "today" ? createElement(App) : null, which !== "app" ? today : null));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function remount(which: "both" | "app" | "today" = parts) {
  await act(async () => root.unmount());
  root = createRoot(host);
  await render(which);
}
/** The state as stored, read the way the app reads it, so a build that keeps no such field fails at the assertion. */
const stored = () => JSON.parse(localStorage.getItem("murage.starPrompt.v1") ?? "{}") as Record<string, unknown>;
/** Any dialog at all: build #3 mounted its star ask as [role=dialog][aria-modal=true] over the app. */
const modal = () => document.querySelector<HTMLElement>("[role=dialog], [aria-modal=true]");
const hero = () => document.querySelector<HTMLElement>("[data-testid=star-hero]");
const button = (scope: ParentNode, name: string) => [...scope.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
const click = async (node: HTMLElement | undefined) => {
  expect(node).toBeTruthy();
  await act(async () => { node!.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
};
/** A Cloud home window; its bridge says it is a store build, says it is not, or (an older build) does not say. */
const goCloud = (storeBuild: boolean | "unsaid" = false) => {
  Object.assign(fixture, { cloud: true, desktop: false });
  delete (window as unknown as { muragebox?: unknown }).muragebox;
  (window as unknown as { muragecloud: unknown }).muragecloud = storeBuild === "unsaid" ? { openExternal: async () => true } : { openExternal: async () => true, storeBuild };
};

async function boot(state: Record<string, unknown>) {
  localStorage.clear();
  localStorage.setItem("murage.starPrompt.v1", JSON.stringify(state));
  vi.resetModules();
  ({ default: App } = await import("@/App"));
  ({ TodayView } = await import("./today/TodayView"));
  star = await import("@/lib/star-prompt");
}

beforeEach(async () => {
  Object.assign(fixture, { desktop: true, cloud: false, busy: false, selectedId: null, settingsOpen: false, setup: { firstRun: false, steps: [] } });
  clock = START;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  fetchMock = vi.fn(async () => { throw new TypeError("offline"); });
  vi.stubGlobal("fetch", fetchMock);
  openExternal = vi.fn(async () => true);
  (window as unknown as { muragebox: unknown }).muragebox = { openExternal };
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 20 }] as unknown as DOMRectList);
  await boot(ready());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  parts = "app";
}, 60_000);

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete (window as unknown as { muragebox?: unknown }).muragebox;
  delete (window as unknown as { muragecloud?: unknown }).muragecloud;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("MAIN-RULING :18599: the star ask never opens as a modal over the app", () => {
  it("desktop: a chat is open and its turn ends (the 3rd good task): nothing mounts over the app and the composer keeps focus; the Today card shows", async () => {
    await boot(ready({ okTasks: 2 }));
    Object.assign(fixture, { selectedId: "a", busy: true });
    // The owner's composer, focused and holding a typed message, as on the canary.
    const composer = document.createElement("textarea");
    document.body.append(composer);
    composer.value = "the next message";
    composer.focus();
    await render("app");
    // The turn ends: the store's own call, then the chat goes idle.
    star.noteStarTurn({ type: "turn.completed", ok: true }, true, false);
    fixture.busy = false;
    await render("app");
    expect(modal()).toBeNull();
    expect(document.activeElement).toBe(composer);
    expect(composer.value).toBe("the next message");
    // Not as any other overlay either: away from Today no star ask copy is on screen at all (A, C or D).
    expect(document.body.textContent).not.toMatch(/one thing we ask|early backers|best hire|Star Murage on GitHub/);
    // The same moment on Today: the card is the ask.
    await remount("both");
    expect(hero()?.textContent).toContain("Be one of the early backers.");
    expect(modal()).toBeNull();
  });

  it("Cloud home: a turn ends (the 5th good task) and nothing mounts over the app; there is no Today card there", async () => {
    goCloud();
    await boot(ready({ okTasks: 4 }));
    Object.assign(fixture, { selectedId: "a" });
    await render("both");
    // The store's own call on a Cloud home: knownComputer() is not true there.
    star.noteStarTurn({ type: "turn.completed", ok: true }, undefined, false);
    await render("both");
    expect(star.getStarState().okTasks).toBe(5);
    expect(modal()).toBeNull();
    expect(hero()).toBeNull();
    expect(document.body.textContent).not.toMatch(/one thing we ask|early backers|best hire|Star Murage on GitHub/);
  });
});

describe("the Today card", () => {
  it("desktop: C sits on Today", async () => {
    await render("both");
    expect(hero()?.textContent).toContain("Be one of the early backers.");
    expect(hero()?.textContent).toContain("Sean, Founder, Ferrox Labs");
    expect(modal()).toBeNull();
  });

  it("a failed count read hides the proof line on C", async () => {
    await render("today");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hero()).not.toBeNull();
    expect(hero()!.querySelectorAll("[data-star-proof]")).toHaveLength(0);
  });

  it("a count that reads shows the proof line on C", async () => {
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ stargazers_count: 1234 }) }));
    await render("today");
    expect(hero()?.querySelector("[data-star-proof]")?.textContent).toBe(`${(1234).toLocaleString()} backers so far`);
  });

  it("Star on the Today card opens the repo page in the system browser, thanks the owner, and ends the ask", async () => {
    await render("today");
    await click(button(hero()!, "Star Murage on GitHub"));
    expect(openExternal).toHaveBeenCalledWith("https://github.com/FerroxLabs/murage");
    expect(hero()?.textContent).toContain("Thank you. You're one of the people keeping Murage free.");
    expect(stored().starred).toBe(true);
    clock += 30 * DAY;
    await remount("both");
    expect(hero()).toBeNull();
    expect(modal()).toBeNull();
  });

  it("Star on the Today card: a turn that takes it off screen never brings the Star button back", async () => {
    await render("today");
    expect(hero()?.dataset.testid).toBe("star-hero");
    await click(button(hero()!, "Star Murage on GitHub"));
    expect(hero()?.textContent).toContain("Thank you. You're one of the people keeping Murage free.");
    fixture.busy = true;
    await render("today");
    expect(hero()).toBeNull();
    fixture.busy = false;
    await render("today");
    expect(button(document.body, "Star Murage on GitHub")).toBeUndefined();
    expect(hero()?.textContent ?? "").not.toContain("Star Murage on GitHub");
  });

  it("the Today card's close x is Don't ask again: it takes the ask down for good", async () => {
    await render("today");
    expect(hero()?.dataset.testid).toBe("star-hero");
    await click(button(hero()!, "Don't ask again"));
    expect(hero()).toBeNull();
    expect(stored().off).toBe(true);
    clock += 30 * DAY;
    await remount("both");
    expect(hero()).toBeNull();
    expect(modal()).toBeNull();
  });
});

describe("show rules through Today: never before the condition, then up once it holds", () => {
  it("desktop: not before the 3rd good task; the 3rd finished turn (as the store reports it) brings C", async () => {
    await boot(ready({ okTasks: 2 }));
    await render("today");
    expect(hero()).toBeNull();
    star.noteStarTurn({ type: "turn.completed", ok: true }, true, false);
    await render("today");
    expect(hero()).not.toBeNull();
  });

  it("desktop: not before day 3; on day 3 C goes up", async () => {
    await boot(ready({ firstSeen: START - DAY }));
    await render("today");
    expect(hero()).toBeNull();
    clock += DAY;
    await remount("today");
    expect(hero()).not.toBeNull();
  });

  it("not while a turn is running; C comes up once it ends", async () => {
    fixture.busy = true;
    await render("both");
    expect(hero()).toBeNull();
    fixture.busy = false;
    await render("both");
    expect(hero()).not.toBeNull();
    expect(modal()).toBeNull();
  });

  it("not while setup is up or not known yet; C comes up once setup is done", async () => {
    fixture.setup = null;
    await render("today");
    expect(hero()).toBeNull();
    fixture.setup = { firstRun: true, steps: [] };
    await render("today");
    expect(hero()).toBeNull();
    fixture.setup = { firstRun: false, steps: [] };
    await render("today");
    expect(hero()).not.toBeNull();
  });

  it("a turn that starts while the Today card is up takes it off screen: never during a turn", async () => {
    await render("today");
    expect(hero()).not.toBeNull();
    fixture.busy = true;
    await render("today");
    expect(hero()).toBeNull();
  });
});
