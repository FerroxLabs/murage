// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 10, the Memory card's mode sentence from a booted server: the owner sets Paused or Off through the Memory page's own route
// (POST /api/memory/action configure), the card is rendered with what /api/memory/status says, and the sentence it shows never says new
// things are still noted, because nothing is. The card's own api() is bridged to the booted server.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

const bridge = vi.hoisted(() => ({ base: "", headers: {} as Record<string, string> }));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<Record<string, unknown>>()), useDesktopSurface: () => true, useSurfaceState: () => ({ desktop: true, confirmed: true }) }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  const api = async (path: string, init?: RequestInit) => {
    const res = await fetch(bridge.base + path, { ...init, headers: { ...bridge.headers, ...(init?.headers as Record<string, string> | undefined) } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body?.error ?? `HTTP ${res.status}`), { status: res.status, body });
    return body;
  };
  return { ...real, api, useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: undefined }, dispatch: () => {} }) };
});
import { MemorySettings } from "./MemorySettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${bridge.base}${path}`, { method, headers: bridge.headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};

posixOnly("the Memory card's sentence follows what the server captures (GAPCHECK row 10)", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env);
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    bridge.base = fixture.info.url;
    bridge.headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  // compact: the launcher's card (MemorySettings.tsx compact status line); full: the bot's Memory page line beside the record count
  it.each((["compact", "full"] as const).flatMap(layout => ([
    ["active", "Capture and recall are on."],
    // MAIN-RULING 2026-11-28T22:44:58Z: pause applies to new messages.
    ["paused", "Memory is paused for new messages. Your chats work as usual."],
    ["off", "Capture and recall are off."],
  ] as const).map(([mode, sentence]) => [layout, mode, sentence] as const)))("W9 %s card, mode %s: the card says %s", async (layout, mode, sentence) => {
    expect((await api("POST", "/api/memory/action", { action: "configure", mode })).status).toBe(200);
    const status = (await api("GET", "/api/memory/status")).body;
    expect(status.mode).toBe(mode);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(MemorySettings, { compact: layout === "compact", botId: "card-fixture", sharedStatus: status })); });
      const shown = [...host.querySelectorAll("p")].map(p => p.textContent ?? "").find(text => /^\s*(Memory is|Capture)/.test(text)) ?? "";
      expect(shown).not.toContain("still noted");
      expect(shown).toContain(sentence);
    } finally { await act(async () => root.unmount()); host.remove(); }
  }, 120000);
});
