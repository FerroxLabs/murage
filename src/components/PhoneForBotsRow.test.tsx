// @vitest-environment jsdom
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { t } from "@/lib/i18n";
import { resetNativeShellForTest } from "@/lib/native-shell";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { openPhoneForBotsScreen, PhoneForBotsRow, PhoneForBotsView, phoneForBotsVisible } from "./PhoneForBotsRow";

describe("the paired phone", () => {
  let restore: () => void;
  beforeAll(() => { restore = installDOMHarness(); });
  afterAll(() => restore());
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetNativeShellForTest(); });

  it.each([
    ["offered", () => Response.json({ ok: true, phoneJobs: 1 }), true],
    ["missing", () => Response.json({ ok: true }), false],
    ["wrong type", () => Response.json({ phoneJobs: true }), false],
    ["500", () => Response.json({ phoneJobs: 1 }, { status: 500 }), false],
    ["rejected", () => { throw new TypeError("offline"); }, false],
  ] as const)("health check %s", async (_, health, visible) => {
    vi.stubGlobal("murageNative", { hello: () => ({ version: 1, methods: ["openPhoneForBots"] }), openPhoneForBots: vi.fn() });
    vi.stubGlobal("fetch", async (path: string) => path === "/healthz" ? health() : Response.json({ error: "no route: GET " + path }, { status: 404 }));
    const { container } = mount(<PhoneForBotsRow />);
    await settle();
    expect(!!container.querySelector('[data-testid="phone-for-bots-row"]')).toBe(visible);
  });

  it.each(["outside the app", "method not listed"])("stays hidden without a request when %s", async reason => {
    if (reason === "method not listed") vi.stubGlobal("murageNative", { hello: () => ({ version: 1, methods: [] }), openPhoneForBots: vi.fn() });
    vi.stubGlobal("fetch", vi.fn());
    const { container } = mount(<PhoneForBotsRow />);
    await settle();
    expect(container.textContent).toBe("");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("when the row shows", () => {
  it("shows only inside the app, with the method listed, and with phones offered", () => {
    expect(phoneForBotsVisible({ method: true, offered: true })).toBe(true);
  });
  it("is hidden in a browser or an older app (method missing)", () => {
    expect(phoneForBotsVisible({ method: false, offered: true })).toBe(false);
  });
  it("is hidden when the host flag is off or not yet known", () => {
    expect(phoneForBotsVisible({ method: true, offered: false })).toBe(false);
    expect(phoneForBotsVisible({ method: true, offered: null })).toBe(false);
  });
  it("renders nothing when hidden and the row with its button when shown", () => {
    expect(renderToStaticMarkup(createElement(PhoneForBotsView, { visible: false, onOpen: () => {} }))).toBe("");
    const html = renderToStaticMarkup(createElement(PhoneForBotsView, { visible: true, onOpen: () => {} }));
    expect(html).toContain("phone-for-bots-row");
    expect(html).toContain(t("settings.bot.phoneForBots.title"));
    expect(html).toContain("<button");
  });
});

describe("the click", () => {
  afterEach(() => { delete (globalThis as { murageNative?: unknown }).murageNative; });
  it("the button's handler is the one passed in", () => {
    const onOpen = vi.fn();
    const tree = PhoneForBotsView({ visible: true, onOpen }) as ReactElement<{ children: ReactElement[] }>;
    const find = (node: unknown): ReactElement<{ onClick?: () => void }> | null => {
      if (!node || typeof node !== "object") return null;
      const el = node as ReactElement<{ onClick?: () => void; children?: unknown }>;
      if (el.type === "button") return el;
      const kids = el.props?.children;
      for (const k of Array.isArray(kids) ? kids : [kids]) { const hit = find(k); if (hit) return hit; }
      return null;
    };
    find(tree)!.props.onClick!();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
  it("calls openPhoneForBots on the bridge with no arguments", async () => {
    const open = vi.fn();
    (globalThis as { murageNative?: unknown }).murageNative = { hello: () => ({ version: 1, methods: ["openPhoneForBots"] }), openPhoneForBots: open };
    await openPhoneForBotsScreen();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]).toEqual([]);
  });
  it("does not throw when the app cannot open it", async () => {
    await expect(openPhoneForBotsScreen()).resolves.toBeUndefined();
  });
});
