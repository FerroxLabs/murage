// @vitest-environment jsdom
// 1.0.26 D9 presentation: the "Suggested next" chips read GET /api/threads/:id/suggested-next for the newest row only, show
// nothing while a turn runs or for an older row's answer, and a tap hands the step to the composer (onPick); nothing else is sent.
// The server half (rule, setting, defaults, no model call) is server/suggested-next-api.test.ts.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SuggestedNext, useSuggestedNext } from "./SuggestedNext";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: mocks.api }));

let root: Root, host: HTMLDivElement;
const picked: string[] = [];
function Harness({ newestId, busy, setting }: { newestId: string; busy: boolean; setting?: boolean }) {
  const steps = useSuggestedNext("thread-a", newestId, busy, setting);
  return createElement(SuggestedNext, { botName: "Nova", steps, onPick: (step: string) => picked.push(step) });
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
    expect(host.textContent).toContain("Suggested next · Nova");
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
