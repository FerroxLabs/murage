// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// clouddiskdesk design rev2 (_small/clouddiskdesk-DESIGN.md), renderer half: a Cloud home that does not answer gets the one
// pointer sentence P1 on the banner (T1), the strip's graced open (T3/T4), a Cloud link main could not open (T14-T16, DW6r)
// and the Connect panel's lost/unreachable results (T17/T18). Answered refusals keep their own words (G2); the three string
// systems carry the same P1 (G3). P1 is the design's placeholder text: RED-WAITING-SEAN.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import type { CloudHomeBridge, Reachability } from "../../lib/cloud-workspace";
import { bannerState, CloudUnreachableBanner, CloudUnreachableBannerView } from "./CloudUnreachableBanner";
import { WorkspaceSwitch } from "./WorkspaceSwitch";
import { ConnectHome, ConnectHomeView } from "./ConnectHome";
import en from "../../locales/en.json";
import { cloudCopy } from "../../lib/cloud-copy";

vi.mock("../../lib/cloud-workspace", async (original) => ({
  ...await original<typeof import("../../lib/cloud-workspace")>(),
  isCloudOrigin: () => true,
}));

const P1 = "If it stays this way, My Cloud on the Murage site shows what is going on.";
const SILENT = `Your Cloud home isn't reachable. ${P1}`;
const FORBIDDEN = /\b(storage|disk|reset|full|space)\b/i;
const alerts = () => [...document.querySelectorAll('[role="alert"]')].map((node) => node.textContent ?? "");
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.setSystemTime(0);
});
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  Reflect.deleteProperty(window, "muragecloud");
});

describe("DW1 T1 the Cloud window banner on a silent home", () => {
  it("past the 150 s grace, the alert carries the pointer", async () => {
    const answer: Reachability = { ok: false, code: "unreachable", message: "Your Cloud home isn't reachable" };
    Object.defineProperty(window, "muragecloud", { configurable: true, value: { reachable: vi.fn(async () => answer) } });
    mount(createElement(CloudUnreachableBanner));
    await settle();
    await advance(150_000);
    const shown = document.querySelector('[role="status"]')?.textContent;
    expect(shown).toContain(P1);
    expect(document.body.textContent).not.toMatch(FORBIDDEN);
  });

  it("G2 an answered refusal, a paused account or a disconnect never gets the pointer", () => {
    for (const answer of [
      { ok: false, code: "sign-in-refused", message: "Your Cloud home refused this computer." },
      { ok: false, code: "pin-mismatch", message: "This isn't the Cloud home you paired with. Pair it again." },
      { ok: false, code: "suspended", message: "Paused." },
      { ok: false, code: "disconnected", message: "Disconnected." },
    ] as Reachability[]) {
      const state = bannerState(answer, 0, 1);
      cleanup();
      const view = state.kind === "unreachable" ? CloudUnreachableBannerView(state) : null;
      if (view) mount(view);
      expect(document.body.textContent ?? "").not.toContain(P1);
    }
  });
});

type LinkEvent = { kind: string; homeId?: string };
const HOME = { homeId: "home-a", origin: "https://home-a.example" };
function stripBridge(open: (homeId: string) => Promise<{ opened: boolean }>) {
  let link: ((event: LinkEvent) => void) | null = null;
  const raw = {
    state: vi.fn(async () => ({ enabled: true, cpSignedIn: true, paired: [HOME] })),
    open: vi.fn(open),
    connectStatus: vi.fn(async () => ({ open: true, pending: false, paired: true, lastResult: null })),
    listHomes: vi.fn(async () => []),
    onLinkEvent: (callback: (event: LinkEvent) => void) => { link = callback; return () => { link = null; }; },
  };
  return { bridge: raw as unknown as CloudHomeBridge, raw, link: (event: LinkEvent) => act(() => link?.(event)) };
}
const pressCloud = () => {
  const target = [...document.querySelectorAll("button")].find((b) => b.textContent === cloudCopy.switchCloudHome); // BUYCONNECT G2 names the Cloud entry
  if (!target) throw new Error("no Cloud home button");
  act(() => { target.click(); });
};
const usePasteRoute = () => {
  const trouble = [...document.querySelectorAll("button")].find((b) => b.textContent === cloudCopy.havingTrouble);
  if (trouble) act(() => { trouble.click(); });
};
const stripAlert = () => alerts().find((text) => text.includes("reachable")) ?? "";

describe("DW2 T3/T4 the strip's graced open on a silent home", () => {
  it("DW2a open never settles: after 150 s the strip says it with the pointer", async () => {
    const w = stripBridge(() => new Promise(() => {}));
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await settle(); await settle();
    pressCloud();
    await advance(150_000);
    expect(stripAlert()).toBe(SILENT);
  });

  it("DW2b open answers opened:false until the deadline: the same words", async () => {
    const w = stripBridge(async () => ({ opened: false }));
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await settle(); await settle();
    pressCloud();
    await advance(153_000);
    expect(stripAlert()).toBe(SILENT);
    expect(stripAlert()).not.toMatch(FORBIDDEN);
  });
});

describe("DW2c T4 the strip's retry deadline (ASTRA :16234 H2)", () => {
  it("the computer slept past the grace between two tries: the next opened:false ends on the deadline branch with the pointer, before the grace timer", async () => {
    const w = stripBridge(async () => ({ opened: false }));
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await settle(); await settle();
    pressCloud();
    await settle();
    expect(w.raw.open).toHaveBeenCalledTimes(1);
    // Elapsed time jumps past the 150 s grace (a sleep) while the timers have only moved one poll: the grace timer has not fired.
    const awake = performance.now() + 150_001;
    vi.spyOn(performance, "now").mockImplementation(() => awake);
    await advance(3_000);
    expect(w.raw.open).toHaveBeenCalledTimes(2);
    expect(stripAlert()).toBe(SILENT);
    await advance(10_000);
    expect(w.raw.open, "no try after the deadline").toHaveBeenCalledTimes(2);
  });
});

describe("DW6r T14-T16 a Cloud link main could not open (home silent)", () => {
  it("the strip opens that home with its grace, stays on the current view, and ends on the pointer", async () => {
    const w = stripBridge(async () => ({ opened: false }));
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await settle(); await settle();
    w.link({ kind: "unreachable", homeId: HOME.homeId });
    await settle();
    expect(w.raw.open).toHaveBeenCalledWith(HOME.homeId, true);
    expect(document.querySelector("[data-cloud-home-view]"), "not the Connect panel (FABLE :16200 M2)").toBeNull();
    expect(document.querySelector('[role="status"]')?.textContent).toBe("Reconnecting to your Cloud home");
    await advance(153_000);
    expect(stripAlert()).toBe(SILENT);
  });
});

const connectView = (code: string) => createElement(ConnectHomeView, {
  phase: "idle", secondsLeft: 0, paired: [], lastResult: { code, message: "main's own words", at: 0 }, retrySeconds: 0, busy: false, error: "", notice: "",
  joinWaitlist: async () => "error" as const, onConnect() {}, onCancel() {}, onPaste() {}, onOpen() {}, onDisconnect() {},
});

describe("DW7 T17/T18 the Connect panel's results", () => {
  it("DW7a lost: the pointer line is under the lost line", () => {
    mount(connectView("lost"));
    const lines = [...document.querySelectorAll("[data-connect-home] p")].map((node) => node.textContent);
    expect(lines).toContain(P1);
    expect(lines.indexOf(P1)).toBe(lines.indexOf(en["cloudConnect.result.lost"]) + 1);
  });

  it("DW7b unreachable: the pointer line", () => {
    mount(connectView("unreachable"));
    const lines = [...document.querySelectorAll("[data-connect-home] p")].map((node) => node.textContent);
    expect(lines).toContain(P1);
  });

  it("G2 every other result: no pointer", () => {
    for (const code of ["expired", "refused", "pin-mismatch", "home-busy", "took-too-long", "remove-on-my-cloud", "bad-link"]) {
      cleanup();
      mount(connectView(code));
      expect(document.body.textContent ?? "", code).not.toContain(P1);
    }
  });
});

/** The bridge-driven ConnectHome: main's connectStatus and connectPaste answers, the panel's parent passing paired as main reports it. */
function connectWorld(status: Record<string, unknown>, paste: () => Promise<{ homeId: string }>, paired: typeof HOME[] = []) {
  const raw = {
    connectStatus: vi.fn(async (): Promise<Record<string, unknown>> => ({ open: true, pending: false, startedAt: null, attempted: false, paired: paired.length > 0, lastResult: null, disconnected: false, ...status })),
    connectPaste: vi.fn(paste),
    open: vi.fn(async () => ({ opened: true })),
  };
  let view: ReturnType<typeof mount>;
  const render = (homes: typeof HOME[]) => createElement(ConnectHome, { bridge: raw as unknown as CloudHomeBridge, paired: homes, onChanged: () => view.rerender(render([HOME])) });
  view = mount(render(paired));
  return raw;
}

describe("DW7 T17/T18 through the bridge-driven ConnectHome", () => {
  for (const [row, code] of [["DW7a", "lost"], ["DW7b", "unreachable"]]) {
    it(`${row} a ${code} result main reports: the pointer line under it`, async () => {
      connectWorld({ pending: true, startedAt: 0, attempted: true, lastResult: { code, message: "main's own words", at: 0 } }, async () => ({ homeId: HOME.homeId }));
      await settle(); await settle();
      const lines = [...document.querySelectorAll("[data-connect-home] p")].map((node) => node.textContent);
      expect(lines, code).toContain(P1);
    });
  }

  it("DW7c Use copied link enrolled this computer, then the home did not answer (ASTRA :16234 H1 sibling): the paired panel shows main's words with the pointer", async () => {
    const raw = connectWorld({ pending: true, startedAt: 0 }, async () => { throw new Error(SILENT); });
    await settle(); await settle();
    // main now has the home paired and the unreachable result kept (cloud-home-client acceptDoorLink, healthWithRetry)
    raw.connectStatus.mockImplementation(async () => ({ open: true, pending: false, startedAt: null, attempted: false, paired: true, lastResult: { code: "unreachable", message: "Your Cloud home isn't reachable", at: 0 }, disconnected: false }));
    usePasteRoute(); // G8: Use copied link sits behind "Having trouble?"
    const paste = [...document.querySelectorAll("button")].find((b) => b.textContent === en["cloudConnect.useCopiedLink"]);
    if (!paste) throw new Error("no Use copied link button");
    act(() => { paste.click(); });
    await settle(); await settle(); await settle();
    expect(document.querySelector("[data-connect-home] ul"), "the panel is on the paired phase").not.toBeNull();
    expect(alerts()).toContain(SILENT);
    expect(raw.open).not.toHaveBeenCalled();
  });
});

describe("G2 a refused Use copied link before pairing says it once", () => {
  it("the result line only, no second alert from the same refusal", async () => {
    const raw = connectWorld({ pending: true, startedAt: 0 }, async () => { throw new Error("main's refusal words"); });
    await settle(); await settle();
    raw.connectStatus.mockImplementation(async () => ({ open: true, pending: true, startedAt: 0, attempted: false, paired: false, lastResult: { code: "refused", message: "main's refusal words", at: 0 }, disconnected: false }));
    usePasteRoute(); // G8: Use copied link sits behind "Having trouble?"
    const paste = [...document.querySelectorAll("button")].find((b) => b.textContent === en["cloudConnect.useCopiedLink"]);
    if (!paste) throw new Error("no Use copied link button");
    act(() => { paste.click(); });
    await settle(); await settle(); await settle();
    expect(alerts()).toEqual([en["cloudConnect.result.refused"]]);
  });
});

describe("G3 one pointer in three string systems", () => {
  it("main's COPY, the renderer's cloudCopy and en.json cloudConnect.myCloudPointer are the same words, with no cause in them", async () => {
    const { COPY } = await import("../../../electron/cloud-home-client.mjs");
    const { cloudCopy } = await import("../../lib/cloud-copy");
    expect(COPY.myCloudPointer).toBe(P1);
    expect(cloudCopy.myCloudPointer).toBe(COPY.myCloudPointer);
    expect((en as Record<string, string>)["cloudConnect.myCloudPointer"]).toBe(COPY.myCloudPointer);
    expect(COPY.unreachableAsk).toBe(`${COPY.unreachable}. ${COPY.myCloudPointer}`);
    expect(P1).not.toMatch(FORBIDDEN);
    // The 8 translations are Sean's words (RED-WAITING-SEAN); until they land the 8 locales fall back to English.
  });
});

describe("DW6r T14-T16 extended (ASTRA :16301 H1, ARBITER :16319): a link for home B while home A is still retrying", () => {
  it("the newest link wins: B is opened at once with its own grace, A is tried no more, and B ends on the pointer", async () => {
    const w = stripBridge(async () => ({ opened: false }));
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await settle(); await settle();
    pressCloud();
    await advance(6_000);
    expect(w.raw.open.mock.calls.every(([id]) => id === HOME.homeId), "A is the one retrying").toBe(true);
    w.link({ kind: "unreachable", homeId: "home-b" });
    await settle();
    expect(w.raw.open).toHaveBeenCalledWith("home-b", true);
    const triesOfA = w.raw.open.mock.calls.filter(([id]) => id === HOME.homeId).length;
    await advance(153_000);
    expect(w.raw.open.mock.calls.filter(([id]) => id === HOME.homeId).length, "A is tried no more").toBe(triesOfA);
    expect(stripAlert()).toBe(SILENT);
  });
});
