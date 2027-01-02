// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import "@/lib/settings-copy";
import { act, createElement, useSyncExternalStore } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";
import { resolveSettingsCard } from "@/lib/settings-card-registry";
import { searchSettingsIndex } from "@/lib/settings-search";
import { FLUX_INVITE_DISMISSED_KEY } from "@/lib/flux-invite";
import { SETTINGS_V10_PAGE_LOADERS, SettingsPageMount } from "./page-registry";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  dispatch: vi.fn(),
  config: {} as {
    flux?: { configured: boolean; keyState: "ok" | "refused" };
    spend?: { monthlyLimitUsd: number | null; keyFingerprint: string; headsUpLeft: null };
  },
  listeners: new Set<() => void>(),
}));
vi.mock("@/lib/surface", async load => ({ ...await load<object>(), knownComputer: () => true, knownSurface: () => "desktop" }));
vi.mock("@/state/store", async load => {
  const subscribe = (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => { fixture.listeners.delete(listener); };
  };
  const useStore = () => ({
    state: { config: useSyncExternalStore(subscribe, () => fixture.config), instances: [], bots: [] },
    dispatch: fixture.dispatch,
  });
  return { ...await load<object>(), api: fixture.api, useStore, useStoreIfAny: useStore };
});

const start = vi.fn();
let restore: () => void;
let configured: boolean, reading: unknown, readingRevision: string;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  configured = false;
  fixture.config = {};
  readingRevision = "current";
  reading = { state: "ok", maxBudget: 40, spend: 7.25, validUntil: Date.now() + 300_000 };
  start.mockReset().mockResolvedValue({ ok: false, message: "Sign-in was cancelled." });
  vi.stubGlobal("muragebox", { platform: "darwin", fluxSignin: { start } });
  fixture.dispatch.mockClear();
  fixture.api.mockImplementation(async (path: string) => {
    const status = { revision: "current", configured, choices: [], conflict: false };
    if (path === "/api/flux-connection") return status;
    if (path === "/api/flux-connection?limit=1") return { ...status, revision: readingRevision, reading };
    if (path === "/api/provider-connections") return { connections: [], storage: "encrypted" };
    if (path === "/api/local-models") return { servers: [] };
    if (path === "/api/connectors/connected") return { services: {} };
    throw new Error("No reading");
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); vi.useRealTimers(); });

async function open(page: keyof typeof SETTINGS_V10_PAGE_LOADERS = "overview") {
  cleanup();
  await SETTINGS_V10_PAGE_LOADERS[page]?.();
  await act(async () => { mount(createElement(SettingsPageMount, { page, desktop: true, mode: "simple", cloud: false, anchor: null })); });
}
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>(label === "Connect Flux Router" ? "[data-flux-card] button" : "button")].find(b => (b.getAttribute("aria-label") ?? b.textContent)?.trim() === label);
const click = async (label: string) => act(async () => { button(label)?.click(); });
const card = () => document.querySelector("[data-flux-card]");
const payment = "It pays for models your bots use through Flux Router, connected apps, pictures and dictation.";

it.each(["overview", "models"] as const)("starts desktop sign-in from the first card on %s and focuses the masked alternative", async page => {
  await open(page);
  await click("Connect Flux Router");
  expect(start).toHaveBeenCalledWith({ action: "connect", revision: "current" });
  expect(card()?.textContent ?? "").toContain("Sign-in was cancelled.");
  expect(card()?.querySelectorAll("li")).toHaveLength(5);
  await click("I have a key");
  expect(document.activeElement).toMatchObject({ type: "password", name: "flux-router-key" });
});

it("hides only the Overview offer across remounts and restores it only on Undo", async () => {
  await open();
  await click("Not now. Hide this card");
  expect(localStorage.getItem(FLUX_INVITE_DISMISSED_KEY)).toBe("1");
  expect(card()).toBeNull();
  expect(document.activeElement).toBe(button("Undo"));
  await click("Undo");
  expect(button("Connect Flux Router")).toBeTruthy();
  await click("Not now. Hide this card");
  await open();
  expect(card()).toBeNull();
  await open("models");
  expect(button("Connect Flux Router")).toBeTruthy();
  configured = true;
  await open();
  expect(card()?.textContent ?? "").toContain("$32.75");
  configured = false;
  await open();
  expect(card()).toBeNull();
});

it("opens the Flux page from subscriptions without starting sign-in", async () => {
  await open("subscriptions");
  await click("Open Flux Router");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models" });
  expect(start).not.toHaveBeenCalled();
  configured = true;
  await open("subscriptions");
  expect(button("Open Flux Router")).toBeUndefined();
});

it.each(["overview", "models"] as const)("expires the monthly remainder in place on %s", async page => {
  configured = true;
  vi.useFakeTimers();
  await open(page);
  expect(card()?.textContent ?? "").toContain("$32.75 left of your $40 monthly limit.");
  expect(card()?.textContent ?? "").toContain(payment);
  expect(card()?.querySelector("progress")).toMatchObject({ max: 40, value: 7.25 });
  await act(async () => { await vi.advanceTimersByTimeAsync(300_001); });
  expect(card()?.querySelector("progress")).toBeNull();
  expect(card()?.textContent ?? "").not.toContain("$");
  expect(card()?.textContent ?? "").toContain("out of date");
  expect(card()?.textContent ?? "").not.toContain(payment);
});

it.each([
  [null, 7, "Flux Router is connected."], [0, 7, "Flux Router is connected."],
  [40, null, "could not read"], [40, -1, "could not read"], [40, 42, "$0.00 left"],
] as const)("handles limit %s and spend %s without inventing funds", async (maxBudget, spend, expected) => {
  configured = true;
  reading = { state: "ok", maxBudget, spend, validUntil: Date.now() + 1000 };
  await open();
  expect(card()?.textContent ?? "").toContain(expected);
  if (!expected.includes("$")) expect(card()?.textContent ?? "").not.toContain("$");
  if (maxBudget === null || maxBudget === 0 || spend === null || spend < 0) {
    expect(card()?.textContent ?? "").not.toContain(payment);
  }
});

it.each(["overview", "models"] as const)("replaces the monthly figure in place when a background key refusal reaches %s", async page => {
  configured = true;
  fixture.config = { flux: { configured: true, keyState: "ok" } };
  await open(page);
  expect(card()?.textContent ?? "").toContain("$32.75");
  reading = { state: "refused" };
  await act(async () => {
    fixture.config = { flux: { configured: true, keyState: "refused" } };
    for (const listener of fixture.listeners) listener();
  });
  expect(card()?.textContent ?? "").toContain("refused");
  expect(card()?.querySelector("progress")).toBeNull();
  expect(card()?.textContent ?? "").not.toContain("$");
});

it("does not keep a number after a failed reading", async () => {
  configured = true;
  await open();
  expect(card()?.textContent ?? "").toContain("$32.75");
  fixture.api.mockRejectedValue(new Error("offline"));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(card()?.textContent ?? "").toContain("could not read");
  expect(card()?.textContent ?? "").not.toContain("$");
});

it("offers the masked editor without a desktop sign-in bridge", async () => {
  vi.stubGlobal("muragebox", { platform: "darwin" });
  await open();
  expect(button("Connect Flux Router")?.disabled ?? true).toBe(true);
  await click("I have a key");
  expect(document.activeElement).toMatchObject({ type: "password" });
  expect(start).not.toHaveBeenCalled();
});

it("keeps a second press from starting another sign-in and lets the owner cancel", async () => {
  let finish!: () => void;
  start.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ ok: false, message: "Sign-in was cancelled." });
  }));
  const cancel = vi.fn(() => finish());
  vi.stubGlobal("muragebox", { platform: "darwin", fluxSignin: { start, cancel } });
  await open();
  await click("Connect Flux Router");
  await click("Connect Flux Router");
  await click("Cancel sign-in");
  expect(cancel).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  expect(button("Connect Flux Router")?.disabled).toBe(false);
});

it("does not display a reading belonging to a replaced key", async () => {
  configured = true;
  await open();
  expect(card()?.textContent ?? "").toContain("$32.75");
  readingRevision = "earlier";
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(card()?.textContent ?? "").toContain("could not read");
  expect(card()?.textContent ?? "").not.toContain("$");
});

it.each(["blocked", "refused"])("withholds the amount when the key is %s", async state => {
  configured = true;
  reading = { state, maxBudget: 40, spend: 7, validUntil: Date.now() + 1000 };
  await open();
  expect(card()?.textContent ?? "").toContain(state);
  expect(card()?.textContent ?? "").not.toContain("$");
});

it("finds the monthly limit and key actions at the existing Flux link with or without a key", async () => {
  for (const query of ["Flux monthly limit", "I have a key", "Flux Monatslimit", "Flux Schlüssel"]) {
    const hit = searchSettingsIndex(query, { desktop: true }).hits.find(row => row.entry.id === "models.flux");
    expect(hit?.entry).toMatchObject({ section: "models", anchor: "flux-router-heading" });
  }
  expect(resolveSettingsCard("flux-router-key")).toMatchObject({ section: "models", anchor: "flux-router-key" });
  await open("models");
  const editor = document.getElementById("flux-router-connection")!;
  expect(document.getElementById(editor.getAttribute("aria-labelledby")!)).toBe(editor.querySelector("h3"));
  expect(document.getElementById("flux-router-key")).toMatchObject({ type: "password", disabled: false });
  configured = true;
  await open("models");
  expect(document.getElementById("flux-router-key")).toBeTruthy();
});

it("shows the reading after desktop sign-in succeeds without a second owner action", async () => {
  start.mockImplementationOnce(async () => {
    configured = true;
    return { ok: true, status: { revision: "current", configured, choices: [], conflict: false } };
  });
  await open();
  await click("Connect Flux Router");
  expect(card()?.textContent ?? "").toContain("$32.75");
  expect(start).toHaveBeenCalledOnce();
});

it("opens all Flux details from Overview without starting a connection", async () => {
  await open();
  await click("See all of it");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models" });
  expect(start).not.toHaveBeenCalled();
});

it("opens the live monthly limit editor from the Murage limit row without writing a limit", async () => {
  configured = true;
  fixture.config = { spend: { monthlyLimitUsd: 30, keyFingerprint: "fixture", headsUpLeft: null } };
  await open("models");
  expect(card()?.textContent).toContain("$32.75 left of your $40 monthly limit.");
  const action = [...card()!.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Change the limit");
  expect(action).toBeDefined();
  await act(async () => action!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "usage", anchor: "spend-limit-heading" });
  expect(fixture.api.mock.calls.every(([, options]) => !options?.method || options.method === "GET")).toBe(true);
});

it("keeps Murage’s editor reachable when neither account nor Murage has a known budget", async () => {
  configured = true;
  reading = { state: "unknown" };
  fixture.config = { spend: { monthlyLimitUsd: null, keyFingerprint: "fixture", headsUpLeft: null } };
  await open("models");
  expect(card()?.textContent).not.toContain("$");
  expect(card()?.textContent).toContain("No limit set");
  await click("Change the limit");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "usage", anchor: "spend-limit-heading" });
});

it("puts the Flux alternative before the subscription list when Flux is disconnected", async () => {
  await open("subscriptions");
  const pointer = button("Open Flux Router");
  const accounts = [...document.querySelectorAll("[data-model-accounts] h2")].find(heading => heading.textContent === "Your accounts");
  expect(pointer).toBeDefined();
  expect(accounts).toBeDefined();
  expect(pointer!.compareDocumentPosition(accounts!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await click("Open Flux Router");
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models" });
  expect(start).not.toHaveBeenCalled();
});
