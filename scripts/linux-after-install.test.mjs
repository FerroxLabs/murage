import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { browserBundleSpec } from "../server/browser-bundle-release.ts";
import { linuxDebChromePath, LINUX_APPARMOR_PROFILE_FILE } from "../server/browser-sandbox.ts";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hook = path.join(root, "build", "linux-after-install.sh");
const temporaryDirectories = [];

function fixture() {
  const appRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "murage-deb-upgrade-"));
  temporaryDirectories.push(appRoot);
  const resources = path.join(appRoot, "resources");
  const cuaRoot = path.join(resources, "cua-linux-x64");
  fs.mkdirSync(cuaRoot, { recursive: true, mode: 0o775 });
  for (const directory of [appRoot, resources, cuaRoot]) fs.chmodSync(directory, 0o775);
  for (const executable of ["cua-driver", "cua-cursor-theme"]) {
    fs.writeFileSync(path.join(cuaRoot, executable), "fixture", { mode: 0o664 });
    fs.chmodSync(path.join(cuaRoot, executable), 0o664);
  }
  const x11 = path.join(resources, "cua-x11-x64");
  fs.cpSync(cuaRoot, x11, { recursive: true });
  fs.writeFileSync(path.join(x11, "cua-driver-previous"), "fixture", { mode: 0o664 });
  const chromiumSandbox = path.join(appRoot, "chrome-sandbox");
  fs.writeFileSync(chromiumSandbox, "fixture", { mode: 0o664 });
  fs.chmodSync(chromiumSandbox, 0o664);
  fs.writeFileSync(path.join(resources, "apparmor-profile"), APPARMOR_PROFILE, { mode: 0o644 });
  for (const directory of ["usr/bin", "usr/share/mime", "usr/share/applications"]) fs.mkdirSync(path.join(appRoot, "system", directory), { recursive: true });
  return { appRoot, resources, cuaRoot, chromiumSandbox, link: path.join(appRoot, "system", "usr", "bin", "murage") };
}

// What electron-builder ships in resources/apparmor-profile for Murage: the
// deb's appArmorProfile template, which has no macros to expand.
const APPARMOR_TEMPLATE = path.join(root, "build", "linux-apparmor-profile.tpl");
const APPARMOR_PROFILE = fs.readFileSync(APPARMOR_TEMPLATE, "utf8");

/** Stand-ins for the system tools the default hook calls. Each logs its name
 *  and arguments; update-alternatives also notes whether the link existed. */
function fakeTools(appRoot, { exit = 0, only = ["update-alternatives", "update-mime-database", "update-desktop-database"] } = {}) {
  const tools = path.join(appRoot, "tools");
  fs.mkdirSync(tools);
  const logFile = path.join(appRoot, "tools.log");
  for (const name of only) {
    const probe = name === "update-alternatives" ? ` link=$( [ -e "$2" ] || [ -L "$2" ] && echo present || echo absent)` : "";
    fs.writeFileSync(path.join(tools, name), `#!/bin/sh\necho "${name} $*${probe}" >> "${logFile}"\nexit ${exit}\n`, { mode: 0o755 });
  }
  return () => { try { return fs.readFileSync(logFile, "utf8").trim().split("\n"); } catch { return []; } };
}

/** A stand-in AppArmor: a profile directory and an apparmor_parser that logs
 *  its arguments and refuses the dry run when asked to. */
function fakeAppArmor(appRoot, { dryRunExit = 0 } = {}) {
  const directory = path.join(appRoot, "apparmor.d");
  fs.mkdirSync(directory);
  const parser = path.join(appRoot, "apparmor_parser");
  fs.writeFileSync(parser, `#!/bin/sh\necho "$*" >> "${path.join(appRoot, "parser.log")}"\ncase "$*" in *--skip-kernel-load*) exit ${dryRunExit};; esac\nexit 0\n`, { mode: 0o755 });
  const log = () => { try { return fs.readFileSync(path.join(appRoot, "parser.log"), "utf8").trim().split("\n"); } catch { return []; } };
  return { directory, log };
}

function runHook(appRoot) {
  return spawnSync("/bin/sh", [hook], {
    encoding: "utf8",
    env: { ...process.env, MURAGE_POSTINSTALL_TEST_ROOT: appRoot },
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    removeTempDirSync(directory);
  }
});

it("targets the packaged product directory rather than the upstream brand", () => {
  const productName = /^productName: (.+)$/m.exec(fs.readFileSync(path.join(root, "electron-builder.yml"), "utf8"))?.[1];
  const installRoot = /^  APP_ROOT=(.+)$/m.exec(fs.readFileSync(hook, "utf8"))?.[1];
  expect(productName).toBe("Murage");
  expect(installRoot).toBe(`/opt/${productName}`);
});

/** Each `profile NAME PATH flags=(...) { ... }` block of an AppArmor file. */
function profiles(text) {
  return [...text.matchAll(/^profile (\S+) (\S+) flags=\(([^)]*)\) \{\n([\s\S]*?)^\}/gm)]
    .map(([, name, attach, flags, body]) => ({ name, attach, flags, rules: body.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#")) }));
}

describe("Linux AppArmor profile", () => {
  const config = parse(fs.readFileSync(path.join(root, "electron-builder.yml"), "utf8"));

  it("is the profile the deb ships, through electron-builder's appArmorProfile", () => {
    expect(config.deb?.appArmorProfile).toBe("build/linux-apparmor-profile.tpl");
    // electron-builder expands ${name} macros and throws on unknown ones.
    expect(APPARMOR_PROFILE).not.toMatch(/\$\{|<%=/);
    expect(APPARMOR_PROFILE.startsWith("abi <abi/4.0>,\ninclude <tunables/global>\n")).toBe(true);
  });

  it("names Murage, the bundled Chrome and bwrap, each allowed user namespaces and nothing confined", () => {
    const chrome = `/opt/Murage/resources/browser-engine/${browserBundleSpec("linux-x64").chrome.executable}`;
    expect(linuxDebChromePath()).toBe(chrome);
    expect(profiles(APPARMOR_PROFILE)).toEqual([
      { name: "murage", attach: "/opt/Murage/murage", flags: "unconfined", rules: ["userns,", "include if exists <local/murage>"] },
      { name: "murage-browser", attach: chrome, flags: "unconfined", rules: ["userns,", "include if exists <local/murage-browser>"] },
      { name: "murage-cage-bwrap", attach: "/opt/Murage/resources/cage/bwrap", flags: "unconfined", rules: ["userns,", "include if exists <local/murage-cage-bwrap>"] },
    ]);
  });

  it("attaches to the paths the deb installs, which the after-install hook and the browser's message name", () => {
    const productName = /^productName: (.+)$/m.exec(fs.readFileSync(path.join(root, "electron-builder.yml"), "utf8"))?.[1];
    const executable = config.linux.executableName;
    for (const { attach } of profiles(APPARMOR_PROFILE)) expect(attach.startsWith(`/opt/${productName}/`)).toBe(true);
    expect(profiles(APPARMOR_PROFILE)[0].attach).toBe(`/opt/${productName}/${executable}`);
    expect(fs.readFileSync(hook, "utf8")).toContain("target=$directory/murage\n");
    expect(LINUX_APPARMOR_PROFILE_FILE).toBe(`/etc/apparmor.d/${executable}`);
    // The bundled browser's directory name is what extraResources stages it as.
    expect(config.linux.extraResources.some((entry) => entry.to === "browser-engine")).toBe(true);
  });

  const parser = ["/usr/sbin/apparmor_parser", "/sbin/apparmor_parser"].find((file) => fs.existsSync(file));
  it.skipIf(!parser)("parses with this system's AppArmor", () => {
    const result = spawnSync(parser, ["--skip-kernel-load", "--skip-cache", "--debug", APPARMOR_TEMPLATE], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  });
});

describe("Linux package dependencies", () => {
  const config = parse(fs.readFileSync(path.join(root, "electron-builder.yml"), "utf8"));
  // What electron-builder 26 declares for a deb when `depends` is unset.
  // Setting `deb.depends` replaces this list, so every entry must stay.
  const electronBuilderDefaults = ["libgtk-3-0", "libnotify4", "libnss3", "libxss1", "libxtst6", "xdg-utils", "libatspi2.0-0", "libuuid1", "libsecret-1-0"];

  it("keeps electron-builder's default deb dependencies", () => {
    const depends = config.deb?.depends ?? electronBuilderDefaults;
    for (const name of electronBuilderDefaults) expect(depends, name).toContain(name);
  });

  it("declares the sound and GPU buffer libraries the Electron binary links against", () => {
    // The binary's NEEDED entries include libasound.so.2 and libgbm.so.1, and
    // nothing in the default list pulls either in on a minimal Ubuntu 24.04
    // (asound) or 22.04 (both). Ubuntu 24.04 renamed the ALSA package for the
    // 64-bit time_t transition, so the alternative keeps 22.04 and Debian 12
    // resolving too.
    const depends = config.deb?.depends ?? electronBuilderDefaults;
    expect(depends).toContain("libasound2t64 | libasound2");
    expect(depends).toContain("libgbm1");
  });

  it("builds no Linux package format whose dependencies are left undeclared", () => {
    const targets = config.linux.target.map((entry) => (typeof entry === "string" ? entry : entry.target));
    // AppImage bundles nothing from the system package manager; a new rpm or
    // pacman target needs its own depends list before it ships.
    for (const target of targets) expect(["AppImage", "deb"], target).toContain(target);
  });
});

describe.skipIf(process.platform !== "linux")("Linux DEB upgrade hook", () => {
  it("repairs legacy directory and executable modes idempotently", () => {
    const { appRoot, resources, cuaRoot, chromiumSandbox } = fixture();

    for (let pass = 0; pass < 2; pass += 1) {
      const result = runHook(appRoot);
      expect(result.status, result.stderr).toBe(0);
      const x11 = path.join(resources, "cua-x11-x64");
      for (const name of ["cua-driver", "cua-driver-previous", "cua-cursor-theme"]) {
        expect(fs.lstatSync(path.join(x11, name)).mode & 0o777).toBe(0o755);
      }
      for (const directory of [appRoot, resources, cuaRoot, x11]) {
        expect(fs.lstatSync(directory).mode & 0o777).toBe(0o755);
      }
      for (const executable of ["cua-driver", "cua-cursor-theme"]) {
        expect(fs.lstatSync(path.join(cuaRoot, executable)).mode & 0o777).toBe(0o755);
      }
      expect(fs.lstatSync(chromiumSandbox).mode & 0o7777).toBe(0o4755);
    }
  });

  // A restarted Murage needs user namespaces; on Ubuntu 24.04 only a program
  // under its own AppArmor profile gets them. The package ships that profile.
  it("installs and loads Murage's AppArmor profile where AppArmor can use it", () => {
    const { appRoot, resources } = fixture();
    const apparmor = fakeAppArmor(appRoot);
    for (let pass = 0; pass < 2; pass += 1) {
      const result = runHook(appRoot);
      expect(result.status, result.stderr).toBe(0);
      const target = path.join(apparmor.directory, "murage");
      expect(fs.readFileSync(target, "utf8")).toBe(APPARMOR_PROFILE);
      expect(fs.lstatSync(target).mode & 0o777).toBe(0o644);
    }
    const dryRun = `--skip-kernel-load --debug ${path.join(resources, "apparmor-profile")}`;
    const load = `--replace --write-cache --skip-read-cache ${path.join(apparmor.directory, "murage")}`;
    expect(apparmor.log()).toEqual([dryRun, load, dryRun, load]);
  });

  it("still installs, without the profile, where AppArmor cannot use it", () => {
    const { appRoot } = fixture();
    const apparmor = fakeAppArmor(appRoot, { dryRunExit: 1 });
    const result = runHook(appRoot);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(apparmor.directory, "murage"))).toBe(false);
    expect(apparmor.log()).toHaveLength(1);
  });

  it("still installs where there is no AppArmor at all", () => {
    const { appRoot, chromiumSandbox } = fixture();
    const result = runHook(appRoot);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.lstatSync(chromiumSandbox).mode & 0o7777).toBe(0o4755);
  });

  it("replaces a symlink planted where the profile goes instead of writing through it", () => {
    const { appRoot } = fixture();
    const apparmor = fakeAppArmor(appRoot);
    const outside = path.join(appRoot, "outside.txt");
    fs.writeFileSync(outside, "keep");
    fs.symlinkSync(outside, path.join(apparmor.directory, "murage"));
    const result = runHook(appRoot);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(outside, "utf8")).toBe("keep");
    expect(fs.lstatSync(path.join(apparmor.directory, "murage")).isSymbolicLink()).toBe(false);
  });

  // What electron-builder's default after-install does and this hook replaces.
  it("puts murage on PATH through update-alternatives and refreshes the MIME and desktop databases", () => {
    const { appRoot, link } = fixture();
    const log = fakeTools(appRoot);
    for (let pass = 0; pass < 2; pass += 1) expect(runHook(appRoot).status).toBe(0);
    const install = `update-alternatives --install ${link} murage ${path.join(appRoot, "murage")} 100 link=absent`;
    const mime = `update-mime-database ${path.join(appRoot, "system", "usr", "share", "mime")}`;
    const desktop = `update-desktop-database ${path.join(appRoot, "system", "usr", "share", "applications")}`;
    expect(log()).toEqual([install, mime, desktop, install, mime, desktop]);
  });

  it("replaces an earlier plain murage link so update-alternatives can own it", () => {
    const { appRoot, link, chromiumSandbox } = fixture();
    fs.symlinkSync(chromiumSandbox, link);
    const log = fakeTools(appRoot, { only: ["update-alternatives"] });
    expect(runHook(appRoot).status).toBe(0);
    expect(log()).toEqual([`update-alternatives --install ${link} murage ${path.join(appRoot, "murage")} 100 link=absent`]);
  });

  it("links murage directly where there is no update-alternatives, or it fails", () => {
    for (const tools of [null, { exit: 1 }]) {
      const { appRoot, link } = fixture();
      if (tools) fakeTools(appRoot, tools);
      const result = runHook(appRoot);
      // A failing database refresh never fails the install either.
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readlinkSync(link)).toBe(path.join(appRoot, "murage"));
    }
  });

  it("leaves removal to electron-builder's default after-remove, which unregisters the link", () => {
    const config = parse(fs.readFileSync(path.join(root, "electron-builder.yml"), "utf8"));
    expect(config.deb?.afterRemove).toBeUndefined();
    expect(config.linux?.afterRemove).toBeUndefined();
  });

  it("refuses to follow a replaced package directory symlink", () => {
    const { appRoot, resources } = fixture();
    const external = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "murage-deb-external-"));
    temporaryDirectories.push(external);
    fs.chmodSync(external, 0o777);
    removeTempDirSync(resources);
    fs.symlinkSync(external, resources, "dir");

    const result = runHook(appRoot);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("missing or unsafe");
    expect(fs.lstatSync(external).mode & 0o777).toBe(0o777);
  });

  it("fails the install when a bundled executable is missing", () => {
    const { appRoot, cuaRoot } = fixture();
    fs.unlinkSync(path.join(cuaRoot, "cua-driver"));

    const result = runHook(appRoot);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("package executable is missing or unsafe");
  });

  it("fails the install when the Chromium sandbox is replaced by a symlink", () => {
    const { appRoot, chromiumSandbox } = fixture();
    const external = path.join(appRoot, "external-sandbox");
    fs.writeFileSync(external, "fixture", { mode: 0o755 });
    fs.unlinkSync(chromiumSandbox);
    fs.symlinkSync(external, chromiumSandbox, "file");

    const result = runHook(appRoot);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Chromium sandbox is missing or unsafe");
  });

  it("rejects a test override outside the private temporary root", () => {
    const result = runHook(root);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must stay under /tmp");
  });

  it("resolves the test root before applying the temporary-directory boundary", () => {
    const temporaryRoot = fs.realpathSync(os.tmpdir());
    const { appRoot } = fixture();
    const alias = path.join(appRoot, "outside");
    fs.symlinkSync(root, alias, "dir");
    // MAIN RULING INT-CONFLICT-DEFAULT ee4462be6e / 69586260b8: retain traversal and symlink refusal witnesses.
    for (const escaped of [
      `${temporaryRoot}${path.sep}${path.relative(temporaryRoot, root)}`,
      path.join(appRoot, "..", path.basename(appRoot), "outside"),
    ]) {
      const result = runHook(escaped);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("must stay under /tmp");
    }
  });
});
