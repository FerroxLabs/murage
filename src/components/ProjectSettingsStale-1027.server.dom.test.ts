// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Project settings left open while the same project is edited on another device. The real dialog talks to a booted Murage
// server through the app's own api(); the other device is a second caller of the same route.
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import type { Group } from "../state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), state: { bots: [], groups: [], config: {} } }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("../state/store")>()), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }) }));
const { default: ProjectSettingsDialog } = await import("./ProjectSettingsDialog");

const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, botId: string, restore: () => void;
const remote = async (method: string, path: string, body?: unknown) => {
  const response = await transport(server.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
beforeAll(async () => {
  server = await launchVerificationServer(process.env);
  const { secret } = await (await transport(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const model = (await remote("GET", "/api/instances")).body.instances.find((engine: { instanceId: string }) => engine.instanceId === "verification").models.options[0].id;
  botId = (await remote("POST", "/api/bots", { name: "Lead", modelSelection: { instanceId: "verification", model } })).body.bot.id;
  restore = installDOMHarness();
}, 90_000);
afterAll(async () => { restore?.(); await server?.close(); });
beforeEach(() => {
  fixture.dispatch.mockClear();
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => transport(typeof input === "string" && input.startsWith("/") ? server.info.url + input : input, init));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = async () => { for (let i = 0; i < 8; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const held = async (id: string) => { const group = (await remote("GET", "/api/bots?messages=0")).body.groups.find((row: Group) => row.id === id) as Group; return { name: group.name, bulletin: group.bulletin }; };
const field = (id: string) => document.getElementById(`project-settings-${id}`) as HTMLInputElement | HTMLTextAreaElement;
const type = async (id: string, value: string) => {
  const el = field(id), proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => { Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value); el.dispatchEvent(new Event("input", { bubbles: true })); });
};
const save = async () => {
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Save")!.click(); });
  await vi.waitFor(async () => { await flush(); if (!document.querySelector('[role="alert"], [role="status"]')) throw new Error("no answer yet"); }, { timeout: 10_000 });
};
async function open(name: string) {
  const made = await remote("POST", "/api/projects", { clientId: `stale-${name.split(" ")[0]!.toLowerCase()}-${Date.now()}`, purpose: name, mode: "chat", members: [botId], leadBotId: botId });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  const id = made.body.group.id as string;
  expect((await remote("PATCH", `/api/groups/${id}`, { bulletin: "Old rules" })).status).toBe(200);
  const group = (await remote("GET", "/api/bots?messages=0")).body.groups.find((row: Group) => row.id === id) as Group;
  const show = (now: Group) => createElement(ProjectSettingsDialog, { group: now, members: [], project: null, initialTab: "general", onClose: vi.fn(), onContext: vi.fn(), onDelete: vi.fn() } as never);
  const view = mount(show(group));
  await flush();
  return { id, group, view, show };
}

it("renaming keeps the instructions another device saved meanwhile", async () => {
  const { id } = await open("Rename fixture");
  await remote("PATCH", `/api/groups/${id}`, { bulletin: "Newer rules" });
  await type("name", "New title");
  await save();
  expect(await held(id)).toEqual({ name: "New title", bulletin: "Newer rules" });
});

it("editing the instructions keeps the name another device saved meanwhile", async () => {
  const { id } = await open("Instructions fixture");
  await remote("PATCH", `/api/groups/${id}`, { name: "Newer title" });
  await type("instructions", "My rules");
  await save();
  expect(await held(id)).toEqual({ name: "Newer title", bulletin: "My rules" });
});

it("instructions edited in both places: the first save says so and keeps the typed text, the second save writes it", async () => {
  const { id } = await open("Both fixture");
  await remote("PATCH", `/api/groups/${id}`, { bulletin: "Newer rules" });
  await type("instructions", "My rules");
  await save();
  expect(await held(id)).toMatchObject({ bulletin: "Newer rules" });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("changed");
  expect(field("instructions").value).toBe("My rules");
  await save();
  await vi.waitFor(async () => { expect(await held(id)).toMatchObject({ bulletin: "My rules" }); }, { timeout: 5_000 });
});

it("a field nobody typed in follows the project while the dialog is open", async () => {
  const { view, show, group } = await open("Follow fixture");
  await type("name", "Half typed");
  view.rerender(show({ ...group, name: "Newer title", bulletin: "Newer rules" }));
  expect(field("name").value).toBe("Half typed");
  expect(field("instructions").value).toBe("Newer rules");
});

it("a save the server refuses, or that never reaches it, keeps both typed fields and can be pressed again", async () => {
  const { id } = await open("Refused fixture");
  const long = "Long title ".repeat(12);
  await type("name", long); await type("instructions", "My rules");
  await save();
  expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect([field("name").value, field("instructions").value]).toEqual([long, "My rules"]);
  await type("name", "Short title");
  const online = globalThis.fetch;
  vi.stubGlobal("fetch", async () => { throw new TypeError("Failed to fetch"); });
  await save();
  expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect([field("name").value, field("instructions").value]).toEqual(["Short title", "My rules"]);
  vi.stubGlobal("fetch", online);
  await save();
  await vi.waitFor(async () => { expect(await held(id)).toEqual({ name: "Short title", bulletin: "My rules" }); }, { timeout: 5_000 });
});

const tab = async (label: string) => {
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("nav button")].find(button => button.textContent?.trim() === label)!.click(); });
  await flush();
};

it("typed name and instructions stay after another tab, a refused save and closing the dialog (UI-15, PROJECTSAVETEXT)", async () => {
  const { id, group, view, show } = await open("Kept fixture");
  await type("name", "Half typed");
  await type("instructions", "Half typed rules");
  await tab("Members");
  await tab("General");
  expect([field("name").value, field("instructions").value]).toEqual(["Half typed", "Half typed rules"]);
  // Offline: the save is refused while another tab is open, then the dialog is closed.
  vi.stubGlobal("fetch", () => Promise.reject(new Error("offline")));
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Save")!.click(); });
  await tab("Members");
  view.unmount();
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => transport(typeof input === "string" && input.startsWith("/") ? server.info.url + input : input, init));
  const again = mount(show(group));
  await flush();
  expect([field("name").value, field("instructions").value]).toEqual(["Half typed", "Half typed rules"]);
  expect(document.body.textContent).toContain("Unsaved changes");
  // Saved, then reopened on the saved project: nothing is left over.
  await save();
  again.unmount();
  mount(show({ ...group, ...(await held(id)) }));
  await flush();
  expect(document.body.textContent).not.toContain("Unsaved changes");
});

it("another save of the same project's instructions leaves what was typed here alone (PROJECTSAVETEXT)", async () => {
  const { id, group, view, show } = await open("Pinned fixture");
  await type("name", "Half typed");
  await type("instructions", "Half typed rules");
  view.unmount();
  const { saveChannelInstructions } = await import("./ChannelDetailsPanel");
  // The room's pinned line saves, and the dialog is opened before the answer.
  await act(async () => { saveChannelInstructions(fixture.dispatch, id, "Pinned rules"); });
  mount(show(group));
  await vi.waitFor(async () => { expect((await held(id)).bulletin).toBe("Pinned rules"); }, { timeout: 5_000 });
  await vi.waitFor(async () => { await flush(); expect((field("name") as HTMLInputElement).readOnly).toBe(false); }, { timeout: 5_000 });
  expect([field("name").value, field("instructions").value]).toEqual(["Half typed", "Half typed rules"]);
  expect(document.body.textContent).toContain("Unsaved changes");
});

it("a name kept from before a rename elsewhere does not undo that rename (PROJECTSAVETEXT)", async () => {
  const { id, group, view, show } = await open("Renamed fixture");
  await type("name", "Half typed");
  await type("instructions", "My rules");
  view.unmount();
  await remote("PATCH", `/api/groups/${id}`, { name: "Newer title" });
  mount(show({ ...group, ...(await held(id)) }));
  await flush();
  expect([field("name").value, field("instructions").value]).toEqual(["Newer title", "My rules"]);
  await save();
  expect(await held(id)).toEqual({ name: "Newer title", bulletin: "My rules" });
});

it("a rename that arrives after opening again wins over a kept name nobody changed since (PROJECTSAVETEXT)", async () => {
  const { id, group, view, show } = await open("Late rename fixture");
  await type("name", "Half typed");
  await type("instructions", "My rules");
  view.unmount();
  const again = mount(show(group));
  await flush();
  expect(field("name").value).toBe("Half typed");
  await remote("PATCH", `/api/groups/${id}`, { name: "Newer title" });
  again.rerender(show({ ...group, ...(await held(id)) }));
  await flush();
  expect([field("name").value, field("instructions").value]).toEqual(["Newer title", "My rules"]);
  await save();
  expect(await held(id)).toEqual({ name: "Newer title", bulletin: "My rules" });
});

it("the warning that the instructions changed elsewhere stays on another tab and after closing, until the next save (PROJECTSAVETEXT)", async () => {
  const { id, group, view, show } = await open("Warned fixture");
  await remote("PATCH", `/api/groups/${id}`, { bulletin: "Newer rules" });
  await type("instructions", "My rules");
  await save();
  const warning = document.querySelector('[role="alert"]')?.textContent;
  expect(warning).toContain("changed");
  await tab("Members");
  await tab("General");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(warning);
  view.unmount();
  mount(show({ ...group, ...(await held(id)) }));
  await flush();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(warning);
  await save();
  await vi.waitFor(async () => { expect(await held(id)).toMatchObject({ bulletin: "My rules" }); }, { timeout: 5_000 });
  await vi.waitFor(async () => { await flush(); expect(document.querySelector('[role="alert"]')).toBeNull(); }, { timeout: 5_000 });
});
