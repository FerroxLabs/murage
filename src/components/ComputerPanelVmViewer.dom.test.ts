// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Local VM's viewer address holds its desktop password. The real ComputerPanel, mounted: it asks for the address at the click,
// opens what that answer says, and no component state ever holds it.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";

const seen = vi.hoisted(() => ({ states: [] as unknown[], api: vi.fn(), statusReads: 0 }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => { const pair = actual.useState(init); seen.states.push(pair[0]); return pair; }) as typeof actual.useState;
  return { ...actual, default: { ...actual, useState }, useState };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({
    ready: true,
    capabilities: { host: { platform: "darwin", label: "Desktop", homeDir: "" }, localComputer: { available: true, enabled: true, reasonCode: undefined } },
  }),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const state = {
    ...actual.initialState,
    config: { harness: { platform: "darwin" }, box: { configured: false } },
    instances: [{ instanceId: "inst", driverKind: "claude", snapshot: { state: "available" }, capabilities: { localComputerMcp: true, computerMcp: true } }],
  };
  const dispatch = () => undefined;
  return { ...actual, api: seen.api, useStore: () => ({ state, dispatch }), useStoreIfAny: () => ({ state, dispatch }) };
});
const { ComputerPanel } = await import("./ComputerPanel");

const address = (read: number) => `http://127.0.0.1:6080/vnc.html#autoconnect=true&password=fixture-read-${read}`;
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); delete (window as { muragebox?: unknown }).muragebox; });

it("asks for the Local VM viewer address at the click and never keeps it", async () => {
  seen.api.mockImplementation(async (path: string, init?: { method?: string }) => {
    if (path.endsWith("/local-computer")) {
      seen.statusReads += 1;
      return { mode: "shared", max_instances: 1, image: true, create_supported: true, container: "running", imageMatches: true, managed: true, network: "loopback",
        security: "hardened", persistence: "durable", desktopReady: true, ready: true, problem: null, viewer_url: address(seen.statusReads) };
    }
    if (path.endsWith("/computer/control")) return { held: init?.method === "POST", helpReason: null };
    return {};
  });
  const open = vi.fn(async () => true);
  (window as { muragebox?: unknown }).muragebox = { desktopViewer: { open, onState: () => () => undefined } };
  mount(h(ComputerPanel, { bot: { id: "b1", name: "Kessler", color: "orange", messages: [], threadId: "t1", busy: false, computer: "vm", modelSelection: { instanceId: "inst" } } as never }));
  await settle();
  const take = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Take over");
  expect(take, "the panel offers the live desktop").toBeDefined();
  expect(take!.disabled).toBe(false);
  const before = seen.statusReads;
  await act(async () => { take!.click(); });
  await settle();
  expect(open).toHaveBeenCalledWith(address(before + 1), "Kessler's live desktop", "b1");
  // The panel keeps the place for its head's button in state too: an element is read as its markup.
  expect(JSON.stringify(seen.states, (_key, value: unknown) => value instanceof Element ? value.outerHTML : value)).not.toContain("fixture-read-");
});
