// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// WIN-CLAUDE-RESUME: a chat keeps its native session across an app restart on a slow machine. End to end against the real harness and
// the fake CLI, with the real 50 ms lineage time budget (the child runs without VITEST). One slow cold read in the resume check, on a
// session nothing was revoked from, must still resume it.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fixturePlatformEnv } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { prepareFixtureRecall } from "./testing/recall-ready-fixture.ts";
import { memoryVerificationMeter } from "./testing/memory-verification-fixture.ts";
// MAIN RULING INT-CONFLICT-DEFAULT: resume metadata is the generation-fenced
// checkpoint plus task sidecars, the same durable projection the server boots.
// Producer owner: recall-scope-c; fixture consumer owner: c4-misc-a2.
import { readBotRecords } from "./bot-turn-state.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
// MAIN RULING INT-CONFLICT-DEFAULT: retained mounted sessions use the exact
// reviewed scripted S2 receipt; native BG admission and every resume check stay live.
const RETAINED_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "claude-retained-session-preload.mjs")).href;
const PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "slow-lineage-preload.mjs")).href;
const DESKTOP_SECRET = "d".repeat(64);
const DESKTOP_HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET } as const;
const REPLAY_MARK = "here is the conversation so far.]";

interface BotView { id: string; threadId: string; busy: boolean }
interface TaskRow { threadId: string; resumeCursors?: Record<string, unknown> }
interface BotRow { id: string; tasks?: TaskRow[] }

describe("a chat's native session across a restart on a slow machine", () => {
  let child: ChildProcess | undefined;
  let home: string;
  let base: string;
  let port: number;
  let stderr = "";
  let dump: string;
  let flag: string;

  const request = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...DESKTOP_HEADERS, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() as any };
  };

  const start = async () => {
    stderr = "";
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href, "--import", RETAINED_PRELOAD, "--import", pathToFileURL(join(SERVER_DIR, "testing", "recall-ready-preload.mjs")).href, "--import", PRELOAD, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...fixturePlatformEnv(),
        ...powerBlockTestEnv(),
        MURAGE_ENGINE_EXCLUSION_PATH: memoryVerificationMeter(),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
        MURAGE_TEST_SLOW_LINEAGE_FLAG: flag,
        // a short required-server wait, so the pending approvals server is reported in seconds
        MURAGE_MCP_REQUIRED_WAIT_MS: "1500",
        MURAGE_MCP_RECOVERY_MS: "2000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // MAIN RULING INT-CONFLICT-DEFAULT: inspect both runtime diagnostic
    // streams; keep the original exact no-continuation-reset assertion.
    child.stdout!.on("data", (chunk) => (stderr += chunk));
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };
  const stop = async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    child = undefined;
  };

  const taskOf = (bot: BotView): TaskRow | undefined =>
    (readBotRecords(join(home, ".murage")) as BotRow[]).find((row) => row.id === bot.id)?.tasks?.find((task) => task.threadId === bot.threadId);

  const turn = async (bot: BotView, text: string): Promise<{ argv: string[]; prompt: string }> => {
    // q1022-idlefix (MAIN-RULING 2026-11-25T12:40:11Z): the bounded fixture wait (30 s) is itself the guarded behaviour: after a boot
    // or restart with nobody active, the bot's recall view is ready for its turn. Named assertion, not a fixture Error.
    const recall = await prepareFixtureRecall(join(home, ".murage"), bot.id, bot.threadId).then(() => "ready", (error: unknown) => String((error as Error)?.message ?? error));
    expect(recall, "the bot's recall view is ready for its turn after a boot or restart on an idle minute (a turn never loses memory because the app was idle)").toBe("ready");
    rmSync(dump, { force: true });
    const sentAt = new Date().toISOString();
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
    let seen: { argv: string[]; prompt: unknown } | undefined;
    await expect.poll(() => {
      try {
        const receipt = JSON.parse(readFileSync(dump, "utf8")) as NonNullable<typeof seen>;
        if (JSON.stringify(receipt.prompt)?.includes(text)) seen = receipt;
      } catch (error) {
        if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      return seen;
    }, { timeout: 20_000, message: `the native prompt contains ${text}` }).toBeDefined().catch(error => {
      const path = join(home, ".murage", "native", `${bot.threadId}.ndjson`);
      const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1) : [];
      const frames = lines.map(line => JSON.parse(line)).filter(frame => frame.at >= sentAt);
      const replies = frames.filter(frame => frame.dir === "in" && frame.msg?.type === "control_response");
      const latestStatus = replies.map(frame => frame.msg.response?.response?.mcpServers).findLast(Array.isArray) ?? [];
      console.info("native prompt receipt", {
        sent: frames.filter(frame => frame.dir === "out" && frame.msg?.type === "user").length,
        replies: replies.length,
        lastReplyMs: replies.length ? Date.parse(replies.at(-1).at) - Date.parse(sentAt) : null,
        servers: latestStatus.flatMap(({ name, status }: { name: string; status: string }) =>
          ["muragebox", "agents", "murage-memory"].includes(name) && /^(connected|pending|failed|disabled)$/.test(status) ? [`${name}:${status}`] : []),
        mcp: frames.flatMap(frame => typeof frame.msg?.mcpGate === "string"
          ? frame.msg.mcpGate.match(/waitedMs=\d+|readiness=\w+|(?:muragebox|agents):(?:pending|failed|connected)|unchecked=[\w-]+/g) ?? []
          : []),
      });
      throw error;
    });
    await expect.poll(async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: BotView) => b.id === bot.id)?.busy, { timeout: 20_000 }).toBe(false);
    if (text === "second message" && !seen!.argv.includes("--resume"))
      console.info("fixture-resume refusal", stderr.split("\n").filter(line => line.includes("memory continuation reset")).join("\n"));
    return { argv: seen!.argv, prompt: JSON.stringify(seen!.prompt) };
  };

  beforeAll(async () => {
    const fake = FAKE_CLAUDE;
    chmodSync(fake, 0o755);
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    home = mkdtempSync(join(tmpdir(), "murage-resume-slow-check-"));
    dump = join(home, "fake-claude-dump.json");
    flag = join(home, "slow-lineage-once");
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          // The resume row reads the native prompt and cursor. The other row takes the real relay path.
          environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_MCP_CATALOG_ONLY: "1" },
          config: { cli: fake },
        },
        // A missing approval broker prevents any prompt. Messaging tools can fail while a chat continues.
        "claude-slow-tools": {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_MCP_READY_MS: JSON.stringify({ agents: -1 }) },
          config: { cli: fake },
        },
      },
    }));
    await start();
  }, 40_000);

  afterAll(async () => {
    await stop();
    await removeTempDir(home);
  });

  it("resumes the same session when one read of the resume check is slow, and needs no replay", async () => {
    const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
    const created = await request("POST", "/api/bots", { name: "Slow check", modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as BotView;
    expect((await request("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);

    const first = await turn(bot, "remember the word HERON-ONE");
    const cursor = first.argv[first.argv.indexOf("--session-id") + 1]!;
    await expect.poll(() => taskOf(bot)?.resumeCursors?.claude, { timeout: 10_000, message: `the fake turn must save its native cursor; stderr: ${stderr.slice(-5000)}` }).toBe(cursor);

    await stop();
    await start();
    writeFileSync(flag, "1");
    const resumed = await turn(bot, "second message");
    // the slow read really happened on this turn's check
    expect(existsSync(flag)).toBe(false);
    expect(stderr).not.toContain("memory continuation reset");
    expect(resumed.argv[resumed.argv.indexOf("--resume") + 1], stderr.slice(-20000)).toBe(cursor);
    expect(resumed.prompt).not.toContain(REPLAY_MARK);
  }, 120_000);

  it("keeps the cursor of a first turn whose messaging tools never finished loading", async () => {
    const modelSelection = { instanceId: "claude-slow-tools", model: "claude-sonnet-5" };
    const created = await request("POST", "/api/bots", { name: "Slow tools", modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as BotView;
    expect((await request("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);

    const first = await turn(bot, "remember the word EGRET-ONE");
    expect(first.prompt).toMatch(/the tools for messaging other bots(?: and memory)? did not finish loading/);
    expect(first.prompt).toContain("remember the word EGRET-ONE");
    expect(JSON.parse(readFileSync(dump, "utf8")).mcpAtPrompt.muragebox).toBe("connected");
    const cursor = first.argv[first.argv.indexOf("--session-id") + 1]!;
    await expect.poll(() => taskOf(bot)?.resumeCursors?.["claude-slow-tools"], { timeout: 10_000, message: `the fake turn must save its native cursor; stderr: ${stderr.slice(-5000)}` }).toBe(cursor);

    await stop();
    await start();
    const resumed = await turn(bot, "second message");
    expect(resumed.argv[resumed.argv.indexOf("--resume") + 1], stderr.slice(-20000)).toBe(cursor);
    expect(resumed.prompt).not.toContain(REPLAY_MARK);
  }, 120_000);
});
