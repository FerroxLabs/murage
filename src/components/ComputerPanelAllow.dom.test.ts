// @vitest-environment jsdom
// MAIN-RULING n4:13841 M1 (FABLE n4:13823 M1): a bot on Auto whose one-time answer is not "allowed" gets an Allow button on the
// "Using this computer on Auto" row; one click stores "allowed" (No limits never raises the card itself, so without it there is no way in).
// The real ComputerPanel, mounted in jsdom; its store and desktop capabilities are the only things set from here (as ComputerPanelCuFind).
// The server half (a stored "allowed" mounts this computer under No limits) is R3-W3 in server/auto-computer-consent-api.test.ts.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";

const forced = vi.hoisted(() => ({ platform: "win32", available: true, driver: "claude", cloud: false, phase: "checking", dispatch: vi.fn() }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => actual.useState(init === "checking" ? forced.phase : init)) as typeof actual.useState;
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("@/lib/use-surface")>(), useDesktopSurface: () => true }));
vi.mock("./DesktopCapabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./DesktopCapabilities")>();
  return {
    ...actual,
    useDesktopCapabilities: () => ({
      ready: true,
      capabilities: {
        host: { platform: forced.platform, label: "Desktop", homeDir: "" },
        screenPreview: { available: false },
        localComputer: { available: forced.available, enabled: true, reasonCode: forced.platform === "darwin" ? "macos-version-unsupported" : undefined },
      },
    }),
  };
});
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const state = {
    ...actual.initialState,
    config: { harness: { platform: "win32" }, box: { get configured() { return forced.cloud; } } },
    get instances() { return [...(forced.cloud ? [{ instanceId: "box", driverKind: "boxAgent", snapshot: { state: "available" } }] : []), { instanceId: "inst", driverKind: forced.driver, snapshot: { state: "available" }, capabilities: { localComputerMcp: true, computerMcp: true } }]; },
  };
  return { ...actual, useStore: () => ({ state, dispatch: forced.dispatch }), useStoreIfAny: () => ({ state, dispatch: forced.dispatch }) };
});
const { ComputerPanel } = await import("./ComputerPanel");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { forced.phase = "unconfigured"; forced.dispatch.mockClear(); });
afterEach(() => cleanup());

const render = async (hostComputerConsent?: string) => {
  mount(h(ComputerPanel, { bot: { id: "b1", name: "Kessler", color: "orange", messages: [], threadId: "t1", busy: false, modelSelection: { instanceId: "inst" }, hostComputerConsent } as never }));
  await settle();
};
const button = (label: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const consentPatches = () => forced.dispatch.mock.calls.map(([action]) => action).filter((action) => action?.type === "updateBot" && "hostComputerConsent" in (action.patch ?? {}));

describe("M1 Allow on the Using this computer on Auto row", () => {
  it.each([["ask", "ask"], ["never answered", undefined], ["declined", "declined"]])("%s: one click on Allow stores allowed for this bot", async (_name, consent) => {
    await render(consent);
    expect(document.body.textContent).toContain("Using this computer on Auto");
    const allow = button("Allow");
    expect(allow, "M1 no Allow button on the row").toBeDefined();
    act(() => allow!.click());
    expect(consentPatches(), "M1 Allow did not store allowed").toEqual([{ type: "updateBot", botId: "b1", patch: { hostComputerConsent: "allowed" } }]);
  });
  it("allowed: no Allow button, Ask again stays", async () => {
    await render("allowed");
    expect(document.body.textContent).toContain("Allowed for this bot.");
    expect(button("Allow")).toBeUndefined();
    expect(button("Ask again")).toBeDefined();
  });
});

it("suggests This computer and opens the current setup even when a Cloud runner is available", async () => {
  forced.cloud = true;
  try {
    await render();
    await act(async () => button("New routine")!.click());
    const destination = document.querySelector<HTMLSelectElement>('select[aria-label="Runs on"]')!;
    expect(destination.disabled).toBe(false);
    expect(destination.querySelector('option[value="cloud"]')).toMatchObject({ textContent: "Box-hosted runner", disabled: false });
    expect(destination.selectedOptions[0]).toMatchObject({ textContent: "Bot’s current setup", value: "ember" });
    expect(document.body.textContent).toContain("Choose This computer");
    expect(document.body.textContent).not.toContain("Choose Cloud VM");
  } finally { forced.cloud = false; }
});

it.each(["win32", "linux", "darwin", "boxAgent"])("does not suggest This computer for routines on %s when it cannot run", async kind => {
  const box = kind === "boxAgent";
  forced.available = box;
  if (box) forced.driver = kind;
  else forced.platform = kind;
  try {
    await render();
    const local = document.querySelector<HTMLInputElement>('input[type="radio"][value="local"]')!;
    expect(document.getElementById(local.getAttribute("aria-labelledby")!)?.textContent).toBe("This computer");
    expect(local.disabled).toBe(!box);
    expect(document.body.textContent).not.toContain("Choose This computer");
    expect(button("New routine")).toBeDefined();
  } finally { forced.available = true; forced.platform = "win32"; forced.driver = "claude"; }
});
