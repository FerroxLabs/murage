// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One row for each AI account (settings-page-2 DESIGN.md sections 6 and 8): what it says is what the app knows.
import { describe, expect, it } from "vitest";
import "./settings-copy";
import { accountOfBot, accountsSettled, asTitle, settingsAccounts, usualModelLine, type AccountFacts } from "./settings-accounts";
import type { InstanceInfo } from "@/state/store";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import type { LocalServerView } from "../../shared/local-models";

const NOW = 1_800_000_000_000;
const engine = (driverKind: string, displayName: string, snapshot: Partial<InstanceInfo["snapshot"]> = {}, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
  instanceId: extra.instanceId ?? driverKind, driverKind, displayName, enabled: true,
  snapshot: { state: "available", authenticated: true, billing: "subscription", ...snapshot }, models: { default: "m", options: [{ id: "m", label: "M" }] }, ...extra,
});
const connection = (id: string, preset: PublicProviderConnection["preset"], extra: Partial<PublicProviderConnection> = {}): PublicProviderConnection => ({
  id, preset, label: "Work", enabled: true, revision: "1", baseUrl: "", protocol: "openai", configured: true, state: "catalog-ready", catalog: { connectionId: id, models: [], stale: false, assurance: "catalog-only" }, ...extra,
});
const plan = (id: string, preset: "chatgpt" | "supergrok", state: "connected" | "needs-sign-in", extra: object = {}) => connection(id, preset, {
  catalog: { connectionId: id, fetchedAt: NOW, stale: false, assurance: "catalog-only", models: [{ id: "m", label: "Model", connectionId: id, preset,
    enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] }] },
  signIn: { provider: preset, state, unofficial: true, ...extra } });
const bot = (name: string, instanceId: string, model = "m", connectionId?: string) => ({ name, modelSelection: { instanceId, model, ...(connectionId ? { connectionId } : {}) } });
const server = (address: string, status: LocalServerView["status"] = "running") => ({ id: address, name: "S", label: "S", kind: "ollama", address, source: "user", editable: true, hasKey: false, status, checkedAt: NOW, models: [] }) as unknown as LocalServerView;
const FLUX_ON = { configured: true, revision: "1", conflict: false, choices: [] };
const facts = (extra: Partial<AccountFacts> = {}): AccountFacts => ({ instances: [], connections: [], flux: FLUX_ON, servers: [], credit: { state: "ok", asOf: NOW }, bots: [], now: NOW, ...extra });
const row = (all: ReturnType<typeof settingsAccounts>, name: string) => all.find((each) => each.name === name)!;
const FUIGO = engine("fuigoAgent", "Fuigo");

describe("the rows", () => {
  it("Flux first, then what works, model servers, then what does not", () => {
    const all = settingsAccounts(facts({
      instances: [FUIGO, engine("grokAgent", "Grok", { authenticated: false }), engine("claudeAgent", "Claude"), engine("codex", "Codex")], servers: [{ ...server("http://127.0.0.1:11434/v1"), id: "ollama", models: [{ id: "ollama::small", model: "small", loaded: true, engines: ["fuigoAgent"] }] }],
      bots: [bot("Bear", "grokAgent"), bot("Moss", "fuigoAgent", "ollama::small")],
    }));
    expect(all.map((each) => each.name)).toEqual(["Flux Router", "Claude", "ChatGPT", "http://127.0.0.1:11434", "Grok"]);
    expect(row(all, "Claude").line).toBe("Ready · your subscription");
    expect(row(all, "http://127.0.0.1:11434")).toMatchObject({ ready: true, line: "Ready", payer: null, bots: ["Moss"] });
    expect(row(all, "Grok")).toMatchObject({ line: "Grok needs you to sign in.", needsYou: true, bots: ["Bear"] });
  });
  it("an engine that is not on this computer has no row, unless a bot uses it", () => {
    const gone = engine("codex", "Codex", { state: "unavailable", authenticated: undefined, billing: undefined });
    expect(settingsAccounts(facts({ instances: [gone] })).map((each) => each.id)).toEqual(["flux", "computer"]);
    expect(row(settingsAccounts(facts({ instances: [gone], bots: [bot("Bear", "codex")] })), "ChatGPT")).toMatchObject({ needsYou: true, line: "ChatGPT is not installed on this computer." });
  });
  it("a sign-in nobody's usual model needs is offered, and asks for nothing", () => {
    const grok = row(settingsAccounts(facts({ instances: [engine("grokAgent", "Grok", { authenticated: false })] })), "Grok");
    expect(grok).toMatchObject({ needsYou: false, fix: { action: "signIn", name: "Sign in to Grok" } });
  });
  it("counts Claude logins separately and only the stopped one asks for its own bots", () => {
    const two = [engine("claudeAgent", "Claude"), engine("claudeAgent", "Claude work", { authenticated: false }, { instanceId: "claude-2" })];
    const rows = settingsAccounts(facts({ instances: two }));
    expect(rows.filter((each) => each.name.startsWith("Claude"))).toHaveLength(2);
    expect(row(rows, "Claude").line).toBe("Ready · your subscription");
    const used = settingsAccounts(facts({ instances: two, bots: [bot("Bear", "claude-2")] }));
    expect(row(used, "Claude work")).toMatchObject({ ready: false, needsYou: true, bots: ["Bear"] });
    expect(row(used, "Claude")).toMatchObject({ ready: true, needsYou: false, bots: [] });
    expect(row(settingsAccounts(facts({ instances: two, bots: [bot("Bear", "claudeAgent")] })), "Claude")).toMatchObject({ ready: true, bots: ["Bear"] });
  });
  it("one ChatGPT sign-in stays separate from a Codex login on either a plan or a key", () => {
    const joined = settingsAccounts(facts({ instances: [engine("codex", "Codex")], connections: [plan("signin-chatgpt", "chatgpt", "connected")] }));
    expect(joined.filter((each) => each.name === "ChatGPT")).toHaveLength(1);
    expect(row(joined, "Codex")).toMatchObject({ payer: "subscription", connections: [] });
    expect(row(joined, "ChatGPT")).toMatchObject({ payer: "subscription", engines: [] });
    const apart = settingsAccounts(facts({ instances: [engine("codex", "Codex", { billing: "metered" })], connections: [plan("signin-chatgpt", "chatgpt", "connected")] }));
    expect(apart.map((each) => [each.name, each.line])).toEqual(expect.arrayContaining([["Codex", "Ready · your key"], ["ChatGPT", "Ready · your subscription"]]));
  });
  it("a plan sign-in that ended can be started again from here; an engine's own cannot", () => {
    const ended = settingsAccounts(facts({ connections: [plan("signin-grok", "supergrok", "needs-sign-in")], bots: [bot("Bear", "fuigoAgent", "grok-4", "signin-grok")] }));
    expect(row(ended, "Grok")).toMatchObject({ needsYou: true, signIn: "supergrok" });
    expect(row(settingsAccounts(facts({ instances: [engine("grokAgent", "Grok", { authenticated: false })], bots: [bot("Bear", "grokAgent")] })), "Grok").signIn).toBeNull();
  });
  it("a plan at its limit says so and asks for nothing", () => {
    const paused = row(settingsAccounts(facts({ connections: [plan("signin-chatgpt", "chatgpt", "connected", { pausedUntil: NOW + 60_000 })], bots: [bot("Bear", "fuigoAgent", "gpt", "signin-chatgpt")] })), "ChatGPT");
    expect(paused).toMatchObject({ ready: false, needsYou: false, fix: null });
    expect(paused.line).toContain("Plan limit reached.");
  });
  it("a saved key has its own row with its own name and its own problem", () => {
    const bad = connection("k1", "openai", { state: "needs-attention", catalog: { connectionId: "k1", models: [], stale: false, assurance: "catalog-only", error: { code: "unauthorized", message: "The key was refused." } } });
    const all = settingsAccounts(facts({ connections: [bad, connection("k2", "mistral", { label: "Home" }), connection("k3", "groq", { label: "Empty", configured: false })], bots: [bot("Bear", "fuigoAgent", "gpt", "k1")] }));
    expect(row(all, "Work")).toMatchObject({ line: "The key was refused.", needsYou: true });
    expect(row(all, "Home").line).toBe("Ready · your key");
    expect(row(all, "Empty")).toBeUndefined();
  });
});

describe("Flux says no amount and no guess", () => {
  const flux = (extra: Partial<AccountFacts>) => settingsAccounts(facts(extra))[0]!;
  it.each([
    ["ok", "Connected · Flux credit · sign in again, test or disconnect", true, null],
    ["unknown", "Connected · Flux credit · sign in again, test or disconnect", true, null],
    ["low", "Low credit: Flux Router runs one thing at a time.", true, "addCredit"],
    ["out", "Your Flux credit has run out.", false, "addCredit"],
    ["keyProblem", "Flux did not accept your key.", false, "open"],
  ] as const)("credit %s", (state, line, ready, fix) => {
    const it_ = flux({ credit: { state, asOf: NOW } });
    expect([it_.line, it_.ready, it_.fix?.action ?? null]).toEqual([line, ready, fix]);
  });
  it("not read yet, not readable, not connected and two saved keys are four different things", () => {
    expect(flux({ flux: undefined }).line).toBe("Checking…");
    expect(flux({ flux: null }).line).toBe("Murage could not read this right now.");
    expect(flux({ flux: { ...FLUX_ON, configured: false } })).toMatchObject({ line: "Not connected", fix: { action: "connect" } });
    expect(flux({ flux: { ...FLUX_ON, conflict: true } }).line).toBe("Choose which saved key to use.");
  });
  it("not connected needs the owner only when a bot's usual model is on it", () => {
    expect(flux({ flux: { ...FLUX_ON, configured: false } }).needsYou).toBe(false);
    expect(flux({ flux: { ...FLUX_ON, configured: false }, instances: [FUIGO], bots: [bot("Bear", "fuigoAgent", "flux-auto")] }).needsYou).toBe(true);
  });
});

describe("model servers", () => {
  const mine = (servers: AccountFacts["servers"]) => settingsAccounts(facts({ servers })).find((each) => each.id === "computer")!;
  it("is ready only with a server that answers, and never called here when the server is elsewhere", () => {
    expect(mine([server("http://127.0.0.1:11434/v1")])).toMatchObject({ ready: true, name: "http://127.0.0.1:11434", payer: null });
    expect(mine([])).toMatchObject({ ready: false, line: "No local model server yet.", name: "Local model servers", payer: null });
    expect(mine([server("http://127.0.0.1:1/v1", "not-answering")])).toMatchObject({ ready: false, line: "No local model server is answering right now." });
    expect(mine([server("http://192.168.1.20:8080/v1")])).toMatchObject({ ready: true, name: "http://192.168.1.20:8080", payer: null });
    expect(mine([server("https://models.example.test/private/v1")])).toMatchObject({ name: "https://models.example.test", payer: null });
    expect(mine(null).line).toBe("Murage could not read this right now.");
  });
});

describe("which account a bot's usual model is on", () => {
  const connections = [connection("legacy-flux", "flux"), plan("signin-chatgpt", "chatgpt", "connected"), connection("k1", "openai")];
  it.each([
    [{ instanceId: "fuigoAgent", model: "flux-auto" }, "flux"],
    [{ instanceId: "claudeAgent", model: "flux::flux-auto" }, "flux"],
    [{ instanceId: "fuigoAgent", model: "x", connectionId: "legacy-flux" }, "flux"],
    [{ instanceId: "fuigoAgent", model: "x", connectionId: "signin-chatgpt" }, "plan:signin-chatgpt"],
    [{ instanceId: "fuigoAgent", model: "x", connectionId: "k1" }, "key:k1"],
    [{ instanceId: "fuigoAgent", model: "x", connectionId: "gone" }, null],
    [{ instanceId: "fuigoAgent", model: "ollama::llama" }, "computer"],
    [{ instanceId: "fuigoAgent", model: "chatgpt/gpt" }, null],
    [{ instanceId: "claudeAgent", model: "m" }, "engine:claudeAgent"],
    [{ instanceId: "gone", model: "m" }, null],
  ])("%j is on %s", (selection, id) => {
    expect(accountOfBot(selection, [FUIGO, engine("claudeAgent", "Claude")], connections)).toBe(id);
  });
  it("names one, two or several bots, and never says one cannot answer", () => {
    expect(usualModelLine({ id: "engine:grokAgent", name: "Grok", bots: ["Bear"] })).toBe("Bear's usual model is Grok.");
    expect(usualModelLine({ id: "engine:grokAgent", name: "Grok", bots: ["Bear", "Moss"] })).toBe("Grok is the usual model of Bear and Moss.");
    expect(usualModelLine({ id: "engine:grokAgent", name: "Grok", bots: ["Bear", "Moss", "Ivy"] })).toBe("Grok is the usual model of Bear and 2 more bots.");
    expect(usualModelLine({ id: "engine:grokAgent", name: "Grok", bots: [] })).toBeUndefined();
    // A key or this computer is not a model, so it is never called one.
    expect(usualModelLine({ id: "key:k1", name: "Work key", bots: ["Bear"] })).toBe("Bear usually runs on: Work key.");
    expect(usualModelLine({ id: "key:k1", name: "Work key", bots: ["Bear", "Moss"] })).toBe("Bear and Moss usually run on: Work key.");
    expect(usualModelLine({ id: "key:k1", name: "Work key", bots: ["Bear", "Moss", "Ivy"] })).toBe("Bear and 2 more bots usually run on: Work key.");
    expect(asTitle("Grok needs you to sign in.")).toBe("Grok needs you to sign in");
  });
});

it("keeps the selected server origins separate in every Settings language", async () => {
  const { setLocale } = await import("./i18n");
  const { sw } = await import("./settings-words");
  const { localeChoices } = await import("@/locales");
  const servers = ["ollama", "vllm"].map((id, i) => ({
    ...server(`http://127.0.0.1:${8000 + i}/v1`), id, models: [{ id: id + "::small", model: "small", loaded: true, engines: ["fuigoAgent"] }],
  }));
  const bots = servers.map(({ id }) => bot(id, "fuigoAgent", id + "::small"));
  try {
    for (const { code } of localeChoices) {
      expect(await setLocale(code)).toBe(code);
      const local = settingsAccounts(facts({ servers, bots })).find((each) => each.id === "computer")!;
      expect(local).toMatchObject({ name: "http://127.0.0.1:8000 · http://127.0.0.1:8001", line: sw("settings.route.ready.plain"), payer: null });
      expect(local.serverOrigins?.get("vllm")).toBe("http://127.0.0.1:8001");
    }
  } finally { await setLocale("en"); }
});

it.each(["claudeAgent", "codex"])("pending verification cannot settle %s", kind => {
  const bots = [bot("Bear", kind)];
  const accounts = settingsAccounts(facts({ bots, instances: [engine(kind, "Agent", { authenticated: undefined, authUnverified: true })] }));
  expect(accountsSettled(accounts, bots, [])).toBe(false);
  expect(row(accounts, "Agent").ready).toBe(false);
});

it.each(["empty", "image"])("a plan needs a usable model %s", kind => {
  const chat = plan("plan", "chatgpt", "connected");
  chat.catalog.models = kind === "empty" ? [] : chat.catalog.models.map(model => ({ ...model, outputModalities: ["image"] }));
  expect(row(settingsAccounts(facts({ connections: [chat] })), "ChatGPT")).toMatchObject({ ready: false, fix: { action: "open" } });
});
