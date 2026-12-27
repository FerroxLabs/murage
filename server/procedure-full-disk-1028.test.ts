// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FULLDISKSILENT-1028: a turn writes its pinned skill files into the chat's folder. A disk that filled in the middle of one left the cut file there
// under its final name; its bytes never matched the pin again, so every later turn of that chat was refused, also with room on the disk.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ cut: "", hits: 0 }));
vi.mock("./counted-fs.ts", async original => {
  const real = await original<typeof import("./counted-fs.ts")>();
  return { ...real, writeFileSync: ((path: string, data: string | Buffer, options?: never) => {
    if (!fault.cut || !String(path).endsWith(fault.cut)) return real.writeFileSync(path, data, options);
    fault.hits++; real.writeFileSync(path, Buffer.from(data as never).subarray(0, 3), options);
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" });
  }) as typeof real.writeFileSync };
});
const { DATA_DIR } = await import("./config.ts");
const { createProcedurePin, preparePinnedProcedures } = await import("./procedure-bundles.ts");
const { workspaceDir } = await import("./workspace.ts");
const { removeTempDirSync } = await import("./testing/cleanup.ts");

const ID = "procedure-full-disk";
afterEach(() => { fault.cut = ""; for (const root of ["workspaces", "skill-state"]) removeTempDirSync(join(DATA_DIR, root, ID)); });

it.each(["SKILL.md", ".complete"])("a full disk that cuts %s short leaves nothing of it, and the next turn has its procedures", cut => {
  const root = join(workspaceDir(ID), "catalogue-source", "check"), text = "---\nname: check\ndescription: Check a result\n---\nOriginal check\n";
  mkdirSync(root, { recursive: true }); writeFileSync(join(root, "SKILL.md"), text);
  const pin = createProcedurePin(ID, "task", [{ manifest: { id: "check", name: "Check", version: "1.0.0", description: "Check", defaultEnabled: true, triggerTerms: ["verify"], requiredCapabilities: [] }, instructions: text.trim(), directory: root }], [], undefined, undefined, { ownerTurn: true, shipped: () => true });
  fault.cut = cut; fault.hits = 0;
  expect(() => preparePinnedProcedures(ID, "task", pin, true)).toThrow(/ENOSPC/);
  expect(fault.hits).toBe(1);
  fault.cut = "";
  expect(preparePinnedProcedures(ID, "task", pin, true).catalogue[0]!.instructions).toContain("Original check");
});
