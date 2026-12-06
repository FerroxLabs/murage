// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-toolgaps M1 class sweep (OPUS :11744 H1). Owners: fix + witness = q1024-toolgaps.
// The real agents proxy process, launched the way the server launches it (MURAGE_TOOLS_HIDDEN, index.ts agentsIntegration):
// with one Tools switch off, no listed tool's name, description or argument text names a tool that switch hides.
// One row per switch (tools-off.ts TOOL_NAMES); past_chats has no proxy tool.
import { afterEach, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";
import { TOOL_NAMES } from "../settings/tools-off.ts";

const PROXY = join(dirname(fileURLToPath(import.meta.url)), "agents-proxy.ts");
const open: Array<{ child: ChildProcess; stub: Server }> = [];
afterEach(async () => {
  for (const { child, stub } of open.splice(0)) { child.kill(); await new Promise<void>(r => stub.close(() => r())); }
});

async function listed(hidden: readonly string[]): Promise<Array<{ name: string }>> {
  const stub = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); }); });
  await new Promise<void>(r => stub.listen(0, "127.0.0.1", () => r()));
  const port = (stub.address() as { port: number }).port;
  const child = await spawnBoundProxy("agents", process.execPath, [PROXY], { env: { ...process.env, MURAGE_HARNESS_URL: `http://127.0.0.1:${port}`, MURAGE_BOT_ID: "scout", MURAGE_THREAD_ID: "t1",
    MURAGE_COMMS_TOKEN: "tok-1024", MURAGE_TURN_DEPTH: "0", MURAGE_TOOLS_HIDDEN: JSON.stringify(hidden) }, stdio: ["pipe", "pipe", "inherit"] });
  open.push({ child, stub });
  const pending = new Map<number, (m: any) => void>();
  let buf = ""; let n = 0;
  child.stdout!.on("data", c => {
    buf += c; let nl;
    while ((nl = buf.indexOf("\n")) !== -1) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); if (!line.trim()) continue; const msg = JSON.parse(line); pending.get(msg.id)?.(msg); pending.delete(msg.id); }
  });
  const rpc = (method: string, params?: unknown) => new Promise<any>(resolve => {
    const id = ++n; pending.set(id, resolve); child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await rpc("initialize", { protocolVersion: "2024-11-05" });
  return (await rpc("tools/list")).result.tools;
}

const named = (text: string, tool: string) => new RegExp(`(?<![A-Za-z0-9])${tool}(?![A-Za-z0-9_])`).test(text);
const SWITCHES = (Object.entries(TOOL_NAMES) as Array<[string, readonly string[]]>).filter(([, names]) => names.length > 0);

describe("q1024-toolgaps M1: the agents list never points at a tool the Tools switches hide", () => {
  it.each(SWITCHES)("switch %s off", async (_toolSwitch, hidden) => {
    const tools = await listed(hidden);
    expect(tools.some(t => t.name === "list_bots")).toBe(true);
    const offenders = tools.flatMap(t => hidden.filter(h => named(JSON.stringify(t), h)).map(h => `${t.name} -> ${h}`));
    expect(offenders).toEqual([]);
    // control: only the words go, never the tool (save_prompt_block is not an Images-switch tool) or the rest of its description
    if (hidden.includes("generate_image")) {
      const block = tools.find(t => t.name === "save_prompt_block") as { description?: string } | undefined;
      expect(block?.description).toMatch(/^Save a reusable part of an image prompt/);
      expect(block?.description).toContain("Nothing is generated.");
    }
  }, 30_000);
});
