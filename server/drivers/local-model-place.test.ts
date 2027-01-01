// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a model of a local server answers (1.0.28). Ollama lists its cloud models, and every copy of one under any name, beside the
// ones it runs itself. Its list (/api/tags) says cloud where it knows, and what it runs now (/api/ps) runs here. What nobody can say
// stays unsaid.
import { expect, it, vi } from "vitest";
import { LOCAL_HOSTS, localModelPlace, mergeLocalInject, probeLocalHost, probeLocalInjects, type LocalHost } from "./local-inject.ts";
import { LOCAL_ACCOUNT, OLLAMA_CLOUD_ACCOUNT, accountOf, payerOf } from "../../src/lib/provider-model-picker.ts";

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
/** An Ollama on its usual port: /v1/models names four models and nothing more, as the real one does. */
const ollama = (tags: unknown, running: string[] = ["qwen3:latest"]): typeof fetch => vi.fn(async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.includes(":11434")) throw new TypeError("refused");
  if (url.endsWith("/v1/models")) return json({ data: ["qwen3:latest", "gpt-oss:120b-cloud", "helper:latest", "fresh:latest"].map((id) => ({ id })) });
  if (url.endsWith("/api/tags") && tags) return json(tags);
  if (url.endsWith("/api/ps")) return json({ models: running.map((name) => ({ name, model: name })) });
  return new Response("{}", { status: 404 });
}) as unknown as typeof fetch;
const TAGS = { models: [{ name: "qwen3:latest", model: "qwen3:latest" }, { name: "gpt-oss:120b-cloud", model: "gpt-oss:120b-cloud", remote_host: "https://ollama.com:443" },
  { name: "helper:latest", model: "helper:latest", remote_model: "kimi-k3:cloud", remote_host: "https://ollama.com:443" }] };
const env = { VITEST: "false", MURAGE_PROBE_LOCAL_INJECT: "1" };

it("a cloud model and an untagged copy of one never read as running here; one nobody lists says nothing about place", async () => {
  const catalog = await mergeLocalInject({ default: "", options: [] }, env, ollama(TAGS));
  const place = Object.fromEntries(catalog.options.filter(({ id }) => id.startsWith("ollama::")).map(({ id, localPlace }) => [id, localPlace]));
  expect(place).toStrictEqual({ "ollama::qwen3:latest": "here", "ollama::gpt-oss:120b-cloud": "elsewhere", "ollama::helper:latest": "elsewhere", "ollama::fresh:latest": undefined });
  // from the server's answer to who pays, with nothing in between
  const engine = { instanceId: "pi", driverKind: "piAgent", models: catalog, snapshot: {} };
  const told = (id: string) => [accountOf({ instanceId: "pi", model: id }, engine, []), payerOf({ instanceId: "pi", model: id }, [engine], [])];
  expect(told("ollama::qwen3:latest")).toEqual([LOCAL_ACCOUNT, "local"]);
  expect(told("ollama::helper:latest")).toEqual([OLLAMA_CLOUD_ACCOUNT, "cloud"]);
  expect(told("ollama::gpt-oss:120b-cloud")).toEqual([OLLAMA_CLOUD_ACCOUNT, "cloud"]);
  expect(told("ollama::fresh:latest")).toEqual(["through:Ollama", "through"]);
});
it("a model Ollama lists without a word about cloud, and does not run now, is said to be reached through Ollama and no more", async () => {
  // only asking for each model by itself would tell that alias:latest is a cloud model
  const fetchImpl = ollama({ models: ["qwen3:latest", "alias:latest"].map((name) => ({ name, model: name })) });
  const catalog = await mergeLocalInject({ default: "", options: [] }, env, fetchImpl);
  const engine = { instanceId: "pi", driverKind: "piAgent", models: catalog, snapshot: {} };
  const payer = (id: string) => [catalog.options.find((row) => row.id === id)?.localPlace, accountOf({ instanceId: "pi", model: id }, engine, []), payerOf({ instanceId: "pi", model: id }, [engine], [])];
  expect(payer("ollama::alias:latest")).toEqual([undefined, "through:Ollama", "through"]);
  expect(payer("ollama::qwen3:latest")).toEqual(["here", LOCAL_ACCOUNT, "local"]);
  expect(vi.mocked(fetchImpl).mock.calls.map(([input]) => String(input)).filter((url) => url.includes(":11434")).sort()).toEqual(["http://127.0.0.1:11434/api/ps", "http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/v1/models"]);
});
it("a cloud name in the running list, or in no list but its own, stays a cloud model", async () => {
  const rows = (await probeLocalInjects(env, ollama(TAGS, ["gpt-oss:120b-cloud", "helper:latest"]))).filter(({ host }) => host === "ollama");
  expect(rows.map(({ model, place }) => [model, place])).toEqual([["qwen3:latest", undefined], ["gpt-oss:120b-cloud", "elsewhere"], ["helper:latest", "elsewhere"], ["fresh:latest", undefined]]);
});
it("an Ollama that does not answer its own list promises nothing for the names it cannot vouch for", async () => {
  vi.resetModules();
  const { probeLocalInjects } = await import("./local-inject.ts");
  const rows = (await probeLocalInjects(env, ollama(null))).filter(({ host }) => host === "ollama");
  expect(rows.map(({ model, place }) => [model, place])).toEqual([["qwen3:latest", undefined], ["gpt-oss:120b-cloud", "elsewhere"], ["helper:latest", undefined], ["fresh:latest", undefined]]);
});

it("an Ollama whose list stops answering keeps no earlier here", async () => {
  const places = async (tags: unknown) => Object.fromEntries((await probeLocalInjects(env, ollama(tags, []))).filter(({ host }) => host === "ollama").map(({ model, place }) => [model, place]));
  await probeLocalInjects(env, ollama(TAGS));
  expect(await places(null)).toEqual({ "qwen3:latest": undefined, "gpt-oss:120b-cloud": "elsewhere", "helper:latest": "elsewhere", "fresh:latest": undefined });
});

it("a list that leaves a cloud alias out keeps where it runs; an answer about the alias changes it", async () => {
  await probeLocalInjects(env, ollama(TAGS, []));
  const place = async (tags: unknown, running: string[] = []) => (await probeLocalInjects(env, ollama(tags, running))).find(({ id }) => id === "ollama::helper:latest")?.place;
  expect(await place({ models: [] })).toBe("elsewhere");
  expect(await place({ models: [{ name: "qwen3:latest" }] })).toBe("elsewhere");
  expect(await place({ models: [{ name: "helper:latest" }] }, ["helper:latest"])).toBe("here");
});

it("a failed tags read keeps the built-in Ollama catalog's known cloud alias", async () => {
  await probeLocalInjects(env, ollama(TAGS, []));
  const rows = (await probeLocalInjects(env, ollama(null, []))).filter(({ host }) => host === "ollama");
  expect(rows.find(({ model }) => model === "helper:latest")?.place).toBe("elsewhere");
});

/** Something on one port of this computer that answers the given paths, and the model list for every path when `echo` is set. */
const serving = (port: string, answers: Record<string, unknown>, echo = false): typeof fetch => vi.fn(async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.port !== port) throw new TypeError("refused");
  const answer = answers[url.pathname] ?? (echo ? answers["/v1/models"] : undefined);
  return answer === undefined ? new Response("{}", { status: 404 }) : json(answer);
}) as unknown as typeof fetch;
const list = (owner?: string) => ({ object: "list", data: [{ id: "house-model", object: "model", ...(owner ? { owned_by: owner } : {}) }] });
/** Every model listed, and what the picker reads from it: the account, the payer, the server's name. */
async function told(fetchImpl: typeof fetch) {
  const catalog = await mergeLocalInject({ default: "", options: [] }, env, fetchImpl);
  const engine = { instanceId: "pi", driverKind: "piAgent", models: catalog, snapshot: {} };
  return catalog.options.map(({ id, localServer }) => ({ id, server: localServer, account: accountOf({ instanceId: "pi", model: id }, engine, []), payer: payerOf({ instanceId: "pi", model: id }, [engine], []) }));
}
const PORTS = [["8080", "llamacpp"], ["1234", "lmstudio"], ["8000", "vllm"], ["30000", "sglang"], ["52415", "exo"], ["8888", "unsloth"], ["11434", "ollama"]] as const;

it.each(PORTS.flatMap(([port, id]) => [[port, id, "answers the model list and nothing else", false], [port, id, "answers every path with its model list", true]] as const))(
  "port %s: a server nobody recognised (%s's port) that %s is listed by its address, and nothing is said about here or free", async (port, _id, _what, echo) => {
    for (const owner of [undefined, "openai", "system"]) {
      const rows = await told(serving(port, { "/v1/models": list(owner) }, echo));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: expect.stringMatching(/::house-model$/), server: `127.0.0.1:${port}`, account: `through:127.0.0.1:${port}`, payer: "through" });
    }
  });
it.each([
  ["LM Studio", "1234", "/api/v0/models", { data: [{ id: "stored", state: "not-loaded" }, { id: "upstream", state: "remote" }] }],
  ["oMLX", "8080", "/v1/models/status", { models: [{ id: "stored", loaded: true }] }],
  ["llama.cpp", "8080", "/props", { total_slots: 1 }],
] as const)("%s status proves place only for the exact model", async (server, port, path, status) => {
  const mixed = { data: [{ id: "upstream", owned_by: "openai" }, { id: "stored", owned_by: "llamacpp" }] };
  const rows = await told(serving(port, { "/v1/models": mixed, [path]: status }));
  expect(rows).toEqual([
    { id: expect.stringMatching(/::upstream$/), server, account: `through:${server}`, payer: "through" },
    { id: expect.stringMatching(/::stored$/), server, account: LOCAL_ACCOUNT, payer: "local" },
  ]);
});
it("one list that mixes a server's own models with another service's is not that server", async () => {
  const mixed = { data: [{ id: "house-model", owned_by: "vllm" }, { id: "gpt-6.1-sol", owned_by: "openai" }] };
  expect((await told(serving("8000", { "/v1/models": mixed }))).map(({ payer }) => payer)).toEqual(["through", "through"]);
});
it.each([
  ["llama.cpp", "8080", { "/props": { default_generation_settings: { n_ctx: 8192 } }, "/v1/models": list("llamacpp") }],
  ["oMLX", "8080", { "/v1/models/status": { models: [{ id: "house-model", loaded: true }] }, "/v1/models": list() }],
  ["oMLX", "8080", { "/v1/models/status": { models: [] }, "/v1/models": list("omlx") }],
  ["LM Studio", "1234", { "/api/v0/models": { data: [{ id: "house-model", state: "not-loaded" }] }, "/v1/models": list() }],
  ["LM Studio", "1234", { "/api/v1/models": { models: [{ type: "llm", key: "house-model", loaded_instances: [] }] }, "/v1/models": list() }],
  ["vLLM", "8000", { "/v1/models": list("vllm") }],
  ["SGLang", "30000", { "/v1/models": list("sglang") }],
  ["EXO", "52415", { "/v1/models": list("exo") }],
  ["Unsloth", "8888", { "/v1/models": list("unsloth-studio") }],
  ["Ollama", "11434", { "/api/tags": { models: [{ name: "house-model", model: "house-model" }] }, "/api/ps": { models: [{ name: "house-model", model: "house-model" }] } }],
])("a recognised %s on port %s runs here", async (server, port, answers) => {
  expect(await told(serving(port, answers))).toEqual([{ id: expect.stringMatching(/::house-model$/), server, account: LOCAL_ACCOUNT, payer: "local" }]);
});
it("a server the owner added keeps its name; it runs here only once it is recognised, whatever kind it was saved as", async () => {
  const added: LocalHost = { id: "srv_abcdefgh", label: "llama.cpp on fixture-server", kind: "llamacpp", baseUrl: "http://127.0.0.1:9000/v1", source: "added", name: "fixture-server" };
  const place = async (answers: Record<string, unknown>) => { const page = await probeLocalHost(added, env, serving("9000", answers)); return [page.host.label, page.ids, localModelPlace(page.host, "house-model", page)]; };
  expect(await place({ "/v1/models": list() })).toEqual(["llama.cpp on fixture-server", ["house-model"], undefined]);
  expect(await place({ "/v1/models": list(), "/props": { total_slots: 1 } })).toEqual(["llama.cpp on fixture-server", ["house-model"], "here"]);
  // not asked since Murage started: nothing is known yet
  expect(localModelPlace(added, "house-model")).toBeUndefined();
});
it("a saved model that is in no list now is not said to run here", () => {
  const engine = { instanceId: "pi", driverKind: "piAgent", models: { default: "", options: [] }, snapshot: {} };
  for (const { id } of LOCAL_HOSTS) {
    const selection = { instanceId: "pi", model: `${id}::house-model` };
    expect([id, payerOf(selection, [engine], [])]).toEqual([id, "through"]);
    expect(accountOf(selection, engine, []), id).toMatch(/^through:./);
  }
});
it.each([
  ["a server nobody recognised took its port", serving("8080", { "/v1/models": list() }), "127.0.0.1:8080"],
  ["it stopped", serving("1", {}), "llama.cpp"],
])("an engine that reads its list again into the one it had does not keep an old here: %s", async (_name, now, server) => {
  const before = await mergeLocalInject({ default: "", options: [] }, env, serving("8080", { "/props": { total_slots: 1 }, "/v1/models": list() }));
  expect(before.options).toMatchObject([{ id: "llamacpp::house-model", localPlace: "here" }]);
  const after = await mergeLocalInject(before, env, now);
  expect(after.options).toMatchObject([{ id: "llamacpp::house-model", localServer: server }]);
  expect(after.options[0]!.localPlace).toBeUndefined();
});
