import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDirSync } from "../testing/cleanup.ts";
import { PiDriver } from "./pi.ts";
import { AntigravityDriver } from "./antigravity.ts";
import { GrokAgentDriver } from "./acp/grok.ts";
import { ClaudeDriver } from "./claude.ts";
import { CodexDriver } from "./codex.ts";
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

it.each(["missing", "broken", "old", "signed out", "unknown"])("Codex Check again distinguishes %s", async state => {
  const { home, cli } = codexWithFailedModelList("0.169.0");
  if (state !== "old") writeFileSync(cli, `#!/usr/bin/env node
    if ("${state}" === "broken") process.exit(1);
    if (process.argv[2] === "--version") console.log("codex-cli 0.180.0");
    else if (process.argv[2] === "login" && "${state}" === "signed out") console.error("Not logged in");
    else process.exit(1);`);
  const instance = await CodexDriver.create({ instanceId: "status", displayName: "Codex", enabled: true,
    environment: { CODEX_HOME: home }, config: CodexDriver.decodeConfig({ cli: state === "missing" ? join(home, "absent") : cli }) });
  try {
    const snapshot = await instance.snapshot();
    if (state === "missing") expect(snapshot).toMatchObject({ state: "unavailable", reason: expect.stringMatching(/not found|not installed/) });
    if (state === "broken") expect(snapshot).toMatchObject({ state: "unavailable", setupAction: "repair", reason: expect.stringMatching(/did not start/) });
    if (state === "old") expect(snapshot.reason).toMatch(/Update Codex/);
    if (state === "signed out") expect(snapshot).toMatchObject({ state: "available", authenticated: false });
    if (state === "unknown") expect(snapshot).toMatchObject({ state: "available", authUnverified: true });
  } finally { await instance.dispose(); }
});

it.each([GrokAgentDriver, ClaudeDriver, CodexDriver, PiDriver, AntigravityDriver])("a broken $driverKind offers repair", async driver => {
  const { home, cli } = codexWithFailedModelList("0.180.0");
  writeFileSync(cli, "#!/usr/bin/env node\nconsole.log('1.0.0'); process.exit(1);\n");
  const instance = await driver.create({ instanceId: "broken", displayName: "Fixture", enabled: true,
    environment: { HOME: home }, config: { ...driver.defaultConfig(), cli } as never });
  try {
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", setupAction: "repair", reason: expect.stringMatching(/did not start/) });
  } finally { await instance.dispose(); }
});

it("recognizes a missing Codex and its replacement on the next snapshot", async () => {
  const { home } = codexWithFailedModelList("0.180.0");
  const cli = join(home, "replacement");
  const instance = await CodexDriver.create({ instanceId: "replace", displayName: "Codex", enabled: true,
    environment: { HOME: home }, config: CodexDriver.decodeConfig({ cli }) });
  try {
    expect.soft(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringMatching(/not found|not installed/) });
    writeFileSync(cli, '#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log("codex-cli 0.180.0"); else process.exit(1);\n', { mode: 0o755 });
    expect(await instance.snapshot()).toMatchObject({ state: "available", version: "codex-cli 0.180.0" });
    expect(instance.models.options).toContainEqual(expect.objectContaining({ id: "gpt-6.2-sol" }));
  } finally { await instance.dispose(); }
});
