// SPDX-License-Identifier: AGPL-3.0-or-later
// H96 one call per answer (MC63 cloudimg 1211). Fuigo titles every NEW session with its own model call, sent before the
// answer (session_summary.rs: tool_choice session_title, max_tokens 100; flux-fast on a keyed turn, the route model on a
// routed one). A Cloud turn is always a new session in a new home, so every Cloud answer paid for two calls, with
// FUIGO_TURN_SUMMARY, FUIGO_TITLE_REFRESH and FUIGO_ACTIVE_AGENT_MESSAGES at 0. The launcher's rendered config.toml now
// carries `[session] title_policy = "host"`: Murage names the chat (store.ts titleFromMessage), nothing reads Fuigo's title.
// The render rows always run. The call-count rows are opt-in: a real Fuigo engine (FUIGO_REAL_ENGINE_BINARY) started with
// the launcher's own env and rendered files, answering a fixture router on loopback in a network-disabled Linux container.
// Every key, home and reply is a fixture.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { launcherRig, type Rig } from "./engine-launch-fixture.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
const TITLE_PIN = '\n[session]\ntitle_policy = "host"\n';
const ROUTE = { provider: "murage_0123456789abcdef", baseUrl: "https://fixture.example/v1", model: "fixture-route-model", apiKey: "fixture-route-key", protocol: "openai" };
const SCRATCH = "native/provider-turns/fuigoAgent-0123456789ab";
const ARGS = ["--permission-mode", "default", "--no-memory", "agent", "--no-leader", "-m"];

let rig: Rig;
beforeEach(() => { rig = launcherRig(".murage-onecall-"); });
afterEach(() => { rig.dispose(); });

type Shape = "keyed" | "routed";
function plan(shape: Shape) {
  const request = shape === "keyed"
    ? rig.request("fuigoAgent", { args: [...ARGS, "flux-auto", "stdio"], env: { FUIGO_API_KEY: "fixture-cloud-flux-key" } })
    : rig.request("fuigoAgent", { args: [...ARGS, "murage_selected", "stdio"], scratch: [SCRATCH], render: { route: ROUTE, memoryTools: false }, env: { MURAGE_PROVIDER_API_KEY: ROUTE.apiKey } });
  const result = rig.plan(request);
  if (!result.ok) throw new Error(result.error);
  return result.ok;
}

describe("the launcher renders Fuigo's host title policy on every Cloud Fuigo turn", () => {
  it.each(["keyed", "routed"] as const)("%s turn: config.toml leaves the session title to Murage", (shape) => {
    const p = plan(shape);
    const config = Object.entries(p.files).find(([path]) => path === `${p.env.FUIGO_HOME}/config.toml`)?.[1];
    expect(config).toContain(TITLE_PIN);
    expect(config!.split("[session]")).toHaveLength(2);
    // the three env switches stay as they were
    expect(p.env).toMatchObject({ FUIGO_TURN_SUMMARY: "0", FUIGO_TITLE_REFRESH: "0", FUIGO_ACTIVE_AGENT_MESSAGES: "0" });
  });
});

type Call = { prompt: number; model: string; title: boolean };

/** One Cloud turn on the real engine: the plan's env and files, the driver's order (initialize, authenticate, session/new,
 *  prompt), `prompts` prompts on that session. Returns every chat call the fixture router saw, by the prompt it fell in. */
async function realTurn(shape: Shape, prompts: number): Promise<Call[]> {
  const p = plan(shape);
  const calls: Call[] = [];
  let current = 0;
  const router = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ object: "list", data: ["flux-auto", "flux-fast", "fixture-route-model"].map((id) => ({ id, object: "model", owned_by: "fixture" })) }));
        return;
      }
      if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end("{}"); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      calls.push({ prompt: current, model: String(body.model), title: JSON.stringify(body.tool_choice ?? "").includes("session_title") });
      const base = { id: "chatcmpl-fixture", created: 0, model: String(body.model), object: "chat.completion.chunk" };
      res.setHeader("content-type", "text/event-stream");
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ONECALL_FIXTURE_OK" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => router.listen(0, "127.0.0.1", resolve));
  const loopback = `http://127.0.0.1:${(router.address() as { port: number }).port}/v1`;
  // The launcher's files where it put them (a system-wide Fuigo file goes into FUIGO_HOME: the container user cannot write
  // /etc); the fixture route's https address becomes the loopback router (the launcher's https check is not engine
  // behaviour and has its own rows).
  for (const [path, text] of Object.entries(p.files)) {
    const target = path.startsWith(`${p.env.HOME}/`) ? path : /\/fuigo\/[a-z_]+\.toml$/.test(path) ? join(p.env.FUIGO_HOME, basename(path)) : undefined;
    if (!target) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text.split(ROUTE.baseUrl).join(loopback));
  }
  const env: Record<string, string> = { ...p.env, FUIGO_API_BASE_URL: loopback, FUIGO_MODELS_BASE_URL: loopback };
  for (const dir of [env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME]) if (dir) mkdirSync(dir, { recursive: true });
  const cwd = join(rig.workspaces, "ws", "proj");
  const child = spawn(binary!, p.args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map<number, (message: any) => void>();
  let id = 0, buffer = "";
  child.stdout.on("data", (data) => {
    buffer += data;
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      let message: any; try { message = JSON.parse(line); } catch { continue; }
      if (message.id !== undefined && message.method === undefined) { pending.get(message.id)?.(message); pending.delete(message.id); }
      else if (message.id !== undefined && message.method) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: null }) + "\n");
    }
  });
  const send = (method: string, params: unknown) => new Promise<any>((resolve) => { const n = ++id; pending.set(n, resolve); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); });
  try {
    const init = await send("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
    const methods: string[] = (init.result?.authMethods ?? []).map((method: { id: string }) => method.id);
    if (methods.includes("fuigo.api_key")) await send("authenticate", { methodId: "fuigo.api_key" });
    const session = await send("session/new", { cwd, mcpServers: [] });
    if (session.error) throw new Error(`session/new ${session.error.code} ${session.error.message}`);
    for (current = 1; current <= prompts; current++) {
      const answer = await send("session/prompt", { sessionId: session.result.sessionId, prompt: [{ type: "text", text: `Prompt ${current}: reply with the fixture marker.` }] });
      expect(answer.result?.stopReason).toBe("end_turn");
      // a call after the answer (a recap, a late title) starts within ~0.3 s of end_turn; 2 s is several times that
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    return calls;
  } finally {
    child.kill("SIGKILL");
    router.closeAllConnections();
    await new Promise<void>((resolve) => router.close(() => resolve()));
  }
}

describe.skipIf(process.platform !== "linux" || !binary)("a real Fuigo engine on the launcher's rendered Cloud home makes one model call per answer", () => {
  it.each(["keyed", "routed"] as const)("%s turn: a first and a second prompt each make exactly one call, the answer", async (shape) => {
    const calls = await realTurn(shape, 2);
    expect(calls.filter((call) => call.title), "no session title call").toEqual([]);
    expect(calls.map((call) => call.prompt)).toEqual([1, 2]);
    expect(new Set(calls.map((call) => call.model))).toEqual(new Set([shape === "keyed" ? "flux-auto" : "fixture-route-model"]));
  });
});
