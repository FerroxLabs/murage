// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SE18 (SWEEP-1210): at No limits a failed call to an owner's MCP server answered one sentence ("<name> is signed out;
// turn it on in App Settings → Connections → Your MCP servers") for five different causes, under a label that is not on
// screen. One row per cause, each driven through the real relay route (/api/internal/mcp-remote/<name>) of the booted
// server with the turn's own token, against a fake server in this process that fails in exactly that way.
// sign-in-ended is mcp-signin-card-api.test.ts (GNL-A4).
import { afterEach, expect, it } from "vitest";

import { BASE, MCP_COMMIT_TOKEN as COMMIT_TOKEN, DESKTOP_HEADERS, desktopApi, startInternalFixtureTurn, stopFixtureTurn } from "./testing/index-harness.ts";
import { startFakeRemoteMcp, type FakeRemoteMcp, type FakeRemoteMcpOptions } from "./testing/fake-remote-mcp.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const PLACE = "Settings → Connected apps → Your connected tools";
let fake: FakeRemoteMcp | undefined;
afterEach(async () => { await fake?.close(); fake = undefined; });

const commit = (method: string, path: string, body?: unknown) => fetch(`${BASE}${path}`, {
  method, headers: { ...DESKTOP_HEADERS, authorization: `Bearer ${COMMIT_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
}).then(async (res) => ({ status: res.status, body: await res.json() as any }));
const relay = (token: string, name: string, message: object) => fetch(`${BASE}/api/internal/mcp-remote/${name}`, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(message),
}).then(async (res) => ({ status: res.status, body: JSON.parse(await res.text()) as any }));

type Row = { cause: string; fake: Partial<FakeRemoteMcpOptions>; server: Record<string, unknown>; secrets?: (fake: FakeRemoteMcp) => unknown; message: object; line: (name: string) => string };
const ROWS: Row[] = [
  { cause: "needs-more-access", fake: { auth: "bearer", requireScopeForTool: { tool: "sum", scope: "tools:write" } }, server: { auth: "oauth" },
    secrets: (f) => ({ origin: f.origin, oauth: { accessToken: f.mintAccessToken("tools:call"), issuedAt: Date.now(), signedInAt: Date.now() } }),
    message: { jsonrpc: "2.0", id: 61, method: "tools/call", params: { name: "sum", arguments: { a: 1, b: 2 } } },
    line: (name) => `${name} needs more access. Press Sign in on its row in ${PLACE} and allow what it asks for.` },
  { cause: "key-rejected", fake: { auth: "api-key" }, server: { auth: "header", headers: { "x-api-key": true } },
    secrets: (f) => ({ origin: f.origin, headers: { "x-api-key": "not-the-key" } }),
    message: { jsonrpc: "2.0", id: 62, method: "tools/list" },
    line: (name) => `${name} did not accept its key. Open its row in ${PLACE} and enter a new key.` },
  { cause: "needs-key", fake: { auth: "api-key", unauthorized: "plain" }, server: {},
    message: { jsonrpc: "2.0", id: 63, method: "tools/list" },
    line: (name) => `${name} needs a key. Open its row in ${PLACE} and enter the key.` },
  { cause: "needs-sign-in", fake: { auth: "bearer", unauthorized: "bearer-resource-metadata" }, server: {},
    message: { jsonrpc: "2.0", id: 64, method: "tools/list" },
    line: (name) => `${name} needs you to sign in. Open its row in ${PLACE} and sign in.` },
];

for (const row of ROWS) it(`SE18 ${row.cause}: the No limits relay answers its own line with the on-screen place`, async () => {
  fake = await startFakeRemoteMcp(row.fake);
  const name = `se18${row.cause.replace(/-/g, "")}`;
  expect((await desktopApi("POST", "/api/mcp/servers", { name, url: fake.mcpUrl, confirmLocal: "this-computer", ...row.server })).status).toBe(201);
  expect((await desktopApi("PATCH", `/api/mcp/servers/${name}`, { enabled: true })).status).toBe(200);
  if (row.secrets) expect((await commit("PUT", `/api/mcp/servers/${name}/secrets`, row.secrets(fake))).status).toBe(200);
  const bot = (await desktopApi("POST", "/api/bots", { name: `SE18 ${row.cause} fixture` })).body.bot;
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, autoReview: "off" })).status).toBe(200);
  const raised = await raiseLevel(desktopApi, bot.id, { noLimits: true, acknowledgeNoLimits: true });
  expect(raised.status, JSON.stringify(raised.body)).toBe(200);
  let turn: Awaited<ReturnType<typeof startInternalFixtureTurn>> | undefined;
  try {
    turn = await startInternalFixtureTurn(bot.id, undefined, "__fixture_hold_authority__");
    const token = (turn.dump.mcpConfig.mcpServers as Record<string, { env: Record<string, string> }>)[name]!.env.MURAGE_MCP_TOKEN!;
    const result = await relay(token, name, row.message);
    expect(result.body.code, JSON.stringify(result.body)).toBe(row.cause);
    expect(result.body.error).toBe(row.line(name));
  } finally {
    if (turn) await stopFixtureTurn(bot.id, turn);
    await desktopApi("DELETE", `/api/bots/${bot.id}`);
    await desktopApi("DELETE", `/api/mcp/servers/${name}`);
  }
}, 60_000);
