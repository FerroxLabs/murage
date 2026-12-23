// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SWEEP-1210 SE18 (MAIN-RULING :21995 on QUESTION :21953): at No limits a refused MCP call answers "needs more access" or "sign-in ended"
// and tells the owner to press Sign in on the server's row in Settings. The row offered Sign in only while it said "Needs sign-in", so a
// saved OAuth server that still holds a (refused or expired) sign-in showed no such button. Now every OAuth link row on the desktop offers
// it; the badge stays for needs-sign-in; a header-key or no-auth row has none; a Cloud home row keeps its one Connect. The real
// McpServersPanel against the real api(); only fetch (the server list) and the desktop shell's bridge (the browser sign-in) are fixtures.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { McpServersPanel } from "./McpServersPanel";

vi.mock("@/state/store", async (original) => ({ ...(await original<typeof import("@/state/store")>()), useStore: () => ({ state: {}, dispatch: vi.fn() }) }));

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const remote = (name: string, auth: string, status: string, headerNames: string[] = []) =>
  ({ name, kind: "remote", url: `https://${name}.example.test/mcp`, host: `${name}.example.test`, auth, headerNames, enabled: true, status });
const ROWS = [remote("notes_ready", "oauth", "ready"), remote("notes_signin", "oauth", "needs-sign-in"),
  remote("notes_header", "header", "ready", ["Authorization"]), remote("notes_none", "none", "ready")];
const signIn = vi.fn(async (_name: string) => ({ ok: true as const }));
let restore: () => void;

beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  signIn.mockClear();
  vi.stubGlobal("fetch", async (url: string) => answer(200, url === "/api/mcp/servers" ? { servers: ROWS } : { ok: true, tools: [] }));
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { muragebox?: unknown }).muragebox;
  document.head.querySelectorAll('meta[name="murage-home-id"]').forEach((m) => m.remove());
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
/** The row of one server: its buttons, and whether it is marked as needing sign-in (the badge, or the accent on its Sign in). */
const rowOf = (root: HTMLElement, name: string) => {
  const card = [...root.querySelectorAll("div.rounded-2xl")].find((el) => el.querySelector("span.truncate")?.textContent === name) as HTMLElement | undefined;
  expect(card, `row ${name}`).toBeTruthy();
  const buttons = [...card!.querySelectorAll("button")];
  const signIn = buttons.find((b) => b.textContent?.trim() === "Sign in");
  return { badge: card!.textContent!.includes("Needs sign-in") || !!signIn?.classList.contains("text-accent-text"), signIn,
    connect: buttons.find((b) => b.textContent?.trim().startsWith("Connect")) };
};

describe("SE18 the Sign in a relay line names is on the row", () => {
  it("desktop: every OAuth link row offers Sign in and its press starts the browser sign-in; the badge stays for needs-sign-in; header-key and no-auth rows have none", async () => {
    (window as unknown as { muragebox: unknown }).muragebox = { mcpServers: { mode: async () => "desktop", signIn } };
    const view = mount(createElement(McpServersPanel));
    await settle();
    const rows = Object.fromEntries(ROWS.map(({ name }) => { const row = rowOf(view.container, name); return [name, { badge: row.badge, signIn: !!row.signIn }]; }));
    expect(rows).toEqual({
      notes_ready: { badge: false, signIn: true },
      notes_signin: { badge: true, signIn: true },
      notes_header: { badge: false, signIn: false },
      notes_none: { badge: false, signIn: false },
    });
    await act(async () => { rowOf(view.container, "notes_ready").signIn!.click(); });
    await settle();
    expect(signIn.mock.calls.map(([name]) => name)).toEqual(["notes_ready"]);
  });

  it("Cloud home: the needs-sign-in row keeps its one Connect and no second button; a signed-in row gains no Sign in there", async () => {
    const meta = document.createElement("meta");
    meta.setAttribute("name", "murage-home-id");
    meta.setAttribute("content", "home-1");
    document.head.append(meta);
    const view = mount(createElement(McpServersPanel));
    await settle();
    const waiting = rowOf(view.container, "notes_signin"), ready = rowOf(view.container, "notes_ready");
    expect({ connect: !!waiting.connect, signIn: !!waiting.signIn, readySignIn: !!ready.signIn }).toEqual({ connect: true, signIn: false, readySignIn: false });
  });
});
