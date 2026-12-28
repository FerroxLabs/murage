import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { CLOUD_ROUTINE_NOT_YET, CLOUD_ROUTINE_NOT_YET_EARLIER, type RoutineRunCardData } from "../../shared/routine-run";
import type { Message } from "@/state/store";
import { hasRoutineExecutionTask, RoutineRunCard } from "./RoutineRunCard";

function message(
  status: RoutineRunCardData["status"],
  patch: Partial<RoutineRunCardData> = {},
): Message {
  return {
    id: "routine-run-card",
    role: "bot",
    kind: "routine.run",
    at: 1,
    text: "Morning brief routine update",
    routineRun: {
      runId: "run-1",
      routineId: "routine-1",
      routineName: "Morning brief",
      status,
      executionThreadId: "execution-thread",
      ...patch,
    },
  };
}

describe("RoutineRunCard", () => {
  it("a Cloud line saved by an earlier version shows through the catalogue like the current one", () => {
    for (const error of [CLOUD_ROUTINE_NOT_YET, CLOUD_ROUTINE_NOT_YET_EARLIER]) {
      const markup = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("failed", { error }), onOpen: vi.fn() }));
      expect(markup).toContain(CLOUD_ROUTINE_NOT_YET);
    }
    expect(CLOUD_ROUTINE_NOT_YET_EARLIER).not.toBe(CLOUD_ROUTINE_NOT_YET);
  });

  it("shows a compact completion receipt and a path to the isolated run", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { summary: "The brief is ready with three follow-ups." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Morning brief");
    expect(markup).toContain("Completed");
    expect(markup).toContain("The brief is ready with three follow-ups.");
    expect(markup).toContain("Open run");
    expect(markup).toContain('aria-label="Morning brief routine run: Completed"');
  });

  it("keeps a terminal team-goal outcome distinct from scheduler completion", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("completed", { goalStatus: "blocked", summary: "The team needs a missing credential." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Blocked");
    expect(markup).not.toContain(">Completed<");
    expect(markup).toContain("The team needs a missing credential.");
  });

  it("makes a waiting question or approval an explicit Review action", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("waiting", { summary: "The routine needs an answer before it can continue." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Needs your input");
    expect(markup).toContain("Review");
    expect(markup).toContain('aria-label="Review for Morning brief"');
  });

  it("shows a concise error without dumping a verbose run log into chat", () => {
    const verbose = `Provider failed ${"trace-line ".repeat(100)}`;
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("failed", { error: verbose }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Failed");
    expect(markup).toContain("Provider failed");
    expect(markup).toContain("…");
    expect(markup).not.toContain(verbose);
  });

  it("keeps a concise text fallback visible for an incomplete or newer payload", () => {
    const legacy: Message = {
      id: "legacy-run",
      role: "bot",
      kind: "routine.run",
      at: 1,
      text: "Morning brief completed.",
    };

    const markup = renderToStaticMarkup(createElement(RoutineRunCard, { message: legacy }));
    expect(markup).toContain("Morning brief completed.");
  });

  it("does not offer a dead navigation action when the execution task is unavailable", () => {
    const markup = renderToStaticMarkup(createElement(RoutineRunCard, {
      message: message("missed", { executionThreadId: undefined, error: "Computer was offline." }),
      onOpen: vi.fn(),
    }));

    expect(markup).toContain("Missed");
    expect(markup).not.toContain("Open run");
  });

  it("recognizes only an execution thread still present in the owning bot's tasks", () => {
    const tasks = [{ threadId: "source-thread" }, { threadId: "execution-thread" }];

    expect(hasRoutineExecutionTask(tasks, "execution-thread")).toBe(true);
    expect(hasRoutineExecutionTask(tasks, "deleted-thread")).toBe(false);
    expect(hasRoutineExecutionTask(undefined, "execution-thread")).toBe(false);
  });
});

// up2-1225 #9584: the cut never leaves half of an emoji at the end of the line.
it("shortens a run line without breaking an emoji", () => {
  for (const pad of [0, 1]) {
    const html = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("completed", { summary: "a".repeat(pad) + "\u{1F600}".repeat(400) }) }));
    expect(html).toContain("\u{1F600}…");
    expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  }
});

it("DAYFIX1 the result card also keeps the login error plain", () => {
  const error = "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses";
  const markup = renderToStaticMarkup(createElement(RoutineRunCard, { message: message("failed", { error }) }));
  expect([markup.includes("Codex needs you to sign in again"), markup.includes("401")]).toEqual([true, false]);
});

it("explains a second signed-out run even when only the stop reason was saved", () => {
  const card = (runId: string, error: string) => renderToStaticMarkup(createElement(RoutineRunCard, {
    message: message("failed", { runId, error }),
  }));
  const first = card("first", "401 Unauthorized: Missing bearer authentication in header, url: https://api.openai.com/v1/responses");
  const second = card("second", "auth_required");
  expect(first).toContain("Codex needs you to sign in again");
  expect(second).toContain("The engine needs you to sign in again");
  expect(second).not.toMatch(/auth_required|Codex/);
});
