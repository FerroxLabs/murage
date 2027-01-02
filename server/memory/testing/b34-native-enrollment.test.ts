// SPDX-License-Identifier: AGPL-3.0-or-later
// Native receipt producer owner: scperf-p2. B34 fixture consumer owner: new3-g2d.
import { expect, it } from "vitest";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { makeTestHome, removeTempDirSync } from "../../testing/cleanup.ts";
import { builtAddonPath } from "../../testing/engine-exclusion-fake.ts";

it("B34's real native addon establishes measured coverage through authenticated absent enrollment", async () => {
  const meter = new URL("../../io-meter.ts", import.meta.url).href;
  const acl = new URL("../../sentinel/win-acl.ts", import.meta.url).href;
  const icacls = join(process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows", "System32", "icacls.exe");
  const instrumentationSource = `
    if (process.platform === "win32") {
      const { currentUserSid, defaultRunner, windowsAclRestrict } = await import(${JSON.stringify(acl)});
      if (!windowsAclRestrict(process.env.MURAGE_DATA_DIR)) throw Error("B34 fixture requires a private data folder");
      const sid = currentUserSid();
      if (!sid) throw Error("B34 fixture requires the process user");
      defaultRunner(${JSON.stringify(icacls)}, [process.env.MURAGE_DATA_DIR, "/setowner", "*" + sid, "/q"]);
    }
    const observation = setInterval(async () => {
      const { ioMeterCoverageKnown } = await import(${JSON.stringify(meter)});
      const known = ioMeterCoverageKnown();
      (await import('node:fs')).writeFileSync((await import('node:path')).join(process.env.MURAGE_DATA_DIR, 'coverage-observation.json'), JSON.stringify({known}));
      if (known) clearInterval(observation);
    }, 100);
    observation.unref();
  `;
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource });
  try {
    await expect.poll(() => {
      try { return JSON.parse(readFileSync(join(fixture.info.dataDir, "coverage-observation.json"), "utf8")).known; }
      catch { return false; }
    }, { timeout: 20_000 }).toBe(true);
    const absence = JSON.parse(readFileSync(join(fixture.info.dataDir, "sentinel-io", "absence.json"), "utf8"));
    expect(absence.phase).toBe("absent");
    const evidence = process.env.SC_ISSUES_EVIDENCE;
    if (evidence) {
      mkdirSync(evidence, { recursive: true });
      const coverage = JSON.parse(readFileSync(join(fixture.info.dataDir, "coverage-observation.json"), "utf8"));
      writeFileSync(join(evidence, "native-coverage-observation.json"), JSON.stringify({ known: coverage.known, absencePhase: absence.phase }));
    }
  } finally { await fixture.close(); }
}, 45_000);

it("Sentinel uses the real fixture addon only in test mode", () => {
  const built = builtAddonPath();
  expect(built, "build the qualified native addon before running B34").not.toBeNull();
  const home = makeTestHome("murage-b34-addon-");
  const addon = join(home, "fixture.node");
  const meter = new URL("../../sentinel/io-meter.ts", import.meta.url).href;
  const source = `
    const { createRequire } = await import('node:module');
    const { scannerNative } = await import(${JSON.stringify(meter)});
    const selected = scannerNative();
    const fixture = createRequire(import.meta.url)(process.env.MURAGE_ENGINE_EXCLUSION_PATH);
    process.stdout.write(JSON.stringify({ usesFixture: selected === fixture }));
  `;
  const selected = (mode: string, extra: NodeJS.ProcessEnv = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: mode, MURAGE_ENGINE_EXCLUSION_PATH: addon };
    delete env.MURAGE_PACKAGED; delete env.MURAGE_RESOURCES_PATH; delete env.OMB_RESOURCES_PATH;
    return JSON.parse(execFileSync(process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", source],
      { env: { ...env, ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  };
  try {
    // The global test stub lacks the SQLite meter, and the fallback loads the build at its original path.
    copyFileSync(built!, addon);
    expect(selected("test")).toEqual({ usesFixture: true });
    expect(selected("production")).toEqual({ usesFixture: false });
    expect(selected("test", { MURAGE_PACKAGED: "1" })).toEqual({ usesFixture: false });
    const resources = join(home, "unavailable-fixture-resources");
    expect(selected("test", { MURAGE_RESOURCES_PATH: resources })).toEqual({ usesFixture: false });
    expect(selected("test", { OMB_RESOURCES_PATH: resources })).toEqual({ usesFixture: false });
    expect(selected("test", { MURAGE_RESOURCES_PATH: "", OMB_RESOURCES_PATH: resources })).toEqual({ usesFixture: false });
  } finally { removeTempDirSync(home); }
});
