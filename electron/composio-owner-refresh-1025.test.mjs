// Owners: composio-429-e owns hold persistence; q1025-poll-ladder owns the owner-Refresh bypass.
// The owner's own Refresh goes past a hold left by a plain fault (5xx, no Retry-After) and past nothing else:
// a hold restored from an older build (no marker), an unreadable store's fallback hold and any Retry-After hold stay held.
import { afterEach, describe, it, expect, vi } from "vitest";
import { createComposioLifecycle } from "./composio-lifecycle.mjs";
import { fluxKeyFingerprint, brokerTokenFingerprint } from "./flux-composio-token.mjs";

const origin = "https://broker.example.test";
const start = 1_800_000_000_000;
const credentials = {
  fluxApiKey: "sk-flux-fixture-owner", fluxComposioBrokerToken: "a".repeat(64),
  fluxComposioBrokerTokenKeyFingerprint: fluxKeyFingerprint("sk-flux-fixture-owner"),
  fluxComposioBrokerTokenExpiresAt: new Date(start + 30 * 86400_000).toISOString(),
  composioBrokerToken: "b".repeat(64), composioInstallationId: "fixture-installation",
};
const live = [];
afterEach(() => { for (const f of live.splice(0)) f.dispose(); vi.unstubAllGlobals(); });

function boot({ store, status, retryAfter }) {
  const hits = [];
  const transport = async (url) => {
    hits.push(new URL(url).pathname);
    return hits.length === 1 && status
      ? new Response("{}", { status, headers: retryAfter ? { "retry-after": retryAfter } : {} })
      : Response.json({ services: {} });
  };
  vi.stubGlobal("fetch", transport);
  const authority = createComposioLifecycle({
    getConfiguration: () => ({ fluxBrokerUrl: origin, legacyBrokerUrl: "https://legacy.example.test", prepareLegacy: false }),
    getCredentials: () => credentials, saveCredentials: async () => true,
    transport, store, now: () => start, monotonic: () => start, random: () => 1, isOnline: () => true,
    setTimer: () => 1, clearTimer: () => {},
  });
  live.push(authority);
  const inventory = (ownerClicked) => authority.request({ operation: "broker", url: `${origin}/v1/connectors/connected`,
    tokenFingerprint: brokerTokenFingerprint(credentials.fluxComposioBrokerToken), ...(ownerClicked ? { ownerClicked: true } : {}) });
  return { hits, inventory };
}
const memoryStore = (seed = []) => { let rows = seed; return { load: () => rows, save: v => { rows = structuredClone(v); }, rows: () => rows }; };

describe("q1025 owner Refresh vs persisted holds", () => {
  it("fault hold (503, no Retry-After): the owner's Refresh goes through, an ordinary read stays held, and it survives a restart", async () => {
    const store = memoryStore();
    const a = boot({ store, status: 503 });
    expect((await a.inventory(false)).attempted).toBe(true);
    expect(await a.inventory(false)).toMatchObject({ outcome: "held", attempted: false });
    const b = boot({ store });
    expect(await b.inventory(false)).toMatchObject({ outcome: "held", attempted: false });
    const click = await b.inventory(true);
    expect(click.attempted).toBe(true);
    expect(b.hits).toHaveLength(1);
  });
  it("Retry-After hold (503 + Retry-After) restored after a restart: the owner's Refresh stays held", async () => {
    const store = memoryStore();
    const a = boot({ store, status: 503, retryAfter: "120" });
    await a.inventory(false);
    const b = boot({ store });
    expect(await b.inventory(true)).toMatchObject({ outcome: "held", attempted: false, status: 503 });
    expect(b.hits).toHaveLength(0);
  });
  it("429 hold: the owner's Refresh stays held", async () => {
    const a = boot({ store: memoryStore(), status: 429 });
    await a.inventory(false);
    expect(await a.inventory(true)).toMatchObject({ outcome: "held", attempted: false, status: 429 });
    expect(a.hits).toHaveLength(1);
  });
  it("hold persisted by an older build (503, no marker of any kind): the owner's Refresh stays held after the upgrade", async () => {
    const store = memoryStore();
    const a = boot({ store, status: 503 });
    await a.inventory(false);
    const legacy = store.rows().map(({ retryAfter, ownerBypass, ...row }) => row);
    expect(legacy.length).toBeGreaterThan(0);
    const b = boot({ store: memoryStore(legacy) });
    expect(await b.inventory(true)).toMatchObject({ outcome: "held", attempted: false, status: 503 });
    expect(b.hits).toHaveLength(0);
  });
  it("unreadable store: the 5-minute fallback hold is not bypassed by the owner's Refresh", async () => {
    const b = boot({ store: { load: () => { throw new Error("unreadable fixture"); }, save: () => {} } });
    expect(await b.inventory(true)).toMatchObject({ outcome: "held", attempted: false, status: 503 });
    expect(b.hits).toHaveLength(0);
  });
  it("a late plain 503 overlapping a live Retry-After hold does not make that hold bypassable", async () => {
    const replies = [];
    let asked = 0;
    const transport = () => ++asked > 2 ? Promise.resolve(Response.json({ services: {} })) : new Promise(resolve => { replies.push(resolve); });
    vi.stubGlobal("fetch", transport);
    const authority = createComposioLifecycle({
      getConfiguration: () => ({ fluxBrokerUrl: origin, legacyBrokerUrl: "https://legacy.example.test", prepareLegacy: false }),
      getCredentials: () => credentials, saveCredentials: async () => true,
      transport, store: memoryStore(), now: () => start, monotonic: () => start, random: () => 1, isOnline: () => true,
      setTimer: () => 1, clearTimer: () => {},
    });
    live.push(authority);
    const ask = (ownerClicked) => authority.request({ operation: "broker", url: `${origin}/v1/connectors/connected`,
      tokenFingerprint: brokerTokenFingerprint(credentials.fluxComposioBrokerToken), ...(ownerClicked ? { ownerClicked: true } : {}) });
    const first = ask(false), second = ask(false);
    for (let i = 0; i < 20 && replies.length < 2; i++) await new Promise(r => setTimeout(r, 5));
    expect(replies).toHaveLength(2);
    replies[0](new Response("{}", { status: 503, headers: { "retry-after": "120" } })); await first;
    replies[1](new Response("{}", { status: 503 })); await second;
    expect(await ask(true)).toMatchObject({ outcome: "held", attempted: false, status: 503 });
    expect(asked).toBe(2);
  });
});
