// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE29: answering a ring the server already ended (expired, gone, not ringing) cannot be retried, so the banner
// says the call was missed and offers Call back, never "Try again". Another device answering keeps its own line.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api, startCall, dispatch } = vi.hoisted(() => ({ api: vi.fn(), startCall: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStore: () => ({ state: { bots: [] }, dispatch }) }));
vi.mock("@/lib/call", () => ({ startCall, useOnCall: () => {} }));
vi.mock("@/lib/bot-call-session", () => ({ attachAnsweredCall: vi.fn(), callSessionOpening: () => false, onCallSessionChange: () => () => {} }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { CALL_COPY } from "../../shared/bot-calls-contract";
import { BotCallRing } from "./BotCallRing";

let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); startCall.mockReset(); dispatch.mockReset(); });
afterEach(() => clean());

async function answerRefused(code: string, refreshAfter: "empty" | "fails" = "empty") {
  const ringing = { intentId: "intent-1", botId: "bot-1", threadId: "thread-1", botName: "Nova", deadlineAt: Date.now() + 60_000 };
  api.mockImplementation(async (path: string) => {
    if (path === "/api/calls/active") {
      if (api.mock.calls.length <= 1) return { ringing };
      if (refreshAfter === "fails") throw new Error("offline");
      return { ringing: null };
    }
    if (path === "/api/calls/intent-1/answer") throw Object.assign(new Error(code), { status: 409, body: { error: code } });
    throw new Error(`unexpected ${path}`);
  });
  const view = mount(createElement(BotCallRing));
  await settle(); await settle();
  const answer = [...view.container.querySelectorAll("button")].find(button => button.textContent === "Answer");
  expect(answer).toBeDefined();
  await act(async () => { answer!.click(); });
  await settle(); await settle();
  return view.container;
}

it.each(["expired", "gone", "not_ringing", "not_found"])("SE29 answering a ring the server ended (%s) reads as missed, with Call back", async code => {
  const container = await answerRefused(code);
  expect(container.textContent).toContain("You missed this call.");
  expect(container.textContent).not.toMatch(/Try again/i);
  const back = [...container.querySelectorAll("button")].find(button => button.textContent === "Call back");
  expect(back).toBeDefined();
  await act(async () => { back!.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "bot-1", threadId: "thread-1" });
  expect(startCall).toHaveBeenCalledWith("bot-1");
});

it("SE29 a ring answered on another device keeps its own line and offers no Call back", async () => {
  const container = await answerRefused("answered_elsewhere");
  expect(container.textContent).toContain(CALL_COPY.answeredElsewhere);
  expect([...container.querySelectorAll("button")].some(button => button.textContent === "Call back")).toBe(false);
});

// Astra 22a647fd08: the re-read after a refused answer can fail; the ended ring still goes and the missed notice shows.
it("SE29 a ring the server ended reads as missed even when the re-read of active calls fails", async () => {
  const container = await answerRefused("expired", "fails");
  expect(container.textContent).toContain("You missed this call.");
  expect([...container.querySelectorAll("button")].some(button => button.textContent === "Answer")).toBe(false);
});
