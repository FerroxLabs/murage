// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { MemoryPart } from "./bot-pages/BotMemoryPage";
import { FLUX_SHIPPED_MODELS } from "../../shared/flux-models";

const { request, dispatch } = vi.hoisted(() => ({ request: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ api: request, useStore: () => ({ dispatch, state: {
  instances: [{ instanceId: "openaiCompat", driverKind: "openai-compat", displayName: "API", snapshot: { state: "available" }, models: { options: [] } }],
} }) }));
vi.mock("./MemoryLauncher", () => ({ MemoryLauncher: () => null }));
vi.mock("./BotFreshStartAction", () => ({ BotFreshStartAction: () => null }));
vi.mock("./SettingsAskLine", () => ({ SettingsAskLine: () => null }));

const free = ["flux-auto", "flux-fast"];
const paid = [...free, "flux-standard", "flux-reasoning", "flux-pinned-claude-opus-5-5", "flux-pinned-gpt-5-5"];
const none: string[] = [];
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  document.head.querySelector('meta[name="murage-home-id"]')?.remove();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openMemory(cloud: boolean, catalog: string[], connectionId = "legacy-flux") {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (cloud) {
    const home = document.createElement("meta");
    home.name = "murage-home-id";
    home.content = "fixture-home";
    document.head.append(home);
  }
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/provider-connections") return { connections: [{
      id: "legacy-flux", preset: "flux", protocol: "openai", label: "Flux", enabled: true, configured: true,
      catalog: { models: catalog.map(id => ({ id, label: id, enabled: true, chatEligible: true,
        capabilities: { chat: true }, outputModalities: ["text"] })) },
    }] };
    if (path === "/api/memory/status") return { mode: "off" };
    if (path === "/api/memory/action" && JSON.parse(String(init?.body)).action === "pip-reflect-status") return null;
    return {};
  });
  const bot = { id: "fixture-bot", threadId: "fixture-thread", name: "Fixture bot", tasks: [], continuity: true, continuityOptions: { reflect: true, inner: true },
    modelSelection: { instanceId: "openaiCompat", connectionId, model: "flux-fast" } } satisfies Partial<Bot>;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(createElement(MemoryPart, { ctx: { bot, desktop: !cloud, section: "memory" } as unknown as Parameters<typeof MemoryPart>[0]["ctx"] })));
  return host.querySelector<HTMLSelectElement>('section[aria-label="Continuity"] select[aria-label="Choose model"]');
}

it("paid Cloud settings offer and save each Flux reflection model", async () => {
  const picker = await openMemory(true, paid);
  // H145: a paid home is offered every shipped tier and pin, not only the ones its fetched list names.
  expect(Array.from(picker?.options ?? [], row => row.value)).toEqual(["", ...FLUX_SHIPPED_MODELS]);
  // 1.0.28: each of them spends Flux credit, and says so.
  expect(Array.from(picker?.options ?? [], row => row.text).slice(1).every(text => text.endsWith(" · Flux credit"))).toBe(true);
  for (const model of [...paid, ""]) {
    await act(async () => {
      picker!.value = model;
      picker!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dispatch).toHaveBeenLastCalledWith({ type: "updateBot", botId: "fixture-bot", patch: {
      continuityOptions: { reflect: true, inner: true, reflectModel: model || undefined },
    } });
  }
});

it.each([[true, free, "legacy-flux"], [true, none, "legacy-flux"], [false, paid, "legacy-flux"], [true, paid, "other-connection"]] as const)(
  "keeps the existing model controls without a paid Cloud Flux route (%s %s %s)", async (cloud, models, connectionId) => {
    expect(await openMemory(cloud, models, connectionId)).toBeNull();
    // PIP is kept: off Cloud the desktop Continuity section still renders, only without the Cloud model picker.
    if (!cloud) expect(document.querySelector('section[aria-label="Continuity"]')).not.toBeNull();
  },
);

it("keeps unsaved notebook text when the fold is closed and opened again, and reads again after a refused save (UI-15)", async () => {
  await openMemory(false, none);
  let stored = "stored notes", refuse = false, offline = false;
  request.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path !== "/api/bots/fixture-bot/memory") return {};
    if (init?.method === "PUT" && refuse) throw Object.assign(new Error("written elsewhere"), { status: 409 });
    if (offline) throw new Error("offline");
    return { text: stored, truncated: false, revision: "r1", topics: [] };
  });
  const fold = async () => { await act(async () => { document.querySelector<HTMLButtonElement>("#bot-setting-notebook > button")!.click(); }); };
  const box = () => document.querySelector<HTMLTextAreaElement>("#bot-setting-notebook textarea")!;
  await fold();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "typed, not saved");
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await fold(); await fold();
  expect(box().value).toBe("typed, not saved");
  refuse = true; stored = "newer notes";
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>("#bot-setting-notebook button")].find(button => button.textContent === "Save")!.click(); });
  // Reopened without a connection: the next opening reads again, so Save is not off for good.
  offline = true;
  await fold(); await fold();
  expect(box().value).toBe("typed, not saved");
  offline = false;
  await fold(); await fold();
  expect(box().value).toBe("newer notes");
});
