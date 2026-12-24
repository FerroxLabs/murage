// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act, createElement } from "react";
import { expect, it, vi } from "vitest";
import { postPermissionDecision, type Action, type Message } from "@/state/store";
import { installDOMHarness, mount } from "../testing/dom-harness";
import { PublishCard } from "./PublishCard";

const capture = vi.hoisted(() => ({ send: vi.fn(async () => ({})) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
vi.mock("@/state/store", async importOriginal => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ dispatch: (action: Extract<Action, { type: "decideRequest" }>) =>
    postPermissionDecision(action, () => {}, capture.send) }),
}));

it("clicking Publish submits the displayed handle to the thread's answer route", () => {
  const clean = installDOMHarness();
  try {
    const message: Message = { id: "card-1", role: "bot", kind: "options", at: 1,
      card: { kind: "publish", publish: { action: "publish", host: "netlify", url: "https://garden.netlify.app" },
        title: "Publish this site?", subtitle: "", requestHandle: "p.card-1", options: ["Allow", "Deny"] } };
    const { container } = mount(createElement(PublishCard, { threadId: "thread-1", message }));
    act(() => container.querySelector<HTMLButtonElement>('[data-choice="allow"]')!.click());
    expect(capture.send).toHaveBeenCalledWith("/api/threads/thread-1/respond", {
      method: "POST", body: JSON.stringify({ requestHandle: "p.card-1", action: "allow" }),
    });
  } finally { clean(); }
});
