// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bots on the engines whose tools Murage runs itself (Flux, Grok, MiniMax, local models: openai-chat.ts -> chat-mcp-client.ts) get Murage's
// own tool servers. spawnCli refuses a server that carries a release instance unless it is started as the server's own (`serverTool: "mcp"`,
// procs.ts), so on Windows every one of these starts threw and the turn ran with no memory and no agents tools.
// Everything here is real: the turn's admission and release door, the shipped memory server, and the client's own default start (no `spawn`
// option), so the platform's own route (the job launcher on Windows) is the one proven.
import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { openChatMcpServers, type ChatMcpSession } from "./chat-mcp-client.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import type { ChildTeardown } from "./child-teardown.ts";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The turn's own release door (index.ts serves the same two operations at /api/internal/turn-release). */
async function releaseDoor(threadId: string) {
  const fixture = consumingFixture(undefined, { threadId, botId: threadId }), caps = new InternalCapabilities();
  caps.begin(threadId, threadId, fixture.binding.identity.dispatchGeneration);
  const authority = createProxyReleaseAuthority(caps);
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const claim = caps.resolve(req.headers.authorization);
      if (!claim) throw new Error("fixture authority missing");
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.operation === "upstream") { authority.reserveUpstream(claim, body); res.end(JSON.stringify({ reserved: true })); }
      else res.end(JSON.stringify(authority.verdict(claim, body)));
    } catch { res.writeHead(409).end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const admission = createMcpMountAdmission(fixture.binding, authority, url);
  cleanups.push(async () => {
    admission.dispose(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fixture.close();
  });
  return { admission, url };
}

for (const ownerTurn of [true, false]) {
  it(`W-CHAT-OWN-TOOLS ${ownerTurn ? "the owner's own turn" : "a turn that is not the owner's own (a routine, a guest)"} gets the memory tools from Murage's own server`, async () => {
    const { admission, url } = await releaseDoor(ownerTurn ? "own-tools-owner" : "own-tools-other");
    const memory = admission.mount({ command: process.execPath, args: [SPAWNED_PROXIES.memory],
      env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: url, MURAGE_MEMORY_TOKEN: "fixture-only", MURAGE_MEMCORE: "1", MURAGE_MEMORY_FORGET: "1" } });
    const teardowns: ChildTeardown[] = [], sessions: ChatMcpSession[] = [];
    cleanups.push(async () => {
      for (const session of sessions) session.close();
      for (const teardown of teardowns) await teardown.wait({ closeMs: 3_000, maxMs: 8_000 });
    });
    const opened = await openChatMcpServers({ "murage-memory": memory }, { cwd: fixtureBotFolder(), ownerTurn, onSpawn: (_server, teardown) => { teardowns.push(teardown); } });
    sessions.push(...opened.sessions);
    expect({ failed: opened.failed, servers: opened.sessions.map(session => session.server) }).toEqual({ failed: [], servers: ["murage-memory"] });
    const names = opened.sessions[0]!.tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(["memory_search", "memory_save", "memory_forget"]));
  });
}
