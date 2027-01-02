// Static assertions over the release workflows.
//
// These exist because a Release run is a signed, notarized build that uploads
// to a public releases repo. Nothing in the repo executes that path before it
// runs for real, so the properties that keep it safe are asserted here instead
// of discovered in production:
//
//   - no push trigger: a commit landing on public main never starts a build;
//     releases start only from workflow_dispatch (plus the build-nothing resign)
//   - `publish` is a dispatch input only
//   - the release repo is ours, reached with RELEASES_PAT
//   - the should_release guard fails closed when the pre-push blob is missing
//   - every expensive job is gated on that guard
//   - no upstream identity survived the port
//
// Parsing, not grepping: an `if:` in the wrong place still greps fine.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { checkRepository, configGateRunners, deriveOses, nodeGateFiles, readLists, select } from "./ci-test-tiers.mjs";
import NightlySequencer from "./nightly-sequencer.mjs";

describe("WhatsApp final release evidence", () => {
  const jobs = parse(readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8")).jobs;
  it.each(["mac", "mac-x64", "windows", "linux"])("uploads WhatsApp reports and probe diagnostics after failure on %s", job => {
    const steps = jobs[job].steps;
    const evidence = steps.find(step => step.with?.name === `${job}-whatsapp-gepa-evidence`);
    expect(evidence.if).toBe("always()");
    expect(evidence.with.path).toBe(job === "mac-x64" ? "qualification-evidence/whatsapp-*\nqualification-evidence/memory-*\n" : "qualification-evidence/whatsapp-*");
    for (const gate of steps.filter(step => step.run?.includes("scripts/smoke-whatsapp-packaged.mjs"))) {
      expect(gate.if).toBeUndefined(); expect(gate["continue-on-error"]).toBeUndefined();
      expect(gate.run).toMatch(/2> qualification-evidence\/whatsapp-[\w-]+-probe\.log/);
    }
  });
  it.each(["mac", "mac-x64", "windows", "linux"])("binds final bytes and retains failure diagnostics for %s", job => {
    const steps = jobs[job].steps;
    const bind = steps.find(step => step.name === "Bind WhatsApp reports to final artifacts");
    expect(bind).toBeDefined();
    expect(bind.if).toBeUndefined(); expect(bind["continue-on-error"]).toBeUndefined();
    expect(bind.run).toContain("set -euo pipefail");
    const copies = steps.findIndex(step => step.name?.startsWith("Stable-named"));
    if (job !== "mac-x64") expect(steps.indexOf(bind)).toBeGreaterThan(copies);
    if (job === "mac") expect(steps.indexOf(bind)).toBeGreaterThan(steps.findIndex(step => step.name?.startsWith("Staple, re-zip")));
    if (job === "mac-x64") expect(jobs["mac-x64"].needs).toContain("mac");
    const evidence = steps.find(step => step.with?.name === `${job}-whatsapp-gepa-evidence`);
    expect(evidence.if).toBe("always()");
    expect(evidence.with.path).toBe(job === "mac-x64" ? "qualification-evidence/whatsapp-*\nqualification-evidence/memory-*\n" : "qualification-evidence/whatsapp-*");
    expect(steps.indexOf(evidence)).toBeGreaterThan(steps.indexOf(bind));
    const targets = job === "mac" ? ["darwin-arm64"] : job === "mac-x64" ? ["darwin-x64"] : [job === "windows" ? "win32-x64" : "linux-x64"];
    for (const target of targets) {
      expect(bind.run).toContain(`scripts/bind-whatsapp-artifacts.mjs qualification-evidence/whatsapp-${target}.json release/`);
      const gate = steps.find(step => step.run?.includes(`> qualification-evidence/whatsapp-${target}.json`));
      expect(gate.if).toBeUndefined(); expect(gate["continue-on-error"]).toBeUndefined();
      expect(gate.run).toContain(`2> qualification-evidence/whatsapp-${target}-probe.log`);
      expect(gate.run).toContain("set -euo pipefail");
    }
    for (const extension of job === "mac" || job === "mac-x64" ? [".dmg", ".zip", ".blockmap"] : job === "windows" ? [".exe", ".blockmap"] : [".deb", ".AppImage"]) expect(bind.run).toContain(extension);
  });

  it("records final file hashes and preserves qualification fields", async () => {
    const { bindWhatsAppArtifacts } = await import("./bind-whatsapp-artifacts.mjs");
    const dir = mkdtempSync(join(tmpdir(), "whatsapp-artifacts-"));
    try {
      const report = join(dir, "report.json"), dmg = join(dir, "Murage.dmg"), zip = join(dir, "Murage.zip");
      const qualification = { platform: "darwin", arch: "arm64", socketFree: true, electronVersion: "43.4.0" };
      writeFileSync(report, JSON.stringify(qualification)); writeFileSync(dmg, "before staple"); writeFileSync(zip, "before archive");
      writeFileSync(dmg, "final stapled bytes"); writeFileSync(zip, "final archive bytes");
      await bindWhatsAppArtifacts(report, [dmg, zip]);
      expect(JSON.parse(readFileSync(report))).toEqual({ ...qualification, artifacts: [
        { name: "Murage.dmg", sha256: createHash("sha256").update("final stapled bytes").digest("hex") },
        { name: "Murage.zip", sha256: createHash("sha256").update("final archive bytes").digest("hex") },
      ] });
      const bytes = readFileSync(report, "utf8");
      await bindWhatsAppArtifacts(report, [dmg, zip]); expect(readFileSync(report, "utf8")).toBe(bytes);
      await expect(bindWhatsAppArtifacts(report, [dmg, join(dir, "missing.zip")])).rejects.toThrow();
      expect(readFileSync(report, "utf8")).toBe(bytes);
    } finally { removeTempDirSync(dir); }
  });
  // The x64 package step on the arm64 runner runs the x64 app through Rosetta
  // (1.0.2). It is installed only when the runner lacks it, then verified.
  it("installs Rosetta only when missing, and verifies it before packaging", () => {
    const steps = Object.values(jobs).flatMap((job) => job?.steps ?? []).filter((step) => String(step?.run ?? "").includes("install-rosetta"));
    expect(steps.length).toBeLessThanOrEqual(1);
    for (const step of steps) {
      expect(step.run).toMatch(/if ! \/usr\/bin\/arch -x86_64 \/usr\/bin\/true[^\n]*; then\n\s*sudo softwareupdate --install-rosetta/);
      expect(step.run).toMatch(/\/usr\/bin\/arch -x86_64 \/usr\/bin\/true && echo "Rosetta ready"/);
    }
  });
});

const workflows = join(dirname(dirname(fileURLToPath(import.meta.url))), ".github", "workflows");
const read = (name) => readFileSync(join(workflows, name), "utf8");
const load = (name) => parse(read(name));

describe("signed test builds", () => {
  const release = load("release.yml").jobs;
  const mac = load("package-mac-qualification.yml").jobs.mac;
  const windows = load("package-win.yml").jobs.package;
  const scripts = JSON.parse(readFileSync(join(workflows, "../../package.json"), "utf8")).scripts;
  const signal = JSON.parse(readFileSync(join(workflows, "../../server/channels/signal/runtime-pin.json"), "utf8"));

  it.each([["mac", mac], ["windows", windows]])("%s stages every release input before packaging", (os, job) => {
    // Signing, publishing and update-feed setup stay release-specific. mac-inputs only prewarms verified caches.
    const releaseOnly = new Set([
      "Check the shipped Murage release key", "Write and check the ring build floor",
      "Import the Developer ID certificate into a throwaway keychain",
      "Fetch the build inputs staged by mac-inputs", "Put the staged inputs that match their pins in the caches",
      "Clean generated output", "Rosetta for the x64 package checks", // inline in qualification
    ]);
    const beforePackage = ({ steps }) => {
      const pack = steps.findIndex(s => /^\s*pnpm (?:package:(?:mac|win)\b|exec electron-builder --mac)/m.test(s.run));
      expect(pack).toBeGreaterThan(0);
      return steps.slice(0, pack);
    };
    const inputs = beforePackage(job).filter(s => s.if === undefined && !s["continue-on-error"]);
    const lines = inputs.flatMap(s => (s.run ?? "").split("\n").map(line => line.trim()));
    const missing = [];
    for (const step of beforePackage(release[os])) {
      if (releaseOnly.has(step.name)) continue;
      // Only release runners may fetch Signal. A live pin must reopen this comparison.
      if (signal.g0 === null && step.if === "needs.prepare.outputs.signal_enabled == 'true'" &&
          step.run === `node scripts/stage-signal-runtime.mjs --target ${os === "mac" ? "darwin-arm64" : "win32-x64"} --release`) continue;
      if (step.uses) {
        const found = inputs.find(s => s.uses === step.uses && s.name === step.name);
        if (!found) missing.push(step.name ?? step.uses);
        else if (!step.uses.startsWith("actions/checkout@")) expect(found.with).toEqual(step.with);
        continue;
      }
      for (const line of step.run.split("\n").map(s => s.trim())) {
        if (!line || line.startsWith("#") || line === "mkdir -p qualification-evidence") continue;
        if (!lines.includes(line.replace("/release.keychain-db", "/mac-qualification.keychain-db"))) missing.push(line);
      }
    }
    // Qualification splits package:mac so it can sign and check each architecture separately.
    if (os === "mac") for (const command of scripts["package:mac"].split(" && ").slice(0, -1)) {
      if (!lines.includes(command)) missing.push(command);
    }
    expect(missing).toEqual([]);
    const clean = lines.findLastIndex(line => line.startsWith("rm -rf "));
    expect(clean).toBeGreaterThanOrEqual(0);
    const model = inputs.find(s => s.run?.includes("node scripts/stage-memory-model.mjs "));
    expect(model.shell).toBe("bash");
    expect(model.run).toMatch(/^set -euo pipefail\n/);
    expect(lines.findIndex(line => line.startsWith("node scripts/stage-memory-model.mjs "))).toBeGreaterThan(clean);
  });

  it.each([["mac", mac], ["windows", windows]])("%s checks the packaged Chrome identity", (os, job) => {
    const checks = steps => steps.flatMap(s => (s.run ?? "").split("\n").map(line => line.trim()))
      .filter(line => line.startsWith("node scripts/release-guard.mjs browser-extension-build "));
    expect(checks(job.steps)).toEqual(checks(release[os].steps));
  });

  it.each(["mac", "windows", "linux"])("release %s requires the model before packaging", os => {
    const step = release[os].steps.find(s => /^\s*pnpm package:(mac|win|linux)\b/m.test(s.run));
    const setup = step.run.split(/\bpnpm package:/)[0];
    expect(setup).toMatch(os === "windows" ? /^\s*\$env:MURAGE_REQUIRE_BUNDLED_MODEL = '1'$/m : /^\s*export MURAGE_REQUIRE_BUNDLED_MODEL=1$/m);
  });

  it.each([["mac", mac, 2], ["windows", windows, 1]])("%s requires the model for every test package", (_, job, count) => {
    const packages = job.steps.filter(s => /^\s*pnpm (?:package:win|exec electron-builder --mac)/m.test(s.run));
    expect(packages).toHaveLength(count);
    for (const step of packages) expect({ ...job.env, ...step.env }.MURAGE_REQUIRE_BUNDLED_MODEL).toBe("1");
  });

  it("rebuilds the Intel ZIP from the stapled app before hashing it", () => {
    const run = mac.steps.find(step => step.run?.includes("stapler staple release/mac/Murage.app")).run;
    expect(run).toMatch(/stapler staple release\/mac\/Murage\.app[\s\S]*\n\s*ditto -c -k --sequesterRsrc --keepParent release\/mac\/Murage\.app "release\/Murage-\$v-x64\.zip"\s+shasum /);
  });
});

describe("Linux Vitest cage preparation", () => {
  const repo = dirname(workflows);
  const action = name => parse(readFileSync(join(repo, "actions", name, "action.yml"), "utf8"));
  const linuxStep = step => !/(?:runner\.os|matrix\.os)\s*==\s*['"](?:Windows|macOS|windows-[^'"]+|macos-[^'"]+)['"]/.test(step.if ?? "");
  const expand = steps => steps.filter(linuxStep).flatMap(step => {
    if (step.uses?.startsWith("./.github/actions/")) {
      // The parent must run on Linux too; do not count a guarded build as a
      // prerequisite for tests that run without that guard.
      expect([undefined, "runner.os == 'Linux'"]).toContain(step.if);
      expect(step["continue-on-error"]).toBeUndefined();
      return expand(action(step.uses.split("/").at(-1)).runs.steps);
    }
    return [step];
  });
  // 1.0.8: the human specs' harness server prepares the cage at start too
  const invokesVitest = run => /\bvitest(?:\s|\/vitest\.mjs)|\bpnpm (?:test(?:\s|$)|test:human(?:\s|$)|broker:test|control-plane:test)|run-isolated-human-specs|playwright test|scripts\/scale\/hz-vitest\.sh/.test(run ?? "");

  it("builds before every Linux test invocation, including nested actions and remote perf", () => {
    const covered = [];
    for (const file of readdirSync(workflows).filter(name => /\.ya?ml$/.test(name))) {
      for (const [name, job] of Object.entries(load(file).jobs ?? {})) {
        if (!/ubuntu|linux/i.test(JSON.stringify([job["runs-on"], job.strategy?.matrix]))) continue;
        let built = false;
        for (const step of expand(job.steps ?? [])) {
          if (step.run === "pnpm build:murage-cage") {
            expect([undefined, "runner.os == 'Linux'"]).toContain(step.if);
            expect(step["continue-on-error"]).toBeUndefined();
            built = true;
          }
          if (invokesVitest(step.run)) {
            expect(built, `${file}:${name} must build the cage before ${step.name ?? step.run}`).toBe(true);
            covered.push(`${file}:${name}`);
          }
          if (/\bpnpm clean\b|rm -rf[^\n]*dist-native/.test(step.run ?? "")) built = false;
        }
      }
    }
    // nightly-perf.yml is private: the public tree's scrub removes it (pub/v100/scrub.sh), so it is expected only where it exists
    expect(covered).toEqual(expect.arrayContaining([
      "ci.yml:quality", "ci.yml:vitest", "ci.yml:extended", "ci.yml:control-plane", "ci.yml:mobile",
      "ci.yml:human", "ci.yml:human-confirmation", "nightly.yml:slow", "nightly.yml:nightly-scale", ...(existsSync(join(workflows, "nightly-perf.yml")) ? ["nightly-perf.yml:perf-budget"] : []), "package-linux.yml:package",
      "memory-timing-nightly.yml:timing", "memory-timing-nightly.yml:wasm-parity", "flux-contract-daily.yml:contract",
    ]));
    for (const name of readdirSync(join(repo, "actions"))) {
      let built = false;
      for (const step of expand(action(name).runs.steps ?? [])) {
        if (step.run === "pnpm build:murage-cage") built = true;
        if (invokesVitest(step.run)) expect(built, name).toBe(true);
      }
    }
  });

  it("keeps preparation Linux-only and carries the cage into remote test checkouts", () => {
    for (const step of action("linux-cage").runs.steps) {
      expect(step.if).toBe("runner.os == 'Linux'");
      expect(step.shell).toBe("bash");
    }
    expect(action("linux-cage").runs.steps[0].run).toContain("libseccomp-dev");
    const remote = readFileSync(new URL("./scale/hz-vitest.sh", import.meta.url), "utf8");
    const transfer = remote.indexOf('tar -C "$top" -czf - dist-native/cage/linux-x64');
    expect(transfer).toBeGreaterThan(-1);
    expect(transfer).toBeLessThan(remote.indexOf("pnpm exec vitest run"));
  });

  it("installs the source-path AppArmor profile after building and requires a bwrap smoke before tests", () => {
    const steps = action("linux-cage").runs.steps;
    const build = steps.findIndex(step => step.run === "pnpm build:murage-cage");
    const install = steps.findIndex(step => step.run?.includes("pnpm cage:apparmor"));
    const smoke = steps.findIndex(step => step.run?.includes('if ! "$bwrap" --unshare-user'));
    expect(build).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(build);
    expect(smoke).toBeGreaterThan(install);
    expect(steps[install].run).toContain('if [[ -d /sys/kernel/security/apparmor ]] && [[ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || true)" == "1" ]]; then\n  ');
    expect(steps[install].run).toMatch(/\n\s+pnpm cage:apparmor\nfi/);
    // Follow the package command to the installer; comments alone do not prove
    // that the profile is written or loaded with the required privilege.
    const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(scripts["cage:apparmor"]).toBe("node scripts/cage-apparmor.mjs");
    const installer = readFileSync(new URL("./cage-apparmor.mjs", import.meta.url), "utf8");
    expect(installer).toContain('"/etc/apparmor.d/murage-src-cage"');
    expect(installer).toContain('exec("sudo", ["tee", SOURCE_CAGE_PROFILE]');
    expect(installer).toContain('exec("sudo", ["apparmor_parser", "-r", SOURCE_CAGE_PROFILE]');
    expect(steps[smoke].run).toContain('arch="$(node -p \'process.arch\')"');
    expect(steps[smoke].run).toContain('bwrap="$PWD/dist-native/cage/linux-$arch/bwrap"');
    expect(steps[smoke].run).toContain('if ! "$bwrap" --unshare-user --unshare-pid --ro-bind / / --proc /proc --dev /dev true; then');
    expect(steps[smoke].run).toMatch(/::error::[^\n]+\n\s+exit 1\nfi/);
    for (const step of steps) {
      expect(step["continue-on-error"]).toBeUndefined();
      expect(step.run).not.toMatch(/sysctl\s+(?:-w|--write)|apparmor_restrict_unprivileged_userns\s*=\s*0/);
    }
  });
});

// `on:` is YAML 1.1's boolean true. The yaml package parses 1.2 (string key),
// but read both so this does not silently assert on `undefined`.
const triggers = (doc) => doc.on ?? doc[true];

describe("release.yml triggers", () => {
  const release = load("release.yml");

  it("never starts from a push: a commit merged to public main cannot start a signed build", () => {
    // Releases are dispatched by hand (workflow_dispatch); the schedule only runs the
    // build-nothing ring resign. Any other event key (push, pull_request, release, ...)
    // would let a public-history commit start the signed workflow.
    const on = triggers(release);
    expect(Object.keys(on).sort()).toEqual(["schedule", "workflow_dispatch"]);
    expect(on.push).toBeUndefined();
  });

  it("keeps publish a manual input that defaults to a draft", () => {
    const on = triggers(release);
    expect(Object.keys(on.workflow_dispatch.inputs)).toContain("publish");
    expect(on.workflow_dispatch.inputs.publish.default).toBe(false);
  });

  it("pins the exact pushed commit rather than a moving branch tip", () => {
    const checkout = release.jobs.prepare.steps.find((step) => String(step.uses || "").startsWith("actions/checkout"));
    expect(checkout.with.ref).toBe("${{ inputs.ref || github.sha }}");
    // The should_release guard reads a blob from before the push.
    expect(checkout.with["fetch-depth"]).toBe(0);
    expect(checkout.with["persist-credentials"]).toBe(false);
  });
});

describe("release.yml should_release guard", () => {
  const release = load("release.yml");
  const pin = release.jobs.prepare.steps.find((step) => step.id === "pin");

  it("is published as a job output", () => {
    expect(release.jobs.prepare.outputs.should_release).toBe("${{ steps.pin.outputs.should_release }}");
  });

  it("fails closed when the pre-push package.json is unreachable", () => {
    // The `||` block must EXIT, not fall through to a default of true.
    expect(pin.run).toMatch(/git cat-file -e "\$BEFORE:package\.json"[^\n]*\|\|\s*\{/);
    const failClosed = pin.run.slice(pin.run.indexOf("git cat-file -e"));
    expect(failClosed.slice(0, failClosed.indexOf("}"))).toMatch(/exit 1/);
  });

  it("skips the release when the version did not actually move", () => {
    // The helper is executed against downgrade/equality/invalid-version
    // fixtures in release-guard.test.mjs; this pins the workflow connection.
    expect(pin.run).toContain('node scripts/release-guard.mjs should-release "$current" "$previous"');
    expect(pin.run).toContain("node scripts/release-guard.mjs version");
  });

  it("only applies the guard to push events", () => {
    expect(pin.run).toMatch(/if \[ "\$GITHUB_EVENT_NAME" = push \]/);
  });

  it("gates every job that signs, builds or uploads", () => {
    for (const job of ["mac-inputs", "mac", "mac-x64", "windows", "linux", "ci-gate", "stage"]) {
      expect(release.jobs[job].if, job).toBe("needs.prepare.outputs.should_release == 'true'");
    }
    // Rings B7: assemble (the only RELEASES_PAT job) also runs a ring_op; prepare forces should_release=false then,
    // so nothing is built (scripts/release-guard-rings.node-test.mjs B6(f)) and every release step is ring_op-gated.
    expect(release.jobs.assemble.if).toBe("(needs.prepare.outputs.should_release == 'true' && needs.prepare.outputs.artifact_only == 'false') || needs.prepare.outputs.ring_op != ''");
    for (const step of release.jobs.assemble.steps.filter(step => step.env?.GH_TOKEN || step.env?.RELEASE_ID)) {
      const ring = /ring|internal ring/i.test(step.name);
      expect(String(step.if), step.name).toMatch(ring ? /ring_op (?:!= ''|== '' }}$)/ : /^(?:needs\.prepare\.outputs\.ring_op == ''|\$\{\{ inputs\.publish && needs\.prepare\.outputs\.ring_op == '' }})$/);
    }
    expect(JSON.stringify(release.jobs.prepare)).not.toContain("RELEASES_PAT");
  });
});

describe("prepare-release.yml", () => {
  const prepare = load("prepare-release.yml");
  const source = read("prepare-release.yml");

  it("is manual only — it never fires off a push", () => {
    expect(Object.keys(triggers(prepare))).toEqual(["workflow_dispatch"]);
  });

  it("prepares a patch with read-only contents and no release secret", () => {
    expect(prepare.permissions).toEqual({contents: "read"});
    expect(source).not.toContain("secrets.");
    expect(source).not.toMatch(/git push|gh pr create/);
    expect(prepare.jobs.prepare.steps.find(step => step.with?.name === "release-version-patch").with.path).toBe("release-version.patch");
  });

  it("passes workflow inputs through env, never straight into a run body", () => {
    // ${{ inputs.version }} interpolated into a shell line is a command
    // injection; every use here is an env binding read as "$VAR".
    for (const step of prepare.jobs.prepare.steps) {
      expect(String(step.run || ""), step.name).not.toMatch(/\$\{\{\s*inputs\./);
    }
    expect(source).toContain("CUSTOM_VERSION: ${{ inputs.version }}");
  });


});

describe("release mutation boundaries", () => {
  const release = load("release.yml");
  const assemble = release.jobs.assemble;
  it("serializes assembly and publication by version", () => {
    expect(assemble.concurrency.group).toBe("${{ needs.prepare.outputs.ring_op == 'resign' && format('release-rings-resign-{0}', github.run_id) || needs.prepare.outputs.ring_op != '' && 'release-rings' || format('release-assemble-v{0}', needs.prepare.outputs.version) }}");
    expect(assemble.concurrency["cancel-in-progress"]).toBe(false);
  });
  it("checks out the pinned guard and carries the exact draft ID through publication", () => {
    const checkout = assemble.steps.find(step => String(step.uses).startsWith("actions/checkout"));
    expect(checkout.with.ref).toBe("${{ needs.prepare.outputs.sha }}");
    const upload = assemble.steps.find(step => step.id === "upload");
    expect(upload.run).toBe("node scripts/release-guard.mjs upload-prepared");
    expect(assemble.outputs.release_id).toBe("${{ steps.upload.outputs.release_id }}");
    const publish = release.jobs.publish.steps.find(step => String(step.name).startsWith("Publish"));
    expect(publish.env.RELEASE_ID).toBe("${{ needs.assemble.outputs.release_id }}");
    expect(publish.env.SHA).toBe("${{ needs.prepare.outputs.sha }}"); // R13E: the receipts are checked for this RC
    expect(publish.env.RELEASE_CI_TOKEN).toBe("${{ github.token }}");
    expect(publish.run).toBe("node scripts/release-guard.mjs publish-prepared");
  });

});

describe("published Linux artifact verification", () => {
  const workflow = load("package-linux.yml");
  const verify = workflow.jobs["verify-published"];
  const guard = verify.steps.find(step => step.id === "source");
  const javascript = guard.run.split("<<'EOF'\n")[1].split("\nEOF")[0];

  it("keeps ordinary builds and explicit verification mutually exclusive", () => {
    expect(workflow.jobs.package.if).toBe("inputs.source_run_id == '' && inputs.expected_version == ''");
    expect(verify.if).toBe("inputs.source_run_id != '' || inputs.expected_version != ''");
    expect(verify.permissions).toEqual({ contents: "read", actions: "read" });
    const run = verify.steps.find(step => step.name === "Prove the published GitHub feed and installed path").run;
    expect(run).toBe('pnpm smoke:linux-update --expected-version="$EXPECTED_VERSION"');
    expect(run).not.toContain("--candidate-feed");
    expect(verify.steps.some(step => /pnpm (?:package|build):/.test(step.run ?? ""))).toBe(false);
  });

  it.each([
    [{ SOURCE_RUN_ID: "" }, "source_run_id is required"],
    [{ SOURCE_RUN_ID: "123; echo unsafe" }, "source_run_id is required"],
    [{ SOURCE_SHA: "main" }, "ref must be the full accepted source SHA"],
    [{ EXPECTED_VERSION: "v0.1.45" }, "expected_version must be stable X.Y.Z"],
  ])("rejects incomplete or malformed verification inputs before GitHub access: %j", (overrides, expected) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
      input: javascript, encoding: "utf8",
      env: { SOURCE_RUN_ID: "123", SOURCE_SHA: "a".repeat(40), EXPECTED_VERSION: "0.1.45",
        GITHUB_REPOSITORY: "FerroxLabs/murage", ...overrides },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(expected);
    expect(result.stderr).not.toContain("spawnSync gh");
  });

  it("requires exact successful Linux provenance before selecting the artifact", () => {
    expect(javascript).toContain("assert.equal(run.head_sha, sha");
    expect(javascript).toContain("assert.equal(matchingJobs[0].conclusion, 'success'");
    expect(javascript).toContain("assert.equal(artifact.workflow_run?.id, Number(id))");
    expect(javascript).toContain("assert.equal(artifact.workflow_run?.head_sha, sha)");
    const download = verify.steps.find(step => String(step.uses).startsWith("actions/download-artifact"));
    expect(download.with["artifact-ids"]).toBe("${{ steps.source.outputs.artifact_id }}");
    const smoke = readFileSync(join(workflows, "../../scripts/smoke-linux-update.mjs"), "utf8");
    expect(smoke).toContain('assert.equal(offered, expectedVersion, "live feed offered a different release")');
  });
});

describe("scoped CI confirmation", () => {
  // CI is split into quality (all OSes: validator, typecheck, lint, broker,
  // Electron and packaged-server gates), vitest (sharded, in parallel with
  // quality) and human jobs; scoped confirmation narrows only the Vitest step.
  const workflow = load("ci.yml");
  const steps = workflow.jobs.quality.steps;
  const VALIDATE = "node scripts/ci-validate-scoped-input.mjs";
  const validate = (env) => spawnSync(process.execPath, ["scripts/ci-validate-scoped-input.mjs"], {
    encoding: "utf8", cwd: join(workflows, "../.."),
    env: { GITHUB_EVENT_NAME: "workflow_dispatch", WINDOWS_ONLY: "true",
      VITEST_FILE: "scripts/release-workflows.test.mjs", ...env },
  });

  it("accepts real files for explicit all-platform or Windows-only dispatches", () => {
    const valid = validate({});
    expect(valid.status).toBe(0);
    expect(validate({ WINDOWS_ONLY: "false" }).status).toBe(0);
    expect(valid.stdout).toContain("unaffected Vitest results are reused, not rerun");
    expect(validate({ VITEST_FILE: "server/drivers/acp\nscripts/release-workflows.test.mjs" }).status).toBe(0);
    expect(validate({ VITEST_FILE: "", WINDOWS_ONLY: "false", GITHUB_EVENT_NAME: "push" }).status).toBe(0);
  });

  it.each([
    [{ GITHUB_EVENT_NAME: "pull_request" }, "manual dispatch"],
    [{ VITEST_FILE: "server/../index.test.ts" }, "repository-relative test file"],
    [{ VITEST_FILE: "server/*.test.ts" }, "repository-relative test file"],
    [{ VITEST_FILE: "server/index.test.ts; echo unsafe" }, "repository-relative test file"],
    [{ VITEST_FILE: "/tmp/example.test.ts" }, "repository-relative test file"],
    [{ VITEST_FILE: "server/drivers/acp\n../outside" }, "repository-relative test file"],
    [{ VITEST_FILE: "server/drivers/acp\n" }, "repository-relative test file"],
    [{ VITEST_FILE: "server/nonexistent-scoped-confirmation.test.ts" }, "ENOENT"],
  ])("rejects unsafe or unsupported scoped input %j", (env, expected) => {
    const result = validate(env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(expected);
  });

  it("preserves the default test chain and every downstream gate during scoped confirmation", () => {
    const vitest = workflow.jobs.vitest;
    // A red quality job must never skip the Vitest shards (rehearsal 51165613511 ran 0/32): the two run in parallel and
    // the required completion job still demands both.
    expect(vitest.needs).toBeUndefined();
    const runtime = vitest.steps.find(step => step.uses === "./.github/actions/vitest-runtime");
    expect(runtime.with.shard).toBe("${{ matrix.vitest_shard }}");
    const action = load("../actions/vitest-runtime/action.yml");
    expect(action.inputs.shard.default).toBe("1");
    const build = action.runs.steps.find(step => step.run?.includes("pnpm build:server"));
    expect(build.env.SHARD).toBe("${{ inputs.shard }}");
    expect(build.run).toContain("node scripts/typecheck-budget.mjs server-emit\n  node scripts/bundle-server.mjs");
    expect(workflow.jobs.required.needs).toEqual(expect.arrayContaining(["quality", "vitest"]));
    expect(workflow.jobs.required.steps[0].run).toContain('test "$QUALITY" = success');
    expect(workflow.jobs.required.steps[0].run).toContain('test "$VITEST" = success');
    // Without the wait on quality, each job validates the scoped input itself, before anything else reads it.
    for (const job of [workflow.jobs.quality, vitest]) {
      const guard = job.steps.findIndex(step => step.name === "Validate scoped CI confirmation input");
      expect(job.steps[guard].run).toBe(VALIDATE);
      expect(job.steps[guard].env.VITEST_FILE).toBe("${{ inputs.vitest_file }}");
      expect(job.steps[guard].if).toBeUndefined();
      expect(guard).toBeLessThan(job.steps.findIndex(step => step.uses === "./.github/actions/setup-pnpm"));
    }
    expect(vitest.steps.findIndex(step => step.name === "Validate scoped CI confirmation input"))
      .toBeLessThan(vitest.steps.findIndex(step => step.name === "Scoped Vitest confirmation"));
    expect(vitest.name).toContain("Scoped Vitest confirmation");
    const to = (from, last) => Array.from({ length: last - from + 1 }, (_, at) => from + at);
    expect(Object.keys(vitest.strategy.matrix)).toEqual(["vitest_shard", "os", "exclude"]);
    const early = [1, 44, 46, 18, 19, 9, 7, 2, 6, 11, 14, 48, 22, 57, 53, 52, 55, 60, 59];
    const order = [...early, ...to(1, 60).filter(n => !early.includes(n))];
    expect(vitest.strategy.matrix.vitest_shard).toBe(`\${{ fromJSON(inputs.vitest_file && '[1]' || '${JSON.stringify(order)}') }}`);
    // Windows runs the 60 measured shards of ci/windows-plan.tsv (scripts/ci-windows-plan.test.mjs) and ubuntu the 24 of ci/ubuntu-plan.tsv; macOS runs five shards of
    // the Mac-specific set (MAIN-RULING r202, scripts/ci-mac-split.test.mjs). The rest are excluded.
    expect(vitest.strategy.matrix.exclude).toEqual([
      ...to(6, 60).map(vitest_shard => ({ os: "macos-latest", vitest_shard })),
      ...to(25, 60).map(vitest_shard => ({ os: "ubuntu-24.04", vitest_shard })),
    ]);
    const full = vitest.steps.find(step => step.name === "Run Vitest shard");
    expect(full.if).toBe("inputs.vitest_file == ''");
    // The blocking shards run only GATE files, each on the OSes ci/gate-tests.txt names for it.
    expect(full.run).toContain('node scripts/ci-test-tiers.mjs list --tier gate --os "$os" --scope per-change --plan "$PLAN" --shard "$SHARD"');
    expect(full.run).toContain("--skip server/installation-windows-backup-roundtrip.test.ts");
    expect(full.run).toContain("--skip server/cloud-home/placeholder-launcher-root.test.ts");
    // The gate file the shards leave out needs root (the launcher makes .agents 0555, then creates targets in it); it runs as root once.
    // placeholder-launcher.test.ts, the non-root half, stays in the shards with no --skip.
    expect(full.run).not.toContain("--skip server/cloud-home/placeholder-launcher.test.ts");
    const placeholderRoot = vitest.steps.find(step => step.name === "Run the root-only placeholder-launcher test as root");
    expect(placeholderRoot.if).toBe("${{ !cancelled() && inputs.vitest_file == '' && matrix.os == 'ubuntu-24.04' && matrix.vitest_shard == 1 }}");
    expect(placeholderRoot.run).toContain("node_modules/vitest/vitest.mjs run --reporter=default --reporter=github-actions --reporter=json --outputFile.json=\"$RUNNER_TEMP/vitest-gate-root.json\" server/cloud-home/placeholder-launcher-root.test.ts");
    expect(placeholderRoot.run.startsWith("sudo -E ")).toBe(true);
    expect(full.run).toContain("node node_modules/vitest/vitest.mjs run --tags-filter='!nightly && !perf-budget' --reporter=default --reporter=github-actions --reporter=json --outputFile.json=\"$RUNNER_TEMP/vitest-gate.json\" --reporter=./scripts/ci-file-start-reporter.mjs \"${args[@]}\"");
    expect(full.run).toContain("args+=(--fileParallelism --maxWorkers=3)");
    expect(full.run).toContain("server/memory/learning-send-boundary.test.ts");
    expect(full.env.SHARD).toBe("${{ matrix.vitest_shard }}/${{ matrix.os == 'windows-latest' && 60 || matrix.os == 'macos-latest' && 5 || 24 }}");
    expect(full.env.MURAGE_SKIP_REAL_ELECTRON_BROWSER_FIXTURE).toBe("${{ matrix.os == 'windows-latest' && '1' || '0' }}");
    // EXTENDED files run on Linux in a job that never fails the run, and `required` does not wait on it.
    const extended = workflow.jobs.extended;
    expect(extended.steps.find(step => step.name === "Run extended shard").run).toContain("--fileParallelism --maxWorkers=3");
    expect(extended["continue-on-error"]).toBe(true);
    expect(extended["runs-on"]).toBe("ubuntu-24.04");
    expect(workflow.jobs.required.needs).not.toContain("extended");
    expect(extended.steps.find(step => step.name === "Run extended shard").run).toContain("--tier extended");
    // The one file the extended shards leave out runs as root on one of them, so nothing is skipped.
    const root = extended.steps.find(step => step.name === "Run the root-only app-health test as root");
    expect(root.if).toBe("${{ !cancelled() && matrix.extended_shard == 1 }}");
    expect(root.run).toContain("node_modules/vitest/vitest.mjs run server/cloud-home/app-health.test.ts");
    expect(root.run.startsWith("sudo -E ")).toBe(true);
    const scoped = vitest.steps.find(step => step.name === "Scoped Vitest confirmation");
    expect(scoped.if).toBe("inputs.vitest_file != ''");
    expect(scoped.env.VITEST_FILE).toBe("${{ inputs.vitest_file }}");
    expect(scoped.env.MURAGE_SKIP_REAL_ELECTRON_BROWSER_FIXTURE).toBe("${{ matrix.os == 'windows-latest' && '1' || '0' }}");
    // Platform-specific native qualifications run as a standard Windows user; other selections stay in the scoped step.
    expect(scoped.run.trim().split("\n").slice(1)).toEqual([
      "# Scoped dispatches send native Windows qualifications through the standard-user step below.",
      "test_paths=(); while IFS= read -r test_path; do",
      "  test_path=\"${test_path%$'\\r'}\"",
      "  case \"$test_path\" in server/installation-windows-backup-roundtrip.test.ts|./server/installation-windows-backup-roundtrip.test.ts) continue ;; esac",
      "  case \"$test_path\" in server/hook-canon-windows.test.ts|./server/hook-canon-windows.test.ts) if [[ \"$RUNNER_OS\" == Windows ]]; then continue; fi ;; esac",
      "  test_paths+=(\"$test_path\")",
      "done <<< \"$VITEST_FILE\"",
      "if [ \"${#test_paths[@]}\" -eq 0 ]; then echo \"scoped selection runs only in the standard-user step\"; exit 0; fi",
      "pnpm exec vitest run \"${test_paths[@]}\"",
    ]);
    // Both native qualifications are routed to the blocking standard-user step.
    expect(full.run).toContain("--skip server/installation-windows-backup-roundtrip.test.ts");
    expect(full.run).toContain("--skip server/hook-canon-windows.test.ts");
    expect(full.run).toContain('> "$RUNNER_TEMP/vitest-args.txt"');
    // Every downstream gate still runs in the quality job. The two after the first Electron tests also run when an earlier step was red,
    // so one red step never hides the later ones; only a cancelled job stops them.
    for (const run of ["pnpm typecheck", "pnpm check:contrast", "pnpm broker:check", "pnpm broker:test", "pnpm test:electron", "pnpm test:packaged-server", "pnpm check:electron"]) {
      const step = steps.find(item => item.run === run);
      expect(step, run).toBeDefined();
      expect(step.if, run).toBe(["pnpm test:packaged-server", "pnpm check:electron"].includes(run) ? "${{ !cancelled() }}" : undefined);
      expect(step["continue-on-error"], run).toBeUndefined();
    }
    // The Worker is compiled on every run (FLUXCFG follow-up 6): broker:check
    // sits between the repo typecheck and the tests, on every platform.
    const brokerCheck = steps.findIndex(step => step.run === "pnpm broker:check");
    expect(brokerCheck).toBeGreaterThan(steps.findIndex(step => step.run === "pnpm typecheck"));
    expect(brokerCheck).toBeLessThan(steps.findIndex(step => step.run === "pnpm test:electron"));
  });
});

describe("public release download-back verification", () => {
  const steps = load("package-linux.yml").jobs["verify-published"].steps;
  const step = steps.find(item => item.name === "Download back and verify all public feed assets");
  const javascript = step.run.split("<<'EOF'\n")[1].split("\nEOF")[0];
  const version = "0.1.45";
  const names = {
    "latest-mac.yml": ["Murage-0.1.45-x64.zip", "Murage-0.1.45-arm64.zip", "Murage-0.1.45-x64.dmg", "Murage-0.1.45-arm64.dmg"],
    "latest.yml": ["Murage-0.1.45-setup.exe"],
    "latest-linux.yml": ["Murage-0.1.45-x86_64.AppImage", "Murage-0.1.45-amd64.deb"],
  };
  function verify(mutate = () => {}) {
    const downloads = {}, feeds = {};
    for (const [feed, assets] of Object.entries(names)) {
      feeds[feed] = { version, files: assets.map(url => {
        const body = `fixture bytes: ${url}: π`;
        downloads[url] = body;
        return { url, size: Buffer.byteLength(body), sha512: createHash("sha512").update(body).digest("base64") };
      }) };
    }
    mutate(feeds, downloads);
    for (const [feed, metadata] of Object.entries(feeds)) downloads[feed] = JSON.stringify(metadata);
    const fakeFetch = `
      const downloads = ${JSON.stringify(downloads)};
      globalThis.fetch = async (url, options) => {
        if (options.headers) throw new Error('Public download received headers');
        const base = 'https://github.com/FerroxLabs/murage-releases/releases/download/v0.1.45/';
        if (!url.startsWith(base)) throw new Error('Unexpected download origin');
        const value = downloads[url.slice(base.length)];
        return new Response(value ?? '', {status: value === undefined ? 404 : 200});
      };
    `;
    return spawnSync(process.execPath, ["--input-type=module", "-"], {
      input: fakeFetch + javascript, encoding: "utf8", cwd: join(workflows, "../.."),
      env: { EXPECTED_VERSION: version },
    });
  }

  it("streams and verifies exactly seven downloaded assets without credentials", () => {
    const result = verify();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.match(/Public bytes verified:/g)).toHaveLength(7);
    expect(step.env).toEqual({ EXPECTED_VERSION: "${{ inputs.expected_version }}" });
    expect(steps.indexOf(step)).toBeLessThan(steps.findIndex(item => item.name === "Prove the published GitHub feed and installed path"));
  });

  it.each(["version", "url", "hash", "size", "missing"])("rejects a public %s mismatch", (kind) => {
    const result = verify((feeds, downloads) => {
      const feed = feeds["latest-mac.yml"], asset = feed.files[0];
      if (kind === "version") feed.version = "0.1.44";
      if (kind === "url") asset.url = "https://example.invalid/untrusted.zip";
      if (kind === "hash") asset.sha512 = "A".repeat(86) + "==";
      if (kind === "size") asset.size++;
      if (kind === "missing") delete downloads[asset.url];
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/wrong version|unexpected asset URLs|wrong downloaded SHA512|wrong downloaded size|public download failed/);
  });
});

describe("scoped Windows confirmation", () => {
  it("keeps default CI complete and retains the full test command", () => {
    const ci = load("ci.yml");
    expect(triggers(ci).workflow_dispatch.inputs.windows_only.default).toBe(false);
    for (const job of ["quality", "vitest"]) expect(ci.jobs[job].strategy.matrix.os, job).toBe(LIGHT_OR_FULL_OS);
    expect(ci.jobs.vitest.steps.find(step => step.name === "Run Vitest shard").run).toContain("--tier gate");
    expect(ci.jobs.quality.steps.some(step => step.run === "pnpm test:electron")).toBe(true);
    expect(ci.jobs['control-plane'].if).toBe('${{ !inputs.windows_only && !inputs.human_files }}');
    expect(ci.jobs['package-linux'].if).toBe('${{ !inputs.windows_only && !inputs.human_files }}');
  });
});

// CIOPT-1019: a ci/try dispatch is light (gate tiers on Ubuntu + Windows, broker:test, test:electron); main, pull_request and a
// dispatch with full=true (or a ci/try branch ending -full) run everything. release-ci-gate.mjs still demands every job of a full run.
const FULL_RUN = "(github.event_name != 'workflow_dispatch' || inputs.full || endsWith(github.ref_name, '-full'))";
const LIGHT_OR_FULL_OS = `\${{ fromJSON(inputs.windows_only && '["windows-latest"]' || !${FULL_RUN} && '["ubuntu-24.04","windows-latest"]' || '["macos-latest","ubuntu-24.04","windows-latest"]') }}`;

describe("light ci/try runs and full runs (CIOPT-1019)", () => {
  it("human and extended jobs and the macOS shards run only on a full run; the Windows gate never waits for a self-hosted PC", () => {
    const ci = load("ci.yml");
    expect(triggers(ci).workflow_dispatch.inputs.full.default).toBe(false);
    expect(ci.jobs.extended.if).toContain(FULL_RUN);
    expect(ci.jobs.human.if).toContain(FULL_RUN);
    expect(ci.jobs.required.needs).toContain("human");
    const required = ci.jobs.required.steps[0].run;
    expect(required).toContain('test "$HUMAN" = success || { test "$FULL_RUN" != true && test "$HUMAN" = skipped; }');
    // MAIN-RULING r215: the Windows gate runs on GitHub-hosted runners only. The two self-hosted PCs run one job each at a time.
    for (const job of ["quality", "vitest"]) expect(ci.jobs[job]["runs-on"], job).toBe("${{ matrix.os }}");
    expect(JSON.stringify(ci)).not.toContain("pull_request_target");
  });

  // H05 (Sean 12-05 firstrun-layout-gate): the first run as a person meets it was only ever walked on a full run, at one size.
  it("walks the first run on every run, light dispatches too, at both window sizes on a fresh folder, and required waits on it", () => {
    const ci = load("ci.yml");
    expect(Object.keys(ci.jobs)).toContain("first-run-layout");
    const job = ci.jobs["first-run-layout"];
    expect(job.if).toBe("${{ !inputs.windows_only && !inputs.human_files && !inputs.vitest_file }}");
    expect(job.strategy.matrix.viewport).toEqual(["1288x810", "1440x900"]);
    const walk = job.steps.find(step => step.run?.includes("src/e2e/first-run-layout.human.spec.ts"));
    expect(walk.env.FRL_VIEWPORT).toBe("${{ matrix.viewport }}");
    expect(walk.run).toContain("pnpm exec playwright test --config playwright.first-run.config.ts src/e2e/first-run-layout.human.spec.ts");
    expect(walk.run).toContain('test ! -e "$MURAGE_E2E_DATA_DIR"');
    expect(ci.jobs.required.needs).toContain("first-run-layout");
    expect(ci.jobs.required.steps[0].run).toContain('test "$FIRST_RUN_LAYOUT" = success\n');
  });
});

// The shared parts' widths, touch sizes and real-browser focus: the full human job runs only on full runs.
describe("shared look parts in CI", () => {
  it("runs look-kit.human.spec.ts on every run, under its own config, in a job required waits on", () => {
    const ci = load("ci.yml");
    const step = ci.jobs.quality.steps.find(step => step.run === "pnpm exec playwright test -c src/e2e/look-kit.config.ts");
    expect(step.if).toBe("${{ !cancelled() && matrix.os == 'ubuntu-24.04' }}");
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step.env.MURAGE_E2E_DATA_DIR).toBe("${{ runner.temp }}/murage-e2e-scratch");
    expect(ci.jobs.quality.if).toBe("${{ !inputs.human_files }}");
    expect(ci.jobs.required.needs).toContain("quality");
  });
});

describe("scoped Ubuntu human confirmation", () => {
  it.each(["human", "human-confirmation"])("installs the browser engines used by %s specs", job => {
    const install = load("ci.yml").jobs[job].steps.find(step => step.run?.startsWith("pnpm exec playwright install "));
    expect(install?.run).toBe("pnpm exec playwright install --with-deps chromium webkit");
  });

  it("uses explicit manual selection while preserving default CI", () => {
    const ci = load("ci.yml");
    expect(triggers(ci).workflow_dispatch.inputs.human_files.type).toBe("string");
    for (const job of ["quality", "vitest"]) expect(ci.jobs[job].if, job).toBe('${{ !inputs.human_files }}');
    expect(ci.jobs.human.if).toBe(`\${{ !inputs.windows_only && !inputs.human_files && ${FULL_RUN} }}`);
    const job = ci.jobs["human-confirmation"];
    expect(job.if).toBe("${{ github.event_name == 'workflow_dispatch' && inputs.human_files != '' }}");
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job.steps.find(step => step.name === "Confirm selected human specs").run).toContain('playwright test "${shared_paths[@]}" --retries=0 --trace=on');
    expect(job.steps.find(step => step.name === "Confirm selected human specs").run).toContain('node scripts/run-isolated-human-specs.mjs "${human_paths[@]}" -- --retries=0 --trace=on');
    expect(job.steps.find(step => step.name === "Upload human screenshots and traces").if).toBe("always()");
  });

  // FOLLOW4 (CLAC3 verifier): the root playwright.config.ts routes its
  // outputDir through src/e2e/evidence.ts, which refuses to run without
  // MURAGE_E2E_DATA_DIR, so every CI step that runs it sets the variable to
  // a directory outside the checkout and uploads that directory's
  // human-results, not test-results/ from the repository.
  it("runs the human specs with their evidence outside the checkout", () => {
    const ci = load("ci.yml");
    // SAFEWIPE1: the rig wipes this directory, so the name carries a "scratch" segment.
    const evidence = "${{ runner.temp }}/murage-e2e-scratch";
    const scoped = ci.jobs["human-confirmation"];
    expect(scoped.steps.find(step => step.name === "Confirm selected human specs").env.MURAGE_E2E_DATA_DIR).toBe(evidence);
    expect(scoped.steps.find(step => step.name === "Upload human screenshots and traces").with.path).toBe(`${evidence}/human-results\n${evidence}/isolated-results\n`);
    const test = ci.jobs.human;
    expect(test.steps.find(step => step.name === "Run human specs").env.MURAGE_E2E_DATA_DIR).toBe(evidence);
    expect(test.steps.find(step => step.name === "Upload human spec traces on failure").with.path).toBe(`${evidence}/human-results\n${evidence}/isolated-results\n`);
    for (const job of Object.values(ci.jobs)) {
      for (const step of job.steps ?? []) expect(String(step.with?.path ?? ""), step.name).not.toMatch(/(^|\n)\s*test-results\s*($|\n)/);
    }
  });

  // The full suite outgrew one 30-minute job on one worker, so it is split
  // with Playwright's --shard. A matrix that disagrees with the shard total
  // would silently skip (or repeat) part of the suite and still go green.
  it("shards the full human suite so every shard runs and each spec runs once", () => {
    const ci = load("ci.yml");
    const job = ci.jobs.human;
    const shards = job.strategy.matrix.human_shard;
    expect(shards.length).toBeGreaterThan(1);
    expect(shards).toEqual(Array.from({ length: shards.length }, (_, index) => index + 1));
    // One red shard must not cancel the others: their results are the evidence.
    expect(job.strategy["fail-fast"]).toBe(false);
    const step = job.steps.find(item => item.name === "Run human specs");
    expect(step.env.HUMAN_SHARD).toBe(`\${{ matrix.human_shard }}/${shards.length}`);
    expect(step.run).toBe('pnpm test:human --shard="$HUMAN_SHARD"');
    const isolated = job.steps.find(item => item.name === "Run the human specs that need a harness of their own");
    expect(isolated.env.HUMAN_SHARD).toBe(step.env.HUMAN_SHARD);
    expect(job.name).toContain(`\${{ matrix.human_shard }}/${shards.length}`);
    // upload-artifact refuses a second artifact with the same name in a run.
    expect(job.steps.find(item => item.name === "Upload human spec traces on failure").with.name).toContain("${{ matrix.human_shard }}");
    expect(ci.jobs.required.needs).toContain("human");
    expect(ci.jobs.required.steps[0].env.HUMAN).toBe("${{ needs.human.result }}");
  });
});

describe("no upstream identity ships in .github/", () => {
  it.each(["release.yml", "prepare-release.yml", "ci.yml"])("%s is clean", (name) => {
    expect(read(name)).not.toMatch(/openmausbot|milind-soni|openmaus|omb_|ogb_/i);
  });

  it("every release repo reference is ours", () => {
    for (const name of ["release.yml", "prepare-release.yml"]) {
      for (const match of read(name).matchAll(/([\w.-]+)\/murage-releases/g)) {
        expect(match[1], name).toBe("FerroxLabs");
      }
    }
  });
});

// 0.1.62 audit C8: a release must not start from a commit CI never passed,
// and the Linux checksums must be signed by a key a downloader can check.
describe("release.yml provenance gates (audit C8)", () => {
  const release = load("release.yml");
  const stepBy = (job, needle) => release.jobs[job].steps.find(step => String(step.name ?? "").includes(needle));

  it.each(["mac", "windows", "linux"])("%s checks the shipped publisher key before packaging", (job) => {
    const steps = release.jobs[job].steps;
    const guard = steps.find(step => step.run === "node scripts/check-release-key.mjs");
    expect(guard).toBeDefined();
    expect(guard.if).toBeUndefined();
    expect(steps.indexOf(guard)).toBeLessThan(steps.findIndex(step => step.name?.startsWith("Package")));
  });

  it("a CI gate job refuses a pinned commit CI did not pass, beside the builds", () => {
    const step = stepBy("ci-gate", "CI passed");
    expect(step, "a step named for the CI gate").toBeDefined();
    expect(step.run).toContain("scripts/release-ci-gate.mjs");
    expect(step.env.SHA).toBe("${{ needs.prepare.outputs.sha }}");
    expect(step.env.GH_TOKEN).toBe("${{ github.token }}");
    // reading workflow runs needs actions: read, and nothing wider
    expect(release.jobs["ci-gate"].permissions).toEqual({ contents: "read", actions: "read" });
    // it waits for the CI run a push starts alongside this one
    expect(release.jobs["ci-gate"]["timeout-minutes"]).toBeGreaterThanOrEqual(60);
    expect(step.env.CI_WORKFLOW).toBe("ci.yml");
    expect(load("ci.yml").name).toBe("CI");
    // pinning no longer waits for CI
    expect(release.jobs.prepare.steps.some(s => String(s.run ?? "").includes("release-ci-gate"))).toBe(false);
    expect(release.jobs.prepare["timeout-minutes"]).toBeLessThanOrEqual(30);
  });

  it("platform builds wait for the early probe; staging waits for CI", () => {
    const needs = job => [release.jobs[job].needs].flat();
    // Option A (Sean 2026-11-18T06:42Z): 1.0.19 signs Windows in-job exactly as 1.0.18 shipped; controller-admitted signing + SAC qualification are the first post-release item.
    for (const job of ["windows", "linux"]) {
      expect(needs(job), job).toEqual(["prepare", "preflight"]);
    }
    // mac also waits for its staged downloads (scripts/mac-build-inputs.test.mjs); that job cannot fail it.
    expect(needs("mac")).toEqual(["prepare", "preflight", "mac-inputs"]);
    expect(release.jobs["windows-signing"]).toBeUndefined();
    expect(release.jobs["windows-preparation"]).toBeUndefined();
    expect(needs("mac-x64")).toEqual(["prepare", "preflight", "mac"]);
    expect(needs("assemble")).toEqual(["prepare"]);
    expect(needs("stage")).toEqual(expect.arrayContaining(["ci-gate", "mac", "mac-x64", "windows", "linux"]));
    // nothing that creates a draft or touches murage-releases runs before assemble
    for (const job of ["mac", "mac-x64", "windows", "linux"]) {
      expect(JSON.stringify(release.jobs[job]), job).not.toContain("RELEASES_PAT");
      expect(JSON.stringify(release.jobs[job]), job).not.toContain("release-guard.mjs upload");
    }
    expect(release.jobs["abort-on-ci-failure"]).toBeUndefined();
  });

  it("the x64 smoke runs natively on an Intel runner with one retry", () => {
    const job = release.jobs["mac-x64"];
    expect(job["runs-on"]).toBe("${{ vars.MURAGE_MAC_INTEL_RELEASE_RUNNER || 'macos-15-intel' }}");
    expect(release.jobs.mac["runs-on"]).toBe("${{ vars.MURAGE_MAC_RELEASE_RUNNER || 'macos-15-xlarge' }}");
    const smoke = stepBy("mac-x64", "Qualify packaged WhatsApp (darwin-x64)");
    expect(smoke.run).toContain("for attempt in 1 2");
    expect(smoke.run).not.toContain("arch -x86_64");
    expect(JSON.stringify(release.jobs.mac)).not.toContain("--arch x64");
    const handoff = release.jobs.mac.steps.find(s => s.with?.name === "mac-x64-app-smoke");
    expect(handoff).toBeDefined();
  });

  it("the Linux job signs SHA256SUMS and ships the signature", () => {
    const sign = stepBy("linux", "Sign the checksums");
    expect(sign, "a signing step").toBeDefined();
    expect(sign.env.GPG_PRIVATE_KEY).toBe("${{ secrets.RELEASE_GPG_PRIVATE_KEY }}");
    expect(sign.run).toContain("--detach-sign");
    expect(sign.run).toContain("SHA256SUMS-ubuntu-x64.txt.asc");
    // no unsigned Linux release: the app ships the release key and refuses an unsigned update
    expect(sign.run).toMatch(/RELEASE_GPG_PRIVATE_KEY is not set[^\n]*\n\s*exit 1/);
    // the signature is checked the way a Linux install checks it: Murage's verifier and the shipped key
    expect(sign.run).toContain("verifyDetachedSignature");
    expect(sign.run).toContain("electron/release-key.asc");
    const upload = release.jobs.linux.steps.find(step => step.with?.name === "linux-release");
    expect(upload.with.path).toContain("release/SHA256SUMS-ubuntu-x64.txt.asc");
  });

  it("the Linux job stays read-only under the exact write allowlist", () => {
    expect(release.jobs.linux.permissions).toEqual({ contents: "read" });
    expect(release.jobs.linux.steps.some(item => String(item.uses ?? "").startsWith("actions/attest-build-provenance@"))).toBe(false);
  });

  it("staging always requires the Linux checksum signature and an exact asset count", () => {
    const gate = release.jobs.stage.steps.find(step => String(step.name).startsWith("Refuse an incomplete installer"));
    expect(gate.run).toMatch(/^\s*SHA256SUMS-ubuntu-x64\.txt\.asc\s*$/m);
    expect(gate.run).toContain('"${#required[@]}"');
  });

  it("staging admits the complete signed installer set and refuses missing or stray assets", () => {
    const gate = stepBy("stage", "Refuse an incomplete installer");
    const version = "1.0.20";
    const signature = "SHA256SUMS-ubuntu-x64.txt.asc";
    const files = [
      "latest-linux.yml", "latest-mac.yml", "latest.yml",
      ...["amd64.deb", "arm64.dmg", "arm64.dmg.blockmap", "arm64.zip", "arm64.zip.blockmap",
        "setup.exe", "setup.exe.blockmap", "x64.dmg", "x64.dmg.blockmap", "x64.zip",
        "x64.zip.blockmap", "x86_64.AppImage"].map(suffix => `Murage-${version}-${suffix}`),
      "Murage-amd64.deb", "Murage-intel.dmg", "Murage-setup.exe", "Murage.AppImage", "Murage.dmg",
      "SHA256SUMS-ubuntu-x64.txt", signature, `capability-db-${version}.json`,
    ];
    function verify(names) {
      const dir = mkdtempSync(join(tmpdir(), "release-stage-"));
      try {
        mkdirSync(join(dir, "assets"));
        for (const name of names) writeFileSync(join(dir, "assets", name), "fixture");
        return spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", gate.run], {
          cwd: dir, env: { ...process.env, VERSION: version }, encoding: "utf8",
        });
      } finally {
        removeTempDirSync(dir);
      }
    }
    expect(verify(files).status).toBe(0);
    const stray = verify([...files, "stray.txt"]);
    expect(stray.status).toBe(1);
    expect(stray.stdout).toContain("unexpected release asset set");
    const missing = verify(files.filter(name => name !== signature));
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain(`missing or empty release asset: ${signature}`);
  });
});

describe("release-ci-gate verdict (audit C8)", () => {
  let verdict;
  beforeAll(async () => {
    const { ciVerdict, FULL_RUN_JOBS, REQUIRED_JOB } = await import("./release-ci-gate.mjs");
    const jobsFor = job => [...FULL_RUN_JOBS.map(name => ({ name, conclusion: "success" })), { name: REQUIRED_JOB, conclusion: job.conclusion === "success" ? "success" : "failure" }];
    verdict = (runs, sha) => ciVerdict(runs, sha, { jobsFor });
  });
  const SHA = "a".repeat(40);
  const run = (over = {}) => ({ head_sha: SHA, status: "completed", conclusion: "success", event: "push", ...over });

  it("passes when a CI run on that commit concluded success", () => {
    expect(verdict([run()], SHA)).toEqual({ state: "pass", reason: expect.any(String) });
  });
  it("fails on a failed run, even next to an older green one", () => {
    expect(verdict([run({ conclusion: "failure" })], SHA).state).toBe("fail");
    expect(verdict([run({ conclusion: "failure", run_attempt: 1 }), run({ run_attempt: 2 })], SHA).state).toBe("pass");
  });
  it("waits while the run is queued or in progress, and fails with none at all", () => {
    expect(verdict([run({ status: "in_progress", conclusion: null })], SHA).state).toBe("wait");
    expect(verdict([], SHA).state).toBe("none");
  });
  it("ignores runs for other commits and cancelled or skipped runs", () => {
    expect(verdict([run({ head_sha: "b".repeat(40) })], SHA).state).toBe("none");
    expect(verdict([run({ conclusion: "cancelled" })], SHA).state).toBe("fail");
    expect(verdict([run({ conclusion: "skipped" })], SHA).state).toBe("fail");
  });
});

describe("tests CI's shards leave out still run (nightly.yml)", () => {
  const ci = load("ci.yml");
  const nightly = load("nightly.yml");
  const root = dirname(workflows).replace(/[\\/]\.github$/, "");
  const viteConfig = readFileSync(join(root, "vite.config.ts"), "utf8");

  it("CI's shards leave out exactly the two tags vite.config.ts defines, and nightly runs each of them", () => {
    for (const tag of ["nightly", "perf-budget"]) expect(viteConfig).toContain(`name: "${tag}"`);
    for (const [job, name] of [["vitest", "Run Vitest shard"], ["extended", "Run extended shard"]]) {
      expect(ci.jobs[job].steps.find(step => step.name === name).run, job).toContain("--tags-filter='!nightly && !perf-budget'");
    }
    const slow = nightly.jobs.slow;
    expect(slow.strategy.matrix.os).toEqual(["macos-latest", "ubuntu-24.04", "windows-latest"]);
    expect(slow.steps.some(step => step.uses === "./.github/actions/vitest-runtime")).toBe(true);
    expect(slow.steps.find(step => step.name === "Run the nightly tests").run).toContain("--tags-filter=nightly");
    expect(nightly.jobs["nightly-scale"].steps.find(step => step.name === "Run the whole-file scale tests").run).toContain("ci-test-tiers.mjs list --tier nightly");
    // The perf-budget job needs host and SSH secrets, so it lives in a private-only workflow that the public
    // scrub removes (scrub.sh). Public nightly.yml must never hold it; when the private file exists, check it.
    expect(nightly.jobs).not.toHaveProperty("perf-budget");
    const perfPath = join(workflows, "nightly-perf.yml");
    if (existsSync(perfPath)) {
      const perf = load("nightly-perf.yml").jobs["perf-budget"].steps.find(step => step.name === "Run the perf-budget tests on dedicated hardware");
      expect(perf.run).toContain("scripts/scale/hz-vitest.sh");
      expect(perf.run).toMatch(/ perf-budget$/m);
    }
  });

  it("runs nightly and on demand, and its one result fails when the slow job fails", () => {
    expect(triggers(nightly).schedule?.length).toBeGreaterThan(0);
    expect(triggers(nightly)).toHaveProperty("workflow_dispatch");
    // MAIN RULING INT-CONFLICT-DEFAULT c24d4d9fef 619386c4b7: slow tests block nightly. The portal journeys left nightly by MAIN-RULING q1025-nightlyfix :13903 (dead code).
    // lock-stress blocks nightly by MAIN-RULING q1025-dbgate (b) (ff09fe82ba).
    expect(nightly.jobs.nightly.needs).toEqual(["slow", "nightly-scale", "lock-stress", "real-engine-package", "real-engine"]);
    expect(nightly.jobs.nightly.if).toBe("${{ always() }}");
    expect(nightly.jobs.nightly.steps[0].run).toContain('test "$SLOW" = success');
  });

  it("runs whole-file scale separately on every OS and requires its result", () => {
    const { slow, "nightly-scale": scale, nightly: aggregate } = nightly.jobs;
    expect(aggregate.needs).toEqual(expect.arrayContaining(["slow", "nightly-scale"]));
    for (const [id, job] of Object.entries(nightly.jobs)) {
      if (job.steps?.some(step => /--tags-filter=nightly|ci-test-tiers\.mjs list --tier nightly/.test(step.run ?? ""))) {
        expect(aggregate.needs, id).toContain(id);
      }
    }
    expect(slow.steps.some(step => step.run?.includes("ci-test-tiers.mjs list --tier nightly"))).toBe(false);
    expect(slow.strategy.matrix.shard).toEqual([1, 2, 3]);
    expect(slow.steps.find(step => step.name === "Run the nightly tests").run).toContain("--config vitest.nightly.config.ts --shard=${{ matrix.shard }}/3");
    expect(scale.strategy.matrix.os).toEqual(slow.strategy.matrix.os);
    expect(Object.keys(scale.strategy.matrix)).toEqual(["os"]);
    expect(scale["runs-on"]).toBe("${{ matrix.os }}");
    expect(scale.if).toBeUndefined();
    expect(scale["continue-on-error"]).toBeUndefined();
    expect(scale.steps.some(step => step.uses === "./.github/actions/vitest-runtime")).toBe(true);
    const run = scale.steps.find(step => step.name === "Run the whole-file scale tests");
    expect(run.if).toBeUndefined();
    expect(run["continue-on-error"]).toBeUndefined();
    expect(run.run.trimEnd().split("\n").at(-1)).toBe('node node_modules/vitest/vitest.mjs run "${args[@]}"');
    expect(aggregate.steps[0].env.SCALE).toBe("${{ needs.nightly-scale.result }}");
    expect(aggregate.steps[0].run.split("\n")).toContain('test "$SCALE" = success');
  });

  it("balances measured heavy files and includes untimed files exactly once", async () => {
    const heavy = ["server/memory/testing/b34-extractor-adapter.test.ts", "server/memory/msearch-r6.test.ts"]
      .map(file => ({ moduleId: join(root, file) }));
    const untimed = ["a", "b", "c"].map(file => ({ moduleId: join(root, `${file}.test.ts`) }));
    const files = [...untimed, ...heavy];
    const shard = index => new NightlySequencer({ config: { root, shard: { index, count: 2 } } }).shard(files);
    const [first, second] = await Promise.all([shard(1), shard(2)]);
    expect(first).toEqual([heavy[0]]);
    expect(second).toEqual([heavy[1], ...untimed]);
  });

  it("assigns files through the production nightly config: `vitest run --shard` uses the weighted sequencer", async () => {
    // Real entry point: the `vitest run --config vitest.nightly.config.ts --shard=N/3` command nightly.yml runs. The file filters
    // keep it to the timed files and -t matches no test, so each shard only reports which files it was assigned.
    const timed = [...readFileSync(new URL("./nightly-sequencer.mjs", import.meta.url), "utf8").matchAll(/^  "(server\/[^"]+)"/gm)].map(match => match[1]);
    expect(timed.length).toBeGreaterThan(20);
    const assigned = index => {
      const out = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", "--config", "vitest.nightly.config.ts",
        `--shard=${index}/3`, "-t", "no-test-matches-this", "--reporter=json", ...timed], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, timeout: 240000 });
      const report = JSON.parse(out.stdout.slice(out.stdout.indexOf("{")));
      return report.testResults.map(result => result.name);
    };
    const shards = [1, 2, 3].map(assigned);
    const all = shards.flat();
    expect(all.length).toBe(timed.length);
    expect(new Set(all).size).toBe(timed.length);
    const expected = await Promise.all([1, 2, 3].map(index => new NightlySequencer({ config: { root, shard: { index, count: 3 } } })
      .shard(all.map(moduleId => ({ moduleId })))));
    for (const index of [0, 1, 2]) expect(shards[index].slice().sort()).toEqual(expected[index].map(file => file.moduleId).sort());
    const heavy = ["server/memory/testing/b34-extractor-adapter.test.ts", "server/memory/msearch-r6.test.ts", "server/memory/writetime-differential.test.ts"]
      .map(file => shards.findIndex(files => files.some(name => name.replaceAll("\\", "/").endsWith(`/${file}`))));
    expect(heavy).toEqual([0, 1, 2]);
  }, 300000);

  it("requires both the engine package and matrix to succeed before nightly passes", () => {
    const aggregate = nightly.jobs.nightly;
    const step = aggregate.steps[0];
    const env = {
      ...process.env,
      ...Object.fromEntries(Object.keys(step.env).map(name => [name, "success"])),
      REAL_ENGINE_PACKAGE: "success",
      REAL_ENGINE: "success",
      REAL_ENGINE_RUNNER: "on",
    };
    const status = (overrides = {}) => spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], {
      env: { ...env, ...overrides },
    }).status;
    expect(step.env.REAL_ENGINE_RUNNER).toBe("${{ vars.MURAGE_REAL_ENGINE_RUNNER }}");
    expect(status()).toBe(0);
    for (const [name, job] of [["REAL_ENGINE_PACKAGE", "real-engine-package"], ["REAL_ENGINE", "real-engine"]]) {
      for (const result of ["skipped", "failure", "cancelled", ""]) {
        expect(status({ [name]: result }), `${job}: ${result || "missing"}`).toBe(1);
      }
      expect(aggregate.needs).toContain(job);
      expect(step.env[name]).toBe(`\${{ needs.${job}.result }}`);
    }
  });

  it("with the real-engine runner off by config, the skipped engine legs report NOT-RUN and the other jobs alone decide nightly", () => {
    // MAIN-RULING 2026-12-02T16:51:10Z: both real-engine jobs are skipped whenever vars.MURAGE_REAL_ENGINE_RUNNER is not 'on', which made every public
    // nightly red by construction (run 46798174076). Skipped by config is NOT-RUN, printed; release-ci-gate.mjs still requires its own real-engine verdict.
    const step = nightly.jobs.nightly.steps[0];
    const run = (overrides = {}) => spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", step.run], {
      env: { ...process.env, SLOW: "success", SCALE: "success", LOCK_STRESS: "success", REAL_ENGINE_PACKAGE: "skipped", REAL_ENGINE: "skipped", ...overrides },
      encoding: "utf8",
    });
    for (const runner of ["", "off"]) {
      const off = run({ REAL_ENGINE_RUNNER: runner });
      expect({ runner, status: off.status, stdout: off.stdout }).toEqual({ runner, status: 0, stdout: expect.stringContaining("real-engine: NOT-RUN by config") });
      // skipped is the only result the off runner can produce; anything else, and every other red job, still fails nightly
      for (const name of ["REAL_ENGINE_PACKAGE", "REAL_ENGINE"]) for (const result of ["success", "failure", "cancelled", ""]) expect(run({ REAL_ENGINE_RUNNER: runner, [name]: result }).status, `${runner} ${name}=${result}`).toBe(1);
      for (const name of ["SLOW", "SCALE"]) expect(run({ REAL_ENGINE_RUNNER: runner, [name]: "failure" }).status, `${runner} ${name}`).toBe(1);
    }
    expect(run({ REAL_ENGINE_RUNNER: "on" }).status).toBe(1);
  });

  it("the release gate reads this workflow", () => {
    const release = load("release.yml");
    const gate = release.jobs["ci-gate"].steps.find(step => step.id === "gate");
    expect(gate.env.NIGHTLY_WORKFLOW).toBe("nightly.yml");
  });

  it("shard caps sit above the slowest expected shard, and a cancelled shard is never the plan", () => {
    const plan = ci.jobs.vitest.strategy;
    const ids = JSON.parse(plan.matrix.vitest_shard.match(/\|\| '(\[[^']+\])'/)[1]);
    expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(plan["max-parallel"]).toBe(30);
    expect(ci.jobs.vitest["timeout-minutes"]).toBe("${{ matrix.os == 'windows-latest' && 60 || matrix.os == 'macos-latest' && 45 || 330 }}");
    expect(nightly.jobs.slow["timeout-minutes"]).toBeGreaterThanOrEqual(120);
  });
});

describe("only GATE tests block CI (ci/gate-tests.txt)", () => {
  it("classifies every Vitest file exactly once, each gate file with its OSes and the failure it prevents", async () => {
    expect((await checkRepository()).problems).toEqual([]);
  }, process.platform === "win32" ? 75_000 : 45_000); // A cold native scan took 59 s.

  it("runs Cloud home GATE tests on Linux only, and every GATE file on at least one OS", () => {
    const { gate } = readLists();
    for (const [path, entry] of gate) {
      expect(entry.oses.length, path).toBeGreaterThan(0);
      if (path === "server/cloud-home/i16c-r5.test.ts") expect(entry.oses, path).toEqual(["linux", "mac", "windows"]); // Pure policy checks run everywhere.
      else if (path.startsWith("server/cloud-home/")) expect(entry.oses, path).toEqual(["linux"]);
    }
    const count = os => (os === "windows" ? 60 : 10);
    const shards = os => Array.from({ length: count(os) }, (_, i) => select({ tier: "gate", os, shard: `${i + 1}/${count(os)}` }).files).flat();
    const all = new Set(["linux", "mac", "windows"].flatMap(shards));
    for (const config of configGateRunners()) {
      const runner = load("ci.yml").jobs.vitest.steps.find(step => step.run?.includes(config) && step.run.includes("--config"));
      expect(runner, `${config} needs a blocking runner on the Vitest OS matrix`).toBeDefined();
      expect(runner["continue-on-error"]).toBeUndefined();
      expect(runner.if).toBe("${{ !cancelled() && inputs.vitest_file == '' && matrix.vitest_shard == 1 }}");
    }
    // Node GATE files run in quality, not in Vitest shards. Prove that
    // runner is blocking and covers every declared OS before counting them.
    const quality = load("ci.yml").jobs.quality;
    expect(quality["continue-on-error"]).toBeUndefined();
    expect(quality.strategy.matrix.os).toBe(LIGHT_OR_FULL_OS);
    const nodeStep = quality.steps.find(step => step.run === "pnpm test:electron");
    expect(nodeStep).toBeDefined();
    expect(nodeStep.if).toBeUndefined();
    expect(nodeStep["continue-on-error"]).toBeUndefined();
    expect(load("ci.yml").jobs.required.needs).toContain("quality");
    for (const file of nodeGateFiles().filter(file => gate.has(file))) {
      expect(all.has(file), `${file} must not run in Vitest`).toBe(false);
      all.add(file);
    }
    const configured = new Set(["linux", "mac", "windows"].flatMap(os => [...configGateRunners()].flatMap(config => select({ tier: "gate", os, config }).files)));
    for (const file of configured) {
      expect(all.has(file), `${file} must run only through its own config`).toBe(false);
      all.add(file);
    }
    expect(all).toEqual(new Set(gate.keys()));
    const linux = shards("linux");
    expect(new Set(linux).size).toBe(linux.length);
  });

  it("derives a file's OSes from its own top-level platform guards, and is unsure means all", () => {
    expect(deriveOses("server/cloud-home/x.test.ts", "describe('x', () => {});")).toBe("linux");
    expect(deriveOses("server/a.test.ts", 'describe.skipIf(process.platform === "win32")("a", () => {});')).toBe("linux+mac");
    expect(deriveOses("server/a.test.ts", 'describe.runIf(process.platform === "darwin")("a", () => {});')).toBe("mac");
    expect(deriveOses("server/a.test.ts", 'describe.skipIf(process.platform !== "linux")("a", () => {});\ndescribe("b", () => {});')).toBe("all");
    expect(deriveOses("server/a.test.ts", "const x = 1;")).toBe("all");
  });
});

describe("native arm64 S4 power qualification", () => {
  it("builds the cage, enables its source-path userns profile and smokes it before the focused tests", () => {
    const ci = load("ci.yml");
    const job = ci.jobs["host-power-arm64"];
    expect(job["runs-on"]).toBe("ubuntu-24.04-arm");
    expect(Object.values(ci.jobs).filter(job => job["runs-on"] === "ubuntu-24.04-arm")).toHaveLength(1);
    expect(job.if).toBe('${{ !inputs.windows_only && !inputs.human_files }}');
    expect(job["continue-on-error"]).toBeUndefined();
    const steps = job.steps;
    const install = steps.findIndex(step => step.run === "pnpm install --frozen-lockfile");
    const build = steps.findIndex(step => step.run === "pnpm build:murage-cage");
    const profile = steps.findIndex(step => step.run?.includes("sudo apparmor_parser -r"));
    const smoke = steps.findIndex(step => step.run === "dist-native/cage/linux-arm64/bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc --dev /dev true");
    const test = steps.findIndex(step => step.run === "pnpm exec vitest run server/host-power.test.ts server/procs.test.ts scripts/build-murage-cage.test.mjs scripts/power-seccomp.test.mjs");
    expect(install).toBeGreaterThan(-1);
    expect(build).toBeGreaterThan(install);
    expect(profile).toBeGreaterThan(build);
    expect(smoke).toBeGreaterThan(profile);
    expect(test).toBeGreaterThan(smoke);
    expect(steps[profile].run).toContain('[ -d /sys/kernel/security/apparmor ]');
    expect(steps[profile].run).toContain('realpath dist-native/cage/linux-arm64/bwrap');
    expect(steps[profile].run).toContain('profile murage-src-cage-bwrap "%s" flags=(unconfined) { userns, }');
    expect(steps[test].env.MURAGE_TEST_REQUIRE_HOST_POWER_CAGE).toBe("1");
    for (const step of steps.slice(install)) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
    expect(ci.jobs.required.needs).toContain("host-power-arm64");
    expect(ci.jobs.required.steps[0].env.HOST_POWER_ARM64).toBe("${{ needs.host-power-arm64.result }}");
    expect(ci.jobs.required.steps[0].run).toContain('test "$HOST_POWER_ARM64" = success');
  });
});

describe("Signal release gates", () => {
  it.each([null, {}, false, 0, ''])('the actual Signal pin reader omits only explicit null G0 (%j)', g0 => {
    const step = load('release.yml').jobs.prepare.steps.find(s => s.id === 'signal');
    const code = step.run.trim().match(/^node -e '([\s\S]+)'$/)?.[1];
    expect(code).toBeTruthy();
    const root = mkdtempSync(join(tmpdir(), 'signal-release-pin-reader-'));
    try {
      const pinDir = join(root, 'server/channels/signal');
      mkdirSync(pinDir, { recursive: true });
      writeFileSync(join(pinDir, 'runtime-pin.json'), JSON.stringify({ g0 }));
      const output = join(root, 'output.txt');
      const result = spawnSync(process.execPath, ['-e', code], { cwd: root,
        env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(output, 'utf8')).toBe(`enabled=${g0 !== null}\n`);
    } finally { removeTempDirSync(root); }
  });

  it("T-RELEASE-NO-SKIP: only explicit null G0 omits Signal, with an absence assertion on every packaged app", () => {
    const jobs = load("release.yml").jobs;
    const first = Object.keys(jobs)[0];
    const prepare = jobs[first].steps;
    const status = prepare.findIndex(s => s.id === "signal");
    const gateIndex = prepare.findIndex(s => s.run === "node scripts/signal-release-check.mjs");
    expect(status).toBeGreaterThanOrEqual(0);
    expect(status).toBeLessThan(gateIndex);
    expect(prepare[status].run).toContain("g0");
    expect(jobs[first].outputs.signal_enabled).toBe("${{ steps.signal.outputs.enabled }}");
    expect(prepare[gateIndex].if).toBe("steps.signal.outputs.enabled == 'true'");
    expect(prepare[gateIndex].env.RELEASE).toBe("1");
    expect(prepare[gateIndex]["continue-on-error"]).toBeUndefined();
    for (const [job, target, pack, paths] of [
      ["mac", "darwin-arm64", "mac", ["release/mac-arm64/Murage.app/Contents/Resources", "release/mac/Murage.app/Contents/Resources"]],
      ["windows", "win32-x64", "win", ["release/win-unpacked/resources"]],
      ["linux", "linux-x64", "linux", ["release/linux-unpacked/resources"]],
    ]) {
      expect([jobs[job].needs].flat()).toContain(first);
      const steps = jobs[job].steps;
      // Option A (Sean 2026-11-18T06:42Z): 1.0.19 signs Windows in-job exactly as 1.0.18 shipped; controller-admitted signing + SAC qualification are the first post-release item.
      const staging = steps;
      const at = staging.findIndex(s => s.run?.includes(`stage-signal-runtime.mjs --target ${target} --release`));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(staging[at].if).toBe("needs.prepare.outputs.signal_enabled == 'true'");
      expect(staging[at]["continue-on-error"]).toBeUndefined();
      const packaged = steps.findIndex(s => s.run?.includes(`pnpm package:${pack}`));
      expect(packaged).toBeGreaterThanOrEqual(0);
      if (job === "windows") expect(jobs.windows.needs).toEqual([first, "preflight"]);
      expect(at).toBeLessThan(packaged);
      const inventory = steps.findIndex(s => s.run?.includes('node scripts/signal-inventory.mjs'));
      expect(inventory).toBeGreaterThan(packaged);
      expect(steps[inventory].if).toBe("needs.prepare.outputs.signal_enabled == 'true'");
      const absent = steps.findIndex(s => s.run?.includes('node scripts/signal-packaging.mjs --assert-absent'));
      expect(absent).toBeGreaterThan(packaged);
      expect(steps[absent].if).toBe("needs.prepare.outputs.signal_enabled == 'false'");
      for (const path of paths) expect(steps[absent].run).toContain(path);
      for (const step of [steps[inventory], steps[absent]]) expect(step['continue-on-error']).toBeUndefined();
      const whatsapp = steps.find(s => s.name?.startsWith('Qualify packaged WhatsApp'));
      expect(whatsapp.if).toBeUndefined();
      expect(whatsapp.run).toContain('node scripts/whatsapp-inventory.mjs');
    }
    const rc = load("prepare-release.yml").jobs.prepare.steps;
    const at = rc.findIndex(s => s.run === "node scripts/signal-release-check.mjs");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(rc.findIndex(s => s.name === "Prepare the version bump for review"));
    expect(rc[at].env.RELEASE).toBe("1");
    expect(rc[at].if).toBeUndefined(); expect(rc[at]["continue-on-error"]).toBeUndefined();
  });
});

it("T-RELEASE-NO-REBUILD: releases only fetch immutable runtime inputs", () => {
  const release = load("release.yml");
  expect(release.jobs["signal-runtime-inputs"]).toBeUndefined();
  for (const job of Object.values(release.jobs)) for (const step of job.steps ?? []) {
    expect(step.run ?? "").not.toMatch(/build-signal-runtime-inputs|normalize-signal-runtime|jlink|--archive|publish-signal-runtime-inputs/);
  }
  for (const job of ["mac", "windows", "linux"]) {
    const step = release.jobs[job].steps.find(s => s.run?.includes("stage-signal-runtime.mjs"));
    expect(step.run).toMatch(/--release$/);
    expect(step.if).toBe("needs.prepare.outputs.signal_enabled == 'true'"); expect(step["continue-on-error"]).toBeUndefined();
  }
  const manual = load("signal-runtime-inputs.yml");
  expect(Object.keys(manual.on)).toEqual(["workflow_dispatch"]);
  expect(Object.values(manual.jobs).every(j => j["runs-on"] === "ubuntu-24.04")).toBe(true);
  expect(read("signal-runtime-inputs.yml")).not.toContain("RELEASES_PAT");
  const inputs = load("signal-runtime-input-check.yml");
  expect(inputs.on.push.branches).toContain("dev/1019-signal");
  expect(inputs.jobs.inputs.steps.at(-1).run).toContain("--assert-runtime-inputs");
});

describe("previously unwired packages block their CI tier", () => {
  it("runs the standalone push relay suite and requires its result", () => {
    const ci = load("ci.yml");
    const job = ci.jobs["push-relay"];
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job.steps).toContainEqual({ "working-directory": "cloudflare/push-relay", run: "pnpm install --frozen-lockfile --ignore-workspace" });
    expect(job.steps).toContainEqual({ "working-directory": "cloudflare/push-relay", run: "pnpm test" });
    expect(ci.jobs.required.needs).toContain("push-relay");
    expect(ci.jobs.required.steps[0].env.PUSH_RELAY).toBe("${{ needs.push-relay.result }}");
    expect(ci.jobs.required.steps[0].run).toContain('test "$PUSH_RELAY" = success');
  });

  it("keeps the dead cloud-portal journeys off nightly, so they neither run nor decide the nightly result", () => {
    // MAIN-RULING q1025-nightlyfix :13903: cloud-portal/ is dead code (no DNS, the buy path is the murage.ai site checkout); its
    // journeys are parked under fix/portal-buy-r1 until portal-buy passes reviews. Nothing in nightly may build, run or require it.
    const nightly = load("nightly.yml");
    const portalJobs = Object.entries(nightly.jobs).filter(([, job]) => JSON.stringify(job).includes("cloud-portal")).map(([id]) => id);
    expect(portalJobs).toEqual([]);
    expect(nightly.jobs.nightly.needs).toEqual(["slow", "nightly-scale", "lock-stress", "real-engine-package", "real-engine"]);
    expect(nightly.jobs.nightly.steps[0].run).not.toContain("CLOUD_PORTAL");
  });
});

describe("workflow env blocks only use contexts GitHub allows there", () => {
  // GitHub rejects the whole workflow file (0 jobs, run named after the file) when a
  // jobs.<id>.env or top-level env value reads a context that only exists once a job
  // is on a runner (runner, steps, job, env). Set such values from a step via $GITHUB_ENV.
  const dir = new URL("../.github/workflows/", import.meta.url);
  const files = readdirSync(dir).filter(name => /\.ya?ml$/.test(name)).sort();
  const runnerOnly = /(^|[^\w.-])(runner|steps|job|env)\s*(\.|\[)/;
  const offenders = (env, where) => Object.entries(env ?? {})
    .filter(([, value]) => [...String(value).matchAll(/\$\{\{([\s\S]*?)\}\}/g)].some(([, expr]) => runnerOnly.test(expr)))
    .map(([name]) => `${where} ${name}`);

  it("finds workflows to check", () => {
    expect(files).toContain("release.yml");
    expect(files).toContain("package-win.yml");
  });

  it.each(files)("%s has no runner-only context in workflow-level or job-level env", name => {
    const doc = parse(readFileSync(new URL(name, dir), "utf8"));
    const found = [
      ...offenders(doc.env, "env"),
      ...Object.entries(doc.jobs ?? {}).flatMap(([id, job]) => offenders(job.env, `jobs.${id}.env`)),
    ];
    expect(found).toEqual([]);
  });

  it("flags the runner.temp job-level env that broke release.yml and package-win.yml", () => {
    expect(offenders({ R: "${{ runner.temp }}/windows-pe-sources.json" }, "jobs.windows.env")).toEqual(["jobs.windows.env R"]);
    expect(offenders({ S: "${{ steps.x.outputs.y }}", J: "${{ job.status }}", E: "${{ env.A }}" }, "env")).toEqual(["env S", "env J", "env E"]);
    expect(offenders({ OK: "${{ vars.X }} ${{ github.workspace }}/a ${{ needs.prepare.outputs.sha }} ${{ matrix.os }} ${{ secrets.Y }} ${{ inputs.ref }}" }, "env")).toEqual([]);
  });
});

describe('Fuigo current release qualification', () => {
  it('T-TRUST-F06-workflow: every release checks final packages independently before staging can succeed', () => {
    const { stage, assemble } = load('release.yml').jobs;
    const gate = stage.steps.find(step => step.run === 'node scripts/fuigo-trust-release.mjs');
    expect(gate).toBeDefined();
    expect(gate.if).toBeUndefined(); expect(gate['continue-on-error']).toBeUndefined();
    expect(gate.env).toEqual({
      SHA: '${{ needs.prepare.outputs.sha }}',
      MURAGE_TRUST_EXPECTED_RELEASE: '${{ vars.MURAGE_TRUST_EXPECTED_RELEASE }}',
      MURAGE_TRUST_RECEIPT: '${{ vars.MURAGE_TRUST_RECEIPT }}',
      MURAGE_TRUST_CAPTURES: '${{ vars.MURAGE_TRUST_CAPTURES }}',
    });
    expect(stage.if).toBe("needs.prepare.outputs.should_release == 'true'");
    expect(stage['continue-on-error']).toBeUndefined();
    expect(stage.steps.indexOf(gate)).toBeLessThan(stage.steps.findIndex(step => step.with?.name === 'release-staged-assets-${{ github.run_attempt }}'));
    const wait = assemble.steps.findIndex(step => step.run === 'node scripts/release-guard.mjs wait-stage');
    expect(wait).toBeGreaterThan(-1);
    // publish-prepared lives in the `publish` job, which only starts after assemble (and its wait-stage) succeeded.
    expect(assemble.steps.some(step => step.run === 'node scripts/release-guard.mjs publish-prepared')).toBe(false);
    expect(load('release.yml').jobs.publish.needs).toEqual(expect.arrayContaining(['prepare', 'assemble']));
  });
});

// PUBLISH LOCK (SEAN-YES 12-15): going public is gated by the `publish` GitHub environment's required reviewer.
describe("publish lock", () => {
  const release = load("release.yml");
  const guardCommand = (step, command) => String(step.run ?? "").split("\n").some(line => line.trim() === `node scripts/release-guard.mjs ${command}`);
  it("runs publish-prepared and ring-publish-internal only in a job with environment: publish", () => {
    let seen = 0;
    for (const [name, job] of Object.entries(release.jobs)) {
      for (const step of job.steps ?? []) {
        for (const command of ["publish-prepared", "publish", "ring-publish-internal"]) {
          if (!guardCommand(step, command)) continue;
          seen++;
          expect(job.environment, `${name}: ${command}`).toBe("publish");
        }
      }
    }
    expect(seen).toBe(2);
  });
  it("keeps assemble approval-free: it creates and verifies the draft but never publishes", () => {
    const assemble = release.jobs.assemble;
    expect(assemble.environment).toBeUndefined();
    expect(assemble.steps.some(step => guardCommand(step, "upload-prepared"))).toBe(true);
    expect(assemble.steps.some(step => guardCommand(step, "verify-digests"))).toBe(true);
    expect(assemble.steps.some(step => /Publish|internal ring/.test(String(step.name)) && step.env?.RELEASE_ID)).toBe(false);
  });
  it("the publish job needs prepare and assemble, only when asked, with the same pinned setup", () => {
    expect(Object.keys(release.jobs)).toContain("publish");
    const { publish, assemble } = release.jobs;
    expect(publish.needs).toEqual(["prepare", "assemble"]);
    expect(publish.if).toBe("inputs.publish && needs.prepare.outputs.ring_op == '' && needs.prepare.outputs.should_release == 'true' && needs.prepare.outputs.artifact_only == 'false'");
    expect(publish.permissions.contents).toBe("write");
    for (const step of publish.steps) expect(step.if, step.name).toBeUndefined();
    for (const key of ["uses"]) {
      expect(publish.steps.filter(step => step[key]).map(step => step[key])).toEqual(assemble.steps.filter(step => step[key]).map(step => step[key]));
    }
    expect(publish.steps.find(step => String(step.uses).startsWith("actions/checkout")).with.ref).toBe("${{ needs.prepare.outputs.sha }}");
    expect(publish.steps.findIndex(step => step.run === "node scripts/release-guard.mjs bootstrap")).toBeLessThan(publish.steps.findIndex(step => guardCommand(step, "publish-prepared")));
    expect(publish.steps.findIndex(step => step.run === "node scripts/release-guard.mjs download")).toBeLessThan(publish.steps.findIndex(step => guardCommand(step, "publish-prepared")));
  });
});

// q1026-skiprow (MAIN-RULING :34303, extended CI receipt): a test that starts the shipped 1.0.25 reads it from .r25
// (server/testing/step-back-to-r25.ts r25Root) and fails at setup without it, so every job that runs such a test stages
// that exact tree and installs it before Vitest starts. One row per tier list and the job that runs it.
describe("the shipped 1.0.25 tree (.r25) is staged wherever a listed test starts it", () => {
  const repo = dirname(workflows);
  const r25 = "ffc62f8bb92da768cc1da8b4727a16497d9ccfa8";
  const startsR25 = file => existsSync(join(repo, "..", file)) && /MURAGE_R25_ROOT|\br25Root\(/.test(readFileSync(join(repo, "..", file), "utf8"));
  const listed = list => readFileSync(join(repo, "..", "ci", list), "utf8").split("\n").filter(line => line && !line.startsWith("#")).map(line => line.split("\t")[0]);
  it.each([["gate-tests.txt", "vitest"], ["extended-tests.txt", "extended"]])("%s -> ci.yml:%s", (list, job) => {
    const files = listed(list).filter(startsR25);
    expect(files.length, `setup: ${list} lists a test that starts 1.0.25`).toBeGreaterThan(0);
    const steps = load("ci.yml").jobs[job].steps;
    const stage = steps.findIndex(step => [r25, "git archive", "| tar -x -C .r25"].every(part => (step.run ?? "").includes(part)));
    const install = steps.findIndex(step => (step.run ?? "").includes("pnpm --dir .r25 install --frozen-lockfile"));
    const tests = steps.findIndex(step => /\bvitest(?:\s|\/vitest\.mjs)/.test(step.run ?? ""));
    expect(stage, `ci.yml:${job} stages .r25 (${r25}) for ${files.join(", ")}`).toBeGreaterThan(-1);
    const commands = steps[stage].run;
    expect(commands.indexOf('git fetch --no-tags --no-write-fetch-head --depth=1 origin "$r25"')).toBeGreaterThan(-1);
    expect(commands.indexOf('git archive "$r25"')).toBeGreaterThan(commands.indexOf('git fetch'));
    expect(install, `ci.yml:${job} installs .r25 after staging it`).toBeGreaterThan(stage);
    expect(tests, `ci.yml:${job} runs Vitest after .r25 is installed`).toBeGreaterThan(install);
  });
});

it("builds the production Windows addon before the real Git Bash wipe proof", () => {
  const steps = load("ci.yml").jobs["wipe-proof"].steps;
  const build = steps.findIndex(step => step.uses === "./.github/actions/windows-engine-exclusion");
  const proof = steps.findIndex(step => step.name === "Assert fixture root guard and run real Git Bash proof");
  expect(build, "Windows wipe proof needs the addon implementing the real pipe DACL").toBeGreaterThan(-1);
  expect(proof).toBeGreaterThan(build);
  expect(steps[build].if).toBe(steps[proof].if);
  const addonSteps = load("../actions/windows-engine-exclusion/action.yml").runs.steps;
  const headers = addonSteps.findIndex(step => (step.run ?? "").includes("NODE_HEADERS_DIR="));
  const nativeBuild = addonSteps.findIndex(step => (step.run ?? "").includes("pnpm build:engine-exclusion"));
  expect(headers).toBeGreaterThan(-1);
  expect(nativeBuild).toBeGreaterThan(headers);
  const runtimeSteps = load("../actions/vitest-runtime/action.yml").runs.steps;
  const windowsRuntimeBuild = runtimeSteps.find(step => step.uses === steps[build].uses);
  const otherRuntimeBuild = runtimeSteps.find(step => (step.run ?? "").includes("pnpm build:engine-exclusion"));
  expect(windowsRuntimeBuild?.if).toBe(steps[proof].if);
  expect(otherRuntimeBuild?.if).toBe("runner.os != 'Windows'");
});
