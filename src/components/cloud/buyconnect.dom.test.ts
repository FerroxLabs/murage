// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// BUYCONNECT (MC63 2026-12-02), desktop renderer: G2 the "Murage Cloud" entry whenever Cloud is offered, step 1 the two ways in,
// G4 a purchase Connect counts down two hours, G8 Use copied link behind "Having trouble?", G12 Manage plan. Driven through the real
// WorkspaceSwitch with only the preload bridge faked.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import type { CloudHomeBridge } from "../../lib/cloud-workspace";
import { WorkspaceSwitch } from "./WorkspaceSwitch";
import { cloudCopy } from "../../lib/cloud-copy";

type Status = { open: boolean; pending: boolean; paired: boolean; startedAt?: number | null; windowMs?: number; via?: "buy" | "cloud"; site?: string; lastResult?: null };
const SITE = "https://site.test";
const HOME = { homeId: "home-a", origin: "https://home-a.example" };
const IDLE: Status = { open: true, pending: false, paired: false, startedAt: null, lastResult: null, site: SITE };

function bridgeFor({ paired = [] as typeof HOME[], status = IDLE, signedIn = false } = {}) {
  const raw = {
    state: vi.fn(async () => ({ enabled: true, cpSignedIn: signedIn, paired })),
    open: vi.fn(async () => ({ opened: true })),
    joinWaitlist: vi.fn(async () => "joined"),
    connectStatus: vi.fn(async () => status),
    listHomes: vi.fn(async () => []),
    connectCancel: vi.fn(async () => ({ pending: false })),
    connectStart: vi.fn(async () => ({ pending: true, startedAt: Date.now() })),
    connectPaste: vi.fn(async () => ({ homeId: HOME.homeId })),
    disconnect: vi.fn(async () => ({ disconnected: true })),
  };
  return { bridge: raw as unknown as CloudHomeBridge, raw };
}
const buttons = () => [...document.querySelectorAll("button")].map((b) => b.textContent ?? "");
const press = (label: string) => {
  const target = [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!target) throw new Error(`no button named ${label}; have ${buttons().join(" | ")}`);
  act(() => { target.click(); });
};
const text = () => document.body.textContent ?? "";
async function flush() { for (let i = 0; i < 20; i += 1) { await settle(); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); }); } }

let restore: () => void;
beforeAll(async () => { restore = installDOMHarness(); await import("./ConnectHome"); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("G2: whenever Cloud is offered the strip has a Murage Cloud entry", () => {
  it("not connected, signed out, nothing under way: the entry shows and offers Connect my Cloud and Join the waiting list", async () => {
    const w = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    expect(buttons()).toContain("Murage Cloud");
    press("Murage Cloud");
    await flush();
    expect(buttons().filter((label) => label === "Connect my Cloud" || label === "Join the waiting list")).toEqual(["Connect my Cloud", "Join the waiting list"]);
  });

  it("step 1: joining never starts a purchase, Connect my Cloud the one for a Cloud bought on the site", async () => {
    const w = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud"); await flush();
    const input = document.querySelector<HTMLInputElement>("input[type=email]");
    expect(input).not.toBeNull();
    input!.value = "reader@example.com";
    press("Join the waiting list"); await flush();
    expect(w.raw.joinWaitlist).toHaveBeenCalledWith("reader@example.com");
    expect(w.raw.connectStart).not.toHaveBeenCalled();
    // A previous purchase can still be continued with its original route.
    cleanup();
    const previous = bridgeFor({ status: { ...IDLE, pending: true, via: "buy", startedAt: Date.now() - 3 * 3600_000 } });
    mount(createElement(WorkspaceSwitch, { bridge: previous.bridge }));
    await flush();
    press("Murage Cloud"); await flush();
    press(cloudCopy.connectAgain); await flush();
    expect(previous.raw.connectStart).toHaveBeenLastCalledWith("buy");
    cleanup();
    const v = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: v.bridge }));
    await flush();
    press("Murage Cloud"); await flush();
    press("Connect my Cloud"); await flush();
    expect(v.raw.connectStart).toHaveBeenLastCalledWith("cloud");
  });

  it("connected: Murage Cloud opens the Cloud", async () => {
    const w = bridgeFor({ paired: [HOME] });
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    expect(w.raw.open).toHaveBeenCalledWith(HOME.homeId, true);
  });
});

describe("G4: a Connect waiting for a purchase counts down its two hours, not ten minutes", () => {
  it("an hour into a buy Connect: the waiting line and an hour left, no expired alert", async () => {
    const w = bridgeFor({ status: { open: true, pending: true, paired: false, startedAt: Date.now() - 60 * 60_000, windowMs: 2 * 60 * 60_000, via: "buy", site: SITE, lastResult: null } });
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    expect([text().includes("This computer connects by itself as soon as your Cloud is ready."), /Time left: 0?:?5\d:\d\d|Time left: 1:00:00/.test(text()), Boolean(document.querySelector("[data-connect-expired]"))]).toEqual([true, true, false]);
  });
});

describe("G8: Use copied link is behind Having trouble?, never on the main path", () => {
  it("pending: no Use copied link until Having trouble? is pressed", async () => {
    const w = bridgeFor({ status: { open: true, pending: true, paired: false, startedAt: Date.now(), windowMs: 10 * 60_000, site: SITE, lastResult: null } });
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    const before = [buttons().includes("Use copied link"), buttons().includes("Having trouble?"), text().includes("Copy link")];
    press("Having trouble?");
    await flush();
    expect([before, buttons().includes("Use copied link")]).toEqual([[false, true, false], true]);
  });
});

describe("G12: Manage plan opens the site's billing page from the Cloud entry", () => {
  it("connected: Manage plan opens <site>/home/billing in the system browser", async () => {
    const openExternal = vi.fn(async () => true);
    vi.stubGlobal("muragebox", { openExternal });
    (window as unknown as { muragebox: unknown }).muragebox = { openExternal };
    const w = bridgeFor({ paired: [HOME], status: { ...IDLE, paired: true } });
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Manage plan");
    await flush();
    expect(openExternal).toHaveBeenCalledWith(`${SITE}/home/billing`);
    delete (window as unknown as { muragebox?: unknown }).muragebox;
  });

  it("BCAPP2 (Fable note 5): a Manage plan the browser never took says so instead of doing nothing", async () => {
    const openExternal = vi.fn(async () => false);
    (window as unknown as { muragebox: unknown }).muragebox = { openExternal };
    const w = bridgeFor({ paired: [HOME], status: { ...IDLE, paired: true } });
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Manage plan");
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(cloudCopy.billingNotOpened);
    delete (window as unknown as { muragebox?: unknown }).muragebox;
  });

  it("not connected, or a site that is not plain https: no Manage plan", async () => {
    mount(createElement(WorkspaceSwitch, { bridge: bridgeFor().bridge }));
    await flush();
    const unpaired = buttons().includes("Manage plan");
    cleanup();
    mount(createElement(WorkspaceSwitch, { bridge: bridgeFor({ paired: [HOME], status: { ...IDLE, site: "http://site.test" } }).bridge }));
    await flush();
    expect([unpaired, buttons().includes("Manage plan")]).toEqual([false, false]);
  });
});
