import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDirSync } from "../testing/cleanup.ts";
import { readCodexModelCatalog, STATIC_CODEX_MODELS } from "./codex-catalog.ts";

// 1.0.26 Codex default (MAIN r685): GPT-6.2 Sol first ships in Codex 0.169.1 and GPT-6.3 Astra
// in 0.177.3. An engine older than the build that carries a model must never be handed that
// model as its default or fallback choice.
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) removeTempDirSync(home); });

function codexWithFailedModelList(version: string): { home: string; cli: string } {
  const home = mkdtempSync(join(tmpdir(), "model-floors-1026-"));
  homes.push(home);
  const cli = join(home, "codex-fixture");
  writeFileSync(cli, `#!/usr/bin/env node\nif (process.argv[2] === "--version") { console.log("codex-cli ${version}"); } else { process.exit(1); }\n`, { mode: 0o755 });
  return { home, cli };
}

describe("Codex default and fallback by installed version", () => {
  it("defaults to GPT-6.2 Sol", () => {
    expect(STATIC_CODEX_MODELS.default).toBe("gpt-6.2-sol");
  });

  it.each(["0.162.1", "0.169.0"])("asks for an update from engine %s, which lacks GPT-6.2 Sol", async version => {
    const { home, cli } = codexWithFailedModelList(version);
    await expect(readCodexModelCatalog({ HOME: home, PATH: process.env.PATH }, fetch, cli)).rejects.toThrow("Update Codex to 0.169.1 or newer");
  });

  it.each(["0.169.1", "0.177.2"])("offers GPT-6.2 Sol but not GPT-6.3 Astra from engine %s", async version => {
    const { home, cli } = codexWithFailedModelList(version);
    const catalog = await readCodexModelCatalog({ HOME: home, PATH: process.env.PATH }, fetch, cli);
    expect(catalog.default).toBe("gpt-6.2-sol");
    const ids = catalog.options.map(option => option.id);
    expect(ids).toContain("gpt-6.2-sol");
    expect(ids).toContain("gpt-6.1-sol");
    expect(ids).not.toContain("gpt-6.3-astra");
  });

  it("offers GPT-6.3 Astra from engine 0.177.3", async () => {
    const { home, cli } = codexWithFailedModelList("0.177.3");
    const catalog = await readCodexModelCatalog({ HOME: home, PATH: process.env.PATH }, fetch, cli);
    expect(catalog.default).toBe("gpt-6.2-sol");
    expect(catalog.options.map(option => option.id)).toContain("gpt-6.3-astra");
  });

  it("keeps a saved GPT-6.3 Astra choice listed on an older engine", async () => {
    const { home, cli } = codexWithFailedModelList("0.170.0");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-6.3-astra"\n');
    const catalog = await readCodexModelCatalog({ HOME: home, PATH: process.env.PATH }, fetch, cli);
    expect(catalog.default).toBe("gpt-6.3-astra");
  });
});
