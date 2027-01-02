import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { folderTrustFileStamp } from "./folder-trust-stamp.ts";

let root: string, folder: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "trust-stamp-"))); folder = join(root, "work");
  mkdirSync(join(folder, ".agents", "skills"), { recursive: true });
  writeFileSync(join(folder, "AGENTS.md"), "one"); writeFileSync(join(folder, ".agents", "skills", "a.md"), "one");
});
afterEach(() => { chmodSync(join(folder, ".agents"), 0o755); rmSync(root, { recursive: true, force: true }); });
const stamp = (max?: number) => folderTrustFileStamp(folder, ["AGENTS.md", "CLAUDE.md", ".agents"], max);

it("the same files give the same stamp", async () => { expect(await stamp()).toEqual(await stamp()); });
it.each<[string, () => void]>([
  ["a file was edited", () => writeFileSync(join(folder, "AGENTS.md"), "two, longer")],
  ["a file was added", () => writeFileSync(join(folder, "CLAUDE.md"), "new")],
  ["a file was removed", () => rmSync(join(folder, "AGENTS.md"))],
  ["a file deep in a settings folder was added", () => writeFileSync(join(folder, ".agents", "skills", "b.md"), "new")],
])("the stamp differs once %s", async (_what, change) => {
  const before = await stamp(); change();
  expect(await stamp()).not.toEqual(before);
});
it.skipIf(process.platform === "win32")("a link's target counts", async () => {
  const target = join(root, "shared.md"); writeFileSync(target, "one"); symlinkSync(target, join(folder, "CLAUDE.md"));
  const before = await stamp(); writeFileSync(target, "two, longer");
  expect(await stamp()).not.toEqual(before);
});
it.skipIf(process.platform === "win32")("what a linked folder holds counts, and a link back to itself ends", async () => {
  const shared = join(root, "shared"); mkdirSync(shared); writeFileSync(join(shared, "hook.json"), "one");
  symlinkSync(shared, join(folder, ".agents", "hooks")); symlinkSync(shared, join(shared, "again"));
  const before = await stamp(); expect(await stamp()).toEqual(before);
  writeFileSync(join(shared, "hook.json"), "two, longer");
  expect(await stamp()).not.toEqual(before);
});
it.runIf(process.platform === "linux")("another spelling of a name counts beside the one the scan gave", async () => {
  const before = await stamp(); writeFileSync(join(folder, "Agents.md"), "new");
  expect(await stamp()).not.toEqual(before);
});
it("more files than the limit never give the same stamp twice", async () => { expect(await stamp(2)).not.toEqual(await stamp(2)); });
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder that cannot be read never gives the same stamp twice", async () => {
  chmodSync(join(folder, ".agents"), 0o000);
  expect(await stamp()).not.toEqual(await stamp());
});
