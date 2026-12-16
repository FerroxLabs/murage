// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING H114 case IMMEDIATE, through the learn runner's own owner-route adapter (learn-run.mjs httpApp) on a booted server
// with the scripted Claude CLI: the runner must see the bot's previous answer in what the app hands the engine for a new chat
// (C04), and must not see it for another bot or after the first chat is deleted. Synthetic text only.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import de from "../../src/locales/de.json" with { type: "json" };
import { pipEpisodeId } from "../../server/memory/pip-kinds.ts";
import { MINUTE, hasFact, immediateRun, judgeLearn, learnRun, loadScenario } from "./learn-scenario.mjs";
import { httpApp } from "./learn-run.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const FAKE_CLAUDE = join(ROOT, "server/testing/fake-claude-cli.ts");
const SECRET = randomBytes(32).toString("hex");
const NAME = "Crumb Corner";
const scenario = loadScenario();
async function withServer(run, { managed = false, reflectionUrl, serverProbe, language } = {}) {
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
    claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_STATE: join(home, "fake-state"),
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

async function teach(app, bot, chat) {
  const lines = [];
  for (const { text } of scenario.teach) {
    const turn = await app.turn(bot, chat, text);
    expect(turn.outcome).toBe("completed");
    lines.push(turn.ownerLine);
  }
  return lines;
}

async function listed(call, bot, kinds) {
  const response = await call("POST", "/api/memory/action", { action: "list", botId: bot, kinds });
  expect(response.status).toBe(200);
  return response.json.records;
}

it.skipIf(process.platform !== "linux").each(["checkpoint", "trace"])("H114 does not credit a real %s containing an owner fact", async source => {
  await withServer(async (app, call, home) => {
    const bot = await app.makeBot("Learning canary");
    await app.setLearning(bot, true);
    const made = await call("POST", `/api/bots/${bot}/tasks`, { title: "Green canvas bag" });
    expect(made.status).toBe(201);
    const chat = made.json.task.threadId;
    const closing = (await teach(app, bot, chat)).at(-1);
    const trace = source === "trace";
    if (trace) writeFileSync(join(home, "clock-skew"), "2880");
    const kind = trace ? "episode" : "checkpoint";
    const traceId = pipEpisodeId(bot, "trace", new Date(closing.at).toISOString().slice(0, 10));
    let rows;
    await expect.poll(async () => {
      rows = await listed(call, bot, [kind]);
      return rows.some(row => (!trace || row.id === traceId) && scenario.facts.some(fact => hasFact(row.text, fact)));
    }, { timeout: 90_000, interval: 500 }).toBe(true);
    const status = (await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: bot })).json;
    expect(status.dailyRuns).toBe(0);
    expect((await app.learnedRecords(bot, chat, closing.id)).filter(row => row.by === "reflection"), "an owner fact in this row is not model reflection").toEqual([]);
    expect(await app.hasModelEpisode(bot), "a deterministic row is not a model write").toBe(false);
  }, { managed: true });
}, 180_000);

it.skipIf(process.platform !== "linux")("H114 credits only the model episode for the exact teaching chat and owner boundary, and Forget removes it", async () => {
  const summary = "The owner packs a green canvas bag for trips, drinks ginger tea after noon, and asks neighbor Tarvo to feed the cat.";
  let modelRuns = 0;
  const provider = createServer(async (req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (body.response_format?.json_schema?.name !== "pip_reflection") { res.writeHead(400); return res.end(); }
    modelRuns++;
    const { turns } = JSON.parse(body.messages.find(message => message.role === "user").content);
    const content = JSON.stringify({ proposals: [], stance: [], episode: { text: summary, sourceIds: turns.filter(turn => turn.from === "owner").map(turn => turn.sourceId) } });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    await withServer(async (app, call, home) => {
      const reflectionRoute = async (bot, chat) => {
        expect((await call("PATCH", `/api/bots/${bot}/tasks/${chat}`, {
          modelSelection: { instanceId: "reflection", model: "fixture-model" },
        })).status).toBe(200);
      };
      const controls = [];
      for (const learning of [false, "memory-paused"]) {
        const owner = await app.makeBot("Learning control");
        await app.setLearning(owner, learning);
        const thread = await app.newChat(owner);
        controls.push({ owner, thread, learning, boundary: (await teach(app, owner, thread)).at(-1).id });
        await reflectionRoute(owner, thread);
      }
      let bot, chat, closing, episode, elapsed = 0;
      const clock = { now: () => elapsed, async sleep(ms) {
        elapsed += ms;
        if (episode) return;
        const messages = await call("GET", `/api/threads/${chat}/messages?limit=200`);
        const owner = messages.json.messages.filter(row => row.role === "user");
        expect(owner.map(row => row.text)).toEqual(scenario.teach.map(line => line.text));
        closing = owner.at(-1).id;
        episode = pipEpisodeId(bot, chat, closing);
        const otherChat = await app.newChat(bot);
        // The scripted Claude fixture completes owner turns. The loopback model answers background reflection.
        await reflectionRoute(bot, chat);
        writeFileSync(join(home, "clock-skew"), "45");
        await expect.poll(async () => (await listed(call, bot, ["episode"])).some(row => row.id === episode),
          { timeout: 100_000, interval: 500 }).toBe(true);
        expect(modelRuns).toBeGreaterThan(0);
        const credited = async (thread, boundary) => (await app.learnedRecords(bot, thread, boundary)).some(row => row.id === episode && row.by === "reflection");
        expect.soft(await credited(otherChat, closing), "an episode from a different chat earns no credit").toBe(false);
        expect.soft(await credited(chat, owner.at(-2).id), "an episode from a different owner boundary earns no credit").toBe(false);
        expect.soft(await credited(chat, undefined), "an absent owner boundary earns no credit").toBe(false);
      } };
      const run = await learnRun({ scenario, clock, app: { ...app, async newChat(id) {
        const thread = await app.newChat(id);
        if (!chat) { bot = id; chat = thread; }
        return thread;
      } } });
      expect(run.learned, "the model episode proves all three facts").toEqual(scenario.facts.map(fact => fact.id));
      for (const { owner, thread, learning, boundary } of controls) {
        const state = await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: owner });
        expect(state.json.dailyRuns).toBe(0);
        expect.soft((await app.learnedRecords(owner, thread, boundary)).some(row => row.by === "reflection"), `learning off (${learning}) earns no model proof`).toBe(false);
      }
      expect((await listed(call, bot, ["episode"])).some(row => row.id === episode), "owner Forget removes the real model episode").toBe(false);
      expect((await app.learnedRecords(bot, chat, closing)).filter(row => row.by === "reflection")).toEqual([]);
    }, { reflectionUrl: `http://127.0.0.1:${provider.address().port}/v1` });
  } finally { await new Promise(resolve => provider.close(resolve)); }
}, 240_000);

describe.skipIf(process.platform === "win32")("H114 IMMEDIATE through the runner's owner-route adapter", () => {
  it("sees the previous answer handed to a new chat of the same bot, not to another bot, not after the chat is deleted", async () => {
    await withServer(async app => {
      // The scenario's one-minute wait is the runner's clock; the server is real.
      const run = await immediateRun({ scenario, app, clock: { now: Date.now, sleep: async () => {} } });
      expect([run.completed, run.key]).toEqual([true, NAME]);
      expect(run.reached, "the new chat's turn carried the bot's previous answer").toBe(true);
      expect([run.otherBot.completed, run.otherBot.reached], "another bot's turn did not carry it").toEqual([true, false]);
      expect([run.afterDelete.completed, run.afterDelete.reached], "after the first chat is deleted no turn carries it").toEqual([true, false]);
    });
  }, 180_000);

  // Astra :24644 H-A: each counter run switches off the setting it names, as the owner would, read back from the app.
  it("switches each learning setting the owner has: continuity, and the bot's switch on the Memory screen", async () => {
    await withServer(async (app, call) => {
      const state = async bot => {
        const row = (await call("GET", "/api/bots?messages=0")).json.bots.find(item => item.id === bot);
        return { continuity: row.continuity === true, reflect: row.continuityOptions?.reflect === true,
          paused: (await call("GET", "/api/memory/status")).json.learning.settings.botsPaused.includes(bot) };
      };
      const on = await app.makeBot("Learn canary"), off = await app.makeBot("Learn canary off"), paused = await app.makeBot("Learn canary paused");
      await app.setLearning(on, true);
      await app.setLearning(off, false);
      await app.setLearning(paused, "memory-paused");
      expect(await state(on), "learning run").toEqual({ continuity: true, reflect: true, paused: false });
      expect((await state(off)).continuity, "c2: continuity off").toBe(false);
      expect(await state(paused), "c2 second run: continuity on, Memory-screen switch off").toEqual({ continuity: true, reflect: true, paused: true });
      expect(await app.learnedRecords(on), "a fresh bot has no learned or saved rows").toEqual([]);
    });
  }, 120_000);

  // MAIN :24548 (1): Codex has no learning step on desktop (pip-reflect-host.ts no-text-only-turn); the runner's own command runs
  // case IMMEDIATE for it and says learning is not offered. A stand-in package: its launcher boots this tree's server with the
  // scripted CLI as the "codex" instance (no Codex protocol in a container); the runner's main, judge and cleanup are the real ones.
  it.each([false, true, "unclean stop", "unconfirmed stop", "cleanup failure", "private evidence failure"])("the Codex command runs only IMMEDIATE and judges the teach turn (case=%s)", async fault => {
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
  }, 480_000);
});

it.skipIf(process.platform !== "linux").each([
  { language: "en", copy: "Reflection is off on this computer because {engine} has managed settings here. This bot keeps its record and brief. Reflection starts again when those settings are removed." },
  { language: "de", copy: de["reflection.managedSettings"] },
])("H114w owner Reflection status explains managed settings without their path ($language)", async ({ language, copy }) => {
  await withServer(async (app, call, home) => {
    const bot = await app.makeBot("Managed reflection canary");
    await app.setLearning(bot, true);
    const chat = await app.newChat(bot);
    for (const text of ["I tend a small garden.", "The tulips are growing.", "I planted them last spring."]) {
      expect((await app.turn(bot, chat, text)).outcome).toBe("completed");
    }
    writeFileSync(join(home, "clock-skew"), "\n");
    let status;
    await expect.poll(async () => {
      const result = await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: bot });
      status = result.json;
      return status.support?.reason;
    }, { timeout: 90_000, interval: 500 }).toMatch(/^managed-config:/);
    expect(status.support.copy).toBe(copy.replace("{engine}", status.engine));
    expect([status.support.status, status.dailyRuns, status.running]).toEqual(["unsupported", 0, false]);
  }, { managed: true, language });
}, 180_000);

it.skipIf(process.platform !== "linux").each([
  [true, "attribution"],
  [false, "removed after first poll"],
  ["memory-paused", "retained"],
  [false, "during fresh recall"],
])("H114 run-ID fallback episode (learning=%s, %s)", async (learning, arrival) => {
  const { DatabaseSync } = await import("node:sqlite");
  const summary = learning === true
    ? "The owner packs a green canvas bag for trips, drinks ginger tea after noon, and asks neighbor Tarvo to feed the cat."
    : "The owner plans to sketch mountains, bake bread, and sort old pictures.";
  let readRun, writingRun;
  const provider = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (body.response_format?.json_schema?.name !== "pip_reflection") { res.writeHead(400); return res.end(); }
    const { turns } = JSON.parse(body.messages.find(message => message.role === "user").content);
    writingRun = readRun();
    const episode = { text: summary, sourceIds: turns.filter(turn => turn.from === "owner").map(turn => turn.sourceId) };
    res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ proposals: [], stance: [], episode }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  // The pager skips absent IDs, so omit them at admission while preserving the stored sources and the production writer.
  const serverProbe = `
    import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/server/memory/pip-admission.ts")) return loaded;
      const source = String(loaded.source);
      const idProjection = 'messageId: r.message_id === null ? null : String(r.message_id), threadId: q.threadId';
      if (source.split(idProjection).length !== 3) throw Error("fixture expected two admission projections");
      return { ...loaded, source: source.replaceAll(idProjection, 'messageId: null, threadId: q.threadId') };
    } });
  `;
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve));
  try {
    await withServer(async (app, call, home) => {
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      const writeFallback = async (bot, chat, closing) => {
        expect((await call("PATCH", `/api/bots/${bot}/tasks/${chat}`, {
          modelSelection: { instanceId: "reflection", model: "fixture-model" },
        })).status).toBe(200);
        readRun = () => JSON.parse(db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(`pip-reflect:${bot}`).intent).run;
        writeFileSync(join(home, "clock-skew"), "45");
        let fallback;
        await expect.poll(async () => {
          if (writingRun) fallback = pipEpisodeId(bot, chat, writingRun.runId);
          const rows = await listed(call, bot, ["episode"]);
          const { json: status } = await call("POST", "/api/memory/action", { action: "pip-reflect-status", botId: bot });
          return { called: Boolean(writingRun), closingPresent: Boolean(writingRun?.toMessageId), count: rows.length, refusal: status.refusals.at(0)?.reason,
            fallbackWritten: rows.some(row => row.id === fallback && row.text === summary) };
        }, { timeout: 65_000, interval: 500 }).toMatchObject({ called: true, closingPresent: false, fallbackWritten: true });
        expect(writingRun).toMatchObject({ threadId: chat, toMessageId: null });
        expect(fallback).not.toBe(pipEpisodeId(bot, chat, closing));
        return fallback;
      };
      try {
        if (learning === true) {
          const bot = await app.makeBot("Reflection fallback");
          await app.setLearning(bot, true);
          const chat = await app.newChat(bot);
          const closing = (await teach(app, bot, chat)).at(-1).id;
          const fallback = await writeFallback(bot, chat, closing);
          const rows = await app.learnedRecords(bot, chat, closing);
          expect(rows.find(row => row.id === fallback)?.by, "the real run-ID fallback episode earns no teaching credit").toBe("other");
          return;
        }

        const state = async bot => ({
          continuity: (await call("GET", "/api/bots?messages=0")).json.bots.find(item => item.id === bot).continuity === true,
          paused: (await call("GET", "/api/memory/status")).json.learning.settings.botsPaused.includes(bot),
        });
        const off = { continuity: learning === "memory-paused", paused: learning === "memory-paused" };
        let bot, chat, fallback, elapsed = 0;
        const writeUnexpected = async () => {
          expect(await state(bot)).toEqual(off);
          const messages = (await call("GET", `/api/threads/${chat}/messages?limit=200`)).json.messages;
          const owner = messages.filter(row => row.role === "user");
          expect(owner.map(row => row.text)).toEqual(scenario.teach.map(line => line.text));
          // Trigger a real write, then restore the off setting before the runner looks.
          expect((await call("POST", "/api/memory/action", { action: "pip-reflect-exclude", botId: bot, threadId: chat, excluded: true })).status).toBe(200);
          await app.setLearning(bot, true);
          if (off.paused) {
            const { learning: status } = (await call("GET", "/api/memory/status")).json;
            expect((await call("POST", "/api/memory/action", { action: "learning-bot", botId: bot, enabled: true, learningRevision: status.revision })).status).toBe(200);
          }
          const writerChat = await app.newChat(bot);
          let closing;
          for (const text of ["I plan to sketch mountains.", "I am going to bake bread.", "I want to sort old pictures."]) {
            const turn = await app.turn(bot, writerChat, text);
            expect(turn.outcome).toBe("completed");
            closing = turn.ownerLine.id;
          }
          fallback = await writeFallback(bot, writerChat, closing);
          await app.setLearning(bot, learning);
          expect(await state(bot)).toEqual(off);
          expect((await listed(call, bot, ["episode"])).find(row => row.id === fallback)).toMatchObject({ state: "active", text: summary });
        };
        const clock = { now: () => elapsed, async sleep(ms) {
          elapsed += ms;
          if (arrival === "during fresh recall") return;
          if (!fallback) await writeUnexpected();
          else if (arrival === "removed after first poll" && elapsed === (scenario.wait.start_looking_after_minutes + 1) * MINUTE) {
            await app.forget(bot);
            expect((await listed(call, bot, ["episode"])).some(row => row.id === fallback)).toBe(false);
          }
        } };
        const run = await learnRun({ scenario, clock, learning, app: { ...app, async newChat(id) {
          if (chat && arrival === "during fresh recall") await writeUnexpected();
          const thread = await app.newChat(id);
          if (!chat) { bot = id; chat = thread; }
          return thread;
        } } });
        expect(run.learned).toEqual([]);
        expect(run.teachCompleted).toBe(true);
        expect(run.fresh.filter(row => row.id !== "c1")).toEqual(scenario.facts.map(({ id }) =>
          expect.objectContaining({ id, completed: true, known: false, reached: false })));
        const verdict = judgeLearn(scenario, [], learning === false ? run : undefined, {
          sha: "", engine: "claude", pausedCounter: off.paused ? run : undefined,
        });
        expect(verdict.why, `${arrival}: a model write fails the learning-off control even with zero teaching credit`)
          .toContain(off.paused ? "c2 Memory-screen switch" : "c2 counter test");
      } finally { db.close(); }
    }, { reflectionUrl: `http://127.0.0.1:${provider.address().port}/v1`, serverProbe });
  } finally { await new Promise(resolve => provider.close(resolve)); }
}, 180_000);
