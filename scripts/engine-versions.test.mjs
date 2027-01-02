// The engine version manifest cannot drift from the constants that actually pin each engine.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertFuigoAsksFolderTrust } from "./fuigo-folder-trust-gate.mjs";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("scripts/engine-versions.json", root), "utf8"));

describe("engine version manifest", () => {
  it("lists every bundled engine", () => {
    expect(Object.keys(manifest.engines).sort()).toEqual([
      "age", "agent-browser", "chrome-headless-shell", "cloudflared", "cua-driver", "cua-driver-cloud-box", "cua-driver-container", "cua-driver-desktop", "cua-driver-previous",
      "electron", "electron-builder", "fuigo", "fuigo-qualified", "hermes", "restic",
    ]);
  });
  for (const [name, entry] of Object.entries(manifest.engines)) {
    it(`${name} equals the version its source pins`, () => {
      const match = new RegExp(entry.pattern).exec(readFileSync(new URL(entry.source, root), "utf8"));
      expect(match, `${entry.source} no longer matches ${entry.pattern}`).not.toBeNull();
      expect(entry.version).toBe(match[1]);
    });
  }
});

// The public source copy leaves docs/verification out whole, so that one row has nothing to read there and shows as skipped. Where the
// directory is present, a missing or renamed file still fails.
const PRIVATE_DOCS = "docs/verification";
for (const [file, pattern] of [
  ["docs/verification/windows-child-process.md", /The pin is now Electron\s+(\d+\.\d+\.\d+)/],
  ["scripts/release-gate/README.md", /Electron (\d+\.\d+\.\d+) \(the lockfile pin\)/],
  ["scripts/cloud-idledoor-wake/docker-run.sh", /unpacked Electron (\d+\.\d+\.\d+)/],
  ["server/memory/index-wal.ts", /Electron (\d+\.\d+\.\d+) runs the server/],
]) {
  it.skipIf(file.startsWith(`${PRIVATE_DOCS}/`) && !existsSync(new URL(PRIVATE_DOCS, root)))(`${file} names the pinned Electron`, () => {
    expect(pattern.exec(readFileSync(new URL(file, root), "utf8"))?.[1]).toBe(manifest.engines.electron.version);
  });
}

// The Windows canary compares the installed fuigo.exe with the published file: a bump that forgets the script fails the canary on a good build.
it("the Windows canary script pins the bundled Fuigo", () => {
  const kit = readFileSync(new URL("scripts/release-canary/kit-1026/win-canary-1026.ps1", root), "utf8");
  const sources = readFileSync(new URL("scripts/prepare-fuigo.mjs", root), "utf8");
  const bundled = /"win32-x64": Object\.freeze\(\{[^}]*?binarySha256: "([0-9a-f]{64})"/.exec(sources)?.[1];
  expect(bundled, "prepare-fuigo.mjs names no win32-x64 binarySha256").toBeDefined();
  expect(/^\$FuigoPublishedSha256 = "([0-9a-f]{64})"/m.exec(kit)?.[1]).toBe(bundled);
  expect([...new Set([...kit.matchAll(/published Fuigo (\d+\.\d+\.\d+)/g)].map((m) => m[1]))]).toEqual([manifest.engines.fuigo.version]);
  // Windows PowerShell 5.1 reads a script without a BOM in the ANSI code page: any other character silently changes.
  expect(kit.split("\n").filter((line) => /[^\x00-\x7f]/.test(line))).toEqual([]);
});

// The canary compares the installed fuigo.exe, which Murage signed again, with this sum of the published file without its signature. The same
// steps as Get-StrippedSha256 in the script, on the published file itself: FUIGO_WIN32_X64_FILE names it (opt-in, 200 MB; on a Windows PC the
// real Fuigo a test run is given is that file).
const windowsFuigo = process.env.FUIGO_WIN32_X64_FILE ?? (process.platform === "win32" && process.arch === "x64" ? process.env.FUIGO_REAL_ENGINE_BINARY : undefined);
it.skipIf(!windowsFuigo)("the canary's sum without the signature is the published Fuigo's", () => {
  const kit = readFileSync(new URL("scripts/release-canary/kit-1026/win-canary-1026.ps1", root), "utf8");
  const pinned = (name) => new RegExp(`^\\$${name} = "([0-9a-f]{64})"`, "m").exec(kit)?.[1];
  const file = readFileSync(windowsFuigo), sum = (bytes) => createHash("sha256").update(bytes).digest("hex");
  expect(sum(file), "this is the published file").toBe(pinned("FuigoPublishedSha256"));
  const header = file.readInt32LE(0x3c) + 24, certificates = header + (file.readUInt16LE(header) === 0x20b ? 112 : 96) + 4 * 8;
  const signedAt = file.readUInt32LE(certificates);
  expect(signedAt + file.readUInt32LE(certificates + 4), "the signature is the end of the file").toBe(file.length);
  file.fill(0, header + 64, header + 68).fill(0, certificates, certificates + 8);
  expect(sum(file.subarray(0, signedAt))).toBe(pinned("FuigoPublishedStrippedSha256"));
  if (process.platform === "win32") {
    const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", `
      $sig = Get-AuthenticodeSignature -LiteralPath $env:FUIGO_WIN32_X64_FILE -ErrorAction Stop
      if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Ferrox') { throw 'Invalid Fuigo signature' }
    `], { windowsHide: true, env: { ...process.env, FUIGO_WIN32_X64_FILE: windowsFuigo } });
    console.log(assertFuigoAsksFolderTrust(windowsFuigo));
  }
});

const asNums = (v) => v.split(".").map(Number);
const newer = (a, b) => { const x = asNums(a), y = asNums(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0); } return false; };

describe("engine minimums and the latest-published sweep", () => {
  it("records the date of the sweep", () => {
    expect(String(manifest.lastSweep?.date), "no sweep recorded").toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
  for (const name of ["claude-code", "codex"]) {
    const entry = manifest.minimums?.[name];
    it(`${name} floor equals the one its source enforces`, () => {
      expect(entry, `${name} has no minimum in the manifest`).toBeDefined();
      const match = new RegExp(entry.pattern).exec(readFileSync(new URL(entry.source, root), "utf8"));
      expect(match, `${entry.source} no longer matches ${entry.pattern}`).not.toBeNull();
      expect(entry.version).toBe(entry.join ? match[1].split(/, */).join(entry.join) : match[1]);
    });
    it(`${name} floor is not above the latest published`, () => {
      const published = manifest.lastSweep?.published?.[name];
      expect(typeof published, `${name} has no published version`).toBe("string");
      expect(newer(entry.version, published)).toBe(false);
    });
  }
  for (const name of ["fuigo", "hermes"]) {
    it(`${name} bundled pin is not above the latest published`, () => {
      const published = manifest.lastSweep?.published?.[name];
      expect(typeof published, `${name} has no published version`).toBe("string");
      expect(newer(manifest.engines[name].version, published), name).toBe(false);
    });
  }
});
