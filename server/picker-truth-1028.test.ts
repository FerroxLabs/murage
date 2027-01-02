// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What Murage keeps of a local model server the owner added, and what it may say of it (1.0.28): the real /api/local-models route over
// fake servers on this machine, and the engines' own settings writers.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalServerView } from "../shared/local-models.ts";
import { ensureDroidInjectModel } from "./drivers/acp/droid.ts";
import { ensureGrokInjectSlug } from "./drivers/acp/grok.ts";
import { ensureKimiInjectAlias } from "./drivers/acp/kimi.ts";
import { ensureQwenInjectModel } from "./drivers/acp/qwen.ts";
import { ensureOpenCodeInjectModel } from "./drivers/acp/opencode-go.ts";
import { clearLocalContextCacheForTests, withPlacesNow } from "./drivers/local-inject.ts";
import { engineBilling, limitBackupAllowed, routineBackupBilling } from "./limit-backup.ts";
import { createLocalModelsRoute } from "./local-models.ts";
import { configureLocalServerStore, readLocalServers } from "./local-servers.ts";
import type { DelegatedRequest } from "./route-delegation.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const MODEL = "house-model", KEY = "fixture-saved-key";
const servers: Server[] = [];
let root: string, home: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "murage-picker-truth-")); home = join(root, "home");
  mkdirSync(home); configureLocalServerStore(join(root, "data")); clearLocalContextCacheForTests();
});
afterEach(async () => {
  configureLocalServerStore(null);
  await Promise.all(servers.splice(0).map((server) => { server.closeAllConnections(); return new Promise((done) => server.close(done)); }));
  await removeTempDir(root);
});
/** A llama.cpp that notes the keys it is sent; while `held`, it takes requests and does not answer. */
async function model() {
  const state = { keys: [] as (string | undefined)[], held: false, waiting: [] as (() => void)[], port: 0, at: "" };
  const server = createServer(async (req, res: ServerResponse) => {
    state.keys.push(req.headers.authorization);
    if (state.held) await new Promise<void>((go) => state.waiting.push(go));
    const answer = req.url === "/props" && req.headers.authorization !== "Bearer replacement" ? { total_slots: 1 } : req.url === "/v1/models" ? { data: [{ id: MODEL }] } : null;
    res.writeHead(answer ? 200 : 404, { "content-type": "application/json" }); res.end(JSON.stringify(answer ?? {}));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  state.port = (server.address() as AddressInfo).port; state.at = `http://127.0.0.1:${state.port}`;
  return state;
}
const env = () => ({ HOME: home, USERPROFILE: home });
const route = (changed?: () => void) => createLocalModelsRoute({ env, ...(changed ? { changed } : {}),
  // the model apps of the machine that runs the test are not asked
  fetchImpl: ((input: string, init?: RequestInit) => servers.some((server) => (server.address() as AddressInfo | null)?.port === Number(new URL(input).port)) ? fetch(input, init) : Promise.reject(new TypeError("refused"))) as typeof fetch });
const ask = async (handle: ReturnType<typeof route>, method: string, path: string, body?: unknown) => {
  const url = new URL(`http://app/api/local-models${path}`);
  return await handle({ method, path: url.pathname, url, desktop: true, readBody: async () => body } as unknown as DelegatedRequest) as { status: number; body: { server: LocalServerView; code?: string } };
};
const add = async (handle: ReturnType<typeof route>, address: string, more: object = {}) => {
  const answer = await ask(handle, "POST", "/servers", { address, kind: "llamacpp", name: "Workshop", ...more });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return answer.body.server;
};

describe("only what Murage wrote itself is taken out of an engine's settings", () => {
  it.each(["replace", "clear", "remove"])("Droid retires the shipped row on %s and selects the current key", async change => {
    const here = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    const path = join(home, ".factory", "settings.json"), pick = `${server.id}::${MODEL}`;
    ensureDroidInjectModel(pick, env());
    const rows = () => JSON.parse(readFileSync(path, "utf8")).customModels as { id: string; apiKey: string }[];
    const shipped = { ...rows()[0], id: `custom:murage-${server.id}-${MODEL}` };
    writeFileSync(path, JSON.stringify({ customModels: [shipped] }));
    await ask(handle, "PATCH", `/servers/${server.id}`, { name: "Studio" });
    const remove = change === "remove", apiKey = change === "clear" ? null : "replacement";
    expect((await ask(handle, remove ? "DELETE" : "PATCH", `/servers/${server.id}`, { address: server.address, apiKey })).status).toBe(200);
    const selected = remove ? undefined : ensureDroidInjectModel(pick, env());
    expect([rows().some(row => row.apiKey === KEY), rows().find(row => row.id === selected)?.apiKey]).toStrictEqual([false, remove ? undefined : apiKey ?? "local"]);
  });
  it("Grok keeps a repointed table through rotation and removal", async () => {
    const here = await model(), other = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    mkdirSync(join(home, ".grok"));
    const path = join(home, ".grok/config.toml"), pick = `${server.id}::${MODEL}`;
    ensureGrokInjectSlug(pick, env());
    const read = () => readFileSync(path, "utf8");
    const mine = read().replace(here.at, other.at).replace(KEY, "personal");
    writeFileSync(path, mine);
    ensureGrokInjectSlug(pick, env());
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: server.address, apiKey: "replacement" })).status).toBe(200);
    expect(read().trim()).toBe(mine.trim());
    ensureGrokInjectSlug(pick, env());
    expect((await ask(handle, "DELETE", `/servers/${server.id}`)).status).toBe(200);
    expect(read().trim()).toBe(mine.trim());
  });
  it.each(["Droid", "OpenCode"])("%s preserves a repointed entry without selecting it", async engine => {
    const here = await model(), other = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    const droid = engine === "Droid", write = droid ? ensureDroidInjectModel : ensureOpenCodeInjectModel;
    const turn = () => write(`${server.id}::${MODEL}`, env()), before = turn();
    const path = join(home, droid ? ".factory/settings.json" : ".config/opencode/opencode.json");
    const read = () => JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, readFileSync(path, "utf8").replace(here.at, other.at).replace(KEY, "personal"));
    const mine = read(), next = turn();
    expect(next).not.toBe(before);
    expect((await ask(handle, "DELETE", `/servers/${server.id}`)).status).toBe(200);
    expect(read()).toStrictEqual(mine);
  });
  it.each(["numbered copy", "edited key"])("OpenCode keeps the owner's %s", async edit => {
    const here = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    const path = join(home, ".config/opencode/opencode.json"), pick = `${server.id}::${MODEL}`;
    ensureOpenCodeInjectModel(pick, env());
    const read = () => JSON.parse(readFileSync(path, "utf8"));
    const config = read(), original = config.provider[server.id];
    const copy = edit === "numbered copy", id = copy ? `${server.id}-2` : server.id;
    const mine = { ...original, name: copy ? "Second" : original.name, options: { ...original.options, apiKey: "personal" } };
    config.provider[id] = mine;
    writeFileSync(path, JSON.stringify(config));
    if (copy) {
      expect((await ask(handle, "DELETE", `/servers/${server.id}`)).status).toBe(200);
      expect(read().provider).toStrictEqual({ [id]: mine });
    } else {
      const before = readFileSync(path, "utf8");
      for (const model of [MODEL, "second"]) {
        const turn = { ...env(), OPENCODE_CONFIG_CONTENT: "{}" };
        expect(ensureOpenCodeInjectModel(`${id}::${model}`, turn)).toBe(`${id}-2/${model}`);
        const chosen = JSON.parse(turn.OPENCODE_CONFIG_CONTENT).provider[`${id}-2`];
        expect(chosen.models[model]).toStrictEqual({ name: `${model} (${original.name})` });
        expect(chosen.options).toStrictEqual({ baseURL: server.address, apiKey: KEY });
        expect(read().provider[id]).toStrictEqual(mine);
        expect(readFileSync(path, "utf8")).toBe(before);
      }
    }
  });
  it("OpenCode uses a free provider for a turn when the original and a numbered copy belong to the owner", async () => {
    const here = await model(), other = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    const path = join(home, ".config/opencode/opencode.json"), pick = `${server.id}::${MODEL}`;
    ensureOpenCodeInjectModel(pick, env());
    const config = JSON.parse(readFileSync(path, "utf8")), original = config.provider[server.id];
    config.provider[`${server.id}-2`] = { ...original, options: { ...original.options, apiKey: "personal" } };
    original.options.baseURL = `${other.at}/v1`;
    writeFileSync(path, JSON.stringify(config));
    const turn = { ...env(), OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { [`${server.id}-3`]: {} } }) };
    const selected = ensureOpenCodeInjectModel(pick, turn).split("/")[0]!;
    expect(selected).toBe(`${server.id}-4`);
    const providers = JSON.parse(turn.OPENCODE_CONFIG_CONTENT).provider;
    expect(providers[selected].options).toStrictEqual({ baseURL: server.address, apiKey: KEY });
    expect(providers[`${server.id}-3`]).toStrictEqual({});
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(config));
    expect(() => ensureOpenCodeInjectModel(pick, { ...env(), OPENCODE_CONFIG_CONTENT: "{" })).toThrow();
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(config));
  });
  it("OpenCode in its own home never takes the previous key to a new address", async () => {
    const here = await model(), other = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    const dir = join(home, "other"), path = join(dir, "opencode.json");
    const environment = { ...env(), OPENCODE_CONFIG_DIR: dir, OPENCODE_CONFIG_CONTENT: "{}" };
    const turn = () => ensureOpenCodeInjectModel(`${server.id}::${MODEL}`, environment);
    turn();
    const before = readFileSync(path, "utf8");
    expect(JSON.parse(before).provider[server.id].options.apiKey).toBe(KEY);
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: `http://localhost:${other.port}` })).status).toBe(200);
    const selected = turn().split("/")[0]!, config = JSON.parse(environment.OPENCODE_CONFIG_CONTENT);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(selected).not.toBe(server.id);
    expect(environment.OPENCODE_CONFIG_CONTENT).not.toContain(KEY);
    expect(config.provider[selected].options).toStrictEqual({ baseURL: `http://localhost:${other.port}/v1`, apiKey: "local" });
  });
  it.each([
    ["droidAgent", ensureDroidInjectModel, ".factory/settings.json"],
    ["grokAgent", ensureGrokInjectSlug, ".grok/config.toml"],
    ["opencodeGo", ensureOpenCodeInjectModel, ".config/opencode/opencode.json"],
  ] as const)("%s cleans only its own configured home on rotation and deletion", async (driver, write, file) => {
    const here = await model(), other = join(root, "configured"), environment = { HOME: other, USERPROFILE: other };
    mkdirSync(join(other, ".grok"), { recursive: true });
    const handle = createLocalModelsRoute({ env, engines: () => [{ driver, environment }] });
    const server = await add(handle, here.at, { apiKey: KEY }), pick = `${server.id}::${MODEL}`;
    const read = () => readFileSync(join(other, file), "utf8");
    write(pick, environment);
    expect(read()).toContain(KEY);
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: server.address, apiKey: "replacement" })).status).toBe(200);
    expect(read()).not.toContain(KEY);
    write(pick, environment);
    expect(read()).toContain("replacement");
    expect((await ask(handle, "DELETE", `/servers/${server.id}`)).status).toBe(200);
    expect(read()).not.toContain("replacement");
  });
  it.each(["other", "generic-chat-completion-api"])("Droid preserves a previously adopted %s row on use and removal", async (provider) => {
    const here = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    const path = join(home, ".factory", "settings.json");
    const mine = { id: `custom:murage-${server.id}-${MODEL}`, model: MODEL, displayName: "Mine", provider, baseUrl: server.address, apiKey: "personal" };
    mkdirSync(join(home, ".factory"));
    writeFileSync(path, JSON.stringify({ customModels: [mine] }));
    const rows = () => JSON.parse(readFileSync(path, "utf8")).customModels;
    const selected = ensureDroidInjectModel(`${server.id}::${MODEL}`, env());
    expect(selected).not.toBe(mine.id);
    expect(rows()).toStrictEqual([mine, {
      id: selected, model: MODEL, displayName: `${MODEL} (${server.label})`, provider: "generic-chat-completion-api",
      baseUrl: server.address, apiKey: KEY,
    }]);
    expect((await ask(handle, "DELETE", `/servers/${server.id}`)).status).toBe(200);
    expect(rows()).toEqual([mine]);
  });
  it("a model and a key typed by hand survive an edit and a removal, also for the same model at the same address", async () => {
    const here = await model(), next = await model(), handle = route();
    const droid = join(home, ".factory", "settings.json"), grok = join(home, ".grok", "config.toml");
    const mine = [{ model: MODEL, displayName: "Mine", baseUrl: `${here.at}/v1`, apiKey: "typed-by-hand", provider: "generic-chat-completion-api" },
      { id: "custom:Mine-0", model: "another-model", baseUrl: `${here.at}/v1`, apiKey: "typed-by-hand", provider: "generic-chat-completion-api" }];
    const typed = `[model.mine]\nmodel = "another-model"\nbase_url = "${here.at}/v1"\napi_key = "typed-by-hand"\n`;
    mkdirSync(join(home, ".factory")); mkdirSync(join(home, ".grok"));
    writeFileSync(droid, JSON.stringify({ customModels: mine })); writeFileSync(grok, typed);
    const kept = () => (JSON.parse(readFileSync(droid, "utf8")).customModels as { id?: string }[]);
    const own = (row: { id?: string }) => row.id?.startsWith("custom:murage-") === true;
    const server = await add(handle, here.at), pick = `${server.id}::${MODEL}`;
    const turn = () => { ensureDroidInjectModel(pick, env()); ensureGrokInjectSlug(pick, env()); };
    turn();
    expect(kept().filter(own)).toHaveLength(1);
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: next.at })).status).toBe(200);
    expect(kept()).toEqual(mine);
    expect(readFileSync(grok, "utf8").trim()).toBe(typed.trim());
    turn();
    expect(kept().filter(own)).toHaveLength(1);
    expect((await ask(handle, "DELETE", `/servers/${server.id}`)).status).toBe(200);
    expect(kept()).toEqual(mine);
    expect(readFileSync(grok, "utf8").trim()).toBe(typed.trim());
  });
  it("Droid leaves a read-only settings file alone when an added server moves", async () => {
    const here = await model(), next = await model(), handle = route(), other = join(root, "other");
    const server = await add(handle, here.at), turn = () => ensureDroidInjectModel(`${server.id}::${MODEL}`, { HOME: other, USERPROFILE: other });
    turn();
    const path = join(other, ".factory", "settings.json"), before = readFileSync(path, "utf8");
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: next.at })).status).toBe(200);
    chmodSync(path, 0o444);
    try {
      expect(turn).toThrow(/^Murage may not write to .* and left it unchanged\./);
      expect(readFileSync(path, "utf8")).toBe(before);
    } finally { chmodSync(path, 0o600); }
  });
  it.each([
    ["Droid", ensureDroidInjectModel, ".factory/settings.json"], ["Kimi", ensureKimiInjectAlias, ".kimi-code/config.toml"], ["Qwen", ensureQwenInjectModel, ".qwen/settings.json"],
  ] as const)("%s in a home of its own: the row Murage wrote there goes to the new address with the next turn", async (_name, write, file) => {
    const here = await model(), next = await model(), handle = route(), other = join(root, "other");
    mkdirSync(join(other, file, ".."), { recursive: true });
    const server = await add(handle, here.at, { apiKey: KEY }), turn = () => write(`${server.id}::${MODEL}`, { HOME: other, USERPROFILE: other });
    turn();
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: `http://localhost:${next.port}` })).status).toBe(200);
    turn();
    const text = readFileSync(join(other, file), "utf8");
    expect(text).toContain(`http://localhost:${next.port}/v1`);
    expect(text).not.toContain(here.at);
    expect(text).not.toContain(KEY);
  });
});

describe("a server nobody named", () => {
  it("goes by its present address; a name somebody gave it stays", async () => {
    const here = await model(), next = await model(), handle = route();
    const server = await add(handle, here.at, { name: "" });
    expect(server.name).toBe(new URL(here.at).host);
    const moved = await ask(handle, "PATCH", `/servers/${server.id}`, { address: next.at });
    expect([moved.body.server.name, moved.body.server.label]).toEqual([new URL(next.at).host, `llama.cpp on ${new URL(next.at).host}`]);
    await ask(handle, "PATCH", `/servers/${server.id}`, { name: "Workshop" });
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: here.at })).body.server.name).toBe("Workshop");
  });
  it("one that 1.0.26 moved, and so stored under its old address, goes by the present one, and 1.0.26 can still read the file", async () => {
    const here = await model(), handle = route(), server = await add(handle, here.at, { name: "" });
    const file = join(root, "data", "local-models", "local-servers.json"), saved = JSON.parse(readFileSync(file, "utf8"));
    // 1.0.26 drops a row without a name of 1 to 60 characters
    expect(saved.servers[0].name).toMatch(/^.{1,60}$/);
    saved.servers[0].name = "192.168.1.20:8080";
    writeFileSync(file, `${JSON.stringify(saved)} `);
    expect(readLocalServers()).toMatchObject([{ id: server.id, name: new URL(here.at).host }]);
  });
});

describe("two windows", () => {
  it.each(["stale", "missing", "moving", "clearing"])("a %s key edit without the current address neither saves nor probes", async (edit) => {
    const first = await model(), second = await model(), changed = vi.fn(), handle = route(changed);
    const server = await add(handle, first.at), path = `/servers/${server.id}`;
    expect((await ask(handle, "PATCH", path, { address: second.at })).status).toBe(200);
    const before = readLocalServers();
    changed.mockClear(); first.keys.length = second.keys.length = 0;
    const address = edit === "missing" ? {} : { address: server.address };
    const result = await ask(handle, "PATCH", path, { ...address, name: "Other", apiKey: edit === "clearing" ? null : KEY,
      ...(edit === "moving" ? { expectedAddress: server.address, address: second.at } : {}) });
    expect([result.status, first.keys.length, second.keys.length, changed.mock.calls.length, readLocalServers()]).toEqual([409, 0, 0, 0, before]);
    expect(result.body).toMatchObject({ code: "address-changed", address: `${second.at}/v1`, hasKey: false });
    expect(JSON.stringify(result.body)).not.toContain(KEY);
  });
  it("a late gateway probe cannot restore the previous key's answer", async () => {
    const here = await model(), handle = route(), server = await add(handle, here.at, { apiKey: KEY });
    const row = { id: `${server.id}::${MODEL}`, label: MODEL, localServer: server.label };
    const place = () => withPlacesNow([row])[0]!.localPlace;
    expect(place()).toBe("here");
    here.held = true;
    const stale = ask(handle, "GET", "");
    await vi.waitFor(() => expect(here.waiting.length).toBeGreaterThan(0));
    here.held = false;
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: server.address, apiKey: "replacement" })).status).toBe(200);
    expect(place()).toBeUndefined();
    here.waiting.splice(0).forEach(go => go());
    await stale;
    expect(place()).toBeUndefined();
  });
  it("a slow add writes only its own row, and the change is announced", async () => {
    const first = await model(), slow = await model(), next = await model(), changed = vi.fn(), handle = route(changed);
    const server = await add(handle, first.at);
    changed.mockClear(); slow.held = true;
    const adding = ask(handle, "POST", "/servers", { address: slow.at, name: "Slow" });
    await vi.waitFor(() => expect(slow.waiting.length).toBeGreaterThan(0));
    expect((await ask(handle, "PATCH", `/servers/${server.id}`, { address: next.at })).status).toBe(200);
    changed.mockClear();
    slow.held = false; slow.waiting.splice(0).forEach((go) => go());
    expect((await adding).status).toBe(201);
    expect(readLocalServers().map(({ name, apiBase }) => [name, apiBase])).toEqual([["Workshop", `${next.at}/v1`], ["Slow", `${slow.at}/v1`]]);
    expect(changed).toHaveBeenCalled();
  });
  it("two adds of one address leave one row", async () => {
    const slow = await model(), handle = route();
    slow.held = true;
    const both = [1, 2].map(() => ask(handle, "POST", "/servers", { address: slow.at }));
    await vi.waitFor(() => expect(slow.waiting.length).toBeGreaterThan(1));
    slow.held = false; slow.waiting.splice(0).forEach((go) => go());
    expect((await Promise.all(both)).map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(readLocalServers()).toHaveLength(1);
  });
});

describe("the saved key belongs to the host it was given for", () => {
  it("another host is asked without it; another port or path keeps it; a new one typed with the address is used", async () => {
    const here = await model(), next = await model(), handle = route();
    const server = await add(handle, here.at, { apiKey: KEY });
    const edit = (body: object) => ask(handle, "PATCH", `/servers/${server.id}`, body);
    expect((await edit({ address: next.at })).body.server.hasKey).toBe(true);
    expect(next.keys.every((key) => key === `Bearer ${KEY}`)).toBe(true);
    here.keys.length = 0;
    expect((await edit({ address: `http://localhost:${here.port}` })).body.server.hasKey).toBe(false);
    expect(here.keys.length).toBeGreaterThan(0);
    expect(here.keys).not.toContain(`Bearer ${KEY}`);
    expect(readLocalServers()[0]!.apiKey).toBeUndefined();
    next.keys.length = 0;
    expect((await edit({ expectedAddress: readLocalServers()[0]!.apiBase, address: next.at, apiKey: "replacement" })).body.server.hasKey).toBe(true);
    expect(next.keys.every((key) => key === "Bearer replacement")).toBe(true);
  });
});

describe("a metered Claude or Codex account is no subscription", () => {
  it.each(["claudeAgent", "codex"])("%s", (driverKind) => {
    const own = { instanceId: "a", model: "own-model" }, other = { instanceId: "b", model: "own-model" };
    expect(engineBilling(own, { driverKind, billing: "metered" })).toBe("own-key");
    expect(engineBilling(own, { driverKind, billing: "subscription" })).toBe("own-subscription");
    // not said by the engine: as before
    expect(engineBilling(own, { driverKind })).toBe("own-subscription");
    // a key of one's own beside the plan is another payer; two sign-ins of one plan are not
    expect(limitBackupAllowed(own, { driverKind, billing: "subscription" }, other, { driverKind, billing: "metered" })).toBe(true);
    expect(limitBackupAllowed(own, { driverKind, billing: "subscription" }, other, { driverKind, billing: "subscription" })).toBe(false);
    expect(routineBackupBilling(engineBilling(own, { driverKind, billing: "metered" }))).toBe(true);
  });
});
