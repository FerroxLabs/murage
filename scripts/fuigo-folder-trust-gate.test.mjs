// H124: the release check every bundled Fuigo passes (verifyFuigoExecutable: staging and after-pack on the packaged app) must
// refuse a build without the release stamp, which trusts every folder behind the same --version. Opt-in, real binaries,
// network-disabled Linux container: FUIGO_GATE_PUBLISHED = the pinned linux-x64 bytes, FUIGO_GATE_UNSTAMPED = a plain build,
// FUIGO_GATE_FIXTURE = fuigo-folder-trust-fixture.cjs built as a Node single executable (build steps in its header).
// FUIGO_GATE_TARGET=darwin-x64 on an Apple silicon Mac: the same rows for the Intel engine through Rosetta, the way the
// release checks the x64 Mac app on its arm64 runner (FUIGO_GATE_PUBLISHED = the pinned darwin-x64 bytes, fixture built x64).
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { assertFuigoAsksFolderTrust } from "./fuigo-folder-trust-gate.mjs";
import { FUIGO_ASSETS, FUIGO_VERSION, verifyFuigoExecutable } from "./prepare-fuigo.mjs";

const published = process.env.FUIGO_GATE_PUBLISHED;
const unstamped = process.env.FUIGO_GATE_UNSTAMPED;
const fixture = process.env.FUIGO_GATE_FIXTURE;
const HERE = dirname(fileURLToPath(import.meta.url));
const CONTROL = "control, folder trusted: session=true question=false ran=mcp,mcpjson,hook -> ok";
const target = process.env.FUIGO_GATE_TARGET ?? "linux-x64";
const hostRuns = target === "linux-x64" ? process.platform === "linux" && process.arch === "x64"
  : target === "darwin-x64" && process.platform === "darwin" && process.arch === "arm64";

// The only way a wrong build reaches a package: a pin bump to its bytes. Same prepare-fuigo.mjs, pin moved to that build.
async function refusalWithPinOn(binary) {
  const digest = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const copy = join(HERE, `.h124-pin-${process.pid}-${digest.slice(0, 8)}.mjs`);
  writeFileSync(copy, readFileSync(join(HERE, "prepare-fuigo.mjs"), "utf8").replace(FUIGO_ASSETS[target].binarySha256, digest));
  try {
    const bumped = await import(pathToFileURL(copy).href);
    try { bumped.verifyFuigoExecutable(binary, target); } catch (error) { return String(error.message); }
    return "";
  } finally {
    rmSync(copy, { force: true });
  }
}

describe.skipIf(!hostRuns || !published)("H124 folder-trust gate on the release check", () => {
  it("passes the published pinned build, whose trusted folder does run", () => {
    expect(() => verifyFuigoExecutable(published, target)).not.toThrow();
  }, 300_000);

  it.skipIf(!unstamped)("refuses a build without the release stamp even when the pin names its bytes", async () => {
    const refusal = await refusalWithPinOn(unstamped);
    expect(refusal).toMatch(/folder-trust gate refused/);
    expect(refusal).toMatch(/environment key: session=true question=false ran=(?!nothing)\S+ -> FAIL/);
    expect(refusal).toContain(CONTROL);
  }, 300_000);
});

// MAIN-RULING FUIGO 1052 GATE WITNESS (1): each clause of the untrusted-row verdict refuses on its own. The fixture's control
// runs all three programs, so every refusal below comes from the quadrant alone.
describe.skipIf(!hostRuns || !fixture)("H124 folder-trust gate, one wrong quadrant at a time (fixture engine)", () => {
  async function quadrant(name) {
    const dir = mkdtempSync(join(tmpdir(), "h124-fixture-"));
    const binary = join(dir, `fuigo-${name}-${FUIGO_VERSION}`);
    copyFileSync(fixture, binary);
    chmodSync(binary, 0o755);
    try { return await refusalWithPinOn(binary); } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it("refuses an engine that opens the session without the question, even though nothing ran", async () => {
    const refusal = await quadrant("noask");
    expect(refusal).toMatch(/environment key: session=true question=false ran=nothing -> FAIL: no folder-trust question was asked\n.*saved key: session=true question=false ran=nothing -> FAIL: no folder-trust question was asked/);
    expect(refusal).toContain(CONTROL);
  }, 300_000);

  it("refuses an engine that asks the question and runs the folder's program anyway", async () => {
    const refusal = await quadrant("ran");
    expect(refusal).toMatch(/environment key: session=true question=true ran=hook -> FAIL: the folder's own commands ran: hook\n.*saved key: session=true question=true ran=hook -> FAIL: the folder's own commands ran: hook/);
    expect(refusal).toContain(CONTROL);
  }, 300_000);
});

// q1026-relfixW1 (release run 49849414502, Windows): the gate refused with only "auth methods [], session/new null", which
// cannot tell an engine that never answered from one that answered with nothing. An engine that dies at startup must still
// be refused, and the refusal must name the phase, the exit and the engine's own words. Runs everywhere: no real engine.
describe.skipIf(process.platform === "win32")("folder-trust gate names why the session did not open", () => {
  it("refuses an engine that exits before initialize, with its exit code and stderr", () => {
    const dir = mkdtempSync(join(tmpdir(), "h124-dead-"));
    const binary = join(dir, "fuigo");
    writeFileSync(binary, `#!${process.execPath}\nprocess.stderr.write("dead-engine: could not start\\n");\nprocess.exit(3);\n`);
    chmodSync(binary, 0o755);
    try {
      let refusal = "";
      try { assertFuigoAsksFolderTrust(binary); } catch (error) { refusal = String(error.message); }
      expect(refusal).toMatch(/folder-trust gate refused/);
      expect(refusal).toMatch(/environment key: session=false .*-> FAIL: the session did not open, so this proves nothing initialize no reply after \d+ ms; auth methods \[\]; session\/new no reply after \d+ ms; engine exited code=3 signal=null after \d+ ms; stderr: dead-engine: could not start/);
      expect(refusal).toMatch(/saved key: session=false .*-> FAIL: .*login saved nothing \(status 3, no error; stderr: dead-engine: could not start\)/);
      expect(refusal).toMatch(/control, folder trusted: session=false .*-> FAIL: .*engine exited code=3/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});
