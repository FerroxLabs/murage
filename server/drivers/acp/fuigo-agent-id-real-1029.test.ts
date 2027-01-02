// The real Fuigo, started in a fresh home: how long until it answers its first request, with the id Murage puts there and without.
// Opt-in: FUIGO_REAL_ENGINE_BINARY, and FUIGO_REAL_ENGINE_REQUIRED=1 turns a missing one into a failure. No network, no sign-in and
// no owner file is used; the numbers go to the output and an id never does.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDirSync } from "../../testing/cleanup.ts";
import { ensureFuigoAgentId } from "./fuigo-agent-id.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const required = process.env.FUIGO_REAL_ENGINE_REQUIRED === "1";
const windows = process.platform === "win32";
const STARTS = 10;
let root = "", count = 0;
beforeAll(() => { root = realpathSync.native(mkdtempSync(join(tmpdir(), "fuigo-id-real-"))); });
afterAll(() => { if (root) removeTempDirSync(root); });

const closed = (child: ChildProcess) => new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once("close", () => resolve()); });
function stop(child: ChildProcess) {
  if (windows) spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true });
  child.kill("SIGKILL");
}

/** One start in a new home; `during` runs beside it, from the start until the answer. */
async function start(withId: boolean, during?: (pid: number) => { stop(): Promise<void> }): Promise<{ ms: number; kept: boolean }> {
  const user = join(root, `home-${++count}`), home = join(user, ".fuigo"), file = join(home, "agent_id");
  mkdirSync(home, { recursive: true });
  if (withId) ensureFuigoAgentId(home);
  const before = withId ? readFileSync(file, "utf8") : undefined;
  const names = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "ProgramData", "ProgramFiles", "PSModulePath"];
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(names.flatMap(name => process.env[name] ? [[name, process.env[name]]] : [])),
    HOME: user, USERPROFILE: user, APPDATA: join(user, "appdata"), LOCALAPPDATA: join(user, "localappdata"), TEMP: user, TMP: user, TMPDIR: user, FUIGO_HOME: home,
    FUIGO_API_KEY: "fixture-only", FUIGO_API_BASE_URL: "http://127.0.0.1:9/v1", FUIGO_MODELS_BASE_URL: "http://127.0.0.1:9/v1", FUIGO_DISABLE_MODEL_REFRESH: "1", FUIGO_TELEMETRY_ENABLED: "false" };
  const began = performance.now();
  const child = spawn(binary, ["--no-memory", "agent", "--no-leader", "stdio"], { cwd: user, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const watch = during?.(child.pid!);
  try {
    const ms = await new Promise<number>((resolve, reject) => {
      let text = "";
      const timer = setTimeout(() => reject(new Error("no answer to initialize in 120 s")), 120_000);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("the engine ended before it answered")));
      child.stdout!.on("data", chunk => {
        text += chunk;
        for (const line of text.split("\n").slice(0, -1)) {
          const message = JSON.parse(line);
          if (message.id === 1 && message.result) { clearTimeout(timer); resolve(performance.now() - began); }
        }
      });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
    });
    return { ms: Math.round(ms), kept: withId && readFileSync(file, "utf8") === before };
  } finally { await watch?.stop(); stop(child); await closed(child); }
}

/** Writes down every PowerShell that is a child of `pid`, from a process of its own. */
function watchPowerShell(pid: number, found: string[]) {
  const script = `while ($true) { Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { $_.Name }; Start-Sleep -Milliseconds 50 }`;
  const watcher = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  watcher.stdout.on("data", chunk => { for (const name of String(chunk).split(/\r?\n/)) if (/^(?:powershell|pwsh)\.exe$/i.test(name.trim())) found.push(name.trim()); });
  return { stop: async () => { await new Promise(resolve => setTimeout(resolve, 3_000)); stop(watcher); await closed(watcher); } };
}
const line = (times: number[]) => { const sorted = [...times].sort((a, b) => a - b); return `median=${Math.round((sorted[4]! + sorted[5]!) / 2)} min=${sorted[0]} max=${sorted.at(-1)} all=${times.join(",")}`; };

it.skipIf(!required)("the real engine is there", () => { expect(binary && existsSync(binary)).toBeTruthy(); });

describe.skipIf(!binary)("the real engine in a fresh home", () => {
  it("answers in every start, and keeps the id it was given", async () => {
    const version = spawnSync(binary, ["--version"], { encoding: "utf8", windowsHide: true }).stdout.trim();
    const given: number[] = [], none: number[] = [];
    for (let n = 0; n < STARTS; n++) {
      const first = await start(n % 2 === 0), second = await start(n % 2 !== 0);
      const [withId, without] = n % 2 === 0 ? [first, second] : [second, first];
      expect(withId.kept).toBe(true);
      given.push(withId.ms); none.push(without.ms);
    }
    console.log(`AGENT-ID ${process.platform} ${version} initialize ms, with the file: ${line(given)}`);
    console.log(`AGENT-ID ${process.platform} ${version} initialize ms, without it: ${line(none)}`);
  }, 2_500_000);

  it.skipIf(!windows)("starts no PowerShell when the id is there", async () => {
    const without: string[] = [], given: string[] = [];
    await start(false, pid => watchPowerShell(pid, without));
    await start(true, pid => watchPowerShell(pid, given));
    console.log(`AGENT-ID PowerShell children seen, without the file: ${without.length}, with it: ${given.length}`);
    expect(without.length, "the watcher sees the engine's own PowerShell").toBeGreaterThan(0);
    expect(given).toEqual([]);
  }, 400_000);
});
