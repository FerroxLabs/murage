// F2 S1 W3: Continue in a new chat keeps one nonce per source chat and bot across retries until a valid answer, and never sends twice at once.
import { beforeEach, expect, it, vi } from "vitest";

const calls: Array<{ path: string; nonce: string }> = [];
let next: Array<() => Promise<unknown>> = [];
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: (path: string, init: { body: string }) => { calls.push({ path, nonce: JSON.parse(init.body).nonce }); return next.shift()!(); },
}));

const { continueInNewChat } = await import("./TaskPicker");
const bot = { id: "bot-a" } as Parameters<typeof continueInNewChat>[0];

beforeEach(() => { calls.length = 0; next = []; });

it("retries a lost response with the same nonce, then starts fresh after a valid answer", async () => {
  const dispatch = vi.fn();
  next = [() => Promise.reject(new Error("network")), () => Promise.resolve({ threadId: "t-new" }), () => Promise.resolve({ threadId: "t-new2" })];
  await continueInNewChat(bot, "t-src", dispatch);
  await continueInNewChat(bot, "t-src", dispatch);
  expect(calls[1]!.nonce).toBe(calls[0]!.nonce);
  expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "bot-a", threadId: "t-new" });
  await continueInNewChat(bot, "t-src", dispatch);
  expect(calls[2]!.nonce).not.toBe(calls[0]!.nonce);
});

it("sends one request for two clicks made while the first is in flight", async () => {
  let release!: (value: unknown) => void;
  next = [() => new Promise(resolve => { release = resolve; })];
  const first = continueInNewChat(bot, "t-other", vi.fn());
  await continueInNewChat(bot, "t-other", vi.fn());
  expect(calls).toHaveLength(1);
  release({ threadId: "t-made" });
  await first;
});
