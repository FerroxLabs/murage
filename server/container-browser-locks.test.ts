// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Adapted from OpenMausBot a8ac33f36: the desktop image's workspace script runs every time supervisord restarts the
// Cua driver, and it used to delete Chrome's Singleton locks under a running Chrome. It now clears them once per
// container start (boot id + PID 1 start time). The script is run here as written in the image, with /proc swapped
// for files in a scratch folder.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IMAGE_LAYER_LABEL, managedImageDockerfile, VM_WORKSPACE_GUEST } from "./container-computer.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDirSync(dir); });

const initStat = (start: number) => ["1 (container init) S", ...Array(18).fill(0), start, 0].join(" ");

function prepareScript(dir: string, workspace: string): string {
  const dockerfile = managedImageDockerfile();
  const end = dockerfile.indexOf("> /usr/local/bin/prepare-murage-workspace.sh");
  const start = dockerfile.lastIndexOf("RUN printf", end);
  expect(start).toBeGreaterThan(-1);
  const printf = dockerfile.slice(start + "RUN ".length, end).replaceAll(VM_WORKSPACE_GUEST, workspace)
    .replaceAll("/proc/sys/kernel/random/boot_id", join(dir, "boot-id")).replaceAll("/proc/1/stat", join(dir, "init-stat"));
  const script = join(dir, "prepare.sh");
  execFileSync("/bin/sh", ["-c", `${printf} > '${script}'`], { windowsHide: true });
  return script;
}

describe.skipIf(process.platform === "win32")("desktop browser locks", () => {
  it.each(["PID 1 start time", "boot id"])("survive a Cua driver restart and are cleared when the %s changes", (identity) => {
    const dir = mkdtempSync(join(tmpdir(), "murage-browser-locks-")); dirs.push(dir);
    const home = join(dir, "home"), workspace = join(dir, "workspace");
    mkdirSync(home); mkdirSync(workspace);
    writeFileSync(join(dir, "boot-id"), "synthetic-boot"); writeFileSync(join(dir, "init-stat"), initStat(123));
    const script = prepareScript(dir, workspace);
    const run = () => execFileSync("/bin/sh", [script], { windowsHide: true, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } });
    run();
    const chromium = join(workspace, ".browser-profiles", "chromium");
    const locks = [[join(chromium, "SingletonLock"), "host-4242"], [join(chromium, "SingletonSocket"), "/tmp/socket"], [join(chromium, "SingletonCookie"), "cookie"]] as const;
    for (const [lock, target] of locks) symlinkSync(target, lock);

    run(); // the driver restarts inside the same container: Chrome's live locks stay
    for (const [lock, target] of locks) expect(readlinkSync(lock)).toBe(target);

    if (identity === "boot id") writeFileSync(join(dir, "boot-id"), "next-boot");
    else writeFileSync(join(dir, "init-stat"), initStat(456));
    run(); // a new container start: stale locks go
    for (const [lock] of locks) expect(() => lstatSync(lock)).toThrow();
    expect(existsSync(join(home, ".cache", "murage-browser-locks"))).toBe(true);
  });

  // U-S1 (upstream 0d10dbd31): a home profile the workspace does not fully contain is never deleted. Row ids: N = target already
  // holds files, E = target empty (the copy runs, the source goes), S = the target holds only some of the source.
  describe("home browser profile migration", () => {
    const boot = () => {
      const dir = mkdtempSync(join(tmpdir(), "murage-profile-migrate-")); dirs.push(dir);
      const home = join(dir, "home"), workspace = join(dir, "workspace");
      mkdirSync(join(home, ".config", "chromium"), { recursive: true }); mkdirSync(join(workspace, ".browser-profiles", "chromium"), { recursive: true });
      writeFileSync(join(dir, "boot-id"), "synthetic-boot"); writeFileSync(join(dir, "init-stat"), initStat(123));
      const script = prepareScript(dir, workspace);
      const run = () => execFileSync("/bin/sh", [script], { windowsHide: true, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } });
      const source = join(home, ".config", "chromium"), target = join(workspace, ".browser-profiles", "chromium");
      const everyFile = (root: string): string[] => readdirSync(root, { withFileTypes: true }).flatMap(e => e.isDirectory() ? everyFile(join(root, e.name)) : [join(root, e.name)]);
      const survivors = () => everyFile(workspace).filter(f => !lstatSync(f).isSymbolicLink()).filter(f => readFileSync(f, "utf8") === "signed-in-cookies");
      return { run, source, target, survivors };
    };
    it("N: a non-empty target never costs the home profile its only copy", () => {
      const { run, source, target, survivors } = boot();
      writeFileSync(join(source, "Cookies"), "signed-in-cookies"); writeFileSync(join(target, "Cookies"), "other-profile");
      run();
      expect(survivors()).toHaveLength(1);
      expect(readFileSync(join(target, "Cookies"), "utf8")).toBe("other-profile");
      expect(lstatSync(source).isSymbolicLink()).toBe(true);
      expect(readlinkSync(source)).toBe(target);
    });
    it("S: a target holding only part of the source keeps the rest", () => {
      const { run, source, target, survivors } = boot();
      writeFileSync(join(source, "Cookies"), "signed-in-cookies"); writeFileSync(join(source, "Preferences"), "{}"); writeFileSync(join(target, "Preferences"), "{}");
      run();
      expect(survivors()).toHaveLength(1);
    });
    it("L: a workspace entry that only links back to the home file is not a copy", () => {
      const { run, source, target, survivors } = boot();
      writeFileSync(join(source, "Cookies"), "signed-in-cookies");
      symlinkSync(join(source, "Cookies"), join(target, "Cookies"));
      run();
      expect(survivors()).toHaveLength(1);
    });
    it("A: a workspace profile folder that is the home folder itself is left alone", () => {
      const { run, source, target } = boot();
      const chrome = join(source, "..", "google-chrome");
      rmSync(join(target, ".."), { recursive: true });
      symlinkSync(join(source, ".."), join(target, ".."));
      mkdirSync(chrome); writeFileSync(join(chrome, "Cookies"), "signed-in-cookies");
      try { run(); } catch { /* a script that stops is judged by the data below */ }
      expect(existsSync(join(chrome, "Cookies")) ? readFileSync(join(chrome, "Cookies"), "utf8") : "deleted").toBe("signed-in-cookies");
    });
    it("T: a target folder that is itself a link is never written through or trusted as the copy", () => {
      const { run, source, target, survivors } = boot();
      const elsewhere = join(target, "..", "elsewhere");
      mkdirSync(elsewhere); writeFileSync(join(elsewhere, "Cookies"), "other-profile");
      rmSync(target, { recursive: true }); symlinkSync(elsewhere, target);
      writeFileSync(join(source, "Cookies"), "signed-in-cookies");
      try { run(); } catch { /* a script that stops is judged by the data below */ }
      expect(readFileSync(join(elsewhere, "Cookies"), "utf8")).toBe("other-profile");
      expect(survivors()).toHaveLength(1);
    });
    it("E: an empty target gets the copy and the home folder becomes the link (unchanged behaviour)", () => {
      const { run, source, target, survivors } = boot();
      writeFileSync(join(source, "Cookies"), "signed-in-cookies");
      run();
      expect(readFileSync(join(target, "Cookies"), "utf8")).toBe("signed-in-cookies");
      expect(survivors()).toHaveLength(1);
      expect(readlinkSync(source)).toBe(target);
      run(); // a second start finds the link and changes nothing
      expect(readFileSync(join(target, "Cookies"), "utf8")).toBe("signed-in-cookies");
    });
  });

  it("ships the browser workspace script in the new managed image layer", () => {
    expect(managedImageDockerfile()).toContain(`${IMAGE_LAYER_LABEL}="7"`);
  });
});
