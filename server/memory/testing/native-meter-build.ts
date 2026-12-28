// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixture owner: c3-memory. Consumers: native-meter-fixture.ts (vitest) and the human specs whose own harness runs memory turns.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** Compile the real engine-exclusion addon with its I/O meter (POSIX cc) into `directory` and return its path. It loads no
 * module and patches nothing in the calling process, so a Playwright worker can build one for a harness it spawns. */
export function buildNativeMeter(directory: string): string {
  if (process.platform === "win32") {
    // Windows has no cc here: a native run names the prebuilt real addon (MSVC, meter.c included; server/testing/setup.ts), and a
    // CI job builds it into dist-native first (.github/actions/windows-engine-exclusion).
    const prebuilt = process.env.MURAGE_TEST_NATIVE_ADDON?.trim();
    if (prebuilt) return prebuilt;
    const built = join(ROOT, "dist-native", "engine-exclusion", `win32-${process.arch}`, "engine-exclusion.node");
    if (existsSync(built)) return built;
    throw new Error("Memory fixtures require the built native I/O meter");
  }
  mkdirSync(directory, { recursive: true });
  const binary = join(directory, "engine-exclusion.node");
  execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC",
    ...(process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared"]),
    "-DNAPI_VERSION=9", "-I", resolve(dirname(process.execPath), "../include/node"),
    join(ROOT, "native/engine-exclusion/exclusion.c"), join(ROOT, "native/engine-exclusion/meter.c"), "-o", binary],
  { windowsHide: true, stdio: "pipe" });
  return binary;
}

/** The same addon as `directory`/engine-exclusion.node, the name a process started with MURAGE_RESOURCES_PATH=`directory` loads. */
export function stageNativeMeter(directory: string): string {
  const staged = join(directory, "engine-exclusion.node"), built = buildNativeMeter(directory);
  if (built !== staged) { mkdirSync(directory, { recursive: true }); copyFileSync(built, staged); }
  return staged;
}
