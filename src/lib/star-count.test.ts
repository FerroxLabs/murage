// The live star count: the public GitHub API, no token, cached one day; any failure is null so the line is hidden, never guessed.
import { describe, expect, it, vi } from "vitest";
import { STAR_COUNT_STORE_NAME, STAR_COUNT_TTL_MS, STAR_COUNT_URL, fetchStarCount, readCachedStarCount, resetStarCountForTests, starCountOnce } from "./star-count";

const NOW = Date.UTC(2026, 11, 1, 12);

function memoryStorage() {
  const map = new Map<string, string>();
  return { map, getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); } };
}
const answer = (body: unknown, ok = true) => vi.fn(async () => ({ ok, json: async () => body }));

describe("star count", () => {
  it("reads stargazers_count from the public repo API without a token or cookies, and caches it", async () => {
    const storage = memoryStorage();
    const fetchImpl = answer({ stargazers_count: 1234 });
    await expect(fetchStarCount(NOW, fetchImpl, storage)).resolves.toBe(1234);
    const calls = fetchImpl.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe(STAR_COUNT_URL);
    expect(STAR_COUNT_URL).toBe("https://api.github.com/repos/FerroxLabs/murage");
    expect(JSON.stringify(calls[0][1].headers ?? {})).not.toMatch(/authorization|token/i);
    expect(calls[0][1].credentials).toBe("omit");
    expect(JSON.parse(storage.map.get(STAR_COUNT_STORE_NAME) ?? "{}")).toEqual({ count: 1234, at: NOW });
  });

  it("uses the cache for one day, then asks again", async () => {
    const storage = memoryStorage();
    storage.setItem(STAR_COUNT_STORE_NAME, JSON.stringify({ count: 900, at: NOW }));
    const fetchImpl = answer({ stargazers_count: 1000 });
    await expect(fetchStarCount(NOW + STAR_COUNT_TTL_MS - 1, fetchImpl, storage)).resolves.toBe(900);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(fetchStarCount(NOW + STAR_COUNT_TTL_MS, fetchImpl, storage)).resolves.toBe(1000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the network fails", vi.fn(async () => { throw new TypeError("offline"); })],
    ["GitHub refuses (rate limit)", answer({ message: "API rate limit exceeded" }, false)],
    ["the answer has no count", answer({ full_name: "FerroxLabs/murage" })],
    ["the count is not a whole number", answer({ stargazers_count: "1.2k" })],
  ])("is null when %s, and an old cache is not used instead", async (_label, fetchImpl) => {
    const storage = memoryStorage();
    storage.setItem(STAR_COUNT_STORE_NAME, JSON.stringify({ count: 500, at: NOW - STAR_COUNT_TTL_MS - 1 }));
    const count = await fetchStarCount(NOW, fetchImpl, storage);
    expect(count).toBeNull();
  });

  it("is null with no fetch at all, and a damaged or future-dated cache reads as missing", async () => {
    vi.stubGlobal("fetch", undefined); // (an argument left out means the window's own fetch: the window has none here)
    try { expect(await fetchStarCount(NOW, undefined, memoryStorage())).toBeNull(); } finally { vi.unstubAllGlobals(); }
    for (const raw of ["x", "null", '{"count":-1,"at":0}', JSON.stringify({ count: 5, at: NOW + 60_000 })]) {
      const storage = memoryStorage();
      storage.setItem(STAR_COUNT_STORE_NAME, raw);
      expect(readCachedStarCount(NOW, storage)).toBeNull();
    }
  });

  it("the window's shared read is not kept past a day, and a failure is tried again after an hour", async () => {
    resetStarCountForTests();
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } });
    let stars = 10;
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ stargazers_count: stars }) }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await starCountOnce(NOW)).toBe(10);
    stars = 20;
    expect(await starCountOnce(NOW + STAR_COUNT_TTL_MS - 1)).toBe(10);
    const later = await starCountOnce(NOW + STAR_COUNT_TTL_MS);
    expect(later).toBe(20);
    fetchMock.mockImplementation(async () => { throw new TypeError("offline"); });
    resetStarCountForTests();
    store.clear();
    expect(await starCountOnce(NOW)).toBeNull();
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => ({ stargazers_count: 30 }) }));
    expect(await starCountOnce(NOW + 60_000)).toBeNull();
    const retried = await starCountOnce(NOW + 60 * 60 * 1000);
    expect(retried).toBe(30);
    vi.unstubAllGlobals();
    resetStarCountForTests();
  });
});
