// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { resolveCliSpawn } from "./env-path.ts";
import { installerShell } from "./testing/installer-shell.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, home: string, registry: string, headers: Record<string, string>;
const CODEX_CASE = "requires a live npm Codex before switching from the working one";
let gate = "", reached = "", release: (() => void) | undefined;
const file = (name: string) => join(home, name);
const payloads = new Map<string, Buffer>();
const server = createServer(async (req, res) => {
  const name = decodeURIComponent(req.url!.slice(1));
  const body = payloads.get(name);
  if (!body) { res.writeHead(404).end("{}"); return; }
  const step = name.endsWith(".tgz") ? "download" : "metadata";
  res.writeHead(200, { "content-type": step === "metadata" ? "application/json" : "application/octet-stream", "content-length": body.length });
  if (gate === step && name.startsWith("cline")) {
    reached = step;
    res.write(body.subarray(0, 1));
    await new Promise<void>(resolve => { release = resolve; });
    res.end(body.subarray(1));
  } else res.end(body);
});

function publish(version: string, count = 10, name = "cline", broken = false) {
  const cli = name === "mmx-cli" ? "mmx" : name === "@openai/codex" ? "codex" : name;
  const dir = file("package");
  mkdirSync(dir, { recursive: true });
  const pkg = { name, version, bin: { [cli]: "cli.cjs" }, scripts: { postinstall: "node hook.cjs" } };
  const pause = (stage: string) => `
    const fs = require('node:fs');
    const root = ${JSON.stringify(home)};
    if (fs.existsSync(root + '/${stage}')) {
      fs.writeFileSync(root + '/reached', '${stage}');
      while (fs.existsSync(root + '/${stage}')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
    }`;
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  writeFileSync(join(dir, "hook.cjs"), pause("hook") + `\nfs.writeFileSync(root + '/ran-hook', 'yes');`);
  writeFileSync(join(dir, "cli.cjs"), `#!/usr/bin/env node\n${pause("version-" + version)}
    if (process.argv.includes('--version')) { console.log('${version}'); process.exit(${broken && cli !== "codex" ? 1 : 0}); }
    if (process.argv.includes("app-server") && !${broken}) {
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const {id, method} = JSON.parse(line);
        if (id == null) return;
        const result = method === "initialize" ? {} : {data:[{id:"fixture-model"}]};
        console.log(JSON.stringify({id, result}));
      });
    }
  `, { mode: 0o755 });
  for (let n = 0; n < count; n++) writeFileSync(join(dir, "entry" + n), "fixture");
  const body = execFileSync("tar", ["czf", "-", "package"], { cwd: home });
  const tar = name + "-" + version + ".tgz";
  payloads.set(tar, body);
  const dist = { tarball: registry + tar, shasum: createHash("sha1").update(body).digest("hex") };
  payloads.set(name, Buffer.from(JSON.stringify({ name, "dist-tags": { latest: version }, versions: { [version]: { ...pkg, dist } } })));
}
async function authenticate() {
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}
async function manage(action?: string, id = "clineAgent") {
  const response = await fetch(fixture.info.url + "/api/engine-management/" + id, {
    method: action ? "POST" : "GET", headers, body: action && JSON.stringify({ action }),
  });
  return { status: response.status, ...await response.json() as { error?: string; installedVersion?: string; busy?: boolean; message?: string } };
}
async function selected() {
  const result = await fetch(fixture.info.url + "/api/cli-candidates?name=cline", { headers });
  const { candidates } = await result.json() as { candidates: string[] };
  expect(candidates).toHaveLength(1);
  return candidates[0]!;
}
function run(link: string) {
  if (!existsSync(link)) return "missing";
  const { command, args } = resolveCliSpawn(link, ["--version"]);
  return execFileSync(command, args, { encoding: "utf8", timeout: 3000 }).trim();
}
const removeFlag = (name: string) => { if (existsSync(file(name))) unlinkSync(file(name)); };
function resume() {
  gate = reached = "";
  release?.(); release = undefined;
  for (const name of ["hook", "version-2.0.0", "reached", "slow", "silent", "before", "after"]) removeFlag(name);
}
async function waitForStep(step: string) {
  for (let i = 0; i < 500 && gate; i++) {
    if (reached === step || (existsSync(file("reached")) && readFileSync(file("reached"), "utf8") === step)) return;
    await wait(20);
  }
  throw new Error("npm did not reach " + step);
}
beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture registry missing");
  registry = `http://127.0.0.1:${address.port}/`;
});
beforeEach(async ({ task }) => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs');
    const { join, relative } = await import('node:path');
    const home = process.env.HOME;
    const codex = ${task.name === CODEX_CASE};
    process.env.VITEST = 'true';
    const toolchain = [${JSON.stringify(dirname(process.execPath))}, ...${JSON.stringify((process.env.PATH ?? "").split(delimiter).filter(p => !p.includes("node_modules")))}];
    const shims = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';');
    const fixturePath = process.platform === 'win32' ? toolchain.filter(dir =>
      !['cline', 'codex', 'mmx'].some(name => shims.some(ext => fs.existsSync(join(dir, name + ext))))) : toolchain;
    process.env.PATH = fixturePath.join('${delimiter}');
    if (!fs.existsSync(join(home, '.npmrc'))) {
      fs.writeFileSync(join(home, 'config.json'), JSON.stringify({ instances: codex ? { codex: { driver: 'codex' } } :
        { clineAgent: { driver: 'clineAgent' }, minimax: { driver: 'minimax' } } }));
      fs.writeFileSync(join(home, '.npmrc'), 'registry=${registry}\\nfetch-retries=0\\naudit=false\\nupdate-notifier=false\\n');
    }
    delete process.env.npm_config_userconfig;
    process.env.NPM_CONFIG_USERCONFIG = join(home, '.npmrc');
    delete process.env.NPM_CONFIG_REGISTRY;
    delete process.env.npm_config_registry;
    if (process.platform === 'win32' && fs.existsSync(join(home, 'shell-policy'))) process.env.NPM_CONFIG_IGNORE_SCRIPTS = 'true';
    ${installerShell}
    if (process.platform === 'win32') {
      const { findCliCandidates } = await import(${JSON.stringify(new URL("./env-path.ts", import.meta.url).href)});
      if (['cline', 'codex', 'mmx'].some(name => findCliCandidates(name).length)) throw new Error('npm fixture must start without a discovered engine');
    }
    const { default: io } = await import('node:fs');
    const { syncBuiltinESMExports } = await import('node:module');
    if (codex) {
      const { CodexDriver } = await import(${JSON.stringify(new URL("./drivers/codex.ts", import.meta.url).href)});
      Object.defineProperty(CodexDriver, 'install', { value: { needsNode: true, nodeMinimum: "16",
        command: { [process.platform]: "npm install -g @openai/codex" } } });
    }
    const rename = io.renameSync;
    io.renameSync = (src, dest) => {
      const pause = step => {
        if (relative(home, dest) !== join('managed-engines', 'npm', 'cline', 'current.json') || !fs.existsSync(join(home, step))) return;
        fs.writeFileSync(join(home, 'reached'), step);
        while (fs.existsSync(join(home, step))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
      };
      pause('before');
      rename(src, dest);
      pause('after');
    };
    syncBuiltinESMExports();
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms !== 300000 || !fs.existsSync(join(home, 'slow'))) return timer(fn, ms, ...args);
      const handle = timer(fn, ms, ...args);
      const check = setInterval(() => {
        if (!fs.existsSync(join(home, 'slow'))) return clearInterval(check);
        if (!fs.existsSync(join(home, 'silent'))) return;
        clearInterval(check);
        clearTimeout(handle);
        fn(...args);
      }, 20);
      return handle;
    };
  ` });
  home = fixture.info.dataDir;
  await authenticate();
}, 60_000);
afterEach(async () => {
  resume();
  await fixture?.close();
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});

it("keeps a verified launcher until the next successful update", async () => {
  publish("1.0.0");
  expect(await manage("install-npm")).toMatchObject({ status: 200, installedVersion: "1.0.0" });
  const first = await selected();
  publish("1.1.0", 1000);
  expect(await manage("update-npm")).toMatchObject({ status: 200, installedVersion: "1.1.0" });
  const next = await selected();
  expect.soft(run(first)).toBe("1.0.0");
  expect(run(next)).toBe("1.1.0");
  publish("1.2.0");
  expect(await manage("update-npm")).toMatchObject({ status: 200, installedVersion: "1.2.0" });
  expect.soft(run(next)).toBe("1.1.0");
  expect(existsSync(first)).toBe(false);
}, 60_000);

async function installed(version: string) {
  publish(version);
  expect(await manage("install-npm")).toMatchObject({ status: 200, installedVersion: version });
  return selected();
}

it.each(["shell", "global"])("respects %s ignore-scripts when changing the npm destination", async policy => {
  if (policy === "shell") {
    writeFileSync(file("shell-policy"), "");
    writeFileSync(file(".profile"), "export NPM_CONFIG_IGNORE_SCRIPTS=true\n");
    await fixture.restart();
    await authenticate();
  } else {
    mkdirSync(file("original/etc"), { recursive: true });
    writeFileSync(file("original/etc/npmrc"), "ignore-scripts=true\n");
    writeFileSync(file(".npmrc"), "prefix=" + file("original") + "\n", { flag: "a" });
  }
  await installed("1.0.0");
  expect(existsSync(file("ran-hook"))).toBe(false);
}, 30_000);

it("does not end a silent transfer on the old npm timer", async () => {
  const old = await installed("1.2.0");
  publish("1.3.0");
  writeFileSync(file("slow"), "");
  gate = "download";
  const update = manage("update-npm");
  try {
    await waitForStep(gate);
    writeFileSync(file("silent"), "");
    await wait(450);
    expect.soft(run(old)).toBe("1.2.0");
    expect.soft((await manage()).busy).toBe(true);
  } finally { resume(); }
  expect(await update).toMatchObject({ status: 200, installedVersion: "1.3.0" });
}, 30_000);

it("stops a hung npm, keeps the old launcher and frees the install slot", async () => {
  const old = await installed("1.3.0");
  publish("1.4.0");
  gate = "download";
  const update = manage("update-npm");
  try {
    await waitForStep(gate);
    publish("3.0.0", 10, "mmx-cli");
    expect.soft((await manage("install-npm", "minimax")).status).toBe(200);
    const stopped = await manage("stop");
    expect.soft(stopped.status).toBe(200);
    expect.soft(run(old)).toBe("1.3.0");
    expect.soft((await manage()).busy).toBe(false);
  } finally { resume(); }
  expect((await update).status).not.toBe(200);
  expect(await selected()).toBe(old);
  expect((await manage("update-npm")).installedVersion).toBe("1.4.0");
}, 30_000);

it.each(["metadata", "download", "hook", "version-2.0.0", "before", "after", "quit"])("recovers a real npm update interrupted at %s", async step => {
  const old = await installed("1.4.0");
  const version = run(old);
  publish("2.0.0");
  gate = step === "quit" ? "download" : step;
  if (["hook", "before", "after"].includes(step) || step.startsWith("version")) writeFileSync(file(step), "");
  const update = manage("update-npm").catch(() => undefined);
  try {
    const paused = await Promise.race([waitForStep(gate).then(() => true), update.then(() => false)]);
    expect.soft(paused).toBe(true);
    expect.soft(existsSync(old)).toBe(true);
    if (step === "quit") await fixture.stop();
    else {
      const child = fixture.child;
      if (process.platform === "linux") expect(readFileSync("/proc/" + child.pid + "/cmdline", "utf8")).toContain("server/index.ts");
      child.kill("SIGKILL");
      await once(child, "exit");
    }
  } finally { resume(); }
  await update;
  await fixture.restart();
  await authenticate();
  expect(run(await selected())).toBe(step === "after" ? "2.0.0" : version);
  expect(run(old)).toBe(version);
  const store = file("managed-engines/npm/cline");
  const dirs = existsSync(store) ? readdirSync(store).filter(name => name.startsWith("build-")) : [];
  expect(dirs).toHaveLength(step === "after" ? 2 : 1);
}, 60_000);

it("rejects a MiniMax launcher that prints a version but fails", async () => {
  publish("3.0.0", 10, "mmx-cli", true);
  expect((await manage("install-npm", "minimax")).status).not.toBe(200);
  expect((await manage("update-npm", "minimax")).status).not.toBe(200);
}, 30_000);

it("keeps the previous launcher after npm loses the registry", async () => {
  const old = await installed("1.0.0");
  writeFileSync(file(".npmrc"), "registry=http://127.0.0.1:1/\n", { flag: "a" });
  expect((await manage("update-npm")).error).toMatch(/connection/i);
  expect(await selected()).toBe(old);
  expect(run(old)).toBe("1.0.0");
}, 30_000);

it("leaves an owner-installed npm launcher alone and explains where to update it", async () => {
  publish("1.0.0");
  const prefix = file(process.platform === "win32" ? "AppData/Roaming/npm" : ".local");
  const { command, args } = resolveCliSpawn("npm", ["install", "-g", "--prefix", prefix, "cline"], process.env.PATH);
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec };
  await promisify(execFile)(command, args, { env, cwd: home });
  const owner = await selected();
  publish("1.1.0");
  expect((await manage("install-npm")).installedVersion).toBe("1.0.0");
  const result = await manage("update-npm");
  expect.soft(result.status).not.toBe(200);
  expect.soft(result.error ?? "").toContain(owner);
  expect.soft(result.error ?? "").toMatch(/npm install -g cline/);
  expect(await selected()).toBe(owner);
  expect(run(owner)).toBe("1.0.0");
}, 30_000);

it.each(["quoted", "unresolved"])("startup preserves selected engines with a path that is %s", async kind => {
  await fixture.stop();
  const native = file("managed-engines/codex-1.0.0-abcdef/bin/codex");
  const npm = file("managed-engines/npm/cline/build-abcdef/bin/cline");
  const unused = file("managed-engines/claude-abcdef/.local/bin/claude");
  for (const cli of [native, npm, unused]) {
    mkdirSync(dirname(cli), {recursive:true});
    writeFileSync(cli, "#!/usr/bin/env node\nconsole.log('1.0.0')\n", {mode:0o755});
  }
  writeFileSync(file("config.json"), JSON.stringify({instances:{
    codex: {driver:"codex", config:{cli:kind === "quoted" ? '"' + native + '"' : file("missing")}},
    cline: {driver:"clineAgent", config:{cli:"'" + npm + "'"}},
  }}));
  await fixture.restart();
  expect.soft(existsSync(native)).toBe(true);
  expect.soft(existsSync(npm)).toBe(true);
  // Windows runs these shebangs as Node plus a script argument, so cleanup must wait.
  expect(existsSync(unused)).toBe(process.platform === "win32" || kind === "unresolved");
}, 30_000);

it.runIf(process.platform !== "win32").each(["slow", "unreadable"])("waits for %s login policy before running npm", async kind => {
  await fixture.stop();
  writeFileSync(file(".profile"), kind === "slow" ? "sleep 6\nexport NPM_CONFIG_IGNORE_SCRIPTS=true\n" : "exit 1\n");
  await fixture.restart();
  await authenticate();
  publish("1.0.0");
  const result = await manage("install-npm");
  expect.soft(existsSync(file("ran-hook"))).toBe(false);
  if (kind === "slow") expect(result.installedVersion).toBe("1.0.0");
  else expect(result.error ?? "").toMatch(/settings.*try again/i);
}, 30_000);

it(CODEX_CASE, async () => {
  publish("1.1.0", 10, "@openai/codex");
  const first = await manage("install-npm", "codex");
  expect(first.installedVersion, first.error).toBe("1.1.0");
  publish("1.2.0", 10, "@openai/codex", true);
  expect.soft((await manage("update-npm", "codex")).status).not.toBe(200);
  expect((await manage(undefined, "codex")).installedVersion).toBe("1.1.0");
}, 30_000);

it("repairs a broken managed launcher in a fresh directory", async () => {
  const original = await installed("1.0.0");
  writeFileSync(original, "#!/usr/bin/env node\nprocess.exit(1)\n");
  publish("1.2.0");
  expect.soft((await manage("install-npm")).installedVersion).toBe("1.2.0");
  expect(await selected()).not.toBe(original);
  expect(existsSync(original)).toBe(true);
}, 30_000);

it("steps back to the last working launcher after a repair", async () => {
  const first = await installed("1.0.0");
  publish("1.1.0");
  expect((await manage("update-npm")).installedVersion).toBe("1.1.0");
  const broken = await selected();
  writeFileSync(broken, "#!/usr/bin/env node\nprocess.exit(1)\n");
  const repaired = await installed("1.2.0");
  expect(run(repaired)).toBe("1.2.0");
  await fixture.stop();
  unlinkSync(repaired);
  await fixture.restart();
  await authenticate();
  expect(await selected()).toBe(first);
  expect(run(first)).toBe("1.0.0");
}, 60_000);
