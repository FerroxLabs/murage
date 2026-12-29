// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SU12 (SWEEP-1210 uideadend): buttons that locked themselves after one failed request. Each row is pressed by a real click, the request
// fails on the real path (Send again: the one reference-only send its press dispatches, DESIGN-FENCEPOST-1216 delayed D7; Run again: the real StoreProvider dispatch POSTing /run), and the
// button must come back with one line, then a second press must reach the server again.
import { act, createElement as h, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { StoreProvider, useStoreActions } from "@/state/store";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { ChatResendNote } from "./ResendNote";
import * as RunAgainRow from "./RoutineRunAgainRow";
import type { Action } from "@/state/store";

// The chat's wiring of Run again. On the pre-fix sha the module has no runRoutineAgain and ChatView dispatched runRoutine and returned nothing;
// that same wiring is used there, so the base run reaches the row's behaviour (not a missing export).
const runAgain = (dispatch: (action: Action) => void, routineId: string): Promise<void> => {
  const fixed = (RunAgainRow as { runRoutineAgain?: (d: typeof dispatch, id: string) => Promise<void> }).runRoutineAgain;
  if (fixed) return fixed(dispatch, routineId);
  dispatch({ type: "runRoutine", routineId } as Action);
  return undefined as unknown as Promise<void>;
};

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); vi.unstubAllGlobals(); });

const posts: string[] = [];
// Every boot read answers empty; the one POST under test answers with `answer(path)`.
function stubFetch(answer: (path: string) => Response) {
  posts.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if ((init?.method ?? "GET") === "POST") { posts.push(path); return answer(path); }
    return Response.json({});
  }));
}
type Pressed = { onReceipt?: () => void; onError?: (error: unknown) => unknown };
/** The send each press dispatches answers in turn: "fail" a failed request (400), "used" the server's refusal (409), "ok" its receipt. */
const pressAnswers = (answers: Array<"fail" | "used" | "ok">) => vi.fn((action: Pressed) => {
  const next = answers.shift();
  if (next === "ok") action.onReceipt?.();
  else action.onError?.(Object.assign(new Error(next === "used" ? "resend_used" : "server error"), { status: next === "used" ? 409 : 400 }));
});
const rowButton = () => document.querySelector<HTMLButtonElement>('[data-testid="resend-note-send-again"]')!;
function mountRow(dispatch: ReturnType<typeof pressAnswers>) {
  const A = { id: "uA", at: 1, role: "user", kind: "text", text: "message A" } as Message;
  const note = { id: "n1", at: 2, role: "bot", kind: "activity", memoryNote: "resend", resendOf: { messageId: "uA", threadId: "thread-1", botId: "bot-1" }, tool: { name: "line", ok: true } } as Message;
  mount(h(ChatResendNote, { messages: [A, note], note, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh", dispatch: dispatch as never }));
}
const until = async (check: () => boolean) => { for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };

describe("SU12 a failed press gives the button back", () => {
  // DESIGN-FENCEPOST-1216 delayed D7: the press is ONE reference-only send the server claims and accepts together (no separate claim POST);
  // its answer reaches the row through the send's own onReceipt / onError (store.tsx send action)
  it("(a) Send again: a failed answer re-enables the button with one line; the second press sends again", async () => {
    const dispatch = pressAnswers(["fail", "ok"]);
    mountRow(dispatch);
    act(() => { rowButton().click(); });
    await until(() => !rowButton().disabled);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="resend-note-failed"]')?.textContent).toBeTruthy();
    act(() => { rowButton().click(); });
    await until(() => dispatch.mock.calls.length > 1);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls.every(([action]) => (action as { text: string; resendNote?: string }).text === "" && (action as { resendNote?: string }).resendNote === "n1")).toBe(true);
    expect(document.querySelector('[data-testid="resend-note-failed"]')).toBeNull();
  });

  it("(a2) Send again: when the failed answer had been accepted, the next press is refused and the row says nothing was sent and where to send it", async () => {
    const dispatch = pressAnswers(["fail", "used"]);
    mountRow(dispatch);
    act(() => { rowButton().click(); });
    await until(() => !rowButton().disabled);
    act(() => { rowButton().click(); });
    await until(() => Boolean(document.querySelector('[data-testid="resend-note-used"]')));
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-testid="resend-note-used"]')?.textContent ?? "").toContain("send the message again from the message box");
  });

  it("Retry sends the failed run id and shows the server's receipt", async () => {
    stubFetch(() => Response.json({ run: { id: "existing", routineName: "Report", status: "queued" } }));
    function Row() {
      const { dispatch } = useStoreActions();
      return h(RunAgainRow.RoutineRunAgainRow, {
        renderError: (retry?: () => void) => h("button", { onClick: retry }, "Retry"),
        onRunAgain: () => RunAgainRow.runRoutineAgain(dispatch, "report", "failed-run"),
      });
    }
    mount(h(StoreProvider, null, h(Row)));
    await until(() => Boolean(document.querySelector("button")));
    act(() => { document.querySelector("button")!.click(); });
    await until(() => posts.length > 0);
    const urls = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => String(url));
    expect(urls).toEqual([expect.stringContaining("/api/routines/report/run?retryOf=failed-run")]);
    expect(document.body.textContent).toContain("Report is queued");
  });

  it("(b2) Run again: a lost answer (5xx) may have started the run, so the button stays off and the row says to check Routines", async () => {
    stubFetch(() => Response.json({ error: "bad gateway" }, { status: 502 }));
    function Row() {
      const { dispatch } = useStoreActions();
      return h(RunAgainRow.RoutineRunAgainRow, { text: "This run ended before you answered.", onRunAgain: () => runAgain(dispatch, "r1") });
    }
    mount(h(StoreProvider, null, h(Row)));
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid="routine-run-again"] button')!;
    await until(() => Boolean(document.querySelector('[data-testid="routine-run-again"] button')));
    act(() => { button().click(); });
    await until(() => Boolean(document.querySelector('[data-testid="routine-run-again-unsure"]')));
    expect(document.querySelector('[data-testid="routine-run-again-unsure"]')?.textContent ?? "").toContain("Check Routines");
    expect(button().disabled).toBe(true);
    expect(posts.filter((p) => p === "/api/routines/r1/run")).toHaveLength(1);
  });

  it("(b) Run again: a refused /run leaves Run again (not Started) with one line; the second press POSTs again", async () => {
    let fail = true;
    stubFetch(() => fail ? Response.json({ error: "Routine not found" }, { status: 404 }) : Response.json({ ok: true }));
    function Row() {
      const { dispatch } = useStoreActions();
      return h(RunAgainRow.RoutineRunAgainRow, { text: "This run ended before you answered.", onRunAgain: () => runAgain(dispatch, "r1") });
    }
    mount(h(StoreProvider, null, h(Row)));
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid="routine-run-again"] button')!;
    await until(() => Boolean(document.querySelector('[data-testid="routine-run-again"] button')));
    act(() => { button().click(); });
    await until(() => Boolean(document.querySelector('[data-testid="routine-run-again-failed"]')));
    expect(posts.filter((p) => p === "/api/routines/r1/run")).toHaveLength(1);
    expect(button().textContent).toBe("Run again");
    expect(button().disabled).toBe(false);
    expect(document.querySelector('[data-testid="routine-run-again-failed"]')?.textContent).toContain("did not start");
    fail = false;
    act(() => { button().click(); });
    await until(() => button().textContent === "Started");
    expect(posts.filter((p) => p === "/api/routines/r1/run")).toHaveLength(2);
    expect(button().textContent).toBe("Started");
    expect(document.querySelector('[data-testid="routine-run-again-failed"]')).toBeNull();
  });

  it("(a3) Send again: a failed answer followed by the row's live update (resendUsed) says nothing was sent and where to send it, never Try again on a dead button", async () => {
    const dispatch = pressAnswers(["fail"]);
    const A = { id: "uA", at: 1, role: "user", kind: "text", text: "message A" } as Message;
    const note = { id: "n1", at: 2, role: "bot", kind: "activity", memoryNote: "resend", resendOf: { messageId: "uA", threadId: "thread-1", botId: "bot-1" }, tool: { name: "line", ok: true } } as Message;
    let patch!: (used: boolean) => void;
    function Live() {
      const [used, setUsed] = useState(false); patch = setUsed;
      return h(ChatResendNote, { messages: [A, note], note: { ...note, resendUsed: used } as Message, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh", dispatch: dispatch as never });
    }
    mount(h(Live));
    act(() => { rowButton().click(); });
    await until(() => !rowButton().disabled);
    act(() => { patch(true); });
    await settle();
    expect(rowButton().disabled).toBe(true);
    expect(document.querySelector('[data-testid="resend-note-used"]')?.textContent ?? "").toContain("send the message again from the message box");
    expect(document.querySelector('[data-testid="resend-note-failed"]')).toBeNull();
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
