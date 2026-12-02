// A Windows build's zip is not a Mac update (1.0.24 Electron 45 bump; owner q1024-bumpelectron, ported from q1024-bumpelectron44; sealed Windows config owner
// win-sac-sign/MAIN). The sealed signing driver (windows-signing-driver.mjs) builds nsis + zip from a config that is all
// Windows: WINDOWS_BUILDER_HOOKS, no mac section. This runs electron-builder's real build() + Packager with that config
// shape, the driver's own targets and a real WinPackager whose pack() only writes the two installers (no Electron
// download, no signing), so the builder itself resolves afterAllArtifactBuild (offline-update-metadata.mjs) and hands it
// the real BuildResult. The same build() with a real MacPackager shows the Mac zip keeps its feed and its floor.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

import { WINDOWS_BUILDER_HOOKS } from "./windows-signing-config.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder/package.json"));
const library = createRequire(builder.resolve("app-builder-lib/package.json"));
const { Packager, Platform, build } = library("./out/index.js");
const { WinPackager } = library("./out/winPackager.js");
const { MacPackager } = library("./out/macPackager.js");
const { Arch } = library("builder-util");
const VERSION = "1.0.24";

// Stands in for the platform's packaging only: one file per target, announced the way the real targets announce theirs.
const installers = (Base, names) => class extends Base {
  async pack(outDir, arch, targets) {
    for (const target of targets) {
      const file = join(outDir, names[target.name](Arch[arch]));
      writeFileSync(file, `${target.name} ${Arch[arch]}`);
      target.finishBuild = async () => {};
      await this.info.emitArtifactBuildCompleted({ file, target, arch, packager: this });
    }
  }
};
const WindowsInstallers = installers(WinPackager, { nsis: () => `Murage-${VERSION}-setup.exe`, zip: (arch) => `Murage-${VERSION}-${arch}.zip` });
const MacInstallers = installers(MacPackager, { dmg: (arch) => `Murage-${VERSION}-${arch}.dmg`, zip: (arch) => `Murage-${VERSION}-${arch}.zip` });

async function runBuilder(t, platform, Installers, targets, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "windows-zip-feed-"));
  t.after(() => safeWipeSync(root));
  const output = join(root, "output");
  const config = { extends: null, publish: null, npmRebuild: false, nodeGypRebuild: false, buildDependenciesFromSource: false,
    ...WINDOWS_BUILDER_HOOKS, appId: "test.fixture", productName: "Murage", electronVersion: "45.5.0", forceCodeSigning: true,
    directories: { output }, win: { signtoolOptions: { sign: "./sign.mjs", publisherName: "Fixture", signingHashAlgorithms: ["sha256"] } }, ...extra };
  writeFileSync(join(root, "builder.json"), JSON.stringify(config));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "fixture", description: "Fixture", version: VERSION, author: "Fixture", main: "index.js" }));
  const options = { projectDir: root, config: join(root, "builder.json"), publish: "never", targets: platform.createTarget(targets, Arch.x64),
    platformPackagerFactory: (info) => new Installers(info) };
  let failure = null;
  await build(options, new Packager(options)).catch((error) => { failure = String(error?.message ?? error); });
  const feeds = Object.fromEntries(readdirSync(output).filter((name) => /^latest.*\.yml$/.test(name)).sort()
    .map((name) => [name, parse(readFileSync(join(output, name), "utf8"))]));
  return { failure, feeds };
}

test("the sealed Windows nsis + zip build finishes with latest.yml only and no Mac feed", async (t) => {
  const { failure, feeds } = await runBuilder(t, Platform.WINDOWS, WindowsInstallers, ["nsis", "zip"]);
  assert.deepEqual({ failure, feeds: Object.keys(feeds), latest: feeds["latest.yml"]?.files.map((file) => file.url) },
    { failure: null, feeds: ["latest.yml"], latest: [`Murage-${VERSION}-setup.exe`] });
});

test("a Mac build's zip still goes to latest-mac.yml with the Darwin floor", async (t) => {
  const floored = await runBuilder(t, Platform.MAC, MacInstallers, ["dmg", "zip"], { mac: { minimumSystemVersion: "13.0" } });
  const mac = floored.feeds["latest-mac.yml"];
  assert.deepEqual({ failure: floored.failure, path: mac?.path, minimumSystemVersion: mac?.minimumSystemVersion },
    { failure: null, path: `Murage-${VERSION}-x64.zip`, minimumSystemVersion: "22.0.0" });
});

// Its own subtest, so a build that writes a floorless Mac feed reaches this check even when the floored row above fails.
test("a Mac build without a floor stops instead of writing a floorless latest-mac.yml", async (t) => {
  const floorless = await runBuilder(t, Platform.MAC, MacInstallers, ["dmg", "zip"]);
  assert.deepEqual({ stopped: /mac\.minimumSystemVersion/.test(floorless.failure ?? ""), feeds: Object.keys(floorless.feeds) }, { stopped: true, feeds: [] });
});
