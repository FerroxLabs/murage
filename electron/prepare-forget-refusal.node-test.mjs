// q1026-gg2 (R15G third 2, Opus Medium on a7b5c8b176 and 15189b7edb; the step back = server/installation-memory-downgrade.ts, this lane; the
// dialog = electron/main.mjs prepareForPreviousVersion, this lane; OPEN NO-OWNER none).
// Help > Prepare to reinstall Murage 1.0.2 (or 1.0.18) refused by a Forget the older build cannot keep (MEMORY_PROJECT_FORGET_CUT_UNKEPT,
// MEMORY_FORGOTTEN_IDS_UNKEPT, both from the read-only preflight before any change) told the owner "Murage will be ready for 1.0.2 after
// another start ... picks up where it left off", which no start does. The dialog now says it can't go back and shows the step back's own
// approved refusal words. Entry point: main.mjs's own prepareForPreviousVersion, run from its source (the prepare-work-pending pattern).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { stepBackTarget } from "./previous-release.mjs";

const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const server = readFileSync(new URL("../server/installation-memory-downgrade.ts", import.meta.url), "utf8");
// the step back's own approved refusal (installation-memory-downgrade.ts FORGOTTEN_CORE_IDS_UNKEPT)
const REFUSAL = /const FORGOTTEN_CORE_IDS_UNKEPT = "([^"]+)";/.exec(server)?.[1];

async function prepare(release, code) {
  const start = main.indexOf('async function prepareForPreviousVersion(release) {');
  const end = main.indexOf("\n}\n", start) + 2;
  assert.ok(start >= 0 && end > start, "setup: prepareForPreviousVersion in main.mjs");
  const dialogs = [], recoveries = [];
  let quit = 0;
  const context = {
    app: { isPackaged: true, quit: () => quit++ }, mainWindow: null,
    desktopRecoveryMode: false, desktopShutdownStarted: false, desktopDataOwner: true, desktopDataDir: "/fixture",
    dialog: { showMessageBox: async value => { dialogs.push(value); return { response: 0 }; } },
    runDesktopRecovery: async (command, options) => { recoveries.push([command, options]); throw Object.assign(new Error("fixture"), { code }); },
    noteShutdownCause: () => {}, voiceFinishingDialog: () => null,
    desktopStepUpLanguage: () => "en", systemLanguage: () => "en", ownedDesktopDataDir: () => "/fixture",
    fs: { readFileSync: () => "{}" }, path: { join: () => "/fixture/config.json" },
    downgradeWorkPendingMessage: () => "",
    stepBackTarget, STEP_BACK_1024_DETAIL: "", STEP_BACK_1025_DETAIL: "", STEP_BACK_1025_STOPPED: "fixture 1.0.25 stopped.",
  };
  await vm.runInNewContext(`${main.slice(start, end)}\nprepareForPreviousVersion(${JSON.stringify(release)})`, context);
  return { dialogs, recoveries, quit };
}

for (const [release, to, code] of [["1.0.2", "10", "MEMORY_PROJECT_FORGET_CUT_UNKEPT"], ["1.0.2", "10", "MEMORY_FORGOTTEN_IDS_UNKEPT"], ["1.0.18", "13", "MEMORY_FORGOTTEN_IDS_UNKEPT"]]) {
  test(`PFR ${release} refused by ${code}: the dialog says it can't go back, with the step back's own Forget words, never "after another start"`, async () => {
    assert.ok(REFUSAL, "setup: the approved Forget refusal in installation-memory-downgrade.ts");
    const { dialogs, recoveries, quit } = await prepare(release, code);
    assert.equal(JSON.stringify(recoveries), JSON.stringify([["memory-downgrade", { to }]]), "setup: the step back ran for the release");
    assert.equal(dialogs.length, 2, "setup: the confirm and one answer");
    assert.equal(dialogs[1].message, `Murage can't go back to ${release}.`, `PFR ${release} ${code} title`);
    assert.equal(dialogs[1].detail, REFUSAL, `PFR ${release} ${code} detail`);
    assert.equal(quit, 1);
  });
}

test("PFR-C control: any other stop on 1.0.2 keeps its ready-after-another-start answer", async () => {
  const { dialogs } = await prepare("1.0.2", "DOWNGRADE_PRESERVATION_FAILED");
  assert.equal(dialogs[1].message, "Murage will be ready for 1.0.2 after another start.");
});

// 1.0.24 and 1.0.25 step back elsewhere (memcore step-back, stepBackMemoryFormatTo15): the same codes there keep their own answers
for (const [release, to, title] of [["1.0.24", "14", "Murage will be ready for 1.0.24 after another start."], ["1.0.25", "15", "Murage is not ready for 1.0.25 yet."]]) {
  test(`PFR-C ${release} control: a Forget code from its own step back keeps that release's answer`, async () => {
    const { dialogs, recoveries } = await prepare(release, "MEMORY_FORGOTTEN_IDS_UNKEPT");
    assert.equal(JSON.stringify(recoveries), JSON.stringify([["memory-downgrade", { to }]]), "setup: the step back ran for the release");
    assert.equal(dialogs[1].message, title, `PFR-C ${release} title`);
  });
}
