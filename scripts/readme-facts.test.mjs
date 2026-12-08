// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The public README states facts that other files own: the shipped skill
// count (skills-library/), how deep delegation goes (coordination-budget.ts),
// and who makes Murage. An external audit found all three out of date, so
// each claim is checked here against the thing it describes.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { afterAll, describe, expect, it } from "vitest";
import { CoordinationBudget, MAX_COORDINATION_DEPTH } from "../server/coordination-budget.ts";

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");
const readme = read("README.md");

describe("README facts", () => {
  it("states the skill count the library ships", () => {
    const library = join(ROOT, "skills-library");
    const shipped = readdirSync(library, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(library, entry.name, "SKILL.md"))).length;
    const claimed = [...readme.matchAll(/([\d,]+) skills\b/g)].map((match) => Number(match[1].replaceAll(",", "")));
    expect(claimed.length).toBeGreaterThanOrEqual(2);
    expect(claimed).toEqual(claimed.map(() => shipped));
  });

  const dir = mkdtempSync(join(tmpdir(), "readme-facts-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("describes the delegation depth the server allows", () => {
    // Chief -> lead -> specialist is admitted; the specialist's own hand-off is refused.
    const budget = new CoordinationBudget(join(dir, "coordination.json"));
    const chief = budget.begin("chief");
    const lead = budget.advance(chief, "chief", "lead");
    const specialist = budget.advance(lead, "lead", "specialist");
    expect(specialist.path).toEqual(["chief", "lead", "specialist"]);
    expect(() => budget.advance(specialist, "specialist", "helper")).toThrow(/COORDINATION_DEPTH_LIMIT/);
    expect(MAX_COORDINATION_DEPTH).toBe(2);
    expect(readme).toContain("Delegation can go two steps deep: the Chief can hand work to a team lead, and that lead can hand it on to a specialist.");
    expect(readme).not.toMatch(/Nested Chief-to-lead-to-specialist delegation has a known/);
  });

  it("keeps the delegate_bot header comment in line with the depth cap", () => {
    const header = read("server/delegations.ts").split("\n").slice(0, 45).join("\n");
    expect(header).not.toMatch(/blocks A→B→C/);
    expect(header).toMatch(/allows A→B→C/);
  });

  it("names Miami, Florida as where Ferrox Labs, LLC is", () => {
    expect(readme).toContain("Ferrox Labs, LLC**, a Florida limited liability company at 1000 Brickell Ave, Suite 715, Miami, Florida 33131, USA");
    expect(readme).not.toMatch(/Austin, Texas/);
    // The Windows signing comment quotes only the checked subject fields, never a company address.
    expect(read("electron-builder.yml")).not.toMatch(/Austin|Texas/);
  });

  // The "Before you choose a setup" list: every row is checked against the code that makes it true.
  const setup = readme.slice(readme.indexOf("## Before you choose a setup"), readme.indexOf("\n## ", readme.indexOf("## Before you choose a setup") + 1));
  const row = (area) => setup.split("\n").find((line) => line.startsWith(`| ${area} |`)) ?? "";

  it("keeps the engine-error known issue", () => {
    expect(setup).toMatch(/^- Engine error `-32603` and an unexpected engine exit with code `1073807364` have been reported\. Their cause is still under investigation\.$/m);
    expect(readme).not.toMatch(/background-task notification bug was fixed/);
  });

  it("keeps the Mac quit delay, tied to the quit sequence's credential-write stage", () => {
    expect(setup).toMatch(/^- On a Mac, quitting is sometimes delayed while Murage finishes saving credentials\. This is not resolved\./m);
    expect(readme).not.toMatch(/credential-write drain/);
    // The app's quit cleanup really does wait for credential writes in its own "credential writes" stage
    // (recovery runs have a separate wait that must not satisfy this check).
    const main = read("electron/main.mjs");
    const start = main.indexOf('desktopCleanupStage = "credential writes";');
    const stage = main.slice(start, main.indexOf("desktopCleanupStage =", start + 1));
    expect(start).toBeGreaterThan(-1);
    expect(stage).toMatch(/await awaitOwnedWork\(Promise\.allSettled\(\[\.\.\.credentialWrites\]\)/);
  });

  it("states the Ubuntu boundaries the desktop capability checks enforce", () => {
    const ubuntu = row("Ubuntu desktop control");
    const { desktopCapabilities, linuxLocalControlSupport } = require("../electron/capabilities.cjs");
    expect(ubuntu).toContain("local computer control is restricted to Xorg");
    expect([linuxLocalControlSupport("linux", { XDG_SESSION_TYPE: "x11" }).available, linuxLocalControlSupport("linux", { XDG_SESSION_TYPE: "wayland" }).available]).toEqual([true, false]);
    expect(ubuntu).toContain("Linux dictation and ARM64 installers are unavailable");
    expect(desktopCapabilities({ platform: "linux", env: { XDG_SESSION_TYPE: "x11" }, homeDir: "/home/fixture" }).dictation.available).toBe(false);
    expect(parse(read("electron-builder.yml")).linux.target.map((target) => target.arch)).toEqual(["x64", "x64"]);
  });

  it("states the Intel Mac memory boundaries the packaging and runtime enforce", async () => {
    const intel = row("Intel Mac memory");
    expect(intel).toContain("run on ONNX Runtime WebAssembly because the native runtime has no Intel Mac build");
    const { nativeBindingShipped } = await import("../server/memory/embedding-runtime.ts");
    expect([nativeBindingShipped("darwin", "x64"), nativeBindingShipped("darwin", "arm64")]).toEqual([false, true]);
    expect(intel).toContain("Intel builds do not include the GEPA learning worker");
    const { GEPA_UNAVAILABLE_TARGETS } = await import("./after-pack.mjs");
    expect(GEPA_UNAVAILABLE_TARGETS).toContain("darwin-x64");
    // No measured figure or result-equality claim the repository cannot back.
    expect(intel).not.toMatch(/\d+ times|same results/);
  });

  it("keeps the memory scale boundary", () => {
    expect(row("Memory scale")).toBe("| Memory scale | Tested for ordinary interactive use. It has not been tuned for sustained high-volume ingestion or constant searching. |");
  });

  it("declares the AGPL licence in package.json", () => {
    expect(JSON.parse(read("package.json")).license).toBe("AGPL-3.0-or-later");
  });
});
