import { afterAll, beforeAll, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
let fixture: VerificationServer, headers: Record<string, string>;
const token = "a".repeat(64);
async function api(method: string, path: string, body?: unknown, privateRoute = false) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, ...(privateRoute ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const file=join(process.env.MURAGE_DATA_DIR,'config.json');
    const config=JSON.parse(readFileSync(file,'utf8'));
    config.flux={apiKey:'sk-flux-FAKE_FILE'};
    config.modelProviders={bank:JSON.stringify([
      {id:'old-flux',preset:'flux',label:'Old account',enabled:true,key:'sk-flux-FAKE_NAMED',revision:'original'},
      {id:'disabled-flux',preset:'flux',label:'Disabled account',enabled:false,key:'sk-flux-FAKE_NAMED',revision:'disabled'},
      {id:'other-provider',preset:'mistral',label:'Other',enabled:false,key:'FAKE_OTHER_ONLY',revision:'other'}
    ])};
    writeFileSync(file,JSON.stringify(config));
    process.env.FLUX_API_KEY='sk-flux-FAKE_ENV';
    process.env.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN='${token}';
    const originalFetch=globalThis.fetch;
    globalThis.fetch=(input,init)=>{
      const url=String(input);
      const auth=init?.headers?.authorization;
      const noMonthly = auth === 'Bearer sk-flux-FAKE_NO_MONTHLY';
      if(url==='https://api.fluxrouter.ai/key/info') {
        // prod-00000000/14-402 documents the free key's native-budget sentinel.
        return Promise.resolve(Response.json({info:{max_budget:noMonthly ? 1e9 : 90,spend:1}}));
      }
      if(url==='https://api.fluxrouter.ai/v1/key/limits') {
        return Promise.resolve(Response.json({
          key_monthly_budget_usd:noMonthly ? null : 40,
          spent_usd_this_month:auth === 'Bearer sk-flux-FAKE_NO_SPEND' ? undefined : 7.25,
          spend_basis:auth === 'Bearer sk-flux-FAKE_ESTIMATE' ? 'estimate' : 'customer_billed_sale',
          as_of:new Date(Date.now() - (auth === 'Bearer sk-flux-FAKE_OLD' ? 120_000 : 0)).toISOString(),
          resets_at:new Date(Date.now() + (auth === 'Bearer sk-flux-FAKE_RESET' ? -1_000 : 3600_000)).toISOString()
        }));
      }
      if(url==='https://api.fluxrouter.ai/v1/models'){
        // Flux Router answering, and saying no to this key.
        if(auth==='Bearer sk-flux-FAKE_REFUSED')return Promise.resolve(new Response('{"error":"invalid api key"}',{status:401}));
        if(auth==='Bearer sk-flux-FAKE_REFUSED_AT_FIRST_RUN')return Promise.resolve(new Response('{}',{status:401}));
        if(auth==='Bearer sk-flux-FAKE_UNASKED_AT_FIRST_RUN')return Promise.reject(new TypeError('fetch failed'));
        // Nothing answering at all. A good key on a machine with no way out.
        if(auth==='Bearer sk-flux-FAKE_UNREACHABLE')return Promise.reject(new TypeError('fetch failed'));
        if(auth!=='Bearer '+process.env.FLUX_API_KEY)throw Error('Wrong fixture credential');
        return Promise.resolve(new Response(JSON.stringify({data:[{id:'flux-fast'},{id:'flux-standard'}]})));
      }
      if(url.startsWith('https://'))throw Error('External network blocked in Flux fixture');
      return originalFetch(input,init);
    };
  ` });
  const proof = await api("GET", "/api/desktop-secret"); headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 30_000);
afterAll(async () => { await fixture?.close(); });
it("selects conflicting keys explicitly, preserves aliases, tests catalog and disconnects across actual HTTP routes", async () => {
  const initial = await api("GET", "/api/flux-connection");
  expect(initial.status).toBe(200); expect(initial.body.conflict).toBe(true); expect(initial.body.choices).toHaveLength(4); expect(JSON.stringify(initial.body)).not.toContain("FAKE_");
  expect((await api("POST", "/api/flux-connection/replace", { phase: "begin" })).status).toBe(404);
  expect((await api("POST", "/api/flux-connection/mutate", { action: "replace", revision: initial.body.revision, key: "sk-flux-FAKE_NEXT" })).status).toBe(409);
  const selected = await api("POST", "/api/flux-connection/mutate", { action: "select", revision: initial.body.revision, connectionId: "old-flux" });
  expect(selected.status).toBe(200); expect(selected.body.conflict).toBe(false);
  const limit = await api("GET", "/api/flux-connection?limit=1");
  expect.soft(limit.body.reading).toMatchObject({ state: "ok", maxBudget: 40, spend: 7.25, validUntil: expect.any(Number) });
  expect(JSON.stringify(limit.body)).not.toContain("FAKE");
  expect((await api("GET", "/api/flux-connection")).body.reading).toBeUndefined();
  const listed = await api("GET", "/api/provider-connections");
  expect(listed.body.connections.filter((row: any) => row.preset === "flux").map((row: any) => row.id)).toEqual(["legacy-flux"]);
  // The old ids are no rows of their own any more, but bots still hold them: the server says whose account they are, never a key.
  const named = (await api("GET", "/api/config")).body.modelConnections;
  expect(named.filter((row: any) => row.preset === "flux").map(({ id, alias }: any) => [id, alias === true])).toEqual([["legacy-flux", false], ["old-flux", true], ["disabled-flux", true]]);
  expect(JSON.stringify(named)).not.toContain("FAKE");
  const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8"));
  expect(saved.flux.apiKey).toBe("sk-flux-FAKE_NAMED"); expect(saved.flux.connectionAliases.map((row: any) => [row.id, row.enabled])).toEqual([["old-flux", true], ["disabled-flux", false]]);
  expect(JSON.stringify(saved.flux.connectionAliases)).not.toContain("FAKE"); expect(JSON.parse(saved.modelProviders.bank).map((row: any) => row.id)).toEqual(["other-provider"]);
  expect((await api("POST", "/api/flux-connection/test", {})).body).toEqual({ modelCount: 2 });
  const aliasCatalog = await api("GET", "/api/provider-connections/old-flux/catalog"); expect(aliasCatalog.body.models[0].connectionId).toBe("old-flux");
  expect((await api("POST", "/api/provider-connections/disabled-flux/refresh", {})).status).toBe(409);
  expect((await api("PUT", "/api/config", { flux: { apiKey: "sk-flux-FAKE_BYPASS" } })).status).toBe(409);
  expect((await api("POST", "/api/provider-connections/mutate", { action: "create", preset: "flux", key: "sk-flux-FAKE_BYPASS" })).status).toBe(409);
  const reserved = await api("POST", "/api/flux-connection/replace", { phase: "begin", input: { action: "replace", revision: selected.body.revision, key: "sk-flux-FAKE_REPLACE" } }, true);
  expect(reserved.status).toBe(200);
  expect((await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: selected.body.revision })).status).toBe(409);
  const committed = await api("POST", "/api/flux-connection/replace", { phase: "commit", lease: reserved.body.lease }, true); expect(committed.status).toBe(200);
  expect((await api("POST", "/api/flux-connection/replace", { phase: "rollback", lease: reserved.body.lease }, true)).status).toBe(200);
  expect((await api("POST", "/api/flux-connection/replace", { phase: "finish", lease: reserved.body.lease }, true)).status).toBe(200);
  const restored = await api("GET", "/api/flux-connection"); expect(restored.body.revision).toBe(selected.body.revision);
  const disconnected = await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: restored.body.revision }); expect(disconnected.status).toBe(200); expect(disconnected.body.configured).toBe(false);
  expect((await api("GET", "/api/provider-connections/old-flux/catalog")).status).toBe(404);
  expect((await api("POST", "/api/flux-connection/test", {})).status).toBe(409);
}, 30_000);

it.each([
  ["NO_MONTHLY", { state: "ok", maxBudget: null, spend: null }],
  ["NO_SPEND", { state: "unknown" }],
  ["ESTIMATE", { state: "unknown" }],
  ["OLD", { state: "old" }],
  ["RESET", { state: "old" }],
] as const)("withholds a monthly amount for %s", async (scenario, expected) => {
  const initial = await api("GET", "/api/flux-connection");
  const saved = await api("POST", "/api/flux-connection/mutate", { action: "connect", revision: initial.body.revision, key: `sk-flux-FAKE_${scenario}` });
  expect(saved.status).toBe(200);
  const limit = await api("GET", "/api/flux-connection?limit=1");
  expect(limit.status).toBe(200);
  expect.soft(limit.body.reading).toMatchObject(expected);
  expect.soft(limit.body.reading.maxBudget ?? null).toBeNull();
  expect.soft(limit.body.reading.spend ?? null).toBeNull();
  expect((await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: saved.body.revision })).status).toBe(200);
});

/**
 * A KEY FLUX ROUTER REFUSED AND A KEY NOBODY COULD ASK ABOUT ARE NOT THE SAME
 * THING, AND THIS ROUTE HAS TO SAY WHICH.
 *
 * The first run now saves a key and immediately proves it here before the
 * Chief confirms anything (src/lib/flux-key-paste.ts). It can only do that if
 * the answer carries the catalogue's error CODE: a sentence cannot be parsed,
 * and treating every failure as a refusal would tell somebody offline that
 * their perfectly good key is wrong.
 */
it("says whether a failed test was the key or the trip, and never echoes either key", async () => {
  const start = await api("GET", "/api/flux-connection");
  const refusedSave = await api("POST", "/api/flux-connection/mutate", { action: start.body.configured ? "replace" : "connect", revision: start.body.revision, key: "sk-flux-FAKE_REFUSED" });
  expect(refusedSave.status).toBe(200);
  const refused = await api("POST", "/api/flux-connection/test", {});
  expect(refused.status).toBe(200);
  expect(refused.body.code).toBe("unauthorized");
  expect(refused.body.modelCount).toBe(0);
  expect(JSON.stringify(refused.body)).not.toContain("FAKE");

  const offlineSave = await api("POST", "/api/flux-connection/mutate", { action: "replace", revision: refusedSave.body.revision, key: "sk-flux-FAKE_UNREACHABLE" });
  expect(offlineSave.status).toBe(200);
  const offline = await api("POST", "/api/flux-connection/test", {});
  expect(offline.status).toBe(200);
  expect(offline.body.code).toBe("offline");
  expect(offline.body.code).not.toBe("unauthorized");
  expect(JSON.stringify(offline.body)).not.toContain("FAKE");
}, 30_000);

it("answers the desktop, and nobody else, whether a key made now would be kept", async () => {
  const saved = await api("GET", "/api/flux-connection");
  const empty = await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: saved.body.revision });
  const ready = await api("POST", "/api/flux-connection/mutate", { action: "connect", revision: empty.body.revision, key: "sk-flux-FAKE_READY" });
  expect(ready.status).toBe(200);
  expect((await api("POST", "/api/flux-connection/replace", { phase: "check", action: "replace" })).status).toBe(404);
  expect(await api("POST", "/api/flux-connection/replace", { phase: "check", action: "replace" }, true)).toEqual({ status: 200, body: { revision: ready.body.revision, flux: expect.stringMatching(/^[a-f0-9]{64}$/) } });
  expect((await api("POST", "/api/flux-connection/replace", { phase: "check", action: "connect" }, true)).status).toBe(409);
  // It held nothing and changed nothing.
  expect((await api("GET", "/api/flux-connection")).body.revision).toBe(ready.body.revision);
  expect((await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: ready.body.revision })).status).toBe(200);
}, 30_000);

/** The first run keeps "Try again" on screen for as long as the step is open, so this route is what takes it away. */
it("a key Flux refuses never finishes the first run's Flux step, and neither does one still being saved", async () => {
  const done = async () => (await api("GET", "/api/setup")).body.steps.find((step: any) => step.id === "flux").status === "done";
  const save = async (action: string, revision: string, key: string) => {
    const { lease } = (await api("POST", "/api/flux-connection/replace", { phase: "begin", input: { action, revision, key } }, true)).body;
    const saved = await api("POST", "/api/flux-connection/replace", { phase: "commit", lease }, true); expect(saved.status).toBe(200);
    const meanwhile = await done();
    expect((await api("POST", "/api/flux-connection/replace", { phase: "finish", lease }, true)).status).toBe(200);
    return { revision: saved.body.revision as string, meanwhile };
  };
  expect(await done()).toBe(false);
  const refused = await save("connect", (await api("GET", "/api/flux-connection")).body.revision, "sk-flux-FAKE_REFUSED_AT_FIRST_RUN");
  expect(refused.meanwhile).toBe(false);
  expect((await api("POST", "/api/flux-connection/test", {})).body.code).toBe("unauthorized");
  expect(await done()).toBe(false);
  // Flux could not be asked about the next one: it counts once it is saved, as before, and not while it is being saved.
  const unasked = await save("replace", refused.revision, "sk-flux-FAKE_UNASKED_AT_FIRST_RUN");
  expect(unasked.meanwhile).toBe(false);
  expect(await done()).toBe(true);
  // A step already finished is not taken back by a later key.
  await save("replace", unasked.revision, "sk-flux-FAKE_REFUSED_AT_FIRST_RUN");
  expect(await done()).toBe(true);
}, 30_000);
