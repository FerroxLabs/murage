// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import App from "@/App";
import { TERMS_VERSION } from "@/lib/terms";

it.each([
  { phase: "when the retry starts", elapsed: 0 },
  { phase: "one minute into the retry", elapsed: 60_000 },
])("shows the cut notice on the cold phone spinner $phase", async ({ phase, elapsed }) => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let answerRetry: ((response: Response) => void) | undefined;
  const sidebarRead = vi.fn((signal?: AbortSignal | null) => new Promise<Response>((resolve, reject) => {
    if (signal) {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    } else {
      answerRetry = resolve;
    }
  }));
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    switch (path) {
      case "/api/desktop-secret":
        return Response.json({}, { status: 404 });
      case "/api/terms":
        return Response.json({ accepted: true, version: TERMS_VERSION });
      case "/api/config":
        return Response.json({ surface: "remote", computer: false, composio: { configured: false } });
      case "/api/instances":
        return Response.json({ instances: [] });
      case "/api/routines":
        return Response.json({ routines: [], runs: [] });
      case "/api/webhooks":
        return Response.json({ webhooks: [] });
      case "/api/bots?view=sidebar":
        return sidebarRead(init?.signal);
      default:
        return Response.json({});
    }
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const sentence = "Couldn't reach Murage over this connection. Try again in a moment.";
  const statuses = () => Array.from(host.querySelectorAll('main [role="status"]'), (line) => line.textContent);
  try {
    await act(async () => root.render(createElement(App)));
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(host.querySelector("main")?.textContent).toContain("Reconnecting to Murage…");
    expect(host.querySelector("main")?.textContent).toContain("once your computer is awake and online");
    expect(sidebarRead).toHaveBeenCalledTimes(1);
    expect(statuses()).not.toContain(sentence);

    await act(async () => vi.advanceTimersByTimeAsync(55_000));
    const callsAtCut = sidebarRead.mock.calls.length;
    if (elapsed) await act(async () => vi.advanceTimersByTimeAsync(elapsed));
    expect(host.querySelector("main")?.textContent).toContain("Reconnecting to Murage…");
    expect(statuses().filter((text) => text === sentence), phase).toHaveLength(1);
    expect(callsAtCut).toBe(2);
    expect(sidebarRead).toHaveBeenCalledTimes(2);

    await act(async () => answerRetry!(Response.json({}, { status: 503 })));
    await act(async () => vi.advanceTimersByTimeAsync(6_001));
    expect(statuses()).not.toContain(sentence);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
