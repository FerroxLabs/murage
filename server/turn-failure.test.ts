// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "./contracts.ts";
import { outboundWords, status } from "./murage-status.ts";
import { TurnFailures } from "./turn-failure.ts";

let next = 0;
const of = (type: string, fields: Record<string, unknown>, turnId = "turn") => ({ type, threadId: "thread", turnId, eventId: `e${++next}`, provider: "claudeAgent", createdAt: 1, ...fields }) as unknown as RuntimeEvent;
const words = (stopReason: string, ...events: RuntimeEvent[]) => {
  const failures = new TurnFailures();
  for (const event of events) failures.note(event);
  return outboundWords(status("delegated_turn_failed", { why: failures.codeOf({ threadId: "thread", turnId: "turn", stopReason }) })).replace("Delegated turn did not finish: ", "");
};
const error = (fields: Record<string, unknown>, turnId?: string) => of("runtime.error", { message: "FIXTURE-TEXT", ...fields }, turnId);

describe("why a helper's turn failed", () => {
  it.each([
    ["tools that were not ready are not a provider error", "mcp_unavailable", [], "its tools were not ready"],
    ["an engine that needs an update", "update_required", [], "its engine needs an update first"],
    ["an engine that ended without an answer", "exit_before_result", [], "its engine did not start, or stopped before it finished"],
    ["the same with the service's refusal said first", "exit_before_result", [error({ message: "429 Too many requests" })], "the provider is limiting requests right now"],
    ["credit used up", "error", [error({ providerError: { kind: "credits", httpStatus: 402 } })], "its AI service refused it over payment, a spending limit or account access"],
    ["a sign-in the service refused", "error", [error({ providerError: { kind: "authentication", httpStatus: 401 } })], "it is not signed in to its provider"],
    ["a refused sign-in with a status only", "error", [error({ httpStatus: 401 })], "it is not signed in to its provider"],
    ["Claude Code's own refusal line", "stop_sequence", [of("item.completed", { itemType: "assistant_text", text: "API Error: 529 Overloaded" })], "the provider is limiting requests right now"],
    ["a step on this computer, whatever its text holds", "error", [error({ message: "cannot open /home/login/provider", localFailure: "working-folder" })], "it did not say why"],
    ["nothing known", "error", [], "it did not say why"],
    ["another turn's error", "error", [error({ httpStatus: 401 }, "other-turn")], "it did not say why"],
    ["a memory refusal keeps its line", "submission_refused", [], "it did not say why"],
  ])("%s", (_name, stopReason, events, expected) => { expect(words(stopReason as string, ...(events as RuntimeEvent[]))).toBe(expected); });

  it("the latest error decides, and an ordinary reply decides nothing", () => {
    expect(words("error", error({ httpStatus: 401 }), error({ httpStatus: 503 }))).toBe("its provider had an error");
    expect(words("error", of("item.completed", { itemType: "assistant_text", text: "The invoice needs a payment." }))).toBe("it did not say why");
  });
});
