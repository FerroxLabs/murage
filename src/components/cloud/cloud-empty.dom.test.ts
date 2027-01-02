// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Exercise the real workspace switch with a stand-in for the local bridge.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../../testing/dom-harness";
import { setLocale } from "../../lib/i18n";
import type { CloudHomeBridge } from "../../lib/cloud-workspace";
import { WorkspaceSwitch } from "./WorkspaceSwitch";

const IDLE = { open: true, pending: false, paired: false, startedAt: null, lastResult: null, site: "https://site.test" };

function bridgeFor() {
  const raw = {
    state: vi.fn(async () => ({ enabled: true, cpSignedIn: false, paired: [] })),
    open: vi.fn(async () => ({ opened: true })),
    joinWaitlist: vi.fn(async (_email: string): Promise<string> => "joined"),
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
  const primary = buttons.filter((b) => b.getAttribute("data-kind") === "primary");
  expect(buttons.filter((b) => b.classList.contains("bg-accent"))).toEqual(primary);
  return {
    // The decorative Cloud glyph is larger than the benefit icons.
    picture: [...view.querySelectorAll('svg[aria-hidden="true"]')].some((svg) => Number(svg.getAttribute("width")) === 28),
    heading: view.querySelector("h1")?.textContent ?? null,
    status: [...view.querySelectorAll("p")].map((p) => p.textContent).filter((line) => line === "Your Cloud home is not connected yet. Pick the way that fits you."),
    lines: [...view.querySelectorAll("li")].map((li) => li.textContent),
    buttons: buttons.map((b) => b.textContent),
    primary: primary.map((b) => b.textContent),
    price: /[$€£]|\d+\s*(a|per|\/)\s*month/i.test(view.textContent ?? ""),
  };
}

let restore: () => void;
beforeAll(async () => { restore = installDOMHarness(); await import("./ConnectHome"); });
afterAll(() => restore());
afterEach(() => { cleanup(); delete (window as { muragebox?: unknown }).muragebox; });

describe("r171: the not-connected Cloud screen says what Cloud is for and has one obvious next step", () => {
  it("picture, headline, the not-connected line, four lines on what Cloud does, waiting list primary, Connect secondary, no price", async () => {
    const w = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    expect(screen()).toEqual({
      picture: true,
      heading: "Your team, with your computer off",
      status: ["Your Cloud home is not connected yet. Pick the way that fits you."],
      lines: [
        "No computer to keep awake.",
        "Routines keep running while your computer sleeps or is off.",
        "Reach it from your phone, with no VPN to set up.",
        "Your own private server in the EU, backed up every night.",
      ],
      buttons: ["Connect my Cloud", "Join the waiting list"],
      primary: ["Join the waiting list"],
      price: false,
    });
    expect(w.raw.joinWaitlist).not.toHaveBeenCalled();
    press("Connect my Cloud"); await flush();
    expect(w.raw.connectStart).toHaveBeenLastCalledWith("cloud");
  });

  it("a store build shows the same screen with no purchase link", async () => {
    (window as { muragebox?: unknown }).muragebox = { storeBuild: true };
    const w = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    const seen = screen();
    expect([seen.heading, seen.lines.length, seen.buttons, seen.primary, seen.price]).toEqual(["Your team, with your computer off", 4, ["Connect my Cloud", "Join the waiting list"], ["Join the waiting list"], false]);
  });

  async function showForm() {
    const w = bridgeFor();
    mount(createElement(WorkspaceSwitch, { bridge: w.bridge }));
    await flush();
    press("Murage Cloud");
    await flush();
    const input = document.querySelector<HTMLInputElement>('[data-cloud-home-view] input[type=email]');
    expect(input?.labels?.[0]?.textContent).toBe("Email address");
    return { input: input!, join: w.raw.joinWaitlist };
  }

  it("only explicit submission sends the address once and announces confirmed membership", async () => {
    const { input, join } = await showForm();
    const pending = Promise.withResolvers<string>();
    join.mockReturnValue(pending.promise);
    expect(document.body.textContent).toContain("Email me when my Murage Cloud place is ready, and when Team and Business plans open");
    expect(document.body.textContent).toContain("One short email now to confirm, then only those. No launch date until there is a real one.");
    input.value = "reader@example.com";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    input.blur();
    expect(join).not.toHaveBeenCalled();
    act(() => { input.form!.requestSubmit(); input.form!.requestSubmit(); });
    expect(join.mock.calls).toEqual([["reader@example.com"]]);
    expect(document.querySelector('[role=status]')?.textContent).toContain("Joining");
    expect(document.body.textContent).not.toContain("You are on the waiting list");
    await act(async () => pending.resolve("joined"));
    expect(document.body.textContent).toContain("You are on the waiting list");
    expect(document.querySelector('[role=status]')?.textContent).toContain("We will write to reader@example.com when you can set yours up.");
    expect(document.querySelector("[data-cloud-home-view] input, [data-cloud-home-view] a")).toBeNull();
    expect(screen().buttons).toEqual(["Connect my Cloud"]);
  });

  it("invalid, offline, unconfirmed and rate-limited submissions keep the form for retry", async () => {
    const { input, join } = await showForm();
    const submit = async () => { press("Join the waiting list"); await settle(); };
    for (const address of ["reader", "reader..name@example.com", "a".repeat(250) + "@example.com"]) {
      input.value = address;
      await submit();
      expect(join).not.toHaveBeenCalled();
      expect(document.querySelector('[role=alert]')?.textContent).toBe("That does not look like an email address.");
    }
    input.value = "reader@example.com";
    join.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce("ok").mockResolvedValueOnce("rate-limited");
    for (const message of ["We could not reach Murage Cloud. Try again.", "We could not reach Murage Cloud. Try again.", "Too many tries"]) {
      await submit();
      expect(document.querySelector('[role=alert]')?.textContent).toContain(message);
      expect(document.body.textContent).not.toContain("You are on the waiting list");
      expect(input.value).toBe("reader@example.com");
    }
    await submit();
    expect(document.body.textContent).toContain("You are on the waiting list");
  });

  it("keeps the typed address and translates both cards, errors and confirmation in every language", async () => {
    const { input, join } = await showForm();
    const locales = ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"];
    try {
      const buttons = new Set<string>();
      const errors = new Set<string>();
      input.value = "reader";
      act(() => input.form!.requestSubmit());
      for (const locale of locales) {
        await act(async () => { await setLocale(locale); });
        expect(input.value).toBe("reader");
        buttons.add(screen().buttons.join(" "));
        errors.add(document.querySelector('[role=alert]')!.textContent!);
      }
      expect(buttons.size).toBe(locales.length);
      expect(errors.size).toBe(locales.length);
      input.value = "reader@example.com";
      await act(async () => input.form!.requestSubmit());
      const confirmations = new Set<string>();
      for (const locale of locales) {
        await act(async () => { await setLocale(locale); });
        const status = document.querySelector('[role=status]')!.textContent!;
        expect(status).toContain("reader@example.com");
        confirmations.add(status);
      }
      expect(confirmations.size).toBe(locales.length);
      expect(join).toHaveBeenCalledTimes(1);
    } finally { await act(async () => { await setLocale("en"); }); }
  });
});
