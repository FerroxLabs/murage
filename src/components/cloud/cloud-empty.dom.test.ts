// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// MAIN-RULING r171 (Sean, pre-test 22.png): the not-connected Murage Cloud screen was one small grey box and two plain buttons.
// It now has a picture, a headline, four short lines on what Cloud does (in the site's own words, no prices), Connect my Cloud
// as the one primary button and Get Murage Cloud as the secondary one. A store build keeps no purchase link: no Get Murage
// Cloud there. Driven through the real WorkspaceSwitch with only the preload bridge faked.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import type { CloudHomeBridge } from "../../lib/cloud-workspace";
import { WorkspaceSwitch } from "./WorkspaceSwitch";

const IDLE = { open: true, pending: false, paired: false, startedAt: null, lastResult: null, site: "https://site.test" };

function bridgeFor() {
  const raw = {
    state: vi.fn(async () => ({ enabled: true, cpSignedIn: false, paired: [] })),
    open: vi.fn(async () => ({ opened: true })),
    connectStatus: vi.fn(async () => IDLE),
    listHomes: vi.fn(async () => []),
    connectCancel: vi.fn(async () => ({ pending: false })),
    connectStart: vi.fn(async () => ({ pending: true, startedAt: Date.now() })),
    connectPaste: vi.fn(async () => ({ homeId: "home-a" })),
    disconnect: vi.fn(async () => ({ disconnected: true })),
  };
  return { bridge: raw as unknown as CloudHomeBridge, raw };
}
const press = (label: string) => {
  const target = [...document.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!target) throw new Error(`no button named ${label}`);
  act(() => { target.click(); });
};
async function flush() { for (let i = 0; i < 20; i += 1) { await settle(); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); }); } }

/** What a person sees on the Cloud home view, read from the DOM: words, which button is the primary one, and the picture. */
function screen() {
  const view = document.querySelector("[data-cloud-home-view]");
  if (!view) throw new Error("the Cloud home view is not shown");
  const buttons = [...view.querySelectorAll("button")];
  return {
    // The drawn picture: a decorative svg at the top of the screen, not one of the small line icons.
    picture: [...view.querySelectorAll('svg[aria-hidden="true"]')].some((svg) => Number(svg.getAttribute("width")) >= 100),
    heading: view.querySelector("h1")?.textContent ?? null,
    status: [...view.querySelectorAll("p")].map((p) => p.textContent).filter((line) => line === "Your Cloud home is not connected yet."),
    lines: [...view.querySelectorAll("li")].map((li) => li.textContent),
    buttons: buttons.map((b) => b.textContent),
    primary: buttons.filter((b) => b.className.split(/\s+/).includes("bg-accent")).map((b) => b.textContent),
    price: /[$€£]|\d+\s*(a|per|\/)\s*month/i.test(view.textContent ?? ""),
  };
}

let restore: () => void;
beforeAll(async () => { restore = installDOMHarness(); await import("./ConnectHome"); });
afterAll(() => restore());
afterEach(() => { cleanup(); delete (window as { muragebox?: unknown }).muragebox; });

describe("r171: the not-connected Cloud screen says what Cloud is for and has one obvious next step", () => {
  it("picture, headline, the not-connected line, four lines on what Cloud does, Connect my Cloud primary, Get Murage Cloud secondary, no price", async () => {
    const w = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    expect(screen()).toEqual({
      picture: true,
      heading: "Your team, with your computer off",
      status: ["Your Cloud home is not connected yet."],
      lines: [
        "No computer to keep awake.",
        "Routines keep running while your computer sleeps or is off.",
        "Reach it from your phone, with no VPN to set up.",
        "Your own private server in the EU, backed up every night.",
      ],
      buttons: ["Connect my Cloud", "Get Murage Cloud"],
      primary: ["Connect my Cloud"],
      price: false,
    });
    // The two ways in still start the same Connects (BUYCONNECT step 1).
    press("Connect my Cloud"); await flush();
    expect(w.raw.connectStart).toHaveBeenLastCalledWith("cloud");
  });

  it("a store build shows the same screen with Connect my Cloud only: no purchase link", async () => {
    (window as { muragebox?: unknown }).muragebox = { storeBuild: true };
    const w = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    const seen = screen();
    expect([seen.heading, seen.lines.length, seen.buttons, seen.primary, seen.price]).toEqual(["Your team, with your computer off", 4, ["Connect my Cloud"], ["Connect my Cloud"], false]);
  });
});
