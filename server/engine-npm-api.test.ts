// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, rmdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { installerShell } from "./testing/installer-shell.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { dataDirLeasePaths } from "../electron/data-dir-lease.mjs";
const win = process.platform === "win32";
const packages = [
  ["geminiAgent", "@google/gemini-cli", "gemini"],
  ["clineAgent", "cline", "cline", "auth"],
  ["openclawAgent", "openclaw@latest", "openclaw", "onboard"],
  ["commandCodeAgent", "command-code", "command-code", "login"],
  ["deepseekAgent", "@deepseek-ai/dsh", "dsh"],
  ["minimax", "mmx-cli", "mmx"],
  ["fuigoAgent", "fuigo", "fuigo"],
  ...(win ? [["opencodeGo", "opencode-ai", "opencode", "auth"], ["piAgent", "@earendil-works/pi-coding-agent", "pi"]] : []),
];
let server: VerificationServer, home: string, prefix: string, bin: string, headers: Record<string, string>;
const file = (name: string) => join(home, name);
const launcher = (dir: string, name: string) => join(dir, name + (win ? ".cmd" : ""));
const manage = async (id: string, action = "install-npm", extra = {}, auth = headers) => {
  const response = await fetch(server.info.url + "/api/engine-management/" + id, {
    method: "POST", headers: auth, body: JSON.stringify({ action, ...extra }),
  });
  return { status: response.status, ...await response.json() as { error?: string; installedVersion?: string } };
};
const candidates = async (cli: string) => (await (await fetch(server.info.url + "/api/cli-candidates?name=" + cli, { headers })).json() as { candidates: string[] }).candidates;
const recipe = async (instanceId: string) => (await (await fetch(server.info.url + "/api/engine-signin-recipe", {
  method: "POST", headers, body: JSON.stringify({ instanceId }),
})).json() as { argv: string[]; env: { PATH: string } });

beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { join } = await import('node:path');
    const { writeFileSync, existsSync } = await import('node:fs');
    const home = process.env.HOME;
    process.env.VITEST = 'true';
    ${installerShell}
    process.env.NPM_CONFIG_IGNORE_SCRIPTS = 'true';
    process.env.NPM_CONFIG_USERCONFIG = join(home,'.npmrc');
    process.env.npm_config_registry = 'https://registry.invalid/';
    process.env.NODE_EXTRA_CA_CERTS = join(home, "ca.pem");
    writeFileSync(process.env.NODE_EXTRA_CA_CERTS, "");
    process.env.HTTPS_PROXY = 'http://proxy.invalid/';
    // Exercise the five-minute probe deadline while the simulated npm transaction is open.
    const schedule = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 300000 && existsSync(join(home,'slow')) ? 200 : ms, ...args);

    process.env.PATH = [home, join(home,'other'), join(home,'blocked','${win ? "" : "bin"}'), join(home,'writable','${win ? "" : "bin"}'), ${JSON.stringify(dirname(process.execPath))}].join('${delimiter}');
    const instances = Object.fromEntries(${JSON.stringify(packages)}.map(([driver]) => [driver, {driver, config: {}}]));
    instances.custom = { driver: 'clineAgent', config: {cli: join(home, 'chosen')} };
    writeFileSync(join(home,'config.json'), JSON.stringify({instances}));
  ` });
  home = dataDirLeasePaths(server.info.dataDir).canonicalDataDir;
  prefix = file(win ? "AppData/Roaming/npm" : ".local");
  bin = win ? prefix : join(prefix, "bin");
  const { secret } = await (await fetch(server.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  // A writable prefix with an unusable package directory, even on CI running as root.
  mkdirSync(file("blocked/lib"), { recursive: true });
  writeFileSync(file(win ? "blocked/node_modules" : "blocked/lib/node_modules"), "");
  writeFileSync(file(".npmrc"), "prefix=" + file("blocked"));
  if (win) writeFileSync(file("npm.cmd"), '@echo off\r\nnode.exe "%~dp0npm.cjs" %*\r\n');
  writeFileSync(file(win ? "npm.cjs" : "npm"), `#!${process.execPath}
const fs = require('node:fs'), { join, relative } = require('node:path');
const args = process.argv.slice(2), win = process.platform === 'win32';
const read = name => fs.existsSync(join(__dirname,name)) ? fs.readFileSync(join(__dirname,name),'utf8') : '';
const prefix = read('.npmrc').slice(7);
if (read('policy')) {
  const env = process.env;
  const ok = env.NPM_CONFIG_IGNORE_SCRIPTS === 'true' && env.NPM_CONFIG_USERCONFIG === join(__dirname,'.npmrc')
    && env.npm_config_registry === 'https://registry.invalid/' && env.HTTPS_PROXY === 'http://proxy.invalid/'
    && env.NODE_EXTRA_CA_CERTS === join(__dirname, 'ca.pem') && !env.MURAGE_DATA_DIR;
  fs.appendFileSync(join(__dirname,'seen'),args[0]+':'+ok+'\\n');
}
if (args[0] === '--version') { console.log('11.1.0'); process.exit(); }
if (args.join(' ') === 'config get globalconfig') { console.log(join(prefix,'etc','npmrc')); process.exit(); }
if (args.join(' ') === 'prefix -g') { console.log(prefix); process.exit(); }
const pkg = ${JSON.stringify(packages)}.find(([,name]) => args.includes(name));
if (!pkg || args[0] !== 'install' || !args.includes('-g')) process.exit(2);
if (read('error') === 'empty') process.exit();
if (read('error')) { console.error('npm error code '+read('error')+'\\nprivate output'); process.exit(1); }
const dest = args.includes('--prefix') ? args[args.indexOf('--prefix')+1] : prefix;
if (join(dest,'..') !== join(${JSON.stringify(home)},'managed-engines','npm',pkg[2])) { console.error('npm error code EACCES'); process.exit(1); }
const dir = win ? dest : join(dest,'bin'), root = join(dest,win?'':'lib','node_modules',pkg[1].replace(/@latest$/,''));
fs.mkdirSync(dir,{recursive:true}); fs.mkdirSync(root,{recursive:true});
const target = join(root,'main.js'), link = join(dir,pkg[2]+(win?'.cmd':''));
if (read('slow')) {
  fs.writeFileSync(link,'unfinished');
  fs.renameSync(link,link+'.old');
  const rollback = () => { fs.renameSync(link+'.old',link); console.error('npm error code EAI_AGAIN'); process.exit(1); };
  process.on('SIGTERM', () => setTimeout(rollback, 150));
  if (read('slow') === 'stall' && !win) setTimeout(rollback, 1500);
  else {
    const progress = setInterval(() => process.stderr.write('fetching\\n'), 40);
    setTimeout(() => { clearInterval(progress); rollback(); },600);
  }
  return;
}
fs.writeFileSync(join(root,'package.json'),JSON.stringify({name:pkg[1].replace(/@latest$/,'')}));
fs.writeFileSync(target,'#!/usr/bin/env node\\nconsole.log("'+(read('version')||'1.2.3')+'")\\n',{mode:0o755});
if (win) fs.writeFileSync(link,'@echo off\\r\\nnode.exe "%~dp0'+relative(dir,target)+'" %*\\r\\n');
else if (!fs.existsSync(link)) fs.symlinkSync(target,link);
`, { mode: 0o755 });
}, 120_000);
afterAll(async () => { await server?.close(); });

it.each(packages)("installs %s, finds it immediately and updates in a new private folder", async (id, _pkg, cli, signin) => {
  writeFileSync(file("version"), "1.2.3");
  const installed = await manage(id);
  expect(installed.status, installed.error).toBe(200);
  const [link] = await candidates(cli);
  expect(link).toContain(file("managed-engines/npm/" + cli));
  const bin = dirname(link!), prefix = win ? bin : dirname(bin);
  expect(existsSync(link!)).toBe(true);
  if (id !== "minimax") expect(installed.installedVersion).toBe("1.2.3");
  expect((await candidates(cli)).map(path => realpathSync.native(path))).toEqual([realpathSync.native(link!)]);
  if (signin) {
    const { argv, env } = await recipe(id);
    expect(argv).toContain(signin);
    expect(argv.some(arg => arg.startsWith(prefix))).toBe(true);
    expect(env.PATH.split(delimiter)).toContain(bin);
  }
  writeFileSync(file(".npmrc"), "prefix=" + file("writable"));
  writeFileSync(file("version"), "1.2.4");
  try {
    const updated = await manage(id, "update-npm");
    expect(updated.status).toBe(200);
    expect(readFileSync(file(".npmrc"), "utf8")).toBe("prefix=" + file("writable"));
    expect(await candidates(cli)).toHaveLength(1);
    const [active] = await candidates(cli);
    expect(active).not.toBe(link);
    const next = win ? dirname(active!) : dirname(dirname(active!));
    expect(dirname(next)).toBe(dirname(prefix));
    expect(readFileSync(join(prefix, win ? "" : "lib", "node_modules", _pkg.replace(/@latest$/, ""), "main.js"), "utf8")).toContain("1.2.3");
    expect(readFileSync(join(next, win ? "" : "lib", "node_modules", _pkg.replace(/@latest$/, ""), "main.js"), "utf8")).toContain("1.2.4");
    if (id !== "minimax") expect(updated.installedVersion).toBe("1.2.4");
    unlinkSync(active!);
    expect(await candidates(cli)).toEqual([]);
  } finally { writeFileSync(file(".npmrc"), "prefix=" + file("blocked")); }
}, 30_000);

it.each([["EACCES", /not allowed.*try again/i], ["EROFS", /not allowed.*try again/i], ["ENOSPC", /disk is full.*free up/i], ["ENOTFOUND", /connection.*try again/i], ["EAI_AGAIN", /connection.*try again/i], ["FETCH_ERROR", /connection.*try again/i], ["ERR_SOCKET_TIMEOUT", /connection.*try again/i], ["EBADENGINE", /Node.js.*again/i], ["E404", /setup guide/i]] as const)("reports %s without npm output", async (code, line) => {
  writeFileSync(file("error"), code);
  try {
    const { error } = await manage("clineAgent");
    expect(error ?? "").toMatch(line);
    expect(error).not.toMatch(/private output|[\r\n]/);
  } finally { unlinkSync(file("error")); }
});

it("refuses success when npm produced no launcher", async () => {
  writeFileSync(file("error"), "empty");
  try { expect((await manage("clineAgent")).error ?? "").toMatch(/could not find/i); }
  finally { unlinkSync(file("error")); }
});

it("keeps an existing independent launcher and a custom selection", async () => {
  mkdirSync(file("other"), { recursive: true });
  const other = launcher(file("other"), "cline");
  writeFileSync(other, win ? '@echo off\r\nnode.exe "%~dp0version.js" %*\r\n' : '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  writeFileSync(file("other/version.js"), 'console.log("1.0.0")');
  try {
    expect((await manage("clineAgent")).status).toBe(200);
    expect((await manage("clineAgent", "update-npm")).error).toMatch(/existing|original/i);
    expect((await manage("custom")).error).toMatch(/selected|custom/i);
    expect(existsSync(launcher(bin, "cline"))).toBe(false);
    expect(await candidates("cline")).toHaveLength(1);
  } finally { unlinkSync(other); }
});

it("keeps npm policy for every invocation", async () => {
  writeFileSync(file("policy"), "yes");
  try {
    await manage("clineAgent");
    expect(readFileSync(file("seen"), "utf8").trim().split(/\s+/)).toEqual(["--version:true", "prefix:true", "config:true", "install:true"]);
  } finally { unlinkSync(file("policy")); for (const link of await candidates("cline")) unlinkSync(link); }
});

it("allows a slow npm update to roll back the working launcher", async () => {
  writeFileSync(file("version"), "1.2.4");
  await manage("clineAgent");
  const link = (await candidates("cline"))[0]!;
  writeFileSync(file("slow"), "yes");
  try {
    const result = await manage("clineAgent", "update-npm");
    expect(existsSync(link)).toBe(true);
    expect(result.error).toMatch(/connection/i);
    expect((await manage("clineAgent")).installedVersion).toBe("1.2.4");
  } finally {
    unlinkSync(file("slow"));
    if (existsSync(link)) unlinkSync(link);
  }
});

it("gives a stalled npm update time to restore the previous program", async () => {
  writeFileSync(file("version"), "1.2.3");
  await manage("clineAgent");
  const link = (await candidates("cline"))[0]!;
  writeFileSync(file("slow"), "stall");
  try {
    const result = await manage("clineAgent", "update-npm");
    expect(existsSync(link)).toBe(true);
    expect(result.error).toMatch(/connection/i);
    const response = await fetch(server.info.url + "/api/instances?fresh=1", { headers });
    const { instances } = await response.json() as { instances: Array<{ instanceId: string; snapshot: { version?: string } }> };
    expect(instances.find(row => row.instanceId === "clineAgent")?.snapshot.version).toContain("1.2.3");
  } finally {
    unlinkSync(file("slow"));
    if (existsSync(link)) unlinkSync(link);
  }
});

it("looks past a non-program on PATH", async () => {
  writeFileSync(file("version"), "1.2.4");
  const shadow = launcher(home, "cline");
  mkdirSync(shadow);
  try {
    const result = await manage("clineAgent");
    expect(result.installedVersion).toBe("1.2.4");
    expect(await candidates("cline")).toEqual([expect.stringContaining(file("managed-engines/npm/cline"))]);
  } finally {
    rmdirSync(shadow);
    for (const link of await candidates("cline")) unlinkSync(link);
  }
});

it("leaves the writable global folder alone even when searched", async () => {
  writeFileSync(file(".npmrc"), "prefix=" + file("writable"));
  expect((await manage("clineAgent")).status).toBe(200);
  expect(existsSync(launcher(file(win ? "writable" : "writable/bin"), "cline"))).toBe(false);
  expect(await candidates("cline")).toEqual([expect.stringContaining(file("managed-engines/npm/cline"))]);
  expect(existsSync(launcher(bin, "cline"))).toBe(false);
});

it("refuses caller arguments and requests without the desktop proof", async () => {
  expect((await manage("clineAgent", "install-npm", { prefix: home })).status).toBe(400);
  expect((await manage("clineAgent", "install-npm", {}, { "content-type": "application/json" })).status).not.toBe(200);
});
