// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE19, the card: "Update Claude for me" on an engine Murage cannot start failed, and the card under the error
// told the owner to run the same `claude update` in a terminal window. The real card, the renderer's own api() and the
// booted route: only the store's dispatch is stubbed, and fetch is pointed at the harness (jsdom has no origin).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";

const dispatched = vi.hoisted(() => [] as unknown[]);
vi.mock("@/state/store", async (original) => ({ ...(await original<Record<string, unknown>>()),
  useStore: () => ({ state: {}, dispatch: (action: unknown) => { dispatched.push(action); } }) }));
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import type { InstanceInfo } from "@/state/store";
import ClaudeUpdatePrompt from "./ClaudeUpdatePrompt";

let fixture: VerificationServer;
let host: HTMLDivElement, root: Root;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { portRange: { from: 18_799, span: 10_000 } });
  const configPath = join(fixture.info.dataDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.instances.gone = { driver: "claudeAgent", displayName: "Gone Claude", config: { cli: join(fixture.info.dataDir, "no-such-claude") } };
  writeFileSync(configPath, JSON.stringify(config));
  await fixture.restart();
  const proof = await (await realFetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret?: unknown };
  if (typeof proof.secret !== "string") throw new Error("Missing fixture desktop proof");
  const secret = proof.secret;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
    realFetch(typeof input === "string" && input.startsWith("/") ? fixture.info.url + input : input,
      { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), "x-murage-surface": "desktop", "x-murage-surface-secret": secret } }));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
}, 60_000);

afterAll(async () => {
  act(() => root?.unmount()); host?.remove(); vi.unstubAllGlobals();
  await fixture?.close();
});

it("a Claude Code Murage cannot start: the failed card offers Models & engines, never the command in a terminal", async () => {
  const instance = { instanceId: "gone", driverKind: "claudeAgent", displayName: "Gone Claude", cli: join(fixture.info.dataDir, "no-such-claude"), snapshot: { state: "available" }, models: { default: "", options: [] } } as unknown as InstanceInfo;
  act(() => root.render(createElement(ClaudeUpdatePrompt, { instance })));
  const button = (name: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === name);
  await act(async () => { button("Update Claude for me")!.click(); });
  for (let i = 0; i < 200 && !host.querySelector(".text-danger"); i++) await act(async () => { await new Promise(r => setTimeout(r, 25)); });
  expect(host.querySelector(".text-danger")?.textContent).toContain("install Claude Code there");
  expect(host.textContent).not.toMatch(/terminal window|claude update/);
  const open = button("Open Models & engines");
  expect(open).toBeTruthy();
  act(() => open!.click());
  expect(dispatched).toContainEqual({ type: "toggleAppSettings", open: true, section: "engines" });
}, 30_000);

it("shows one plain sentence with the existing update action when the model needs newer Claude Code", async () => {
  const { ErrorRow } = await import("./ChatView");
  const instance = { instanceId: "fixture", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" } } as InstanceInfo;
  const message = "API Error: 400 Claude Code does not support this model, a newer version is required.";
  await act(async () => root.render(createElement(ErrorRow, { message, details: message, claudeUpdateInstance: instance, onOpenProviderSettings: () => {} })));
  expect(host.textContent).toContain("Update Claude Code to use this model.");
  // the engine's own words stay under Technical details, closed until the owner opens them
  const closed = host.querySelector("details")!;
  expect(closed.open).toBe(false);
  expect(host.textContent!.replace(closed.textContent!, "")).not.toContain("API Error");
  expect(host.textContent).toContain("Update Claude for me");
});
