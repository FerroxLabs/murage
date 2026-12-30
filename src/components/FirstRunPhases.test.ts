// THE PHASE BAR IS A LIST, NOT A GATE.
//
// The shape is what is worth pinning here. The version this replaces put a
// modal over an app the person had not met yet, and its buttons walked them
// into a settings pane. So: no backdrop, no dialog role, no focus trap, a
// close control that is reachable from the keyboard, and one sentence saying
// out loud that closing it stops nothing.
//
// AND THE NUMBERS, which are the reason this is a bar of pills and not the
// 272px column it replaced. They are computed from the phases actually shown,
// so a machine with nothing to think with is numbered one to four rather than
// being shown a phase it will never be offered.
//
// Rendered rather than read, because "it says five phases" and "it says the
// right five phases in the right order" are not the same claim. The store and
// the harness are mocked away: what the bar draws from a given view is the
// whole subject.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// EVERY PANEL IN THE APP OPEN AT ONCE, and a desktop that has answered.
//
// The bar must be conditioned on NOTHING a dialog changes, and the way to
// show that is to render it with every one of those flags true rather than to
// grep the source for their names. `dispatched` is read by the wiring tests
// below.
const storeState: Record<string, unknown> = {
  settingsOpen: true,
  pluginsOpen: true,
  computerOpen: true,
  inspectorOpen: true,
  appSettingsOpen: true,
  teamMapMemoryOpen: true,
};
const dispatched: Array<Record<string, unknown>> = [];

vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { windowChrome: "native" } }) }));
vi.mock("@/state/store", () => ({
  api: async () => ({}),
  useStore: () => ({ state: storeState, dispatch: (action: Record<string, unknown>) => { dispatched.push(action); } }),
}));

let surfaceAnswer: boolean | undefined = true;
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => surfaceAnswer }));

let liveView: unknown = null;
vi.mock("./FirstRunChrome", () => ({
  useSetupView: () => ({ view: liveView, refresh: () => {} }),
}));

const { FirstRunPhases, FirstRunPhasesBody } = await import("./FirstRunPhases");
const { FIRST_RUN_PHASES, firstRunPhaseRows, forgetFirstRunStarted, resetFirstRunPhases } = await import("@/lib/first-run");
const { SETUP_STEPS } = await import("../../shared/setup");

type View = Parameters<typeof FirstRunPhasesBody>[0]["view"];
type Status = View["steps"][number]["status"];

const source = readFileSync(fileURLToPath(new URL("./FirstRunPhases.tsx", import.meta.url)), "utf8");
/** The component with its prose removed. Its comments name the things it
 *  deliberately is NOT, so a scan for those names has to read the code and
 *  not the explanation of the code. */
const code = source.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n");

function view(statuses: Partial<Record<string, Status>> = {}, over: Partial<View> = {}): View {
  const steps = SETUP_STEPS.map((id) => {
    const status = statuses[id] ?? "open";
    return { id, done: status === "done", ...(status === "skipped" ? { skipped: true } : {}), status };
  });
  const done = steps.filter((step) => step.done).length;
  return {
    version: 3,
    startedAt: 1,
    ownerName: "",
    engine: { ready: true },
    agents: [],
    signedOutAgents: [],
    routines: { total: 0, briefId: null, briefRan: false },
    crewSize: 0,
    fluxReady: false,
    nothingToThinkWith: false,
    connectedJobApps: [],
    firstRun: true,
    progress: { done, total: steps.length },
    blocked: [],
    next: steps.find((step) => !step.done && step.status !== "skipped")?.id ?? null,
    steps,
    ...over,
  } as View;
}

const render = (v: View = view()) =>
  renderToStaticMarkup(createElement(FirstRunPhasesBody, { view: v, onClose: vi.fn() }));

/** Names a pill the way the product names it, rather than repeating its copy
 *  into the test and pinning the words instead of the behaviour. */
const LABELS = new Map(firstRunPhaseRows(view()).map((row) => [row.id as string, row.label]));
const labelFor = (id: string): string => LABELS.get(id) ?? id;

describe("the bar lists the server's five phases", () => {
  it("draws a pill per step, in the order the view sent them", () => {
    const html = render();
    const positions = SETUP_STEPS.map((id) => html.indexOf(labelFor(id)));
    expect(positions.every((at) => at > -1)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(html.match(/<li/g) ?? []).toHaveLength(SETUP_STEPS.length);
  });

  it("numbers them from one, in the order they are shown", () => {
    const rows = firstRunPhaseRows(view());
    expect(rows.map((row) => row.number)).toEqual([1, 2, 3, 4, 5]);
    const html = render();
    for (const row of rows) expect(html, row.label).toContain(row.label);
  });

  it("marks what is done, what was passed over and what they are on", () => {
    const html = render(view({ hello: "done", detect: "skipped" }));
    expect(html).toContain(FIRST_RUN_PHASES.state.done);
    expect(html).toContain(FIRST_RUN_PHASES.state.skipped);
    expect(html).toContain(FIRST_RUN_PHASES.state.now);
    // ...and the one they are on is said in the word ARIA has for it, not
    // only in a border colour.
    expect(html.match(/aria-current="step"/g) ?? []).toHaveLength(1);
  });

  it("strikes the full visible Flux Router label when the step was passed over", () => {
    const html = render(view({ hello: "done", detect: "done", flux: "skipped" }));
    const pill = html.match(/<li [^>]*data-mark="skipped"[^>]*>.*?<\/li>/)?.[0];
    expect(pill).toContain("line-through");
    expect(pill).toContain(`>${labelFor("flux")}<span class="sr-only">, ${FIRST_RUN_PHASES.state.skipped}`);
  });

  it("builds the list from the view and never from a list of its own", () => {
    // A hard-coded step list here would go stale the moment the server's
    // did, and would be able to claim progress the workspace has not earned.
    // The second argument is the renderer's own connection, which only marks
    // a pill as waiting; every row still comes from the view.
    expect(code).toContain("firstRunPhaseRows(view, online)");
    for (const id of SETUP_STEPS) expect(code, id).not.toContain(`"${id}"`);
  });
});

// THE MACHINE WITH NOTHING ON IT SEES FOUR, NOT FIVE.
//
// A clean install used to dead-end: it was held on a step that needed a usable
// model, and the key that would have provided one sat behind that step. The
// five-step cut fixes it by skipping detection entirely on such a machine, and
// the bar has to agree. A second pill sitting crossed off, for a report that
// was never written, says the flow did something it did not do.
describe("a machine with nothing to think with", () => {
  const blank = () =>
    view({ detect: "done" }, { nothingToThinkWith: true, next: "flux" });

  it("drops the phase that is never shown and renumbers what is left", () => {
    const rows = firstRunPhaseRows(blank());
    expect(rows.map((row) => row.id)).toEqual(["hello", "flux", "chat", "flow"]);
    expect(rows.map((row) => row.number)).toEqual([1, 2, 3, 4]);
    const html = render(blank());
    expect(html.match(/<li/g) ?? []).toHaveLength(4);
    expect(html).not.toContain(labelFor("detect"));
  });

  it("still draws it when the server says that phase is open", () => {
    // `nothingToThinkWith` with an unsettled `detect` is a contradiction, and
    // hiding a step the person is still being asked to take is the worse of
    // the two answers to one.
    const rows = firstRunPhaseRows(view({}, { nothingToThinkWith: true, next: "detect" }));
    expect(rows.map((row) => row.id)).toEqual([...SETUP_STEPS]);
    expect(rows.find((row) => row.id === "detect")?.mark).toBe("now");
  });
});

describe("it is not a gate", () => {
  it("renders no backdrop, no dialog and no modal", () => {
    const html = render();
    expect(html).not.toMatch(/inset-0|fixed/);
    expect(html).not.toMatch(/role="dialog"|aria-modal/);
    expect(code).not.toMatch(/role="dialog"|aria-modal|autoFocus|\.focus\(\)/);
  });

  it("closes from the keyboard, with a control that says what it does", () => {
    const html = render();
    expect(html).toContain('type="button"');
    expect(html).toContain(`aria-label="${FIRST_RUN_PHASES.close}"`);
    expect(html).toContain("focus-visible:ring-2");
  });

  it("says in so many words that closing it stops nothing", () => {
    // Said to the accessibility tree rather than printed across a strip of
    // pills, and wired to the bar so it is actually announced: an orphan
    // paragraph nothing points at is not a promise anybody hears.
    const html = render();
    expect(html).toContain(FIRST_RUN_PHASES.footer);
    const described = html.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(described).toBeTruthy();
    expect(html).toContain(`id="${described}"`);
    const paragraph = html.slice(html.indexOf(`id="${described}"`));
    expect(paragraph.slice(0, paragraph.indexOf("</p>"))).toContain(FIRST_RUN_PHASES.footer);
  });

  it("holds no key field and no settings road", () => {
    // Everything the first run asks for is asked in the conversation. A bar
    // that grew a second Flux field, or a button into a settings pane, would
    // be the thing this release deleted, rebuilt.
    expect(code).not.toMatch(/<input|type="password"|apiKey/);
    expect(code).not.toContain("toggleAppSettings");
  });
});

// THE WIRED COMPONENT, RENDERED. NOTHING IN THIS FILE USED TO RENDER IT.
//
// Everything above drives `FirstRunPhasesBody`, which takes a view as a prop
// and has no conditions in it at all. `FirstRunPhases` is the one with the
// conditions: the desktop check, the view check, the latch, and the effect
// that selects the Chief. The guard on all of that was two greps for the
// ABSENCE of the identifiers `appSettingsOpen` and `pluginsOpen` in the
// source. A reviewer added a real early return hiding the bar whenever
// Settings was open and 11 tests stayed green, because an early return can be
// written a thousand ways and a scan for two names sees one of them.
//
// So the wired component is rendered here, with every panel flag in the store
// true at once. If anything in it comes to depend on a dialog, the bar
// disappears from this markup and these fail.
describe("the wired bar", () => {
  beforeEach(() => {
    resetFirstRunPhases();
    dispatched.length = 0;
    surfaceAnswer = true;
    liveView = view();
  });

  const wired = () => renderToStaticMarkup(createElement(FirstRunPhases));

  it("draws itself with every panel in the app open", () => {
    const html = wired();
    for (const id of SETUP_STEPS) expect(html, `${id} is missing while a dialog is open`).toContain(labelFor(id));
    expect(html.match(/<li/g) ?? []).toHaveLength(SETUP_STEPS.length);
    expect(html).toContain(FIRST_RUN_PHASES.footer);
  });

  it("still draws itself when the panels are all shut, so the test above is not the only shape it works in", () => {
    for (const key of Object.keys(storeState)) storeState[key] = false;
    try {
      expect(wired()).toContain(labelFor("hello"));
    } finally {
      for (const key of Object.keys(storeState)) storeState[key] = true;
    }
  });

  // ...and the conditions it IS allowed to have, so "it always renders" is
  // not what the tests above are really asserting.
  it("draws nothing where it is not allowed to", () => {
    surfaceAnswer = undefined;
    expect(wired(), "the unknown surface answer drew the bar").toBe("");
    surfaceAnswer = false;
    expect(wired(), "a paired phone drew the bar").toBe("");

    surfaceAnswer = true;
    liveView = null;
    expect(wired(), "the bar drew before the server had answered").toBe("");

    // A fresh session on a set-up install. (A session that WATCHED the run
    // end keeps the bar one beat for "All set"; that is tested in
    // src/lib/first-run.test.ts.)
    forgetFirstRunStarted();
    liveView = view({}, { firstRun: false, next: null, progress: { done: 5, total: 5 } });
    expect(wired(), "the bar drew on an install that is not in its first run").toBe("");
  });

  it("goes away when it is closed, and comes back when something asks for it", async () => {
    const { closeFirstRun, openFirstRun } = await import("@/lib/first-run");
    expect(wired()).toContain(labelFor("hello"));
    closeFirstRun();
    expect(wired(), "closing the bar left it on screen").toBe("");
    openFirstRun();
    expect(wired(), "asking for the first run did not bring the bar back").toContain(labelFor("hello"));
  });
});

// ON A MAC THE BAR IS THE TOP OF THE WINDOW. The window's close, minimise and
// zoom buttons sit inset over its left edge, so the first pill was drawn under
// them (0.1.61 final check). The bar leaves their width free there, and it is
// the window's drag handle like the sidebar's header, with its controls
// excluded so they still take clicks.
describe("the bar under macOS window buttons", () => {
  const renderMac = (macInset: boolean) =>
    renderToStaticMarkup(createElement(FirstRunPhasesBody, { view: view(), onClose: vi.fn(), macInset }));
  it("keeps the first pill clear of the window buttons on a Mac", () => {
    const html = renderMac(true);
    expect(html).toContain('data-window-buttons-space=""');
    expect(html.indexOf("data-window-buttons-space")).toBeLessThan(html.indexOf(labelFor("hello")));
    expect(html).toContain("-webkit-app-region:drag");
    expect(html).toContain("-webkit-app-region:no-drag");
  });
  it("adds nothing where the system draws its own title bar", () => {
    const html = renderMac(false);
    expect(html).not.toContain("data-window-buttons-space");
    expect(html).not.toContain("-webkit-app-region");
  });
});
