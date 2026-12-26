import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { OPENAI_IMAGE_MODELS } from "../shared/image-capabilities.ts";
import { MAX_AGE_DAYS, checkFreshness, lockedVersions, missingModels, readInputs, readSources } from "./model-freshness.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const NOW = Date.parse("2026-12-26T12:00:00Z");
const world = (change = {}) => ({
  record: {
    sources: { vendor: { url: "https://vendor.example/models", checked: "2026-12-26", models: ["claude-opus-5-5", "claude-opus-5-6", "claude-saga-1"] } },
    lists: { claudeAgent: [{ source: "vendor", match: "family" }] },
    reasons: [],
    libraries: { checked: "2026-12-26", latest: { react: "19.3.1", zod: "4.0.0" } },
    ...change,
  },
  offered: { claudeAgent: ["claude-opus-5-6", "claude-opus-5-5"] },
  installed: { react: "19.3.1", zod: "4.0.0" },
  now: NOW,
});

describe("release check for the model lists", () => {
  it("passes when every newer model of a family we list is offered", () => {
    expect(checkFreshness(world())).toEqual({ problems: [], behind: [] });
  });

  it("fails on a missing newer model, and a reason line accepts exactly that one", () => {
    const old = { ...world(), offered: { claudeAgent: ["claude-opus-5-5"] } };
    expect(checkFreshness(old).problems).toEqual(["claudeAgent: claude-opus-5-6 is published (https://vendor.example/models) and not offered"]);
    const line = { list: "claudeAgent", id: "claude-opus-5-6", why: "the installed command-line version refuses it" };
    expect(checkFreshness({ ...old, record: { ...old.record, reasons: [line] } }).problems).toEqual([]);
    expect(checkFreshness({ ...old, record: { ...old.record, reasons: [{ ...line, why: " " }] } }).problems).toHaveLength(1);
    expect(checkFreshness({ ...old, record: { ...old.record, reasons: [{ ...line, list: "codex" }] } }).problems).toHaveLength(1);
  });

  it("holds a list that follows an engine's own list to every model in it", () => {
    const engine = world({ lists: { claudeAgent: [{ source: "vendor", match: "all" }] } });
    expect(checkFreshness(engine).problems).toEqual([expect.stringContaining("claude-saga-1")]);
  });

  it(`fails when a list or the libraries were read more than ${MAX_AGE_DAYS} days ago, or never`, () => {
    const day = 86_400_000;
    expect(checkFreshness({ ...world(), now: Date.parse("2026-12-26T00:00:00Z") + MAX_AGE_DAYS * day }).problems).toEqual([]);
    expect(checkFreshness({ ...world(), now: Date.parse("2026-12-26T00:00:00Z") + MAX_AGE_DAYS * day + 1 }).problems).toEqual([
      expect.stringMatching(/^vendor: last read 2026-12-26/), expect.stringMatching(/^libraries: last read 2026-12-26/)]);
    for (const checked of [undefined, "", "2027-03-01"]) {
      const source = { ...world().record.sources.vendor, checked };
      expect(checkFreshness(world({ sources: { vendor: source } })).problems, String(checked)).toHaveLength(1);
    }
  });

  it("fails on an empty record or a list that offers nothing instead of passing it", () => {
    expect(checkFreshness(world({ sources: { vendor: { ...world().record.sources.vendor, models: [] } } })).problems).toHaveLength(1);
    expect(checkFreshness({ ...world(), offered: {} }).problems).toHaveLength(1);
  });

  it("reads versions the way each vendor writes them", () => {
    expect(missingModels(["MiniMax-M3", "MiniMax-M4"], ["MiniMax-M2.7", "MiniMax-M5", "MiniMax-M5-Highspeed"], "family")).toEqual(["MiniMax-M5"]);
    expect(missingModels(["grok-4.7"], ["grok-4.6", "grok-4.10", "grok-5"], "family")).toEqual(["grok-4.10", "grok-5"]);
    expect(missingModels(["claude-haiku-4-5"], ["claude-haiku-4-5-20251001"], "family")).toEqual([]);
  });

  it("names the libraries that are behind without failing on them", () => {
    expect(checkFreshness({ ...world(), installed: { react: "19.1.0", zod: "4.0.0", fresh: "1.0.0" } })).toEqual({
      problems: [], behind: [{ name: "react", version: "19.1.0", latest: "19.3.1" }, { name: "fresh", version: "1.0.0", latest: "not in the record" }] });
  });
});

describe("reading the Cursor list again", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const page = "<a href=\"/build/agents-window/models/claude-opus-5-6\">x</a><td>GPT-6.2 Sol</td><td>Claude 4 Sonnet</td>";
  const read = async (answers) => {
    const record = { sources: { cursor: { url: "https://cursor.example/models", checked: "2026-12-01", withoutPage: ["claude-4-sonnet"], models: ["claude-opus-5-6", "gpt-6.2-sol"] } } };
    vi.stubGlobal("fetch", async (url) => {
      if (url === "https://cursor.example/models") return new Response(page);
      const answer = { "claude-opus-5-6": 200, "gpt-6-2-sol": 200, "claude-4-sonnet": 404, ...answers }[url.split("/").at(-1)];
      if (answer === "network") throw new TypeError("fetch failed");
      if (answer === "no id") return new Response("<p>Model</p>");
      return new Response(`<b>Model ID</b> <i>${url.endsWith("sol") ? "gpt-6.2-sol" : "claude-opus-5-6"}</i>`, { status: answer });
    });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await readSources(record, "2026-12-26");
    return { checked: record.sources.cursor.checked, said: said.mock.calls.flat().join("\n") };
  };

  it("dates the list when every model answered, but for the old ones known to have no page", async () => {
    expect(await read({})).toEqual({ checked: "2026-12-26", said: "" });
  });

  it.each(["network", 500, 404, "no id"])("names a model whose page failed (%s) and keeps the old date", async (answer) => {
    const { checked, said } = await read({ "gpt-6-2-sol": answer });
    expect(checked).toBe("2026-12-01");
    expect(said).toContain("NOT READ cursor");
    expect(said).toContain("gpt-6-2-sol");
    expect(said).not.toContain("claude-opus-5-6");
  });

  it("does not take a broken connection for a missing page", async () => {
    expect((await read({ "claude-4-sonnet": "network" })).checked).toBe("2026-12-01");
  });
});

describe("this repository", () => {
  const { record, offered, installed } = readInputs();
  const readOn = Math.max(...[...Object.values(record.sources), record.libraries].map((entry) => Date.parse(entry.checked)));

  it("offers everything its dated record names, on the day the record was read", () => {
    expect(checkFreshness({ record, offered, installed, now: readOn }).problems).toEqual([]);
  });

  it("would stop the cut if one offered model went missing", () => {
    const without = { ...offered, claudeAgent: offered.claudeAgent.filter((id) => id !== "claude-fable-5-2") };
    expect(checkFreshness({ record, offered: without, installed, now: readOn }).problems).toEqual([expect.stringMatching(/^claudeAgent: claude-fable-5-2 /)]);
  });

  it("compares the image models a connection offers, not the ones whose sizes are known", async () => {
    // Known sizes, not on the offered list: what is left when a model is taken off the list alone.
    vi.resetModules();
    vi.doMock("../shared/image-capabilities.ts", async (original) => {
      const real = await original();
      return { ...real, OPENAI_IMAGE_MODELS: real.OPENAI_IMAGE_MODELS.filter((id) => id !== "gpt-image-2.6-flare") };
    });
    try {
      const inputs = (await import("./model-freshness.mjs")).readInputs();
      expect(checkFreshness({ ...inputs, now: readOn }).problems).toEqual([expect.stringMatching(/^openaiImages: gpt-image-2\.6-flare /)]);
    } finally { vi.doUnmock("../shared/image-capabilities.ts"); vi.resetModules(); }
    expect(offered.openaiImages).toEqual([...OPENAI_IMAGE_MODELS]);
  });

  it("reads every direct library from the lockfile", () => {
    const { dependencies, devDependencies } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    const wanted = Object.entries({ ...dependencies, ...devDependencies }).filter(([, spec]) => !/^(?:workspace|file|link):/.test(spec)).map(([name]) => name);
    expect(Object.keys(lockedVersions(readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8"))).sort()).toEqual(wanted.sort());
  });

  it("runs as a command, without the network, and its exit code is the answer", () => {
    const script = join(ROOT, "scripts/model-freshness.mjs");
    const block = "data:text/javascript,globalThis.fetch=()=>{throw new Error('network')};const at=Number(process.env.AT);Date.now=()=>at";
    const run = (at) => spawnSync(process.execPath, ["--import", block, script], { encoding: "utf8", env: { ...process.env, AT: String(at) } });
    const good = run(readOn);
    expect(good.stderr).not.toContain("FAIL");
    expect(good.status).toBe(0);
    expect(good.stdout).toContain("Model lists: up to date");
    const late = run(readOn + 30 * 86_400_000);
    expect(late.status).toBe(1);
    expect(late.stderr).toContain("days ago");
  });
});
