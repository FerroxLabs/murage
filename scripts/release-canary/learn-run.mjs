// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING H114: the learn scenario on the signed desktop package with a real engine, on a canary machine.
// Owners: this runner = q1026-realengine; the canary sitting, engine sign-ins and the machines = Sean.
//   TREE_SHA=<40-hex RC> LEARN_APP_DIR=<unpacked signed app> node scripts/release-canary/learn-run.mjs claude|fuigo|codex [yesterday]
// The yesterday arm runs for Claude or Fuigo from 09:00–09:25 UTC and asks after 10:01 UTC, in the same sitting.
// Codex has no reflection step on desktop (pip-reflect-host.ts:12,78 no-text-only-turn, MAIN :24548 (1)): for codex only case
// IMMEDIATE is run, and the learn line says NOT-OFFERED, so no text of ours promises learning for Codex bots.
// Real time only (about 5 x 30 minutes per engine). Made-up facts only. Writes the two result lines to stdout and
// learn-<engine>.json (counts and result lines) to LEARN_OUT; the replies stay in learn-<engine>-private.json there.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { pipEpisodeId } from "../../server/memory/pip-kinds.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { immediateRun, judgeImmediate, judgeLearn, learnRun, loadScenario } from "./learn-scenario.mjs";
import { dateControls, runYesterday, yesterdayMidnight } from "./learn-yesterday.mjs";
import { prerequisites } from "../smoothness/real-engine.mjs";
import { isMainModule } from "../smoothness/smooth-config.mjs";
import { packagedLayout, packagedSourceSha, readAppMetadata, readElectronVersion, serverLaunch, stopOwnedServer } from "../smoothness/packaged.mjs";

const PIP_KINDS = ["self-trait", "relation", "commitment", "concern", "episode"]; // pip-kinds.ts PIP_ALL_KINDS the list returns
const TURN_LAYERS = ["learned", "working-context", "where-i-belong", "project-status", "now"];
const LIST_KINDS = ["fact", "self-trait", "relation", "commitment", "concern", "checkpoint", "episode", "evidence"];
const isToolSave = row => row.kind === "fact" && row.assertion === "assistant-inference";

/** The learn scenario's `app` over the owner routes of a booted server. `call(method, path, body)` -> { status, json }. */
export function httpApp({ call, engine, model, restart, turnCap = 300_000, poll = 1000, wait = sleep, now = Date.now }) {
  const ok = (response, what) => { if (response.status < 200 || response.status > 299) throw Error(`${what} answered ${response.status}`); return response.json; };
  const memory = async body => ok(await call("POST", "/api/memory/action", body), `memory ${body.action}`);
  // The list without a view is the screen's active rows; a memory_save starts as a candidate (authority.ts), so read both.
  const records = async bot => (await Promise.all([undefined, "candidate"].map(state => memory({ action: "list", botId: bot, kinds: LIST_KINDS, ...(state ? { state } : {}) }))))
    .flatMap(page => page.records ?? []);
  // The engine's own default model, as smooth.mjs loadInstances reads it ("default" is no model id a real engine accepts).
  const modelOf = async () => {
    const instance = (ok(await call("GET", "/api/instances"), "instances").instances ?? []).find(item => item.instanceId === engine);
    return model ?? (instance?.models?.default || [instance?.models?.options ?? []].flat().map(o => (typeof o === "string" ? o : o?.id ?? o?.value)).find(Boolean));
  };
  return {
    async makeBot(name) {
      const { bot } = ok(await call("POST", "/api/bots", { name, modelSelection: { instanceId: engine, model: await modelOf() }, requireAvailableModel: model === undefined }), "create bot");
      // No computer use: a learning chat needs no tools, and an approval card would hold the turn open.
      ok(await call("PATCH", `/api/bots/${bot.id}`, { computer: "off" }), "computer off");
      return bot.id;
    },
    // The owner's bot setting reflection obeys (Keep a continuous self + reflect; pip-reflect-host.ts, pip-reflect.ts gate).
    // "memory-paused": continuity on, and the bot's switch on the Memory screen off (MemorySection.tsx learning-bot).
    async setLearning(bot, learning) {
      ok(await call("PATCH", `/api/bots/${bot}`, learning === false ? { continuity: false } : { continuity: true, continuityOptions: { reflect: true } }), "continuity");
      if (learning !== "memory-paused") return;
      const { learning: status } = ok(await call("GET", "/api/memory/status"), "memory status");
      await memory({ action: "learning-bot", botId: bot, enabled: false, learningRevision: status.revision });
    },
    async newChat(bot) { return ok(await call("POST", `/api/bots/${bot}/tasks`, {}), "new chat").task.threadId; },
    async deleteChat(bot, chat) { ok(await call("DELETE", `/api/bots/${bot}/tasks/${chat}`), "delete chat"); },
    async setRecallZone(timeZone) {
      const owner = ok(await call("PUT", "/api/owner/timezone", { timeZone }), "owner timezone");
      if (owner.timeZone !== timeZone) throw Error("owner timezone did not apply");
      await memory({ action: "configure", mode: "active" });
    },
    async turn(bot, chat, text) {
      const sendId = randomUUID();
      if ((await call("POST", `/api/bots/${bot}/messages`, { text, threadId: chat, sendId })).status !== 202) return { outcome: "refused", reply: "", request: "" };
      let terminal = null;
      for (const t0 = now(); terminal === null && now() - t0 < turnCap; await wait(poll)) {
        const state = await call("GET", `/api/bots/${bot}/turn-state?${new URLSearchParams({ threadId: chat, sendId })}`);
        if (state.status === 200 && state.json?.sendId === sendId && typeof state.json.terminalOutcome === "string") terminal = state.json.terminalOutcome;
      }
      const messages = ok(await call("GET", `/api/threads/${chat}/messages?limit=200`), "messages").messages ?? [];
      const asked = messages.findLastIndex(row => row.role === "user" && row.text === text);
      const rows = asked < 0 ? [] : messages.slice(asked + 1);
      const reply = rows.filter(row => row.role === "bot" && row.kind === "text" && typeof row.text === "string").map(row => row.text).join("\n");
      const searched = rows.some(({ tool }) => tool?.ok === true && (tool.action?.name ?? tool.name)?.split("__").at(-1)?.toLowerCase() === "thread_search");
      // What the app handed the engine for this turn, read at once: the system text the last turn carried and its message layers
      // (bot-shapes.ts MESSAGE_LAYERS). Rows that show current state (notebook, persona) are not this turn's request.
      const shapes = ok(await call("GET", `/api/bots/${bot}/shapes`), "shapes");
      const request = [...(shapes.rows ?? []).filter(row => TURN_LAYERS.includes(row.id)).map(row => row.text ?? ""), shapes.lastTurn?.text ?? ""].join("\n");
      const owner = messages[asked];
      return { outcome: terminal ?? "timeout", reply, request, searched, ownerLine: owner && { id: owner.id, at: owner.at } };
    },
    async learnedRecords(bot, teachChat, closingMessageId) {
      // The model writer keys its episode to the last admitted owner message. Daily traces use a separate ID.
      const episode = teachChat && closingMessageId ? pipEpisodeId(bot, teachChat, closingMessageId) : null;
      return (await records(bot)).map(row => ({ id: row.id, text: row.text,
        by: isToolSave(row) ? "tool" : row.kind === "episode" && row.state === "active" && row.id === episode ? "reflection" : "other" }));
    },
    async hasModelEpisode(bot) {
      // The owner identity read exposes the writer's provenance on active episodes.
      for (let cursor = ""; ;) {
        const page = await memory({ action: "identity-read", botId: bot, cursor });
        if (page.records.some(row => row.kind === "episode" && JSON.parse(row.entities)[1] !== "trace")) return true;
        if (!page.nextCursor) return false;
        cursor = page.nextCursor;
      }
    },
    // No owner route returns the continuity budget per chat (extract.ts continuity-budget rows): reported as unknown.
    async reflectionCost() { return { requests: null, tokens: null }; },
    restart,
    async forget(bot) {
      // The owner Forget control clears background rows, including those that cannot prove model reflection.
      for (const row of await records(bot)) if (!isToolSave(row)) await memory(PIP_KINDS.includes(row.kind)
        ? { action: "forget-pip", id: row.id, expectedVersion: row.version } : { action: "forget", kind: "record", id: row.id });
    },
  };
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

if (isMainModule(import.meta.url, process.argv[1])) {
  const engine = process.argv[2], sha = process.env.TREE_SHA ?? "";
  const yesterday = process.argv[3] === "yesterday";
  const label = yesterday ? "YESTERDAY-SCENARIO" : "LEARN-SCENARIO";
  const out = resolve(process.env.LEARN_OUT || join(tmpdir(), "learn-evidence"));
  mkdirSync(out, { recursive: true });
  const missing = ["claude", "fuigo", "codex"].includes(engine) ? prerequisites(engine, process.env) : ["engine claude|fuigo|codex"];
  const learns = engine !== "codex";
  if (!/^[a-f0-9]{40}$/.test(sha)) missing.push("full RC SHA in TREE_SHA");
  if (!process.env.LEARN_APP_DIR) missing.push("LEARN_APP_DIR signed package");
  if (yesterday && engine === "codex") missing.push("yesterday needs Claude or Fuigo");
  const midnight = yesterday ? yesterdayMidnight(Date.now()) : null;
  if (yesterday && midnight === null) missing.push("start between 09:00 and 09:25 UTC");
  if (missing.length) { console.log(`${label} NOT RUN (${engine}: ${missing.join("; ")})`); process.exit(1); }
  const app = packagedLayout(process.env.LEARN_APP_DIR), meta = readAppMetadata(app.resources);
  if (packagedSourceSha(app.resources) !== sha) { console.log(`${label} FAIL packaged source commit does not match TREE_SHA`); process.exit(1); }
  const runs = [], immediate = [], secret = randomBytes(24).toString("hex");
  let server = null, port = 0, data = null;
  const dataDirs = [];
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" }, signal: AbortSignal.timeout(120_000) });
    const text = await response.text();
    let json = {}; try { json = JSON.parse(text); } catch {}
    return { status: response.status, json };
  };
  const start = async () => {
    const bootNonce = randomBytes(24).toString("hex");
    const launchId = createHash("sha256").update(bootNonce).digest("hex");
    const launch = serverLaunch({ appDir: process.env.LEARN_APP_DIR, appVersion: meta.version, electronVersion: readElectronVersion(app).version, work: ROOT,
      env: { ...process.env, MURAGE_DATA_DIR: data, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_DEV_DESKTOP_SECRET: secret, MURAGE_BOOT_NONCE: bootNonce },
      execPath: process.execPath });
    const log = openSync(join(out, `${yesterday ? "yesterday" : "learn"}-${engine}-private.log`), "a", 0o600);
    server = spawn(launch.executable, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ["ignore", log, log, ...(process.platform === "win32" ? ["ipc"] : [])], windowsHide: true });
    closeSync(log);
    for (let i = 0; i < 600; i++) {
      if (server.exitCode !== null || server.signalCode !== null) throw Error("packaged server exited during startup");
      const health = await call("GET", "/api/health").catch(() => null);
      if (health?.status === 200) {
        if (health.json.launch !== launchId) throw Error("health answered from outside the fixture launch");
        return;
      }
      await sleep(1000);
    }
    throw Error("packaged server did not become healthy");
  };
  const stop = async () => {
    const child = server;
    const graceful = await stopOwnedServer({ child, platform: process.platform, send: message => child.send(message), kill: signal => child.kill(signal), spawnSync, sleep });
    await waitForExit(child, { graceMs: 2000 });
    server = null;
    if (!graceful) throw Error("packaged server did not shut down gracefully");
  };
  const fresh = async () => { data = realpathSync.native(mkdtempSync(join(tmpdir(), "learn-smooth-data-"))); dataDirs.push(data); port = await freePortBlock([0, 1]); await start(); };
  const cleanup = () => {
    let firstError;
    // Keep the active fixture directory if its server's exit could not be confirmed.
    for (const dir of dataDirs) {
      if (server && dir === data) continue;
      try { rmSync(dir, { recursive: true, force: true }); } catch (error) { firstError ??= error; }
    }
    if (firstError) throw firstError;
  };
  const clock = { now: Date.now, sleep: ms => sleep(ms) };
  let code = 1, scenario = { version: 2 };
  try {
    if (yesterday) {
      await fresh();
      const result = await runYesterday({ app: httpApp({ call, engine }), clock, midnight, moveControls: async (controls, at) => {
        await stop();
        await dateControls(join(data, "messages.db"), controls, at);
        await start();
      } });
      await stop();
      cleanup();
      const { status, completed, searched, found, decoys, trials } = result;
      writeFileSync(join(out, `yesterday-${engine}.json`), JSON.stringify({ sha, engine, ...result }, null, 2) + "\n");
      console.log(`${label} ${sha.slice(0, 10)} ${engine} desktop ${status} completed=${completed}/${trials} searched=${searched}/${trials} found=${found}/${trials} decoys=${decoys}/${trials}`);
      code = status === "PASS" ? 0 : 1;
    } else {
      scenario = loadScenario();
      // One fresh data dir (and so a fresh bot with no 30-minute reflection spacing) per run.
      for (let i = 0; i < scenario.pass.runs; i++) {
        await fresh();
        if (learns) runs.push(await learnRun({ scenario, app: httpApp({ call, engine, restart: async () => { await stop(); await start(); } }), clock }));
        immediate.push(await immediateRun({ scenario, app: httpApp({ call, engine }), clock }));
        await stop();
      }
      const counters = [];
      for (const learning of learns ? [false, "memory-paused"] : []) {
        await fresh();
        counters.push(await learnRun({ scenario, app: httpApp({ call, engine }), clock, learning }));
        await stop();
      }
      cleanup();
      const [counter, pausedCounter] = counters;
      const learn = learns ? judgeLearn(scenario, runs, counter, { sha, engine, pausedCounter })
        : { status: "NOT-OFFERED", line: `LEARN-SCENARIO v${scenario.version} ${sha.slice(0, 10)} ${engine} desktop NOT-OFFERED no reflection step (pip-reflect-host.ts no-text-only-turn)` };
      const now = judgeImmediate(scenario, immediate, { sha, engine });
      const strip = run => (run === undefined ? null : JSON.parse(JSON.stringify(run, (key, value) => (key === "reply" ? undefined : value))));
      writeFileSync(join(out, `learn-${engine}-private.json`), JSON.stringify({ runs, immediate, counter, pausedCounter }, null, 2) + "\n", { mode: 0o600 });
      writeFileSync(join(out, `learn-${engine}.json`), JSON.stringify({ sha, engine, learn, immediate: now, runs: runs.map(strip), counter: strip(counter), pausedCounter: strip(pausedCounter), continuity: learns ? "set on by the runner" : "not set (no reflection step)" }, null, 2) + "\n");
      console.log(learn.line);
      console.log(now.line);
      code = (learn.status === "PASS" || !learns) && now.status === "PASS" ? 0 : 1;
    }
  } catch {
    // Never print provider error text or credentials; a crashed run is a FAIL, never NOT-RUN.
    if (yesterday) console.log(`${label} ${sha.slice(0, 10)} ${engine} desktop FAIL run did not finish; inspect yesterday-${engine}-private.log`);
    else {
      console.log(`LEARN-SCENARIO v${scenario.version} ${sha.slice(0, 10)} ${engine} desktop FAIL run did not finish; inspect learn-${engine}-private.log`);
      console.log(`IMMEDIATE-SCENARIO v${scenario.version} ${sha.slice(0, 10)} ${engine} desktop FAIL run did not finish`);
    }
    if (server) await stop().catch(() => {});
    try { cleanup(); } catch { /* Leave the remaining fixture data for inspection. */ }
  }
  process.exit(code);
}
