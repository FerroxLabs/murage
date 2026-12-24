// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The skill index is rebuilt once after every install or update, on the thread that serves every request. On Windows the first open of a
// freshly installed file waits for the virus scanner (measured: 68 s for the shipped library, 0.9 s for the second open of the same files),
// so the first reply after an update took 72 s. The build must therefore open each library file off this thread before it reads it here.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";

const roots: string[] = [];
const temp = (prefix: string) => { const path = mkdtempSync(join(tmpdir(), prefix)); roots.push(path); return path; };
/** Library files whose first open finished off the main thread, and those the main thread had to open first. */
const opened = new Set<string>(), blocked: string[] = [];

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const readFileSync = ((path: unknown, ...rest: never[]) => {
    if (typeof path === "string" && roots[0] && path.startsWith(roots[0]) && !opened.has(path)) { opened.add(path); blocked.push(path); }
    return (real.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, readFileSync, default: { ...real, readFileSync } };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const readFile = (async (path: unknown, ...rest: never[]) => {
    const bytes = await (real.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...rest);
    if (typeof path === "string") opened.add(path);
    return bytes;
  }) as typeof real.readFile;
  return { ...real, readFile, default: { ...real, readFile } };
});

function writeSkill(root: string, id: string, frontmatterName = id): void {
  mkdirSync(join(root, id), { recursive: true });
  writeFileSync(join(root, id, "manifest.json"), JSON.stringify({ id, name: id, version: "1.0.0", description: "Handles quokkas", defaultEnabled: false, triggerTerms: ["quokka"], requiredCapabilities: [] }));
  writeFileSync(join(root, id, "SKILL.md"), `---\nname: ${frontmatterName}\ndescription: Handles quokkas\n---\nbody\n`);
}
async function indexOf(library: string) {
  vi.resetModules();
  vi.stubEnv("MURAGE_SKILL_LIBRARY", library);
  vi.stubEnv("MURAGE_DATA_DIR", temp("murage-first-open-data-"));
  opened.clear(); blocked.length = 0;
  return await import("./skill-search.ts");
}
afterEach(async () => { vi.unstubAllEnvs(); while (roots.length) await removeTempDir(roots.pop()!); });

it("the start-up index build never makes the main thread the first to open a library file", async () => {
  const library = temp("murage-first-open-lib-");
  for (let n = 0; n < 90; n++) writeSkill(library, `quokka-${n}`); // more than two build slices
  writeSkill(library, "quokka-refused", "another-name");
  const index = await indexOf(library);
  await index.browseFacets(); // what the server runs after it starts listening
  expect(blocked).toEqual([]);
  // the same admission rule still decides: every good skill, not the one the installer refuses
  expect(await index.skillIndexStats()).toMatchObject({ available: true, count: 90 });
  index.resetSkillIndex();
});

it.skipIf(process.platform === "win32")("a library entry that is a pipe is skipped, not waited on", async () => {
  const library = temp("murage-first-open-pipe-");
  writeSkill(library, "quokka-good");
  mkdirSync(join(library, "quokka-pipe"));
  execFileSync("mkfifo", [join(library, "quokka-pipe", "manifest.json")]);
  execFileSync("mkfifo", [join(library, "quokka-pipe", "SKILL.md")]);
  const index = await indexOf(library);
  await index.browseFacets();
  expect(await index.skillIndexStats()).toMatchObject({ available: true, count: 1 });
  index.resetSkillIndex();
}, 10_000);
