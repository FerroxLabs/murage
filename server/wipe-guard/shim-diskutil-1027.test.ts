// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The diskutil guard asks the app before every form that erases a disk or a volume, and runs every other form as typed. The app here is a
// fixture that says no, and the disk tool is a fixture that only writes down that it ran. They are the only programs on the PATH the guard
// gets, so whatever the guard does, no disk tool of the computer that runs this test can be reached.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SHIM = new URL("./shim/", import.meta.url).pathname;
const root = mkdtempSync(join(tmpdir(), "wg-diskutil-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let count = 0;
/** What came of `diskutil <args>`: its exit status, what the app was asked, and the arguments the disk tool ran with. */
const run = (args: string, real: (tool: string) => object = tool => ({ diskutil: tool })) => {
  const dir = join(root, String(++count)), shim = join(dir, "shim"), tools = join(dir, "tools"), app = join(dir, "app"), guard = join(dir, "guard.json");
  for (const made of [shim, tools, join(dir, "protected")]) mkdirSync(made, { recursive: true });
  for (const file of ["guard.sh", "guard-lib.sh", "guard-request.sh", "diskutil"]) copyFileSync(join(SHIM, file), join(shim, file));
  chmodSync(join(shim, "diskutil"), 0o755);
  writeFileSync(join(tools, "diskutil"), `#!/bin/sh\nprintf '%s' "$*" > '${join(dir, "ran")}'\nexit 7\n`, { mode: 0o755 });
  writeFileSync(app, `#!/bin/sh\nprintf '%s' "$2" > '${join(dir, "asked")}'\nexit 10\n`, { mode: 0o755 });
  writeFileSync(guard, JSON.stringify({ v: 1, socket: "s", threadId: "t", token: "k", roots: [join(dir, "protected")], client: [app], realTools: real(join(tools, "diskutil")), off: false }));
  const { status } = spawnSync("/bin/sh", [join(shim, "diskutil"), ...args.split(" ")], { env: { PATH: tools, MURAGE_WIPE_GUARD: guard }, encoding: "utf8" });
  const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null;
  const asked = read("asked");
  return { status, asked: asked === null ? null : (JSON.parse(asked) as { argv: string[] }).argv.join(" "), ran: read("ran") };
};

describe.skipIf(process.platform === "win32")("the diskutil guard", () => {
  it.each(["eraseDisk APFS X disk9", "apfs deleteVolume disk9s1", "quiet eraseDisk APFS X disk9", "quiet apfs deleteVolume disk9s1", "ap deleteVolume disk9s1", "reformat disk9s1", "resetFusion", "quiet resetFusion"])("asks first, and a no stops it: erasing form %#", args => {
    expect(run(args)).toEqual({ status: 10, asked: args, ran: null });
  });
  it.each(["list", "quiet list", "apfs list", "quiet apfs list", "info disk9", "quiet"])("runs as typed: other form %#", args => {
    expect(run(args)).toEqual({ status: 7, asked: null, ran: args });
  });
  it.each([["no", () => ({})], ["a missing", () => ({ diskutil: "/nonexistent/diskutil" })]] as const)("with %s disk tool on record, only the one on its own PATH runs", (_name, real) => {
    expect(run("list", real)).toEqual({ status: 7, asked: null, ran: "list" });
  });
});
