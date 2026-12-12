// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SU12 (SWEEP-1210 uideadend): buttons that locked themselves after one failed request. Each row is pressed by a real click, the request
// fails on the real path (Send again: claimResendFor through api(); Run again: the real StoreProvider dispatch POSTing /run), and the
// button must come back with one line, then a second press must reach the server again.
import { act, createElement as h, useState } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";
import { StoreProvider, useStoreActions } from "@/state/store";
import { claimResendFor } from "@/lib/resend-claim";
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
const until = async (check: () => boolean) => { for (let i = 0; i < 50 && !check(); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };

describe("SU12 a failed press gives the button back", () => {
  it("(a) Send again: a lost claim answer re-enables the button with one line; the second press claims again and sends", async () => {
    let fail = true;
    stubFetch((path) => fail ? Response.json({ error: "server error" }, { status: 400 }) : Response.json({ claimed: path.endsWith("/resend-used") }));
    const dispatch = vi.fn();
    const A = { id: "uA", at: 1, role: "user", kind: "text", text: "message A" } as Message;
    const note = { id: "n1", at: 2, role: "bot", kind: "activity", memoryNote: "resend", resendOf: { messageId: "uA", threadId: "thread-1", botId: "bot-1" }, tool: { name: "line", ok: true } } as Message;
    mount(h(ChatResendNote, { messages: [A, note], note, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh", dispatch, claim: claimResendFor("thread-1", "n1") }));
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid="resend-note-send-again"]')!;
    act(() => { button().click(); });
    await until(() => !button().disabled);
    expect(posts).toEqual(["/api/threads/thread-1/messages/n1/resend-used"]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(button().disabled).toBe(false);
    expect(document.querySelector('[data-testid="resend-note-failed"]')?.textContent).toBeTruthy();
    fail = false;
    act(() => { button().click(); });
    await until(() => dispatch.mock.calls.length > 0);
    expect(posts).toHaveLength(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="resend-note-failed"]')).toBeNull();
  });

  it("(a2) Send again: when the lost answer had won the claim, the next press is refused and the row says nothing was sent and where to send it", async () => {
    let first = true;
    stubFetch(() => { if (first) { first = false; return Response.json({ error: "server error" }, { status: 400 }); } return Response.json({ claimed: false }); });
    const dispatch = vi.fn();
    const A = { id: "uA", at: 1, role: "user", kind: "text", text: "message A" } as Message;
    const note = { id: "n1", at: 2, role: "bot", kind: "activity", memoryNote: "resend", resendOf: { messageId: "uA", threadId: "thread-1", botId: "bot-1" }, tool: { name: "line", ok: true } } as Message;
    mount(h(ChatResendNote, { messages: [A, note], note, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh", dispatch, claim: claimResendFor("thread-1", "n1") }));
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid="resend-note-send-again"]')!;
    act(() => { button().click(); });
    await until(() => !button().disabled);
    act(() => { button().click(); });
    await until(() => Boolean(document.querySelector('[data-testid="resend-note-used"]')));
    expect(posts).toHaveLength(2);
    expect(dispatch).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="resend-note-used"]')?.textContent ?? "").toContain("send the message again from the message box");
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

  it("(a3) Send again: a lost answer followed by the row's live update (resendUsed) says nothing was sent and where to send it, never Try again on a dead button", async () => {
    stubFetch(() => Response.json({ error: "server error" }, { status: 400 }));
    const dispatch = vi.fn();
    const A = { id: "uA", at: 1, role: "user", kind: "text", text: "message A" } as Message;
    const note = { id: "n1", at: 2, role: "bot", kind: "activity", memoryNote: "resend", resendOf: { messageId: "uA", threadId: "thread-1", botId: "bot-1" }, tool: { name: "line", ok: true } } as Message;
    let patch!: (used: boolean) => void;
    function Live() {
      const [used, setUsed] = useState(false); patch = setUsed;
      return h(ChatResendNote, { messages: [A, note], note: { ...note, resendUsed: used } as Message, botId: "bot-1", threadId: "thread-1", mintSendId: () => "fresh", dispatch, claim: claimResendFor("thread-1", "n1") });
    }
    mount(h(Live));
    const button = () => document.querySelector<HTMLButtonElement>('[data-testid="resend-note-send-again"]')!;
    act(() => { button().click(); });
    await until(() => !button().disabled);
    act(() => { patch(true); });
    await settle();
    expect(button().disabled).toBe(true);
    expect(document.querySelector('[data-testid="resend-note-used"]')?.textContent ?? "").toContain("send the message again from the message box");
    expect(document.querySelector('[data-testid="resend-note-failed"]')).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
