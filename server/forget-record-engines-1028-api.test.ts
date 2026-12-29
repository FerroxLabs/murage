// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A memory forgotten on the Memory screen stays out of everything Claude, Codex and Fuigo are handed afterwards: the next message and the
// first message after a restart, with the memory core as shipped (off). These engines keep their own session, so an old session that holds
// the words must not be continued either. A second memory that is kept proves each time that the recorder sees memories.
// The HTTP engines have the same check in memcore-door-1025-api.test.ts (H76OFF-MATRIX); forgetting a chat line is in
// forget-next-prompt-1026-api.test.ts. Repository fakes only, made-up words, loopback server.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const engines = { claude: "claudeAgent", codex: "codex", fuigo: "fuigoAgent" };
const fakes = { claude: "fake-claude-cli.ts", codex: "fake-codex-app-server.ts", fuigo: "fake-acp-cli.ts" };
let fixture: VerificationServer, headers: Record<string, string>;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const value = await response.json() as any;
  expect(response.ok, `${method} ${path}: ${JSON.stringify(value)}`).toBe(true);
  return value;
};
const signIn = async () => {
  const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
};

/** Everything an engine was handed, one entry per request (Claude: per turn), and the engine session a prompt or a resume names. */
type Handed = { key: string; text: string; prompt: boolean; sessions: string[] };
const handed = (engine: string): Handed[] => {
  const folder = join(fixture.info.dataDir, "handed");
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter(name => name.startsWith(`${engine}-`)).flatMap(name => {
    const text = readFileSync(join(folder, name), "utf8");
    const rows: any[] = engine === "codex" ? JSON.parse(text).calls : text.split("\n").filter(Boolean).map(line => JSON.parse(line));
    return rows.map((row, at) => {
      const entry = { key: `${name}:${at}`, text: JSON.stringify(row) };
      if (engine === "claude") {
        const flag = (wanted: string) => { const i = row.argv.indexOf(wanted); return i < 0 ? [] : [String(row.argv[i + 1])]; };
        return { ...entry, prompt: true, sessions: [name, ...flag("--resume"), ...flag("--session-id")] };
      }
      const session = row.params?.threadId ?? row.params?.sessionId;
      return { ...entry, prompt: row.method === "turn/start" || row.method === "session/prompt", sessions: session ? [String(session)] : [] };
    });
  });
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const data = process.env.MURAGE_DATA_DIR, fakes = ${JSON.stringify(Object.fromEntries(Object.entries(fakes).map(([id, file]) => [id, new URL(`./testing/${file}`, import.meta.url).href])))};
    mkdirSync(join(data, 'handed'), { recursive: true });
    mkdirSync(join(process.env.HOME, '.fuigo'), { recursive: true });
    writeFileSync(join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
    const file = join(data, 'config.json'), cfg = JSON.parse(readFileSync(file, 'utf8'));
    cfg.instances = {};
    for (const [id, driver] of Object.entries(${JSON.stringify(engines)})) {
      const cli = join(data, 'handed-' + id + '.mjs');
      writeFileSync(cli, [
        '#!' + process.execPath,
        "import { randomUUID } from 'node:crypto';",
        'const log = ' + JSON.stringify(join(data, 'handed', id + '-')) + ' + randomUUID();',
        'Object.assign(process.env, { FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_DUMP_HISTORY: log, FAKE_CODEX_VERSION: "codex-cli 0.163.0",',
        '  FAKE_CODEX_UNIQUE_THREADS: "1", FAKE_CODEX_DUMP: log, FAKE_ACP_UNIQUE_SESSIONS: "1", FAKE_ACP_RPC_FULL_LOG: log, FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1" });',
        'await import(' + JSON.stringify(fakes[id]) + ');',
      ].join('\\n'), { mode: 0o755 });
      cfg.instances[id] = { driver, config: { cli, fullAuto: true } };
    }
    writeFileSync(file, JSON.stringify(cfg));
  ` });
  await signIn();
  expect((await api("GET", "/api/memory/status")).mode).toBe("active");
}, 120000);
afterAll(async () => { await fixture?.close(); }, 60000);

it.each(Object.keys(engines))("%s: a forgotten memory is not in the next message, not after a restart, and its old session is not continued", async engine => {
  const instance = (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === engine);
  expect(instance?.snapshot?.state, JSON.stringify(instance?.snapshot)).toBe("available");
  const first = instance.models.options[0];
  const model = instance.models.default || (typeof first === "string" ? first : first?.id) || "default";
  const { bot } = await api("POST", "/api/bots", { name: `Forget ${engine}`, modelSelection: { instanceId: engine, model } });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });

  const remember = async (words: string) => {
    const { record } = await api("POST", "/api/memory/action", { action: "remember", actionId: `forget-${words.replaceAll(" ", "-")}`, text: `The loft keeps ${words}.` });
    await api("POST", "/api/memory/action", { action: "pin", id: record.id, version: record.version, pinned: true });
    return record.id as string;
  };
  const secret = `quillotern ${engine}`, kept = `marlinspike ${engine}`;
  const id = await remember(secret);
  await remember(kept);

  const ask = async () => {
    const before = new Set(handed(engine).map(entry => entry.key));
    const replies = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages.filter((entry: any) => entry.role === "bot" && entry.kind === "text" && entry.text).length;
    const had = await replies();
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "What does the loft keep?" });
    await expect.poll(async () => !(await api("GET", `/api/bots/${bot.id}`)).bot.busy && await replies() > had, { timeout: 60000, message: `${engine} answered` }).toBe(true);
    const now = handed(engine).filter(entry => !before.has(entry.key));
    expect(now.some(entry => entry.prompt), `${engine} was handed the message`).toBe(true);
    return { text: now.map(entry => entry.text).join("\n"), sessions: now.flatMap(entry => entry.sessions) };
  };

  const old = await ask();
  expect({ secret: old.text.includes(secret), kept: old.text.includes(kept) }, "before the Forget").toEqual({ secret: true, kept: true });
  await api("POST", "/api/memory/action", { action: "forget", kind: "record", id });
  const next = await ask();
  await fixture.restart();
  await signIn();
  const restarted = await ask();
  for (const [when, turn] of Object.entries({ next, restarted }))
    expect({ secret: turn.text.includes(secret), kept: turn.text.includes(kept), continued: turn.sessions.some(session => old.sessions.includes(session)) }, when)
      .toEqual({ secret: false, kept: true, continued: false });
}, 300000);
