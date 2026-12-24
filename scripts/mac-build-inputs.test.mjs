// The signed macOS job died twice on HTTP 504 for the memory model while every other runner fetched it in seconds.
// These tests run the release workflow's own steps (parsed from release.yml) in a copy of the build scripts with a
// tiny pinned model, over a stub network: "mac-inputs" may download, the macOS runner may not.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const jobs = parse(readFileSync(join(repo, ".github/workflows/release.yml"), "utf8")).jobs;
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const REVISION = "a".repeat(40);
const MODEL = { "config.json": Buffer.from("{}"), "onnx/model_quantized.onnx": Buffer.from("tiny model bytes") };

let root, network, artifacts;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mac-build-inputs-"));
  artifacts = join(root, "artifacts");
  network = join(root, "network.mjs");
  for (const directory of ["scripts", "shared", "electron", "server"]) {
    cpSync(join(repo, directory), join(root, "repo", directory), { recursive: true,
      filter: source => !/node_modules|\.(?:test|node-test)\.|fixtures/.test(source) && (!/\.\w+$/.test(source) || /\.(?:mjs|cjs|ts|json)$/.test(source)) });
  }
  writeFileSync(join(root, "repo/shared/memory-model-manifest.json"), JSON.stringify({ version: 1, model: "test/model", revision: REVISION,
    files: Object.entries(MODEL).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes) })) }));
  // Replaces fetch in each step's process. 403 and 404 are final answers, so no retry wait slows the test.
  writeFileSync(network, `import { appendFileSync } from "node:fs";
    const files = ${JSON.stringify(Object.fromEntries(Object.entries(MODEL).map(([path, bytes]) => [path, bytes.toString("base64")])))};
    globalThis.fetch = async url => {
      appendFileSync(process.env.NETWORK_LOG, url + "\\n");
      if (process.env.NETWORK === "down") return new Response(null, { status: 403 });
      const file = files[String(url).split("/resolve/${REVISION}/")[1]];
      return file ? new Response(Buffer.from(file, "base64")) : new Response(null, { status: 404 });
    };`);
});
afterEach(() => removeTempDirSync(root));

function runScript(command, args, { temp, online, env = {} }) {
  mkdirSync(temp, { recursive: true });
  return spawnSync(command, args, { cwd: join(root, "repo"), encoding: "utf8", timeout: 60_000, windowsHide: true, env: {
    PATH: process.env.PATH, HOME: root, TMPDIR: root, RUNNER_TEMP: temp, NETWORK: online ? "up" : "down", NETWORK_LOG: `${temp}.log`,
    NODE_OPTIONS: `--import=${pathToFileURL(network).href}`, ...env } });
}
const urls = temp => existsSync(`${temp}.log`) ? readFileSync(`${temp}.log`, "utf8").trim().split("\n") : [];

/** Run a job's steps the way the runner does. Returns the failing step's output, or null when the job goes on. */
function runSteps(steps, options) {
  const local = path => path.replace("${{ runner.temp }}", options.temp);
  for (const step of steps) {
    let error = null;
    if (step.uses?.startsWith("actions/upload-artifact@")) {
      if (existsSync(local(step.with.path))) cpSync(local(step.with.path), join(artifacts, step.with.name), { recursive: true });
    } else if (step.uses?.startsWith("actions/download-artifact@")) {
      const artifact = join(artifacts, step.with.name);
      if (existsSync(artifact)) cpSync(artifact, local(step.with.path), { recursive: true });
      else error = `no artifact ${step.with.name}`;
    } else if (step.run) {
      const result = runScript("bash", ["-e", "-c", step.run], options);
      if (result.status !== 0) error = `${result.stdout}${result.stderr}`;
    }
    if (error && !step["continue-on-error"]) return error;
  }
  return null;
}
const runMacInputs = () => runSteps(jobs["mac-inputs"]?.steps ?? [], { temp: join(root, "ubuntu"), online: true });
/** The mac job's steps from the staged artifact up to and including the model stage. */
function runMac(online) {
  const last = jobs.mac.steps.findIndex(step => step.name === "Stage the bundled local memory model");
  const steps = jobs.mac.steps.slice(0, last + 1).filter(step => /mac-build-inputs|stage-memory-model/.test(JSON.stringify(step)));
  return runSteps(steps, { temp: join(root, "mac"), online });
}
function changeStaged(path, text) {
  const file = join(artifacts, "mac-build-inputs/memory-model-cache", REVISION, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function expectStagedModel() {
  for (const target of ["darwin-arm64", "darwin-x64"]) for (const [path, bytes] of Object.entries(MODEL)) {
    expect(readFileSync(join(root, "repo/dist-native/memory-model", target, path))).toEqual(bytes);
  }
}

describe.skipIf(process.platform === "win32")("macOS build inputs staged on another runner", () => {
  it("stages the memory model for both Macs when the macOS runner cannot download it", () => {
    runMacInputs();
    expect(runMac(false)).toBeNull();
    expectStagedModel();
    expect(urls(join(root, "mac"))).toEqual([]);
  }, 60_000);

  it("refuses a changed file from the artifact and downloads only that one", () => {
    runMacInputs();
    changeStaged("onnx/model_quantized.onnx", "tiny model BYTES");
    expect(runMac(true)).toBeNull();
    expectStagedModel();
    expect(urls(join(root, "mac"))).toEqual([`https://huggingface.co/test/model/resolve/${REVISION}/onnx/model_quantized.onnx`]);
  }, 60_000);

  it("still downloads the model on the macOS runner when the artifact is missing", () => {
    expect(runMac(true)).toBeNull();
    expectStagedModel();
  }, 60_000);

  it("never packages a changed file when the macOS runner cannot download the right one", () => {
    runMacInputs();
    changeStaged("config.json", "[]");
    expect(runMac(false)).toMatch(/HTTP 403/);
  }, 60_000);

  it("reads Android Platform Tools from the tool cache, and only the pinned bytes", () => {
    const zip = storedZip("platform-tools/adb", Buffer.from("adb"));
    const pins = join(root, "repo/scripts/build-inputs.json"), inputs = JSON.parse(readFileSync(pins, "utf8"));
    for (const id of ["D074", "D075"]) inputs[id] = { ...inputs[id], sha256: sha256(zip), bytes: zip.length };
    writeFileSync(pins, JSON.stringify(inputs));
    const cache = join(root, "package-tool-cache");
    mkdirSync(cache);
    writeFileSync(join(cache, sha256(zip)), zip);
    const prepare = () => runScript(process.execPath, ["scripts/prepare-android-tools.mjs"],
      { temp: join(root, "android"), online: false, env: { MURAGE_PACKAGE_DOWNLOAD_CACHE: cache } });
    const good = prepare();
    expect(good.stderr).toBe("");
    expect(good.status).toBe(0);
    expect(readFileSync(join(root, "repo/dist-native/android-platform-tools", process.platform, "adb"), "utf8")).toBe("adb");
    expect(urls(join(root, "android"))).toEqual([]);
    writeFileSync(join(cache, sha256(zip)), storedZip("platform-tools/adb", Buffer.from("bad")));
    expect(prepare().status).not.toBe(0);
    expect(urls(join(root, "android")).length).toBeGreaterThan(0);
  }, 60_000);

  it("puts every input where its build step looks for it, and leaves out a wrong one", async () => {
    const step = name => jobs.mac.steps.find(candidate => candidate.name === name);
    const at = value => value.replace("${{ runner.temp }}", "/temp");
    const packaging = step("Package both architectures").env;
    expect(packaging).toEqual({ MURAGE_FUIGO_ARCHIVE_DIR: "${{ runner.temp }}/fuigo-archives", MURAGE_BROWSER_ARCHIVE_DIR: "${{ runner.temp }}/browser-archives" });
    const { admitInputs, macBuildInputs } = await import("./mac-build-inputs.mjs");
    const { cacheFileFor } = await import("./download-retry.mjs");
    const { tarballName } = await import("./prepare-fuigo.mjs");
    const tools = at(/MURAGE_PACKAGE_DOWNLOAD_CACHE=([^"]+)"/.exec(step("Point the packagers at the tool download cache").run)[1]);
    const places = { "package-tool-cache": tools, "fuigo-archives": at(packaging.MURAGE_FUIGO_ARCHIVE_DIR),
      "browser-archives": at(packaging.MURAGE_BROWSER_ARCHIVE_DIR), "memory-model-cache": at(step("Restore the memory model download cache").with.path) };
    const inputs = macBuildInputs();
    for (const { path, sha256: pin } of inputs) {
      const top = path.split("/")[0];
      expect(places[top], path).toBe(`/temp/${top}`);
      expect(pin, path).toMatch(/^[0-9a-f]{64}$/);
      if (top === "package-tool-cache") expect(join("/temp", path)).toBe(cacheFileFor(pin, { MURAGE_PACKAGE_DOWNLOAD_CACHE: tools }));
    }
    expect(new Set(inputs.map(input => input.path)).size).toBe(inputs.length);
    expect(inputs.filter(input => input.path.startsWith("fuigo-archives/")).map(input => input.path))
      .toEqual(["darwin-arm64", "darwin-x64"].map(target => `fuigo-archives/${tarballName(target)}`));

    // prepare-fuigo refuses a wrong archive in its folder instead of downloading, so a wrong one must never get there.
    const staged = join(root, "staged"), caches = join(root, "caches");
    mkdirSync(join(staged, "fuigo-archives"), { recursive: true });
    writeFileSync(join(staged, "fuigo-archives/good.tgz"), "good");
    writeFileSync(join(staged, "fuigo-archives/wrong.tgz"), "wrong");
    expect(admitInputs(staged, caches, ["good", "wrong", "absent"].map(name => ({ path: `fuigo-archives/${name}.tgz`, sha256: sha256(name === "wrong" ? "right" : name) }))))
      .toEqual(["fuigo-archives/good.tgz"]);
    expect(existsSync(join(caches, "fuigo-archives/wrong.tgz"))).toBe(false);
  });
});

describe("release.yml mac-inputs", () => {
  it("fills the caches after the clean and the cache restores, and before the first step that reads them", () => {
    const at = pattern => jobs.mac.steps.findIndex(step => pattern.test(`${step.name}\n${step.run}`));
    const admit = at(/mac-build-inputs\.mjs admit/);
    expect(admit).toBeGreaterThan(-1);
    for (const earlier of [/^Clean generated output/, /^Restore the pinned tool download cache/, /^Restore the memory model download cache/, /^Fetch the build inputs staged by mac-inputs/]) {
      expect(at(earlier), String(earlier)).toBeGreaterThan(-1);
      expect(at(earlier), String(earlier)).toBeLessThan(admit);
    }
    expect(at(/stage-memory-model\.mjs/)).toBeGreaterThan(admit);
    expect(at(/pnpm package:mac/)).toBeGreaterThan(admit);
  });

  it("reads only the source, holds no secret, and cannot fail or stall the release", () => {
    const job = jobs["mac-inputs"];
    expect(job?.permissions).toEqual({ contents: "read" });
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job.needs).toEqual(["prepare"]);
    expect(job["continue-on-error"]).toBe(true);
    expect(JSON.stringify(job)).not.toMatch(/secrets\.|github\.token|GH_TOKEN/i);
    expect(job.steps.find(step => step.uses?.startsWith("actions/checkout@")).with["persist-credentials"]).toBe(false);
    // A step that runs out of time fails alone. Together the steps must end before the job limit, which would skip mac.
    for (const step of job.steps) expect([step["continue-on-error"], step["timeout-minutes"] > 0], step.name ?? step.uses).toEqual([true, true]);
    expect(job.steps.reduce((sum, step) => sum + step["timeout-minutes"], 0)).toBeLessThan(job["timeout-minutes"]);
    for (const step of jobs.mac.steps.filter(step => /mac-build-inputs/.test(JSON.stringify([step.with, step.run])))) {
      expect([step["continue-on-error"], step["timeout-minutes"] > 0], step.name).toEqual([true, true]);
    }
  });
});

/** A zip with one uncompressed file. */
function storedZip(name, data) {
  const crc = crc32(data), entry = Buffer.from(name);
  const fields = Buffer.alloc(26);
  fields.writeUInt16LE(20, 0); fields.writeUInt32LE(crc, 10); fields.writeUInt32LE(data.length, 14);
  fields.writeUInt32LE(data.length, 18); fields.writeUInt16LE(entry.length, 22);
  const local = Buffer.concat([Buffer.from("PK\x03\x04"), fields, entry, data]);
  const central = Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 0]), fields, Buffer.alloc(14), entry]);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(1, 4); end.writeUInt16LE(1, 6); end.writeUInt32LE(central.length, 8); end.writeUInt32LE(local.length, 12);
  return Buffer.concat([local, central, Buffer.from("PK\x05\x06"), end]);
}
