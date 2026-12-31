import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Section (e)+(h) (a) of APP-GRANT-FIXPLAN-r6 (Rule 74c launch clause), structurally: every engine launch and every
// auxiliary engine probe goes through the shared launcher in procs.ts. Under server/ (tests and test support excluded)
// the process launchers of node:child_process are taken only by procs.ts and the allowlist below, each entry with its
// reason; spawnCli and execCli start a new session on posix (detached) and a hidden console on win32 (windowsHide, never
// detached), with stdin a pipe.
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ spawn: [] as unknown[][], execFile: [] as unknown[][] }));
// Setup imports runtime modules before this suite installs its isolated I/O seams.
vi.hoisted(() => vi.resetModules());
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const fakeChild = () => {
    const child = Object.assign(new EventEmitter(), { pid: 0x7fff_fff0, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    return child;
  };
  return {
    ...real,
    spawn: (...args: unknown[]) => { calls.spawn.push(args); return fakeChild(); },
    execFile: (...args: unknown[]) => { calls.execFile.push(args); return fakeChild(); },
  };
});
// This suite changes process.platform after startup; use the Windows inheritance seam explicitly.
vi.mock("../shared/win-hide-child-process.mjs", () => ({ withHideInherit: <T,>(options: T) => options }));
vi.mock("./env-path.ts", async (original) => ({
  ...(await original<typeof import("./env-path.ts")>()),
  resolveCliSpawn: (command: string, args: string[]) => ({ command, args }),
}));

const { execCli, spawnCli, engineExecutableDeps } = await import("./procs.ts");

const server = dirname(fileURLToPath(import.meta.url));

/** Modules that may start a process themselves, and why they are not an engine launch or an engine probe. */
const ALLOWLIST: Record<string, string> = {
  // Reviewed Signal and journal additions; these start no model engine (see evidence/redsp1/README.md).
  "index.ts": "Signal Show folder owner action opens Explorer, open or xdg-open with a folder argument and a five-second deadline (bb56d5a32b), never an engine",
  "channels/signal/process-host.ts": "starts the pinned Signal Java runtime for its bounded JSON-RPC transport (1911eb43c7), never a model engine",
  "channels/signal/runtime-integrity.mjs": "verifies the pinned Signal runtime's platform signatures before Java can start (1911eb43c7), never an engine",
  "native-deny/fix-mutants.mjs": "isolated regression mutation runner for source reader and path placement assertions (8b36fd2b25), not imported by the server and never an engine",
  "browser-daemon-identity.ts": "bounded operating-system process identity probes, never an engine",
  "browser-direct-readiness.ts": "bounded Chrome process and TCP readiness probes, never an engine",
  "browser-open-chrome.ts": "opens the owner Chrome window on an explicit owner request, with stdin ignored and detached",
  "browser-owned-close.ts": "ownership-checked browser native launcher cleanup, never an engine turn",
  "browser-setup-preflight.ts": "bounded host network and AppArmor readiness checks, never an engine",
  "browser-window-chrome.ts": "downloaded browser package verification and extraction tools, never an engine",
  "test-support/restore-path-scan.ts": "test-only Python AST read of local launcher source through a fixed program and stdin; never imported by the server or used to start an engine",
  "cloud-data-ops-lock.ts": "Cloud restore flock probe and lock acquisition with fixed arguments, ignored stdio and a five-second deadline; no engine process",
  "hook-canon.ts": "Windows fsutil read of a hook ancestor reparse point by absolute system path, never an engine",
  "static-ui-setup-page.ts": "bounded Windows tasklist probe of installer presence, never an engine",

  "procs.ts": "the shared launcher itself (spawnCli, execCli) and its taskkill stop route",
  "drivers/cli-mount-shim.ts": "hidden proof process with a stdin pipe and ignored outputs",
  "screen-lock.ts": "read the mount table and lock an inherited file descriptor, no terminal",
  "engine-writers.ts": "macOS open-file writer lookup in a Node child with ignored stdio",
  "memory/open-set-aside.ts": "copy-on-write clone in a Node child to preserve database locks, ignored stdio",
  "job-launcher.ts": "the Windows job launcher procs.ts starts (U24): it starts the engine CLI itself, inside the engine's job, with the stdio pipes it inherited from spawnCli",
  "env-path.ts": "the owner's own login capture (Rule 74a, Murage's process, stdin closed); its Fuigo --version read is an engine probe and starts a session of its own (asserted below)",
  "drivers/process-tree.ts": "non-engine helper: ps and PowerShell process listing",
  "drivers/antigravity-relay.ts": "non-engine helper: lsattr read of a Cloud home folder, stdin closed, no network (the relay hook check)",
  "drivers/process-identity.ts": "non-engine helper: ps start-time read of a known pid",
  "drivers/warm-pool.ts": "non-engine helper: ps and vm_stat memory reads",
  "drivers/claude.ts": "git rev-parse of the session folder with stdin ignored and no network",
  "drivers/codex-hook.ts": "HOOK-LIVENESS warm-up: Murage's own hook runtime as node (ELECTRON_RUN_AS_NODE, `-e \"\"`), stdio ignored, minimal env, hidden window, SIGKILL at the cap; not an engine",
  "drivers/acp/opencode-go.ts": "git of OpenCode's own one-shot scratch folder (U12/U13): GIT_* variables, system and global config cut off, 10 s timeout, hidden window; not an engine",
  "drivers/headless-text-only.ts": "macOS `security find-generic-password` attributes-only lookup (no -w, no -g: it prints no secret and opens no prompt, stdout discarded, 2 s timeout), asking whether the owner's default Keychain item exists; not an engine",
  "drivers/pi-mcp-extension.ts": "runs inside the Pi process and inherits its session",
  "host-button.ts": "a Windows desktop input observer running only the packaged helper",
  "drivers/headless-browser-proxy.ts": "the browser automation engine child the harness drives for its browser tool, not an engine",
  "drivers/phone-proxy.ts": "adb for the phone tool, not an engine",
  "browser-engine.ts": "the browser binary Murage starts for its browser tool, not an engine",
  "browser-extension-panel-avatar.ts": "CHROME-PANEL-AVATAR-1018: forks Murage's own bundled avatar encoder (SPAWNED_PROXIES.panelAvatarEncoder) with stdin ignored and an IPC pipe, a utility process for the Chrome side panel picture, not an engine (handoffs/designs/CHROME-PANEL-AVATAR-1018.md:25, :66)",
  "engine-reply-check.ts": "ENGINE-REPLY-CHECK-1018: Windows-only permission check on an engine answer file: execFileSync of whoami, icacls and powershell.exe with fixed arguments, hidden window and a timeout; no prompt, no model call, not an engine start",
  "windows-token-elevation.ts": "WIN-BACKUP-RT-1018: one spawnSync of whoami.exe /groups by full path under the Windows folder, empty PATH, hidden window, 15 s timeout, to name Run as administrator before the backup helper starts; not an engine (designs/WINRT-R5-DESIGN-1018.md:54-55)",
  "browser-native-relay.ts": "the browser native relay helper and its PowerShell cleanup, not an engine",
  "browser-macos-identity.ts": "codesign verification of a browser binary",
  "browser-sandbox-linux-engine.ts": "pkexec, the system administrator prompt, and tar for Enable browser on a Linux AppImage, not an engine",
  "browser-sandbox.ts": "icacls ACL read and grant on the bundled browser folder, and the Linux Chrome sandbox check (one headless run of the bundled browser)",
  "mcp-bridge.ts": "the owner's MCP servers Murage hosts for its own tools, not an engine",
  "bot-folder.ts": "Windows only, for a folder path over 258 characters: one spawnSync of cmd.exe /d /c exit 0 by full path, stdio ignored, hidden window, 5 s timeout, to learn whether Windows starts a program there; never an engine",
  "checkpoints.ts": "Murage's own checkpoint git repository",
  "engine-fs.ts": "Windows registry read of cloud sync roots",
  "protected-folders.ts": "Windows registry and xdg folder lookups",
  "fuigo-probe-isolation.ts": "sandbox helper setup and cleanup for the Fuigo update check",
  "gepa-worker.ts": "the GEPA Python worker, not an engine",
  "installation-backup-encryption.ts": "backup encryption tool with an empty PATH",
  "installation-encrypted-backup.ts": "backup encryption tool",
  "installation-archive.ts": "archive flush tool with an empty env",
  "backup-restic.ts": "restic for backups",
  "backup-sftp.ts": "ssh and sftp for backups with Murage's own ssh environment",
  "vps-computer.ts": "ssh tunnel to the owner's VPS computer, Murage's own connection",
  // Cloud home (int/1.0.3): engine turns there go through spawnCli and cloudTurnLaunch (the sudo turn launcher, in a session of
  // its own); these are the home's own control processes, never an engine run.
  "cloud-home/b1b-recovery.ts": "the sudo turn launcher's sign-in wipe request (no engine runs), stdio ignored but the request pipe",
  "cloud-home/bot-state.ts": "the sudo turn launcher's bot-state request (no engine runs), fixed PATH",
  "cloud-home/browser-process.ts": "the sudo turn launcher's browser start and cleanup requests for the browser tool, not an engine",
  "cloud-home/cloud-process-hooks.ts": "systemctl show of a turn's scope unit, not an engine",
  "cloud-home/control-state.ts": "the home's clock helper with an empty env and stdin ignored",
  "cloud-home/engine-launch-fixture.ts": "test fixture for the launcher suites that drives the launcher Python, never imported by the server",
  "cloud-home/own-server.ts": "Murage's own commands on the owner's own server, not an engine",
  "cloud-home/supervisor.ts": "the Cloud supervisor starting Murage's own server process",
  "cloud-home/vps-mcp-relay.ts": "the relay to the owner's VPS computer, Murage's own connection",
  "container-computer.ts": "docker for the container computer",
  "tts/system-voices.ts": "system voice listing",
  "drivers/win-process-table.ts": "System32 tasklist.exe read of the Windows process table (no PowerShell)",
  "memory/pip-reaper.ts": "PIP process reaper listing",
  "memory/pip-transport.ts": "macOS defaults read of a managed setting",
  "memory/worker-controller.ts": "fork of Murage's own memory worker",
  "channels/whatsapp/bridge-host.ts": "fork of Murage's own WhatsApp bridge",
  // 1.0.9 Sentinel (GAP-SENTINEL-109): the health checker runs no engine; these are its own scanner and an ACL read.
  "sentinel/supervisor.ts": "the health checker's own scan child (Murage's scanner entry, allowlisted env, stdio ignored, 5 s deadline), not an engine",
  "sentinel/win-acl.ts": "System32 whoami.exe (current user SID) and icacls.exe (read, and owner-only restrict of the health folder and its key) by absolute path, stdin ignored, 2 s timeout, hidden window; not an engine",
  // MAIN RULING INT-CONFLICT-DEFAULT c819e39819 2ab73f35bd: exact integrated non-engine helpers and offline verification entry points; engine launchers still require procs.ts.
  "channels/signal/windows-security-runner.ts": "Bounded fixed Windows ACL and security utility calls, hidden with explicit deadlines; no model engine.",
  "decision/verify-block-mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "decision/verify-contract.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "decision/verify-gate.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "decision/verify-mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "decision/verify-red.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "decision-producers/mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "decision-wiring/mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "decision-wiring/review-mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "drivers/claude-no-limits-settings-mutants-1019.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "drivers/claude-s2-protocol-cli.fixture.mjs": "Offline fake native-engine or MCP peer fixture, not a production launch path.",
  "io-child-meter.ts": "Preloaded instrumentation forwards the existing native child spawn options and installs owned I/O receipts; does not construct a bot prompt.",
  "io-proxy-launcher.ts": "Owned Node MCP proxy writer with a private receipt connection and IPC channel; no model engine.",
  "memory/afix-mutation-check.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "memory/field-replay/harness.ts": "Offline fake native-engine or MCP peer fixture, not a production launch path.",
  "memory/field-replay/mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "memory/field-replay/review-mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "memory/mutation-check.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "memory/verify-afix.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "memory/verify-policy.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "memory/verify-start.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "wipe/mutants.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "wipe/preflight.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  "wipe/red/run-red.mjs": "Offline mutation or verification coordinator; starts isolated test commands, never a production bot prompt.",
  // 1.0.26: each file read before its row was added.
  "backup-run.ts": "forks Murage's own bundled backup child (SPAWNED_PROXIES.backupRun: one backup, or one prune of old ones), stdin and stdout ignored, stderr and an IPC pipe; not an engine",
  "channels/boot-id.ts": "macOS only: /usr/sbin/sysctl -n kern.bootsessionuuid by full path, 2 s timeout, to learn whether the machine restarted; not an engine",
  "host/host-launch.ts": "starts Murage's own host process entry (host-main) with stdin and stdout ignored, stderr and an IPC pipe, in a session of its own; loaded only on the HOSTED boot branch, which only a test preload reaches",
  "host/host-main.ts": "the host's step-0 probe: Murage's own exec-gate.mjs around a fixed node -e script, piped stdin, in a session of its own; HOSTED branch only, no engine is started",
  "drivers/remote-mcp-proxy.replay.ts": "test rig that starts the real MCP proxy file as node with a temporary home; imported only by its test, never an engine",
  "memory/session-collector-matrix.ts": "test matrix that starts its own node child on a fixture database, 120 s timeout; imported only by tests, never an engine",
  "decision-wiring/fix-round3-mutants.mjs": "offline mutation coordinator; the one process it starts itself is diff on two files it wrote, never a production bot prompt",
  "decision-wiring/r17-mutants.mjs": "offline mutation coordinator; the one process it starts itself is diff on two files it wrote, never a production bot prompt",
  "wipe-proof/posix/alias-proof.mjs": "offline wipe-guard proof (its own ci.yml job): mount and umount in a private mount namespace, and shells on temporary fixtures; not imported by the server",
  "wipe-proof/process.mjs": "process runner of the offline wipe-guard proof, stdin ignored, with a timeout and an output cap; imported only by the proof's own scripts and tests",
  "wipe-proof/stub-shim.mjs": "contract stub of the offline wipe-guard proof, starts the proof's own client and fixture backend; not imported by the server",
};

/** Files that must reach a process only through spawnCli or execCli (the inventory's raw spawns, moved). */
// MAIN RULING INT-CONFLICT-DEFAULT c819e39819 2ab73f35bd: Signal storage uses its checked security runner; forbid restoring a direct launcher here.
const MOVED = ["drivers/acp/hermes.ts", "engine-env.ts", "fuigo-native-update.ts", "channels/signal/storage.ts"];
const LAUNCHERS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"]);
const MODULE = /^(node:)?child_process$/;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "testing") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sources(path));
    else if (/\.(ts|tsx|mts|mjs)$/.test(name) && !/\.test\.(ts|tsx|mjs)$/.test(name) && !/\.(fixture\.ts|bench\.mjs)$/.test(name)) out.push(path);
  }
  return out;
}

/** Each way a module takes a process launcher from node:child_process: a named value import, a default or namespace
 *  import, or a require or dynamic import of the module. */
function launcherUses(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && MODULE.test(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) found.push(`default import ${clause.name.text}`);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) found.push(`namespace import ${bindings.name.text}`);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const name = (element.propertyName ?? element.name).text;
            if (!element.isTypeOnly && LAUNCHERS.has(name)) found.push(name);
          }
        }
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0]!) && MODULE.test((node.arguments[0] as ts.StringLiteral).text)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) found.push("dynamic import");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("engine processes have no controlling terminal (Rule 74c launch clause)", () => {
  it("takes a process launcher from node:child_process only in procs.ts and the allowlist", () => {
    const strays: string[] = [];
    const seen = new Set<string>();
    for (const file of sources(server)) {
      const uses = launcherUses(file);
      if (uses.length === 0) continue;
      const name = relative(server, file).split("\\").join("/");
      seen.add(name);
      if (name === "engine-writers.ts" || name === "memory/open-set-aside.ts") expect(uses, name).toEqual(["spawnSync"]);
      if (name === "drivers/cli-mount-shim.ts") expect(uses, name).toEqual(["spawn"]);
      if (name === "screen-lock.ts") expect(uses, name).toEqual(["execFileSync", "spawnSync"]);
      if (!(name in ALLOWLIST)) strays.push(`${name}: ${uses.join(", ")}`);
    }
    expect(strays).toEqual([]);
    for (const name of MOVED) expect(seen.has(name), name).toBe(false);
    // every allowlist entry is live and carries its reason
    for (const [name, reason] of Object.entries(ALLOWLIST)) {
      expect(seen.has(name), `${name} is allowlisted but takes no launcher`).toBe(true);
      expect(reason.length).toBeGreaterThan(10);
    }
  });

  it("the moved probes run through the shared launcher", () => {
    const read = (name: string) => readFileSync(join(server, name), "utf8");
    expect(read("drivers/acp/hermes.ts")).toMatch(/spawnCli\(cli, \["-p", profile, "acp"\]/);
    expect(read("drivers/acp/hermes.ts")).toMatch(/quietChildPipes\(child\)/);
    // 1.0.8 E1: the environment probe runs a pinned env script on the absolute shell it checked, still through the launcher
    expect(read("engine-env.ts")).toMatch(/execCli\(executable, \[\.\.\.args, script\], \{ absoluteExecutable: true,/);
    // the Fuigo update check runs the candidate engine: its --version read and its stdio session go through the launcher
    expect(read("fuigo-native-update.ts")).toMatch(/execCliAsync\(command, \[\.\.\.prefix, "--version"\]/);
    expect(read("fuigo-native-update.ts")).toMatch(/spawnCli\(command, \[\.\.\.prefix, "--permission-mode"/);
  });

  it("the Fuigo --version read in the resolver starts a session of its own on posix, a hidden console on win32", () => {
    const text = readFileSync(join(server, "env-path.ts"), "utf8");
    const call = /spawnSync\(absolute, \["--version"\], withHideInherit\(\{([\s\S]*?)\}\)\);/.exec(text);
    expect(call, "the Fuigo --version spawnSync").not.toBeNull();
    expect(call![1]).toMatch(/windowsHide: true/);
    expect(call![1]).toMatch(/\.\.\.\(process\.platform === "win32" \? \{\} : \{ detached: true \}\)/);
    expect(call![1]).toMatch(/stdio: \["pipe", "pipe", "pipe"\]/);
    // it is the only launcher env-path.ts runs besides the owner's login capture
    expect(text.match(/\bspawnSync\(/g)).toHaveLength(1);
  });

  describe("launch options per platform (stubbed spawn and execFile)", () => {
    const realPlatform = process.platform;
    const onPlatform = (platform: NodeJS.Platform) => Object.defineProperty(process, "platform", { value: platform, configurable: true });
    afterEach(() => {
      onPlatform(realPlatform);
      vi.restoreAllMocks();
      calls.spawn.length = 0;
      calls.execFile.length = 0;
    });
    const spawnOptions = () => calls.spawn.at(-1)![2] as Record<string, unknown>;
    // execCli runs on spawn: execFile drops `detached`, so it cannot start a new session
    const execOptions = () => { expect(calls.execFile).toHaveLength(0); return calls.spawn.at(-1)![2] as Record<string, unknown>; };

    for (const platform of ["linux", "darwin"] as const) {
      it(`${platform}: spawnCli starts a new session with stdin a pipe`, () => {
        onPlatform(platform);
        spawnCli("engine", ["--x"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"], env: {} });
        expect(spawnOptions()).toMatchObject({ detached: true, stdio: ["pipe", "pipe", "pipe"] });
      });
      it(`${platform}: spawnCli never hands stdin on, even when asked to inherit or ignore it`, () => {
        onPlatform(platform);
        spawnCli("engine", [], { cwd: fixtureBotFolder(), stdio: ["inherit", "inherit", "ignore"], env: {} });
        expect(spawnOptions()).toMatchObject({ detached: true, stdio: ["pipe", "pipe", "ignore"] });
        spawnCli("engine", [], { cwd: fixtureBotFolder(), stdio: "inherit", env: {} });
        expect(spawnOptions()).toMatchObject({ detached: true, stdio: ["pipe", "pipe", "pipe"] });
        spawnCli("engine", [], { cwd: fixtureBotFolder(), env: {} });
        expect(spawnOptions()).toMatchObject({ detached: true, stdio: ["pipe", "pipe", "pipe"] });
      });
      it(`${platform}: execCli starts a new session with all stdio piped`, () => {
        onPlatform(platform);
        execCli("engine", ["--version"], { timeout: 1000, env: {} }, () => {});
        expect(execOptions()).toMatchObject({ detached: true, stdio: ["pipe", "pipe", "pipe"] });
      });
    }

    it("win32: spawnCli hides its console, all stdio piped, never detached", () => {
      onPlatform("win32");
      vi.spyOn(engineExecutableDeps, "executable").mockReturnValue(true);
      spawnCli("engine", ["--x"], { cwd: fixtureBotFolder(), stdio: ["pipe", "pipe", "pipe"], env: {}, detached: true });
      expect(spawnOptions()).toMatchObject({ windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      expect(spawnOptions().detached).toBeUndefined();
      spawnCli("engine", [], { cwd: fixtureBotFolder(), stdio: ["inherit", "inherit", "inherit"], env: {} });
      expect(spawnOptions()).toMatchObject({ windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      expect(spawnOptions().detached).toBeUndefined();
    });

    it("win32: execCli hides its console and is never detached", () => {
      onPlatform("win32");
      vi.spyOn(engineExecutableDeps, "executable").mockReturnValue(true);
      execCli("engine", ["--version"], { timeout: 1000, env: {} }, () => {});
      expect(execOptions()).toMatchObject({ windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      expect(execOptions().detached).toBeUndefined();
    });
  });
});
