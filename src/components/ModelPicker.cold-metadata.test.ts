// @vitest-environment jsdom
//
// A cold session whose picker lists only Flux tiers (BUNDLE-HEADROOM-1018 follow-up Low, RESIDUALS-1018-B). Its own file on
// purpose: vitest gives each test file a fresh module instance, so the price snapshot has NOT been fetched here.
// ModelPicker.test.ts preloads it in beforeAll, which hid the case where a Flux-only list never looks a model up, never starts the
// import, and the dated words never arrive. Since 1.0.28 the date is what a hover on the price marks says, and the picker is
// opened here for real: the guarantee is what the open menu shows, not how the source is written.
import { act, createElement as h } from "react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { initialState, type Bot } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { modelMetadataReady, preloadModelMetadata, subscribeModelMetadata } from "@/lib/model-metadata";
import { priceBandNote } from "@/lib/provider-model-picker-dialog";
import { ModelPicker } from "./ModelPicker";

const gate = vi.hoisted(() => { let open = () => {}; const wait = new Promise<void>((done) => { open = done; }); return { asked: 0, wait, open: () => open() }; });
// The real snapshot, let through when the test says so: the menu is open and drawn before it lands.
vi.mock("@/lib/model-metadata", async (original) => {
  const real = await original<typeof import("../lib/model-metadata")>();
  return { ...real, preloadModelMetadata: async (load?: Parameters<typeof real.preloadModelMetadata>[0]) => { if (load) return real.preloadModelMetadata(load); gate.asked++; await gate.wait; return real.preloadModelMetadata(); } };
});
const fixture = vi.hoisted(() => ({ state: {} as typeof initialState }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("../state/store")>(),
  useStoreIfAny: () => ({ state: fixture.state }), useStore: () => ({ state: fixture.state, dispatch() {}, refreshInstances: async () => {} }), api: async () => ({ connections: [] }),
}));
let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
});
afterAll(() => { cleanup(); vi.unstubAllGlobals(); restore(); });

it("a failed chunk load leaves the snapshot pending, and the next open tries again", async () => {
  let calls = 0;
  for (const why of ["chunk load failed", "still offline"]) await preloadModelMetadata(() => { calls += 1; return Promise.reject(new Error(why)); });
  expect(calls).toBe(2);
  expect(modelMetadataReady()).toBe(false);
});
it("a menu of Flux tiers alone asks for the snapshot itself, says no undated words before it lands, and the date once it does, with no other step", async () => {
  const bot = { id: "bot", name: "Sable", threadId: "t", busy: false, tasks: [], modelSelection: { instanceId: "fuigo", model: "flux-auto" } } as unknown as Bot;
  fixture.state = { ...initialState, bots: [bot], instances: [{ instanceId: "fuigo", driverKind: "fuigoAgent", displayName: "Fuigo", enabled: true, snapshot: { state: "available", authenticated: true }, models: { default: "flux-auto", options: ["auto", "fast", "standard", "reasoning"].map((tier) => ({ id: `flux-${tier}`, label: `Flux ${tier}` })) } }] as unknown as typeof initialState.instances };
  const app = mount(h(ModelPicker, { bot, threadId: "t" }));
  expect(gate.asked).toBe(0);
  await act(async () => { app.container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  const marks = () => [...document.querySelectorAll<HTMLElement>(".mp-cost")];
  expect(marks().length).toBeGreaterThanOrEqual(4);
  expect(gate.asked).toBeGreaterThan(0);
  expect(modelMetadataReady()).toBe(false);
  expect(marks().map((mark) => mark.title)).toEqual(marks().map(() => ""));
  let heard = 0;
  const stop = subscribeModelMetadata(() => { heard += 1; });
  await act(async () => { gate.open(); await vi.dynamicImportSettled(); });
  await vi.waitFor(() => expect(modelMetadataReady()).toBe(true));
  await act(async () => {});
  stop();
  expect(heard).toBe(1);
  expect(priceBandNote()).toMatch(/approximate, from published rates, \w+ \d{4}$/);
  expect(marks().map((mark) => mark.title)).toEqual(marks().map(() => priceBandNote()));
});
