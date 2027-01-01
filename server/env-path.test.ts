// PATH augmentation contract (issues #8, #12): a CLI living in a
// well-known install dir — or an nvm bin dir — must be findable even
// when the process itself started with a bare GUI PATH.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  resolveCliSpawn,
  windowsCommandFile,
  augmentedPath,
  bundledFuigoPath,
  cmdShimTargets,
  installScanDirsForTests,
  powerShellFileShim,
  scriptInsideShimFolder,
  windowsInstallDirsForTests,
  resetPathCache,
  resetPathCacheForTests,
  resolveFuigoCli,
  restrictInstallScanDirsForTests,
  splitCliString,
  captureOwnerEnv,
  invalidateEnvCapture,
  setOwnerEnvStore,
} from "./env-path.ts";
import { resolveCli } from "./procs.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

// Forward real filesystem behavior by default. The Fuigo resource tests below
// restrict only existsSync's view of the machine, without replacing candidate
// lookup or changing the production preference for user-installed engines.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});

const posixIt = it.skipIf(process.platform === "win32");

describe("augmentedPath", () => {
  afterEach(() => {
    delete process.env.MURAGE_EXTRA_PATH;
    resetPathCacheForTests();
  });

  it.each([
    ["omp", ".omp/bin"], ["agy", "Programs/Antigravity/bin"], ["agy-native", "agy/bin"], ["scoop-tool", "scoop/shims"], ["custom-tool", "custom-scoop/shims"],
  ])("Windows refresh finds a newly installed %s", (name, folder) => {
    const home = mkdtempSync(join(tmpdir(), "engine-dirs-"));
    const dir = join(home, folder);
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("LOCALAPPDATA", home);
      vi.stubEnv("SCOOP", join(home, "custom-scoop"));
      vi.stubEnv("PATHEXT", ".exe;.cmd");
      vi.stubEnv("PATH", "");
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
      resetPathCacheForTests();
      expect(windowsCommandFile(name)).toBeNull();
      mkdirSync(dir, { recursive: true });
      const file = join(dir, name + ".exe");
      writeFileSync(file, "");
      resetPathCache();
      expect(windowsCommandFile(name)).toBe(file);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      removeTempDirSync(home);
    }
  });

  it("Windows Scoop launcher resolves only an installed app under its own apps folder", () => {
    const root = mkdtempSync(join(tmpdir(), "engine-shims-"));
    const dir = join(root, "shims");
    const app = join(root, "apps", "example", "current");
    const shim = join(dir, "example.cmd");
    try {
      vi.stubEnv("SCOOP", root);
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
      mkdirSync(dir);
      mkdirSync(app, { recursive: true });
      const wrapper = join(app, "example.cmd");
      writeFileSync(wrapper, '"%~dp0example.exe" %*');
      const outside = join(root, "other.cmd");
      writeFileSync(outside, '"%~dp0other.exe" %*');
      const forward = (path: string) => writeFileSync(shim, '@rem ' + path + '\r\n@"' + path + '"  %*');
      const target = join(app, "example.exe");
      writeFileSync(target, "");
      writeFileSync(join(root, "other.exe"), "");
      forward(outside);
      expect(resolveCliSpawn(shim, [])).toEqual({ command: shim, args: [] });
      const escape = join(root, "apps", "outside", "current");
      mkdirSync(join(root, "apps", "outside"));
      symlinkSync(root, escape, "junction");
      forward(join(escape, "other.cmd"));
      expect(resolveCliSpawn(shim, [])).toEqual({ command: shim, args: [] });
      forward(wrapper);
      expect(resolveCliSpawn(shim, ["--version"])).toEqual({ command: target, args: ["--version"] });
      writeFileSync(shim, '@echo off\r\n"%~dp0..\\other.exe" %*\r\n');
      expect(resolveCliSpawn(shim, [])).toEqual({ command: shim, args: [] });
      writeFileSync(shim, '@echo off\r\n"%~dp0..\\apps\\example\\current\\example.exe" %*\r\n');
      expect(resolveCliSpawn(shim, ["--version"])).toEqual({ command: target, args: ["--version"] });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      removeTempDirSync(root);
    }
  });

  it("keeps the existing PATH entries first", () => {
    resetPathCacheForTests();
    const path = augmentedPath();
    const firstExisting = (process.env.PATH ?? "").split(delimiter).filter(Boolean)[0];
    // MURAGE_EXTRA_PATH is unset here, so the inherited PATH leads
    expect(path.split(delimiter)[0]).toBe(firstExisting);
  });

  it("prepends MURAGE_EXTRA_PATH and dedupes", () => {
    process.env.MURAGE_EXTRA_PATH = ["/tmp/murage-extra", "/tmp/murage-extra"].join(delimiter);
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    expect(parts[0]).toBe("/tmp/murage-extra");
    expect(parts.filter((p) => p === "/tmp/murage-extra")).toHaveLength(1);
  });

  posixIt("includes nvm bin dirs from the home dir, newest node first", () => {
    // setup.ts points homedir at a temp dir, so this is hermetic
    const nvm = join(homedir(), ".nvm", "versions", "node");
    mkdirSync(join(nvm, "v9.0.0", "bin"), { recursive: true });
    mkdirSync(join(nvm, "v24.2.0", "bin"), { recursive: true });
    resetPathCacheForTests();

    const parts = augmentedPath().split(delimiter);
    const v24 = parts.indexOf(join(nvm, "v24.2.0", "bin"));
    const v9 = parts.indexOf(join(nvm, "v9.0.0", "bin"));
    expect(v24).toBeGreaterThan(-1);
    expect(v9).toBeGreaterThan(-1);
    // numeric sort: v24 outranks v9 despite lexicographic order
    expect(v24).toBeLessThan(v9);
  });

  posixIt("includes a user npm prefix at ~/.npm-global/bin", () => {
    const npmGlobal = join(homedir(), ".npm-global", "bin");
    mkdirSync(npmGlobal, { recursive: true });
    resetPathCacheForTests();
    expect(augmentedPath().split(delimiter)).toContain(npmGlobal);
  });

  posixIt("makes a CLI in a known install dir spawnable despite a bare PATH", async () => {
    const bin = join(homedir(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "murage-fake-cli");
    writeFileSync(fake, "#!/bin/sh\necho found-me\n");
    chmodSync(fake, 0o755);
    resetPathCacheForTests();

    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "murage-fake-cli",
        [],
        // bare GUI-style PATH + our augmentation — the augmentation must win
        { windowsHide: true, env: { PATH: augmentedPath() } },
        (err, out) => (err ? reject(err) : resolve(out)),
      );
    });
    expect(stdout.trim()).toBe("found-me");
  });

  posixIt("keeps the last login-shell PATH available during a rescan", async () => {
    // Rule 74a: the one probe is the owner's interactive login capture
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    writeFileSync(shell, `#!/bin/sh\nprintf '%s' "$MURAGE_ENV_MARK"; printf 'PATH=%s\\0HOME=/h\\0' '${rcOnlyBin}'; printf '%s' "$MURAGE_ENV_MARK"\n`);
    chmodSync(shell, 0o755);
    resetPathCacheForTests();
    const owner = await captureOwnerEnv({ shell });
    expect(owner.capture).toBe("session");
    expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin);
    resetPathCache();
    expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin);
  });

  it("skips known dirs that do not exist", () => {
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    // temp home: .volta was never created, so it must not appear
    expect(parts).not.toContain(join(homedir(), ".volta", "bin"));
  });

  it.skipIf(process.platform !== "win32")("finds Antigravity installed after launch", () => {
    const previous = process.env.LOCALAPPDATA;
    const localAppData = mkdtempSync(join(tmpdir(), "murage-localappdata-"));
    try {
      process.env.LOCALAPPDATA = localAppData;
      const agyBin = join(localAppData, "agy", "bin");
      mkdirSync(agyBin, { recursive: true });
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(agyBin);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
      resetPathCacheForTests();
      removeTempDirSync(localAppData);
    }
  });
});

// The install-location scan reaches ABSOLUTE system directories that no
// environment variable can move (/opt/homebrew/bin, /usr/local/bin), so
// emptying PATH and pointing HOME at a temp dir does NOT give a test a
// machine with "nothing installed" — a developer with the engine under test
// installed via Homebrew still gets a hit. restrictInstallScanDirsForTests()
// is the seam that gets a test there. These cases exist so the seam can never
// quietly become the production scan.
describe("kept owner environment", () => {
  const dirs: string[] = [];
  afterEach(() => {
    setOwnerEnvStore(null);
    resetPathCacheForTests();
    for (const d of dirs.splice(0)) removeTempDirSync(d);
  });
  const fakeShell = (dir: string, name: string, body: string) => {
    const shell = join(dir, name);
    writeFileSync(shell, body);
    chmodSync(shell, 0o755);
    return shell;
  };

  posixIt("uses the complete capture when a login job keeps stdout open", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-capture-pipe-"));
    dirs.push(dir);
    const release = join(dir, "release");
    const shell = fakeShell(dir, "login-shell", `#!/bin/sh
( for tick in 1 2 3 4 5 6 7 8; do
    [ ! -f "$MURAGE_TEST_CAPTURE_RELEASE" ] || exit
    sleep 1
  done ) &
printf '%s' "$MURAGE_ENV_MARK"
printf 'PATH=/fixture/bin\\0HOME=/fixture/home\\0'
printf '%s' "$MURAGE_ENV_MARK"
`);
    vi.stubEnv("MURAGE_TEST_CAPTURE_RELEASE", release);
    try {
      const captured = await captureOwnerEnv({ shell });
      expect(captured.capture).toBe("session");
      expect(captured.env.PATH).toBe("/fixture/bin");
    } finally {
      writeFileSync(release, "");
      vi.unstubAllEnvs();
    }
  }, 9_000);

  posixIt("persists the login environment without credentials", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-kept-env-"));
    dirs.push(dir);
    const store = join(dir, "env");
    setOwnerEnvStore(store);
    const shell = fakeShell(dir, "login-shell", `#!/bin/sh\nprintf '%s' "$MURAGE_ENV_MARK"; printf 'PATH=/x/bin\\0HOME=/h\\0LANG=en_US.UTF-8\\0SSH_AUTH_SOCK=/tmp/agent.sock\\0FAKE_API_KEY=sk-fake-1\\0GITHUB_TOKEN=ghp_fake\\0'; printf '%s' "$MURAGE_ENV_MARK"\n`);
    resetPathCacheForTests();
    const owner = await captureOwnerEnv({ shell });
    // the live capture is untouched
    expect(owner.env.FAKE_API_KEY).toBe("sk-fake-1");
    const files = readdirSync(store);
    expect(files).toHaveLength(1);
    const text = readFileSync(join(store, files[0]!), "utf8");
    expect(text).toContain("PATH=/x/bin");
    expect(text).toContain("HOME=/h");
    expect(text).toContain("LANG=en_US.UTF-8");
    expect(text).toContain("SSH_AUTH_SOCK=/tmp/agent.sock");
    expect(text).not.toContain("sk-fake-1");
    expect(text).not.toContain("ghp_fake");
    expect(text).not.toContain("FAKE_API_KEY");
    expect(text).not.toContain("GITHUB_TOKEN");
  });

  // H110 H3 (headless and Docker keep Murage's names in the server environment, named limit H110b): through
  // captureOwnerEnv, which every engine turn calls (engine-env.ts), the owner's shell never gets a Murage name (W5a),
  // a name the owner's own rc files print never lands in the kept copy (W5b), and the fallback carries none (W5c).
  const BANK = "MURAGE_MODEL_PROVIDER_CONNECTIONS";
  const echoShell = `#!/bin/sh\nprintf '%s' "$MURAGE_ENV_MARK"; env -0; printf '%s' "$MURAGE_ENV_MARK"\n`;
  posixIt("W5a the capture shell never receives a Murage name, so the live capture hands none to an engine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-kept-env-"));
    dirs.push(dir);
    setOwnerEnvStore(join(dir, "env"));
    vi.stubEnv(BANK, "fixture-bank-0012");
    try {
      resetPathCacheForTests();
      const owner = await captureOwnerEnv({ shell: fakeShell(dir, "login-shell", echoShell) });
      expect(owner.capture).toBe("session");
      expect(Object.keys(owner.env).includes(BANK)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  posixIt("W5b a Murage name the owner's rc files print never lands in the kept copy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-kept-env-"));
    dirs.push(dir);
    const store = join(dir, "env");
    setOwnerEnvStore(store);
    resetPathCacheForTests();
    await captureOwnerEnv({ shell: fakeShell(dir, "login-shell", `#!/bin/sh\nprintf '%s' "$MURAGE_ENV_MARK"; printf 'PATH=/x/bin\\0HOME=/h\\0${BANK}=fixture-bank-0013\\0'; printf '%s' "$MURAGE_ENV_MARK"\n`) });
    const text = readFileSync(join(store, readdirSync(store)[0]!), "utf8");
    expect(text).toContain("PATH=/x/bin");
    expect(text.includes(BANK) || text.includes("fixture-bank-0013")).toBe(false);
  });

  posixIt("W5c when the capture fails with nothing kept, the fallback carries no Murage name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-kept-env-"));
    dirs.push(dir);
    setOwnerEnvStore(join(dir, "env"));
    vi.stubEnv(BANK, "fixture-bank-0014");
    try {
      resetPathCacheForTests();
      const owner = await captureOwnerEnv({ shell: fakeShell(dir, "failing-shell", "#!/bin/sh\nexit 1\n") });
      expect(owner.capture).toBe("fallback");
      expect(Object.keys(owner.env).includes(BANK)).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  posixIt("an old unfiltered kept file hands back no credentials and is rewritten filtered", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-kept-env-"));
    dirs.push(dir);
    const store = join(dir, "env");
    mkdirSync(store, { recursive: true });
    setOwnerEnvStore(store);
    const shell = fakeShell(dir, "failing-shell", "#!/bin/sh\nexit 1\n");
    const file = join(store, `owner-env.${createHash("sha256").update(shell).digest("hex").slice(0, 16)}`);
    writeFileSync(file, "PATH=/old/bin\0HOME=/h\0FAKE_API_KEY=sk-old\0GITHUB_TOKEN=ghp_old\0", { mode: 0o600 });
    resetPathCacheForTests();
    const owner = await captureOwnerEnv({ shell });
    expect(owner.capture).toBe("kept");
    expect(owner.env.PATH).toBe("/old/bin");
    expect(owner.env.FAKE_API_KEY).toBeUndefined();
    expect(owner.env.GITHUB_TOKEN).toBeUndefined();
    const rewritten = readFileSync(file, "utf8");
    expect(rewritten).toContain("PATH=/old/bin");
    expect(rewritten).not.toContain("sk-old");
    expect(rewritten).not.toContain("ghp_old");
  });
});

// Windows: the GUI launch's own environment IS the owner's registry environment, so every spawn reads it live, as
// 1.0.2 did. A snapshot frozen at the first spawn handed later engines a stale map: a name set after it (a saved key,
// a fixture's dump path) never reached the engine, and a removed one lingered. Stubbed platform, so every OS runs it.
describe("captureOwnerEnv on Windows", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    resetPathCacheForTests();
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    delete process.env.MURAGE_WIN_LIVE_PROBE;
    resetPathCacheForTests();
  });

  it("hands the live process environment on every capture, never a snapshot from the first", async () => {
    delete process.env.MURAGE_WIN_LIVE_PROBE;
    const first = await captureOwnerEnv();
    expect(first.capture).toBe("session");
    expect(first.env.MURAGE_WIN_LIVE_PROBE).toBeUndefined();

    process.env.MURAGE_WIN_LIVE_PROBE = "set-after-the-first-spawn";
    const second = await captureOwnerEnv();
    expect(second.capture).toBe("session");
    expect(second.env.MURAGE_WIN_LIVE_PROBE).toBe("set-after-the-first-spawn");
    expect(second.env.PATH).toBe(augmentedPath());

    delete process.env.MURAGE_WIN_LIVE_PROBE;
    expect((await captureOwnerEnv()).env.MURAGE_WIN_LIVE_PROBE).toBeUndefined();
  });
});

describe("install-location scan seam", () => {
  afterEach(() => {
    restrictInstallScanDirsForTests(null);
    vi.unstubAllEnvs();
    resetPathCacheForTests();
  });

  posixIt("scans the hardcoded system directories, and the whole known list, when unrestricted", () => {
    restrictInstallScanDirsForTests(null);
    const dirs = installScanDirsForTests();
    // The two entries HOME cannot move, in brew's own precedence order. If
    // these ever leave the scan, a Finder-launched app stops finding a
    // brew-installed CLI again (issues #8, #12).
    expect(dirs).toContain("/opt/homebrew/bin");
    expect(dirs).toContain("/usr/local/bin");
    expect(dirs.indexOf("/opt/homebrew/bin")).toBeLessThan(dirs.indexOf("/usr/local/bin"));
    // ...and the seam replaces the WHOLE list, so "unrestricted" has to keep
    // every home-relative installer target too.
    const home = homedir();
    expect(dirs).toEqual(
      expect.arrayContaining([
        join(home, ".local", "bin"),
        join(home, ".npm-global", "bin"),
        join(home, ".kimi-code", "bin"),
        join(home, ".grok", "bin"),
        join(home, ".fuigo", "bin"),
        join(home, ".opencode", "bin"),
        join(home, ".claude", "local"),
        join(home, ".volta", "bin"),
        join(home, ".bun", "bin"),
        join(home, ".asdf", "shims"),
        join(home, ".deno", "bin"),
        join(home, "bin"),
      ]),
    );
  });

  // Upstream #1824: a CLI installed with mise lives behind its shims, which
  // only an activated shell puts on PATH.
  posixIt("scans mise's shims, where mise keeps its data", () => {
    restrictInstallScanDirsForTests(null);
    vi.stubEnv("MISE_DATA_DIR", "");
    vi.stubEnv("XDG_DATA_HOME", "");
    expect(installScanDirsForTests()).toContain(join(homedir(), ".local", "share", "mise", "shims"));
    vi.stubEnv("XDG_DATA_HOME", "/xdg/data");
    expect(installScanDirsForTests()).toContain(join("/xdg/data", "mise", "shims"));
    vi.stubEnv("MISE_DATA_DIR", "/opt/mise");
    const dirs = installScanDirsForTests();
    expect(dirs).toContain(join("/opt/mise", "shims"));
    expect(dirs).not.toContain(join("/xdg/data", "mise", "shims"));
    // a relative setting is not a place; the default stands
    vi.stubEnv("MISE_DATA_DIR", "relative/mise");
    vi.stubEnv("XDG_DATA_HOME", "relative/xdg");
    expect(installScanDirsForTests()).toContain(join(homedir(), ".local", "share", "mise", "shims"));
    expect(installScanDirsForTests().filter((dir) => dir.includes("relative"))).toEqual([]);
  });

  posixIt("finds a CLI behind mise's shims from a bare GUI PATH", () => {
    const shims = join(homedir(), ".local", "share", "mise", "shims");
    mkdirSync(shims, { recursive: true });
    vi.stubEnv("MISE_DATA_DIR", "");
    vi.stubEnv("XDG_DATA_HOME", "");
    vi.stubEnv("PATH", "/usr/bin:/bin");
    restrictInstallScanDirsForTests(null);
    expect(augmentedPath().split(delimiter)).toContain(shims);
  });

  it.skipIf(process.platform !== "win32")("scans the Windows install locations when unrestricted", () => {
    restrictInstallScanDirsForTests(null);
    const home = homedir();
    const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
    expect(installScanDirsForTests()).toEqual(
      expect.arrayContaining([join(appData, "npm"), join(home, ".fuigo", "bin"), join(home, ".local", "bin")]),
    );
  });

  posixIt("takes the unmovable system directories out of the scan when restricted", () => {
    const only = join(homedir(), "seam-only-bin");
    mkdirSync(only, { recursive: true });
    // A bare GUI-style PATH, so anything left below comes from the scan.
    vi.stubEnv("PATH", only);
    restrictInstallScanDirsForTests([only]);

    expect(installScanDirsForTests()).toEqual([only]);
    const parts = augmentedPath().split(delimiter);
    expect(parts).toContain(only);
    expect(parts).not.toContain("/opt/homebrew/bin");
    expect(parts).not.toContain("/usr/local/bin");
    expect(parts).not.toContain(join(homedir(), ".fuigo", "bin"));
  });

  posixIt("survives a mid-test PATH cache reset — a rescan must not put the machine back", () => {
    // resetPathCache*() drops the memoized PATH, and tests call it after
    // every env change. If it also cleared the restriction, /opt/homebrew/bin
    // would silently return and the precondition would evaporate mid-test.
    vi.stubEnv("PATH", "/nonexistent-empty-bin");
    restrictInstallScanDirsForTests([]);
    resetPathCacheForTests();
    resetPathCache();
    expect(installScanDirsForTests()).toEqual([]);
    expect(augmentedPath().split(delimiter)).not.toContain("/usr/local/bin");
  });

  posixIt("restores the real machine when handed null", () => {
    restrictInstallScanDirsForTests([]);
    expect(installScanDirsForTests()).toEqual([]);
    restrictInstallScanDirsForTests(null);
    expect(installScanDirsForTests()).toContain("/usr/local/bin");
  });
});

// Windows CLI resolution — spawn(cli) alone finds nothing on Windows (no
// PATHEXT in libuv, no #!, and a .cmd throws outright since Node's
// CVE-2024-27980 fix). Fixtures are the two real npm shim shapes.
const winOnly = describe.skipIf(process.platform !== "win32");

// the exact bytes npm writes for a CLI whose bin is a native binary
const EXE_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\pkg\\bin\\ombfake.exe"   %*
`;

// ...and for one whose bin is a node script (the "_prog" dance)
const JS_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\ombfake.js" %*
`;

// ...and npm's own npm.cmd / npx.cmd, the exact text npm 10/11 ships (checked
// against npm 11.19.0) and Node's Windows installer puts beside node.exe with
// CRLF endings: the entry sits in a variable, next to a helper script.
const npmLauncher = (name: "npm" | "npx", eol = "\r\n") => {
  const upper = name.toUpperCase();
  return `:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"
SET "${upper}_CLI_JS=%~dp0\\node_modules\\npm\\bin\\${name}-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_${upper}_CLI_JS=%%F\\node_modules\\npm\\bin\\${name}-cli.js"
)
IF EXIST "%NPM_PREFIX_${upper}_CLI_JS%" (
  SET "${upper}_CLI_JS=%NPM_PREFIX_${upper}_CLI_JS%"
)

"%NODE_EXE%" "%${upper}_CLI_JS%" %*
`.replaceAll("\n", eol);
};

describe("cmdShimTargets", () => {
  it.each([
    ["npx", "\r\n"],
    ["npx", "\n"],
    ["npm", "\r\n"],
    ["npm", "\n"],
  ] as const)("puts npm's own %s.cmd entry first, never its prefix helper (eol %j)", (name, eol) => {
    const targets = cmdShimTargets(npmLauncher(name, eol), `C:\\Program Files\\nodejs\\${name}.cmd`);
    expect(targets[0]).toBe(`node_modules\\npm\\bin\\${name}-cli.js`);
    expect(targets).not.toContain("node_modules\\npm\\bin\\npm-prefix.js");
    expect(cmdShimTargets(npmLauncher(name, eol), `${name.toUpperCase()}.CMD`)[0]).toBe(targets[0]);
  });

  it("binds the entry variable to the shim's own name", () => {
    // an npx launcher that also names npm's CLI must still start npx
    const both = npmLauncher("npx").replace(
      'SET "NPX_CLI_JS=',
      'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\nSET "NPX_CLI_JS=',
    );
    expect(cmdShimTargets(both, "npx.cmd")[0]).toBe("node_modules\\npm\\bin\\npx-cli.js");
    expect(cmdShimTargets(both, "npm.cmd")[0]).toBe("node_modules\\npm\\bin\\npm-cli.js");
    // a custom launcher that happens to carry the assignment is not steered by it
    expect(cmdShimTargets(npmLauncher("npx"), "my-tool.cmd")).toEqual([]);
    expect(cmdShimTargets(npmLauncher("npm"), "npx.cmd")).toEqual([]);
  });

  it("ignores a malformed entry assignment", () => {
    for (const line of [
      'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js',
      "SET NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js",
      'SET "NPX_CLI_JS=C:\\elsewhere\\npx-cli.js"',
      'REM SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"',
    ]) {
      expect(cmdShimTargets(`@ECHO OFF\r\n${line}\r\n"%NODE_EXE%" "%NPX_CLI_JS%" %*\r\n`, "npx.cmd")).toEqual([]);
    }
  });

  it("keeps reading package shims by their quoted %dp0% targets", () => {
    expect(cmdShimTargets(EXE_SHIM, "ombfake.cmd")).toEqual(["node_modules\\pkg\\bin\\ombfake.exe"]);
    expect(cmdShimTargets(JS_SHIM, "ombfake.cmd")).toEqual(["node.exe", "node_modules\\pkg\\bin\\ombfake.js"]);
    expect(cmdShimTargets(JS_SHIM, "npx.cmd")).toEqual(["node.exe", "node_modules\\pkg\\bin\\ombfake.js"]);
  });
});

describe("resolveCli", () => {
  it.skipIf(process.platform === "win32")("is identity off Windows — the kernel already resolves PATH and #!", () => {
    expect(resolveCli("claude", ["-p", "hi"])).toEqual({ command: "claude", args: ["-p", "hi"] });
  });
});

winOnly("resolveCli (Windows)", () => {
  let dir: string;
  const onPath = () => {
    process.env.MURAGE_EXTRA_PATH = dir;
    resetPathCacheForTests();
  };
  const shimWith = (name: string, body: string, target: string, targetBody: string) => {
    writeFileSync(join(dir, name), body);
    mkdirSync(join(dir, "node_modules", "pkg", "bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "bin", target), targetBody);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "murage-shim-"));
  });
  afterEach(async () => {
    delete process.env.MURAGE_EXTRA_PATH;
    resetPathCacheForTests();
    // These tests spawn the shims out of this directory; a just-exited one can
    // still be holding it for a beat after the call returns.
    await removeTempDir(dir);
  });

  it("parses an npm .cmd shim down to the .exe it wraps", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    onPath();
    expect(resolveCli("ombfake", ["-p", "hi"])).toEqual({
      command: join(dir, "node_modules", "pkg", "bin", "ombfake.exe"),
      args: ["-p", "hi"],
    });
  });

  it("parses an npm .cmd shim down to `node <cli.js>`, never the shim's own node.exe", async () => {
    shimWith("ombfake.cmd", JS_SHIM, "ombfake.js", "console.log('js target ' + process.argv.slice(2).join(','));\n");
    onPath();
    const r = resolveCli("ombfake", ["-p", "hi"]);
    expect(r.args).toEqual([join(dir, "node_modules", "pkg", "bin", "ombfake.js"), "-p", "hi"]);
    expect(r.command.toLowerCase()).toMatch(/node\.exe$/);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, { windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("js target -p,hi");
  });

  it.each(["npm", "npx"] as const)("parses npm's own %s.cmd down to `node <cli.js>`, argv intact", async (name) => {
    // npm's launchers live wherever Node was installed: spaces and non-ASCII included
    const home = join(dir, "Program Files", "nodejs ü");
    const bin = join(home, "node_modules", "npm", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(home, `${name}.cmd`), npmLauncher(name));
    writeFileSync(join(bin, "npm-prefix.js"), "console.log('prefix helper');\n");
    writeFileSync(join(bin, `${name}-cli.js`), "console.log(JSON.stringify(process.argv.slice(2)));\n");
    process.env.MURAGE_EXTRA_PATH = home;
    resetPathCacheForTests();
    const args = ["-y", "mcp-remote", "a b", "%PATH%", "x&y|z", "q^r", "<in>out", 'say "hi"'];
    const r = resolveCli(name, args);
    expect(r.args).toEqual([join(bin, `${name}-cli.js`), ...args]);
    expect(r.command.toLowerCase()).toMatch(/node\.exe$/);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, { windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(JSON.parse(stdout)).toEqual(args);
  });

  it("hands npm's launcher back unresolved when its CLI entry is missing", () => {
    const shim = join(dir, "npx.cmd");
    writeFileSync(shim, npmLauncher("npx"));
    onPath();
    const resolved = resolveCli("npx", ["-y", "x"]);
    expect(resolved.command.toLowerCase()).toBe(shim.toLowerCase());
    expect(resolved.args).toEqual(["-y", "x"]);
  });

  it("prefers the PATHEXT hit over the extensionless sibling npm installs beside it", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    writeFileSync(join(dir, "ombfake"), "#!/bin/sh\n# the POSIX shim — unrunnable here\n");
    onPath();
    expect(resolveCli("ombfake", []).command).toBe(join(dir, "node_modules", "pkg", "bin", "ombfake.exe"));
  });

  it("runs a #!node script through node — Windows has no shebang support", async () => {
    const script = join(dir, "ombfake-cli.ts");
    writeFileSync(script, "#!/usr/bin/env node\nconsole.log('shebang ' + process.argv.slice(2).join(','));\n");
    const r = resolveCli(script, ["a", "b"]);
    expect(r.command.toLowerCase()).toMatch(/node(\.exe)?$/);
    expect(r.args).toEqual([script, "a", "b"]);

    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, { windowsHide: true }, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("shebang a,b");
  });

  it("never crosses the no-shell boundary for an unparseable shim", () => {
    const shim = join(dir, "ombfake.cmd");
    writeFileSync(shim, "@ECHO OFF\ncustom-launcher %*\n");
    onPath();
    const payload = JSON.stringify({
      mcpServers: {
        muragebox: {
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: ["a b", "%PATH%", "x&y|z", "q^r", "<in>out"],
          env: { TOK: 'he said "hi"' },
        },
      },
    });
    const resolved = resolveCli("ombfake", ["--mcp-config", payload]);
    expect(resolved.command.toLowerCase()).toBe(shim.toLowerCase());
    expect(resolved.args).toEqual(["--mcp-config", payload]);
  });

  it("hands an unknown CLI back untouched so spawn reports its own ENOENT", () => {
    onPath();
    expect(resolveCli("definitely-not-installed", ["-p"])).toEqual({
      command: "definitely-not-installed",
      args: ["-p"],
    });
  });
});

describe("splitCliString", () => {
  it("splits wrapper command + fixed args, honoring quotes", () => {
    expect(splitCliString("/usr/local/bin/ag claude agp")).toEqual(["/usr/local/bin/ag", "claude", "agp"]);
    expect(splitCliString('"/opt/my tools/cli" --flag with space')).toEqual(["/opt/my tools/cli", "--flag", "with", "space"]);
    expect(splitCliString("claude")).toEqual(["claude"]);
    expect(splitCliString("  ")).toEqual([]);
  });

  it("strips quotes from a lone quoted path — the spaced-path case", () => {
    // a user quoting a path with spaces pastes ONE token; the quotes must
    // not survive into the spawn, or every turn dies ENOENT on a filename
    // that literally contains quote characters
    expect(splitCliString('"/opt/my tools/claude"')).toEqual(["/opt/my tools/claude"]);
  });
});

describe("resolveCli with wrapper commands", () => {
  posixIt("puts wrapper subcommands BEFORE invocation args", () => {
    const resolved = resolveCli("/usr/local/bin/ag claude agp", ["--help"]);
    expect(resolved.command).toBe("/usr/local/bin/ag");
    expect(resolved.args).toEqual(["claude", "agp", "--help"]);
  });

  posixIt("strips quotes from a single-token quoted path", () => {
    expect(resolveCli('"/opt/my tools/claude"', ["--help"])).toEqual({
      command: "/opt/my tools/claude",
      args: ["--help"],
    });
  });

  posixIt("keeps an EXISTING unquoted spaced path whole — what the candidates list emits", () => {
    const bin = join(homedir(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    // simulate "/Applications/My Tools/claude": a real file at a spaced path
    const spacedDir = join(bin, "murage space dir");
    mkdirSync(spacedDir, { recursive: true });
    const spaced = join(spacedDir, "myclaude");
    writeFileSync(spaced, "#!/bin/sh\n");
    expect(resolveCli(spaced, ["--version"])).toEqual({
      command: spaced,
      args: ["--version"],
    });
    // a NONEXISTENT spaced string still splits (wrapper interpretation)
    expect(resolveCli(join(spacedDir, "nope two words"), ["--version"])).toEqual({
      command: join(bin, "murage"),
      args: ["space", "dir/nope", "two", "words", "--version"],
    });
  });
});

// The bundled Fuigo engine. The whole point of shipping it is that a machine
// with no Node, npm or npx still has a working engine — so a missing or
// unrunnable bundle has to be a named error, never a quiet "no engine here".
describe("resolveFuigoCli", () => {
  let bundleDirectory: string;
  let realExistsSync: typeof existsSync;

  beforeEach(async () => {
    bundleDirectory = mkdtempSync(join(tmpdir(), "murage-fuigo-"));
    realExistsSync = (await vi.importActual<typeof import("node:fs")>("node:fs")).existsSync;
    // The temporary home does not isolate inherited PATH or fixed locations
    // such as /usr/local/bin. A developer's installed Fuigo correctly wins in
    // production, but must not satisfy a fixture's "no installed engine" case.
    // Keep real checks for every fixture file, including bundle permissions.
    const roots = [homedir(), bundleDirectory];
    vi.mocked(existsSync).mockImplementation((path) =>
      typeof path === "string" && roots.some((root) => path === root || path.startsWith(root + sep))
        ? realExistsSync(path)
        : false,
    );
    resetPathCacheForTests();
  });

  afterEach(() => {
    vi.mocked(existsSync).mockImplementation(realExistsSync);
    vi.unstubAllEnvs();
    delete process.env.MURAGE_FUIGO_DIR;
    delete process.env.MURAGE_EXTRA_PATH;
    removeTempDirSync(bundleDirectory);
    // setup.ts points homedir at a temp dir shared by this file, so a
    // user-installed fuigo left behind would make every later case find one.
    removeTempDirSync(join(homedir(), ".fuigo"));
    resetPathCacheForTests();
  });

  function bundle(mode = 0o755): string {
    const binary = join(bundleDirectory, process.platform === "win32" ? "fuigo.exe" : "fuigo");
    writeFileSync(binary, "#!/bin/sh\necho fuigo 1.0.1\n");
    chmodSync(binary, mode);
    return binary;
  }

  it("points at the executable inside the packaged resource directory", () => {
    expect(bundledFuigoPath({ MURAGE_FUIGO_DIR: "/R/fuigo" }, "darwin")).toBe(join("/R/fuigo", "fuigo"));
    expect(bundledFuigoPath({ MURAGE_FUIGO_DIR: "/R/fuigo" }, "win32")).toBe(join("/R/fuigo", "fuigo.exe"));
    // Not "empty" — simply undeclared, which resolveFuigoCli turns into an error.
    expect(bundledFuigoPath({}, "darwin")).toBeNull();
    expect(bundledFuigoPath({ MURAGE_FUIGO_DIR: "  " }, "darwin")).toBeNull();
  });

  posixIt("falls back to the bundled engine when the user has no fuigo of their own", () => {
    const binary = bundle();
    process.env.MURAGE_FUIGO_DIR = bundleDirectory;
    resetPathCacheForTests();
    expect(resolveFuigoCli()).toEqual({ command: binary, source: "bundled" });
  });

  posixIt("passes the desktop account to both Fuigo version probes", () => {
    vi.stubEnv("USER", "Ü fixture");
    vi.stubEnv("LOGNAME", "session");
    const binary = bundle(), own = pathBinary("1.0.22");
    process.env.MURAGE_FUIGO_DIR = bundleDirectory;
    for (const file of [binary, own]) writeFileSync(file, '#!/bin/sh\ntest "$USER" = "Ü fixture" && test "$LOGNAME" = session && echo yes > "$0.owner"\necho fuigo 1.0.22\n');
    resolveFuigoCli();
    expect([own, binary].map(file => realExistsSync(file + ".owner"))).toEqual([true, true]);
  });

  posixIt("lets a fuigo the user installed themselves win over the bundled copy", () => {
    bundle();
    process.env.MURAGE_FUIGO_DIR = bundleDirectory;
    // ~/.fuigo/bin is where the npm postinstall puts a user's own engine, and
    // augmentedPath() scans it even under a bare GUI PATH.
    const installed = join(homedir(), ".fuigo", "bin");
    mkdirSync(installed, { recursive: true });
    const own = join(installed, "fuigo");
    writeFileSync(own, "#!/bin/sh\necho fuigo 9.9.9\n");
    chmodSync(own, 0o755);
    resetPathCacheForTests();

    expect(resolveFuigoCli()).toEqual({ command: own, source: "path" });
  });

  it("prefers an inherited PATH install over a known-directory install without a bundle", () => {
    const executable = process.platform === "win32" ? "fuigo.exe" : "fuigo";
    const pathDirectory = join(bundleDirectory, "user-path-bin");
    const knownDirectory = join(homedir(), ".fuigo", "bin");
    for (const directory of [pathDirectory, knownDirectory]) {
      mkdirSync(directory, { recursive: true });
      const binary = join(directory, executable);
      writeFileSync(binary, "#!/bin/sh\necho fuigo 1.0.22\n");
      chmodSync(binary, 0o755);
    }
    vi.stubEnv("PATH", pathDirectory);
    resetPathCacheForTests();
    expect(resolveFuigoCli()).toEqual({ command: join(pathDirectory, executable), source: "path" });
  });

  posixIt.each([
    ["1.0.22", "path", undefined],
    ["1.0.21", "path", undefined],
    ["1.0.9", "bundled", "path-older-than-bundled"],
    ["unknown", "bundled", "path-version-unreadable"],
  ])("compares PATH version %s with the bundle", (version, source, reason) => {
    const binary = bundle();
    writeFileSync(binary, "#!/bin/sh\necho fuigo 1.0.21\n");
    const own = pathBinary(version);
    process.env.MURAGE_FUIGO_DIR = bundleDirectory;
    expect(resolveFuigoCli()).toEqual({ command: source === "path" ? own : binary, source, ...(reason ? { reason } : {}) });
  });

  function pathBinary(version: string): string {
    const directory = join(bundleDirectory, "path-bin");
    mkdirSync(directory, { recursive: true });
    const binary = join(directory, "fuigo");
    writeFileSync(binary, `#!/bin/sh\necho probe >> "$0.calls"\necho fuigo ${version}\n`);
    chmodSync(binary, 0o755);
    vi.stubEnv("PATH", directory);
    resetPathCacheForTests();
    return binary;
  }

  posixIt.each(["absent", "missing", "not-executable"])("keeps PATH with a %s bundle", (state) => {
    const own = pathBinary("unknown");
    if (state !== "absent") process.env.MURAGE_FUIGO_DIR = bundleDirectory;
    if (state === "not-executable") bundle(0o644);
    expect(resolveFuigoCli()).toEqual({ command: own, source: "path" });
    expect(realExistsSync(`${own}.calls`)).toBe(false);
  });

  posixIt("caches both probes and invalidates changed binary metadata", () => {
    const binary = bundle();
    writeFileSync(binary, '#!/bin/sh\necho probe >> "$0.calls"\necho fuigo 1.0.21\n');
    const own = pathBinary("1.0.22");
    process.env.MURAGE_FUIGO_DIR = bundleDirectory;
    resolveFuigoCli();
    resolveFuigoCli();
    expect(readFileSync(`${own}.calls`, "utf8")).toBe("probe\n");
    expect(readFileSync(`${binary}.calls`, "utf8")).toBe("probe\n");
    const modified = new Date(Date.now() + 2000);
    utimesSync(own, modified, modified);
    resolveFuigoCli();
    expect(readFileSync(`${own}.calls`, "utf8")).toBe("probe\nprobe\n");
    expect(readFileSync(`${binary}.calls`, "utf8")).toBe("probe\n");
    writeFileSync(own, readFileSync(own, "utf8") + "# changed size\n");
    utimesSync(own, modified, modified);
    resolveFuigoCli();
    expect(readFileSync(`${own}.calls`, "utf8")).toBe("probe\nprobe\nprobe\n");
  });

  it("names the missing declaration rather than silently reporting no engine", () => {
    delete process.env.MURAGE_FUIGO_DIR;
    process.env.MURAGE_EXTRA_PATH = bundleDirectory; // deliberately empty
    resetPathCacheForTests();
    expect(() => resolveFuigoCli()).toThrow(/MURAGE_FUIGO_DIR is not set/);
  });

  it("names the missing file when the resource directory was declared but never shipped", () => {
    process.env.MURAGE_FUIGO_DIR = join(bundleDirectory, "absent");
    resetPathCacheForTests();
    expect(() => resolveFuigoCli()).toThrow(/bundled engine is missing at/);
  });

  posixIt("names a lost executable bit instead of spawning something that cannot run", () => {
    bundle(0o644);
    process.env.MURAGE_FUIGO_DIR = bundleDirectory;
    resetPathCacheForTests();
    expect(() => resolveFuigoCli()).toThrow(/is not executable/);
  });
});

describe("Windows install locations (item 167)", () => {
  it("scans the kimi-code installer directory", () => {
    expect(windowsInstallDirsForTests()).toContain(join(homedir(), ".kimi-code", "bin"));
  });
});

// LEASE-REAP-RELAUNCH-107 F1: the login capture never joins Murage's terminal job. It runs in a session of its own (no
// controlling terminal, so a forced -i shell cannot take the terminal or SIGTTIN-stop Murage's group), and a hung profile
// is SIGKILLed as a whole group at CAPTURE_MS without waiting for its pipes. Only processes these tests spawn are signalled.
describe("login capture runs detached and its group dies on timeout (F1)", () => {
  const dirs: string[] = [];
  const spawned: number[] = [];
  const gone = (pid: number): boolean => {
    try { process.kill(pid, 0); } catch { return true; }
    try { return /\)\s+[ZX]\s/.test(readFileSync(`/proc/${pid}/stat`, "latin1")); } catch { return false; }
  };
  const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 50)); }
    return ok();
  };
  const readPids = (file: string): number[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split(/\s+/).map(Number).filter((n) => n > 0) : []);
  beforeEach(() => setOwnerEnvStore(null));
  afterEach(() => {
    invalidateEnvCapture("test cleanup");
    resetPathCacheForTests();
    for (const pid of spawned.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    for (const d of dirs.splice(0)) removeTempDirSync(d);
  });
  // A profile that ignores SIGTERM like interactive bash, starts a grandchild in its group, and never finishes.
  const hangingShell = (dir: string, name: string): { shell: string; pids: string } => {
    const shell = join(dir, name);
    const pids = join(dir, `${name}.pids`);
    writeFileSync(shell, `#!/bin/sh\ntrap '' TERM HUP\nsleep 120 &\necho "$$ $!" > '${pids}'\nsleep 120\n`);
    chmodSync(shell, 0o755);
    return { shell, pids };
  };

  posixIt("a hung profile resolves as too slow within CAPTURE_MS and its whole group, grandchild included, is killed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-capture-hang-"));
    dirs.push(dir);
    const { shell, pids } = hangingShell(dir, "hang-shell");
    resetPathCacheForTests();
    const started = Date.now();
    const owner = await captureOwnerEnv({ shell });
    const took = Date.now() - started;
    expect(owner.capture).toBe("fallback");
    expect(owner.cause).toBe("it took too long");
    expect(took).toBeLessThan(5_000 + 2_000);
    const [leader, grandchild] = readPids(pids);
    expect(leader).toBeGreaterThan(0);
    expect(grandchild).toBeGreaterThan(0);
    spawned.push(leader!, grandchild!);
    expect(await until(() => gone(leader!) && gone(grandchild!), 3_000)).toBe(true);
  }, 20_000);

  posixIt("the capture shell leads its own session and group, apart from Murage's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-capture-sid-"));
    dirs.push(dir);
    const out = join(dir, "ids");
    const shell = join(dir, "id-shell");
    // pid, process group and session of the shell itself (ps is POSIX; sid via -o sid on Linux, sess elsewhere)
    writeFileSync(shell, `#!/bin/sh\n(ps -o pid=,pgid=,sid= -p $$ 2>/dev/null || ps -o pid=,pgid=,sess= -p $$) > '${out}'\nprintf '%s' "$MURAGE_ENV_MARK"; printf 'PATH=/x/bin\\0HOME=/h\\0'; printf '%s' "$MURAGE_ENV_MARK"\n`);
    chmodSync(shell, 0o755);
    resetPathCacheForTests();
    const owner = await captureOwnerEnv({ shell });
    expect(owner.capture).toBe("session");
    const [pid, pgid, sid] = readFileSync(out, "utf8").trim().split(/\s+/).map(Number);
    expect(pgid).toBe(pid);
    expect(pgid).not.toBe(process.pid);
    if (process.platform === "linux") {
      expect(sid).toBe(pid);
      const mine = readFileSync("/proc/self/stat", "latin1");
      const mySid = Number(mine.slice(mine.lastIndexOf(")") + 1).trim().split(/\s+/)[3]);
      expect(sid).not.toBe(mySid);
    }
  }, 20_000);

  posixIt("two overlapping captures each kill only their own group, never the caller's group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-capture-two-"));
    dirs.push(dir);
    // a sentinel in THIS process's group: a group kill aimed at Murage would take it too
    const sentinel = spawn("sleep", ["60"], { windowsHide: true, stdio: "ignore" });
    spawned.push(sentinel.pid!);
    const a = hangingShell(dir, "hang-a");
    const b = hangingShell(dir, "hang-b");
    resetPathCacheForTests();
    const first = captureOwnerEnv({ shell: a.shell });
    await until(() => readPids(a.pids).length === 2, 3_000);
    invalidateEnvCapture("a second capture starts while the first runs");
    const second = captureOwnerEnv({ shell: b.shell });
    const [ownerA, ownerB] = await Promise.all([first, second]);
    expect(ownerA.cause).toBe("it took too long");
    expect(ownerB.cause).toBe("it took too long");
    const all = [...readPids(a.pids), ...readPids(b.pids)];
    expect(all).toHaveLength(4);
    spawned.push(...all);
    expect(await until(() => all.every(gone), 3_000)).toBe(true);
    expect(gone(sentinel.pid!)).toBe(false);
    expect(sentinel.exitCode).toBeNull();
  }, 30_000);

  posixIt("a capture whose leader exited sends no group signal at the timeout (its pid may be reused) and still resolves", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-capture-exited-"));
    dirs.push(dir);
    const pids = join(dir, "pids");
    const shell = join(dir, "exit-shell");
    // the leader exits at once; its background child keeps stdout open, so close never fires
    writeFileSync(shell, `#!/bin/sh\nsleep 120 &\necho "$!" > '${pids}'\nexit 0\n`);
    chmodSync(shell, 0o755);
    resetPathCacheForTests();
    const started = Date.now();
    const owner = await captureOwnerEnv({ shell });
    expect(owner.cause).toBe("it took too long");
    expect(Date.now() - started).toBeLessThan(5_000 + 2_000);
    const [grandchild] = readPids(pids);
    expect(grandchild).toBeGreaterThan(0);
    spawned.push(grandchild!);
    expect(gone(grandchild!)).toBe(false);
  }, 20_000);

  posixIt("augmentedPath answers at once while a capture hangs, and boot's listen chain awaits no capture", async () => {
    const dir = mkdtempSync(join(tmpdir(), "murage-capture-boot-"));
    dirs.push(dir);
    const { shell } = hangingShell(dir, "hang-boot");
    resetPathCacheForTests();
    const pending = captureOwnerEnv({ shell });
    const started = Date.now();
    const path = augmentedPath();
    expect(Date.now() - started).toBeLessThan(500);
    expect(path.length).toBeGreaterThan(0);
    await pending;
    // server/index.ts: the listen chain (after the last top-level statement before it) waits only on the memory health gate
    const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const at = index.indexOf("void releasePreListenHealth()");
    expect(at).toBeGreaterThan(0);
    const chain = index.slice(at, index.indexOf("server.listen(", at));
    expect(chain).not.toMatch(/captureOwnerEnv|handedEngineEnv|ownerEnvAfterDiscovery/);
    expect(index).not.toMatch(/await\s+captureOwnerEnv/);
  }, 20_000);
});

describe("Windows PowerShell -File shims (Cursor's cursor-agent.cmd)", () => {
  const dir = "C:\\Users\\me\\AppData\\Local\\cursor-agent";
  const shim = `${dir}\\cursor-agent.cmd`;
  const ps1 = `${dir}\\cursor-agent.ps1`;
  const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const exists = (p: string) => p.toLowerCase() === ps1.toLowerCase();
  const cursorShim = [
    "@echo off",
    'if exist "%~dp0versions\\promote-staged.cmd" call "%~dp0versions\\promote-staged.cmd"',
    'set "SCRIPT_DIR=%~dp0"',
    '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*',
  ].join("\r\n");
  beforeEach(() => { vi.stubEnv("SystemRoot", "C:\\Windows"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("spawns Windows PowerShell from SystemRoot with the script beside the shim, never a .cmd", () => {
    expect(powerShellFileShim(shim, cursorShim, exists)).toEqual({
      command: powershell,
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1],
      script: ps1,
    });
    // a bare powershell.exe in the shim is still the SystemRoot one, never one found on PATH
    expect(powerShellFileShim(shim, 'powershell.exe -NoProfile -File "%~dp0cursor-agent.ps1" %*', exists)?.command).toBe(powershell);
  });

  it("follows nothing but a sibling script launched with -File", () => {
    const refused = [
      'powershell.exe -File "%~dp0..\\cursor-agent.ps1" %*',
      'powershell.exe -File "C:\\elsewhere\\cursor-agent.ps1" %*',
      'powershell.exe -Command "Write-Output hi" -File "%~dp0cursor-agent.ps1"',
      'powershell.exe /c "Write-Output hi" -File "%~dp0cursor-agent.ps1"',
      'powershell.exe -File "%~dp0cursor-agent.ps1" %* & calc.exe',
      'powershell.exe -File "%~dp0cursor-agent.ps1" %EXTRA%',
      'powershell.exe -ExecutionPolicy %POLICY% -File "%~dp0cursor-agent.ps1" %*',
      'pwsh.exe -File "%~dp0cursor-agent.ps1" %*',
      'C:\\Tools\\powershell.exe -File "%~dp0cursor-agent.ps1" %*',
      // SCRIPT_DIR counts only when the shim sets it to its own folder
      'powershell.exe -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*',
      'powershell.exe -File "%~dp0missing.ps1" %*',
      // PowerShell takes abbreviations and implicit command text: only spelled-out allowlisted switches pass
      'powershell.exe -Com "Write-Output bypassed; #" -File "%~dp0cursor-agent.ps1" %*',
      'powershell.exe -c "Write-Output hi" -File "%~dp0cursor-agent.ps1"',
      'powershell.exe "Write-Output hi" -File "%~dp0cursor-agent.ps1"',
      'powershell.exe -NoP -File "%~dp0cursor-agent.ps1" %*',
      'powershell.exe -ExecutionPolicy "Write-Output hi" -File "%~dp0cursor-agent.ps1" %*',
      'powershell.exe -ExecutionPolicy -File "%~dp0cursor-agent.ps1" %*',
      'powershell.exe /File "%~dp0cursor-agent.ps1" %*',
    ];
    for (const line of refused) expect(powerShellFileShim(shim, line, exists), line).toBeNull();
  });

  it("takes a sibling script only when its real path stays in the shim's folder", () => {
    const base = mkdtempSync(join(tmpdir(), "murage-ps1-shim-"));
    try {
      const shimDir = join(base, "cursor-agent");
      mkdirSync(shimDir);
      writeFileSync(join(shimDir, "cursor-agent.ps1"), "Write-Output ok\r\n");
      writeFileSync(join(base, "outside.ps1"), "Write-Output no\r\n");
      symlinkSync(join(base, "outside.ps1"), join(shimDir, "linked.ps1"));
      expect(scriptInsideShimFolder(join(shimDir, "cursor-agent.ps1"))).toBe(true);
      expect(scriptInsideShimFolder(join(shimDir, "linked.ps1"))).toBe(false);
      expect(scriptInsideShimFolder(join(shimDir, "missing.ps1"))).toBe(false);
    } finally {
      removeTempDirSync(base);
    }
  });

  it("refuses when SystemRoot is not an absolute Windows path", () => {
    vi.stubEnv("SystemRoot", "relative\\Windows");
    expect(powerShellFileShim(shim, cursorShim, exists)).toBeNull();
    vi.stubEnv("SystemRoot", "C:\\Windows\\..\\Users\\Public");
    expect(powerShellFileShim(shim, cursorShim, exists)).toBeNull();
    vi.stubEnv("SystemRoot", "\\\\server\\share\\Windows");
    expect(powerShellFileShim(shim, cursorShim, exists)).toBeNull();
  });
});
