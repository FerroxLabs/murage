import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { README_NOTICE_PHRASES, STDIO_PATCH_PACKAGE_VERSION, VENDOR_SETS, VENDOR_TARGETS, parseVendorBuildArgs, reportedEngineVersion, stampPackageVersion, vendorAssetName, vendorAssetUrl, vendorTag, vendorVersion, verifyReadmeNotice, verifyVendorPatch } from "./build-browser-vendor.mjs";
import { checkVendorEngineOutput, pinnedDesktopAsset } from "./check-vendor-engine-version.mjs";
import { cloudHomeReleaseAsset, agentBrowserVersionOutputAccepted } from "../server/browser-engine-release.ts";

const browser = (name) => readFileSync(new URL(`../third_party/browser/${name}`, import.meta.url));

describe("reviewed browser vendor build (0.45.0-omb.1; history: omb.2, Windows omb.3, linux-x64 omb.4)", () => {
  it("pins every patch to its committed bytes and refuses changed bytes", () => {
    const token = browser("patches/murage-control-token.fix1.patch");
    expect(() => verifyVendorPatch("token036", token)).not.toThrow();
    expect(() => verifyVendorPatch("token036", Buffer.concat([token, Buffer.from("\n")]))).toThrow(/SHA-256/);
    expect(() => verifyVendorPatch("token0381", browser("patches/murage-control-token.v0381.patch"))).not.toThrow();
    expect(() => verifyVendorPatch("stdio", browser("agent-browser-windows-stdio.patch"))).not.toThrow();
    const noConsole = browser("patches/murage-windows-no-console.patch");
    expect(() => verifyVendorPatch("noconsole", noConsole)).not.toThrow();
    expect(() => verifyVendorPatch("noconsole", Buffer.concat([noConsole, Buffer.from("\n")]))).toThrow(/SHA-256/);
    const token0450 = browser("patches/murage-control-token.v0450.patch");
    expect(() => verifyVendorPatch("token0450", token0450)).not.toThrow();
    expect(() => verifyVendorPatch("token0450", Buffer.concat([token0450, Buffer.from("\n")]))).toThrow(/SHA-256/);
    const noConsole0450 = browser("patches/murage-windows-no-console.v0450.patch");
    expect(() => verifyVendorPatch("noconsole0450", noConsole0450)).not.toThrow();
    expect(() => verifyVendorPatch("noconsole0450", Buffer.concat([noConsole0450, Buffer.from("\n")]))).toThrow(/SHA-256/);
    const noAdvisory = browser("patches/murage-no-chrome-advisory.v0450.patch");
    expect(() => verifyVendorPatch("noadvisory0450", noAdvisory)).not.toThrow();
    expect(noAdvisory.toString("utf8")).toContain('AGENT_BROWSER_CHROME_ADVISORY');
    expect(() => verifyVendorPatch("noadvisory0450", Buffer.concat([noAdvisory, Buffer.from("\n")]))).toThrow(/SHA-256/);
  });

  it("the 0.45.0 no-console patch reaches upstream's own Windows Chrome spawn (CreateProcessW), not a dead Command", () => {
    const text = browser("patches/murage-windows-no-console.v0450.patch").toString("utf8");
    for (const site of ["cdp/windows_process.rs", "cdp/lightpanda.rs", "recording.rs", "providers.rs", "stream/dashboard.rs", "stream/chat.rs", "webdriver/appium.rs", "no_console.rs"]) expect(text).toContain(`b/cli/src/native/${site}`);
    expect(text).toContain("+                EXTENDED_STARTUPINFO_PRESENT | crate::native::no_console::CREATE_NO_WINDOW,");
    expect(text).not.toContain("b/cli/src/native/cdp/chrome.rs");
  });

  it("the no-console patch mentions the expected files and flag", () => {
    const text = browser("patches/murage-windows-no-console.patch").toString("utf8");
    for (const site of ["cdp/chrome.rs", "cdp/lightpanda.rs", "recording.rs", "providers.rs", "stream/dashboard.rs", "stream/chat.rs", "webdriver/appium.rs"]) expect(text).toContain(`b/cli/src/native/${site}`);
    expect(text).toContain("0x0800_0000"); // CREATE_NO_WINDOW
    expect(text).toContain("hide_std(&mut cmd)");
  });

  it("linux-x64 alone is revision omb.4 (own tag and asset); the rest of 0.36.0 stays omb.2/omb.3", () => {
    expect(vendorVersion("0.36.0", "linux-x64")).toBe("0.36.0-omb.4");
    expect(vendorTag("0.36.0", "linux-x64")).toBe("browser-engine-v0.36.0-omb.4");
    expect(vendorAssetName("0.36.0", "linux-x64")).toBe("agent-browser-linux-x64-0.36.0-omb.4");
    for (const target of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-musl-arm64", "linux-musl-x64"]) expect(vendorVersion("0.36.0", target)).toBe("0.36.0-omb.2");
  });
  it("Windows alone is revision omb.3; every other target stays omb.2 apart from linux-x64 (omb.4)", () => {
    expect(vendorVersion("0.36.0", "win32-x64")).toBe("0.36.0-omb.3");
    expect(vendorTag("0.36.0", "win32-x64")).toBe("browser-engine-v0.36.0-omb.3");
    for (const target of VENDOR_SETS["0.36.0"].targets.filter((t) => t !== "win32-x64" && t !== "linux-x64")) expect(vendorVersion("0.36.0", target)).toBe("0.36.0-omb.2");
    expect(vendorVersion("0.38.1", "linux-x64")).toBe("0.38.1-omb.2");
  });

  it("applies the stdio patch before the control-token patch on Windows only", () => {
    expect(VENDOR_SETS["0.36.0"].patches("win32-x64")).toEqual(["stdio", "token036", "noconsole"]);
    for (const target of VENDOR_SETS["0.36.0"].targets.filter((t) => t !== "win32-x64")) expect(VENDOR_SETS["0.36.0"].patches(target)).toEqual(["token036"]);
    expect(VENDOR_SETS["0.38.1"].patches("linux-x64")).toEqual(["token0381"]);
  });

  it("covers all seven desktop targets and the two Cloud home targets", () => {
    expect([...VENDOR_SETS["0.36.0"].targets].sort()).toEqual(Object.keys(VENDOR_TARGETS).sort());
    expect(VENDOR_SETS["0.38.1"].targets).toEqual(["linux-arm64", "linux-x64"]);
    expect(vendorAssetName("0.36.0", "win32-x64")).toBe("agent-browser-win32-x64-0.36.0-omb.3.exe");
    expect(vendorAssetUrl("0.38.1", "linux-x64")).toBe("https://github.com/FerroxLabs/murage/releases/download/browser-engine-v0.38.1-omb.2/agent-browser-linux-x64-0.38.1-omb.2");
  });

  it("0.45.0 is one revision (omb.1) for every target, desktop and Cloud home alike, without the stdio patch", () => {
    expect([...VENDOR_SETS["0.45.0"].targets].sort()).toEqual(Object.keys(VENDOR_TARGETS).sort());
    for (const target of VENDOR_SETS["0.45.0"].targets) {
      expect(vendorVersion("0.45.0", target)).toBe("0.45.0-omb.1");
      expect(vendorTag("0.45.0", target)).toBe("browser-engine-v0.45.0-omb.1");
      expect(reportedEngineVersion("0.45.0", target)).toBe("0.45.0");
      expect(VENDOR_SETS["0.45.0"].patches(target)).toEqual(target === "win32-x64" ? ["token0450", "noconsole0450", "noadvisory0450"] : ["token0450", "noadvisory0450"]);
    }
    expect(VENDOR_SETS["0.45.0"].source.commit).toBe("f0a98351ec920bd826b22c98dacf8414f04b9832");
    expect(vendorAssetName("0.45.0", "win32-x64")).toBe("agent-browser-win32-x64-0.45.0-omb.1.exe");
    expect(vendorAssetUrl("0.45.0", "linux-arm64")).toBe("https://github.com/FerroxLabs/murage/releases/download/browser-engine-v0.45.0-omb.1/agent-browser-linux-arm64-0.45.0-omb.1");
    expect(parseVendorBuildArgs(["--set", "0.45.0", "--target", "darwin-x64", "--output", "/tmp/new"])).toEqual({ set: "0.45.0", target: "darwin-x64", output: "/tmp/new" });
  });

  it("0.45.1 is prepared with its own rebased patches and is not what the app pins", () => {
    for (const target of VENDOR_SETS["0.45.1"].targets) {
      const patches = VENDOR_SETS["0.45.1"].patches(target);
      expect(patches).toEqual(target === "win32-x64" ? ["token0451", "noconsole0451", "noadvisory0451", "statename0451"] : ["token0451", "noadvisory0451", "statename0451"]);
      expect(vendorAssetUrl("0.45.1", target)).toContain("/browser-engine-v0.45.1-omb.2/agent-browser-");
    }
    for (const [name, file] of [["token0451", "murage-control-token"], ["noconsole0451", "murage-windows-no-console"], ["noadvisory0451", "murage-no-chrome-advisory"], ["statename0451", "murage-session-file-name"]]) {
      expect(() => verifyVendorPatch(name, browser(`patches/${file}.v0451.patch`))).not.toThrow();
    }
    const noConsole = browser("patches/murage-windows-no-console.v0451.patch").toString("utf8");
    expect(noConsole).toContain("+                EXTENDED_STARTUPINFO_PRESENT | crate::native::no_console::CREATE_NO_WINDOW,");
    expect(browser("patches/murage-no-chrome-advisory.v0451.patch").toString("utf8")).toContain('AGENT_BROWSER_CHROME_ADVISORY');
  });

  it("the 0.45.1 engine saves a session under 0.45.0's file name on every target", () => {
    const text = browser("patches/murage-session-file-name.v0451.patch");
    expect(() => verifyVendorPatch("statename0451", Buffer.concat([text, Buffer.from("\n")]))).toThrow(/SHA-256/);
    const lines = text.toString("utf8").split("\n");
    expect(lines).toContain('-    Ok(format!("v2@.{}.{}", session_name, session_id))');
    expect(lines).toContain('+    Ok(format!("{}-{}", session_name, session_id))');
    expect(lines).toContain('+            fname.starts_with(&prefix)');
    for (const target of VENDOR_SETS["0.45.1"].targets) expect(VENDOR_SETS["0.45.1"].patches(target).at(-1)).toBe("statename0451");
  });

  it("parses only a full, absolute, known invocation", () => {
    expect(parseVendorBuildArgs(["--set", "0.36.0", "--target", "linux-x64", "--output", "/tmp/new"])).toEqual({ set: "0.36.0", target: "linux-x64", output: "/tmp/new" });
    expect(() => parseVendorBuildArgs(["--set", "0.38.1", "--target", "darwin-arm64", "--output", "/tmp/new"])).toThrow(/does not build/);
    expect(() => parseVendorBuildArgs(["--set", "0.36.0", "--target", "linux-x64", "--output", "relative"])).toThrow(/Usage/);
  });

  it("the Windows build reports its own vendor revision, derived from the vendor set", () => {
    expect(reportedEngineVersion("0.36.0", "win32-x64")).toBe("0.36.0-omb.3");
    expect(reportedEngineVersion("0.36.0", "linux-x64")).toBe("0.36.0");
    expect(reportedEngineVersion("0.38.1", "linux-x64")).toBe("0.38.1");
    const cargoToml = `[package]\nname = "agent-browser"\nversion = "${STDIO_PATCH_PACKAGE_VERSION}"\nedition = "2021"\n`;
    expect(stampPackageVersion(cargoToml, STDIO_PATCH_PACKAGE_VERSION, "0.36.0-omb.9")).toContain('name = "agent-browser"\nversion = "0.36.0-omb.9"\n');
    expect(() => stampPackageVersion("no package here", STDIO_PATCH_PACKAGE_VERSION, "x")).toThrow(/exactly one/);
    expect(() => stampPackageVersion(cargoToml + cargoToml, STDIO_PATCH_PACKAGE_VERSION, "x")).toThrow(/exactly one/);
    // the inherited patch still carries the text the build replaces
    expect(browser("agent-browser-windows-stdio.patch").toString("utf8")).toContain(`+version = "${STDIO_PATCH_PACKAGE_VERSION}"`);
  });

  it("smoke version gate: an engine Murage would refuse never passes (omb.1 Windows regression)", () => {
    const win = { set: "0.45.1", target: "win32-x64" };
    expect(() => checkVendorEngineOutput({ ...win, output: "agent-browser 0.36.0-omb.3" })).toThrow(/launch check would refuse/);
    expect(() => checkVendorEngineOutput({ ...win, output: "agent-browser 0.45.1-omb.2" })).toThrow(/expected "agent-browser 0.45.1"/);
    expect(() => checkVendorEngineOutput({ ...win, output: "agent-browser 0.44.0" })).toThrow(/launch check would refuse/);
    expect(() => checkVendorEngineOutput({ ...win, output: "agent-browser 0.45.1" })).not.toThrow();
    expect(() => checkVendorEngineOutput({ set: "0.45.1", target: "linux-musl-x64", output: "agent-browser 0.45.1" })).not.toThrow();
    expect(() => checkVendorEngineOutput({ set: "0.45.1", target: "linux-x64", output: "agent-browser 0.45.1" })).not.toThrow();
    expect(() => checkVendorEngineOutput({ set: "0.45.1", target: "linux-x64", output: "agent-browser 0.38.1" })).toThrow();
    expect(() => checkVendorEngineOutput({ set: "0.45.0", target: "linux-x64", output: "agent-browser 0.45.0" })).toThrow(/pinned linux-x64 asset is 0.45.1-omb.2/);
    // builds of the sets the pins left are refused, as Murage's launch check would refuse them
    expect(() => checkVendorEngineOutput({ set: "0.36.0", target: "win32-x64", output: "agent-browser 0.36.0-omb.3" })).toThrow(/pinned win32-x64 asset is 0.45.1-omb.2/);
    expect(() => checkVendorEngineOutput({ set: "0.36.0", target: "linux-musl-x64", output: "agent-browser 0.36.0" })).toThrow();
    expect(() => checkVendorEngineOutput({ set: "0.38.1", target: "linux-x64", output: "agent-browser 0.38.1" })).toThrow(/pinned Cloud home engine is 0.45.0-omb.1/);
    // the same comparison the launch check runs, on the pinned Windows asset
    expect(agentBrowserVersionOutputAccepted("agent-browser 0.36.0-omb.3", pinnedDesktopAsset("win32-x64"))).toBe(false);
    expect(agentBrowserVersionOutputAccepted(`agent-browser ${pinnedDesktopAsset("win32-x64").version}`, pinnedDesktopAsset("win32-x64"))).toBe(true);
  });

  it("a 0.45.1 build passes the smoke on all seven targets while the Cloud home stays on 0.45.0", () => {
    expect(cloudHomeReleaseAsset("x64").version).toBe("0.45.0-omb.1");
    for (const target of VENDOR_SETS["0.45.1"].targets) {
      expect(() => checkVendorEngineOutput({ set: "0.45.1", target, output: "agent-browser 0.45.1" })).not.toThrow();
      expect(() => checkVendorEngineOutput({ set: "0.45.1", target, output: "agent-browser 0.45.0" })).toThrow();
    }
  });

  it("pin gate: the README carries the Apache-2.0 modification notice and the no-longer-Vercel statement", () => {
    expect(() => verifyReadmeNotice(readFileSync(new URL("../third_party/browser/README.md", import.meta.url), "utf8"))).not.toThrow();
    for (const phrase of README_NOTICE_PHRASES) expect(() => verifyReadmeNotice("unrelated text")).toThrow(/missing the required notice/);
    expect(() => verifyReadmeNotice(readFileSync(new URL("../third_party/browser/README.md", import.meta.url), "utf8").replace("no longer the official Vercel", ""))).toThrow(/no longer the official Vercel/);
  });
});

for (const target of VENDOR_SETS["0.45.1"].targets) {
  it(`the pinned build's declared output passes Murage's launch check: ${target}`, () => {
    const assets = [["0.45.1", pinnedDesktopAsset(target)]];
    if (target === "linux-x64" || target === "linux-arm64") assets.push(["0.45.0", cloudHomeReleaseAsset(target === "linux-arm64" ? "arm64" : "x64")]);
    for (const [set, asset] of assets) {
      expect(asset.version).toBe(vendorVersion(set, target));
      expect(agentBrowserVersionOutputAccepted(`agent-browser ${reportedEngineVersion(set, target)}`, asset)).toBe(true);
      for (const old of ["0.36.0", "0.36.0-omb.3", "0.38.1", "0.44.0"]) expect(agentBrowserVersionOutputAccepted(`agent-browser ${old}`, asset)).toBe(false);
    }
  });
}
it("the Cloud home pins stay on the published 0.45.0-omb.1; the desktop pins are unfilled 0.45.1-omb.2", () => {
  const home = { x64: "a8265e3af1c76615ac360b97e18b4d3253abac815111c4363cb7c2299049d0d5", arm64: "22037ef1f8457105e9ebd5ca908803ff67a72ee1ed5b94cda831adec489c8bb2" };
  const size = { x64: 23485056, arm64: 20595984 };
  for (const arch of ["x64", "arm64"]) {
    const desktop = pinnedDesktopAsset(`linux-${arch}`), cloud = cloudHomeReleaseAsset(arch);
    expect({ sha256: cloud.sha256, bytes: cloud.bytes, url: cloud.url, version: cloud.version }).toEqual({ sha256: home[arch], bytes: size[arch], version: "0.45.0-omb.1",
      url: `https://github.com/FerroxLabs/murage/releases/download/browser-engine-v0.45.0-omb.1/agent-browser-linux-${arch}-0.45.0-omb.1` });
    expect({ sha256: desktop.sha256, bytes: desktop.bytes, version: desktop.version }).toEqual({ sha256: "0".repeat(64), bytes: 0, version: "0.45.1-omb.2" });
  }
});
it("checks the Cloud arm64 smoke output and refuses old revisions", () => {
  const build = { set: "0.45.1", target: "linux-arm64" };
  expect(() => checkVendorEngineOutput({ ...build, output: "agent-browser 0.45.1" })).not.toThrow();
  for (const output of ["agent-browser 0.45.0", "agent-browser 0.38.1", "agent-browser 0.38.1-omb.2", "agent-browser 0.44.0"]) {
    expect(() => checkVendorEngineOutput({ ...build, output })).toThrow();
  }
});

describe("packaged linux-x64 engine is built inside the glibc floor image", () => {
  const workflow = readFileSync(new URL("../.github/workflows/build-browser-vendor.yml", import.meta.url), "utf8");
  const floorScript = readFileSync(new URL("./build-browser-vendor-floor.sh", import.meta.url), "utf8");
  const matrices = [...workflow.matchAll(/matrix='(\{"include":.*?\]\})'/g)].map((m) => JSON.parse(m[1]));
  const matrix = matrices.find((m) => m.include.length > 1 && m.include.some((item) => item.set === "0.36.0"));
  const entry = (set, target) => matrix.include.find((item) => item.set === set && item.target === target);

  it("routes the desktop linux-x64 build through the floor script and no other target", () => {
    expect(entry("0.36.0", "linux-x64").floor).toBe(true);
    for (const item of matrix.include) if (!(item.set === "0.36.0" && item.target === "linux-x64")) expect(item.floor).toBeUndefined();
    expect(workflow).toContain('if: "!matrix.floor"');
    expect(workflow).toMatch(/if: matrix\.floor\n\s+shell: bash\n\s+run: bash scripts\/build-browser-vendor-floor\.sh /);
  });

  it("the single-asset marker supports exactly win32-x64 and linux-x64, and linux-x64 keeps the floor build and smoke", () => {
    expect(workflow).toContain('case "$only" in ""|win32-x64|linux-x64) ;;');
    const single = matrices.filter((m) => m.include.length === 1);
    expect(single.map((m) => m.include[0].target).sort()).toEqual(["linux-x64", "win32-x64"]);
    const linux = single.find((m) => m.include[0].target === "linux-x64").include[0];
    expect(linux).toEqual({ set: "0.36.0", target: "linux-x64", runner: "ubuntu-22.04", smoke: true, floor: true });
    expect(linux).toEqual(entry("0.36.0", "linux-x64"));
    const win = single.find((m) => m.include[0].target === "win32-x64").include[0];
    expect(win).toEqual({ set: "0.36.0", target: "win32-x64", runner: "ubuntu-22.04", smoke: false, apt: "gcc-mingw-w64-x86-64" });
  });

  it("the linux-x64 single-asset run creates (or updates, DRAFT only) its own omb.4 release like the win32-x64 omb.3 one", () => {
    expect(workflow).toContain('linux-x64) rev="omb.4"; ext="";;');
    expect(workflow).toContain('release $tag exists and is not a DRAFT: refusing');
    expect(workflow).not.toContain('must list $bin exactly once');
    expect(workflow).toContain('"0.36.0:omb.2:5" "0.36.0:omb.3:1" "0.36.0:omb.4:1"');
    expect(workflow).toContain("needs.gate.outputs.only == 'linux-x64' && needs.smoke-windows.result == 'skipped'");
  });

  it.each(["0.45.0", "0.45.1"])("the set: %s marker builds all seven targets once, linux-x64 in the floor image, and creates no release", (set) => {
    const matrix045 = matrices.find((m) => m.include.some((item) => item.set === set));
    expect(matrix045.include.every((item) => item.set === set)).toBe(true);
    expect(matrix045.include.map((item) => item.target).sort()).toEqual(Object.keys(VENDOR_TARGETS).sort());
    for (const item of matrix045.include) {
      expect(item.floor).toBe(item.target === "linux-x64" ? true : undefined);
      expect(item.runner).toBe(matrix.include.find((old) => old.set === "0.36.0" && old.target === item.target).runner);
    }
    expect(workflow).toContain('case "$set_" in ""|0.45.0|0.45.1) ;;');
    expect(workflow).toContain("set: and only: cannot be combined");
    const checksums = workflow.slice(workflow.indexOf("  set-checksums:"));
    expect(checksums).not.toMatch(/gh release|contents: write/);
    expect(workflow).toContain("name: vendor-${{ needs.gate.outputs.set || '0.36.0' }}-win32-x64");
  });

  // The release job never runs for a set: build; only the checksums artifact does. The gate decides that (go=false), because
  // the draft-release job body is pinned by the release capability audit and must stay byte-identical to its review.
  it("the real gate step gives a set: run build=true but go=false, so draft-release is skipped and nothing else is", () => {
    const jobs = parse(workflow).jobs;
    const gate = (marker) => {
      const dir = mkdtempSync(join(tmpdir(), "vendor-gate-"));
      try {
        mkdirSync(join(dir, "third_party/browser/patches"), { recursive: true });
        if (marker !== null) {
          writeFileSync(join(dir, "third_party/browser/VENDOR_BUILD"), marker);
          writeFileSync(join(dir, "third_party/browser/patches/murage-control-token.fix1.patch"), "");
        }
        writeFileSync(join(dir, "step.sh"), jobs.gate.steps.find((step) => step.id === "g").run);
        writeFileSync(join(dir, "out"), "");
        // GitHub runs a `shell: bash` step as: bash --noprofile --norc -eo pipefail {0}
        execFileSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "step.sh"], { cwd: dir, env: { ...process.env, GITHUB_OUTPUT: join(dir, "out") }, stdio: "pipe" });
        const out = Object.fromEntries(readFileSync(join(dir, "out"), "utf8").trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
        return { build: out.build, go: out.go, set: out.set };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    expect(gate("set: 0.45.0\n")).toEqual({ build: "true", go: "false", set: "0.45.0" });
    expect(gate("set: 0.45.1\n")).toEqual({ build: "true", go: "false", set: "0.45.1" });
    expect(() => gate("set: 0.45.2\n")).toThrow();
    expect(gate("")).toEqual({ build: "true", go: "true", set: "" });
    expect(gate("only: linux-x64\n")).toEqual({ build: "true", go: "true", set: "" });
    expect(gate("only: win32-x64\n")).toEqual({ build: "true", go: "true", set: "" });
    expect(gate(null)).toEqual({ build: "false", go: "false", set: "" });
    expect(jobs.gate.outputs).toMatchObject({ build: "${{ steps.g.outputs.build }}", go: "${{ steps.g.outputs.go }}", set: "${{ steps.g.outputs.set }}" });
    expect(jobs["draft-release"].if).toContain("needs.gate.outputs.go == 'true' && needs.build.result == 'success'");
    expect(jobs.build.if).toBe("needs.gate.outputs.build == 'true'");
    expect(jobs["smoke-windows"].if).toBe("needs.gate.outputs.build == 'true' && (needs.gate.outputs.only == '' || needs.gate.outputs.only == 'win32-x64')");
    expect(jobs["set-checksums"].if).toBe("${{ !cancelled() && needs.gate.outputs.build == 'true' && needs.gate.outputs.set != '' && needs.build.result == 'success' && needs.smoke-windows.result == 'success' }}");
  });

  it("the floor build makes the static dashboard with webpack (Next 16 has no native swc for glibc 2.28)", () => {
    expect(floorScript).toContain("export MURAGE_VENDOR_DASHBOARD_BUNDLER=webpack");
    const build = readFileSync(new URL("./build-browser-vendor.mjs", import.meta.url), "utf8");
    expect(build).toContain('command("pnpm", ["--filter", "dashboard", "exec", "next", "build", "--webpack"], source)');
    expect(build).toContain("dashboardBundler,");
  });

  it("the floor script runs in the pinned floor image and gates the output at the floor", () => {
    expect(floorScript).toContain("LINUX_FLOOR_IMAGE");
    expect(floorScript).toContain("check-linux-glibc-floor.mjs");
    expect(floorScript).not.toMatch(/ubuntu|debian/i);
  });
});
