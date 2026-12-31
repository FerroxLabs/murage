// Opening the model picker reads two sources: the provider connections (the
// catalog its rows are built from) and the engine fleet (the store's
// refreshInstances, which rejects when GET /api/instances fails — FOLLOW4).
// One Promise.all in one try/catch used to drop a catalog that had already
// answered and replace the menu with the probe's raw error, although the
// connections were there to list. Each source now fails on its own: the
// catalog draws whenever it answered, a catalog failure is the alert, and a
// fleet failure is a secondary line, never the catalog's replacement (FOLLOW6,
// FOLLOW4 verifier). The renderer suite has no DOM, so the outcome function is
// driven directly and the notices are rendered to static markup.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { preloadModelMetadata } from "@/lib/model-metadata";
import { refreshModelPickerCatalog } from "./ModelPicker";
import { modelChip } from "./ModelChip";
import { ModelPickerDialog, type ModelPickerDialogProps, EngineListNote, pickerRowTitle } from "./ModelPickerDialog";
import { popoverMaxHeight, popoverViewportOffset } from "@/lib/popover-clamp";
import { accountModels, modelAccounts, type AccountEngine } from "@/lib/model-accounts";
import { accountRows, makerOf, rowNote } from "@/lib/model-picker-view";
import { pickerModels, type PickerModel } from "@/lib/provider-model-picker";
import { PRICE_UNKNOWN, priceBandNote } from "@/lib/provider-model-picker-dialog";

const connection = (id: string, catalog: Partial<PublicProviderConnection["catalog"]> = {}): PublicProviderConnection => ({
  id, label: id, enabled: true, catalog: { models: [], ...catalog },
} as unknown as PublicProviderConnection);
// The line points at the focus re-probe (the store re-probes the fleet on
// window focus), not at Check for new models: that button also re-POSTs every
// enabled provider's catalog refresh, which is far more than a fleet probe
// (FOLLOW7; the wording claudeAccounts.fleetRefreshError already uses).
const fleetLine = "The engine list could not refresh; the engines shown are the last known ones. Switch to another window and back to check the engines again.";
const partialLine = "Some model lists could not refresh. Their last saved models are preserved; check Models settings for details.";
// The chip and its lazy dialog (1.0.19 slice P) are one picker: read both.
const pickerSource = ["./ModelPicker.tsx", "./ModelPickerDialog.tsx"].map((file) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8")).join("\n");
// The snapshot is its own chunk since 1.0.18 (BUNDLE-HEADROOM-1018); these tests read it.
beforeAll(() => preloadModelMetadata());

describe("model picker viewport placement", () => {
  it.each([
    { viewport:390, width:366, anchor:150, left:12 },
    { viewport:820, width:390, anchor:590, left:200 },
    { viewport:1440, width:390, anchor:1440, left:1038 },
    { viewport:390, width:366, anchor:390, left:12 },
  ])("keeps the entire menu inside both gutters at $viewport", ({viewport,width,anchor,left}) => {
    const placed=anchor-width+popoverViewportOffset(anchor,width,viewport);
    expect(placed).toBe(left);
    expect(placed).toBeGreaterThanOrEqual(12);
    expect(placed+width).toBeLessThanOrEqual(viewport-12);
  });

  it("recalculates for a resized viewport and relocated header anchor", () => {
    expect(popoverViewportOffset(900,390,1440)).toBe(0);
    expect(popoverViewportOffset(150,366,390)).toBe(228);
  });
});

describe("refreshModelPickerCatalog", () => {
  it("draws the catalog and no notice when both sources answer", async () => {
    const list = [connection("flux"), connection("openai")];
    const outcome = await refreshModelPickerCatalog({ connections: async () => ({ connections: list }), fleet: async () => {}, force: false });
    expect(outcome).toEqual({ connections: list, error: "", fleetError: "" });
  });

  it("keeps the catalog that answered and reports the fleet probe on its own line when only GET /api/instances failed", async () => {
    const list = [connection("flux")];
    const fleet = vi.fn(async () => { throw new Error("Failed to fetch"); });
    const outcome = await refreshModelPickerCatalog({ connections: async () => ({ connections: list }), fleet, force: false });
    expect(fleet).toHaveBeenCalledTimes(1);
    expect(outcome.connections).toBe(list);
    expect(outcome.error).toBe("");
    expect(outcome.fleetError).toBe(fleetLine);
  });

  it("keeps the drawn list and reports the catalog's own failure as the alert when the connections did not answer", async () => {
    const outcome = await refreshModelPickerCatalog({ connections: async () => { throw new Error("HTTP 502"); }, fleet: async () => {}, force: false });
    expect(outcome.connections).toBeUndefined();
    expect(outcome.error).toBe("HTTP 502");
    expect(outcome.fleetError).toBe("");
    const bare = await refreshModelPickerCatalog({ connections: async () => { throw "offline"; }, fleet: async () => {}, force: false });
    expect(bare.error).toBe("Model catalog unavailable");
  });

  it("reports both when both failed, each under its own name", async () => {
    const outcome = await refreshModelPickerCatalog({ connections: async () => { throw new Error("HTTP 502"); }, fleet: async () => { throw new Error("Failed to fetch"); }, force: true });
    expect(outcome).toEqual({ error: "HTTP 502", fleetError: fleetLine });
  });

  it("names a forced refresh that left some provider catalogs stale, alongside a fleet failure", async () => {
    const list = [connection("flux", { error: { code: "rate-limited", message: "HTTP 429" } }), connection("openai")];
    const partial = await refreshModelPickerCatalog({ connections: async () => ({ connections: list }), fleet: async () => { throw new Error("Failed to fetch"); }, force: true });
    expect(partial).toEqual({ connections: list, error: partialLine, fleetError: fleetLine });
    // A disabled connection's stale catalog is not the user's problem, and an
    // un-forced open does not report another provider's list: the last saved
    // models are what it shows by design. Flux's own list is below.
    const disabled = [{ ...connection("flux", { error: { code: "rate-limited", message: "HTTP 429" } }), enabled: false }];
    expect((await refreshModelPickerCatalog({ connections: async () => ({ connections: disabled }), fleet: async () => {}, force: true })).error).toBe("");
    expect((await refreshModelPickerCatalog({ connections: async () => ({ connections: list }), fleet: async () => {}, force: false })).error).toBe("");
  });

  it("a Flux list that could not be read is said on opening, not only after a forced refresh", async () => {
    const flux = (over: object = {}) => [{ ...connection("legacy-flux", { error: { code: "offline", message: "Fixture offline" } }), preset: "flux", ...over }] as PublicProviderConnection[];
    const opened = async (connections: PublicProviderConnection[]) => (await refreshModelPickerCatalog({ connections: async () => ({ connections }), fleet: async () => {}, force: false })).error;
    expect(await opened(flux())).toBe(partialLine);
    expect(await opened(flux({ enabled: false }))).toBe("");
    expect(await opened(flux({ catalog: { models: [] } }))).toBe("");
  });

  it("treats a body without a connections list as an empty catalog, not a failure", async () => {
    const outcome = await refreshModelPickerCatalog({ connections: async () => ({}), fleet: async () => {}, force: true });
    expect(outcome).toEqual({ connections: [], error: "", fleetError: "" });
  });
});

// ── The model row's meta line and hover ───────────────────────────────────
// The row is coarse on purpose — a band, not a figure — so the hover is what
// keeps it honest. Three row shapes, three things the hover has to say.
const priced = (input: number, output: number) => ({ inputPerMillion: input, outputPerMillion: output, source: "https://models.dev/api.json", updatedAt: Date.parse("2026-09-18T00:00:00Z") });
const modelRow = (over: Partial<PickerModel> & { label: string }): PickerModel =>
  ({ key: over.label, selection: { instanceId: "e", model: over.label }, group: "Flux Router", provider: "flux", ...over } as PickerModel);

describe("pickerRowTitle", () => {
  it("keeps every exact figure a priced row has, and adds the same rate restated", () => {
    const title = pickerRowTitle(modelRow({ label: "Claude Sonnet 5", pricing: priced(2, 10) }));
    expect(title).toContain("Input $2/M");
    expect(title).toContain("Output $10/M");
    expect(title).toContain("$1 ≈ 100K output tokens");
    expect(title).toContain("https://models.dev/api.json");
    expect(title).toContain(new Date(Date.parse("2026-09-18T00:00:00Z")).toLocaleDateString());
  });

  it("says what a route actually is instead of quoting a rate it does not have", () => {
    // The row reads "$–$$$". The old hover would have said "Price unavailable"
    // directly under it — a price range over a claim of no price.
    const title = pickerRowTitle(modelRow({ label: "Flux Auto", selection: { instanceId: "e", model: "flux-auto" } }));
    expect(title).not.toBe(PRICE_UNKNOWN);
    expect(title).not.toContain(PRICE_UNKNOWN);
    expect(title).toContain("$–$$$");
    expect(title).toMatch(/picks a model for each turn/);
    expect(title).toMatch(/depends on which one runs/);
    // No invented figure: the only "$" in it are the band symbols.
    expect(title).not.toMatch(/\$\d/);
    expect(title).not.toMatch(/\/M\b/);
  });

  it("says so plainly when there is no resolvable rate", () => {
    expect(pickerRowTitle(modelRow({ label: "Mystery model", selection: { instanceId: "e", model: "mystery-1" } }))).toBe(PRICE_UNKNOWN);
  });
});

describe("the price-band note", () => {
  it("is dated from the bundled snapshot, said once, and never per row", () => {
    expect(priceBandNote()).toMatch(/approximate, from published rates, \w+ \d{4}$/);
  });

  // Where it is said (a hover on every price mark, 1.0.28) is "draws three marks at most" below and ModelPicker.cold-metadata.test.ts.
});

// Customer journey: every Flux tier row read "Engine models" under the "Flux
// Router" heading, the empty "No local server detected" row sat above the
// tiers, and on a phone the menu stopped at 70% of the screen with ~3 rows.
describe("the list reads in the owner's order, with true labels", () => {
  it("uses the height a phone has below the header instead of 70% of it", () => {
    // 390x844 phone, menu opening 110px down: everything but a 12px margin
    expect(popoverMaxHeight(110, 844, 390)).toBe(722);
    // desktop keeps its compact cap
    expect(popoverMaxHeight(60, 900, 1440)).toBe(560);
    // a short window still gets a usable list
    expect(popoverMaxHeight(400, 520, 390)).toBe(240);
  });
});

describe("the Cloud engine line", () => {
  const line = "More engines are coming to Cloud soon. They work in the desktop app today.";
  it("shows under the engine list on Cloud only", () => {
    expect(renderToStaticMarkup(createElement(EngineListNote, { note: line }))).toContain(line);
    expect(renderToStaticMarkup(createElement(EngineListNote, { note: "" }))).toBe("");
  });
  it("reads the line the home sends, and the desktop sends none", () => {
    expect(pickerSource).toContain("<EngineListNote note={p.state.engineNote} localOnly={p.state.localOnlyEngines} />");
    const store = readFileSync(fileURLToPath(new URL("../state/store.tsx", import.meta.url)), "utf8");
    expect(store).toContain('engineNote: action.engineNote ?? ""');
    // A setup card's own engine refresh sends no names; the lines stay until the next full probe.
    expect(store).toContain("localOnlyEngines: action.localOnlyEngines ?? state.localOnlyEngines");
  });
});

describe("Cline and Copilot on a Cloud home", () => {
  it("are a state line each, never a pickable engine row", () => {
    const html = renderToStaticMarkup(createElement(EngineListNote, { note: "", localOnly: ["Cline", "GitHub Copilot"] }));
    expect(html).toContain("Cline runs on your computer. Open Murage on your computer to use it.");
    expect(html).toContain("GitHub Copilot runs on your computer. Open Murage on your computer to use it.");
    expect(html).toContain('data-engine-local-only="Cline"');
    expect(html).not.toContain("<option");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("data-model-choice");
  });
  it("sit under the Cloud line when both are sent", () => {
    const html = renderToStaticMarkup(createElement(EngineListNote, { note: "More engines are coming to Cloud soon. They work in the desktop app today.", localOnly: ["Cline"] }));
    expect(html.indexOf("data-engine-cloud-note")).toBeLessThan(html.indexOf("data-engine-local-only"));
  });
  it("show nothing on the desktop, which sends neither", () => {
    expect(renderToStaticMarkup(createElement(EngineListNote, { note: "" }))).toBe("");
    expect(renderToStaticMarkup(createElement(EngineListNote, { note: "", localOnly: [] }))).toBe("");
  });
});


// SETTINGS-P-LAZY-FAILURE-1019 sections 2-3: a dialog chunk that fails to load
// leaves a frame that behaves like the dialog: on screen, focused, closable.
describe("the picker's load-failure frame", () => {
  const source = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
  const picker = source("./ModelPicker.tsx"), dialog = source("./ModelPickerDialog.tsx");

  it("keeps itself on screen with the same eager helper the dialog uses", () => {
    const clamp = source("../lib/popover-clamp.ts");
    for (const file of [picker, dialog]) {
      expect(file).toMatch(/from "@\/lib\/popover-clamp"/);
      expect(file).toContain("usePopoverClamp(");
    }
    expect(dialog).not.toContain("new ResizeObserver");
    expect(clamp).not.toContain("ModelPickerDialog");
  });

  it("clamps a left-edge anchor inside the 12px gutter, the numbers the dialog had", async () => {
    const { popoverViewportOffset, popoverMaxHeight } = await import("@/lib/popover-clamp");
    expect(150 - 366 + popoverViewportOffset(150, 366, 390)).toBe(12);
    expect(popoverViewportOffset(900, 390, 1440)).toBe(0);
    expect(popoverMaxHeight(110, 844, 390)).toBe(722);
    expect(popoverMaxHeight(60, 900, 1440)).toBe(560);
    expect(popoverMaxHeight(400, 520, 390)).toBe(240);
  });

  it("shows Retry and Close inside the dialog-shaped frame", async () => {
    const { ModelPickerLoadErrorFrame } = await import("./ModelPicker");
    const { LazyBoundary } = await import("./LazyBoundary");
    const onDismiss = vi.fn();
    const boundary = new LazyBoundary({ children: null, inline: true, onRetry: vi.fn(), onDismiss,
      frame: (alert) => createElement(ModelPickerLoadErrorFrame, { root: { current: null }, contained: false, children: alert }) });
    boundary.state = { failed: true, broken: false };
    const html = renderToStaticMarkup(boundary.render() as ReactElement);
    expect(html).toContain("data-model-picker-load-error");
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="Choose model"');
    expect(html).toContain("This didn&#x27;t open");
    expect(html).toContain(">Try again</button>");
    expect(html).toMatch(/>Close<\/button>/);
  });

  it("takes focus like the dialog, and Close and Escape close it at once with focus back on the opener", () => {
    expect(picker).toContain('querySelector<HTMLButtonElement>("button")?.focus({preventScroll:true})');
    expect(picker).toContain("onDismiss={close}");
    expect(picker).toMatch(/const close=\(\)=>\{[^}]*setOpen\(false\);focusTrigger\(\);\}/);
    // Escape skips the clear-the-search step while the failure frame is shown: there is no search box.
    expect(picker).toContain("[data-model-picker-load-error]");
  });
});

// MAIN RULING 1115-NO-SILENT-CAP: browsing another engine must move the note with its rows.
const { store } = vi.hoisted(() => ({ store: { state: { instances: [] as unknown[], bots: [], engineNote: "", localOnlyEngines: [], config: null }, dispatch: vi.fn(), refreshInstances: async () => {} } }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => store,
  api: async () => ({}),
}));
const noop = () => {};
type Instance = ModelPickerDialogProps["instances"][number];
const engine = (instanceId: string, over: { driverKind?: string; displayName?: string; note?: string; models?: string[]; billing?: "subscription" | "metered"; authenticated?: boolean; state?: "available" | "unavailable"; reason?: string; capabilities?: object } = {}) => ({
  instanceId, driverKind: over.driverKind ?? (instanceId === "fuigo" ? "fuigoAgent" : "ompAgent"), displayName: over.displayName ?? instanceId, enabled: true, cli: "fixture-cli",
  snapshot: { state: over.state ?? "available", ...(over.billing ? { billing: over.billing } : {}), ...(over.authenticated === undefined ? {} : { authenticated: over.authenticated }), ...(over.reason ? { reason: over.reason } : {}) },
  capabilities: over.capabilities ?? {},
  models: { default: over.models?.[0] ?? "fixture/model", options: (over.models ?? ["fixture/model"]).map((id) => ({ id, label: id === "fixture/model" ? "Fixture model" : id })), ...(over.note ? { note: over.note } : {}) },
}) as unknown as Instance;
/** The menu as it opens for a bot on `selection`. */
function render(instances: Instance[], selection: { instanceId: string; model: string }, over: Partial<ModelPickerDialogProps> = {}) {
  store.state.instances = instances;
  const props: ModelPickerDialogProps = {
    bot: { id: "fixture-bot", name: "Fixture", modelSelection: selection } as ModelPickerDialogProps["bot"], shape: "columns", root: { current: null }, instances, connections: [], loaded: true,
    error: "", fleetError: "", refreshing: false, refresh: async () => {}, query: "", setQuery: noop, prefs: { favorites: [], recent: [] }, save: noop, selectedLabel: "Fixture model", locked: false, elsewhere: false, pick: noop, settings: noop, close: noop, ...over,
  };
  return renderToStaticMarkup(createElement(ModelPickerDialog, props));
}

it("keeps focus on Try again while it runs (busy, never disabled), so the layer Escape still closes the menu", () => {
  const broken = engine("omp", { state: "unavailable", reason: "It stopped at the start." });
  const button = (refreshing: boolean) => /<button[^>]*>(?:(?!<\/button>)[\s\S])*Try again/.exec(render([broken], { instanceId: "omp", model: "fixture/model" }, { refreshing }))![0].match(/^<button[^>]*>/)![0];
  expect(button(true)).toContain('aria-busy="true"');
  expect(button(true)).not.toMatch(/ disabled/);
  expect(button(false)).not.toContain("aria-busy");
});

describe("the notices, in one place", () => {
  const omp = engine("omp"), on = { instanceId: "omp", model: "fixture/model" };
  it("says nothing when there is nothing to say", () => {
    expect(render([omp], on)).not.toContain("data-picker-notes");
  });
  it("says the catalog's failure as the alert, and a fleet failure as a status line after it", () => {
    const both = render([omp], on, { error: "HTTP 502", fleetError: fleetLine });
    expect(both.indexOf('role="alert">HTTP 502')).toBeGreaterThan(0);
    expect(both.indexOf("data-model-picker-fleet-error")).toBeGreaterThan(both.indexOf('role="alert"'));
    expect(both.indexOf('role="status" data-model-picker-fleet-error')).toBeGreaterThan(both.indexOf('role="alert"'));
    expect(both).toContain(fleetLine);
    const fleet = render([omp], on, { fleetError: fleetLine });
    expect(fleet).toContain('role="status" data-model-picker-fleet-error');
    expect(fleet).not.toContain('role="alert"');
    expect(fleet).toContain(fleetLine);
    expect(fleet).toContain("data-model-choice");
  });
  it("keeps a choice no list has any more, and says so only once the lists are read", () => {
    const gone = { instanceId: "omp", model: "gone" };
    expect(render([omp], gone, { selectedLabel: "Gone" })).toContain("Fixture still uses Gone, which is not in this list now.");
    expect(render([omp], gone, { loaded: false })).not.toContain("data-current-unavailable");
    expect(render([omp], on)).not.toContain("data-current-unavailable");
  });
  it("a running turn locks every model and the effort, with one line that says why; the lists stay open", () => {
    const effort = engine("omp", { capabilities: { effortLevels: ["low", "high"] } });
    const free = render([effort], on, { threadId: "t" }), locked = render([effort], on, { threadId: "t", locked: true });
    expect(free).not.toContain("data-thread-model-busy");
    expect(free).not.toMatch(/<button[^>]*data-model-choice[^>]* disabled/);
    expect(locked).toContain("Fixture is working. Stop it or wait for the answer, then change the model or effort.");
    for (const row of locked.match(/<button[^>]*data-model-choice[^>]*>/g)!) expect(row).toContain("disabled");
    expect(locked).toMatch(/<fieldset[^>]*disabled/);
    expect(locked).toMatch(/<button[^>]*role="tab"(?![^>]*disabled)[^>]*>/);
  });
});

describe("the engines column", () => {
  const claude = engine("claude", { driverKind: "claudeAgent", displayName: "Claude", billing: "subscription", models: ["claude-opus-5-6"] });
  const codex = engine("codex", { driverKind: "codex", displayName: "Codex", billing: "subscription", models: ["gpt-6.1-sol"] });
  const grok = engine("grok", { driverKind: "grokAgent", displayName: "Grok", authenticated: false });
  const tabs = (html: string) => [...html.matchAll(/<button[^>]*data-account="([^"]+)"[\s\S]*?<\/button>/g)].map((match) => [match[1], match[0].replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]*>/g, "|").split("|").filter(Boolean).join(" / ")]);
  it("names each engine once, with its mark, readiness and which one is in use", () => {
    const html = render([claude, codex, grok], { instanceId: "claude", model: "claude-opus-5-6" });
    expect(tabs(html)).toEqual([["engine:fuigo", "Fuigo / Recommended / Connect Flux Router"], ["engine:claude", "Claude / In use"], ["engine:codex", "ChatGPT / Ready"], ["engine:grok", "Grok / Sign in on your computer"]]);
    for (const row of html.match(/<button[^>]*data-account=[\s\S]*?<\/button>/g)!) expect(row).toContain("<svg");
    expect(html.match(/role="tab" aria-selected="true"/g)).toHaveLength(1);
    expect(html.match(/data-in-use/g)).toHaveLength(1);
  });
  it("two sign-ins of one engine stay two accounts, each under its own name", () => {
    const work = engine("claude-work", { driverKind: "claudeAgent", displayName: "Claude work", billing: "metered", models: ["claude-opus-5-6"] });
    expect(tabs(render([claude, work], { instanceId: "claude", model: "claude-opus-5-6" })).slice(1)).toEqual([["engine:claude", "Claude / In use"], ["engine:claude-work", "Claude work / Ready"]]);
  });
  it("two ChatGPT sign-ins keep their own names too, in the list, in the search and on the button; one with no name of its own is ChatGPT", () => {
    const work = engine("codex-work", { driverKind: "codex", displayName: "Codex work", billing: "subscription", models: ["gpt-6.1-sol"] });
    const on = { instanceId: "codex-work", model: "gpt-6.1-sol" };
    expect(tabs(render([codex, work], on)).slice(1)).toEqual([["engine:codex", "ChatGPT / Ready"], ["engine:codex-work", "Codex work / In use"]]);
    const found = render([codex, work], on, { query: "sol" });
    expect(found).toContain("ChatGPT · with your ChatGPT plan");
    expect(found).toContain("Codex work · with your Codex work plan");
    expect([modelChip(on, [codex, work], []).pays, modelChip({ ...on, instanceId: "codex" }, [codex, work], []).pays]).toEqual(["Codex work subscription", "ChatGPT subscription"]);
  });
  it("an engine that does not start says so", () => {
    const broken = engine("omp", { displayName: "OMP", state: "unavailable", reason: "It stopped at the start." });
    expect(tabs(render([broken], { instanceId: "claude", model: "x" })).at(-1)).toEqual(["engine:omp", "O / OMP / Not working"]);
  });
  it.each(["columns", "column"] as const)("names the chat scope in the %s model picker", shape => {
    const html = render([claude], { instanceId: "claude", model: "claude-opus-5-6" }, { threadId: "chat", shape });
    expect(html).toContain("Only this chat");
    expect(html).not.toContain("Fixture runs on");
  });
  it("nothing beside who it is for, as drawn, and one row for one more account", () => {
    const html = render([claude], { instanceId: "claude", model: "claude-opus-5-6" });
    expect(/<div class="mp-head">[\s\S]*?<\/div>/.exec(html)![0]).toBe('<div class="mp-head"><span>Fixture runs on</span></div>');
    expect(html).toContain("data-add-account");
  });
});

describe("the rows", () => {
  const flux = { id: "flux-fixture", preset: "flux", label: "Flux Router", enabled: true, configured: true, protocol: "openai", catalog: { models: [], stale: false } } as unknown as PublicProviderConnection;
  it("draws three marks at most from the published rate, says them in words, and draws nothing where none is published", () => {
    const html = render([engine("fuigo", { models: ["flux-auto", "flux-pinned-claude-opus-5", "flux-pinned-ergo-1-0"] })], { instanceId: "fuigo", model: "flux-pinned-claude-opus-5" });
    const row = (id: string) => [...html.matchAll(/<button[^>]*data-model-key="([^"]*)"[\s\S]*?<\/button>/g)].find((match) => match[1]!.includes(id))![0];
    expect(row("claude-opus-5")).toContain('data-cost="3"');
    expect(row("claude-opus-5")).toContain("cost 3 of 3");
    expect(row("ergo-1-0")).not.toContain("data-cost");
    expect(row("ergo-1-0")).toContain(PRICE_UNKNOWN);
    expect(row("flux-auto")).toContain("$ to $$$");
    // every mark says when the rates are from, and nothing in the list repeats it
    const marks = [...html.matchAll(/<span class="mp-cost"[^>]*>/g)].map(([mark]) => mark);
    expect(marks.length).toBeGreaterThanOrEqual(2);
    for (const mark of marks) expect(mark).toContain(`title="${priceBandNote()}"`);
    expect(html.replace(/<[^>]*>/g, "")).not.toContain("Bands are approximate");
  });
  it("a subscription's rows carry no price marks", () => {
    const html = render([engine("claude", { driverKind: "claudeAgent", displayName: "Claude", billing: "subscription", models: ["claude-opus-5"] })], { instanceId: "claude", model: "claude-opus-5" });
    expect(html).not.toContain("data-cost");
    expect(html).not.toContain("Bands are approximate");
  });
  it("says what a model can do in its hover, and never from a guess", () => {
    const sees = modelRow({ label: "Sonnet", pricing: priced(2, 10), contextWindow: 200_000, capabilities: { vision: true, tools: true }, recommended: true });
    expect(pickerRowTitle(sees)).toMatch(/200K context · Reads images · Uses tools · Recommended$/);
    // the engine that would run it does not pass pictures, so nothing contradicts
    expect(pickerRowTitle(sees, false)).not.toContain("Reads images");
    expect(pickerRowTitle(modelRow({ label: "Quiet", pricing: priced(2, 10) }))).not.toMatch(/Reads|Uses|cannot/);
  });
  it("H145 A7: one Flux Standard, with the fetched list's tools and age and the engine's context", () => {
    const cached = { ...flux, id: "legacy-flux", catalog: { stale: true, models: [{ id: "flux-standard", label: "Flux Standard", connectionId: "legacy-flux", preset: "flux", enabled: true, chatEligible: true, capabilities: { chat: true, tools: true, vision: false }, outputModalities: ["text"] }] } } as unknown as PublicProviderConnection;
    const grok = { instanceId: "grok", driverKind: "grok", displayName: "Grok", snapshot: { state: "available" }, models: { default: "flux-auto", options: [{ id: "flux-auto", label: "Flux Auto" }, { id: "flux-standard", label: "Flux Standard", contextWindow: 128_000 }] } } as AccountEngine;
    const models = accountModels([grok], [cached]);
    expect(models.filter((model) => model.modelId === "flux-standard")).toHaveLength(1);
    const { accounts } = modelAccounts([grok], [cached], models, { instanceId: "grok", model: "flux-auto" });
    const row = accountRows(accounts[0]!, models, { favorites: [], currentKey: "" }).find((entry) => entry.model.modelId === "flux-standard")!;
    expect(row.route.selection).toEqual({ instanceId: "grok", model: "flux-standard" });
    expect(pickerRowTitle(row.route)).toMatch(/128K context · Uses tools$/);
    expect(row.route.stale).toBe(true);
    // it does not see pictures, and what is said of its age is the list's, once
    expect(pickerRowTitle(row.route)).not.toContain("Reads images");
    expect(render([{ ...grok, driverKind: "qwenAgent" } as unknown as Instance], { instanceId: "grok", model: "flux-auto" }, { connections: [cached] }).match(/data-stale-catalog/g)).toHaveLength(1);
    // both ways to run it are kept, the engine's own first
    expect(row.model.routes.map((route) => route.selection.connectionId)).toEqual([undefined, "legacy-flux"]);
  });
  it.each([
    ["a non-Flux connection listing the Standard tier id", [["fixture-other", "openai"]], 2],
    ["two Flux connections", [["fixture-flux-a", "flux"], ["fixture-flux-b", "flux"]], 3],
  ] as const)("H145 I3: %s leaves the native Standard row unmerged, with its own context, no pictures and no age", (_name, routes, visible) => {
    const grok = { instanceId: "grok", driverKind: "grok", displayName: "Grok", snapshot: { state: "available" }, models: { default: "flux-auto", options: [{ id: "flux-auto", label: "Flux Auto" }, { id: "flux-standard", label: "Flux Standard", contextWindow: 128_000 }] } } as AccountEngine;
    const connections = routes.map(([id, preset]) => ({ ...flux, id, preset, catalog: { stale: true, models: [{ id: "flux-standard", label: "Flux Standard", connectionId: id, preset, enabled: true, contextWindow: 999_000, chatEligible: true, capabilities: { chat: true, tools: true, vision: true }, outputModalities: ["text"] }] } }) as unknown as PublicProviderConnection);
    const models = accountModels([grok], connections), { accounts } = modelAccounts([grok], connections, models, { instanceId: "grok", model: "flux-auto" });
    const rows = accounts.flatMap((account) => accountRows(account, models, { favorites: [], currentKey: "" })).filter((entry) => entry.route.selection.model === "flux-standard");
    expect(rows).toHaveLength(visible);
    const native = rows.find((entry) => !entry.route.selection.connectionId)!;
    expect(native.model.routes).toHaveLength(1);
    expect(native.route.stale).toBeFalsy();
    expect(pickerRowTitle(native.route)).toContain("128K context");
    expect(pickerRowTitle(native.route)).not.toContain("Reads images");
  });
  // Fuigo's list gives a name only. One with a provider in front (`chatgpt/…`) runs on the owner's own sign-in or gateway, not on the Flux key.
  it("a model Fuigo runs on another sign-in is never called Flux credit, nor given another payer", () => {
    const ids = ["chatgpt/gpt-5.5", "xai/grok-4", "openai-key/gpt-5.5", "my-gateway/gpt-5.5"], fuigo = engine("fuigo", { displayName: "Fuigo", models: ["flux-auto", ...ids] });
    const models = accountModels([fuigo as unknown as AccountEngine], []);
    expect(Object.fromEntries(models.map((model) => [model.modelId, [model.account, model.payer]]))).toMatchObject({ "flux-auto": ["flux", "flux"], ...Object.fromEntries(ids.map((id) => [id, ["through:Fuigo", "through"]])) });
    const html = render([fuigo], { instanceId: "fuigo", model: ids[0]! }).replace(/<[^>]*>/g, "|");
    expect(html).toContain("Set up inside Fuigo");
    expect(html).not.toMatch(/Paid with Flux credit|your own provider|you pay/i);
  });
  // The engine's list gives a name only. The owner's own settings file can give any of these names to a gateway with its own key; the
  // server reads which (drivers/acp/fuigo.ts otherService), and "all" when a setting it cannot follow could move every one of them.
  it("a name the owner's Fuigo settings send to another service never says Flux credit, nor who pays instead", () => {
    const ids = ["flux-fixture", "flux-pinned-gpt-5-6", "gpt-5.6"], fuigo = engine("fuigo", { displayName: "Fuigo", models: ["flux-auto", ...ids] }) as Instance;
    const ways = (otherService?: "all" | string[]) => Object.fromEntries(accountModels([{ ...fuigo, models: { ...fuigo.models, otherService } } as unknown as AccountEngine], []).map((model) => [model.modelId, model.payer]));
    expect(ways()).toEqual({ "flux-auto": "flux", "flux-fixture": "flux", "flux-pinned-gpt-5-6": "flux", "gpt-5.6": "flux" });
    expect(ways(ids)).toEqual({ "flux-auto": "flux", "flux-fixture": "through", "flux-pinned-gpt-5-6": "through", "gpt-5.6": "through" });
    expect(Object.values(ways("all"))).toEqual(["through", "through", "through", "through"]);
    const sent = { ...fuigo, models: { ...fuigo.models, otherService: ids } } as Instance;
    // the last one is saved on the bot and is not on the list just now
    for (const model of [...ids, "flux-off-the-list"]) {
      const engines = [{ ...sent, models: { ...sent.models, otherService: [...ids, "flux-off-the-list"] } } as Instance], on = { instanceId: "fuigo", model };
      expect(modelChip(on, engines, []).pays).toBe("through Fuigo");
      const words = render(engines, on).replace(/<[^>]*>/g, "|");
      expect(words).toContain("Set up inside Fuigo");
      expect(words).not.toMatch(/Paid with Flux credit|your own provider|you pay/i);
      if (model !== "flux-off-the-list") expect([...render(engines, on, { query: model }).matchAll(/<small data-row-pays[^>]*>([^<]*)</g)].map(([, line]) => line)).toEqual(["Fuigo · set up inside Fuigo"]);
    }
  });
  it("two Flux connections are two accounts: neither borrows the other's catalog", () => {
    const connections = ["a", "b"].map((id) => ({ ...flux, id })), fuigo = engine("fuigo", { models: ["flux-auto"] }) as unknown as AccountEngine;
    const models = accountModels([fuigo], connections);
    expect(models.filter((model) => model.modelId === "flux-standard").map((model) => model.account).sort()).toEqual(["connection:a", "connection:b"]);
  });
  it("the program that serves a model is not its maker: an unknown one gets the neutral mark, Meta's own keep theirs", () => {
    const maker = (id: string, label = `${id} · Ollama`) => makerOf({ selection: { instanceId: "pi", model: `ollama::${id}` }, label });
    expect(["pebble", "helper:latest", "nemotron"].map((id) => maker(id))).toEqual([undefined, undefined, undefined]);
    expect(["llama3.3", "codellama:7b", "qwen3"].map((id) => maker(id))).toEqual(["meta", "meta", "qwen"]);
  });
  it("a local row names its server and its tools test, and warns only on a failed one", () => {
    const local = modelRow({ label: "Local", group: "Local models", localServer: "llama.cpp on fixture-server" });
    expect(rowNote(local)).toEqual({ text: "llama.cpp on fixture-server · Not tested yet", warning: "" });
    expect(rowNote({ ...local, localTools: "failed" })).toEqual({ text: "llama.cpp on fixture-server", warning: "Tools test failed: chat only, not usable for bot work" });
    expect(pickerRowTitle(local)).toBe("");
  });
});

describe("browsed engine catalog notices", () => {
  it("retains the cap from fake CLI discovery through registry filtering into the browsed picker", async () => {
    const { resolveOmpModels } = await import("../../server/drivers/acp/omp.ts");
    const { ProviderRegistry } = await import("../../server/harness/registry.ts");
    const { makeFakeDriver } = await import("../../server/testing/fake-driver.ts");
    const catalog = await resolveOmpModels({ ...process.env,
      FAKE_ACP_MODELS: ["flux-auto", ...Array.from({ length: 129 }, (_, index) => `fixture/model-${index}`)].join(","),
    }, { cli: fileURLToPath(new URL("../../server/testing/fake-acp-cli.ts", import.meta.url)) });
    const fake = makeFakeDriver({ kind: "ompAgent" });
    Object.assign(fake.driver, { models: catalog });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ omp: { driver: "ompAgent" } });
    try {
      const [omp] = await registry.describe();
      expect(omp.models.options.some(option => option.id === "flux-auto")).toBe(false);
      const markup = render([omp as unknown as Instance, engine("fuigo")], { instanceId: "omp", model: "fixture/model-1" });
      expect(markup).toContain("Showing 128 of 130 models.");
      expect(pickerModels(omp, []).map(row => row.selection.model)).toContain("fixture/model-1");
      // The renderer title-cases this fixture ID through resolveModelLabel.
      expect(markup).toContain(">Model 1<");
    } finally {
      await registry.disposeAll();
    }
  });
  it("shows a capped list's note with that list, and never on another account", () => {
    const fuigo = engine("fuigo", { models: ["flux-auto"] }), omp = engine("omp", { note: "Showing 128 of 130 models." });
    expect(render([fuigo, omp], { instanceId: "omp", model: "fixture/model" })).toContain("Showing 128 of 130 models.");
    expect(render([fuigo, omp], { instanceId: "fuigo", model: "flux-auto" })).not.toContain("data-model-catalog-note");
  });
});
