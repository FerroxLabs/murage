// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

/** Hosted Windows workers can have backup and restore privileges enabled. Drop them in this worker so the real reader runs with an ordinary token. */
export function prepareWindowsAnchorFixture(): void {
  if (process.platform !== "win32") return;
  const file = join(process.cwd(), "dist-native", "engine-exclusion-test", `win32-${process.arch}`, "engine-exclusion.node");
  if (!existsSync(file)) return;
  const hooks = createRequire(import.meta.url)(file) as { anchorTestDropPrivileges(): void };
  hooks.anchorTestDropPrivileges();
}
