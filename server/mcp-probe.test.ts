import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "./testing/cleanup.ts";
import { chmodSync } from "node:fs";
import { DOCKER_WINDOW_MS, INSTALLER_WINDOW_MS, installerWindowMs, probeMcpServer } from "./mcp-probe.ts";

// A minimal stdio MCP server, written to a temp dir rather than shipped as a
// repo fixture: it exists only for this file. FAKE_MCP_MODE=silent never
// answers the handshake, which is what the timeout and cancel cases need.
const FAKE_SERVER = `
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const mode = process.env.FAKE_MCP_MODE ?? "healthy";
if (process.env.FAKE_MCP_PID_FILE) writeFileSync(process.env.FAKE_MCP_PID_FILE, String(process.pid));
if (mode === "silent") setInterval(() => {}, 60_000);
else {
  const lines = createInterface({ input: process.stdin });
  let initialized = false;
  lines.on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.method === "notifications/initialized") initialized = true;
    if (frame.method === "initialize") {
      if (mode === "tools-before-initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { tools: [] } }) + "\\n");
        return;
      }
      if (mode === "initialize-error") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: {
          code: -32603, message: "Untrusted native details: " + process.env.SECRET_TOKEN,
        } }) + "\\n");
        return;
      }
      if (mode === "malformed-initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: true }) + "\\n");
        return;
      }
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: frame.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-mcp", version: "1" },
        },
      }) + "\\n");
    }
    if (frame.method === "tools/list") {
      if (!initialized || mode === "tools-error") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: {
          code: -32603, message: "Untrusted tools error: " + process.env.SECRET_TOKEN,
        } }) + "\\n");
        return;
      }
      if (mode === "many-tools") {
        const tools = Array.from({ length: 113 }, (_, index) => ({ name: "tool_" + index }));
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { tools, ...(process.env.FAKE_MCP_CURSOR ? { nextCursor: process.env.FAKE_MCP_CURSOR } : {}) } }) + "\\n");
        return;
      }
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: frame.id,
        result: { tools: [{
          name: "read_notes",
          description: process.env.FAKE_MCP_DESCRIPTION ?? "Read saved notes",
        }] },
      }) + "\\n");
    }
  });
}
`;

let dir = "";
let fakeServer = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "murage-mcp-probe-"));
  fakeServer = join(dir, "fake-mcp-server.mjs");
  writeFileSync(fakeServer, FAKE_SERVER);
});

afterAll(async () => {
  if (dir) await removeTempDir(dir);
});

describe("custom MCP probe", () => {
  it.each([
    ["nested", ["ab" + "c", "abc" + "def"], "abc" + "def", "[redacted]"],
    ["crossing", ["ab" + "cd", "cd" + "ef"], "abc" + "def", "[redacted]"],
    ["repeated", ["", "ab" + "c"], ["ab" + "c", "ab" + "c", "ab" + "c"].join(" / "), "[redacted] / [redacted] / [redacted]"],
  ] as const)("redacts %s configured values on original metadata", async (_name, values, text, expected) => {
    const dirServer = join(dir, "overlap-mcp-server.mjs");
    writeFileSync(dirServer, FAKE_SERVER.replace('process.env.FAKE_MCP_DESCRIPTION ?? "Read saved notes"', JSON.stringify(`before ${text} after`)));
    const actual = await probeMcpServer({ command: process.execPath, args: [dirServer], env: Object.fromEntries(values.map((value, i) => [`FIXTURE_VALUE_${i}`, value])), enabled: false }, 5_000);
    expect(actual).toEqual({ ok: true, tools: [{ name: "read_notes", description: `before ${expected} after` }] });
  });

  it("passes only the configured value through the direct command probe", async () => {
    const script = join(dir, "env-check.mjs");
    writeFileSync(script, FAKE_SERVER.replace('"read_notes"', 'process.env.FIXTURE_AMBIENT === "configured-value" ? "ambient_present" : "ambient_absent"'));
    vi.stubEnv("FIXTURE_AMBIENT", "configured-value");
    try {
      const probe = (env: Record<string, string>) => probeMcpServer({ command: process.execPath, args: [script], env, enabled: false });
      expect(await probe({})).toMatchObject({ ok: true, tools: [{ name: "ambient_absent" }] });
      expect(await probe({ FIXTURE_AMBIENT: "configured-value" })).toMatchObject({ ok: true, tools: [{ name: "ambient_present" }] });
    } finally { vi.unstubAllEnvs(); }
  });

  it("performs an MCP handshake and returns the bounded public tool list", async () => {
    await expect(probeMcpServer({
      command: process.execPath,
      args: [fakeServer],
      env: {},
      enabled: false,
    }, 5_000)).resolves.toEqual({
      ok: true,
      tools: [{ name: "read_notes", description: "Read saved notes" }],
    });
  });

  it("keeps 100 tools and says how many the server has", async () => {
    const probe = (env: Record<string, string>) => probeMcpServer({ command: process.execPath, args: [fakeServer], env: { FAKE_MCP_MODE: "many-tools", ...env }, enabled: false }, 5_000);
    const whole = await probe({});
    expect(whole).toMatchObject({ ok: true, toolsTotal: 113 });
    expect(whole.ok && whole.tools).toHaveLength(100);
    expect(whole).not.toHaveProperty("toolsMore");
    await expect(probe({ FAKE_MCP_CURSOR: "page-2" })).resolves.toMatchObject({ ok: true, toolsTotal: 113, toolsMore: true });
  });

  it("times out a server that never completes initialization", async () => {
    await expect(probeMcpServer({
      command: process.execPath,
      args: [fakeServer],
      env: { FAKE_MCP_MODE: "silent" },
      enabled: false,
    }, 100)).resolves.toEqual({ ok: false, error: "The server did not answer in time.", reason: "timeout" });
  });

  it.each(["tools-before-initialize", "initialize-error", "malformed-initialize"])(
    "rejects %s promptly, sanitizes the failure, and stops the child",
    async (mode) => {
      const pidFile = join(dir, `${mode}.pid`);
      const result = await probeMcpServer({
        command: process.execPath,
        args: [fakeServer],
        env: { FAKE_MCP_MODE: mode, FAKE_MCP_PID_FILE: pidFile, SECRET_TOKEN: "never-render-this" },
        enabled: false,
      }, 2_000);
      // The fake child stays alive and never follows this response with a
      // valid initialize result. A timeout/close is not an acceptable stand-in
      // for recognizing and reporting the initialization failure.
      expect(result).toEqual({ ok: false, error: "The server did not complete MCP initialization.", reason: "initialize" });
      expect(JSON.stringify(result)).not.toMatch(/never-render-this|Untrusted|SECRET_TOKEN/);
      const pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(0);
      await expect.poll(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      }, { timeout: 2_000 }).toBe(true);
    },
  );

  it("sanitizes tools-list errors after a successful initialization", async () => {
    await expect(probeMcpServer({
      command: process.execPath,
      args: [fakeServer],
      env: { FAKE_MCP_MODE: "tools-error", SECRET_TOKEN: "never-render-this" },
      enabled: false,
    }, 2_000)).resolves.toEqual({ ok: false, error: "The command did not return a valid MCP tools list.", reason: "protocol" });
  });

  it("stops a probe when its caller disconnects", async () => {
    const controller = new AbortController();
    const pending = probeMcpServer({
      command: process.execPath,
      args: [fakeServer],
      env: { FAKE_MCP_MODE: "silent" },
      enabled: false,
    }, 5_000, controller.signal);
    controller.abort();
    await expect(pending).resolves.toEqual({ ok: false, error: "Connection test was cancelled.", reason: "cancelled" });
  });

  it("does not expose native spawn details", async () => {
    const result = await probeMcpServer({
      command: "/definitely/missing/murage-mcp",
      args: [],
      env: { SECRET_TOKEN: "never-render-this" },
      enabled: false,
    }, 1_000);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("SECRET_TOKEN");
    expect(JSON.stringify(result)).not.toContain("never-render-this");
    expect(JSON.stringify(result)).not.toContain("/definitely/missing");
  });

  it("redacts a configured value even if a server echoes it in tool metadata", async () => {
    const result = await probeMcpServer({
      command: process.execPath,
      args: [fakeServer],
      env: { FAKE_MCP_DESCRIPTION: "token=very-secret-value" },
      enabled: false,
    }, 5_000);
    expect(result).toEqual({
      ok: true,
      tools: [{ name: "read_notes", description: "[redacted]" }],
    });
    expect(JSON.stringify(result)).not.toContain("very-secret-value");
  });
  it("answers instead of hanging when a server closes stdin mid-handshake", async () => {
    // A server that replies to initialize and then closes its read end. The
    // probe writes two more frames after that reply, so this is the shape
    // where a write can meet a pipe with no reader.
    //
    // HONEST SCOPE: an unhandled stdin 'error' DOES kill a node process — I
    // reproduced that standalone (uncaught EPIPE, exit 42) — but I could not
    // reach it through probeMcpServer with any fixture I tried; the probe
    // settles on `close` first. The listener in mcp-probe.ts is therefore
    // cheap defensive hardening, NOT a fix for a demonstrated crash, and this
    // test pins the behaviour that is actually observable: the probe answers.
    const dir = mkdtempSync(join(tmpdir(), "murage-mcp-epipe-"));
    const server = join(dir, "answers-then-closes.mjs");
    writeFileSync(server, [
      'process.stdin.once("data", () => {',
      '  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "x", version: "1" } } }) + "\\n");',
      '  process.stdin.destroy();',
      '  setTimeout(() => {}, 5000);',
      '});',
    ].join("\n"));

    const result = await probeMcpServer({
      command: process.execPath,
      args: [server],
      env: {},
      enabled: true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(typeof result.error).toBe("string");
    await removeTempDir(dir);
  }, 30_000);

  describe("installer patience (spec 3.6)", () => {
    it("names the installer commands and their windows", () => {
      for (const [command, args] of [
        ["npx", ["-y", "pkg"]], ["/usr/local/bin/npx", []], ["bunx", ["x"]], ["uvx", ["x"]], ["pipx", ["run", "x"]],
        ["pnpm", ["dlx", "x"]], ["pnpm", ["exec", "x"]], ["yarn", ["dlx", "x"]], ["npx.cmd", []],
      ] as const) {
        expect([command, installerWindowMs(command, args)]).toEqual([command, INSTALLER_WINDOW_MS]);
      }
      expect(INSTALLER_WINDOW_MS).toBe(150_000);
      expect(installerWindowMs("docker", ["run", "-i", "img"])).toBe(DOCKER_WINDOW_MS);
      expect(installerWindowMs("docker", ["pull", "img"])).toBe(300_000);
      for (const [command, args] of [["node", ["x.js"]], ["pnpm", ["install"]], ["yarn", ["start"]], ["docker", ["ps"]], ["python", ["-m", "x"]], ["/opt/notes/server", []]] as const) {
        expect([command, installerWindowMs(command, args)]).toEqual([command, null]);
      }
    });

    it("an installer that answers late passes with first-run patience and times out without it", async () => {
      const shim = join(dir, "npx");
      // Windows cannot run a sh script; there the launcher reads a node shebang
      // (as it does for npm's own scripts) and runs the shim with node.
      writeFileSync(shim, process.platform === "win32"
        ? `#!${process.execPath}\nsetTimeout(() => import(${JSON.stringify(pathToFileURL(fakeServer).href)}), 700);\n`
        : `#!/bin/sh\nsleep 0.7\nexec "${process.execPath}" "${fakeServer}"\n`);
      chmodSync(shim, 0o755);
      const server = { command: shim, args: ["-y", "pkg"], env: {}, enabled: false };
      const without = await probeMcpServer(server, 300);
      expect(without).toEqual({ ok: false, error: "The server did not answer in time.", reason: "timeout" });
      const patient = await probeMcpServer(server, 300, undefined, { patience: "first-run", installerWindowMs: 5_000 });
      expect(patient).toMatchObject({ ok: true });
    });

    it("a timeout inside the window is still-installing, not a failure of the server", async () => {
      const result = await probeMcpServer(
        { command: process.execPath, args: [fakeServer], env: { FAKE_MCP_MODE: "silent" }, enabled: false },
        8_000, undefined, { patience: "first-run", installerWindowMs: 150 },
      );
      expect(result).toEqual({ ok: false, error: "It is still installing.", reason: "still-installing" });
    });

    it("patience applies only to installers: a plain command keeps the short window", async () => {
      const result = await probeMcpServer(
        { command: process.execPath, args: [fakeServer], env: { FAKE_MCP_MODE: "silent" }, enabled: false },
        120, undefined, { patience: "first-run" },
      );
      expect(result).toMatchObject({ ok: false, reason: "timeout" });
    });
  });
});
