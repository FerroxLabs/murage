// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pidAlive } from "../procs.ts";
import { descendantPids } from "./process-tree.ts";
import { nativeProcessList } from "./win-process-table.ts";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string> = {};
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + "/api/" + path, {
    method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect(response.ok, method + " " + path + " " + response.status).toBe(true);
  return await response.json() as any;
}

beforeAll(async () => {
  const cli = fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url));
  fixture = await launchVerificationServer(process.env, undefined, {
    // Windows: with an empty PATH Murage's Git Bash wrapper cannot start, and Claude would run without the shells between it and its tools.
    env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1", ...(process.platform === "win32" ? { PATH: join(process.env.SystemRoot ?? "C:\\Windows", "System32") } : {}) }, dumpLog: true,
    instrumentationSource: `
      const fs = await import('node:fs'), path = await import('node:path');
      const dir = process.env.MURAGE_DATA_DIR;
      process.env.MURAGE_MEMCORE = "1";
      if (process.platform === "win32") {
        process.env.FAKE_CLAUDE_BUILD_PROBE = path.join(dir, 'build-probe');
        // Observe the separate tool jobs through each launcher's own program PID report.
        const { ChildProcess } = await import('node:child_process');
        const spawn = ChildProcess.prototype.spawn;
        ChildProcess.prototype.spawn = function(options) {
          const result = spawn.call(this, options);
          if (options.args.some(arg => /job-launcher[.][jt]s$/.test(arg)) && options.args.some(arg => /-proxy[.][jt]s$/.test(arg))) {
            let line = '';
            this.stdio[3].on('data', chunk => {
              line += chunk;
              if (!line.includes('\\n')) return;
              const { pid } = JSON.parse(line);
              if (pid) fs.appendFileSync(path.join(dir, 'relay-pids'), JSON.stringify([this.pid, pid]) + '\\n');
            });
          }
          return result;
        };
      }
      const home = path.join(process.env.HOME, '.fuigo');
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'auth.json'), '{}');
      const file = path.join(dir, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.instances.acp = {
        driver: 'fuigoAgent', displayName: 'Fixture', config: { cli: ${JSON.stringify(cli)} },
        environment: {
          FAKE_ACP_RPC_LOG: path.join(dir, 'rpc'), FAKE_ACP_MCP_TIMELINE: path.join(dir, 'timeline'),
          FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized',
          FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_PROMPT_SCOPE: '1',
        },
      };
      config.instances.second = { ...config.instances.verification, displayName: 'Second fixture' };
      fs.writeFileSync(file, JSON.stringify(config));
    `,
  });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "desktop-secret")).secret };
}, 60_000);
afterAll(async () => { await fixture?.close(); });

function rows(file: string) {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}

const relayPids = () => rows(join(fixture.info.dataDir, "relay-pids")).flat() as number[];

async function chat(engine: string, name = engine) {
  const claude = engine === "Claude";
  const instanceId = claude ? "verification" : "acp";
  const { models } = (await api("GET", "instances")).instances.find((row: any) => row.instanceId === instanceId);
  const model = claude ? "sonnet" : models?.options?.[0]?.id || models?.default || "fixture-model";
  const { bot } = await api("POST", "bots", { name, modelSelection: { instanceId, model } });
  const route = "bots/" + bot.id;
  const { threadId } = bot;
  await api("PATCH", route, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false, fullAccess: false });
  const idle = async () => (await api("GET", "bots?messages=0")).bots.find((b: any) => b.id === bot.id)
    .tasks.find((task: any) => task.threadId === threadId)?.busy === false;
  const prompts = () => claude ? rows(fixture.fixtureDumpLogPath)
    : rows(join(fixture.info.dataDir, "timeline")).filter(row => row.event === "prompt");
  const processes = () => (claude ? prompts() : rows(join(fixture.info.dataDir, "rpc")).filter(row => row.method === "session/prompt"))
    .map(row => row.pid as number);
  const send = async (text: string) => {
    const count = prompts().length;
    const start = Date.now();
    await api("POST", route + "/messages", { text, threadId });
    await expect.poll(() => prompts().length, { timeout: 40_000 }).toBe(count + 1);
    await expect.poll(idle, { timeout: 40_000 }).toBe(true);
    return start;
  };
  return { route, threadId, prompts, processes, send, stop: () => api("POST", route + "/interrupt", { threadId }) };
}

it.each(["Claude", "Fuigo"])("%s receives ten messages in one chat on the first process", async engine => {
  const { prompts, processes, send, stop } = await chat(engine);
  const starts: number[] = [];
  const offset = prompts().length;
  try {
    for (let i = 0; i < 10; i++) starts.push(await send("Plain message " + i));
    const received = prompts().slice(offset);
    const pids = processes().slice(offset);
    const ms = received.map((row, i) => (engine === "Claude" ? row.promptWallMs : row.at) - starts[i]!);
    console.info(engine, "send to prompt ms", ms.join(","), "processes", new Set(pids).size);
    expect(ms.every(value => value >= 0)).toBe(true);
    expect(pids[0]).toBeGreaterThan(0);
    expect(pids).toEqual(Array(10).fill(pids[0]));
  } finally {
    const reasons = readFileSync(fixture.info.logPath, "utf8").match(/(?:claude close|acp close|acp pool-refused|claude s2r|warm pool |claude dispatch )[^\n]*/g);
    console.info(engine, reasons?.map(line => line.match(/(?:reason|miss|shell)=[\w-]+/g)?.join(" ")).filter(Boolean).join(","));
    await stop();
  }
}, 120_000);

if (process.platform === "win32") {
  /** The tool processes started since `offset` that still run now, with the kernel's creation order. Most ended with their message, and a
   * number alone may soon name another program. */
  const tools = (offset: number) => {
    const started = new Set(relayPids().slice(offset));
    expect(started.size).toBeGreaterThan(0);
    const running = nativeProcessList();
    expect(running).not.toBeNull();
    return Object.fromEntries(running!.filter(entry => started.has(entry.pid) && entry.exe !== "").map(entry => [entry.pid, entry.seq]));
  };
  it.each(["prompt", "status"])("Claude retires a build watcher started at %s before handing off", async at => {
    const { processes, send, stop } = await chat("Claude", "Build " + at);
    const file = join(fixture.info.dataDir, "build-probe");
    const probe = () => JSON.parse(readFileSync(file, "utf8"));
    try {
      const offset = relayPids().length;
      await send("Begin work");
      const first = processes().at(-1)!;
      writeFileSync(file, JSON.stringify({ at, lives: tools(offset) }));
      if (at === "prompt") {
        await send("Run the build");
        expect(processes().at(-1)).toBe(first);
        expect(probe().error).toBeUndefined();
        writeFileSync(file, JSON.stringify({ ...probe(), lives: { ...probe().lives, ...tools(offset) } }));
      }
      await send("Continue work");
      const receipt = probe();
      expect(receipt.error).toBeUndefined();
      expect(receipt.engine).toBe(first);
      expect(receipt.parentGone).toBe(true);
      expect(receipt.receiver).toBe(processes().at(-1));
      expect({ reused: receipt.receiver === first, reconnectedWithWatcher: !!receipt.reconnected, survivors: receipt.survivors })
        .toEqual({ reused: false, reconnectedWithWatcher: false, survivors: [] });
    } finally {
      if (existsSync(file)) unlinkSync(file);
      await stop();
    }
  }, 60_000);

  // A command left running that reads word for word like a tool helper's own: nothing but its being there tells it from the helper.
  it.each(["prompt", "status", "reconnect"])("Claude retires a second copy of its tool helper's command started at %s before handing off", async at => {
    const { processes, send, stop } = await chat("Claude", "Copy " + at);
    const file = join(fixture.info.dataDir, "build-probe"), hello = file + "-hello", secrets = file + "-secrets";
    const socket = "\\\\.\\pipe\\murage-copy-" + process.pid + "-" + at;
    const relay = createServer(connection => {
      connection.on("error", () => {});
      connection.once("data", line => { writeFileSync(hello + ".new", String(JSON.parse(String(line)).pid)); renameSync(hello + ".new", hello); });
    });
    await new Promise<void>(resolve => relay.listen(socket, resolve));
    try {
      const offset = relayPids().length;
      await send("Begin work");
      const first = processes().at(-1)!;
      writeFileSync(file, JSON.stringify({ at, lives: tools(offset), same: { socket, hello, secrets } }));
      if (at === "prompt") await send("Run the copy");
      await send("Continue work");
      const receipt = JSON.parse(readFileSync(file, "utf8"));
      expect(receipt.error).toBeUndefined();
      expect(receipt.engine).toBe(first);
      expect(receipt.command).toContain("murage-exec");
      expect({ reused: processes().at(-1) === first, survivors: receipt.survivors }).toEqual({ reused: false, survivors: [] });
    } finally {
      for (const path of [file, hello, secrets]) if (existsSync(path)) unlinkSync(path);
      relay.close();
      await stop();
    }
  }, 60_000);
}

for (const engine of ["Claude", "Fuigo"]) {
  it.each(["Stop", "permissions", "tools", "provider", "Forget", "restart"])("%s retires a waiting " + engine + " and its tools", async action => {
    const { route, send, processes, stop } = await chat(engine, engine + " " + action);
    const phrase = "copper folding lantern " + action + " " + engine;
    try {
      const offset = relayPids().length;
      await send(phrase);
      const tools = relayPids().slice(offset);
      if (process.platform === "win32") expect(tools.length).toBeGreaterThan(0);
      const pid = processes().at(-1)!;
      expect(pidAlive(pid)).toBe(true);
      const children = await descendantPids(pid);
      expect(children).not.toBeNull();
      switch (action) {
        case "Stop": await stop(); break;
        case "permissions": await api("PATCH", route, { autoApprove: true, fullAccess: false }); break;
        case "tools": await api("PATCH", route, { browser: true }); break;
        case "provider": await api("PATCH", route, { modelSelection: { instanceId: "second", model: "sonnet" } }); break;
        case "Forget": await api("POST", "memory/action", { action: "notes-forget", phrase, idempotencyKey: Date.now() + "-chat-" + engine }); break;
        case "restart":
          await fixture.restart();
          headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "desktop-secret")).secret };
          break;
      }
      await expect.poll(() => [pid, ...children!, ...tools].filter(pidAlive), { timeout: 5_000 }).toEqual([]);
    } finally {
      if (action !== "restart") await stop();
    }
  }, 60_000);
}
