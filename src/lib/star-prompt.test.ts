// The star ask (q1025-starask): when the modal (A desktop, D Cloud) and the Today card (C) may show, what each button does to
// the one shared state, and where nothing ever shows. Rows are the SPEC show rules: task count, day, idle, weekly cap, total
// cap, forever-off, and Cloud shows D only.
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  STAR_ASK_MAX,
  STAR_URL,
  clickDontAsk,
  clickStar,
  dayOfUse,
  freshStarState,
  noteAskShown,
  noteTurnFinished,
  openStarPage,
  parseStarState,
  readStarState,
  setStarPromptOn,
  starAskShows,
  starHeroShows,
  starPromptSetting,
  writeStarState,
  type StarContext,
  type StarState,
} from "./star-prompt";

const where = vi.hoisted(() => ({ cloudHome: false }));
vi.mock("./cloud-workspace", async (original) => ({ ...(await original<typeof import("./cloud-workspace")>()), isCloudHome: () => where.cloudHome }));

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date(2026, 10, 1, 9, 0, 0).getTime();
const at = (day: number, hour = 9) => new Date(2026, 10, 1 + day, hour, 0, 0).getTime();
const ctx = (extra: Partial<StarContext> = {}): StarContext => ({
  now: at(30),
  cloud: false,
  desktop: true,
  storeBuild: false,
  allowInStores: false,
  turnRunning: false,
  approvalOpen: false,
  setupOpen: false,
  panelOpen: false,
  ...extra,
});

/** `n` good tasks, the first on day 0 (T0). */
function tasks(n: number, firstDay = 0): StarState {
  let state = freshStarState();
  for (let i = 0; i < n; i += 1) state = noteTurnFinished(state, true, at(firstDay) + i * 60_000);
  return state;
}

function memoryStorage() {
  const map = new Map<string, string>();
  return { map, getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); }, removeItem: (key: string) => { map.delete(key); } };
}

describe("star ask: task count", () => {
  it("desktop: nothing before the 3rd successful task, both A and C from the 3rd", () => {
    expect(starAskShows(tasks(2), ctx())).toBeNull();
    expect(starHeroShows(tasks(2), ctx())).toBe(false);
    expect(starAskShows(tasks(3), ctx())).toBe("desktop");
    expect(starHeroShows(tasks(3), ctx())).toBe(true);
  });

  it("a failed task does not count, and leaves the app in the error case until a task goes well", () => {
    let state = tasks(2);
    state = noteTurnFinished(state, false, at(3));
    expect(state.okTasks).toBe(2);
    expect(starAskShows(state, ctx())).toBeNull();
    state = noteTurnFinished(tasks(3), false, at(3));
    expect(starAskShows(state, ctx())).toBeNull();
    expect(starHeroShows(state, ctx())).toBe(false);
    expect(starAskShows(noteTurnFinished(state, true, at(4)), ctx())).toBe("desktop");
  });
});

describe("star ask: day 3+", () => {
  it("not on day 1 or 2 of use, from day 3 on, by the owner's calendar", () => {
    const state = tasks(5);
    expect(dayOfUse(state, at(0, 23))).toBe(1);
    expect(starAskShows(state, ctx({ now: at(0, 23) }))).toBeNull();
    expect(starAskShows(state, ctx({ now: at(1, 23) }))).toBeNull();
    expect(starHeroShows(state, ctx({ now: at(1, 23) }))).toBe(false);
    // Day 3 starts at local midnight, not 48 hours after the first task.
    expect(dayOfUse(state, at(2, 0) + 60_000)).toBe(3);
    expect(starAskShows(state, ctx({ now: at(2, 0) + 60_000 }))).toBe("desktop");
    expect(starHeroShows(state, ctx({ now: at(2, 0) + 60_000 }))).toBe(true);
  });

  it("nothing at all before any task was seen", () => {
    expect(dayOfUse(freshStarState(), at(10))).toBe(0);
    expect(starAskShows(freshStarState(), ctx())).toBeNull();
  });
});

describe("star ask: only when idle", () => {
  const ready = tasks(3);
  it.each([
    ["during a turn", { turnRunning: true }],
    ["over an approval or question card", { approvalOpen: true }],
    ["during setup (or before setup is known)", { setupOpen: true }],
  ] as const)("neither the modal nor the card %s", (_label, busy) => {
    expect(starAskShows(ready, ctx(busy))).toBeNull();
    expect(starHeroShows(ready, ctx(busy))).toBe(false);
  });

  it("the modal waits while the Today card is on screen: never two asks at once", () => {
    expect(starAskShows(ready, ctx({ heroOnScreen: true }))).toBeNull();
    expect(starHeroShows(ready, ctx({ heroOnScreen: true }))).toBe(true);
  });

  it("the modal never over Settings (where billing lives) or another full-screen panel", () => {
    expect(starAskShows(ready, ctx({ panelOpen: true }))).toBeNull();
    expect(starAskShows(ready, ctx({ cloud: true, panelOpen: true, now: at(30) }))).toBeNull();
  });
});

describe("star ask: once a week, 4 times in total", () => {
  it("a shown modal waits 7 days, whatever button followed", () => {
    const shown = noteAskShown(tasks(3), at(10));
    expect(starAskShows(shown, ctx({ now: at(10) }))).toBeNull();
    expect(starAskShows(shown, ctx({ now: at(16, 23) }))).toBeNull();
    expect(starAskShows(shown, ctx({ now: at(10) + 7 * DAY }))).toBe("desktop");
  });

  it("never a 5th time", () => {
    let state = tasks(3);
    for (let i = 0; i < STAR_ASK_MAX; i += 1) {
      expect(starAskShows(state, ctx({ now: at(10 + i * 7) }))).toBe("desktop");
      state = noteAskShown(state, at(10 + i * 7));
    }
    expect(state.asks).toBe(4);
    expect(starAskShows(state, ctx({ now: at(400) }))).toBeNull();
  });

  it("the Today card has no weekly cap: it stays until starred or closed", () => {
    let state = tasks(3);
    for (let i = 0; i < STAR_ASK_MAX; i += 1) state = noteAskShown(state, at(10 + i));
    expect(starHeroShows(state, ctx({ now: at(15) }))).toBe(true);
  });
});

describe("star ask: gone for good", () => {
  it.each([
    ["after the star click", clickStar],
    ["after Don't ask again", clickDontAsk],
    ["after the Settings switch is turned off", (state: StarState) => setStarPromptOn(state, false)],
  ])("A, C and D all gone %s", (_label, press) => {
    const state = press(tasks(5));
    for (const now of [at(30), at(400)]) {
      expect(starAskShows(state, ctx({ now }))).toBeNull();
      expect(starHeroShows(state, ctx({ now }))).toBe(false);
      expect(starAskShows(state, ctx({ now, cloud: true, desktop: false }))).toBeNull();
    }
  });

  it("Don't ask again and the Settings switch are one flag", () => {
    const off = clickDontAsk(tasks(3));
    expect(starPromptSetting(off)).toBe(false);
    expect(starAskShows(setStarPromptOn(off, true), ctx())).toBe("desktop");
  });

  it("the old toast's second Not now and its star click carry over", () => {
    expect(parseStarState(JSON.stringify({ days: ["2026-11-01"], notNow: 2 })).off).toBe(true);
    expect(parseStarState(JSON.stringify({ days: ["2026-11-01"], notNow: 1 })).off).toBe(false);
    expect(parseStarState(JSON.stringify({ days: ["2026-11-01"], starred: true })).starred).toBe(true);
    expect(parseStarState(JSON.stringify({ days: ["2026-11-01"], off: true })).off).toBe(true);
  });
});

describe("star ask: Cloud homes show D only", () => {
  const cloud = (extra: Partial<StarContext> = {}) => ctx({ cloud: true, desktop: false, ...extra });
  it("D instead of A, never C", () => {
    expect(starAskShows(tasks(5), cloud())).toBe("cloud");
    expect(starHeroShows(tasks(5), cloud())).toBe(false);
    expect(starHeroShows(tasks(50), cloud({ desktop: true }))).toBe(false);
  });

  it("needs the 5th successful task", () => {
    expect(starAskShows(tasks(4), cloud())).toBeNull();
    expect(starAskShows(tasks(5), cloud())).toBe("cloud");
  });

  it("not in the first week", () => {
    expect(starAskShows(tasks(5), cloud({ now: at(6) }))).toBeNull();
    expect(starAskShows(tasks(5), cloud({ now: at(7) }))).toBe("cloud");
  });

  it("keeps the weekly and total caps", () => {
    const shown = noteAskShown(tasks(5), at(10));
    expect(starAskShows(shown, cloud({ now: at(12) }))).toBeNull();
    expect(starAskShows({ ...shown, asks: STAR_ASK_MAX }, cloud({ now: at(100) }))).toBeNull();
  });
});

describe("star ask: where it never shows", () => {
  it("not off the owner's computer (guest, room, remote audience) unless it is a Cloud home", () => {
    expect(starAskShows(tasks(3), ctx({ desktop: false }))).toBeNull();
    expect(starAskShows(tasks(3), ctx({ desktop: undefined }))).toBeNull();
    expect(starHeroShows(tasks(3), ctx({ desktop: false }))).toBe(false);
  });

  it("hidden in a store build unless the build flag allows it", () => {
    expect(starAskShows(tasks(3), ctx({ storeBuild: true }))).toBeNull();
    expect(starHeroShows(tasks(3), ctx({ storeBuild: true }))).toBe(false);
    expect(starAskShows(tasks(3), ctx({ storeBuild: true, allowInStores: true }))).toBe("desktop");
  });
});

describe("star ask: storage", () => {
  it("round-trips through the window's own storage under the old toast's key", () => {
    const storage = memoryStorage();
    writeStarState(noteAskShown(tasks(4), at(9)), storage);
    expect([...storage.map.keys()]).toEqual(["murage.starPrompt.v1"]);
    const back = readStarState(storage);
    expect(back).toMatchObject({ okTasks: 4, asks: 1, lastAsk: at(9), firstSeen: T0 });
  });

  it("reads damaged or hostile storage as a fresh state, never as an ask", () => {
    for (const raw of ["", "not json", "[]", "null", '{"okTasks":"9","asks":-4,"lastAsk":"soon","firstSeen":-1,"starred":"yes"}']) {
      const state = parseStarState(raw);
      expect(state.okTasks).toBe(0);
      expect(state.asks).toBe(0);
      expect(state.starred).toBe(false);
      expect(starAskShows(state, ctx())).toBeNull();
    }
  });

  it("works with no storage at all", () => {
    const refusing = { getItem() { throw new Error("no storage"); }, setItem() { throw new Error("no storage"); }, removeItem() {} };
    expect(readStarState(refusing)).toEqual(freshStarState());
    expect(() => writeStarState(tasks(3), refusing)).not.toThrow();
  });
});

describe("star ask: the link", () => {
  it("is the project page, and the click opens it in the system browser", async () => {
    expect(STAR_URL).toBe("https://github.com/FerroxLabs/murage");
    const openExternal = vi.fn(async () => true);
    const open = vi.fn();
    vi.stubGlobal("window", { muragebox: { openExternal }, open });
    await expect(openStarPage()).resolves.toBe(true);
    expect(openExternal).toHaveBeenCalledWith("https://github.com/FerroxLabs/murage");
    expect(open).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("star ask: wiring", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
  it("the modal is mounted once in the app, the card on Today, the toggle in Settings, and the old toast is gone", () => {
    expect(read("../App.tsx").match(/<StarAsk \/>/g)).toHaveLength(1);
    expect(read("../App.tsx")).not.toMatch(/StarPrompt/);
    expect(read("../components/today/TodayView.tsx")).toMatch(/<StarHeroCard \/>/);
    expect(read("../components/settings/pages/GeneralPage.tsx")).toMatch(/<StarPromptRow \/>/);
  });
});

describe("star ask: runtime frames", () => {
  let runtime: typeof import("./star-prompt");
  beforeEach(async () => {
    vi.stubGlobal("localStorage", memoryStorage());
    vi.resetModules();
    runtime = await import("./star-prompt");
  });

  it("counts finished turns that went well, and only finished turns", () => {
    runtime.noteStarTurn({ type: "content.delta" }, true, false);
    expect(runtime.getStarState().okTasks).toBe(0);
    runtime.noteStarTurn({ type: "turn.completed", ok: true }, true, false);
    runtime.noteStarTurn({ type: "turn.completed" }, true, false);
    runtime.noteStarTurn({ type: "turn.completed", ok: false }, true, false);
    expect(runtime.getStarState()).toMatchObject({ okTasks: 2, lastTurnOk: false });
  });

  it("counts on a Cloud home, but never a replayed frame or a frame off the owner's computer", () => {
    runtime.noteStarTurn({ type: "turn.completed" }, undefined, false);
    runtime.noteStarTurn({ type: "turn.completed" }, false, false);
    runtime.noteStarTurn({ type: "turn.completed" }, true, true);
    where.cloudHome = true;
    try {
      runtime.noteStarTurn({ type: "turn.completed" }, false, true);
      expect(runtime.getStarState()).toEqual(freshStarState());
      // The store's own call (knownComputer() is not true on a Cloud home): the home's local counter still counts.
      runtime.noteStarTurn({ type: "turn.completed" }, undefined, false);
      expect(runtime.getStarState().okTasks).toBe(1);
    } finally { where.cloudHome = false; }
  });

  it("a shown modal is written down at once", () => {
    runtime.markAskShown();
    expect(JSON.parse(localStorage.getItem(runtime.STAR_STORE_NAME) ?? "{}").asks).toBe(1);
  });
});
