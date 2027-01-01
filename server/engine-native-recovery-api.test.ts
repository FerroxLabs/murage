// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, home: string;
const chosen = (id: string) => JSON.parse(readFileSync(join(home, "config.json"), "utf8")).instances[id].config?.cli;
async function post(path: string, action?: string) {
  const response = await fetch(fixture.info.url + "/api/" + path, { method: "POST", headers, body: JSON.stringify({ action }) });
  return { status: response.status, ...await response.json() as { version?: string; installedVersion?: string; replacement?: string; error?: string } };
}
const stable = '#!' + process.execPath + '\nif (process.argv[2] === "--version") console.log("2.1.316 (Claude Code)");';
const writer = `
  const { join } = require('node:path');
  const { mkdirSync, writeFileSync } = require('node:fs');
  const dir = join(process.env.HOME, '.local', 'bin');
  mkdirSync(dir, {recursive:true});
  writeFileSync(join(dir,'claude'), ${JSON.stringify(stable)}, {mode:0o755});
`;
beforeAll(async () => {
  const installer = "#!" + process.execPath + "\n" + writer;
  const older = "#!" + process.execPath + '\nif (process.argv[2] === "--version") console.log("2.1.200 (Claude Code)"); if (process.argv[2] === "update") { ' + writer + ' }';
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { join } = await import('node:path');
    const { readFileSync, writeFileSync, existsSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const home = process.env.HOME;
    process.env.PATH = home + ':' + process.env.PATH;
    process.env.VITEST = 'true';
    writeFileSync(join(home,'claude'), ${JSON.stringify(older)}, {mode:0o755});
    const driver = 'claudeAgent';
    writeFileSync(join(home,'config.json'),JSON.stringify({instances:{
      main:{driver,config:{}}, other:{driver,config:{}}, lost:{driver,config:{cli:join(home,'gone')}} }}));

    const fetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (!url.startsWith('https://downloads.claude.ai/claude-code-releases/')) return fetch(input,init);
      const release = join(home, 'release');
      const version = existsSync(release) ? readFileSync(release, "utf8") : "2.1.316";
      const binary = Buffer.from(${JSON.stringify(installer)}.replace("2.1.316", version));
      const checksum = createHash('sha256').update(binary).digest('hex');
      const target = process.platform + '-' + process.arch;
      return Promise.resolve(new Response(url.endsWith('/latest') ? version : url.endsWith('/manifest.json')
        ? JSON.stringify({version,platforms:{[target]:{checksum,size:binary.length}}}) : binary));
    };
  ` });
  home = fixture.info.dataDir;
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("offers the new Claude for a vanished selection and changes it only on Use", async () => {
  const result = await post("engine-management/lost", "install");
  const root = join(home, "managed-engines");
  const path = join(root, readdirSync(root).find(item => item.startsWith("claude-")) ?? "missing", ".local", "bin", "claude");
  expect(existsSync(join(home, ".local", "bin", "claude"))).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(chosen("lost")).toBe(join(home, "gone"));
  expect(result.replacement).toBe("2.1.316");
  const used = await post("engine-management/lost", "use-managed");
  expect(used.installedVersion).toBe("2.1.316");
  expect(chosen("lost")).toBe(path);
});

it("uses the verified Claude, without updating either owner location", async () => {
  const result = await post("instances/main/claude-update");
  expect(result.version).toContain("2.1.316");
  expect(existsSync(join(home, ".local", "bin", "claude"))).toBe(false);
  expect(chosen("main")).toContain(join(home, "managed-engines", "claude-"));
  expect(readFileSync(chosen("main"), "utf8")).toBe(stable);
  expect(chosen("other")).toBeUndefined();
  const response = await fetch(fixture.info.url + "/api/instances?fresh=1", { headers });
  const { instances } = await response.json() as { instances: Array<{ instanceId: string; snapshot: { version?: string } }> };
  expect(instances.find(row => row.instanceId === "main")?.snapshot.version).toContain("2.1.316");
  expect(instances.find(row => row.instanceId === "other")?.snapshot.version).toContain("2.1.200");
});

it("keeps the previous Claude until a second good update", async () => {
  const previous = chosen("main");
  writeFileSync(join(home, "release"), "2.1.317");
  await post("instances/main/claude-update");
  const current = chosen("main");
  expect(current).not.toBe(previous);
  expect(readFileSync(previous, "utf8")).toBe(stable);
  writeFileSync(join(home, "release"), "2.1.318");
  await post("instances/main/claude-update");
  expect(existsSync(previous)).toBe(false);
  expect(readFileSync(current, "utf8")).toBe(stable.replace("2.1.316", "2.1.317"));
  expect(readFileSync(chosen("lost"), "utf8")).toBe(stable);
});

it.each(["2.1.199", "2.1.200"])("keeps the existing Claude when there is no newer Claude (%s)", async version => {
  writeFileSync(join(home, "release"), version);
  const result = await post("instances/other/claude-update");
  expect.soft(result.status).not.toBe(200);
  expect(chosen("other")).toBeUndefined();
});
