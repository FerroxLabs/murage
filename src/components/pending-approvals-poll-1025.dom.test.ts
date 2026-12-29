// @vitest-environment jsdom
// q1025 S6 (SIMPLIFY row 23): the approvals list never slows because the server's disk meter is busy. The push frame
// (`inbox.changed`, carrying pollScale 8) re-reads at once, and the safety-net poll stays at FALLBACK_POLL_MS.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emitInboxChanged, FALLBACK_POLL_MS } from "@/lib/inbox-changed";
import { usePendingApprovals } from "./usePendingApprovals";

const mocks = vi.hoisted(() => ({ owed: 1, reads: 0 }));
vi.mock("@/state/store", () => ({
  useStoreIfAny: () => undefined,
  api: vi.fn(async (path: string) => {
    if (!path.startsWith("/api/inbox")) return {};
    mocks.reads++;
    return { items: [], total: 0, page: 0, pageSize: 1, unread: 0, approvals: mocks.owed, questions: 0, connections: 0, decisions: mocks.owed };
  }),
}));

let root: Root, host: HTMLDivElement;
function Badge() { return createElement("span", { "data-testid": "badge" }, String(usePendingApprovals(true, true).decisions ?? "?")); }
const badge = () => document.querySelector("[data-testid=badge]")!.textContent;
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  mocks.owed = 1; mocks.reads = 0;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("S6-W2: with a busy io meter (pollScale 8) the push frame updates the list at once and the fallback poll stays at 60 s", async () => {
  const emit = emitInboxChanged as (scale?: number) => void;
  emit(8); // the server's frame already said its meter is busy when the list mounts
  await act(async () => root.render(createElement(Badge)));
  await tick(50);
  expect(badge()).toBe("1");
  const first = mocks.reads;

  // the server says its meter is busy and an approval changed: the frame is the update
  mocks.owed = 2;
  await act(async () => { emit(8); });
  await tick(50);
  expect(badge()).toBe("2");

  // a missed frame is caught by the safety net on its own pace, not eight times slower
  mocks.owed = 3;
  const before = mocks.reads;
  await tick(FALLBACK_POLL_MS + 1_000);
  expect(mocks.reads).toBeGreaterThan(before); // base: the poll waited FALLBACK_POLL_MS x 8
  expect(badge()).toBe("3");
  expect(first).toBeGreaterThan(0);
});
