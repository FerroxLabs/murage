// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act, createElement as h, Fragment } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { sampleState, type UpgradeState } from "../../shared/upgrade-contract.mjs";
import { requestMemoryWake } from "@/lib/memory-integrity-wake";
import { installDOMHarness, mount } from "@/testing/dom-harness";
import { MemoryIntegrityStrip } from "./MemoryIntegrityStrip";
import { MemoryUpgradeDetail } from "./MemoryUpgradeDetail";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ api }));

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  vi.useRealTimers();
  api.mockReset();
});

const held = "Murage found a damaged part of its memory, so memory is off for now. Your chats work as usual. Press the button and Murage moves the damaged part to one side, checks the rest and turns memory back on. Nothing is deleted.";
const button = "Set aside and check again";
const checking = "Checking memory again. Your chats work as usual.";
const recovered = "Memory is back on. The damaged part was set aside, not deleted.";

it.each(["strip", "settings"])("SR07c %s offers one press, pauses, restores the hold on failure and announces recovery", async surface => {
  restore = installDOMHarness();
  vi.useFakeTimers();
  let setAside: UpgradeState["setAside"] = "available";
  let releasePost: (() => void) | undefined;
  let seq = 0;
  api.mockImplementation((path: string) => {
    if (path === "/api/memory/action") return new Promise<void>(resolve => { releasePost = resolve; });
    const isHeld = setAside !== "recovered";
    return Promise.resolve({ upgrade: sampleState({
      launch: (surface === "strip" ? "b" : "c").repeat(64), seq: ++seq, stage: "idle", phase: "none", complete: !isHeld, held: isHeld,
      holdKey: isHeld ? "memoryStrip.hold" : null, capture: isHeld ? "off" : "on", recall: isHeld ? "off" : "on",
      step: { awakeElapsedMs: 0, unit: "none" }, setAside,
    }) });
  });
  const {container} = mount(h(Fragment, null, h(MemoryIntegrityStrip), h(MemoryUpgradeDetail)));
  const refresh = async () => {
    await act(async () => { requestMemoryWake("VISIBLE"); await vi.advanceTimersByTimeAsync(1); });
  };
  await refresh();
  const strip = container.querySelector('[data-testid="memory-strip"]');
  const settings = container.querySelector('[data-testid="memory-upgrade-detail"]');
  expect(api).toHaveBeenCalledWith("/api/health");
  expect([strip?.textContent, settings?.textContent], "both owner surfaces show the approved hold and action").toEqual([held + button, held + button]);
  const first = (surface === "strip" ? strip : settings)!.querySelector("button")!;
  const second = (surface === "strip" ? settings : strip)!.querySelector("button")!;
  act(() => { first.click(); second.click(); });
  expect(api.mock.calls.filter(([path]) => path === "/api/memory/action"), "one owner POST even with both controls pressed").toEqual([
    ["/api/memory/action", { method: "POST", body: JSON.stringify({ action: "set-aside-damaged" }) }, 0],
  ]);

  setAside = "checking";
  releasePost?.();
  await refresh();
  expect([...container.querySelectorAll('[role="status"]')].map(node => node.textContent), "show the approved checking line and hide both buttons").toEqual([checking, checking]);
  expect(container.querySelector("button")).toBeNull();

  setAside = "available";
  await refresh();
  expect([...container.querySelectorAll("button")].map(node => node.textContent), "a failed recovery reoffers the action").toEqual([button, button]);
  expect(container.textContent).toContain(held);

  // The next run can complete between health polls.
  act(() => (surface === "strip" ? strip : settings)!.querySelector("button")!.click());
  setAside = "recovered";
  releasePost?.();
  await refresh();
  expect([...container.querySelectorAll('[role="status"]')].map(node => node.textContent), "only a confirmed recovery gets the approved success line").toEqual([recovered, recovered]);
  expect(container.querySelector("button")).toBeNull();
});
