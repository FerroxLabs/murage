// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { installerShell } from "./testing/installer-shell.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import type { EngineInstall } from "./contracts.ts";

const omp = "curl -fsSL https://omp.sh/install | sh";
const copilot = "curl -fsSL https://gh.io/copilot-install | bash";
const opencode = "curl -fsSL https://opencode.ai/install | bash";
const pi = "curl -fsSL https://pi.dev/install.sh | sh";
const piNpm = "npm install -g --force @earendil-works/pi-coding-agent";
const platform = process.platform as "darwin" | "linux" | "win32";

let fixture: VerificationServer;
let desktop: Record<string, string>;
const post = (instanceId: string, action: "install" | "connect" = "install") =>
  fetch(fixture.info.url + "/api/engine-setup-command", { method: "POST", headers: desktop, body: JSON.stringify({ instanceId, action }) });
async function installs(path = "/api/instances?fresh=1", body?: object, method = "GET") {
  const response = await fetch(fixture.info.url + path, { method, headers: desktop, body: JSON.stringify(body) });
  expect(response.status).toBe(200);
  const { instances, created } = await response.json() as {
    instances: Array<{ instanceId: string; install?: EngineInstall }>;
    created?: Array<{ profile: string }>;
  };
  if (method === "POST") expect(created).toEqual([expect.objectContaining({ profile: "setup-fixture" })]);
  return Object.fromEntries(instances.map(row => [row.instanceId, row.install]));
}
function versionTool(name: "node" | "npm", output: string, exit = 0, delay = 0) {
  const script = `${name}-fixture.cjs`;
  writeFileSync(join(fixture.info.dataDir, script),
    `require("node:fs").appendFileSync(__dirname + "/${name}-probe-count", ".");\n` +
    `setTimeout(() => { console.log(${JSON.stringify(output)}); process.exitCode = ${exit}; }, ${delay});\n`);
  if (platform === "win32") {
    writeFileSync(join(fixture.info.dataDir, `${name}.cmd`), `@echo off\r\nnode.exe "%~dp0${script}" %*\r\n`);
  } else {
    const quote = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;
    const filename = join(fixture.info.dataDir, name);
    writeFileSync(filename, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(fixture.info.dataDir, script))} "$@"\n`);
    chmodSync(filename, 0o755);
  }
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { join: pathJoin } = await import('node:path');
    const { readFileSync: readFixture, writeFileSync: writeFixture } = await import('node:fs');
    const { restrictInstallScanDirsForTests: restrictFixturePaths } = await import(${JSON.stringify(new URL("./env-path.ts", import.meta.url).href)});
    const directory = process.env.MURAGE_DATA_DIR;
    restrictFixturePaths([directory]);
    process.env.PATH = directory;
    process.env.VITEST = 'true';
    ${installerShell}
    const fixtureConfig = pathJoin(directory, 'config.json');
    const cfg = JSON.parse(readFixture(fixtureConfig, 'utf8'));
    for (const [id, driver] of Object.entries({
      omp: 'ompAgent', githubCopilot: 'copilotAgent', openCode: 'opencodeGo', pi: 'piAgent',
      openClaw: 'openclawAgent', gemini: 'geminiAgent', grok: 'grokAgent', cline: 'clineAgent',
      commandCode: 'commandCodeAgent', deepseek: 'deepseekAgent', minimax: 'minimax', fuigo: 'fuigoAgent'
    })) cfg.instances[id] = { driver };
    writeFixture(fixtureConfig, JSON.stringify(cfg));
  ` });
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  desktop = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe("installer commands from the running server", () => {
  it.each([
    ["omp", { darwin: omp, linux: omp, win32: "irm https://omp.sh/install.ps1 | iex" }],
    ["githubCopilot", { darwin: copilot, linux: copilot, win32: "winget install GitHub.Copilot" }],
    ["openCode", { darwin: opencode, linux: opencode, win32: "npm install -g opencode-ai" }],
    ["pi", { darwin: pi, linux: pi, win32: piNpm }],
    ["gemini", { darwin: "npm install -g @google/gemini-cli", linux: "npm install -g @google/gemini-cli", win32: "npm install -g @google/gemini-cli" }],
    ["grok", { darwin: "curl -fsSL https://x.ai/cli/install.sh | bash", linux: "curl -fsSL https://x.ai/cli/install.sh | bash", win32: "irm https://x.ai/cli/install.ps1 | iex" }],
  ] as const)("offers the approved per-platform commands for %s", async (id, commands) => {
    expect((await installs())[id]?.command).toEqual(commands);
  }, 30_000);

  it("reports the per-engine floors for npm installs", async () => {
    const rows = await installs();
    expect(Object.fromEntries(
      ["cline", "commandCode", "deepseek", "gemini", "minimax", "openClaw", "openCode", "pi"].map(id =>
        [id, rows[id]?.needsNode ? rows[id].nodeMinimum : null]),
    )).toEqual({ cline: "20", commandCode: "22", deepseek: "24.9", gemini: "20", minimax: "18", openClaw: "24.16", openCode: "18", pi: "22.19" });
  }, 30_000);

  it.each(["omp", "githubCopilot"] as const)("hands %s's installer to the terminal without Node", async id => {
    const commands = id === "omp"
      ? { darwin: omp, linux: omp, win32: "irm https://omp.sh/install.ps1 | iex" }
      : { darwin: copilot, linux: copilot, win32: "winget install GitHub.Copilot" };
    expect(await (await post(id)).json()).toEqual({ command: commands[platform] });
  });
});

describe("Node and npm availability on desktop", () => {
  const installDeepSeek = async () => {
    const response = await fetch(fixture.info.url + "/api/engine-management/deepseek", {
      method: "POST", headers: desktop, body: JSON.stringify({ action: "install-npm" }),
    });
    return (await response.json() as { error: string }).error;
  };
  it("reports missing binaries and refuses a terminal command", async () => {
    expect((await installs()).deepseek?.nodeRuntime).toEqual({ nodeVersion: null, npmVersion: null, nodeProblem: "missing" });
    expect((await post("deepseek")).status).toBe(409);
    expect(await installDeepSeek()).toMatch(/Node.js 24\.9.*npm.*again/i);
  }, 30_000);

  it("probes again and applies each engine's exact floor", async () => {
    versionTool("node", "v24.8.9");
    versionTool("npm", "11.4.0");
    const rows = await installs();
    expect(rows.deepseek?.nodeRuntime).toEqual({ nodeVersion: "24.8.9", npmVersion: "11.4.0", nodeProblem: "too-old" });
    expect(rows.commandCode?.nodeRuntime).toEqual({ nodeVersion: "24.8.9", npmVersion: "11.4.0", nodeProblem: null });
    expect((await post("deepseek")).status).toBe(409);
    expect(await installDeepSeek()).toMatch(/Node.js 24\.9.*npm.*again/i);
    versionTool("node", "v24.9.0");
    expect((await installs()).deepseek?.nodeRuntime).toEqual({ nodeVersion: "24.9.0", npmVersion: "11.4.0", nodeProblem: null });
    expect(await (await post("deepseek")).json()).toEqual({ command: "npm install -g @deepseek-ai/dsh" });
  }, 30_000);

  it.each(["not a version", "v99.0.0-beta.1"])("fails closed on unreadable or prerelease node (%s)", async line => {
    versionTool("node", line);
    versionTool("npm", "11.4.0");
    expect((await installs()).deepseek?.nodeRuntime).toEqual({ nodeVersion: null, npmVersion: "11.4.0", nodeProblem: "missing" });
  }, 30_000);

  it("fails closed on an npm probe that exits unsuccessfully", async () => {
    versionTool("node", "v24.16.0");
    versionTool("npm", "11.4.0", 1);
    expect((await installs()).openClaw?.nodeRuntime).toEqual({ nodeVersion: "24.16.0", npmVersion: null, nodeProblem: null });
  }, 30_000);

  it("blocks opening Terminal if npm disappeared after the card loaded", async () => {
    versionTool("node", "v24.16.0");
    versionTool("npm", "", 1);
    expect((await post("openClaw")).status).toBe(409);
  });

  it("rejects Node 25 for OpenClaw even though it exceeds the minimum", async () => {
    versionTool("node", "v25.2.0");
    versionTool("npm", "11.4.0");
    expect((await installs()).openClaw?.nodeRuntime).toEqual({ nodeVersion: "25.2.0", npmVersion: "11.4.0", nodeProblem: "unsupported" });
  }, 30_000);

  it("bounds a hung probe and leaves its command unavailable", async () => {
    versionTool("node", "v24.16.0", 0, 3200);
    versionTool("npm", "11.4.0");
    expect((await installs()).deepseek?.nodeRuntime).toEqual({ nodeVersion: null, npmVersion: "11.4.0", nodeProblem: "missing" });
  }, 30_000);

  it("applies Fuigo's npm floor and returns the command when the floor is met", async () => {
    versionTool("node", "v19.9.0");
    versionTool("npm", "11.4.0");
    expect((await installs()).fuigo?.nodeRuntime?.nodeProblem).toBe("too-old");
    expect((await post("fuigo")).status).toBe(409);
    versionTool("node", "v20.0.0");
    expect(await (await post("fuigo")).json()).toEqual({ command: "npm install -g fuigo" });
    expect((await installs()).fuigo?.nodeRuntime).toEqual({ nodeVersion: "20.0.0", npmVersion: "11.4.0", nodeProblem: null });
  }, 30_000);

  it("shares successful passive probes and reruns them on Check again", async () => {
    versionTool("node", "v24.16.0");
    versionTool("npm", "11.4.0");
    const counts = () => ["node", "npm"].map(name => {
      const log = join(fixture.info.dataDir, `${name}-probe-count`);
      return existsSync(log) ? readFileSync(log).length : 0;
    });
    const before = counts();
    const { deepseek } = await installs();
    expect(counts()).toEqual(before.map(n => n + 1));
    const after = counts();
    const replies = await Promise.all([installs("/api/instances"), installs("/api/instances")]);
    expect(replies.map(rows => rows.deepseek?.nodeRuntime)).toEqual([deepseek?.nodeRuntime, deepseek?.nodeRuntime]);
    expect(counts()).toEqual(after);
    await installs();
    expect(counts()).toEqual(after.map(n => n + 1));
  }, 30_000);

  it.each([
    ["POST", "/api/hermes/profiles/import", { profiles: ["setup-fixture"] }],
    ["PATCH", "/api/instances/cline", { hidden: true }],
    ["PATCH", "/api/instances/gemini", { enabled: false }],
    ["PATCH", "/api/instances/commandCode", { cli: "" }],
  ] as const)("returns runtime readings in the list from %s %s (%j)", async (method, path, body) => {
    const profile = join(fixture.info.dataDir, ".hermes", "profiles", "setup-fixture");
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.yaml"), "model:\n  default: sample-model\n  provider: custom\n");
    versionTool("node", "v24.16.0");
    versionTool("npm", "11.4.0");
    const rows = await installs(path, body, method);
    expect(rows.deepseek?.nodeRuntime).toEqual({ nodeVersion: "24.16.0", npmVersion: "11.4.0", nodeProblem: null });
  }, 30_000);
});

describe.skipIf(platform === "win32")("Legacy npm Pi on desktop", () => {
  beforeAll(() => {
    const dist = join(fixture.info.dataDir, "node_modules", "@mariozechner", "pi-coding-agent", "dist");
    mkdirSync(dist, { recursive: true });
    const entry = join(dist, "cli.js");
    writeFileSync(entry, "#!/bin/sh\nprintf '0.66.0\\n'\n", { mode: 0o755 });
    symlinkSync(entry, join(fixture.info.dataDir, "pi"));
  });

  it("offers the migration command for the former npm Pi package", async () => {
    versionTool("node", "v22.19.0");
    versionTool("npm", "11.4.0");
    const install = (await installs()).pi;
    expect(install?.command?.[platform]).toBe(piNpm);
    expect(install?.nodeRuntime).toEqual({ nodeVersion: "22.19.0", npmVersion: "11.4.0", nodeProblem: null });
  }, 30_000);

  it("hands the former npm Pi package migration command to Terminal", async () => {
    versionTool("node", "v22.19.0");
    versionTool("npm", "11.4.0");
    expect(await (await post("pi")).json()).toEqual({ command: piNpm });
  });

  it("checks Node before handing off the former npm Pi package migration", async () => {
    versionTool("node", "v22.18.0");
    versionTool("npm", "11.4.0");
    expect((await post("pi")).status).toBe(409);
  });
});
