// The picker's one table (1.0.28, version 4): which engine runs a model for which payer. Every engine Murage has is put through it,
// signed in and signed out, billed by subscription, per use or not said, with and without Flux, own keys and local models. The Flux
// rows are the ones server/flux-surface.ts really adds, so the picker cannot offer a route the server would refuse.
import { describe, expect, it } from "vitest";
import type { ModelCatalog, ModelSelection } from "./contracts.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { FLUX_SURFACE, FLUX_TIERS, fluxIdIsRoutable, mergeFluxCatalog } from "./flux-surface.ts";
import { engineBilling } from "./limit-backup.ts";
import type { ProviderPreset, ProviderProtocol, PublicProviderConnection } from "../shared/provider-connections.ts";
import { providerEngineProtocol } from "../shared/provider-engine.ts";
import { accountOf, pickerKey } from "../src/lib/provider-model-picker.ts";
import { accountModels, modelAccounts, modelInUse, payerOf, resolveModel, routeFor, type AccountEngine } from "../src/lib/model-accounts.ts";

const KEYED = { FLUX_API_KEY: `sk-flux-${"A".repeat(43)}` } as NodeJS.ProcessEnv;
const KINDS = BUILT_IN_DRIVERS.map(driver => driver.driverKind);
type Sign = "in" | "out" | "unsaid";
type Billing = "subscription" | "metered" | undefined;

const own = (kind: string): ModelCatalog => kind === "fuigoAgent" ? { default: "", options: [] } : {
  default: "own-large",
  options: [{ id: "own-large", label: "Own Large" }, { id: "own-small", label: "Own Small" }, { id: "ollama::pebble", label: "Pebble", custom: true, localServer: "Ollama", localPlace: "here" }, { id: "groq::fast", label: "Fast", custom: true, provider: "groq" }],
};
function engine(kind: string, o: { sign?: Sign; billing?: Billing; flux?: boolean; state?: "available" | "unavailable"; enabled?: boolean; found?: boolean } = {}): AccountEngine {
  const sign = o.sign ?? "in";
  return {
    instanceId: `${kind}-1`, driverKind: kind, displayName: kind, enabled: o.enabled ?? true, ...(o.found ? { cliCandidates: ["/opt/bin/engine"] } : {}),
    snapshot: { state: o.state ?? "available", ...(sign === "unsaid" ? {} : { authenticated: sign === "in" }), ...(o.billing ? { billing: o.billing } : {}) },
    models: mergeFluxCatalog(own(kind), kind, (o.flux ?? true) ? KEYED : {}) as AccountEngine["models"],
  };
}
function connection(id: string, preset: ProviderPreset, protocol: ProviderProtocol = "openai", models = ["shared-model"]): PublicProviderConnection {
  return { id, preset, label: id, enabled: true, configured: true, revision: "1", baseUrl: "https://example.invalid", protocol, state: "catalog-ready",
    catalog: { connectionId: id, stale: false, assurance: "catalog-only", fetchedAt: 1, models: models.map(model => ({ connectionId: id, preset, id: model, label: model, enabled: true, chatEligible: true, capabilities: { chat: true }, outputModalities: ["text"] })) } };
}
const NONE = { instanceId: "", model: "" };

describe("(model, payer) to engine and model id, for every engine", () => {
  it("covers every engine Murage has", () => expect(KINDS.length).toBeGreaterThan(8));

  for (const kind of KINDS) for (const sign of ["in", "out", "unsaid"] as const) for (const billing of ["subscription", "metered", undefined] as const) for (const flux of [true, false]) {
    it(`${kind}, signed ${sign}, ${billing ?? "billing not said"}, ${flux ? "with" : "without"} Flux`, () => {
      const one = engine(kind, { sign, billing, flux });
      const connections = [connection("own-anthropic", "anthropic", "anthropic"), connection("own-openai", "openai"), connection("plan", "chatgpt")];
      const models = accountModels([one], connections);
      const offered = one.models.options.map(option => option.id);
      for (const model of models) for (const route of model.routes) {
        const { selection } = route;
        // only what the engine's own catalog or a connection it can use offers
        if (selection.connectionId) {
          const used = connections.find(row => row.id === selection.connectionId)!;
          expect(providerEngineProtocol(kind, used.preset, used.protocol)).not.toBeNull();
        } else expect(offered).toContain(selection.model);
        // the payer agrees with the server's own reading of who is billed
        const billed = engineBilling(selection as ModelSelection, { driverKind: kind, preset: connections.find(row => row.id === selection.connectionId)?.preset });
        expect(model.payer === "flux").toBe(billed === "flux");
        if (billed === "own-key") expect(model.payer).toBe("key");
        if (model.payer === "subscription") expect(selection.connectionId === "plan" || (billing === "subscription" && selection.model.startsWith("own-"))).toBe(true);
      }
      const ownLarge = resolveModel(models, `engine:${kind}-1`, "own-large");
      if (kind === "fuigoAgent" || sign === "out") expect(ownLarge).toBeNull();
      else {
        expect(ownLarge).toEqual({ selection: { instanceId: `${kind}-1`, model: "own-large" }, engines: [`${kind}-1`] });
        expect(payerOf(ownLarge!.selection, [one], connections)).toBe(billing === "subscription" ? "subscription" : billing === "metered" ? "key" : "unknown");
      }
      // a provider set up inside the engine is never called the engine's subscription
      if (kind !== "fuigoAgent") expect(models.find(model => model.modelId === "groq::fast")?.payer).toBe("provider");
      for (const tier of FLUX_TIERS) {
        const route = resolveModel(models, "flux", tier.id);
        const listed = offered.some(id => fluxIdIsRoutable(id, kind) && id.endsWith(tier.id));
        if (!flux || !(kind in FLUX_SURFACE)) expect(route).toBeNull();
        if (route) { expect(listed).toBe(true); expect(fluxIdIsRoutable(route.selection.model, kind)).toBe(true); }
        if (listed && sign !== "out") expect(route).not.toBeNull();
      }
    });
  }
});

describe("one account, several engines", () => {
  const fuigo = engine("fuigoAgent"), claude = engine("claudeAgent", { billing: "subscription" }), codex = engine("codex", { billing: "subscription" });
  const fleet = [claude, codex, fuigo];
  const models = accountModels(fleet, [connection("legacy-flux", "flux")]);
  it("Flux runs on Fuigo first, and on Claude Code or Codex when that is chosen, each with the id that engine takes", () => {
    expect(resolveModel(models, "flux", "flux-auto")).toEqual({ selection: { instanceId: "fuigoAgent-1", model: "flux-auto" }, engines: ["fuigoAgent-1", "claudeAgent-1", "codex-1"] });
    expect(resolveModel(models, "flux", "flux-auto", "claudeAgent-1")!.selection).toEqual({ instanceId: "claudeAgent-1", model: "flux-auto" });
    expect(resolveModel(models, "flux", "flux-auto", "codex-1")!.selection).toEqual({ instanceId: "codex-1", model: "flux::flux-auto" });
    expect(resolveModel(models, "flux", "flux-auto", "gone")!.selection.instanceId).toBe("fuigoAgent-1");
  });
  it("the same model under a subscription and under a second payer stays two", () => {
    const two = accountModels([claude], [connection("mine", "anthropic", "anthropic", ["own-large"])]).filter(model => model.modelId === "own-large");
    expect(two.map(model => [model.account, model.payer])).toEqual([["engine:claudeAgent-1", "subscription"], ["connection:mine", "key"]]);
  });
  it("a second Flux connection is a second account; the saved key's connection is not", () => {
    const list = [connection("legacy-flux", "flux"), connection("other", "flux")];
    expect(accountOf({ instanceId: "x", model: "flux-auto", connectionId: "legacy-flux" }, fuigo, list)).toBe("flux");
    expect(accountOf({ instanceId: "x", model: "flux-auto", connectionId: "other" }, fuigo, list)).toBe("connection:other");
    expect(payerOf({ instanceId: "fuigoAgent-1", model: "flux-auto", connectionId: "other" }, [fuigo], list)).toBe("flux");
  });
  it("a local model named like a Flux one is not Flux", () => {
    // listed as answering here; and not listed at all, where nobody can say so
    const listed = { ...codex, models: { default: "", options: [{ id: "ollama::flux-auto", label: "Flux Auto", custom: true, localServer: "Ollama", localPlace: "here" as const }] } };
    expect(accountOf({ instanceId: "codex-1", model: "ollama::flux-auto" }, listed, [])).toBe("local");
    expect(accountOf({ instanceId: "codex-1", model: "ollama::flux-auto" }, codex, [])).toBe("through:Ollama");
  });
});

describe("saved choices are read as they are", () => {
  const fuigo = engine("fuigoAgent"), claude = engine("claudeAgent", { billing: "subscription" }), codex = engine("codex", { billing: "subscription" });
  const connections = [connection("legacy-flux", "flux"), connection("mine", "openai")];
  const models = accountModels([fuigo, claude, codex], connections);
  const saved: Array<[string, { instanceId: string; model: string; connectionId?: string }, string, string]> = [
    ["a Claude subscription", { instanceId: "claudeAgent-1", model: "own-small" }, "engine:claudeAgent-1", "subscription"],
    ["Codex", { instanceId: "codex-1", model: "own-large" }, "engine:codex-1", "subscription"],
    ["Flux through Fuigo", { instanceId: "fuigoAgent-1", model: "flux-auto" }, "flux", "flux"],
    ["Flux through Fuigo's connection", { instanceId: "fuigoAgent-1", model: "flux-auto", connectionId: "legacy-flux" }, "flux", "flux"],
    ["Flux through Claude Code", { instanceId: "claudeAgent-1", model: "flux-auto" }, "flux", "flux"],
    ["Flux through Codex", { instanceId: "codex-1", model: "flux::flux-standard" }, "flux", "flux"],
    ["a local model", { instanceId: "codex-1", model: "ollama::pebble" }, "local", "local"],
    ["an own key", { instanceId: "codex-1", model: "shared-model", connectionId: "mine" }, "connection:mine", "key"],
  ];
  for (const [name, selection, account, payer] of saved) it(name, () => {
    const model = modelInUse(models, selection)!;
    expect([model.account, model.payer]).toEqual([account, payer]);
    // choosing the row that is already in use sends exactly what is saved: same engine, model and connection
    expect(routeFor(model, undefined, pickerKey(selection)).selection).toEqual(selection);
    expect(routeFor(model, selection.instanceId, pickerKey(selection)).selection).toEqual(selection);
  });
});

describe("the left column", () => {
  const list = (engines: AccountEngine[], connections: PublicProviderConnection[] = [], current: typeof NONE & { connectionId?: string } = NONE) => {
    const out = modelAccounts(engines, connections, accountModels(engines, connections), current);
    return { rows: out.accounts.map(account => `${account.id} ${account.state}`), more: out.more };
  };
  it("Flux first, then what works, then what does not, then what needs a sign-in; the rest is counted", () => {
    expect(list([{ ...engine("grokAgent", { sign: "out" }), models: { default: "own", options: [{ id: "own", label: "Own" }] } }, engine("kimiAgent", { state: "unavailable", found: true }), engine("piAgent", { state: "unavailable" }), engine("claudeAgent", { billing: "subscription" }), engine("fuigoAgent")], [connection("mine", "openai")])).toEqual({
      rows: ["flux ready", "engine:claudeAgent-1 ready", "connection:mine ready", "local ready", "engine:kimiAgent-1 not-working", "engine:grokAgent-1 sign-in"], more: 1,
    });
  });
  it("a signed-in engine that lists only what other accounts pay for is there, and in use only when it is", () => {
    // Qwen as it is: signed in, with the local and Flux models and none of its own
    const lists = engine("qwenAgent"), qwen = { ...lists, models: { default: "", options: lists.models.options.filter(({ id }) => !id.startsWith("own-") && !id.startsWith("groq::")) } };
    expect(list([engine("fuigoAgent"), qwen]).rows).toEqual(["flux ready", "engine:qwenAgent-1 ready", "local ready"]);
    // whether it is signed in is not known: nothing is claimed
    expect(list([engine("fuigoAgent"), { ...qwen, snapshot: { state: "available" } }]).rows).toEqual(["flux ready", "local ready"]);
  });
  it("signed out, but a provider set up inside the engine still works: it stays in use, and is never called the engine's own plan", () => {
    const engines = [engine("grokAgent", { sign: "out", billing: "subscription", flux: false })];
    const { accounts } = modelAccounts(engines, [], accountModels(engines, []), NONE);
    expect(accounts.find(account => account.id === "engine:grokAgent-1")).toMatchObject({ state: "ready", payer: "provider" });
  });
  it("no Flux key: Flux still leads, and says so", () => {
    expect(list([engine("fuigoAgent", { flux: false }), engine("claudeAgent", { flux: false })]).rows[0]).toBe("flux not-connected");
  });
  it("the account in use is always there, also when its engine is gone, off or its key was removed", () => {
    expect(list([engine("claudeAgent", { state: "unavailable" })], [], { instanceId: "claudeAgent-1", model: "own-large" }).rows).toContain("engine:claudeAgent-1 not-working");
    expect(list([engine("claudeAgent", { state: "unavailable", enabled: false })], [], { instanceId: "claudeAgent-1", model: "own-large" }).rows).toContain("engine:claudeAgent-1 off");
    expect(list([engine("fuigoAgent")], [], { instanceId: "fuigoAgent-1", model: "gone", connectionId: "removed" }).rows).toContain("connection:removed not-working");
  });
});
