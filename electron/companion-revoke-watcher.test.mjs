import { describe, expect, it, vi } from "vitest";
import { createRevokeRetryWatcher } from "./companion-revoke-watcher.mjs";

describe("MAIN imgA M6: the owed sign-out reconnect watcher", () => {
  it("coalesces concurrent wakes into one attempt, keeps one follow-up, and stops once nothing is owed", async () => {
    let owed = true;
    let release;
    const retry = vi.fn(() => new Promise((resolve) => { release = () => { owed = retry.mock.calls.length < 2; resolve(); }; }));
    const watcher = createRevokeRetryWatcher({ pending: () => owed, isOnline: () => true, retry, setTimer: () => null });
    const first = watcher.wake();
    const second = watcher.wake();
    const third = watcher.wake();
    expect(retry).toHaveBeenCalledOnce();
    release();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledTimes(2));
    release();
    await Promise.all([first, second, third]);
    expect(retry).toHaveBeenCalledTimes(2);
    await expect(watcher.wake()).resolves.toBe(false);
  });

  it("never retries offline, retries on the bounded interval for a missed transition, and survives a failed attempt", async () => {
    let online = false;
    let tick;
    const retry = vi.fn(async () => { throw new Error("still unreachable"); });
    const watcher = createRevokeRetryWatcher({ pending: () => true, isOnline: () => online, retry, setTimer: (fn, ms) => { expect(ms).toBe(60_000); tick = fn; return 1; }, clearTimer: vi.fn() });
    await expect(watcher.start()).resolves.toBe(false);
    tick();
    expect(retry).not.toHaveBeenCalled();
    online = true;
    tick();
    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    await expect(watcher.wake()).resolves.toBe(true);
    expect(retry).toHaveBeenCalledTimes(2);
    watcher.stop();
  });
});
