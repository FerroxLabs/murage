// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The booted-server fixture and the Codex command case shared by the learn-run-api*.test.mjs parts (one 870 s file split so each
// part stays inside the suite's per-file budget; every test and assertion is unchanged). Synthetic text only.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { loadScenario } from "./learn-scenario.mjs";
import { httpApp } from "./learn-run.mjs";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const FAKE_CLAUDE = join(ROOT, "server/testing/fake-claude-cli.ts");
const SECRET = randomBytes(32).toString("hex");
export const NAME = "Crumb Corner";
export const scenario = loadScenario();
export async function withServer(run, { managed = false, reflectionUrl, serverProbe, language } = {}) {
  const port = await freePortBlock([0, 1]), base = `http://127.0.0.1:${port}`;
  chmodSync(FAKE_CLAUDE, 0o755);
  const home = mkdtempSync(join(tmpdir(), "murage-learnrun-"));
  mkdirSync(join(home, ".murage"), { recursive: true });
  const preload = ["process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;"];
  if (serverProbe) preload.push(serverProbe);
  if (managed) {
    const managedFile = join(home, "etc/claude-code/managed-settings.json");
    mkdirSync(dirname(managedFile), { recursive: true });
    writeFileSync(managedFile, "{}\n");
    preload.push(`
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const {lstatSync} = fs;
      fs.lstatSync = (path, ...args) => lstatSync(path === '/etc/claude-code/managed-settings.json' ? ${JSON.stringify(managedFile)} : path, ...args);
      syncBuiltinESMExports();
    `);
  }
  if (managed || reflectionUrl) preload.push(`
    import {readFileSync} from "node:fs";
    const wall = Date.now.bind(Date), skew = ${JSON.stringify(join(home, "clock-skew"))};
    Date.now = () => {
      try { return wall() + (Number(readFileSync(skew, "utf8")) || 45) * 60_000; }
      catch { return wall(); }
    };
  `);
  // The scripted engine names the stand when asked for one (the teach line carries "bakery").
  const instances = {
    claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_STATE: join(home, "fake-state"), FAKE_CLAUDE_DUMP_LOG: join(home, "engine-turns.jsonl"),
      FAKE_CLAUDE_MENTION_MARKER: "weekend bakery stand", FAKE_CLAUDE_MENTION_REPLY: `I'd call it **${NAME}**: it sounds small and warm.` }, config: { cli: FAKE_CLAUDE } },
  };
  if (reflectionUrl) instances.reflection = {
    driver: "openai-compat", config: { url: reflectionUrl, model: "fixture-model", apiKeyEnv: "H114" },
  };
  writeFileSync(join(home, ".murage/config.json"), JSON.stringify({ instances, language }));
  let child;
  const stop = () => waitForExit(child, { signal: "SIGTERM" });
  const start = async () => {
    child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload.join("\n")), join(ROOT, "server/index.ts")], {
      windowsHide: true, cwd: ROOT, stdio: ["ignore", "ignore", "ignore"],
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(reflectionUrl ? { H114: "fixture" } : {}),
        HOME: home, USERPROFILE: home, TZ: "UTC", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: SECRET },
    });
    for (const deadline = Date.now() + 40_000; ;) {
      try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw Error("server never came up");
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  };
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": SECRET, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  try {
    await start();
    const restart = async () => { await stop(); await start(); };
    await run(httpApp({ call, engine: "claude", restart, poll: 100, turnCap: 40_000 }), call, home);
  } finally { if (child) await stop(); await removeTempDir(home); }
}

export async function teach(app, bot, chat) {
  const lines = [];
  for (const { text } of scenario.teach) {
    const turn = await app.turn(bot, chat, text);
    expect(turn.outcome).toBe("completed");
    lines.push(turn.ownerLine);
  }
  return lines;
}

export async function listed(call, bot, kinds) {
  const response = await call("POST", "/api/memory/action", { action: "list", botId: bot, kinds });
  expect(response.status).toBe(200);
  return response.json.records;
}

/** The Codex command case (`fault` as in the test's case list): the runner's own command against a stand-in package. */
export async function codexCommand(fault) {
  const incomplete = fault === true;
  const unconfirmedStop = fault === "unconfirmed stop";
  const stopFault = fault === "unclean stop" || unconfirmedStop;
  const cleanupFault = fault === "cleanup failure";
  const evidenceFault = fault === "private evidence failure";
  const t = mkdtempSync(join(tmpdir(), "murage-learncodex-")), sha = "c0dec0dec0dec0dec0dec0dec0dec0dec0dec0de";
  try {
    for (const dir of ["bin", "home/.codex", "app/resources", "out", "tmp"]) mkdirSync(join(t, dir), { recursive: true });
    writeFileSync(join(t, "bin/codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(t, "home/.codex/auth.json"), "{}\n");
    writeFileSync(join(t, "app/version"), "38.0.0\n");
    writeFileSync(join(t, "app/resources/package.json"), JSON.stringify({ name: "murage", version: "1.0.26", murageSourceSha: sha }));
    writeFileSync(join(t, "preload.mjs"), "process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;\n");
    writeFileSync(join(t, "config.json"), JSON.stringify({ instances: { codex: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy",
      FAKE_CLAUDE_MENTION_MARKER: "bakery", FAKE_CLAUDE_MENTION_REPLY: `I'd call it **${NAME}**: a warm name for a bakery stand.` }, config: { cli: FAKE_CLAUDE } } } }));
    writeFileSync(join(t, "app/murage"), ["#!/bin/sh", `echo boot >> "${t}/boots"`, `cp "${t}/config.json" "$MURAGE_DATA_DIR/config.json"`, `cd "${ROOT}"`,
      `exec env -i PATH="$PATH" HOME="${t}/home" TZ=UTC MURAGE_DATA_DIR="$MURAGE_DATA_DIR" MURAGE_PORT="$MURAGE_PORT" MURAGE_WEBHOOK_PORT="$MURAGE_WEBHOOK_PORT" ` +
      `TMPDIR="$TMPDIR" MURAGE_BOOT_NONCE="$MURAGE_BOOT_NONCE" MURAGE_DEV_DESKTOP_SECRET="$MURAGE_DEV_DESKTOP_SECRET" "${process.execPath}" --import "${t}/preload.mjs" server/index.ts`, ""].join("\n"), { mode: 0o755 });
    chmodSync(FAKE_CLAUDE, 0o755);
    const source = join(ROOT, "scripts/release-canary/learn-run.mjs");
    const args = [source, "codex"];
    if (incomplete || stopFault || cleanupFault || evidenceFault) {
      const probe = join(t, "fault.mjs");
      writeFileSync(probe, `
        import { ChildProcess } from 'node:child_process';
        import fs, { appendFileSync } from 'node:fs';
        import { basename } from 'node:path';
        import timers from 'node:timers/promises';
        import { syncBuiltinESMExports } from 'node:module';
        process.umask(0o022);
        const sleep = timers.setTimeout;
        timers.setTimeout = (ms, ...args) => sleep(ms === 60_000 || (${unconfirmedStop} && ms === 100) ? 1 : ms, ...args);
        syncBuiltinESMExports();
        const completed = new Set();
        const fetchFromServer = globalThis.fetch;
        let teachId;
        globalThis.fetch = async (url, opts) => {
          if (!teachId && opts?.method === 'POST' && url.endsWith('/messages')) {
            const { text, sendId } = JSON.parse(opts.body);
            if (text === ${JSON.stringify(scenario.immediate.teach.text)}) teachId = sendId;
          }
          const response = await fetchFromServer(url, opts);
          if (!url.includes('/turn-state?') || !response.ok) return response;
          const state = await response.json();
          if (state.terminalOutcome === 'completed') {
            completed.add(state.sendId);
            if (${incomplete} && state.sendId === teachId) state.terminalOutcome = 'failed';
          }
          return Response.json(state);
        };
        ${cleanupFault || evidenceFault ? `
        const method = "${cleanupFault ? "rmSync" : "writeFileSync"}";
        const perform = fs[method];
        let blockedFixture;
        fs[method] = (path, ...args) => {
          if (${cleanupFault} && basename(path).startsWith('learn-smooth-data-')) blockedFixture ??= path;
          if (${cleanupFault ? "path === blockedFixture" : "basename(path) === 'learn-codex-private.json'"}) {
            appendFileSync(${JSON.stringify(join(t, "filesystem-fault"))}, completed.size + '\\n');
            throw Object.assign(new Error('fixture filesystem refused'), { code: 'EACCES' });
          }
          return perform(path, ...args);
        };
        syncBuiltinESMExports();
        ` : ""}
        ${stopFault ? `
        const kill = ChildProcess.prototype.kill;
        const held = new Set();
        const schedule = globalThis.setTimeout;
        if (${unconfirmedStop}) {
          globalThis.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 2000 ? 20 : ms, ...args);
          process.on('exit', () => {
            for (const child of held) {
              if (kill.call(child, 0)) appendFileSync(${JSON.stringify(join(t, "still-running"))}, 'alive\\n');
              kill.call(child, 'SIGKILL');
            }
          });
        }
        ChildProcess.prototype.kill = function(signal) {
          if (this.spawnfile !== ${JSON.stringify(join(t, "app/murage"))}) return kill.call(this, signal);
          if (${unconfirmedStop}) {
            if (!held.has(this)) appendFileSync(${JSON.stringify(join(t, "shutdowns"))}, completed.size + '\\n');
            held.add(this);
            return false;
          }
          if (signal !== 'SIGTERM') return kill.call(this, signal);
          const signalled = kill.call(this, 'SIGKILL');
          if (signalled) appendFileSync(${JSON.stringify(join(t, "shutdowns"))}, completed.size + '\\n');
          return signalled;
        };
        ` : ""}
      `);
      args.unshift("--import", probe);
    }
    const run = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", timeout: 420_000,
      env: { PATH: `${join(t, "bin")}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: join(t, "home"), TMPDIR: join(t, "tmp"), TREE_SHA: sha, LEARN_APP_DIR: join(t, "app"), LEARN_OUT: join(t, "out") } });
    if (cleanupFault || evidenceFault) {
      expect(run.error).toBeUndefined();
      expect(readFileSync(join(t, "filesystem-fault"), "utf8").split("\n")[0], "the denied operation followed twelve completed turns").toBe("12");
      const remaining = readdirSync(join(t, "tmp")).filter(name => name.startsWith("learn-smooth-data-"));
      expect({ stdout: run.stdout.trim().split("\n"), receipt: existsSync(join(t, "out/learn-codex.json")), exit: run.status, remaining: remaining.length }, "a filesystem failure cannot publish a passing verdict").toEqual({
        stdout: [
          `LEARN-SCENARIO v2 ${sha.slice(0, 10)} codex desktop FAIL run did not finish; inspect learn-codex-private.log`,
          `IMMEDIATE-SCENARIO v2 ${sha.slice(0, 10)} codex desktop FAIL run did not finish`,
        ],
        receipt: false,
        exit: 1,
        remaining: cleanupFault ? 1 : 0,
      });
      return;
    }
    if (stopFault) {
      expect(run.error).toBeUndefined();
      expect(readFileSync(join(t, "shutdowns"), "utf8").split("\n")[0], "the forced stop followed four completed turns").toBe("4");
      const dataDirs = readdirSync(join(t, "tmp")).filter(name => name.startsWith("learn-smooth-data-"));
      if (unconfirmedStop) {
        expect(readFileSync(join(t, "still-running"), "utf8")).toContain("alive\n");
        expect(dataDirs, "a fixture with no confirmed exit remains on disk").toHaveLength(1);
      }
      expect(readFileSync(join(t, "boots"), "utf8"), "a failed shutdown prevents the next fixture launch").toBe("boot\n");
      expect(run.status).toBe(1);
      expect(run.stdout).toContain("IMMEDIATE-SCENARIO v2 " + sha.slice(0, 10) + " codex desktop FAIL run did not finish");
      if (!unconfirmedStop) expect(dataDirs, "the exited fixture's data is removed").toEqual([]);
      return;
    }
    expect(run.stdout.trim().split("\n"), "the two result lines for codex").toEqual([
      `LEARN-SCENARIO v2 ${sha.slice(0, 10)} codex desktop NOT-OFFERED no reflection step (pip-reflect-host.ts no-text-only-turn)`,
      `IMMEDIATE-SCENARIO v2 ${sha.slice(0, 10)} codex desktop ${incomplete ? "FAIL reached=2" : "PASS reached=3"}/3 known=3/3 other_bot=3/3 after_delete=3/3`]);
    expect(run.status, "a failed teach turn prevents an IMMEDIATE pass").toBe(incomplete ? 1 : 0);
    const kept = JSON.parse(readFileSync(join(t, "out/learn-codex-private.json"), "utf8"));
    expect([kept.runs.length, kept.immediate.length, kept.counter ?? null], "no learn or counter run, three IMMEDIATE runs").toEqual([0, 3, null]);
    const report = JSON.parse(readFileSync(join(t, "out/learn-codex.json"), "utf8"));
    const mode = statSync(join(t, "out/learn-codex-private.json")).mode & 0o777;
    expect({ sha: report.sha, engine: report.engine, mode }, "exact package and engine, owner-only private replies").toEqual({ sha, engine: "codex", mode: 0o600 });
    expect(readdirSync(join(t, "tmp")).filter(name => name.startsWith("learn-smooth-data-")), "the bots' data dirs are removed").toEqual([]);
  } finally { await removeTempDir(t); }
}
