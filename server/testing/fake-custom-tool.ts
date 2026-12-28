// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The "call the first custom tool" mode the fake engines share (MCP-LINK T15
// step 5). With FAKE_CUSTOM_TOOL_SERVER=<name> set, every turn of a fake engine
// does what a model asked to use one of the owner's own MCP servers would do:
// it starts that server exactly as the engine was handed it (command, args and
// the merged environment), initializes, lists the tools and calls the FIRST
// one, then reports the tool's text as its reply.
//
// FAKE_CUSTOM_TOOL_LOG gets one JSON line per call: the engine, the server, the
// tools listed, the call's text and error flag, the turn's prompt text, and the
// launch as the engine performed it (argv and the FULL environment the server
// process got, plus the engine's own argv). The end-to-end test reads that line
// and also greps it, with everything else under the run's temp directory, for
// the link server's tokens: none may ever reach an engine.
//
// Dependency-free apart from node built-ins: it runs inside the bare fakes.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

export interface CustomToolLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface CustomToolOutcome {
  tools: string[];
  tool?: string;
  text: string;
  isError: boolean;
}

/** The server the fakes call a tool on, or undefined when the mode is off. A
 * prompt naming `__custom_tool__:<name>` (its last such mention) picks another
 * server than the default for that turn. */
export function customToolServer(prompt = ""): string | undefined {
  const fallback = process.env.FAKE_CUSTOM_TOOL_SERVER;
  if (!fallback || !/^[a-z][a-z0-9_-]{0,31}$/.test(fallback)) return undefined;
  const named = [...prompt.matchAll(/__custom_tool__:([a-z][a-z0-9_-]{0,31})/g)].at(-1)?.[1];
  return named ?? fallback;
}

const textOf = (result: unknown): string => {
  const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
  return Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => String(part.text ?? "")).join("\n") : "";
};

const shellQuote = (word: string): string => `'${word.replace(/'/g, "'\\''")}'`;

/** How Claude Code (2.1.305) starts a stdio MCP server when CLAUDE_CODE_SHELL_PREFIX is set: through its shell, as
 * `<prefix> '<the server's whole command line, quoted>'`, with the server's mcp.json env on that process. With no
 * prefix the server is started directly. The fake Claude CLI starts every server it calls this way, so each fake turn
 * runs the real murage-exec in front of its MCP servers, as a real turn does. */
export function claudeMcpLaunch(launch: CustomToolLaunch, env: NodeJS.ProcessEnv = process.env): CustomToolLaunch {
  const prefix = env.CLAUDE_CODE_SHELL_PREFIX;
  if (!prefix) return launch;
  const line = [launch.command, ...launch.args].map(shellQuote).join(" ");
  return { command: env.CLAUDE_CODE_SHELL || "/bin/sh", args: ["-c", `${shellQuote(prefix)} ${shellQuote(line)}`], env: launch.env };
}

/** Linux (/proc): the names of the server's mcp.json `env` its started process does not hold with that value. A lost
 * variable stops the real server coming up (the Murage binary without ELECTRON_RUN_AS_NODE starts as the app, and
 * Claude reports no MCP tools); under node it would otherwise go unseen, so the fakes treat it as that failure. */
export function lostServerEnv(pid: number | undefined, expected: Readonly<Record<string, string>>): string[] {
  if (!pid) return [];
  let text: string;
  try { text = readFileSync(`/proc/${pid}/environ`, "utf8"); } catch { return []; }
  const have = new Map(text.split("\0").filter(Boolean).map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)] as const));
  return Object.entries(expected).filter(([name, value]) => name !== "MURAGE_EXEC_KEEP" && have.get(name) !== value).map(([name]) => name);
}

/** Start the server, call its first tool, and return what came back. Never throws. `spawnAs` is the process actually
 * started (claudeMcpLaunch), when it is not the server's own command line; the log keeps the server's. */
export function callFirstCustomTool(engine: string, name: string, launch: CustomToolLaunch, prompt = "", spawnAs: CustomToolLaunch = launch,
  session?: { ready: Promise<void>; request(method: string, params: unknown): Promise<any> }): Promise<CustomToolOutcome> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value;
  Object.assign(env, launch.env);
  // The engine's per-turn tokens sit in the credential file the env names
  // (drivers/turn-credentials.ts), read here at launch as the proxy reads them.
  let turnSecrets: Record<string, string> = {};
  try { if (env.MURAGE_CRED_FILE) turnSecrets = JSON.parse(readFileSync(env.MURAGE_CRED_FILE, "utf8"))[env.MURAGE_CRED_SERVER ?? ""] ?? {}; } catch { /* no file */ }
  const done = (whole: CustomToolOutcome): CustomToolOutcome => {
    // A very large tool text (cause22 caps witnesses: megabytes) is reported by its size and digest: the fake's reply, its tool_result
    // line and this log then stay small, and the witness still proves every byte arrived. Anything up to 1 MiB is reported whole:
    // an ordinary tool answer (the agents help text is over 8,192 characters) must reach the reply and the log as the tool gave it.
    const large = whole.text.length > 1024 * 1024;
    const outcome: CustomToolOutcome = large ? { ...whole, text: `${whole.text.slice(0, 64)} [${Buffer.byteLength(whole.text)} bytes sha256 ${createHash("sha256").update(whole.text).digest("hex")}]` } : whole;
    const log = process.env.FAKE_CUSTOM_TOOL_LOG;
    if (log) {
      // The fixture observes the admitted server separately from the actual
      // engine wire. Never use this evidence to start or replace a transport.
      let ownerLaunch: CustomToolLaunch | undefined;
      try {
        const evidence = env.MURAGE_CRED_FILE ?? env.MURAGE_RELAY_SOCKET;
        if (evidence) {
          const entry = JSON.parse(readFileSync(evidence + ".fixture-mounts.json", "utf8"))[name];
          if (entry) ownerLaunch = { ...entry, env: { ...entry.env, ...turnSecrets } };
        }
      } catch { /* an uninstrumented fixture has no server-side observation */ }
      appendFileSync(log, `${JSON.stringify({
        engine, server: name, ...outcome, prompt,
        launch: { argv: [launch.command, ...launch.args], env, turnSecrets },
        ...(ownerLaunch ? { ownerLaunch: { argv: [ownerLaunch.command, ...ownerLaunch.args], env: ownerLaunch.env } } : {}),
        engineArgv: process.argv,
      })}\n`);
    }
    return outcome;
  };
  if (session) {
    // Claude initialized this exact mounted session during mcp_status. A
    // second shim connection correctly retires a single-use consuming mount.
    return (async () => {
      let tools: string[] = [], tool: string | undefined;
      try {
        await session.ready;
        const listed = await session.request("tools/list", {});
        const entries = Array.isArray(listed?.tools) ? listed.tools : [];
        tools = entries.map((entry: { name?: string }) => String(entry?.name ?? ""));
        const first = entries[0];
        if (!first?.name) return done({ tools, text: "custom tool: the server lists no tools", isError: true });
        tool = first.name;
        const args = first.inputSchema?.properties && "text" in first.inputSchema.properties ? { text: `hello from ${engine}` } : {};
        const result = await session.request("tools/call", { name: tool, arguments: args });
        return done({ tools, tool, text: textOf(result), isError: result?.isError === true });
      } catch (error) {
        return done({ tools, ...(tool ? { tool } : {}), text: String((error as Error).message), isError: true });
      }
    })();
  }
  return new Promise((resolve) => {
    let settled = false;
    let tools: string[] = [];
    let tool: string | undefined;
    // FAKE_CUSTOM_TOOL_REPEAT=N: N calls in turn on this one connection, one log line each.
    let calls = 0;
    const finish = (outcome: Omit<CustomToolOutcome, "tools">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* closed */ }
      setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 200).unref?.();
      resolve(done({ tools, ...(tool ? { tool } : {}), ...outcome }));
    };
    const child = spawn(spawnAs.command, spawnAs.args, { windowsHide: true, env: spawnAs === launch ? env : { ...env, ...spawnAs.env }, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => finish({ text: "custom tool: no answer in time", isError: true }), Number(process.env.FAKE_CUSTOM_TOOL_TIMEOUT_MS) || 90_000);
    child.on("error", (error) => finish({ text: `custom tool: could not start (${error.message})`, isError: true }));
    child.on("exit", () => finish({ text: "custom tool: the server closed", isError: true }));
    const send = (message: unknown) => { try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* closed */ } };
    let buffered = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      let newline: number;
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let message: { id?: number; result?: { tools?: Array<{ name?: string; inputSchema?: { properties?: Record<string, unknown> } }>; isError?: boolean }; error?: { message?: string } };
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          if (message.error) return finish({ text: `custom tool: initialize failed (${message.error.message ?? ""})`, isError: true });
          const lost = lostServerEnv(child.pid, launch.env);
          if (lost.length) return finish({ text: `custom tool: the server did not come up (its environment lost ${lost.join(", ")})`, isError: true });
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else if (message.id === 2) {
          if (message.error) return finish({ text: message.error.message ?? "tools/list failed", isError: true });
          const listed = Array.isArray(message.result?.tools) ? message.result!.tools! : [];
          tools = listed.map((entry) => String(entry?.name ?? ""));
          const first = listed[0];
          if (!first?.name) return finish({ text: "custom tool: the server lists no tools", isError: true });
          tool = first.name;
          const args = first.inputSchema?.properties && "text" in first.inputSchema.properties ? { text: `hello from ${engine}` } : {};
          send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: first.name, arguments: args } });
        } else if (typeof message.id === "number" && message.id >= 3) {
          const answered = message.error ? { text: message.error.message ?? "tools/call failed", isError: true }
            : { text: textOf(message.result), isError: message.result?.isError === true };
          if (++calls >= (Number(process.env.FAKE_CUSTOM_TOOL_REPEAT) || 1)) return finish(answered);
          done({ tools, ...(tool ? { tool } : {}), ...answered });
          send({ jsonrpc: "2.0", id: message.id + 1, method: "tools/call", params: { name: tool, arguments: {} } });
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: `fake-${engine}`, version: "1" } } });
  });
}

/** The reply a fake gives after the call. */
export function customToolReply(outcome: CustomToolOutcome): string {
  return outcome.isError ? `custom tool failed: ${outcome.text}` : `custom tool said: ${outcome.text}`;
}
