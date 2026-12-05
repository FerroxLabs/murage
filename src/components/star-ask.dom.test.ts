// @vitest-environment jsdom
// The star ask through its production entry points: the real <App /> (which mounts the modal, A on the desktop, D on a Cloud
// home) and the real Today page <TodayView /> (which mounts the founder card C), with the real shared state in this window's
// storage, the real turn counter the store calls (noteStarTurn) and the real count reader. Only the app's context (store state,
// surface answer, setup view, Cloud check, the terms gate's contents and Today's data hooks) is a fixture. Every row that says
// "never" first shows the ask can go up (or comes up once the one condition flips), so a build without the ask fails here by
// behaviour, never at an import.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  desktop: true,
  cloud: false,
  busy: false,
  settingsOpen: false,
  setup: { firstRun: false, steps: [] } as { firstRun: boolean; steps: unknown[] } | null,
}));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const bot = { id: "a", name: "Atlas", threadId: "a-thread", title: "", description: "", notifications: false, color: "orange", unread: false, messages: [], modelSelection: { instanceId: "", model: "" } };
  const state = () => ({ ...real.initialState, connected: true, hydrated: true, templates: [], bots: [{ ...bot, busy: fixture.busy }], groups: [], selectedId: null, settingsOpen: fixture.settingsOpen });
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
/** Six good tasks, first seen 20 days ago, never asked: every rule says yes. Rows change one field. */
const ready = (patch: Record<string, unknown> = {}) => ({ days: ["2026-11-01"], firstSeen: START - 20 * DAY, lastTurnOk: true, okTasks: 6, asks: 0, lastAsk: 0, starred: false, off: false, ...patch });

let root: Root;
let host: HTMLElement;
let fetchMock: ReturnType<typeof vi.fn>;
let openExternal: ReturnType<typeof vi.fn>;
let App: typeof import("@/App").default;
let TodayView: typeof import("./today/TodayView").TodayView;
let star: typeof import("@/lib/star-prompt");
let parts: "both" | "app" | "today" = "app";

/** Renders the app (modal), the Today page (card) or both, then lets the modal's short wait and the count read finish. */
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
const modal = () => document.querySelector<HTMLElement>("[role=dialog]");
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
  Object.assign(fixture, { desktop: true, cloud: false, busy: false, settingsOpen: false, setup: { firstRun: false, steps: [] } });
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

describe("star ask through App and Today", () => {
  it("desktop: C sits on Today, and A waits while it is on screen (one ask at a time)", async () => {
    await render("both");
    expect(hero()?.textContent).toContain("Be one of the early backers.");
    expect(hero()?.textContent).toContain("Sean, Founder, Ferrox Labs");
    expect(modal()).toBeNull();
    expect(stored().asks).toBe(0);
  });

  it("desktop: away from Today, A goes up as a modal over the app, and the shown modal counts toward the caps", async () => {
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    expect(modal()?.getAttribute("aria-modal")).toBe("true");
    expect(modal()?.textContent).toContain("Murage is free. This is the one thing we ask.");
    expect(button(modal()!, "Star Murage on GitHub")).toBeTruthy();
    expect(button(modal()!, "Maybe later")).toBeTruthy();
    expect(button(modal()!, "Don't ask again")).toBeTruthy();
    // Focus lands on the heading, so a stray Enter cannot star or dismiss.
    expect(document.activeElement?.hasAttribute("data-star-heading")).toBe(true);
    expect(stored().asks).toBe(1);
  });

  it("a failed count read hides the proof line on A: no number is guessed", async () => {
    await render("app");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    expect(document.querySelectorAll("[data-star-proof]")).toHaveLength(0);
    expect(document.body.textContent).not.toMatch(/people have starred/);
  });

  it("a failed count read hides the proof line on C", async () => {
    await render("today");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(hero()).not.toBeNull();
    expect(hero()!.querySelectorAll("[data-star-proof]")).toHaveLength(0);
  });

  it("a count that reads shows the proof line on A and on C", async () => {
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ stargazers_count: 1234 }) }));
    await render("app");
    expect(modal()?.querySelector("[data-star-proof]")?.textContent).toBe(`${(1234).toLocaleString()} people have starred Murage. Join them.`);
    await remount("today");
    expect(hero()?.querySelector("[data-star-proof]")?.textContent).toBe(`${(1234).toLocaleString()} backers so far`);
  });

  it("Cloud home: D only, never A or C", async () => {
    goCloud();
    await render("both");
    expect(modal()?.dataset.testid).toBe("star-ask-cloud");
    expect(modal()?.textContent).toContain("Help other teams find their best hire.");
    expect(modal()?.textContent).toContain("You already back Murage. Your Cloud plan pays for the work. Thank you.");
    expect(document.querySelector("[data-testid=star-ask-desktop]")).toBeNull();
    expect(hero()).toBeNull();
  });

  it("Cloud home: Star opens the repo through the Cloud window's own bridge and thanks the owner", async () => {
    goCloud();
    const cloudOpen = vi.fn(async () => true);
    (window as unknown as { muragecloud: unknown }).muragecloud = { openExternal: cloudOpen, storeBuild: false };
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-cloud");
    await click(button(modal()!, "Star Murage on GitHub"));
    expect(cloudOpen).toHaveBeenCalledWith("https://github.com/FerroxLabs/murage");
    expect(modal()?.textContent).toContain("Thank you. That helps more than you'd think.");
    expect(stored().starred).toBe(true);
  });

  it("Star opens the repo page in the system browser, thanks the owner, and ends every ask", async () => {
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    await click(button(modal()!, "Star Murage on GitHub"));
    expect(openExternal).toHaveBeenCalledWith("https://github.com/FerroxLabs/murage");
    expect(modal()?.textContent).toContain("Thank you. You're one of the people keeping Murage free.");
    expect(stored().starred).toBe(true);
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    await click(button(modal()!, "Close"));
    expect(modal()).toBeNull();
    clock += 30 * DAY;
    await remount("both");
    expect(modal()).toBeNull();
    expect(hero()).toBeNull();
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

  it("Don't ask again closes the modal and the Today card stays down for good", async () => {
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    await click(button(modal()!, "Don't ask again"));
    expect(modal()).toBeNull();
    clock += 30 * DAY;
    await remount("both");
    expect(hero()).toBeNull();
    expect(modal()).toBeNull();
    expect(stored().off).toBe(true);
  });

  it("the Today card's close x is Don't ask again: it takes every ask down for good", async () => {
    await render("today");
    expect(hero()?.dataset.testid).toBe("star-hero");
    await click(button(hero()!, "Don't ask again"));
    expect(hero()).toBeNull();
    expect(stored().off).toBe(true);
    clock += 30 * DAY;
    await remount("both");
    expect(modal()).toBeNull();
  });

  it("Maybe later closes the modal; it comes back after a week, not before", async () => {
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    await click(button(modal()!, "Maybe later"));
    expect(modal()).toBeNull();
    clock += 6 * DAY;
    await remount("app");
    expect(modal()).toBeNull();
    clock += DAY;
    await remount("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    expect(stored()).toMatchObject({ asks: 2, off: false, starred: false });
  });

  it("at most 4 times in total: the 4th shown modal is the last", async () => {
    await boot(ready({ asks: 3, lastAsk: START - 30 * DAY }));
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    await click(button(modal()!, "Maybe later"));
    expect(stored().asks).toBe(4);
    clock += 30 * DAY;
    await remount("app");
    expect(modal()).toBeNull();
  });
});

describe("show rules through App: never before the condition, then up once it holds", () => {
  it("desktop: not before the 3rd good task; the 3rd finished turn (as the store reports it) brings A", async () => {
    await boot(ready({ okTasks: 2 }));
    await render("app");
    expect(modal()).toBeNull();
    star.noteStarTurn({ type: "turn.completed", ok: true }, true, false);
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
  });

  it("desktop: not before day 3; on day 3 A goes up", async () => {
    await boot(ready({ firstSeen: START - DAY }));
    await render("app");
    expect(modal()).toBeNull();
    clock += DAY;
    await remount("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
  });

  it("not while a turn is running; A and C come up once it ends", async () => {
    fixture.busy = true;
    await render("both");
    expect(modal()).toBeNull();
    expect(hero()).toBeNull();
    fixture.busy = false;
    await render("both");
    expect(hero()).not.toBeNull();
  });

  it("not while setup is up or not known yet; A comes up once setup is done", async () => {
    fixture.setup = null;
    await render("app");
    expect(modal()).toBeNull();
    fixture.setup = { firstRun: true, steps: [] };
    await render("app");
    expect(modal()).toBeNull();
    fixture.setup = { firstRun: false, steps: [] };
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
  });

  it("a turn that starts while the modal is up takes it down: never during a turn", async () => {
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-desktop");
    fixture.busy = true;
    await render("app");
    expect(modal()).toBeNull();
    fixture.busy = false;
    await render("app");
    expect(modal()).toBeNull();
    expect(stored().asks).toBe(1);
  });

  it("a turn that starts while the Today card is up takes it off screen: never during a turn", async () => {
    await render("today");
    expect(hero()).not.toBeNull();
    fixture.busy = true;
    await render("today");
    expect(hero()).toBeNull();
  });

  it("Cloud home: the home's own local counter; not before the 5th good task, and the 5th brings D", async () => {
    goCloud();
    await boot(ready({ okTasks: 4 }));
    await render("app");
    expect(modal()).toBeNull();
    // The store's own call on a Cloud home: knownComputer() is not true there.
    star.noteStarTurn({ type: "turn.completed", ok: true }, undefined, false);
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-cloud");
  });

  it("Cloud home: not in the first week; D goes up after it", async () => {
    goCloud();
    await boot(ready({ firstSeen: START - 6 * DAY }));
    await render("app");
    expect(modal()).toBeNull();
    clock += DAY;
    await remount("app");
    expect(modal()?.dataset.testid).toBe("star-ask-cloud");
  });

  it("Cloud home: never near billing (Settings open); D goes up once it closes", async () => {
    goCloud();
    fixture.settingsOpen = true;
    await render("app");
    expect(modal()).toBeNull();
    fixture.settingsOpen = false;
    await render("app");
    expect(modal()?.dataset.testid).toBe("star-ask-cloud");
  });

  it("Cloud home in a store build, or a Cloud window that does not say: no D; a window that says it is not: D", async () => {
    goCloud(true);
    await render("app");
    expect(modal()).toBeNull();
    goCloud("unsaid");
    await remount("app");
    expect(modal()).toBeNull();
    expect(stored().asks).toBe(0);
    goCloud(false);
    await remount("app");
    expect(modal()?.dataset.testid).toBe("star-ask-cloud");
  });
});
