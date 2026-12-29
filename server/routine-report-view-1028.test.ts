// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { expect, it } from "vitest";
import { bindOwnerText, wireThread, type SeqStore } from "./transcript-page.ts";

const NUMBER = ["D", "4821"].join("-");
const STRICT = "Your token: «redacted» is ready.", WRITTEN = `Your token: ${NUMBER} is ready.`;
const card = { id: "rrun-1", at: 1, role: "bot", kind: "routine.run", text: "Routine “Pass” completed",
  routineRun: { runId: "1", routineId: "r", routineName: "Pass", status: "completed", executionThreadId: "run-thread", summary: STRICT, summaryFrom: "reply-1" } };
const reply = { id: "reply-1", at: 1, role: "bot", kind: "text", text: STRICT, ownerMasked: true, ownerText: { text: WRITTEN, of: bindOwnerText(STRICT) } };
const shown = (row: unknown, ownerOnly: boolean) => {
  const store = { threadNumbered: () => false, newestSeq: () => null, messageSeq: () => null, messageById: (threadId: string, id: string) => threadId === "run-thread" && id === "reply-1" ? row : undefined } as unknown as SeqStore;
  return (wireThread(store, "chat", { message: card }, { slim: false, ownerOnly }).message as typeof card).routineRun;
};

it("only the owner's own read of a delivered report shows it as written", () => {
  expect(shown(reply, true).summary).toBe(WRITTEN);
  expect(shown(reply, false).summary).not.toContain(NUMBER);
});

it("a report that is gone from the run's conversation, or was rewritten there, is not shown from anywhere else", () => {
  expect(shown(undefined, true).summary).toBe(STRICT);
  expect(shown({ ...reply, text: "This reply was removed." }, true).summary).toBe(STRICT);
});

it("the name of the row it came from is never sent, and the stored card is not changed", () => {
  expect(shown(reply, true)).not.toHaveProperty("summaryFrom");
  expect(card.routineRun.summary).toBe(STRICT);
});
