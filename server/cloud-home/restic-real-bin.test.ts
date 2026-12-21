// SPDX-License-Identifier: AGPL-3.0-or-later
// ROUND 11 A5 (owner: fix/bkimg-r1 home image lane): the restic witnesses' fixture takes RESTIC_REAL_BIN only as an absolute path that
// resolves to the checksum-pinned binary. A relative, dangling or wrong-bytes path fails; it never falls back to another restic.
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const saved = process.env.RESTIC_REAL_BIN;
const dirs: string[] = [];

afterEach(() => {
  if (saved === undefined) delete process.env.RESTIC_REAL_BIN;
  else process.env.RESTIC_REAL_BIN = saved;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function resolveWith(value: string): Promise<() => string> {
  process.env.RESTIC_REAL_BIN = value;
  vi.resetModules();
  const helper = await import("./restic-real-bin.ts");
  return () => helper.resticRealBin();
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "restic-bin-"));
  dirs.push(dir);
  return dir;
}

it("A5: a relative RESTIC_REAL_BIN fails, never a restic found elsewhere", async () => {
  expect(await resolveWith("restic")).toThrow(/absolute/);
});

it("A5: a dangling RESTIC_REAL_BIN fails, never a fallback to the default paths", async () => {
  const dir = scratch();
  symlinkSync(join(dir, "gone"), join(dir, "restic"));
  expect(await resolveWith(join(dir, "restic"))).toThrow(/RESTIC_REAL_BIN/);
});

it("A5: a RESTIC_REAL_BIN whose bytes are not the pinned ones fails", async () => {
  const dir = scratch();
  writeFileSync(join(dir, "restic"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  expect(await resolveWith(join(dir, "restic"))).toThrow(/RESTIC_REAL_BIN/);
});

it("A5: unset, only the fixed absolute paths count, resolved to the real file", async () => {
  delete process.env.RESTIC_REAL_BIN;
  vi.resetModules();
  const helper = await import("./restic-real-bin.ts");
  const dir = scratch();
  writeFileSync(join(dir, "restic"), "not restic");
  expect(() => helper.resticRealBin(process.env, [join(dir, "restic"), "restic"])).toThrow(/pinned checksum/);
});
