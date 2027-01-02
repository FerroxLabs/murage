// @vitest-environment jsdom
// SU03: archiving a bot says "you can bring it back from Bots". Settings > Bots (BotsRosterLive, mounted by BotsPage.tsx)
// must therefore have a Restore on each archived row, and its bulk Archive must stay off when no active bot is ticked
// (it opened "Archive 0 bots?" before).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BotsRosterLive from "./BotsRosterLive";

const mocks = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
const bots = [
  { id: "n1", name: "Nova", computer: "local", autoApprove: false, fullAccess: false, noLimits: false, hidden: false },
  { id: "o1", name: "Orion", computer: "local", autoApprove: false, fullAccess: false, noLimits: false, hidden: true },
];
vi.mock("@/state/store", () => ({
  api: mocks.api,
  fromAnswer: () => ({}),
  useStore: () => ({ state: { bots, config: null } }),
  useStoreActions: () => ({ dispatch: mocks.dispatch, flushBotPatches: async () => {} }),
}));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: { host: { platform: "darwin" } } }) }));

let root: Root, host: HTMLDivElement;
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const click = async (el: HTMLElement) => { await act(async () => el.click()); };

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.api.mockReset(); mocks.dispatch.mockReset();
  mocks.api.mockImplementation(async (path: string) => ({ bot: { id: String(path).split("/").pop(), hidden: false } }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(createElement(BotsRosterLive)));
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

describe("SU03 Settings > Bots brings an archived bot back", () => {
  it("an archived row has Restore and it un-archives that bot only", async () => {
    const restore = q('[data-bots-restore="o1"]');
    expect(restore?.textContent).toBe("Restore");
    expect(q('[data-bots-restore="n1"]')).toBeNull();
    expect(mocks.api.mock.calls.every(([, init]) => init?.method === undefined || init.method === "GET")).toBe(true);
    await click(restore!);
    // The list also reads which bots can answer (settings-problems.tsx): every request that writes is here.
    const calls = mocks.api.mock.calls.filter(([, init]) => init).map(([path, init]) => ({ path: String(path), method: (init as RequestInit).method, body: JSON.parse(String((init as RequestInit).body)) }));
    expect(calls).toEqual([{ path: "/api/bots/o1", method: "PATCH", body: { hidden: false } }]);
    expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "botPatched", bot: { id: "o1", hidden: false } }));
    expect(document.body.textContent).toContain("Orion: restored");
  });
  it("bulk Archive is off when only archived bots are ticked, on with an active one", async () => {
    await click(q('input[aria-label="Select Orion"]')!);
    expect((q('[data-bots-action="archive"]') as HTMLButtonElement).disabled).toBe(true);
    await click(q('input[aria-label="Select Nova"]')!);
    expect((q('[data-bots-action="archive"]') as HTMLButtonElement).disabled).toBe(false);
  });
});
