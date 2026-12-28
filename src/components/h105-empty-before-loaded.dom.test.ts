// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H105 (MAIN-RULING 2026-12-11T07:46:57Z): right after opening, the app said "No bots yet" beside its spinner while the
// owner's bots were still loading. An empty line shows only after its list has loaded once; until then the loading look.
// Through the production root (RootErrorBoundary around the real <App />, its real StoreProvider and Shell): the live
// stream opens at once (connected) and the roster read /api/bots?view=sidebar answers 3 s later. Only the app's
// surroundings (the terms gate's own screen, the first-run view, Today's data hooks, the update pop-up) are fixtures.
// Paired rows: a 4-bot answer never shows the empty line; an empty answer shows it once it has arrived, so a build that
// never draws the line fails too.
import { act, createElement, type FC } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useOwnersComputer: () => true, useDesktopSurface: () => true }));
vi.mock("@/components/FirstRunChrome", async (original) => ({ ...(await original<typeof import("@/components/FirstRunChrome")>()), useSetupView: () => ({ view: { firstRun: false, steps: [], conversationLive: false, next: null, signedOutAgents: [] }, refresh: () => {} }) }));
vi.mock("@/components/TermsGate", () => ({ TermsGate: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/cloud/OwnerCodeDialog", () => ({ OwnerCodeDialog: () => null }));
vi.mock("@/components/UpdateBanner", () => ({ UpdateBanner: () => null }));
vi.mock("@/components/DesktopCapabilities", async (original) => ({ ...(await original<typeof import("@/components/DesktopCapabilities")>()), DesktopCapabilitiesProvider: ({ children }: { children: unknown }) => children }));
vi.mock("@/components/today/use-worth-a-look", async (original) => ({ ...(await original<typeof import("@/components/today/use-worth-a-look")>()), useWorthALook: () => ({ reconnect: [], handoffs: [] }) }));
vi.mock("@/components/today/use-engine-health", async (original) => ({ ...(await original<typeof import("@/components/today/use-engine-health")>()), useEngineReading: () => ({ engine: null }), useEngineHealthAnswer: () => null }));
vi.mock("@/components/shell/lane-slots", async (original) => ({ ...(await original<typeof import("@/components/shell/lane-slots")>()), ClientsCard: () => null, MonthCard: () => null, useClientsTag: () => null, useMonthTag: () => null }));
vi.mock("@/lib/connected-apps-preload", async (original) => ({ ...(await original<typeof import("@/lib/connected-apps-preload")>()), cachedConnectorStatus: () => null, preloadConnectedApps: async () => undefined }));

// The production root's screen when a render throws (RootErrorBoundary.tsx).
const CRASH = "Murage hit an error and stopped drawing";
const ROSTER_MS = 3_000;

class Stream {
  static latest: Stream | null = null;
  static opened = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 0;
  constructor() { Stream.latest = this; Stream.opened += 1; }
  addEventListener() {}
  removeEventListener() {}
  close() {}
  send(frame: object, lastEventId: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
}
const bot = (n: number) => ({
  id: `fixture-bot-${n}`, threadId: `fixture-thread-${n}`, name: `Fixture helper ${n}`, title: `Fixture helper ${n}`,
  description: "", color: "blue", notifications: false, activity: "idle", busy: false, unread: false,
  messages: [], tasks: [], modelSelection: { instanceId: "fixture", model: "fixture" },
});

let root: Root, host: HTMLElement, roster: unknown[] = [], failRoster = false, routines: unknown[] = [], failRoutines = false;
// the owner's saved Today view (GET /api/owner-prefs/today-view, use-today-view.ts): Calm unless a row says Detailed
let todayView: "calm" | "detailed" = "calm";
// the read that answers ROSTER_MS late: the roster by default, /api/routines for the Today rows
let slow = "/api/bots?view=sidebar";
let rosterReads = 0;
let App: typeof import("@/App").default;
let RootErrorBoundary: typeof import("./RootErrorBoundary").RootErrorBoundary;
let StoreProvider: typeof import("@/state/store").StoreProvider;
let TeamMapPage: typeof import("./TeamMapPage").TeamMapPage;
let BotsPicker: typeof import("./library/BotsPicker").BotsPicker;
let MemorySection: typeof import("./MemorySection").default;
// a memory status as MemoryRefreshWords.dom.test.ts and MemorySection.test.ts read it (learning on, one extractor)
const memoryStatus = {
  mode: "active", held: false, capture: "on", recall: "on", storedMode: "active", policyRevision: 1, deletionEpoch: 0,
  model: { state: "ready", bytesDownloaded: 0, totalBytes: 0, revision: "r", model: "m" }, semantic: { state: "ready", done: 0, total: 0 },
  records: { candidate: 0, active: 1, archived: 0, superseded: 0, deleted: 0 }, backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, oldestQueuedAt: null },
  deletion: { pending: 0 }, workerError: null, scopes: [], classificationEvolution: null, procedureEvolution: null,
  configuration: { extractorInstanceId: null, excludedThreadIds: [] }, extractors: [{ instanceId: "@murage/flux-fast", label: "Flux Router · Fast", eligible: true }],
  learning: {
    revision: 1, defaultOn: true, connection: { instanceId: "@murage/flux-fast", source: "default", label: "Flux Router · Fast" },
    settings: { version: 3, automaticFacts: true, automaticProcedures: true, reviewMode: false, perCallOutputTokens: { extraction: 2000, grounding: 64, reflection: 8000 }, ceiling: { input: 100_000_000, output: 15_000_000 }, callsPerMinute: 6, learnFrom: { chats: true, channels: true }, botsPaused: [] },
    ceiling: { month: "2026-12", input: 100_000_000, output: 15_000_000, inputUsed: 0, outputUsed: 0, paused: false },
  },
};
let useStore: typeof import("@/state/store").useStore;
let SettingsAddressLink: typeof import("./SettingsAddressLink").SettingsAddressLink;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    // the slow read of a real Cloud home: every other read answers at once
    if (url.includes(slow)) await new Promise((resolve) => setTimeout(resolve, ROSTER_MS));
    if (url.includes("/api/bots?view=sidebar")) {
      rosterReads += 1;
      // a server that cannot answer the roster read (every read fails until the fixture heals)
      if (failRoster) return Response.json({ error: "fixture failure" }, { status: 500 });
      return Response.json({ bots: roster, groups: [] });
    }
    // Team map's own read: no handoffs (lib/team-map.ts EMPTY_TEAM_MAP_SNAPSHOT)
    if (url.includes("/api/team-map")) return Response.json({ collaborations: [], queued: [], running: [] });
    if (url.includes("/api/routines")) return failRoutines ? Response.json({ error: "fixture failure" }, { status: 500 }) : Response.json({ routines, runs: [] });
    if (url.includes("/api/owner-prefs/today-view")) return Response.json({ view: todayView, canSave: true });
    // as in a packaged app, the dev-only proof route 404s (live-events.ts ensureDesktopSurfaceSecret), so a reconnect opens its stream
    if (url.includes("/api/desktop-secret")) return new Response(null, { status: 404 });
    // Settings > Memory's own reads (MemorySection.tsx:211 status, the learning history): answered at once
    if (url.includes("/api/memory/status")) return Response.json(memoryStatus);
    if (url.includes("/api/memory/action")) return Response.json({ events: [], nextCursor: null, records: [], scopeIds: [], ownerPersonId: "fixture-owner", bindings: [] });
    return Response.json({});
  }));
  // jsdom has no element scrolling or ResizeObserver; the chat view uses both once the roster has arrived
  Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, value: () => {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  // a window on screen: the live stream only reconnects while the page is visible (live-events.ts isVisible)
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{ width: 100, height: 20 }] as unknown as DOMRectList);
  ({ default: App } = await import("@/App"));
  ({ RootErrorBoundary } = await import("./RootErrorBoundary"));
  // the Routines page is a lazy chunk: loaded here, so a door opened under fake time is not racing a real module read
  await import("@/components/RoutinesPage");
  ({ StoreProvider } = await import("@/state/store"));
  ({ TeamMapPage } = await import("./TeamMapPage"));
  ({ BotsPicker } = await import("./library/BotsPicker"));
  ({ default: MemorySection } = await import("./MemorySection"));
  ({ useStore } = await import("@/state/store"));
  // the palette is a lazy chunk too
  await import("./CommandPalette");
  await import("./SettingsModal");
  // Today's Detailed blocks are lazy chunks too (TodayView.tsx DoneDetailedChunk)
  await import("./today/board-parts"); // the board loads after the first paint since 1.0.27
  await import("./today/TeamToday");
  ({ SettingsAddressLink } = await import("./SettingsAddressLink"));
  vi.useFakeTimers({ shouldAdvanceTime: false });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
}, 60_000);
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Stream.latest = null;
  Stream.opened = 0;
  rosterReads = 0;
  live = null;
  failRoster = false;
  routines = [];
  todayView = "calm";
  slow = "/api/bots?view=sidebar";
  Reflect.deleteProperty(Element.prototype, "scrollTo");
  Reflect.deleteProperty(document, "visibilityState");
});
let live: Stream | null = null;
/** A live server: a stream the store opens (again) is opened and says hello, so the app stays connected. */
const keepLive = () => {
  const stream = Stream.latest;
  if (!stream || stream === live) return;
  live = stream;
  act(() => stream.onopen?.());
  act(() => stream.send({ kind: "hello", resumed: false, cursor: "s:1" }, "s:1"));
};
const advance = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  keepLive();
};
const text = () => document.body.textContent ?? "";
/** Opens the app with the live stream up at once; the roster answers ROSTER_MS after it was asked for. */
/** The Skills library's bot picker as TeamLibraryPanel.tsx:509 feeds it (the visible roster), list view (SkillDetailPane.tsx:265). */
function LibraryPicker() {
  const { state } = useStore();
  return createElement(BotsPicker, { skillId: "library:fixture", skill: { ...pickerSkill, bots: [] }, bots: state.bots.filter((b) => !b.hidden), onChanged: () => {}, view: "list" });
}
const pickerSkill = {
  ref: "library:fixture", name: "Fixture skill", description: "", kind: "library", source: "Library", verdict: "clean", usedBy: [], skipped: [],
  text: "", files: [], scan: { verdict: "clean", findings: [] }, bots: [],
} as unknown as Parameters<typeof BotsPicker>[0]["skill"];
const open = async (bots: unknown[], page?: "team-map" | "bots-picker" | "memory") => {
  roster = bots;
  // Team map is a page of the shell; here it is mounted alone under the real StoreProvider (same store, same roster read)
  const tree = page ? createElement(StoreProvider, null, page === "team-map" ? createElement(TeamMapPage) : page === "memory" ? createElement(MemorySection as FC<{ cards?: boolean }>, { cards: true }) : createElement(LibraryPicker)) : createElement(App);
  await act(async () => { root.render(createElement(RootErrorBoundary, null, tree)); });
  await advance(10);
  // the stream opens and says hello before the roster answers: the app is connected, and the roster is asked for at
  // once (a fresh hello hydrates), while the list is still on its way
  keepLive();
  await advance(10);
};

// One row per site of SITES.md that reads the roster (state.bots): where it is reached from, and its empty line.
const SITES = [
  // App.tsx Shell: no conversation open, the main view's spinner
  { site: "main view (App.tsx)", door: null, empty: "No bots yet", spinner: true },
  // the Routines door: RoutinesPage's calendar lists the bots to drag onto the week (routines/CalendarSidebar.tsx)
  { site: "Routines calendar bot list (CalendarSidebar.tsx)", door: "Routines", empty: "Create a bot to schedule work.", spinner: false },
] as const;
const go = async (door: string | null) => {
  if (!door) return;
  const button = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === door);
  expect(button, `the ${door} door`).toBeDefined();
  await act(async () => { button!.click(); });
  await advance(10);
  // the page itself is drawn (not its loading fallback), or a pending frame proves nothing
  expect(document.querySelector(door === "Routines" ? '[role="tab"][aria-selected="true"]' : 'input[placeholder="Search bots"]'), `the ${door} page`).not.toBeNull();
};

describe.each(SITES)("H105 an empty line only after its list has loaded once: $site", ({ door, empty, spinner }) => {
  it("4 bots answering after 3 s: never the empty line until then, and not after", async () => {
    await open([1, 2, 3, 4].map(bot));
    await go(door);
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(text()).not.toContain("Reconnecting to Murage");
    // the loading look is up (the existing spinner) while the roster is on its way
    if (spinner) expect(document.querySelector("main .animate-spin")).not.toBeNull();
    expect(seen.filter((frame) => frame.includes(empty))).toEqual([]);
    await advance(ROSTER_MS);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain("Fixture helper 1");
    expect(text()).not.toContain(empty);
  }, 60_000);

  it("control: a home with no bots shows the empty line once the answer has arrived", async () => {
    await open([]);
    await go(door);
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain(empty);
  }, 60_000);
});

describe("H105 a failed first roster read: the app says it is reconnecting, never 'No bots yet'", () => {
  // live-events.ts: a snapshot that fails after hello is a lost connection; the app says "Reconnecting to Murage…" (existing
  // words) and opens the stream again by itself, and each new hello reads the roster again.
  it("the read fails: 'Reconnecting to Murage…' is said, and no frame claims there are no bots", async () => {
    failRoster = true;
    await open([1, 2, 3, 4].map(bot));
    const seen: string[] = [];
    for (let t = 0; t < 2 * ROSTER_MS; t += 250) {
      await advance(250);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    // said while each attempt is down (the store reconnects by itself in between)
    expect(seen.some((frame) => frame.includes("Reconnecting to Murage"))).toBe(true);
    expect(seen.filter((frame) => frame.includes("No bots yet"))).toEqual([]);
  }, 60_000);

  // MAIN-RULING :24075 (1): the heal leg. The server recovers; the store's own reconnect (live-events.ts scheduleReconnect)
  // opens a new stream, its hello reads the roster again, and the bots show with no click.
  it("the read fails, then the server heals: the automatic reconnect brings the bots back with no click", async () => {
    failRoster = true;
    await open([1, 2, 3, 4].map(bot));
    const down: string[] = [];
    for (let t = 0; t < 2 * ROSTER_MS; t += 250) {
      await advance(250);
      down.push(text());
    }
    expect(down.some((frame) => frame.includes("Reconnecting to Murage"))).toBe(true);
    const before = { streams: Stream.opened, reads: rosterReads };
    failRoster = false;
    const seen: string[] = [];
    for (let t = 0; t < 30_000 && !text().includes("Fixture helper 1"); t += 250) {
      await advance(250);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(text(), `heal: streams ${before.streams}->${Stream.opened}, roster reads ${before.reads}->${rosterReads}`).toContain("Fixture helper 1");
    expect(text()).not.toContain("Reconnecting to Murage");
    expect([...down, ...seen].filter((frame) => frame.includes("No bots yet"))).toEqual([]);
  }, 60_000);
});

describe("H105 Team map: 'No Chief of Staff yet' only once the roster has answered (TeamMapPage.tsx)", () => {
  const chief = { ...bot(1), chiefOfStaff: true, chiefScope: "workspace" };
  it("a Chief answering after 3 s: never the no-Chief line until then", async () => {
    await open([chief, bot(2)], "team-map");
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => frame.includes("No Chief of Staff yet"))).toEqual([]);
    await advance(ROSTER_MS);
    expect(text()).toContain("Fixture helper 1");
    expect(text()).not.toContain("No Chief of Staff yet");
  }, 60_000);

  it("control: a roster with no Chief says so once it has arrived", async () => {
    await open([bot(2)], "team-map");
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain("No Chief of Staff yet");
  }, 60_000);
});

// Today's "Your day" card (TodayView.tsx:280 -> today/YourDay.tsx:41): its empty line is a claim about the routines read.
// Both layouts of the owner's saved view: Calm (TodayView.tsx:359 Done card) and Detailed (TodayView.tsx:298 -> today/TeamToday.tsx
// DoneDetailed, its own Done card with every run).
describe.each(["calm", "detailed"] as const)("H105 Today (%s view): no empty-day line until /api/routines has answered (YourDay.tsx)", (view) => {
  const chief = { ...bot(1), chiefOfStaff: true, chiefScope: "workspace" };
  // both empty-day lines of today/YourDay.tsx emptyDayLine (en.json ux.l2a.today.day.none / ux.l2a.today.routinesEmpty)
  const NONE = "No routines yet";
  // every Today line that speaks for the routines read: Your day (YourDay.tsx:43, both lines), Done today (TodayCards.tsx:124,
  // ux.l2a.today.done.empty) and the lead (TodayView.tsx:216, ux.l2a.today.lead.quiet)
  const CLAIMS = [NONE, "Nothing scheduled for today.", "Nothing finished yet today", "Nothing ran yet today"];
  const openToday = async () => {
    slow = "/api/routines";
    todayView = view;
    await open([chief, bot(2)]);
    await advance(10);
    const door = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Today");
    expect(door, "the Today door").toBeDefined();
    await act(async () => { door!.click(); });
    await advance(10);
    expect(text(), "the Today page").toContain("Your day");
    // the saved view has answered and the page is drawn in it (Detailed: its own grid, TodayView.tsx data-today-view)
    await advance(10);
    expect(document.querySelector('[data-today-view="detailed"]') !== null, `the ${view} layout`).toBe(view === "detailed");
  };
  it("a routine answering after 3 s: never 'No routines yet' until then", async () => {
    routines = [{ id: "fixture-routine", name: "Fixture routine", prompt: "", botId: "fixture-bot-1", enabled: false, schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, target: "bot", runOn: "ember", durationMinutes: 5, nextRunAt: null }];
    await openToday();
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => CLAIMS.some((claim) => frame.includes(claim)))).toEqual([]);
    await advance(ROSTER_MS);
    expect(text()).not.toContain(CRASH);
    // the routine has arrived (one that is never due), and the "none" claim never came. 1.0.27: a Your day card with
    // nothing to say folds away, so its going is the sign (was the line "Nothing scheduled for today.").
    expect(document.getElementById("today-day")).toBeNull();
    expect(text()).not.toContain(NONE);
  }, 60_000);

  it("control: a home with no routines says so once the answer has arrived", async () => {
    await openToday();
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain(NONE);
    // nothing is done and nothing ever was: no Done card (1.0.27: an empty block folds away; was "Nothing finished yet today")
    expect(document.getElementById("today-done")).toBeNull();
  }, 60_000);
});

// Ctrl+K (CommandPaletteHost.tsx:46 -> CommandPalette.tsx:170): the switcher's "nothing" line is a claim about the roster.
describe("H105 the palette: 'Nothing to switch to yet' only once the roster has answered (CommandPalette.tsx)", () => {
  const PALETTE_EMPTY = "Nothing to switch to yet";
  const press = async () => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })); });
    await advance(10);
    expect(document.querySelector('input[placeholder^="Search bots, channels"]'), "the palette").not.toBeNull();
  };
  it("4 bots answering after 3 s: the open palette never says there is nothing to switch to", async () => {
    await open([1, 2, 3, 4].map(bot));
    await press();
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => frame.includes(PALETTE_EMPTY))).toEqual([]);
    await advance(ROSTER_MS);
    expect(text()).toContain("Fixture helper 4");
    expect(text()).not.toContain(PALETTE_EMPTY);
  }, 60_000);

  it("control: a home with no bots or rooms says so once the answer has arrived", async () => {
    await open([]);
    await press();
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain(PALETTE_EMPTY);
  }, 60_000);
});

// The Skills library's bot picker (library/BotsPicker.tsx:80), fed the store's roster as TeamLibraryPanel.tsx:509 does.
describe("H105 the Skills library bot picker: 'You have no bots yet.' only once the roster has answered (BotsPicker.tsx)", () => {
  const PICKER_EMPTY = "You have no bots yet.";
  it("4 bots answering after 3 s: never the no-bots line until then", async () => {
    await open([1, 2, 3, 4].map(bot), "bots-picker");
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => frame.includes(PICKER_EMPTY))).toEqual([]);
    await advance(ROSTER_MS);
    expect(text()).toContain("Fixture helper 1");
    expect(text()).not.toContain(PICKER_EMPTY);
  }, 60_000);

  it("control: a home with no bots says so once the answer has arrived", async () => {
    await open([], "bots-picker");
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain(PICKER_EMPTY);
  }, 60_000);
});

// Settings > Memory's "Bots" card (MemorySection.tsx:146, fed state.bots at :270), mounted as MemoryPage.tsx:58 does: its empty line is a claim about the roster.
describe("H105 Memory: 'Your bots will appear here.' only once the roster has answered (MemorySection.tsx)", () => {
  const MEMORY_EMPTY = "Your bots will appear here.";
  it("4 bots answering after 3 s: never the no-bots line until then", async () => {
    await open([1, 2, 3, 4].map(bot), "memory");
    // the card is drawn (status answered), or a pending frame proves nothing
    expect(document.querySelector("#memory-bots-title"), "the Memory bots card").not.toBeNull();
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => frame.includes(MEMORY_EMPTY))).toEqual([]);
    await advance(ROSTER_MS);
    expect(text()).toContain("Fixture helper 1");
    expect(text()).not.toContain(MEMORY_EMPTY);
  }, 60_000);

  it("control: a home with no bots says so once the answer has arrived", async () => {
    await open([], "memory");
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain(MEMORY_EMPTY);
  }, 60_000);
});

// Settings (Ctrl+, App.tsx:313): its bots group says "No bots yet..." (SettingsModal.tsx:762, settings/BrowseBotsPage.tsx:33).
describe("H105 Settings: 'No bots yet. Your Chief arrives...' only once the roster has answered (SettingsModal.tsx)", () => {
  const SETTINGS_EMPTY = "No bots yet. Your Chief arrives";
  const openSettings = async () => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, metaKey: true, bubbles: true })); });
    await advance(10);
    await advance(10);
    const chooser = document.querySelector<HTMLButtonElement>("[data-settings-bot-cell]");
    expect(chooser).not.toBeNull();
    await act(async () => chooser!.click());
    expect(chooser!.getAttribute("aria-expanded")).toBe("true");
  };
  it("4 bots answering after 3 s: Settings never says there are no bots", async () => {
    await open([1, 2, 3, 4].map(bot));
    await openSettings();
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => frame.includes(SETTINGS_EMPTY))).toEqual([]);
    await advance(ROSTER_MS);
    expect(text()).toContain("Fixture helper 1");
    expect(text()).not.toContain(SETTINGS_EMPTY);
  }, 60_000);

  it("control: a home with no bots says so once the answer has arrived", async () => {
    await open([]);
    await openSettings();
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(text()).toContain(SETTINGS_EMPTY);
  }, 60_000);
});

// #10185: the app-wide keys (App.tsx) changed the screen behind an open dialog.
describe("app-wide keys while a dialog is open (App.tsx)", () => {
  const chord = async (key: string) => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true })); });
    await advance(10);
    await advance(10);
  };
  it("Settings waits for the dialog, then opens on the same key", async () => {
    await open([bot(1)]);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog"); dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    const settings = () => [...document.querySelectorAll('[role="dialog"], [data-settings-frame]')].filter(node => node !== dialog).length;
    const before = settings();
    await chord(",");
    expect(settings(), "behind the dialog").toBe(before);
    dialog.remove();
    await chord(",");
    expect(settings(), "with nothing over the app").toBeGreaterThan(before);
  }, 60_000);
});

// Settings > Browse bots (settings/BrowseBotsPage.tsx:36, under SettingsModal.tsx:882): reached by its own address, the link Settings
// copies for that page (settingsPageLink, SettingsBreadcrumb) pressed as a chat or help link (SettingsAddressLink.tsx ->
// open-settings-address.ts), so it can be open before the roster answers. Settings is drawn as App.tsx:616 draws it.
describe("H105 Settings > Browse bots: its 'No bots yet' only once the roster has answered (BrowseBotsPage.tsx)", () => {
  const SETTINGS_EMPTY = "No bots yet. Your Chief arrives";
  function SettingsHost() {
    const { state } = useStore();
    return state.appSettingsOpen ? createElement(SettingsModalC) : null;
  }
  let SettingsModalC: FC;
  const openBrowse = async (bots: unknown[]) => {
    roster = bots;
    ({ SettingsModal: SettingsModalC } = await import("./SettingsModal"));
    const { parseSettingsAddress } = await import("@/lib/settings-address");
    const { settingsPageLink } = await import("@/lib/settings-link");
    const address = parseSettingsAddress(settingsPageLink("browseBots"));
    expect(address, "the Browse bots address").not.toBeNull();
    const tree = createElement(StoreProvider, null, createElement(SettingsAddressLink, { address: address! }, "Browse bots link"), createElement(SettingsHost));
    await act(async () => { root.render(createElement(RootErrorBoundary, null, tree)); });
    await advance(10);
    keepLive();
    const link = [...document.querySelectorAll("button")].find((b) => b.textContent === "Browse bots link");
    expect(link, "the address link").toBeDefined();
    await act(async () => { link!.click(); });
    await advance(10);
    await advance(10);
    // the page itself is open (its filter box), not Settings' first page
    expect(document.querySelector("[data-settings-browse-bots]"), "the Browse bots page").not.toBeNull();
  };
  const page = () => document.querySelector("[data-settings-browse-bots]")?.textContent ?? "";
  it("4 bots answering after 3 s: the page never says there are no bots", async () => {
    await openBrowse([1, 2, 3, 4].map(bot));
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(page());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => frame.includes(SETTINGS_EMPTY))).toEqual([]);
    await advance(ROSTER_MS);
    expect(page()).toContain("Fixture helper 1");
    expect(page()).not.toContain(SETTINGS_EMPTY);
  }, 60_000);

  it("control: a home with no bots says so on the page once the answer has arrived", async () => {
    await openBrowse([]);
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(page()).toContain(SETTINGS_EMPTY);
  }, 60_000);
});

// Routines > All routines (routines/CalendarPage.tsx -> routines/RoutineSheet.tsx): its empty line is a claim about the routines read.
describe("H105 All routines: 'No routines yet' only once /api/routines has answered (RoutineSheet.tsx)", () => {
  const LIST_EMPTY = "No routines yet. Start one from a sentence.";
  const list = () => document.querySelector("[data-routine-list]")?.textContent ?? "";
  const openList = async () => {
    slow = "/api/routines";
    await open([1, 2].map(bot));
    await advance(10);
    await go("Routines");
    const button = [...document.querySelectorAll("button")].find((b) => b.getAttribute("role") === "tab" && b.textContent?.includes("List"));
    expect(button, "the All routines button").toBeDefined();
    await act(async () => { button!.click(); });
    await advance(10);
    expect(document.querySelector("[data-routine-list]"), "the All routines sheet").not.toBeNull();
  };
  it("a routine answering after 3 s: the sheet never says there are none", async () => {
    routines = [{ id: "fixture-routine", name: "Fixture routine", prompt: "", botId: "fixture-bot-1", enabled: false, schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, target: "bot", runOn: "ember", durationMinutes: 5, nextRunAt: null }];
    await openList();
    const seen: string[] = [];
    for (let t = 0; t < 2_800; t += 400) {
      await advance(400);
      seen.push(list());
    }
    expect(text()).not.toContain(CRASH);
    expect(seen.filter((frame) => frame.includes(LIST_EMPTY))).toEqual([]);
    await advance(ROSTER_MS);
    expect(list()).toContain("Fixture routine");
    expect(list()).not.toContain(LIST_EMPTY);
  }, 60_000);

  it("control: a home with no routines says so once the answer has arrived", async () => {
    await openList();
    await advance(ROSTER_MS + 500);
    expect(text()).not.toContain(CRASH);
    expect(list()).toContain(LIST_EMPTY);
  }, 60_000);
});

// MAIN-RULING :24341: a failed /api/routines read must not set routinesLoaded (store.tsx:3745 is its only writer, inside
// routinesHydrated). The read fails: Today never speaks for the routines; the server heals: the store's own retry of the
// routines read (store.tsx schedulePeripheralRetry, backoff 1 s, 2 s, 4 s...) brings the routine with no click.
describe("H105 a failed routines read: Today never says there are none, and the routine comes back by itself", () => {
  const chief = { ...bot(1), chiefOfStaff: true, chiefScope: "workspace" };
  const CLAIMS = ["No routines yet", "Nothing scheduled for today.", "Nothing finished yet today", "Nothing ran yet today"];
  // a server that cannot answer the routines read (every read fails until the fixture heals)
  afterEach(() => { failRoutines = false; });
  it("the read fails for 8 s, then heals: no empty-day line while down, the routine after", async () => {
    routines = [{ id: "fixture-routine", name: "Fixture routine", prompt: "", botId: "fixture-bot-1", enabled: false, schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, target: "bot", runOn: "ember", durationMinutes: 5, nextRunAt: null }];
    failRoutines = true;
    slow = "/api/none";
    await open([chief, bot(2)]);
    await advance(10);
    const door = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Today");
    expect(door, "the Today door").toBeDefined();
    await act(async () => { door!.click(); });
    await advance(10);
    expect(text(), "the Today page").toContain("Your day");
    const down: string[] = [];
    for (let t = 0; t < 8_000; t += 400) {
      await advance(400);
      down.push(text());
    }
    expect(text()).not.toContain(CRASH);
    expect(down.filter((frame) => CLAIMS.some((claim) => frame.includes(claim)))).toEqual([]);
    failRoutines = false;
    for (let t = 0; t < 40_000 && document.getElementById("today-day"); t += 400) await advance(400);
    expect(text()).not.toContain(CRASH);
    // the routine has arrived (one that is never due) with no click: Your day has nothing to say and folds (as above)
    expect(document.getElementById("today-day")).toBeNull();
    expect(text()).not.toContain("No routines yet");
  }, 60_000);
});
