// The Local rail in the model picker (0.1.52 LM2, spec V3).
//
// Two things were invisible before this. A local row said only the model id, so
// two machines serving the same model were indistinguishable — you picked one
// and found out which by watching a fan spin up. And when no local server was
// running the rail vanished entirely, which is how a feature that exists in
// Murage, and in upstream, stayed unknown to everyone who did not already have
// a server on the exact loopback port Murage guessed.
import { beforeAll, describe, expect, it } from "vitest";

import { FLUX_SHIPPED_MODELS } from "../../shared/flux-models.ts";
import { FUIGO_SIGN_IN_SENTENCES, fuigoSignInOf } from "../../shared/fuigo-sign-in.ts";
import { plainError } from "./plain-error.ts";
import {
  CHOOSE_ENGINE_OPTION,
  ENGINE_DISABLED_SUFFIX,
  PICKER_ZONES,
  engineFamilies,
  engineFamilyHeader,
  engineMenuFamilies,
  engineMenuKey,
  engineMenuOptions,
  orderedPickerModels,
  pickerHeadings,
  pickerZone,
  pickerCountLine,
  pickerEmptyState,
  localPickerRows,
  localRowLabel,
  localRowNote,
  localToolsWarning,
  showNoLocalServerRow,
} from "./provider-model-picker-dialog";
import {
  CUSTOM_MODELS_GROUP,
  LOCAL_MODELS_GROUP,
  NO_LOCAL_SERVER_ROW,
  NO_MODEL_CHOSEN,
  pickerTriggerTitle,
  contextLabel,
  pickerModels,
  pickerConnectionsToRefresh,
  unavailableSelectionLabel,
  type PickerEngine,
  type PickerModel,
} from "./provider-model-picker";
import type { PublicProviderConnection } from "../../shared/provider-connections";
import { FLUX_PINNED_MODELS } from "../../shared/flux-models";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { preloadModelMetadata } from "./model-metadata";
// The snapshot is its own chunk since 1.0.18 (BUNDLE-HEADROOM-1018); these tests read it.
beforeAll(() => preloadModelMetadata());
// The chip and its lazy dialog (1.0.19 slice P) are one picker: read both.
const pickerSource = ["../components/ModelPicker.tsx", "../components/ModelPickerDialog.tsx"].map((file) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8")).join("\n");

function fluxConnection(): PublicProviderConnection {
  const ids=["flux-auto","flux-reasoning","flux-standard","flux-fast","flux-pinned-glm-5-3","future-vendor-choice"];
  return {id:"flux-account",preset:"flux",label:"Flux Router",enabled:true,configured:true,revision:"r1",baseUrl:"https://api.fluxrouter.ai/v1",protocol:"openai",state:"catalog-ready",
    catalog:{connectionId:"flux-account",fetchedAt:1000,stale:false,assurance:"catalog-only",models:[
      ...ids.map(id=>({connectionId:"flux-account",preset:"flux" as const,id,label:id,enabled:true,chatEligible:true,capabilities:{chat:true},outputModalities:["text"]})),
      {connectionId:"flux-account",preset:"flux",id:"future-visual-arm",label:"Visual",enabled:true,chatEligible:false,capabilities:{chat:false},outputModalities:["image"]},
    ]}};
}
it("offers the full authoritative Flux chat list on every already-supported connection engine",()=>{
  const connection=fluxConnection();
  for(const driverKind of ["claudeAgent","codex","qwenAgent","hermesAgent","fuigoAgent","grok","openai-compat"]){
    const instance:PickerEngine={instanceId:driverKind,driverKind,displayName:driverKind,snapshot:{state:"available",authenticated:false},models:{default:"native",options:[]}};
    const rows=pickerModels(instance,[connection]);
    // H145: every listed chat model, plus every tier and pin Murage ships (the one listed id outside that list adds one row).
    const ordered=["flux-auto","flux-reasoning","flux-standard","flux-fast",...FLUX_PINNED_MODELS,"future-vendor-choice"];
    expect(rows.map(row=>row.selection)).toEqual(ordered.map(model=>({instanceId:driverKind,connectionId:connection.id,model})));
  }
});

it("keeps Flux Auto first and recommended on Fuigo alongside the new named pins", () => {
  const pins = [
    { id: "flux-pinned-gemini-4-neon", label: "Gemini 4 Neon" },
    { id: "flux-pinned-gpt-6-2-sol", label: "GPT-6.2 Sol" },
    { id: "flux-pinned-gpt-6-2-astra", label: "GPT-6.2 Astra" },
  ];
  const instance: PickerEngine = {
    ...engine([]),
    instanceId: "fuigo",
    driverKind: "fuigoAgent",
    displayName: "Fuigo",
    models: {
      default: "flux-auto",
      options: [...pins.map(({ id }) => ({ id, label: id })), { id: "flux-auto", label: "Flux Auto" }],
    },
  };
  const rows = orderedPickerModels(pickerModels(instance, []), "", [], []);
  expect(rows.map(({ selection, label }) => ({ id: selection.model, label }))).toEqual([
    { id: "flux-auto", label: "Flux Auto" },
    ...pins,
  ]);
  expect(rows.filter(row => row.recommended).map(row => row.selection.model)).toEqual(["flux-auto"]);
  expect(rows.slice(1).map(row => pickerZone(row, [], []))).toEqual(pins.map(() => "Flux pinned models"));
});

it("refreshes cold Flux cache on open without retrying failures or refreshing unrelated providers",()=>{
  const warm=fluxConnection(),cold={...warm,catalog:{...warm.catalog,fetchedAt:undefined,models:[]}};
  const failed={...cold,id:"failed",catalog:{...cold.catalog,error:{code:"offline" as const,message:"Unavailable"}}};
  const other={...cold,id:"other",preset:"openai" as const};
  expect(pickerConnectionsToRefresh([warm,cold,failed,other,{...cold,id:"disabled",enabled:false}],false)).toEqual([cold]);
  expect(pickerConnectionsToRefresh([warm,failed,other],true)).toEqual([warm,failed,other]);
});

function engine(options: PickerEngine["models"]["options"]): PickerEngine {
  return {
    instanceId: "pi",
    driverKind: "piAgent",
    displayName: "pi",
    snapshot: { state: "available", authenticated: true },
    models: { default: options[0]?.id ?? "", options },
  };
}

describe("a sign-in Fuigo cannot use yet", () => {
  it("the refusal is about Fuigo's own sign-in only, and offers the connected plan, which does work", () => {
    expect(FUIGO_SIGN_IN_SENTENCES).toEqual({
      chatgpt: "Fuigo's own ChatGPT sign-in doesn't work here yet. Choose Codex, a GPT model under Flux Router, or a ChatGPT plan model.",
      xai: "Fuigo's own xAI sign-in doesn't work here yet. Choose a Grok model under Flux Router, or a Grok plan model.",
    });
  });
  it("the refusal names models that are really on Fuigo's list, and only for its two sign-ins", () => {
    expect(["chatgpt/gpt-5.5", "xai/grok-4", "xai-key/grok-4", "openai-key/x", "chatgpt", "constructor/x", ""].map(fuigoSignInOf)).toEqual(["chatgpt", "xai", null, null, null, null, null]);
    for (const family of ["gpt", "grok"]) expect(FLUX_SHIPPED_MODELS.some(id => id.startsWith(`flux-pinned-${family}-`))).toBe(true);
    expect(plainError(FUIGO_SIGN_IN_SENTENCES.chatgpt).line).toBe(FUIGO_SIGN_IN_SENTENCES.chatgpt);
    expect(plainError(`error: ${FUIGO_SIGN_IN_SENTENCES.xai}`).line).toBe(FUIGO_SIGN_IN_SENTENCES.xai);
  });
});

describe("a local row names its machine (spec V3)", () => {
  const rows = pickerModels(
    engine([
      { id: "srv_abcdefgh::qwen3.8-27b", label: "qwen3.8-27b · llama.cpp on fixture-server", custom: true, localServer: "llama.cpp on fixture-server" },
      { id: "ollama::qwen3.8-27b", label: "qwen3.8-27b · Ollama", custom: true, localServer: "Ollama", localTools: "failed" },
      { id: "gpt-5", label: "GPT-5" },
    ]),
    [],
  );

  it("groups every local model under the one name this feature has", () => {
    expect(localPickerRows(rows).map((row) => row.selection.model)).toEqual([
      "srv_abcdefgh::qwen3.8-27b",
      "ollama::qwen3.8-27b",
    ]);
    expect(localPickerRows(rows).every((row) => row.group === LOCAL_MODELS_GROUP)).toBe(true);
    expect(rows.find((row) => row.selection.model === "gpt-5")?.group).toBe("Engine models");
  });

  it("keeps a cloud row an engine carries as custom out of the Local rail", () => {
    // Pi lists groq models as custom rows and openai-compat ships OpenRouter
    // defaults the same way. Neither is a local model; under the Local models
    // heading they would be a lie, and they would hide the rail's own empty
    // state on exactly the engines that carry them.
    const cloudy = pickerModels(
      engine([
        { id: "groq/llama-3.3-70b-versatile", label: "Llama 3.3 70B", custom: true, provider: "groq" },
        { id: "srv_abcdefgh::qwen3.8-27b", label: "qwen3.8-27b", custom: true, localServer: "llama.cpp on fixture-server" },
      ]),
      [],
    );
    expect(localPickerRows(cloudy).map((row) => row.selection.model)).toEqual(["srv_abcdefgh::qwen3.8-27b"]);
    expect(cloudy.find((row) => row.selection.model === "groq/llama-3.3-70b-versatile")?.group).toBe(CUSTOM_MODELS_GROUP);
    expect(localPickerRows(pickerModels(engine([{ id: "groq/llama-3.3-70b-versatile", label: "Llama 3.3 70B", custom: true, provider: "groq" }]), []))).toEqual([]);
  });

  it("shows model then server, and does not repeat the server when the label already has it", () => {
    const [llama] = localPickerRows(rows);
    expect(localRowLabel(llama!)).toBe("qwen3.8-27b · llama.cpp on fixture-server");
    expect(localRowLabel({ ...llama!, label: "qwen3.8-27b" })).toBe("qwen3.8-27b · llama.cpp on fixture-server");
  });

  it("keeps the server on the row so two machines serving one model stay apart", () => {
    expect(localPickerRows(rows).map((row) => row.localServer)).toEqual(["llama.cpp on fixture-server", "Ollama"]);
  });

  it("says on the second line what the test found, and reads a 64K window as 64K", () => {
    const [llama, ollama] = localPickerRows(rows);
    expect(localRowNote({ ...llama!, localTools: "pass" })).toBe("Tools work");
    expect(localRowNote({ ...llama!, localTools: "partial" })).toBe("Tools work, with gaps");
    // the warning line carries a failure; the note does not say it twice
    expect(localRowNote(ollama!)).toBe("");
    expect(localRowNote(llama!)).toBe("Not tested yet");
    expect(localRowNote(rows.find((row) => row.selection.model === "gpt-5")!)).toBe("");
    // the same number the Local models card shows as "64K context loaded"
    expect(contextLabel(65_536)).toBe("64K context");
    expect(contextLabel(131_072)).toBe("128K context");
    expect(contextLabel(200_000)).toBe("200K context");
    // cloud catalogs report decimal windows (server/provider-connections context_length): never a binary K
    expect(contextLabel(128_000)).toBe("128K context");
    expect(contextLabel(163_840)).toBe("164K context");
    expect(contextLabel(256_000)).toBe("256K context");
    expect(contextLabel(32_768)).toBe("32K context");
    expect(contextLabel(0)).toBe("");
  });

  it("marks a model whose tool test failed, and accuses an untested one of nothing", () => {
    const [llama, ollama] = localPickerRows(rows);
    expect(localToolsWarning(llama!)).toBe("");
    expect(localToolsWarning(ollama!)).toContain("Tools test failed");
    expect(localToolsWarning({ ...llama!, localTools: "partial" })).toContain("gaps");
  });
});

describe("local rows on openai-compat (every model listed, tools sent)", () => {
  it("lists a failed-test model and says what still works instead of warning it off", () => {
    const compat: PickerEngine = {
      instanceId: "openaiCompat", driverKind: "openai-compat", displayName: "OpenAI-compatible",
      snapshot: { state: "available", authenticated: true },
      models: { default: "ollama::companion:latest", options: [
        { id: "ollama::companion:latest", label: "companion:latest · Ollama", custom: true, localServer: "Ollama", localTools: "failed" },
      ] },
    };
    const [row] = pickerModels(compat, []);
    expect(row).toMatchObject({ group: LOCAL_MODELS_GROUP, anyModel: true, localTools: "failed" });
    expect(localToolsWarning(row!)).toContain("still chats here");
    expect(localToolsWarning(row!)).not.toMatch(/sends no tools|not usable/);
    // an untested or passing local row on openai-compat carries no warning at all
    expect(localToolsWarning({ ...row!, localTools: undefined })).toBe("");
    expect(localToolsWarning({ ...row!, localTools: "pass" })).toBe("");
    // The same model on a tools engine keeps the agent-work warning.
    const [onFuigo] = pickerModels({ ...compat, instanceId: "fuigo", driverKind: "fuigoAgent" }, []);
    expect(onFuigo!.anyModel).toBeUndefined();
    expect(localToolsWarning(onFuigo!)).toContain("Tools test failed");
    // the grok API driver never marks a row: it has no local endpoint
    const [onGrok] = pickerModels({ ...compat, instanceId: "grok", driverKind: "grok" }, []);
    expect(onGrok!.anyModel).toBeUndefined();
  });
});

describe("a pick that outlived its server", () => {
  it("names the model and the fact on the chip, never the raw picker id", () => {
    expect(unavailableSelectionLabel("srv_abcdefgh::qwen3.8-27b")).toBe("qwen3.8-27b · local server unavailable");
    expect(unavailableSelectionLabel("ollama::qwen3.8-27b:latest")).toBe("qwen3.8-27b:latest · local server unavailable");
    expect(unavailableSelectionLabel("gpt-5")).toBe("gpt-5");
    // a cloud pick that dropped out of its catalog is not a local server: never accuse it of being one
    expect(unavailableSelectionLabel("flux::flux-auto")).toBe("flux::flux-auto");
    expect(unavailableSelectionLabel("openrouter::anthropic/claude-sonnet-4")).toBe("openrouter::anthropic/claude-sonnet-4");
    expect(unavailableSelectionLabel("lmstudio::qwen")).toBe("qwen · local server unavailable");
  });
});

describe("the rail is a state, not an absence", () => {
  it("has one row to show when this computer has no local server at all", () => {
    const cloudOnly = engine([{ id: "gpt-5", label: "GPT-5" }]);
    const rows = pickerModels(cloudOnly, []);
    expect(localPickerRows(rows)).toEqual([]);
    expect(showNoLocalServerRow(cloudOnly, rows)).toBe(true);
    // The row the picker then renders says both what is true and where to fix it.
    expect(NO_LOCAL_SERVER_ROW).toContain("No local server detected");
    expect(NO_LOCAL_SERVER_ROW).toContain("Settings → Models");
  });

  it("drops the row as soon as a tools engine carries a local row", () => {
    const withServer = engine([
      { id: "gpt-5", label: "GPT-5" },
      { id: "srv_abcdefgh::qwen3.8-27b", label: "qwen3.8-27b", custom: true, localServer: "llama.cpp on fixture-server", localTools: "pass" },
    ]);
    expect(showNoLocalServerRow(withServer, pickerModels(withServer, []))).toBe(false);
  });

  it("never claims 'no local server' on openai-compat or the grok API", () => {
    // Neither is a local engine: grok never merges the Local models inject,
    // and openai-compat lists local rows (tools included) only as extras
    // beside the endpoint the owner named, so the row would be noise in a
    // cloud picker. Its Engines line says it works with local models.
    for (const driverKind of ["openai-compat", "grok"]) {
      const extrasOnly: PickerEngine = {
        ...engine([{ id: "qwen3.8-27b", label: "qwen3.8-27b", custom: true }]),
        instanceId: driverKind,
        driverKind,
      };
      const rows = pickerModels(extrasOnly, []);
      expect(rows.map((row) => row.group)).toEqual([CUSTOM_MODELS_GROUP]);
      expect(localPickerRows(rows)).toEqual([]);
      expect(showNoLocalServerRow(extrasOnly, rows)).toBe(false);
    }
  });

  it("has no rail at all on an engine that cannot use a local server, or before the engine loads", () => {
    const gemini: PickerEngine = { ...engine([{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }]), instanceId: "gemini", driverKind: "gemini" };
    expect(showNoLocalServerRow(gemini, pickerModels(gemini, []))).toBe(false);
    expect(showNoLocalServerRow(null, [])).toBe(false);
    expect(showNoLocalServerRow(undefined, [])).toBe(false);
  });
});

// ── The first-run picker ────────────────────────────────────────────────────
// A brand-new profile has no selection at all: server/index.ts defaultSelection
// deliberately returns {instanceId:"",model:""} rather than pinning a bot to an
// engine that cannot answer. Every one of these read as a fault report before:
// "0 compatible chat models", a blank engine box, and a chip that said
// "Unavailable engine · " with nothing after the separator.
describe("the picker with nothing configured", () => {
  it("never leaves a dangling separator in the chip tooltip", () => {
    expect(unavailableSelectionLabel("")).toBe(NO_MODEL_CHOSEN);
    expect(unavailableSelectionLabel("   ")).toBe(NO_MODEL_CHOSEN);
    const title = pickerTriggerTitle(undefined, unavailableSelectionLabel(""), undefined);
    expect(title).not.toMatch(/·\s*$/);
    expect(title).not.toContain("Unavailable engine");
    expect(title).toBe("No model chosen yet. Open this to pick one");
  });

  it("still names a genuinely unavailable engine, and still joins cleanly", () => {
    expect(pickerTriggerTitle(undefined, "gpt-5.6-sol", undefined)).toBe("Unavailable engine · gpt-5.6-sol");
    expect(pickerTriggerTitle("Claude", "Claude Sonnet 5", "My key")).toBe("Claude · Claude Sonnet 5 · My key");
    expect(pickerTriggerTitle("Claude", "Claude Sonnet 5", undefined)).toBe("Claude · Claude Sonnet 5");
  });

  it("counts models only once there is an engine to count them for", () => {
    expect(pickerCountLine(false, 0)).toBe("Pick an engine above to see the models it can run");
    expect(pickerCountLine(false, 0)).not.toMatch(/^0 /);
    expect(pickerCountLine(true, 0)).toBe("No models to choose here yet");
    expect(pickerCountLine(true, 1)).toBe("1 compatible chat model");
    expect(pickerCountLine(true, 7)).toBe("7 compatible chat models");
  });

  it("offers the engine select a row that says what it wants", () => {
    expect(CHOOSE_ENGINE_OPTION).toBe("Choose an engine");
  });

  it("answers the empty list with both next steps, including the local one", () => {
    const empty = pickerEmptyState(false, false);
    expect(empty).not.toBeNull();
    expect(empty!.title).toBe("No engine set up yet");
    expect(empty!.action).toBeTruthy();
    // showNoLocalServerRow needs an engine to be truthful, so it goes quiet
    // here; this is the only thing left that can mention a local model.
    expect(empty!.localAction).toBeTruthy();
    expect(showNoLocalServerRow(undefined, [])).toBe(false);
    // plain words only: no jargon, no config file, no terminal
    for (const copy of [empty!.title, empty!.body, empty!.action, empty!.localAction]) {
      expect(copy).not.toMatch(/config\.json|terminal|CLI|npm |install -g|~\//i);
    }
  });

  it("stands aside once an engine is chosen, or while the user is searching", () => {
    expect(pickerEmptyState(true, false)).toBeNull();
    expect(pickerEmptyState(false, true)).toBeNull();
  });
});

// ── The Engine control ────────────────────────────────────────────────────
// It used to be a native <select> whose every family was an <optgroup
// label={primary.displayName}> around options carrying that same displayName.
// One connection per driver is the normal case, so the list read
// "Claude / Claude / Codex / Codex …" — a header repeating its only row
// (Sean's screenshot, 2026-09-18).
function fleetEngine(instanceId: string, driverKind: string, displayName: string, enabled = true): PickerEngine {
  return { instanceId, driverKind, displayName, enabled, snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [] } };
}

describe("engineMenuFamilies", () => {
  it("gives a family of one no header, so its name is printed once", () => {
    const families = engineMenuFamilies([fleetEngine("claude", "claudeAgent", "Claude"), fleetEngine("codex", "codex", "Codex")]);
    expect(families.map(f => f.header)).toEqual(["", ""]);
    expect(families.flatMap(f => f.options.map(o => o.label))).toEqual(["Claude", "Codex"]);
    // The whole drawn text of the list, headers included: each name once.
    expect(families.flatMap(f => (f.header ? [f.header] : []).concat(f.options.map(o => o.label)))).toEqual(["Claude", "Codex"]);
  });

  it("keeps the header for a family that groups more than one connection, where it is the only thing telling them apart", () => {
    const families = engineMenuFamilies([
      fleetEngine("claude", "claudeAgent", "Claude"),
      fleetEngine("claude-work", "claudeAgent", "Claude · work account"),
      fleetEngine("codex", "codex", "Codex"),
    ]);
    expect(families[0]!.header).toBe("Claude");
    expect(families[0]!.options.map(o => o.label)).toEqual(["Claude", "Claude · work account"]);
    expect(families[1]!.header).toBe("");
  });

  it("keeps the disabled suffix on the row itself, where the old <option> carried it", () => {
    const [family] = engineMenuFamilies([fleetEngine("codex", "codex", "Codex", false)]);
    expect(ENGINE_DISABLED_SUFFIX).toBe(" · Disabled");
    expect(family!.options[0]!.label).toBe("Codex · Disabled");
    expect(family!.options[0]!.disabled).toBe(true);
  });

  it("flattens to the selectable rows only, so arrow keys never land on a header", () => {
    const instances = [fleetEngine("claude", "claudeAgent", "Claude"), fleetEngine("claude-work", "claudeAgent", "Claude · work"), fleetEngine("codex", "codex", "Codex")];
    expect(engineMenuOptions(instances).map(o => o.instance.instanceId)).toEqual(["claude", "claude-work", "codex"]);
  });
});

describe("engineFamilyHeader", () => {
  // One rule, two surfaces: the model picker's engine list and Settings →
  // Engines. Both used to draw a header that repeated its only row.
  const claude = fleetEngine("claude", "claudeAgent", "Claude");

  it("is empty for a family of one, because the header would repeat the row", () => {
    expect(engineFamilyHeader(claude, [claude])).toBe("");
  });

  it("is the family's name once it groups more than one connection", () => {
    const work = fleetEngine("claude-work", "claudeAgent", "Claude work");
    expect(engineFamilyHeader(claude, [claude, work])).toBe("Claude");
  });

  it("is the rule engineMenuFamilies itself uses, so the two surfaces cannot drift", () => {
    const work = fleetEngine("claude-work", "claudeAgent", "Claude work"), codex = fleetEngine("codex", "codex", "Codex");
    for (const family of engineFamilies([claude, work, codex])) {
      const menu = engineMenuFamilies([claude, work, codex]).find(f => f.key === family.primary.driverKind)!;
      expect(menu.header).toBe(engineFamilyHeader(family.primary, family.members));
    }
  });
});

describe("engineMenuKey", () => {
  const shut = { open: false, index: 0, count: 3 }, listing = { open: true, index: 0, count: 3 };

  it("opens on the keys a <select> opened on, landing on the current choice", () => {
    for (const key of ["ArrowDown", "ArrowUp", "Enter", " "]) expect(engineMenuKey(key, { ...shut, index: 2 })).toEqual({ type: "open", index: 2 });
    expect(engineMenuKey("Home", shut)).toEqual({ type: "open", index: 0 });
    expect(engineMenuKey("End", shut)).toEqual({ type: "open", index: 2 });
  });

  it("wraps on the arrows, the way the model rows below this control wrap", () => {
    expect(engineMenuKey("ArrowDown", listing)).toEqual({ type: "move", index: 1 });
    expect(engineMenuKey("ArrowUp", listing)).toEqual({ type: "move", index: 2 });
    expect(engineMenuKey("ArrowDown", { ...listing, index: 2 })).toEqual({ type: "move", index: 0 });
    expect(engineMenuKey("Home", { ...listing, index: 2 })).toEqual({ type: "move", index: 0 });
    expect(engineMenuKey("End", listing)).toEqual({ type: "move", index: 2 });
  });

  it("chooses on Enter or Space and closes on Escape or Tab", () => {
    expect(engineMenuKey("Enter", { ...listing, index: 1 })).toEqual({ type: "select", index: 1 });
    expect(engineMenuKey(" ", { ...listing, index: 1 })).toEqual({ type: "select", index: 1 });
    expect(engineMenuKey("Escape", listing)).toEqual({ type: "close" });
    expect(engineMenuKey("Tab", listing)).toEqual({ type: "close" });
  });

  it("leaves every other key, and a closed control's Escape, to the menu around it", () => {
    expect(engineMenuKey("a", listing)).toEqual({ type: "none" });
    expect(engineMenuKey("Escape", shut)).toEqual({ type: "none" });
    expect(engineMenuKey("ArrowDown", { open: false, index: 0, count: 0 })).toEqual({ type: "none" });
  });
});

// ── Zones and ranks, as a pair ────────────────────────────────────────────
// orderedPickerModels decides the ORDER; pickerZone decides the HEADING over
// each run. They are two ladders describing one partition, so a rank with no
// zone of its own does not fail loudly — its rows quietly fall through to
// row.group, and a later rank carrying that same group prints the heading a
// SECOND time with another heading in between. That is a name drawn twice,
// which is the defect this lane exists to fix, arriving from the ordering side.
const modelRow = (model: string, label: string, group: string, provider = "Fuigo"): PickerModel =>
  ({ key: JSON.stringify(["e", null, model]), selection: { instanceId: "e", model }, label, group, provider } as PickerModel);

describe("pickerZone", () => {
  const rows = { auto: modelRow("flux-auto", "Flux Auto", "Engine models"), star: modelRow("gpt-5", "GPT-5", "Engine models"), plain: modelRow("kimi-k2", "Kimi K2", "Engine models"), pinned: modelRow("flux-pinned-claude-opus-5", "Flux Pinned Claude Opus 5", "Flux Router", "flux") };

  it("heads the tiers, favourites and pinned routes, and leaves every other run to its own group", () => {
    // Was: Flux Auto / Favorites / Recent / group. The tiers now share one
    // heading, the pinned routes have their own, and Recent is no longer a
    // section — a recent model sits in its own group like any other.
    const favorites = [rows.star.key];
    expect(pickerZone(rows.auto, favorites, [])).toBe("Flux Router");
    expect(pickerZone(rows.star, favorites, [])).toBe("Favorites");
    expect(pickerZone(rows.pinned, favorites, [])).toBe("Flux pinned models");
    expect(pickerZone(rows.plain, favorites, [rows.plain.key])).toBe("Engine models");
    expect(PICKER_ZONES.map(zone => zone.name)).toEqual(["Flux Router", "Favorites", "Flux pinned models"]);
  });

  it("keeps a starred tier with the tiers, and a starred pinned route under Favorites, as the order does", () => {
    expect(pickerZone(rows.auto, [rows.auto.key], [])).toBe("Flux Router");
    expect(pickerZone(rows.pinned, [rows.pinned.key], [])).toBe("Favorites");
  });

  it("files a model bought through Flux under its own name with the pinned routes, not the tiers", () => {
    expect(pickerZone(modelRow("claude-opus-5", "Claude Opus 5", "Flux Router", "flux"), [], [])).toBe("Flux pinned models");
    expect(pickerZone(modelRow("flux::flux-fast", "Flux Fast", "Engine models"), [], [])).toBe("Flux Router");
  });
});

// The order Sean specified for a bot on the Claude engine: the four Flux
// Router tiers cheapest-first, then the engine's own models, then the Flux
// pinned routes, then every other provider.
describe("the picker's section order", () => {
  const conn = (connectionId: string, model: string, label: string, group: string, provider: string, contextWindow?: number): PickerModel =>
    ({ key: JSON.stringify(["claude", connectionId, model]), selection: { instanceId: "claude", connectionId, model }, label, group, provider, ...(contextWindow ? { contextWindow } : {}) } as PickerModel);
  const native = (model: string, label: string): PickerModel =>
    ({ key: JSON.stringify(["claude", null, model]), selection: { instanceId: "claude", model }, label, group: "Engine models", provider: "Claude" } as PickerModel);
  const fleet = [
    conn("or", "openai/gpt-5", "GPT-5", "OpenRouter", "openrouter"),
    native("claude-sonnet-5", "Claude Sonnet 5"),
    conn("flux", "flux-pinned-claude-opus-5", "Flux Pinned Claude Opus 5", "Flux Router", "flux"),
    native("flux-reasoning", "Flux Reasoning"),
    native("claude-opus-5", "Claude Opus 5"),
    native("flux-fast", "Flux Fast"),
    native("flux-auto", "Flux Auto"),
    conn("flux", "flux-auto", "Flux Auto", "Flux Router", "flux", 1_000_000),
    native("flux-standard", "Flux Standard"),
  ];

  it("lists the tiers cheapest-first, then the engine's models, then pinned routes, then other providers", () => {
    const ordered = orderedPickerModels(fleet, "", [], []);
    expect(ordered.map(row => row.label)).toEqual([
      "Flux Auto", "Flux Fast", "Flux Standard", "Flux Reasoning",
      // MAIN RULING 1114-MODEL-ORDER: this unpriced engine fixture keeps its vendor order.
      "Claude Sonnet 5", "Claude Opus 5",
      "Flux Pinned Claude Opus 5",
      "GPT-5",
    ]);
    expect(pickerHeadings(ordered, [], [])).toEqual(["Flux Router", "Engine models", "Flux pinned models", "OpenRouter"]);
  });

  it("shows Flux Auto once when the engine offers it natively, and keeps the context size the hidden copy carried", () => {
    const autos = orderedPickerModels(fleet, "", [], []).filter(row => row.label === "Flux Auto");
    expect(autos).toHaveLength(1);
    expect(autos[0]!.selection.connectionId).toBeUndefined();
    expect(autos[0]!.contextWindow).toBe(1_000_000);
    // The input rows are the picker's memoised list and must not be mutated.
    expect(fleet.find(row => row.label === "Flux Auto" && !row.selection.connectionId)!.contextWindow).toBeUndefined();
  });

  it("keeps the connection's tier when the engine does not offer that tier natively", () => {
    const onlyConnection = [conn("flux", "flux-auto", "Flux Auto", "Flux Router", "flux"), native("claude-opus-5", "Claude Opus 5")];
    expect(orderedPickerModels(onlyConnection, "", [], []).map(row => row.label)).toEqual(["Flux Auto", "Claude Opus 5"]);
  });

  it("never hides the copy the user actually has selected", () => {
    const chosen = fleet.find(row => row.label === "Flux Auto" && row.selection.connectionId)!;
    const autos = orderedPickerModels(fleet, "", [], [], chosen.key).filter(row => row.label === "Flux Auto");
    expect(autos.map(row => row.key)).toContain(chosen.key);
  });

  it("keeps both copies when a second Flux connection may be a different account", () => {
    const second = conn("flux-2", "flux-auto", "Flux Auto", "Flux Router (work)", "flux");
    const autos = orderedPickerModels([...fleet, second], "", [], []).filter(row => row.label === "Flux Auto");
    expect(autos).toHaveLength(3);
  });

  it("applies the exact screenshot through the real picker adapter", () => {
    const rows = [
      ["fable-5", 50], ["fable-5-1", 50], ["fable-5-2", 50],
      ["haiku-4-5", 5], ["haiku-5-5", 0.5], ["opus-5", 25], ["opus-5-5", 25],
      ["sonnet-5", 15], ["sonnet-5-5", 15],
    ].map(([name, price]) => ({ ...native(`claude-${name}`, `Claude ${name}${name === "haiku-4-5" ? " (latest)" : ""}`), pricing: { outputPerMillion: Number(price), source: "fixture", updatedAt: 1 } }));
    const ordered = orderedPickerModels(rows, "", [], []);
    expect(ordered.map(row => row.selection.model)).toEqual([
      "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
      "claude-fable-5-1", "claude-fable-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5",
    ]);
    expect(ordered.at(-1)!.label).not.toContain("latest");
  });

  it.each([false, true])("preserves billing accounts for pinned and Favorites rows (favorites=%s)", starred => {
    const first = conn("personal", "flux-pinned-claude-fable-5-1", "Claude Fable 5.1", "Personal", "flux");
    const second = conn("work", first.selection.model, first.label, "Work", "flux");
    const favorites = starred ? [first.key, second.key] : [];
    for (const selected of [first, second]) {
      const ordered = orderedPickerModels([first, second, { ...first }], "", favorites, [], selected.key);
      expect(ordered.map(row => row.selection.connectionId)).toEqual(["personal", "work"]);
      expect(ordered.map(row => row.key)).toContain(selected.key);
      expect(new Set(ordered.map(row => row.label)).size).toBe(2);
    }
  });

  it("never hides a pinned route, even beside a native model of the same name", () => {
    expect(orderedPickerModels(fleet, "", [], []).some(row => row.selection.model === "flux-pinned-claude-opus-5")).toBe(true);
  });

  it("lifts a starred model above the engine's models but not above the tiers", () => {
    const star = fleet.find(row => row.label === "GPT-5")!;
    const ordered = orderedPickerModels(fleet, "", [star.key], []);
    expect(ordered.map(row => row.label).slice(0, 5)).toEqual(["Flux Auto", "Flux Fast", "Flux Standard", "Flux Reasoning", "GPT-5"]);
    expect(pickerHeadings(ordered, [star.key], [])).toEqual(["Flux Router", "Favorites", "Engine models", "Flux pinned models"]);
  });
});

describe("the picker's headings never repeat", () => {
  // Deliberately rank-agnostic: it names no rank and no constant. It drives
  // WHATEVER ladder orderedPickerModels currently has through WHATEVER ladder
  // pickerZone currently has, over a fleet that puts Flux routes, a star, a
  // recent and ordinary models in one group. If the two ladders ever stop
  // describing the same partition, a heading repeats and this fails.
  const fleet = [
    modelRow("flux-auto", "Flux Auto", "Engine models"),
    modelRow("flux-fast", "Flux Fast", "Engine models"),
    modelRow("flux-reasoning", "Flux Reasoning", "Engine models"),
    modelRow("gpt-5", "GPT-5", "Engine models"),
    modelRow("kimi-k2", "Kimi K2", "Engine models"),
    modelRow("claude-sonnet-5", "Claude Sonnet 5", "Engine models"),
    modelRow("gemini-3-pro", "Gemini 3 Pro", "Flux Router", "flux"),
  ];
  const favorites = [modelRow("gpt-5", "", "").key], recent = [modelRow("claude-sonnet-5", "", "").key];

  it("gives every rank a zone of its own, so no heading is drawn twice", () => {
    const headings = pickerHeadings(orderedPickerModels(fleet, "", favorites, recent), favorites, recent);
    expect(headings).toEqual([...new Set(headings)]);
  });

  it("still draws a heading for each run, not one heading for the whole list", () => {
    const headings = pickerHeadings(orderedPickerModels(fleet, "", favorites, recent), favorites, recent);
    expect(headings.length).toBeGreaterThan(1);
    // Was: first heading "Flux Auto", and a "Recent" heading present. The
    // tiers now share the "Flux Router" heading and Recent is not a section.
    expect(headings[0]).toBe("Flux Router");
    expect(headings).toContain("Favorites");
    expect(headings).toContain("Flux pinned models");
  });

  it("reports a heading drawn twice instead of hiding it — the guard above is only as honest as this fold", () => {
    // Hand-ordered so one group is split by another zone. A fold that
    // de-duplicated (rather than only collapsing consecutive runs) would make
    // the no-repeat assertion above vacuously true, so it is pinned here.
    const first = modelRow("a", "A", "Engine models"), starred = modelRow("b", "B", "Engine models"), later = modelRow("c", "C", "Engine models");
    expect(pickerHeadings([first, starred, later], [starred.key], [])).toEqual(["Engine models", "Favorites", "Engine models"]);
    // And a run really is collapsed: two adjacent rows of one zone, one heading.
    expect(pickerHeadings([first, later], [], [])).toEqual(["Engine models"]);
  });

  it("is the same fold the picker itself runs", () => {
    expect(pickerSource).toContain("const zone=pickerZone(row,prefs.favorites,prefs.recent);const heading=zone!==previousGroup;previousGroup=zone;");
  });
});


describe("catalog recommendations", () => {
  it.each([
    ["claudeAgent", "claude-sonnet-5", "claude-sonnet-5-5"],
    ["codex", "gpt-5.6-sol", "gpt-6.1-sol"],
  ])("marks only the current %s catalog default", (driverKind, oldModel, nextModel) => {
    const engine: PickerEngine = { instanceId: "native", driverKind, displayName: driverKind,
      snapshot: { state: "available" }, models: { default: nextModel,
        options: [oldModel, nextModel].map(id => ({ id, label: id })) } };
    expect(pickerModels(engine, []).filter(row => row.recommended).map(row => row.selection.model)).toEqual([nextModel]);
    // A live CLI's default wins, even when it differs from the offline recommendation.
    engine.models.default = oldModel;
    expect(pickerModels(engine, []).filter(row => row.recommended).map(row => row.selection.model)).toEqual([oldModel]);
  });
});

it("offers a typed OpenCode id through the ordinary picker rows and keeps its selected label", async () => {
  const { withTypedOpenCodeModels } = await import("./typed-opencode-models");
  const engine: PickerEngine = { instanceId: "oc", driverKind: "opencodeGo", displayName: "OpenCode", snapshot: { state: "available" }, models: { default: "venice/old", options: [{ id: "venice/old", label: "Old" }] } };
  const selection = { instanceId: "oc", model: "venice/old" };
  const added = withTypedOpenCodeModels(engine, selection, "venice/new");
  const rows = pickerModels(added, []);
  expect(rows.find(row => row.selection.model === "typed::venice/new")).toMatchObject({ label: "venice/new · typed by hand", selection: { instanceId: "oc", model: "typed::venice/new" } });
  expect(withTypedOpenCodeModels(engine, { ...selection, model: "typed::venice/new" }, "").models.options.at(-1)?.label).toBe("venice/new · typed by hand");
  for (const query of ["venice/old", "venice/a;id", "words"]) expect(withTypedOpenCodeModels(engine, selection, query)).toBe(engine);
  const fuigo = { ...engine, driverKind: "fuigo" };
  expect(withTypedOpenCodeModels(fuigo, selection, "venice/new")).toBe(fuigo);
});
