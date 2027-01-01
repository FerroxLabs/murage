// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from "node:events";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { FAKE_FLUX_BROKER_INSTRUMENTATION } from "./testing/fake-flux-broker.ts";
type RoomMessage = { role: string; kind: string; text: string; tool?: { name: string } };
const engineFixture = new URL("./testing/fake-acp-cli.ts", import.meta.url).href;
const members = ["Helper", "Partner"] as const;
let fixture: VerificationServer;
let secret: string;
const api = async <T = unknown>(method: string, path: string, expected: number, body?: unknown): Promise<T> => {
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret },
    body: JSON.stringify(body),
  });
  const reply = await response.json() as T;
  expect(response.status, `${method} ${path}: ${JSON.stringify(reply)}`).toBe(expected);
  return reply;
};
const authenticate = async () => {
  secret = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string }).secret;
};
type ModelRequest = { sid: string; restored: number; history: string[] };
const tracePath = (member: string) => join(fixture.info.dataDir, member + ".jsonl");
const trace = (member: string, offset = 0): ModelRequest[] => {
  const path = tracePath(member);
  if (!existsSync(path)) return [];
  const fd = openSync(path, "r");
  try {
    const tail = Buffer.alloc(fstatSync(fd).size - offset);
    let read = 0;
    while (read < tail.length) {
      const bytes = readSync(fd, tail, read, tail.length - read, offset + read);
      if (!bytes) throw new Error("Room history trace was truncated");
      read += bytes;
    }
    return tail.length ? tail.toString("utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  } finally { closeSync(fd); }
};
const empty = (member: string) => {
  const home = join(fixture.info.dataDir, member);
  for (const file of readdirSync(home)) unlinkSync(join(home, file));
};

describe.skipIf(process.platform === "win32")("M304 room history at the model", () => {
  let botIds: string[];
  let grokIds: string[];
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, turnLog: { replies: ["Bookmark noted", "The amber one"] }, instrumentationSource: `
      ${FAKE_FLUX_BROKER_INSTRUMENTATION}
      const fs = await import("node:fs");
      const path = await import("node:path");
      const root = process.env.MURAGE_DATA_DIR;
      for (const dir of [".fuigo", ".grok"]) {
        const auth = path.join(process.env.HOME, dir);
        fs.mkdirSync(auth, { recursive: true });
        fs.writeFileSync(path.join(auth, "auth.json"), "{}");
      }
      const cli = path.join(root, "room-history-engine.mjs");
      const cache = JSON.stringify(path.join(root, "fixture-engine-compile-cache"));
      fs.writeFileSync(cli, '#!/usr/bin/env -S node --experimental-strip-types\\n'
        + 'import { enableCompileCache, flushCompileCache } from "node:module";\\nenableCompileCache(' + cache + ');\\n'
        + 'await import(' + JSON.stringify(${JSON.stringify(engineFixture)}) + ');\\nflushCompileCache();', { mode: 0o755 });
      const config = path.join(root, "config.json");
      const cfg = JSON.parse(fs.readFileSync(config, "utf8"));
      for (const name of ${JSON.stringify(members)}) {
        const home = path.join(root, name);
        fs.mkdirSync(home, { recursive: true });
        cfg.instances[name] = { driver: "fuigoAgent", config: { cli, fullAuto: false }, environment: {
          FAKE_ACP_MODE: "room-history", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODELS: "fake-acp-model", FAKE_ACP_UNIQUE_SESSIONS: "1",
          FAKE_ACP_SESSION_HISTORY_DIR: home, FAKE_ROOM_MEMBER: name, FAKE_ROOM_TRACE: path.join(root, name + ".jsonl"),
        } };
        cfg.instances["Grok" + name] = { driver: "grokAgent", config: { cli, fullAuto: false }, environment: {
          ...cfg.instances[name].environment, FAKE_ACP_MODELS: "grok-4.7", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized",
        } };
      }
      cfg.instances.verification.environment = { FAKE_CLAUDE_GONE_SESSION: "*", FAKE_CLAUDE_GONE_LOG: path.join(root, "gone.log") };
      fs.writeFileSync(config, JSON.stringify(cfg));
    ` });
    await authenticate();
    await api("POST", "/api/memory/action", 200, { action: "configure", mode: "capture" });
    botIds = [];
    grokIds = [];
    for (const name of members) for (const grok of [false, true]) {
      const instanceId = grok ? "Grok" + name : name;
      const { bot } = await api<{ bot: { id: string } }>("POST", "/api/bots", 201, { name: instanceId, modelSelection: { instanceId, model: grok ? "grok-4.7" : "fake-acp-model" } });
      await api("PATCH", `/api/bots/${bot.id}`, 200, { computer: "off", browser: false, composio: false });
      (grok ? grokIds : botIds).push(bot.id);
    }
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  const waitForRoom = (id: string) => expect.poll(async () => {
    const { groups } = await api<{ groups: { id: string; working: boolean; busyBotId?: string }[] }>("GET", "/api/bots?messages=0", 200);
    const current = groups.find(row => row.id === id);
    return Boolean(current && !current.working && !current.busyBotId);
  }, { timeout: 10000, interval: 30 }).toBe(true);
  const run = async (form: "kept" | "empty" | "lost" | "restart" | "project" | "grokLost" | "grokRecall" | "grokBinding", count: number) => {
    const memberIds = form === "grokBinding" ? grokIds : form.startsWith("grok") ? [grokIds[0], botIds[1]] : botIds;
    const measurements: { once: boolean; restored: number; sid: string }[] = [];
    const missed: string[] = [];
    const recalls: string[] = [];
    for (let i = 0; i < count; i++) {
      const label = `${form}${i}`;
      const { group } = await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", 201, {
        name: "Planning room", memberIds, setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
        ...(form === "project" ? { channelProject: { goal: "Plan the fixture project" } } : {}),
      });
      const path = `/api/threads/${group.threadId}/messages?limit=100`;
      const expected: string[] = [];
      for (let round = 1; round <= 8; round++) {
        if (form === "empty") for (const member of members) empty(member);
        if ((form === "lost" || form === "grokLost") && round === 5) empty(members[0]);
        if (form === "grokRecall" && round === 8) empty(members[0]);
        if (form === "restart" && round === 5) {
          const stopped = once(fixture.child, "exit");
          fixture.child.kill("SIGKILL");
          await stopped;
          await fixture.restart();
          await authenticate();
        }
        const offset = members.map(member => statSync(tracePath(member), { throwIfNoEntry: false })?.size ?? 0);
        const owner = `OWNER_${label}_${round}${round === 1 ? " The color is amber." : round === 8 ? " What color did I name first?" : ""}`;
        await api("POST", `/api/groups/${group.id}/messages`, 202, { threadId: group.threadId, text: owner });
        await expect.poll(async () => {
          const { messages } = await api<{ messages: RoomMessage[] }>("GET", path, 200);
          return messages.some(row => row.tool?.name.includes("could not answer:")) ||
            messages.filter(row => row.role === "bot" && row.kind === "text").length === round * 2;
        }, { timeout: 10000, interval: 30 }).toBe(true).catch(async error => {
          const { messages } = await api<{ messages: RoomMessage[] }>("GET", path, 200);
          const notes = messages.map(row => row.tool?.name ?? row.kind);
          console.error(notes, readFileSync(fixture.info.logPath, "utf8").split("\n")
            .filter(line => /could not|error|failed|not ready|fuigo|refus|room dispatch/i.test(line)).slice(-20).join("\n"));
          throw error;
        });
        await waitForRoom(group.id);
        const { messages } = await api<{ messages: RoomMessage[] }>("GET", path, 200);
        const failures = messages.flatMap(row => row.tool?.name.includes("could not answer:") ? [row.tool.name] : []);
        expect(messages.filter(row => row.role === "bot" && row.kind === "text"), `${label} round ${round}: ${failures.join(", ")}`).toHaveLength(round * 2);
        expected.push(owner);
        for (const [index, member] of members.entries()) {
          const requests = trace(member, offset[index]);
          expect(requests, `${label} round ${round} member ${member}`).toHaveLength(1);
          const { history, restored, sid } = requests[0]!;
          const rows = history.flatMap(text => text.split("\n").flatMap(line => {
            const row = /^(?:[^:\n]+: )?(OWNER_\w+_\d+(?: .*)?|REPLY_\w+)$/.exec(line)?.[1];
            return row ? [row] : [];
          }));
          const missing = expected.filter(row => !rows.includes(row));
          if (missing.length) missed.push(`${label}/${round}/${member}: ${missing.join(",")}`);
          measurements.push({ once: rows.length === expected.length && expected.every((row, index) => rows[index] === row), restored, sid });
          expected.push(`REPLY_${label}_${round}_${member}${round === 8 ? "_RECALLED_AMBER" : ""}`);
        }
        if (round === 8) {
          const replies = new Set(members.map(member => `REPLY_${label}_8_${member}_RECALLED_AMBER`));
          for (const row of messages) {
            if (row.role === "bot" && row.kind === "text" && replies.has(row.text)) recalls.push(row.text);
          }
        }
      }
    }
    return { measurements, missed, recalls };
  };

  it("kept desktop homes carry all history once across 160 requests", async () => {
    const { measurements, missed, recalls } = await run("kept", 10);
    expect(measurements.filter(row => row.once), "requests with exactly one copy").toHaveLength(160);
    expect(measurements.filter(row => row.restored > 0)).toHaveLength(140);
    expect(missed).toEqual([]);
    expect(recalls).toHaveLength(20);
  }, 620000);

  it("empty Cloud homes carry all history once across 160 requests", async () => {
    const { measurements, missed, recalls } = await run("empty", 10);
    expect(measurements.filter(row => row.once), "requests with a full replay and no second copy").toHaveLength(160);
    expect(measurements.filter(row => row.restored > 0)).toHaveLength(0);
    expect(missed).toEqual([]);
    expect(recalls).toHaveLength(20);
  }, 620000);

  it.each(["lost", "restart", "grokLost"] as const)("%s sessions get full history and can recall the first message", async form => {
    const { measurements, missed, recalls } = await run(form, 1);
    expect(measurements[8], "first request after the reset").toMatchObject({ restored: 0, once: true });
    expect(measurements[8]!.sid).not.toBe(measurements[6]!.sid);
    expect(measurements.filter(row => row.once)).toHaveLength(16);
    expect(measurements[9]!.restored > 0).toBe(form !== "restart");
    expect(measurements.slice(-4).every(row => row.restored > 0)).toBe(true);
    expect(missed).toEqual([]);
    expect(recalls).toHaveLength(2);
  }, 90000);

  it.each(["grokRecall", "grokBinding"] as const)("%s replays the full room once when Grok must start fresh", async form => {
    const { measurements, missed, recalls } = await run(form, 1);
    const fresh = form === "grokRecall" ? 14 : 2;
    expect(measurements[fresh]).toMatchObject({ restored: 0, once: true });
    expect(measurements[fresh]!.sid).not.toBe(measurements[fresh - 2]!.sid);
    expect(measurements.filter(row => row.restored > 0)).toHaveLength(form === "grokRecall" ? 13 : 0);
    expect(measurements.filter(row => row.once)).toHaveLength(16);
    expect(missed).toEqual([]);
    expect(recalls).toHaveLength(2);
  }, 90000);

  it("a project room keeps its room history and project frame on a native resume", async () => {
    const { measurements, missed, recalls } = await run("project", 1);
    expect(measurements.filter(row => row.once)).toHaveLength(16);
    expect(measurements.filter(row => row.restored > 0)).toHaveLength(14);
    expect(missed).toEqual([]);
    expect(recalls).toHaveLength(2);
    for (const member of members) {
      expect(trace(member).at(-1)?.history.at(-1)).toContain("<project-status>");
    }
  }, 90000);

  it.each(["ordinary", "draft-only with connected apps"])("%s Claude room loss answers the current message once with full history and mounted tools", async mode => {
    const draft = mode !== "ordinary";
    const modelSelection = { instanceId: "verification", model: "claude@claude-sonnet-4-6" };
    const bot = draft
      ? (await api<{ bots: { id: string; draftOnly: boolean }[] }>("POST", "/api/teams/import", 201,
          JSON.parse(readFileSync(new URL("../bot-library/builtins/ticket-triage.json", import.meta.url), "utf8")))).bots[0]!
      : (await api<{ bot: { id: string } }>("POST", "/api/bots", 201, { name: "Reader", modelSelection })).bot;
    if (draft) expect(bot).toMatchObject({ draftOnly: true });
    await api("PATCH", `/api/bots/${bot.id}`, 200, { name: "Reader", modelSelection, computer: "off", browser: false, composio: draft });
    const gone = join(fixture.info.dataDir, "gone.log");
    for (const log of [fixture.fixtureDumpLogPath, gone, join(fixture.info.dataDir, "fake-claude-reply-state")]) {
      if (existsSync(log)) unlinkSync(log);
    }
    const { group } = await api<{ group: { id: string; threadId: string } }>("POST", "/api/groups", 201, {
      name: "Reading room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } },
    });
    const send = async (text: string) => {
      await api("POST", `/api/groups/${group.id}/messages`, 202, { threadId: group.threadId, text });
      await waitForRoom(group.id);
      const { messages } = await api<{ messages: RoomMessage[] }>("GET", `/api/threads/${group.threadId}/messages?limit=100`, 200);
      return messages.filter(row => row.role === "bot" && row.kind === "text").map(row => row.text);
    };
    expect(await send("Remember the amber bookmark")).toEqual(["Bookmark noted"]);
    // Lose the live CLI first so the next turn must resume the missing session.
    const { pid } = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
    expect(pid).toBeGreaterThan(1);
    // A Mac short of free memory closes the waiting CLI by itself after the turn: gone already is the state this step needs.
    try { process.kill(pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    await expect.poll(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    }).toBe(true);
    const replies = await send("Which bookmark?");
    const dumps = readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const first: string[] = dumps[0].argv;
    expect(first).toContain("--session-id");
    expect(readFileSync(gone, "utf8").trim().split("\n")).toEqual([first[first.indexOf("--session-id") + 1]]);
    if (draft) expect(Object.keys(dumps[0].mcpConfig?.mcpServers ?? {})).toEqual(["murage_connectors"]);
    expect(replies).toEqual(["Bookmark noted", "The amber one"]);
    expect(dumps).toHaveLength(2);
    const { argv, prompt, mcpConfig } = dumps[1];
    expect(argv).toContain("--session-id");
    expect(argv).not.toContain("--resume");
    expect(argv[argv.indexOf("--session-id") + 1]).not.toBe(first[first.indexOf("--session-id") + 1]);
    if (draft) {
      expect(Object.keys(mcpConfig?.mcpServers ?? {})).toEqual(["murage_connectors"]);
      expect(argv).toContain("--tools");
      expect(argv[argv.indexOf("--tools") + 1]).toBe("");
      expect(argv).not.toContain("--add-dir");
    } else expect(mcpConfig.mcpServers.agents).toBeDefined();
    expect(prompt.message.content).toContain("Reader: [replying to User]\nBookmark noted");
    expect(prompt.message.content.split("\n").filter((line: string) => /bookmark/i.test(line))).toEqual([
      "User: Remember the amber bookmark",
      "Bookmark noted",
      "User: Which bookmark?",
    ]);
  }, 75000);
});
