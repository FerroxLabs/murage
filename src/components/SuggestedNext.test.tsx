// @vitest-environment jsdom
// 1.0.26 D9 presentation: the "Suggested next" chips read GET /api/threads/:id/suggested-next for the newest row only, show
// nothing while a turn runs or for an older row's answer, and a tap hands the step to the composer (onPick); nothing else is sent.
// The server half (rule, setting, defaults, no model call) is server/suggested-next-api.test.ts.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { suggestedNextSteps } from "../../shared/suggested-next";
import { SuggestedNext, useSuggestedNext } from "./SuggestedNext";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: mocks.api }));

let root: Root, host: HTMLDivElement;
const picked: string[] = [];
function Harness({ newestId, busy, setting }: { newestId: string; busy: boolean; setting?: boolean }) {
  const steps = useSuggestedNext("thread-a", newestId, busy, setting);
  return createElement(SuggestedNext, { steps, onPick: (step: string) => picked.push(step) });
}
const show = async (newestId: string, busy = false, setting?: boolean) => { await act(async () => { root.render(createElement(Harness, { newestId, busy, setting })); }); await act(async () => {}); };
const chips = () => [...host.querySelectorAll<HTMLButtonElement>("[data-suggested-next] button")].map(button => button.textContent);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  picked.length = 0; mocks.api.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("Suggested next chips", () => {
  it("shows the newest reply's steps under the bot's name, and a tap only hands the step to the composer", async () => {
    mocks.api.mockResolvedValue({ messageId: "m2", suggestions: ["Yes, add tests", "Not now"] });
    await show("m2");
    expect(mocks.api).toHaveBeenCalledWith("/api/threads/thread-a/suggested-next");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)); });
    expect(host.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("Suggested answers");
    expect(host.querySelector("button")?.getAttribute("aria-label")).toBe("Send: Yes, add tests");
    expect(host.textContent).not.toContain("Suggested next · Nova");
    expect(chips()).toEqual(["Yes, add tests", "Not now"]);
    await act(async () => { host.querySelectorAll<HTMLButtonElement>("[data-suggested-next] button")[0]!.click(); });
    expect(picked).toEqual(["Yes, add tests"]);
    expect(mocks.api).toHaveBeenCalledTimes(1);
  });

  it("asks nothing and shows nothing while a turn runs", async () => {
    await show("m2", true);
    expect(mocks.api).not.toHaveBeenCalled();
    expect(host.querySelector("[data-suggested-next]")).toBeNull();
  });

  it("an opt-out while the chat stays open takes the shown chips away and asks nothing more", async () => {
    mocks.api.mockResolvedValueOnce({ messageId: "m2", suggestions: ["Keep going", "Not now"] }).mockResolvedValueOnce({ suggestions: [] });
    await show("m2");
    expect(chips()).toEqual(["Keep going", "Not now"]);
    await show("m2", false, false);
    expect(host.querySelector("[data-suggested-next]")).toBeNull();
    expect(mocks.api).toHaveBeenCalledTimes(1);
  });

  it("an answer that still has chips after the owner turned them off shows none", async () => {
    mocks.api.mockResolvedValue({ messageId: "m2", suggestions: ["Keep going", "Not now"] });
    await show("m2");
    await show("m2", false, false);
    expect(host.querySelector("[data-suggested-next]")).toBeNull();
  });

  it("drops an answer for an older row", async () => {
    mocks.api.mockResolvedValue({ messageId: "m1", suggestions: ["Keep going", "Not now"] });
    await show("m2");
    expect(host.querySelector("[data-suggested-next]")).toBeNull();
  });
});

it("keeps answers inert for 400 ms and never renders more than the approved offer", async () => {
  vi.useFakeTimers();
  try {
    mocks.api.mockResolvedValue({ messageId: "m2", suggestions: suggestedNextSteps("Want me to add tests?") });
    await show("m2");
    const enabled = () => [...host.querySelectorAll("button:enabled")].map(b => b.textContent);
    act(() => { vi.advanceTimersByTime(399); });
    expect(enabled()).toEqual([]);
    act(() => { vi.advanceTimersByTime(1); });
    expect(enabled()).toEqual(["Yes, add tests", "Not now"]);
  } finally { vi.useRealTimers(); }
});

it("three real answers are peers, with three send arrows and no extra action", async () => {
  const choices = ["The date", "The price", "The address"];
  mocks.api.mockResolvedValue({ messageId: "m2", suggestions: choices });
  await show("m2");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)); });
  expect(chips()).toEqual(choices);
  expect(host.querySelectorAll("button svg")).toHaveLength(3);
  expect(host.querySelectorAll("button:enabled")).toHaveLength(3);
});

it("does not split four choices into guessed buttons", async () => {
  mocks.api.mockResolvedValue({ messageId: "m2", suggestions: ["One", "Two", "Three", "Four"] });
  await show("m2");
  expect(chips()).toEqual([]);
});

it("keeps a complete list even when the first two choices sound like an offer", async () => {
  const suggestions = suggestedNextSteps("Which one?\n1. Yes, add tests\n2. Not now\n3. What did you change?");
  mocks.api.mockResolvedValue({ messageId: "m2", suggestions });
  await show("m2");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)); });
  expect(chips()).toEqual(["Yes, add tests", "Not now", "What did you change?"]);
  expect(host.querySelectorAll("button svg")).toHaveLength(3);
  act(() => host.querySelectorAll("button")[2]!.click());
  expect(picked).toEqual(["What did you change?"]);
});
