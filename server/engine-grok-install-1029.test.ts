// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GROKPLANWAY-1029: Murage installs Grok itself, on the path it installs Codex on. xAI's own package for this computer, checked
// against the registry's SHA-512 before anything runs. Fixture packages only; no request leaves the test.
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { EngineManager, type ManagedEngineInstance } from "./engine-management.ts";
import { grokNativeTarget, type NativeRun } from "./engine-native-install.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); vi.unstubAllEnvs(); });
const scratch = async () => { const root = await mkdtemp(join(tmpdir(), "murage-grok-install-")); roots.push(root); return root; };

function tar(entries: Array<[string, Buffer]>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, data] of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0); header.write("0000644\0", 100); header.write(data.length.toString(8).padStart(11, "0") + "\0", 124); header.write("0", 156); header.write("ustar\0" + "00", 257);
    header.fill(32, 148, 156);
    header.write(header.reduce((total, byte) => total + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const elf = (machine = 0x3e) => { const head = Buffer.alloc(64); head.set([0x7f, 69, 76, 70, 2, 1]); head.writeUInt16LE(machine, 18); return head; };
const pe = (machine: number) => { const head = Buffer.alloc(128); head.write("MZ"); head.writeUInt32LE(64, 60); head.write("PE\0\0", 64); head.writeUInt16LE(machine, 68); return head; };
const mach = (cpu: number) => { const head = Buffer.alloc(64); head.writeUInt32LE(0xfeedfacf, 0); head.writeUInt32LE(cpu, 4); return head; };

const REGISTRY = "https://registry.npmjs.org/";
function grok(options: { platform?: NodeJS.Platform; arch?: string; binary?: Buffer; integrity?: string; probe?: string; tarball?: string; length?: number; busy?: () => boolean; cli?: string; version?: string; activateFails?: boolean } = {}) {
  const platform = options.platform ?? "linux", arch = options.arch ?? "x64", target = `${platform}-${arch}`, file = platform === "win32" ? "grok.exe" : "grok";
  const archive = tar([[`package/bin/${file}.br`, brotliCompressSync(options.binary ?? elf())], ["package/package.json", Buffer.from("{}")]]);
  const pkg = `@xai-official/grok-${target}`, url = `${REGISTRY}${pkg}/-/grok-${target}-1.2.0.tgz`;
  const calls: Array<{ url: string; redirect?: string }> = [];
  const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const asked = String(input); calls.push({ url: asked, redirect: init?.redirect });
    if (asked === `${REGISTRY}@xai-official%2Fgrok/latest`) return Response.json({ version: "1.2.0" });
    if (asked === `${REGISTRY}@xai-official%2Fgrok-${target}/1.2.0`) return Response.json({ name: pkg, version: "1.2.0",
      dist: { tarball: options.tarball ?? url, integrity: options.integrity ?? `sha512-${createHash("sha512").update(archive).digest("base64")}` } });
    if (asked === url) return new Response(new Uint8Array(archive), { headers: { "content-length": String(options.length ?? archive.length) } });
    throw new Error(`unexpected ${asked}`);
  });
  const instance: ManagedEngineInstance = { instanceId: "grok", driverKind: "grokAgent", ...(options.cli ? { cli: options.cli } : {}),
    snapshot: options.version ? { state: "available", version: options.version } : { state: "unavailable" } };
  const activate = vi.fn(async (_id: string, cli: string) => { if (options.activateFails) throw new Error("no"); instance.cli = cli; instance.snapshot = { state: "available", version: "1.2.0" }; });
  const ran: Array<{ command: string; bytes: Buffer; env?: NodeJS.ProcessEnv }> = [];
  const run = vi.fn<NativeRun>(async (command, _args, _cwd, env) => { ran.push({ command, bytes: await readFile(command), env }); return options.probe ?? "grok 1.2.0 (abc) [stable]"; });
  return { calls, instance, activate, ran, url, fetchStub,
    make(root: string) { return new EngineManager({ root, getInstance: async () => instance, isBusy: options.busy ?? (() => false), activate, otherClis: () => [], platform, arch, fetch: fetchStub as unknown as typeof fetch, run }); } };
}
const left = async (root: string) => (await readdir(root)).filter(name => !name.startsWith("."));

it("one press downloads xAI's package for this computer, checks it, proves it runs and selects it", async () => {
  const root = await scratch(), f = grok(), manager = f.make(root);
  expect(await manager.status("grok")).toMatchObject({ supported: true, installedVersion: null });
  const done = await manager.install("grok");
  expect(done.installedVersion).toBe("1.2.0");
  expect(f.calls.map(call => call.redirect), "no address may send the download elsewhere").toEqual(["error", "error", "error"]);
  expect(f.calls.at(-1)!.url).toBe(f.url);
  expect(f.ran[0]!.bytes.equals(elf())).toBe(true);
  expect(f.instance.cli).toBe(f.ran[0]!.command);
  expect(f.ran[0]!.env?.HOME, "the check never sees the owner's own Grok folder").toContain(root);
  const folders = await left(root);
  expect(folders).toHaveLength(1);
  expect(folders[0]).toMatch(/^grok-1\.2\.0-/);
});

it.each([["win32", "x64", pe(0x8664)], ["win32", "arm64", pe(0xaa64)], ["darwin", "arm64", mach(0x0100000c)], ["darwin", "x64", mach(0x01000007)], ["linux", "arm64", elf(0xb7)]] as const)("installs on %s %s", async (platform, arch, binary) => {
  const root = await scratch(), f = grok({ platform, arch, binary });
  await f.make(root).install("grok");
  expect(f.instance.cli!.endsWith(platform === "win32" ? "grok.exe" : "grok")).toBe(true);
});

it.each([
  ["a download that is not the published one", { integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}` }, /published checksum/, 0],
  ["a package without a checksum", { integrity: "" }, /could not be installed/, 0],
  ["a download address outside the registry", { tarball: "https://example.invalid/grok.tgz" }, /could not be installed/, 0],
  ["a cut download", { length: 999_999 }, /published checksum/, 0],
  ["a program for another computer", { binary: elf(0xb7) }, /could not be installed/, 0],
  ["a program that names another version", { probe: "grok 9.9.9" }, /could not be installed/, 1],
] as const)("%s is never selected and leaves nothing", async (_, options, words, runs) => {
  const root = await scratch(), f = grok(options);
  await expect(f.make(root).install("grok")).rejects.toThrow(words);
  expect(f.ran).toHaveLength(runs);
  expect(f.activate).not.toHaveBeenCalled();
  expect(await left(root)).toEqual([]);
});

it("work that starts during the download is not cut: nothing is switched, and a second press works", async () => {
  let busy = false;
  const root = await scratch(), f = grok({ busy: () => busy }), manager = f.make(root);
  const fetched = f.fetchStub.getMockImplementation()!;
  f.fetchStub.mockImplementation(async (input, init) => { if (String(input) === f.url) busy = true; return fetched(input, init); });
  await expect(manager.install("grok")).rejects.toThrow();
  expect(f.activate).not.toHaveBeenCalled();
  expect(await left(root)).toEqual([]);
  f.fetchStub.mockImplementation(fetched); busy = false;
  expect((await manager.install("grok")).installedVersion).toBe("1.2.0");
});

it("a Grok the owner installed stays theirs; Murage's own copy can be updated", async () => {
  const root = await scratch(), theirs = grok({ cli: "/home/someone/.grok/bin/grok", version: "1.0.70" });
  expect((await theirs.make(root).status("grok")).supported).toBe(false);
  await expect(theirs.make(root).install("grok")).rejects.toThrow();
  expect(theirs.calls).toEqual([]);
  // one too old to run bots gets Murage's own copy beside it, and is not touched
  const outdated = grok({ cli: "/home/someone/.grok/bin/grok", version: "1.0.55" }), update = outdated.make(await scratch());
  expect(await update.check("grok")).toMatchObject({ supported: true, updateAvailable: true });
  await update.install("grok");
  expect(outdated.instance.cli).toMatch(/grok-1\.2\.0-/);
  const old = join(root, "grok-1.1.0-Abc123", "bin", "grok");
  await mkdir(join(old, ".."), { recursive: true }); await writeFile(old, "old");
  const ours = grok({ cli: old, version: "1.1.0" }), manager = ours.make(root);
  expect(await manager.check("grok")).toMatchObject({ supported: true, updateAvailable: true, latestVersion: "1.2.0" });
  await manager.install("grok");
  expect(ours.instance.cli).toMatch(/grok-1\.2\.0-/);
});

it("says which computers xAI has no Grok for, and a Cloud home never installs one", async () => {
  expect(grokNativeTarget("linux", "x64", () => false)).toBe("linux-x64");
  expect(grokNativeTarget("linux", "x64", () => true), "Alpine").toBeNull();
  expect(grokNativeTarget("linux", "ia32", () => false)).toBeNull();
  vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  expect((await grok().make(await scratch()).status("grok")).supported).toBe(false);
});
