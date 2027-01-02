// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SP04: on Windows the backup helper pins the folder of the file it decrypts with the same fixed-NTFS rule as its
// stage (native/backup-age/transport.cpp pinDirectories: DRIVE_FIXED + NTFS), and the restore passed the picked file straight
// through, so a backup carried on a USB stick, a share or an exFAT drive failed with the generic AGE_PROCESS_FAILED. Only the
// native helper is replaced here, by a stub that keeps its source rule: a ciphertext outside the data folder's drive (modelled
// as outside the parent folder the stage is pinned in) is refused exactly as the helper refuses it. The archive parser is
// replaced too (it is not what SP04 changes); everything else is the real inspect path on a simulated Windows.
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";
const mocks = vi.hoisted(() => ({ transport: vi.fn(), resources: vi.fn(), verify: vi.fn(), copy: null as null | "enospc" | "changed" | "stalled", onStall: null as null | (() => void), seen: [] as string[], stallPath: "", pendingReads: [] as (() => void)[], lookupStall: 0, lookups: 0 }));
vi.mock("./installation-windows-backup-transport.ts", () => ({ runWindowsBackupTransport: mocks.transport }));
vi.mock("./windows-backup-resources.ts", () => ({ createWindowsBackupResourceResolver: mocks.resources }));
// ASTRA b06027e1bd High: a stalled USB stick or share is a real fs.ReadStream whose read stays pending on the drive (its
// read callback is held until the test releases it), so the real pipeline waits on it exactly as it does on the drive.
let stalledSource: import("node:fs").ReadStream | undefined;
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const createReadStream = ((path: string, opts?: object) => {
    if (mocks.copy !== "stalled" || path !== mocks.stallPath) return real.createReadStream(path, opts as never);
    const read = (...args: unknown[]) => { mocks.pendingReads.push(() => (real.read as (...a: unknown[]) => void)(...args)); mocks.onStall?.(); };
    stalledSource = real.createReadStream(path, { ...opts, fs: { open: real.open, close: real.close, read } } as never);
    return stalledSource;
  }) as typeof real.createReadStream;
  // ASTRA e320b29289 High: a lookup of the picked file stalls on that drive too: a synchronous one holds the whole thread
  // (3 s here), an asynchronous one stays pending until released
  const lstatSync = ((path: string, opts?: object) => {
    if (path === mocks.stallPath && ++mocks.lookups === mocks.lookupStall) { mocks.onStall?.(); const until = Date.now() + 3000; while (Date.now() < until); }
    return real.lstatSync(path, opts as never);
  }) as typeof real.lstatSync;
  return { ...real, createReadStream, lstatSync, default: { ...real, createReadStream, lstatSync } };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const lstat = ((path: string, opts?: object) => {
    if (path !== mocks.stallPath || ++mocks.lookups !== mocks.lookupStall) return real.lstat(path, opts as never);
    return new Promise((resolve, reject) => { mocks.pendingReads.push(() => real.lstat(path, opts as never).then(resolve, reject)); mocks.onStall?.(); });
  }) as typeof real.lstat;
  return { ...real, lstat, default: { ...real, lstat } };
});
// The copy's drive answers no space, and an edit lands mid-copy; otherwise the real pipeline.
vi.mock("node:stream/promises", async (original) => {
  const real = await original<typeof import("node:stream/promises")>();
  const pipeline = (async (...args: unknown[]) => {
    const streams = args.filter((arg): arg is { destroy: () => void; on: (event: string, listener: () => void) => void; path?: unknown } => !!arg && typeof (arg as { destroy?: unknown }).destroy === "function");
    // a stream destroyed before its open finishes reports that open later; the real pipeline owns those errors
    if (mocks.copy === "enospc") for (const stream of streams) stream.on("error", () => {});
    if (mocks.copy === "enospc") { streams.forEach((stream) => stream.destroy()); throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); }
    await (real.pipeline as (...a: unknown[]) => Promise<void>)(...args);
    if (mocks.copy === "changed") appendFileSync(String(streams[0]!.path), "edited while copied");
  }) as typeof real.pipeline;
  return { ...real, pipeline, default: { ...real, pipeline } };
});
import * as archives from "./installation-archive.ts";
import { InstallationSnapshotError } from "./installation-database-snapshot.ts";
import { inspectEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import type { WindowsBackupContext, WindowsBackupDependencies, WindowsBackupRequest } from "./installation-windows-backup-transport.ts";

const darwin = process.platform === "darwin"; // Before the fixture switches to win32.
const descriptors = Object.fromEntries(["platform", "arch", "execPath"].map(key => [key, Object.getOwnPropertyDescriptor(process, key)!]));
const helper = "C:\\Installed\\resources\\backup-tools\\x64\\murage-backup-age.exe", age = "C:\\Installed\\resources\\backup-tools\\x64\\age.exe";
const options = { ageExecutable: age, identity: `AGE-SECRET-KEY-1${"A".repeat(58)}\n` };
const roots: string[] = [];
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
/** A lower-case scratch folder: under platform=win32 the product case-folds the whole canonical path (data-dir-lease.mjs), so
 * on a case-sensitive host the folder sits under the nearest all-lower-case ancestor of the worker's temp folder. */
function scratch(prefix: string) {
  let parent = realpathSync.native(darwin ? "/tmp" : tmpdir());
  while (sep === "/" && parent !== parent.toLowerCase()) parent = dirname(parent);
  const original = realpathSync.native(mkdtempSync(join(parent, prefix)));
  const lower = original.toLowerCase();
  if (sep === "/" && original !== lower) renameSync(original, lower);
  roots.push(lower);
  return lower;
}
async function pinnedHelper(request: WindowsBackupRequest<unknown>, dependencies: WindowsBackupDependencies) {
  await dependencies.verifyHelper();
  // transport.cpp: pinDirectories(parent of ciphertext) refuses a folder not on a fixed NTFS drive; the helper then exits
  // with the one refusal the transport reports as AGE_PROCESS_FAILED
  mocks.seen.push(request.ciphertext!);
  if (!dirname(request.ciphertext!).startsWith(request.parentDirectory + sep)) throw new InstallationSnapshotError("AGE_PROCESS_FAILED");
  const directory = join(request.parentDirectory, `.murage-backup-${randomUUID()}`); mkdirSync(directory, { mode: 0o700 });
  const context: WindowsBackupContext = { directory, sourceIdentity: { volumeSerial: "1", fileId: "a".repeat(32) }, sourceBytes: 1, stageIdentity: { volumeSerial: "1", fileId: "b".repeat(32) }, signal: new AbortController().signal };
  context.plaintext = join(directory, "authenticated.zip"); copyFileSync(request.ciphertext!, context.plaintext);
  const validated = await request.validate(context);
  // the helper hashes the file it decrypted, and the transport refuses a validate digest that differs
  expect(validated.ciphertextSha256).toBe(sha(readFileSync(request.ciphertext!)));
  return { value: validated.value, directory, plaintext: context.plaintext, ciphertextSha256: validated.ciphertextSha256, helperClosed: true, guardsClosed: true };
}

beforeEach(() => {
  for (const [key, value] of Object.entries({ platform: "win32", arch: "x64", execPath: "C:\\Installed\\Murage.exe" })) Object.defineProperty(process, key, { ...descriptors[key], value });
  stalledSource = undefined;
  mocks.copy = null; mocks.onStall = null; mocks.seen.length = 0; mocks.stallPath = ""; mocks.pendingReads.length = 0; mocks.lookupStall = 0; mocks.lookups = 0;
  mocks.verify.mockReset().mockResolvedValue({ executable: helper }); mocks.resources.mockReset().mockReturnValue(mocks.verify); mocks.transport.mockReset().mockImplementation(pinnedHelper);
  vi.spyOn(archives, "inspectArchiveEntries").mockImplementation(async (_plaintext, directory) => ({ directory, manifest: {} as never }) as never);
});
afterEach(async () => {
  await releaseReads();
  vi.restoreAllMocks(); for (const [key, descriptor] of Object.entries(descriptors)) Object.defineProperty(process, key, descriptor);
  for (const root of roots.splice(0)) removeTempDirSync(root);
});
function picked() {
  const data = scratch("murage-restore-data-"), usb = scratch("murage-restore-usb-");
  const archive = join(usb, "murage-backup.age"), bytes = Buffer.from(`synthetic ciphertext ${randomUUID()}`);
  writeFileSync(archive, bytes);
  return { data, archive, bytes };
}
const leftovers = (data: string) => readdirSync(data).filter(name => name.startsWith(".murage-restore-source-"));
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** The stalled drive answers: every pending read returns, so the destroyed copy streams close. */
async function releaseReads() { for (const read of mocks.pendingReads.splice(0)) read(); await delay(50); }
/** The restore's answer within `ms`, or "still waiting" when it holds past Cancel or its time limit. */
const within = (work: Promise<unknown>, ms = 2000) => Promise.race([work.catch((error: unknown) => error), delay(ms).then(() => "still waiting")]);
async function removedOnceReadReturns(data: string) {
  await releaseReads();
  for (let i = 0; i < 40 && leftovers(data).length; i++) await delay(25);
  return leftovers(data);
}

describe("SP04 Windows restore of a backup picked on a USB stick, a share or a non-NTFS drive", () => {
  it("decrypts a private copy on the data drive: the inspection completes, bound to the original's digest, and the copy is removed", async () => {
    const f = picked();
    const outcome = await inspectEncryptedInstallationBackup(f.archive, f.data, options).catch((error: unknown) => error);
    expect(outcome, "the restore source on the USB stick is accepted").toMatchObject({ sha256: sha(f.bytes) });
    expect(mocks.seen).toHaveLength(1);
    expect(mocks.seen[0]!.startsWith(f.data + sep), "the helper decrypts a copy inside the data folder's drive").toBe(true);
    expect(readFileSync(f.archive)).toEqual(f.bytes);
    expect(leftovers(f.data)).toEqual([]);
  });

  it("a copy that cannot be made (no space) is refused before the helper runs, with the disk-full sentence, and leaves nothing", async () => {
    const f = picked(); mocks.copy = "enospc";
    const outcome = await inspectEncryptedInstallationBackup(f.archive, f.data, options).catch((error: unknown) => error);
    expect((outcome as { code?: string }).code, "a full drive says so").toBe("BACKUP_DISK_FULL");
    expect(mocks.seen).toEqual([]);
    expect(leftovers(f.data)).toEqual([]);
  });

  it("an original that changes while it is copied is refused as changed, before the helper runs", async () => {
    const f = picked(); mocks.copy = "changed";
    const outcome = await inspectEncryptedInstallationBackup(f.archive, f.data, options).catch((error: unknown) => error);
    expect((outcome as { code?: string }).code, "a changed original is not restored").toBe("ARCHIVE_CHANGED");
    expect(mocks.seen).toEqual([]);
    expect(leftovers(f.data)).toEqual([]);
  });

  // ASTRA 552fdff4d4 + b06027e1bd Highs: the copy is part of the restore, so Cancel stops a copy whose read is stalled on a slow
  // USB stick or share at once, not when the drive answers; the copy is removed once that read returns.
  it("Cancel stops a copy whose read is stalled on the source drive: the restore says cancelled at once, the helper never runs, the copy is removed", async () => {
    const f = picked(); mocks.copy = "stalled"; mocks.stallPath = f.archive;
    const cancel = new AbortController(); mocks.onStall = () => cancel.abort();
    const outcome = await within(inspectEncryptedInstallationBackup(f.archive, f.data, { ...options, signal: cancel.signal }));
    expect((outcome as { code?: string }).code ?? outcome, "a cancelled copy is a cancelled restore, while the read is still pending").toBe("SNAPSHOT_CANCELLED");
    expect(stalledSource?.destroyed, "Cancel stops the stream even while its read is pending").toBe(true);
    expect(mocks.pendingReads.length, "the source read was still pending when the restore answered").toBeGreaterThan(0);
    expect(mocks.seen).toEqual([]);
    expect(await removedOnceReadReturns(f.data), "the copy is removed once the stalled read returns").toEqual([]);
  });

  it("the restore's time limit stops a copy whose read is stalled on the source drive", async () => {
    const f = picked(); mocks.copy = "stalled"; mocks.stallPath = f.archive;
    const outcome = await within(inspectEncryptedInstallationBackup(f.archive, f.data, { ...options, timeoutMs: 200 }));
    expect((outcome as { code?: string }).code ?? outcome, "a stalled copy ends on the restore's time limit").toBe("AGE_TOOL_TIMEOUT");
    expect(mocks.seen).toEqual([]);
    expect(await removedOnceReadReturns(f.data)).toEqual([]);
  });

  it("with no time limit given, the copy stops on the helper's own default limit", async () => {
    const f = picked(); mocks.copy = "stalled"; mocks.stallPath = f.archive;
    // the helper's default (runWindowsBackupTransport timeoutMs ?? 900000), shortened here so the test does not wait 15 minutes
    const timer = globalThis.setTimeout;
    const limits = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number, ...rest: []) => timer(run, ms === 900000 ? 200 : ms, ...rest)) as typeof setTimeout);
    const outcome = await within(inspectEncryptedInstallationBackup(f.archive, f.data, options));
    expect((outcome as { code?: string }).code ?? outcome, "a stalled copy ends on the default limit").toBe("AGE_TOOL_TIMEOUT");
    expect(limits).toHaveBeenCalledWith(expect.any(Function), 900000);
    expect(await removedOnceReadReturns(f.data)).toEqual([]);
  });

  // ASTRA e320b29289 High: the lookups of the picked file (the first one, and the one after the copy that proves the original
  // did not change) run on the same stalled drive, so Cancel and the time limit answer during them too, not when the drive does.
  it.each([
    { lookup: 1, name: "the first lookup of the picked file", stop: "cancel" },
    { lookup: 2, name: "the lookup after the copy", stop: "cancel" },
    { lookup: 2, name: "the lookup after the copy", stop: "limit" },
  ] as const)("$stop answers at once during a stalled $name", async ({ lookup, stop }) => {
    const f = picked(); mocks.stallPath = f.archive; mocks.lookupStall = lookup;
    const cancel = new AbortController();
    if (stop === "cancel") mocks.onStall = () => { setTimeout(() => cancel.abort(), 50); };
    const started = Date.now();
    const outcome = await within(inspectEncryptedInstallationBackup(f.archive, f.data, { ...options, signal: cancel.signal, ...(stop === "limit" ? { timeoutMs: 200 } : {}) }));
    const answer = { code: (outcome as { code?: string }).code ?? outcome, atOnce: Date.now() - started < 1500 };
    expect(answer, "the restore answers while the lookup is still stalled").toEqual({ code: stop === "cancel" ? "SNAPSHOT_CANCELLED" : "AGE_TOOL_TIMEOUT", atOnce: true });
    expect(mocks.seen).toEqual([]);
    expect(await removedOnceReadReturns(f.data)).toEqual([]);
  });
});
