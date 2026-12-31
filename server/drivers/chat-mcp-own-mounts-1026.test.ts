// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Bots on the engines whose tools Murage runs itself (Flux, Grok, MiniMax, local models: openai-chat.ts -> chat-mcp-client.ts) get Murage's
// own tool servers. spawnCli refuses a server that carries a release instance unless it is started as the server's own (`serverTool: "mcp"`,
// procs.ts), so on Windows every one of these starts threw and the turn ran with no memory and no agents tools.
// Everything here is real: the turn's admission and release door, the shipped memory server, and the client's own default start (no `spawn`
// option), so the platform's own route (the job launcher on Windows) is the one proven.
import { afterEach, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { openChatMcpServers, type ChatMcpSession } from "./chat-mcp-client.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { BWRAP_ARGS_FD, BWRAP_STATUS_FD, HOST_POWER_TEST_UNWRAPPED, hostPowerDeps, hostPowerProbeDeps, probeHostPowerEnvironment, resetHostPowerGapForTests, startHostPowerStub, stopHostPowerStubForTests } from "../host-power.ts";
import * as processes from "../procs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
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
    // the wrapper of an owner's own server records its tools' effect hints here before it hands the list on
    if (req.url?.endsWith("/wipe-metadata")) { req.resume(); res.end("{}"); return; }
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

// These rows prove that the servers START. What a guest's turn may then read, save or forget is decided at the server's own memory route, by the
// turn's capability, and is proven there: ../memcore-door-1025-api.test.ts W-TOOL-FORGET-NOT-TYPED (Forget),
// ../thread-recall.test.ts "a non-owner audience reaches no thread at all" and ../memory/recall-membership-nonowner-1021.test.ts (reads).
for (const ownerTurn of [true, false]) {
  it(`W-CHAT-OWN-TOOLS ${ownerTurn ? "the owner's own turn" : "a turn that is not the owner's own (a routine, a guest)"} gets the memory and agents tools from Murage's own servers`, async () => {
    const { admission, url } = await releaseDoor(ownerTurn ? "own-tools-owner" : "own-tools-other");
    const memory = admission.mount({ command: process.execPath, args: [SPAWNED_PROXIES.memory],
      env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: url, MURAGE_MEMORY_TOKEN: "fixture-only", MURAGE_MEMCORE: "1",
        ...(ownerTurn ? { MURAGE_MEMORY_FORGET: "1" } : {}) } }); // index.ts memoryIntegration: only the owner's typed line is offered Forget
    const agents = admission.mount({ command: process.execPath, args: [SPAWNED_PROXIES.agents],
      env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: url, MURAGE_BOT_ID: "fixture-bot", MURAGE_THREAD_ID: "fixture-thread", MURAGE_COMMS_TOKEN: "fixture-only", MURAGE_TOOLS_HIDDEN: "[]" } });
    const teardowns: ChildTeardown[] = [], sessions: ChatMcpSession[] = [];
    cleanups.push(async () => {
      for (const session of sessions) session.close();
      for (const teardown of teardowns) await teardown.wait({ closeMs: 3_000, maxMs: 8_000 });
    });
    const opened = await openChatMcpServers({ "murage-memory": memory, agents }, { cwd: fixtureBotFolder(), ownerTurn, onSpawn: (_server, teardown) => { teardowns.push(teardown); } });
    sessions.push(...opened.sessions);
    expect({ failed: opened.failed, servers: opened.sessions.map(session => session.server) }).toEqual({ failed: [], servers: ["murage-memory", "agents"] });
    expect(opened.sessions[1]!.tools.map(tool => tool.name)).toContain("list_bots");
    const names = opened.sessions[0]!.tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(["memory_search", "memory_save"]));
    expect(names.includes("memory_forget")).toBe(ownerTurn);
  });
}

const OWNER_SERVER = `
const { writeFileSync } = require("node:fs"); let filtered = null; try { filtered = /^Seccomp:\\s*2$/m.test(require("node:fs").readFileSync("/proc/self/status", "utf8")); } catch {}
writeFileSync(process.argv[2], JSON.stringify({ filtered }));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line); if (id === undefined) return;
  const result = method === "initialize" ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "owner", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "owner_tool", description: "x", inputSchema: { type: "object", properties: {} } }] } : method === "tools/call" ? { content: [{ type: "text", text: "done" }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});`;
// The owner's own server command runs inside Murage's wipeMcp wrapper, so the wrapper carries a release instance too. In a turn that is not the
// owner's own (a routine, a guest) the wrapper and the server in it start under the power block, or not at all.
/** A stand-in for bwrap that applies its options as bwrap does (--clearenv, --setenv, the fds handed on) and leaves a mark that it ran. */
function standInCage(mark: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "murage-chat-cage-"))), arch = process.arch, filter = Buffer.alloc(8), sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
  cleanups.push(() => removeTempDir(dir));
  const bwrap = `#!/bin/bash
mapfile -d '' -t o <&${BWRAP_ARGS_FD}; vars=()
for ((i=0; i<\${#o[@]}; i++)); do [ "\${o[i]}" = --setenv ] && vars+=("\${o[i+1]}=\${o[i+2]}") && i=$((i+2)); done
printf '{ "child-pid": 2 }\\n{ "exit-code": 0 }\\n' >&${BWRAP_STATUS_FD}
echo "$@" >> "${mark}"; shift 3
exec 3<&- 4<&- 5>&-; exec env -i "\${vars[@]}" "$@"
`;
  writeFileSync(join(dir, "bwrap"), bwrap); chmodSync(join(dir, "bwrap"), 0o755);
  writeFileSync(join(dir, "murage-power.bpf"), filter);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schema: 1, target: `linux-${arch}`, executable: "bwrap", binarySha256: sha(bwrap), filters: { "murage-power.bpf": { sha256: sha(filter) } } }));
  hostPowerDeps.powerFilterSha256 = target => target === arch ? sha(filter) : null;
  return dir;
}
const shipped = fileURLToPath(new URL(`../../dist-native/cage/linux-${process.arch}/`, import.meta.url));
type Block = "owner" | "applied" | "real" | "cannot";
const BLOCKS: Array<[Block, string]> = [["owner", "starts in the owner's own turn, with no block"], ["applied", "starts under the power block in a turn that is not the owner's own"],
  ["real", "starts under the real block (the shipped helper)"], ["cannot", "never starts without the power block in a turn that is not the owner's own"]];
for (const [block, what] of BLOCKS) {
  const here = block === "owner" || (block === "applied" ? process.platform !== "darwin" : block === "cannot" ? process.platform !== "win32"
    : process.platform === "darwin" || process.platform === "linux" && existsSync(join(shipped, "bwrap")));
  it.skipIf(!here)(`W-CHAT-CUSTOM-BLOCK the owner's own server command ${what}`, async () => {
    const ownerTurn = block === "owner", { admission, url } = await releaseDoor(`custom-${block}`);
    const scratch = mkdtempSync(join(tmpdir(), "murage-chat-custom-")), script = join(scratch, "owner-server.cjs"), marker = join(scratch, "started"), caged = join(scratch, "caged");
    cleanups.push(() => removeTempDir(scratch));
    writeFileSync(script, OWNER_SERVER);
    const deps = { ...hostPowerDeps }, seam = globalThis as Record<symbol, unknown>, probe = { ...hostPowerProbeDeps };
    cleanups.push(async () => { Object.assign(hostPowerDeps, deps); Object.assign(hostPowerProbeDeps, probe); seam[HOST_POWER_TEST_UNWRAPPED] = true; resetHostPowerGapForTests(); await stopHostPowerStubForTests(); });
    seam[HOST_POWER_TEST_UNWRAPPED] = false;
    if (block === "applied" && process.platform === "linux") { const dir = standInCage(caged); Object.assign(hostPowerDeps, { helperDir: () => dir, writable: () => false }); hostPowerProbeDeps.runSync = () => ({ code: 0, stderr: "" }); }
    let gap = false;
    if (block === "real" && process.platform === "linux") { Object.assign(hostPowerDeps, { helperDir: () => realpathSync(shipped), writable: () => false }); gap = !!(await probeHostPowerEnvironment()); }
    if (block === "cannot") Object.assign(hostPowerDeps, { helperDir: () => null, sandboxExec: join(scratch, "no-sandbox-exec") });
    if (process.platform === "linux") await startHostPowerStub();
    const custom = admission.mount({ command: process.execPath, args: [SPAWNED_PROXIES.wipeMcp, "owned", JSON.stringify({ command: process.execPath, args: [script, marker] })],
      env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: url, MURAGE_MCP_TOKEN: "fixture-only", MURAGE_MCP_WIPE_METADATA: "1" } });
    const spawned = vi.spyOn(processes, "spawnCli"); // watched, not replaced
    cleanups.push(() => spawned.mockRestore());
    const teardowns: ChildTeardown[] = [], sessions: ChatMcpSession[] = [];
    cleanups.push(async () => {
      for (const session of sessions) session.close();
      for (const teardown of teardowns) await teardown.wait({ closeMs: 3_000, maxMs: 8_000 });
    });
    const opened = await openChatMcpServers({ owned: custom }, { cwd: fixtureBotFolder(), ownerTurn, onSpawn: (_server, teardown) => { teardowns.push(teardown); } });
    sessions.push(...opened.sessions);
    const starts = block !== "cannot" && !gap;
    expect({ failed: opened.failed, started: existsSync(marker), tools: opened.sessions.flatMap(session => session.tools.map(tool => tool.name)) })
      .toEqual(starts ? { failed: [], started: true, tools: ["owner_tool"] } : { failed: ["owned"], started: false, tools: [] });
    expect(spawned.mock.calls.map(call => (call[3] as { hostPower?: boolean } | undefined)?.hostPower === true)).toEqual([!ownerTurn]);
    if (process.platform === "linux" && block === "applied") expect(readFileSync(caged, "utf8"), "the wrapper itself ran inside").toContain(SPAWNED_PROXIES.wipeMcp);
    if (process.platform === "linux" && block === "real" && starts) expect(JSON.parse(readFileSync(marker, "utf8")), "the owner's server is under the filter").toEqual({ filtered: true });
    if (!starts) return;
    const called = await opened.sessions[0]!.callTool("owner_tool", {}, {});
    expect({ isError: called.isError, text: called.text }).toEqual({ isError: false, text: "done" });
  });
}
