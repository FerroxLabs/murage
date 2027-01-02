// S04 warm mounted reuse without a per-build list (designs/1024-designcalls/DESIGN-warmmcp.md, owner: q1024-warmmcp-fable).
// Real path: ClaudeDriver.adapter.sendTurn with the real mount relay and its shims, driven by the offline protocol peer
// (claude-s2-protocol-cli.fixture.mjs) reporting a CLI version that was never on the old allowlist (2.1.331).
// W1 the warm.s2r flag ON reuses the kept engine for turns 2..N; W4 the flag OFF spawns every turn (control);
// W2 a mount the CLI calls "connected" without re-authenticating to this generation's relay sends the turn cold (R1);
// W6 a barrier miss whose teardown is not confirmed closes the kept process; the refusal itself is q1024-steerquar's fence since dev/1024 b488bd34de;
// W6B the same teardown under a Stop that reached the barrier (HELD, never confirmed) shows one refusal row (JOINT RULING STOP-VS-REFUSAL);
// W7 a child the kept CLI started after its settle check sends the next turn cold (nothing is ever added to the first init's baseline);
// W8 a CLI upgraded between turns (new cliIdentity) spawns once, and the upgraded engine is then reused.
// r3.5 R2 PROCESS WITNESS (design item 5): W9 a shim behind more wrapper processes than the rule allows sends the turn cold;
// W10 an earlier generation's shim that is still alive (orphaned, so no longer below the CLI) sends the turn cold;
// W12 an earlier generation's wrapper that is still alive outside the CLI's tree (its shim gone) sends the turn cold;
// W11 a process the CLI started before its first init and still holds means the engine is not kept (nothing it started may be alive).
import { fencedTurnInput } from "./engine-input.ts";
import { buildPrompt, promptPart, noneRef } from "../memory/prompt-parts.ts";
import { checkedOpenTurns } from "../memory/lineage-write.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { ensureDirs } from "../config.ts";
import { ClaudeDriver } from "./claude.ts";
import { resetClaudeVersionGate } from "./claude-guards.ts";
import { CliMountRelay } from "./cli-mount-relay.ts";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { createProxyReleaseAuthority } from "../consuming-turn-ingress.ts";
import { createMcpMountAdmission } from "./mcp-mounts.ts";
import { recordEvents } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { SendTurnInput } from "../contracts.ts";
import * as procs from "../procs.ts";
import * as tree from "./process-tree.ts";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { hasClaudeS2Pending } from "./claude-s2-pending.ts";
import * as qualification from "./claude-s2-qualification.ts";
import { setWarmS2rSource, warmS2rFromFeatures, warmS2rOn } from "./warm-s2r-flag.ts";
import { warmPool } from "./warm-pool.ts";
import { W3 } from "../testing/sr11-words.ts";

// S-l2 (n4:22395): the quarantined turn's own ending reads W3 (its message may already be with the engine), not the W4 send refusal
const NOT_STOPPED = W3("offline S2R reuse");
const wire = vi.hoisted(() => ({ cliPids: [] as number[], swapProxy: false, goneProxy: "", proxyLaunches: [] as number[] }));
beforeEach(() => {
  const spawn = procs.spawnCli;
  vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
    const isProxy = args[1]?.some(arg => String(arg).includes("permission-proxy")) === true;
    // W14B: the relay's child for the permission mount is a shell that stays the parent of the real proxy, so the process that
    // reports on the broker is NOT the child the relay recorded (same stdio and IPC, inherited).
    const child = isProxy && wire.swapProxy
      ? spawn("/bin/sh", ["-c", '"$0" "$@"; exit $?', args[0], ...args[1]!], ...(args.slice(2) as [any, any, any]))
      : isProxy && wire.goneProxy ? spawn("/bin/sh", ["-c", `W14C_PID=$$ NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }--require=${wire.goneProxy.split("|")[wire.goneProxy = "", 0]}" "$0" "$@" <&0 & exit 0`, args[0], ...args[1]!], ...(args.slice(2) as [any, any, any])) : spawn(...args);
    if (isProxy) wire.proxyLaunches.push(child.pid!);
    if (args[1]?.includes("--input-format")) wire.cliPids.push(child.pid!);
    return child;
  });
});
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    wire.cliPids = []; wire.swapProxy = false; wire.goneProxy = ""; wire.proxyLaunches = []; vi.restoreAllMocks(); vi.unstubAllEnvs(); setWarmS2rSource(() => undefined);
    resetClaudeVersionGate();
  }
});
const mountSource = `
import { createInterface } from 'node:readline';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...value})+'\\n');
createInterface({input:process.stdin}).on('line', line => {
  const req = JSON.parse(line);
  if (req.method === 'initialize') send({id:req.id,result:{protocolVersion:req.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'isolated',version:'1'}}});
  else if (req.method === 'tools/list') send({id:req.id,result:{tools:[{name:'probe',description:'probe',inputSchema:{type:'object',properties:{}}}]}});
  else if (req.method === 'tools/call') send({id:req.id,result:{content:[{type:'text',text:'probe complete'}]}});
  else if (req.id !== undefined && req.method) send({id:req.id,result:{}});
});
`;

/** One owner thread on the real driver. `admitBase` admits the peer the way the pre-S04 S2 tests did (spy on the old allowlist), so
 * a base run REACHES the barrier; on the S04 tip nothing reads the allowlist and the spy changes nothing. */
async function thread(opts: { flag?: boolean; features?: () => unknown; admitBase?: boolean; staleReconnect?: string; failReconnect?: string; wrapShims?: number; preInitChild?: boolean; broker?: boolean }) {
  // every settle / barrier process-tree answer, so a row can act only after the previous turn's settle check said idle
  const walks: Array<Set<number> | null> = [];
  const walk = tree.untrackedDescendants;
  vi.spyOn(tree, "untrackedDescendants").mockImplementation(async (...args) => { const r = await walk(...args); walks.push(r); return r; });
  ensureDirs();
  setWarmS2rSource(opts.features ?? (() => ({ warmS2r: opts.flag })));
  if (opts.admitBase) {
    const receipt = { platform: "linux" as const, arch: "fixture", version: "0.0.0", build: "0".repeat(64), evidence: "isolated-protocol-fixture" };
    const admit = () => qualification.claudeS2Qualified({}, receipt.platform, receipt.version, receipt.build, receipt.arch, [receipt]);
    vi.spyOn(qualification, "claudeS2QualifiedCli").mockImplementation(async () => admit());
    vi.spyOn(qualification, "claudeS2QualifiedCliNow").mockImplementation(() => admit());
  }
  const root = mkdtempSync(join(tmpdir(), "s2r-reuse-"));
  cleanup.push(() => removeTempDir(root, { strict: true }));
  const home = join(root, "home"), config = join(root, "config"); mkdirSync(home); mkdirSync(config);
  vi.stubEnv("HOME", home); vi.stubEnv("CLAUDE_CONFIG_DIR", config); vi.stubEnv("MURAGE_CLOUD_ROLE", "");
  vi.stubEnv("ANTHROPIC_API_KEY", ""); vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  const protocolLog = join(root, "cli.jsonl"); vi.stubEnv("FAKE_CLAUDE_S2_PROTOCOL_LOG", protocolLog);
  const cli = join(root, "offline-cli.mjs");
  let peer = readFileSync(new URL("claude-s2-protocol-cli.fixture.mjs", import.meta.url), "utf8")
    .replaceAll('"../../shared/win-hide-child-process.mjs"', JSON.stringify(new URL("../../shared/win-hide-child-process.mjs", import.meta.url).href));
  const version = 'console.log("2.1.310 (offline S2 protocol fixture)")';
  expect(peer).toContain(version);
  peer = peer.replace(version, 'console.log("2.1.331 (offline S2 protocol fixture)")');
  // As in claude-s2-no-cross-production: two whole-second clock boundaries before init, so the settle's process reader sees the
  // initialized MCP children as born before the turn.
  const init = '  out({ type: "system", subtype: "init",';
  expect(peer).toContain(init);
  // W11: a helper the CLI starts before its first init and keeps (so every first-init baseline contains it).
  peer = peer.replace(init, `  ${opts.preInitChild ? 'if (!globalThis.helper) globalThis.helper = children.add(spawn("sleep", ["60"], { stdio: "ignore" }));' : ""}
  const baselineReadyAt = (Math.floor(Date.now() / 1000) + 2) * 1000;
  while (Date.now() < baselineReadyAt) await new Promise(resolve => setTimeout(resolve, Math.min(100, baselineReadyAt - Date.now())));
${init}`);
  const reconnect = '  if (subtype === "mcp_reconnect") {\n';
  expect(peer).toContain(reconnect);
  // W2: a CLI that answers "success" to a reconnect but keeps its client on the old connection (no new shim, no new ticket).
  // W6: a reconnect the CLI answers with an error, so the barrier misses.
  peer = peer.replace(reconnect, `  if (subtype === "mcp_reconnect" && serverName === ${JSON.stringify(opts.staleReconnect ?? "")}) {
    out({ type: "control_response", response: { request_id: frame.request_id, subtype: "success", response: {} } }); return;
  }
  if (subtype === "mcp_reconnect" && serverName === ${JSON.stringify(opts.failReconnect ?? "")}) throw new Error("reconnect failed");
${reconnect}`);
  // W7: on SIGUSR2 the CLI starts a child of its own while idle (a background job no turn asked for).
  const stdinEnd = 'process.stdin.once("end", close);';
  expect(peer).toContain(stdinEnd);
  peer = peer.replace(stdinEnd, `process.on("SIGUSR2", () => { spawn("sleep", ["30"], { stdio: "ignore" }); });\n${stdinEnd}`);
  // W9: a CLI that starts every stdio server through `wrapShims` extra shells, each staying the parent of the next.
  const spawnShim = "  const child = spawn(command, [...argv], ";
  expect(peer).toContain(spawnShim);
  // W10: while the file `hold` exists the CLI pauses each turn after its tool call returned and before it answers.
  const hold = join(root, "hold"), called = '  out({ type: "assistant", message: { content: [{ type: "text", text: result.content[0].text }] } });';
  expect(peer).toContain(called);
  peer = peer.replace(called, `  if (existsSync(${JSON.stringify(hold)})) { log({ event: "held" }); while (existsSync(${JSON.stringify(hold)})) await new Promise(resolve => setTimeout(resolve, 25)); }
${called}`).replace('import { spawn } from "node:child_process";', 'import { spawn } from "node:child_process";\nimport { existsSync } from "node:fs";');
  expect(peer).toContain('import { existsSync } from "node:fs";');
  const wrap = join(root, "wrap.sh");
  writeFileSync(wrap, 'n=$1; shift\nif [ "$n" -gt 1 ]; then /bin/sh "$0" $((n-1)) "$@"; exit $?; fi\n"$@"; exit $?\n');
  if (opts.wrapShims) peer = peer.replace(spawnShim, `  const child = spawn("/bin/sh", [${JSON.stringify(wrap)}, String(${opts.wrapShims}), command, ...argv], `);
  writeFileSync(cli, peer); chmodSync(cli, 0o755);
  /** W8: the same CLI file rewritten as another build (new mtime, so a new cliIdentity). */
  const upgrade = (version: string) => { writeFileSync(cli, peer.replace("2.1.331 (offline", `${version} (offline`)); chmodSync(cli, 0o755); };
  const script = join(root, "mount.mjs"); writeFileSync(script, mountSource);
  const relays: CliMountRelay[] = [];
  const create = CliMountRelay.create.bind(CliMountRelay);
  vi.spyOn(CliMountRelay, "create").mockImplementation(async (...args) => { const r = await create(...args); relays.push(r); return r; });
  const next = CliMountRelay.prototype.nextGeneration;
  vi.spyOn(CliMountRelay.prototype, "nextGeneration").mockImplementation(async function (this: CliMountRelay, ...args: Parameters<typeof next>) {
    const r = await next.apply(this, args); relays.push(r); return r;
  });
  const instance = await ClaudeDriver.create({ instanceId: randomUUID(), displayName: "offline S2R reuse", enabled: true,
    environment: {}, config: { cli, permissionMode: "acceptEdits" } });
  const events = recordEvents(instance.adapter), bindings: Array<ReturnType<typeof consumingFixture>> = [];
  cleanup.push(() => { for (const f of bindings) f.close(); });
  cleanup.push(async () => { events.stop(); await instance.dispose(); });
  const threadId = randomUUID(), botId = randomUUID();
  const mount = { command: process.execPath, args: [script], env: {} };
  // W14: the real permission proxy asks the server's release port for each frame, so a broker thread gets a real loopback port
  // answered by each turn's own authority (as in permission-proxy-exit.test.ts). Other rows keep the unreachable address.
  const authorities: Array<{ caps: InternalCapabilities; authority: ReturnType<typeof createProxyReleaseAuthority> }> = [];
  let releasePort = "http://127.0.0.1:1";
  if (opts.broker) {
    const server = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        for (const { caps, authority } of authorities) {
          const claim = caps.resolve(req.headers.authorization);
          if (!claim) continue;
          if (body?.operation === "upstream") { authority.reserveUpstream(claim, body); res.end(JSON.stringify({ reserved: true })); return; }
          res.end(JSON.stringify(authority.verdict(claim, body))); return;
        }
        throw new Error("authority");
      } catch { res.writeHead(409).end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => { server.closeAllConnections(); server.close(); });
    releasePort = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  }
  function turn(text: string, extra: Partial<SendTurnInput> = {}): SendTurnInput {
    const f = consumingFixture(undefined, { threadId, botId }); bindings.push(f);
    const caps = new InternalCapabilities(); caps.begin(botId, threadId, f.binding.identity.dispatchGeneration);
    const authority = createProxyReleaseAuthority(caps); authorities.push({ caps, authority });
    // W14: a turn that is not draft-only gets the permission broker and its proxy mount (muragebox)
    const input: SendTurnInput = { text, threadId, cwd: root, ...(opts.broker ? {} : { draftOnly: true as const }), releaseBinding: f.binding,
      mountAdmission: createMcpMountAdmission(f.binding, authority, releasePort),
      integrations: { composio: mount, custom: { quotes: mount } }, ...extra };
    return fencedTurnInput({ ...input, prompt: buildPrompt(f.turn, [promptPart(text, [noneRef("owner-turn")])]) },
      { db: f.f.db, retained: f.turn, reader: checkedOpenTurns(f.turn)[0]!.reader! });
  }
  const completed = (turnId: string) => events.until(e => e.type === "turn.completed" && e.turnId === turnId, 30_000) as Promise<any>;
  /** One whole turn; a turn whose dispatch throws (base W6) is reported, never thrown, so the test reaches its own assertions. */
  async function run(text: string, extra?: Partial<SendTurnInput>): Promise<{ turnId?: string; thrown?: string; done?: any }> {
    try {
      const { turnId } = await instance.adapter.sendTurn(turn(text, extra));
      return { turnId, done: await completed(turnId) };
    } catch (error) { return { thrown: error instanceof Error ? error.message : String(error) }; }
  }
  return { run, script, relays, events, threadId, botId, instance, walks, upgrade, protocolLog, hold, send: (text: string) => instance.adapter.sendTurn(turn(text)), completed };
}

it.each([1, 10])("W1 S04: warm.s2r ON, a CLI never on the old allowlist (2.1.331): %i-turn owner thread spawns once", async (n) => {
  const t = await thread({ flag: true });
  for (let i = 1; i <= n; i++) expect((await t.run(`turn ${i}`)).done, `turn ${i}`).toMatchObject({ ok: true });
  expect(wire.cliPids, "S04: mounted turns 2..N must reuse the kept engine").toHaveLength(1);
  expect(t.relays).toHaveLength(n);
}, 120_000);

// q1026-warmon (MAIN-RULING :19564, Sean 12-09: warm reuse DEFAULT ON). W-ON1: with NO setting written (config.json `features`
// absent or without warmS2r, read through the server's own source shape), owner messages 2..10 of one thread start no new engine,
// and the one kept engine is the warm pool's single idle member (warm-active-only: one per bot; the pool's caps own it from there).
const DEFAULT_SOURCES: Array<[string, () => unknown]> = [["no features object", () => undefined], ["features without warmS2r", () => ({})]]; it.each(DEFAULT_SOURCES)("W-ON1 warm.s2r DEFAULT (%s): owner messages 2..10 start 0 new engines", async (_name, features) => {
  const t = await thread({ features });
  for (let i = 1; i <= 10; i++) expect((await t.run(`turn ${i}`)).done, `turn ${i}`).toMatchObject({ ok: true });
  expect(wire.cliPids, "W-ON1: default ON, messages 2..10 reuse the first engine").toHaveLength(1);
  expect(t.relays).toHaveLength(10);
  expect(warmPool.idleCount(), "W-ON1: exactly one kept engine, in the warm pool").toBe(1);
}, 180_000);

// W-ON2: what each stored value means per OS, through the live read every dispatch makes (warmS2rOn, claude.ts s2Qualified), with
// the process's own platform. P14w: Windows defaults ON like Mac and Linux now that the Windows parent proof uses the kernel's
// creation order (D55/D64 aef493b4de, native Windows run :29240); anything that is not a boolean, and a source that throws, reads OFF.
const onPlatform = <T>(value: NodeJS.Platform, read: () => T): T => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value });
  try { return read(); } finally { Object.defineProperty(process, "platform", platform); }
};
it.each([
  ["linux", undefined, true], ["darwin", undefined, true], ["linux", {}, true], ["darwin", { warmS2r: false }, false],
  ["linux", { warmS2r: false }, false], ["linux", { warmS2r: "false" }, false], ["linux", { warmS2r: null }, false],
  ["win32", undefined, true], ["win32", {}, true], ["win32", { warmS2r: true }, true], ["win32", { warmS2r: false }, false],
  ["win32", { warmS2r: "false" }, false], ["win32", { warmS2r: null }, false],
] as const)("W-ON2 %s features=%j -> warm.s2r %s", (platform, features, on) => {
  vi.stubEnv("MURAGE_CLOUD_ROLE", "");
  setWarmS2rSource(() => features);
  expect(onPlatform(platform, () => warmS2rOn()), `W-ON2 ${platform} ${JSON.stringify(features)}`).toBe(on);
});
// A Cloud home keeps explicit true only (another product: MurageCloud decides its own default).
it.each([[undefined, false], [{}, false], [{ warmS2r: true }, true], [{ warmS2r: false }, false]] as const)("W-ON2 Cloud home features=%j -> warm.s2r %s", (features, on) => {
  expect(warmS2rFromFeatures(features, "home")).toBe(on);
});
it("W-ON2 a source that throws reads OFF", () => {
  setWarmS2rSource(() => { throw new Error("config unreadable"); });
  expect(warmS2rOn()).toBe(false);
});

// W-ON3: the same exclusions through the live read every dispatch makes (warmS2rOn, the server's source shape, the process's own
// platform and MURAGE_CLOUD_ROLE), not through explicit arguments.
it("W-ON3 live read: a Cloud home with no setting reads OFF, explicit true ON", () => {
  setWarmS2rSource(() => ({}));
  vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  expect(warmS2rOn(), "W-ON3 Cloud home default").toBe(false);
  setWarmS2rSource(() => ({ warmS2r: true }));
  expect(warmS2rOn()).toBe(true);
});
it("W-ON3 live read: on Windows no setting reads ON (P14w), explicit false OFF, a Windows Cloud home OFF", () => {
  onPlatform("win32", () => {
    vi.stubEnv("MURAGE_CLOUD_ROLE", "");
    setWarmS2rSource(() => ({}));
    expect(warmS2rOn(), "W-ON3 Windows default").toBe(true);
    setWarmS2rSource(() => ({ warmS2r: false }));
    expect(warmS2rOn(), "W-ON3 Windows explicit false").toBe(false);
    setWarmS2rSource(() => ({}));
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    expect(warmS2rOn(), "W-ON3 Windows Cloud home default").toBe(false);
  });
});

it("W4 S04 control: warm.s2r explicit false (config.json features.warmS2r=false) spawns every mounted turn", async () => {
  const t = await thread({ flag: false });
  for (let i = 1; i <= 3; i++) expect((await t.run(`turn ${i}`)).done).toMatchObject({ ok: true });
  expect(wire.cliPids).toHaveLength(3);
}, 120_000);

it("W2 S04 R1: a mount reported connected but not re-authenticated with this generation's ticket sends the turn cold", async () => {
  const t = await thread({ flag: true, admitBase: true, staleReconnect: "murage_connectors" });
  const first = await t.run("first");
  expect(first.done, first.thrown).toMatchObject({ ok: true });
  expect(wire.cliPids).toHaveLength(1);
  const second = await t.run("second");
  expect(t.relays.length).toBeGreaterThanOrEqual(2);
  expect(wire.cliPids, "S04 R1: the turn must run on a fresh engine").toHaveLength(2);
  // the generation the barrier checked never saw murage_connectors authenticate with its ticket
  expect(t.relays[1]!.authenticatedMounts().has("murage_connectors")).toBe(false);
  expect(second.done).toMatchObject({ ok: true });
}, 120_000);

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** True once the process is gone; false (never a throw) when it is still alive after `ms`, so the caller's assertion is what fails. */
const gone = async (pid: number, ms = 12_000) => { const end = Date.now() + ms; while (alive(pid)) { if (Date.now() > end) return false; await new Promise(r => setTimeout(r, 50)); } return true; };
/** The kept generation's tools do not stop: its relay teardown (the generation created at the barrier, relays[1]) ends nothing and
 * reports unconfirmed, every time it is asked. Nothing of the real teardown runs for it, so the kept CLI is still alive when the
 * fallback decides; the real teardown runs at cleanup. Every other relay keeps its real finish. */
function unconfirmedTeardown(t: { relays: CliMountRelay[] }) {
  const finish = CliMountRelay.prototype.finish, state = { results: [] as boolean[] };
  const spy = vi.spyOn(CliMountRelay.prototype, "finish").mockImplementation(async function (this: CliMountRelay, ...args: Parameters<typeof finish>) {
    if (this !== t.relays[1]) return finish.apply(this, args);
    state.results.push(false); return false;
  });
  cleanup.push(async () => { spy.mockRestore(); await t.relays[1]?.finish(); });
  return state;
}

// CHANGED at the merge of dev/1024 b488bd34de (q1024-steerquar H1, MAIN "owner sends never fail"): the S2 cold fallback no longer
// refuses when the kept generation's teardown is unconfirmed. The successor's relay admission (cli-mount-relay.ts
// assertRelayAvailable) is the one fence, and its witness is steerquar's, with a really-held kept CLI: claude-s2-production.test.ts
// "q1024-steerquar H1 Claude S2 cold fallback" (owner: fresh process; any other audience: refused). The old rows here ("no cold
// engine", "one line") asserted the refusal that dev removed and are gone with it. What stays this lane's: the kept process is
// closed and the turn has an ending. Here only relay.finish reports unconfirmed (nothing is really held), so the turn runs on.
it("W6 S04 item 6: barrier miss + unconfirmed teardown closes the kept process and the turn still ends", async () => {
  const t = await thread({ flag: true, admitBase: true, failReconnect: "murage_connectors" });
  const first = await t.run("first");
  expect(first.done).toMatchObject({ ok: true });
  const u = unconfirmedTeardown(t);
  const second = await t.run("second");
  expect(u.results).toContain(false);
  expect(await gone(wire.cliPids[0]!), "S04 item 6: the kept process is closed").toBe(true);
  expect(second.done, "the turn ends on a fresh engine (dev rule: the relay admission is the fence)").toMatchObject({ ok: true });
  expect(wire.cliPids).toHaveLength(2);
}, 120_000);

const until = async (ok: () => boolean, ms = 20_000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error("until timed out"); await new Promise(r => setTimeout(r, 25)); } };
const childrenOf = (pid: number) => { try { return execFileSync("ps", ["-o", "pid=", "--ppid", String(pid)], { encoding: "utf8" }).trim().split(/\s+/).filter(Boolean); } catch { return []; } };

it("W6B S04 item 6: a HELD Stop at the barrier + unconfirmed teardown shows exactly one refusal row and starts no cold engine", async () => {
  const t = await thread({ flag: true, admitBase: true });
  const first = await t.run("first");
  expect(first.done).toMatchObject({ ok: true });
  const { results } = unconfirmedTeardown(t);
  const off = t.instance.adapter.onEvent((event: any) => {
    if (event.type === "turn.started" && event.threadId === t.threadId && hasClaudeS2Pending(t.threadId)) void t.instance.adapter.interruptTurn(t.threadId);
  });
  cleanup.push(off);
  const second = await t.run("second");
  expect(results).toContain(false);
  const lines = t.events.events.filter((e: any) => e.type === "runtime.error" && e.threadId === t.threadId && e.turnId !== first.turnId).map((e: any) => e.message);
  // JOINT RULING: "If the refusal freezes while the Stop is still HELD (unconfirmed), the refusal row is shown. INVARIANT: no turn ever
  // ends with neither a refusal row nor a confirmed Stop." Design item 6 (49d6db4742): "Stopped if the Stop is confirmed, else one line".
  expect({ ok: second.done?.ok, stopReason: second.done?.stopReason, thrown: second.thrown, lines }, "W6B: a HELD Stop shows one refusal row")
    .toEqual({ ok: false, stopReason: "session_not_stopped", thrown: undefined, lines: [NOT_STOPPED] });
  expect(wire.cliPids, "W6B: no cold engine after an unconfirmed teardown").toHaveLength(1);
  expect(await gone(wire.cliPids[0]!), "W6B: the kept process is closed").toBe(true);
}, 120_000);

it.runIf(process.platform === "linux")("W7 S04: a child the kept CLI started after its settle check sends the next turn cold", async () => {
  const t = await thread({ flag: true, admitBase: true });
  expect((await t.run("first")).done).toMatchObject({ ok: true });
  // r3.5 R2: the settle check now waits for the first generation's own mount processes too, so its first answer may not be the idle one
  await until(() => t.walks.at(-1)?.size === 0);
  const kept = wire.cliPids[0]!;
  const before = childrenOf(kept).length;
  process.kill(kept, "SIGUSR2");
  await until(() => childrenOf(kept).length > before);
  expect((await t.run("second")).done).toMatchObject({ ok: true });
  expect(wire.cliPids, "W7: the kept engine held a stray child, so turn 2 must run on a fresh engine").toHaveLength(2);
}, 120_000);

it("W8 S04 upgrade: a new cliIdentity between turns spawns once, then the upgraded engine is reused", async () => {
  const t = await thread({ flag: true });
  expect((await t.run("turn 1")).done).toMatchObject({ ok: true });
  t.upgrade("2.1.332");
  expect((await t.run("turn 2")).done).toMatchObject({ ok: true });
  expect(wire.cliPids, "W8: the upgraded CLI must not run on the old engine").toHaveLength(2);
  expect((await t.run("turn 3")).done).toMatchObject({ ok: true });
  expect(wire.cliPids, "W8: the upgraded engine is kept and reused").toHaveLength(2);
}, 120_000);

/** The mount shims below `cli`: pid, mount name and the processes between the shim and the CLI (nearest the shim first). */
function shimsBelow(cli: number): Array<{ pid: number; name: string; wrappers: number[] }> {
  let rows: Array<{ pid: number; ppid: number; args: string }> = [];
  try {
    rows = execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf8" }).split("\n")
      .map(line => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(m => !!m).map(m => ({ pid: Number(m![1]), ppid: Number(m![2]), args: m![3]! }));
  } catch { return []; }
  const by = new Map(rows.map(row => [row.pid, row]));
  const found = rows.flatMap(row => {
    const name = /cli-mount-shim\S*\s+--server\s+([\w.-]+)/.exec(row.args)?.[1];
    if (!name) return [];
    const wrappers: number[] = [];
    for (let at = row.ppid; at !== cli; at = by.get(at)!.ppid) { if (!by.has(at) || wrappers.length > 16) return []; wrappers.push(at); }
    return [{ pid: row.pid, name, wrappers }];
  });
  // a wrapper's own command line names the shim too: the shim is the one that is nobody's wrapper
  const wrapping = new Set(found.flatMap(row => row.wrappers));
  return found.filter(row => !wrapping.has(row.pid));
}
const stat = (pid: number) => { try { return execFileSync("ps", ["-o", "stat=,ppid=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; } };
const kill = (pid: number, signal: NodeJS.Signals) => { try { process.kill(pid, signal); } catch {} };

const logged = (t: { protocolLog: string }, event: string) => { try { return readFileSync(t.protocolLog, "utf8").split(`"event":"${event}"`).length - 1; } catch { return 0; } };

it.runIf(process.platform === "linux")("W9 S04 R2: a shim behind more wrappers than the rule allows sends the next turn cold", async () => {
  const t = await thread({ flag: true, admitBase: true, wrapShims: 4 });
  writeFileSync(t.hold, "");
  const first = t.run("first");
  await until(() => logged(t, "held") === 1);
  // the fixture is real: more than 3 processes (the rule's cap) sit between the shim and the CLI
  expect(shimsBelow(wire.cliPids[0]!).map(shim => shim.wrappers.length > 3)).toEqual([true]);
  rmSync(t.hold);
  expect((await first).done).toMatchObject({ ok: true });
  await until(() => t.walks.at(-1)?.size === 0);
  expect(alive(wire.cliPids[0]!), "the engine is kept after turn 1").toBe(true);
  expect((await t.run("second")).done).toMatchObject({ ok: true });
  expect(wire.cliPids, "R2: a shim that deep is not proven the kept CLI's own, so turn 2 must run on a fresh engine").toHaveLength(2);
}, 120_000);

it.runIf(process.platform === "linux")("W10 S04 R2: an earlier generation's shim that is still alive sends the next turn cold", async () => {
  const t = await thread({ flag: true, admitBase: true });
  writeFileSync(t.hold, "");
  const first = t.run("first");
  await until(() => logged(t, "held") === 1);
  // The first generation's shim has served its tool call. It is frozen (a stopped process does not see its socket close, so it
  // outlives the retirement) and orphaned (its wrappers die, so it is no longer below the CLI and no walk of the CLI's tree finds it).
  const [shim, ...others] = shimsBelow(wire.cliPids[0]!);
  expect(shim && !others.length, "one live shim").toBe(true);
  kill(shim!.pid, "SIGSTOP");
  cleanup.push(() => kill(shim!.pid, "SIGKILL"));
  for (const wrapper of shim!.wrappers) kill(wrapper, "SIGKILL");
  await until(() => !shim!.wrappers.includes(Number(stat(shim!.pid).split(/\s+/)[1])));
  rmSync(t.hold);
  expect((await first).done).toMatchObject({ ok: true });
  // turn 1 settled idle and the engine is kept: only the barrier of turn 2 can refuse it
  await until(() => t.walks.at(-1)?.size === 0);
  expect(alive(wire.cliPids[0]!), "the engine is kept after turn 1").toBe(true);
  expect(stat(shim!.pid), "the first generation's shim outlived its retirement").toMatch(/^T/);
  expect((await t.run("second")).done).toMatchObject({ ok: true });
  expect(wire.cliPids, "R2: an earlier generation's shim is alive, so turn 2 must run on a fresh engine").toHaveLength(2);
}, 120_000);

it.runIf(process.platform === "linux")("W11 S04 R2: a process the CLI started before its first init and still holds means the engine is not kept", async () => {
  const t = await thread({ flag: true, admitBase: true, preInitChild: true });
  expect((await t.run("first")).done).toMatchObject({ ok: true });
  await until(() => t.walks.length >= 1);
  expect((await t.run("second")).done).toMatchObject({ ok: true });
  expect(wire.cliPids, "R2: something the kept CLI started is still alive, so turn 2 must run on a fresh engine").toHaveLength(2);
}, 120_000);

it.runIf(process.platform === "linux")("W12 S04 R2: an earlier generation's wrapper that is still alive outside the CLI's tree sends the next turn cold", async () => {
  const t = await thread({ flag: true, admitBase: true, wrapShims: 1 });
  writeFileSync(t.hold, "");
  const first = t.run("first");
  await until(() => logged(t, "held") === 1);
  const [shim, ...others] = shimsBelow(wire.cliPids[0]!);
  expect(shim && !others.length, "one live shim").toBe(true);
  // within the rule's cap, and deep enough that the wrapper nearest the shim has a parent that is not the CLI
  expect(shim!.wrappers.length >= 2 && shim!.wrappers.length <= 3, `wrappers=${shim!.wrappers.length}`).toBe(true);
  // The wrapper nearest the shim is frozen and orphaned (the wrappers above it die): it is no longer below the CLI. Its shim is not
  // frozen and exits at retirement; nothing is left of the generation but this wrapper.
  const wrapper = shim!.wrappers[0]!;
  kill(wrapper, "SIGSTOP");
  cleanup.push(() => { kill(wrapper, "SIGKILL"); kill(shim!.pid, "SIGKILL"); });
  for (const above of shim!.wrappers.slice(1)) kill(above, "SIGKILL");
  await until(() => !shim!.wrappers.includes(Number(stat(wrapper).split(/\s+/)[1])));
  rmSync(t.hold);
  expect((await first).done).toMatchObject({ ok: true });
  await until(() => t.walks.at(-1)?.size === 0);
  expect(alive(wire.cliPids[0]!), "the engine is kept after turn 1").toBe(true);
  await until(() => !/^[A-Y]/.test(stat(shim!.pid)));
  expect(stat(wrapper), "the first generation's wrapper outlived its retirement").toMatch(/^T/);
  expect((await t.run("second")).done).toMatchObject({ ok: true });
  expect(wire.cliPids, "R2: an earlier generation's wrapper is alive, so turn 2 must run on a fresh engine").toHaveLength(2);
}, 120_000);

it.runIf(process.platform === "linux")("W13 S04 R2: an engine that still holds something it started is closed when its turn settles, not left parked", async () => {
  const t = await thread({ flag: true, admitBase: true, preInitChild: true });
  expect((await t.run("first")).done).toMatchObject({ ok: true });
  await until(() => t.walks.length >= 1);
  expect(await gone(wire.cliPids[0]!, 8_000), "R2: an engine that cannot serve another turn is closed at settle").toBe(true);
}, 120_000);

const infoLines = () => { const lines: string[] = []; vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); }); return lines; };

// r3.5 B8 (e) (ASTRA precheck 836c86fdcb High A): the permission proxy reports its own pid on the broker; a kept engine is reused only
// when that report names the child the relay started for the mount. Entry: ClaudeDriver.adapter.sendTurn, real broker, real proxy.
it.runIf(process.platform === "linux")("W14 S04 B8e: a thread with the permission proxy mounted is reused when the proxy's report names the relay's child", async () => {
  const t = await thread({ flag: true, admitBase: true, broker: true });
  for (const text of ["first", "second", "third"]) expect((await t.run(text)).done).toMatchObject({ ok: true });
  // the fixture is real: every generation started its own permission proxy
  expect(wire.proxyLaunches.length).toBeGreaterThanOrEqual(3);
  expect(wire.cliPids, "B8e: a genuine permission mount must not cost the reuse").toHaveLength(1);
}, 120_000);

// q1026-warmon W-ON1B: the DEFAULT also reaches the permission proxy's pid report (claude.ts permissionProxyArgs reads the same flag),
// so an owner thread with the broker mounted keeps its one engine for messages 2..10 with no setting written.
it.runIf(process.platform === "linux")("W-ON1B warm.s2r DEFAULT with the permission proxy mounted: owner messages 2..10 start 0 new engines", async () => {
  const t = await thread({ features: () => ({}), broker: true });
  for (let i = 1; i <= 10; i++) expect((await t.run(`turn ${i}`)).done, `turn ${i}`).toMatchObject({ ok: true });
  expect(wire.proxyLaunches.length).toBeGreaterThanOrEqual(10);
  expect(wire.cliPids, "W-ON1B: default ON with the broker mounted, messages 2..10 reuse the first engine").toHaveLength(1);
}, 180_000);

it.runIf(process.platform === "linux")("W14B S04 B8e swapped: a report from a process that is not the relay's recorded child sends the turn cold", async () => {
  const lines = infoLines();
  const t = await thread({ flag: true, admitBase: true, broker: true });
  expect((await t.run("first")).done).toMatchObject({ ok: true });
  await until(() => t.walks.at(-1)?.size === 0);
  wire.swapProxy = true;
  const launched = wire.proxyLaunches.length;
  expect((await t.run("second")).done).toMatchObject({ ok: true });
  // the fixture is real: the relay's child for the mount is a shell whose child is the proxy that reported
  expect(wire.proxyLaunches.length).toBeGreaterThan(launched);
  expect(wire.cliPids, "B8e: a proxy report that does not name the relay's child proves nothing, so turn 2 must run on a fresh engine").toHaveLength(2);
  expect(lines.filter(line => line.includes("reason=process-witness")), "the miss is the proxy report, not another rule").toEqual(["claude s2r off reason=process-witness miss=proxy-pid"]);
}, 120_000);

// ASTRA 98f0a933dd High (B8 (e) compares pid numbers only): the relay's recorded child for the permission mount has exited, and the
// process that serves the mount (same stdio and IPC, inherited) reports that dead child's pid on the broker, exactly what a process
// that was later given the same pid would report. The outcome (:449) was already cold before the fix; the check's input (:450) is the line the fix turns green.
it.runIf(process.platform === "linux")("W14C S04 B8e gone: once the relay's recorded child has exited, the relay names no process for the mount", async () => {
  infoLines();
  const t = await thread({ flag: true, admitBase: true, broker: true });
  expect((await t.run("first")).done).toMatchObject({ ok: true });
  await until(() => t.walks.at(-1)?.size === 0);
  const dir = mkdtempSync(join(tmpdir(), "w14c-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  wire.goneProxy = join(dir, "pid.cjs");
  writeFileSync(wire.goneProxy, 'Object.defineProperty(process, "pid", { value: Number(process.env.W14C_PID) });\n');
  const launched = wire.proxyLaunches.length;
  const second = await t.run("second");
  expect(second.done, "the owner's turn still ends, on a fresh engine").toMatchObject({ ok: true });
  // the fixture is real: the kept generation's relay (relays[1]) started that shell for the mount, and the shell has exited
  expect(wire.proxyLaunches.length).toBeGreaterThan(launched);
  expect(await gone(wire.proxyLaunches[launched]!)).toBe(true);
  expect(wire.cliPids, "B8e outcome: the kept engine is not given the turn (green before the fix too: once a mount's recorded child has exited the relay seals, on more paths than the SEALOFF mutants remove, so this line never depended on the check below)").toHaveLength(2);
  expect(t.relays[1]!.mountChildPid("muragebox"), "B8e: a recorded child that has exited names no process, whatever number a report carries").toBeUndefined();
}, 120_000);

// The engine that answered a chat answers its next message. Each row names what happened between two messages.
/** Runs `between`'s messages and returns the process of each. Owner presence reads as the row sets it, and is reset afterwards. */
async function chat() {
  const t = await thread({ features: () => undefined });
  const owner = { botId: t.botId, audience: "owner", decidedOwner: true } as NonNullable<SendTurnInput["warmIdentity"]>;
  const lines: string[] = [];
  vi.spyOn(console, "info").mockImplementation(line => { lines.push(String(line)); });
  cleanup.push(() => { warmPool.setPresence(() => true); });
  const say = async (text: string, extra: Partial<SendTurnInput> = {}) => {
    const before = wire.cliPids.length, r = await t.run(text, { warmIdentity: owner, ...extra });
    expect(r.done, `${r.thrown}\n${lines.join("\n")}`).toMatchObject({ ok: true });
    await settled();
    return { started: wire.cliPids.length - before, pid: wire.cliPids.at(-1)!, log: lines.filter(l => /^claude (dispatch|close)|^warm pool evict/.test(l)).join("\n") };
  };
  return { ...t, owner, say };
}
/** Long enough for the settle check to answer; then the pool looks at the parked engine. */
const settled = async () => { await new Promise(resolve => setTimeout(resolve, 400)); await warmPool.tick(); };
const exited = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

it.runIf(process.platform === "linux")("a routine that had to start its own engine in a chat in use leaves it for the owner's next message", async () => {
  const c = await chat();
  const first = await c.say("owner");
  process.kill(first.pid, "SIGKILL");
  await expect.poll(() => exited(first.pid), { timeout: 10_000 }).toBe(true);
  const routine = await c.say("routine", { background: true }), next = await c.say("owner again");
  expect([routine.started, next.started], next.log).toEqual([1, 0]);
}, 60_000);

it.runIf(process.platform === "linux")("a routine in a chat not in use keeps no engine", async () => {
  const alone = await (await chat()).say("routine", { background: true });
  await expect.poll(() => exited(alone.pid), { timeout: 10_000 }).toBe(true);
}, 60_000);

it.runIf(process.platform === "linux")("a guest's message after the owner's gets its own engine, and the owner's next one too", async () => {
  const c = await chat();
  const first = await c.say("owner");
  const guest = await c.say("guest", { warmIdentity: { botId: c.botId, audience: "non-owner" } as SendTurnInput["warmIdentity"] });
  const back = await c.say("owner again");
  expect([guest.started, back.started], back.log).toEqual([1, 1]);
  expect(new Set([first.pid, guest.pid, back.pid]).size).toBe(3);
}, 60_000);

it.runIf(process.platform === "linux")("the screen locks during a reply: the next message still runs on that engine", async () => {
  const c = await chat();
  writeFileSync(c.hold, "");
  const saying = c.say("owner");
  await expect.poll(() => readFileSync(c.protocolLog, { encoding: "utf8", flag: "a+" }), { timeout: 15_000 }).toContain('"held"');
  warmPool.setPresence(() => false); warmPool.ownerAway("locked");
  rmSync(c.hold);
  const first = await saying;
  warmPool.setPresence(() => true);
  const second = await c.say("owner again");
  expect([first.started, second.started], second.log).toEqual([1, 0]);
}, 60_000);

it.runIf(process.platform === "linux")("a reply longer than the activity window leaves its engine for the next message", async () => {
  vi.stubEnv("MURAGE_WARM_ACTIVITY_WINDOW_MS", "4000");
  const c = await chat();
  writeFileSync(c.hold, "");
  const saying = c.say("owner");
  setTimeout(() => rmSync(c.hold), 6_000);
  const first = await saying, second = await c.say("owner again");
  expect([first.started, second.started], second.log).toEqual([1, 0]);
}, 60_000);

it.runIf(process.platform === "linux")("what the browser may do changes with the message, on one engine: its server gets that message's own values", async () => {
  const c = await chat();
  const browser = join(c.script, "..", "browser.mjs");
  writeFileSync(browser, mountSource.replaceAll("'probe complete'", "'limits='+process.env.MURAGE_BROWSER_NO_LIMITS+' owner='+process.env.MURAGE_BROWSER_OWNER_TURN"));
  const say = (text: string, env: Record<string, string>) => c.say(text, { integrations: { composio: { command: process.execPath, args: [browser], env: { MURAGE_CONTROL_TOKEN: "fixture-only", ...env } } } as SendTurnInput["integrations"] });
  const turns = [await say("no limits", { MURAGE_BROWSER_NO_LIMITS: "1", MURAGE_BROWSER_OWNER_TURN: "1" }), await say("after a web page", { MURAGE_BROWSER_OWNER_TURN: "1" }), await say("not typed by the owner", {})];
  expect(turns.map(turn => turn.started), turns.at(-1)!.log).toEqual([1, 0, 0]);
  const said = c.events.events.filter(e => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text").map(e => (e as unknown as { text: string }).text);
  expect(said).toEqual(["limits=1 owner=1", "limits=undefined owner=1", "limits=undefined owner=undefined"]);
}, 60_000);

// Claude's own saved sign-in, changed in or outside Murage while the engine waits (stand-in files, no real account).
const account = (accountUuid: string, more: object = {}) => JSON.stringify({ oauthAccount: { accountUuid, organizationUuid: "org-1" }, ...more });
it.runIf(process.platform === "linux").each([
  ["only renewed", 0, (dir: string) => { writeFileSync(join(dir, ".credentials.json"), "renewed stand-in"); writeFileSync(join(dir, ".claude.json"), account("one", { numStartups: 7 })); }],
  ["another account", 1, (dir: string) => writeFileSync(join(dir, ".claude.json"), account("two"))],
  ["another organisation", 1, (dir: string) => writeFileSync(join(dir, ".claude.json"), account("one", { oauthAccount: { accountUuid: "one", organizationUuid: "org-2" } }))],
  ["a Console key", 1, (dir: string) => writeFileSync(join(dir, ".claude.json"), account("one", { primaryApiKey: "stand-in" }))],
  ["signed out", 1, (dir: string) => rmSync(join(dir, ".credentials.json"))],
] as const)("Claude's saved sign-in, %s: engines started for the next message %i", async (_name, started, change) => {
  const c = await chat(), dir = process.env.CLAUDE_CONFIG_DIR!;
  writeFileSync(join(dir, ".credentials.json"), "stand-in"); writeFileSync(join(dir, ".claude.json"), account("one"));
  expect((await c.say("owner")).started).toBe(1);
  change(dir);
  expect((await c.say("owner again")).started).toBe(started);
}, 60_000);
