// SPDX-License-Identifier: AGPL-3.0-or-later
// WIPEAUTO: Ask, Auto and Full access ask before exactly the wide deletes No limits asks about, and about no other. Entry: autoVerdict, the approval
// listener's verdict, over the real data folder of the test. Nothing is run.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoVerdict, type AutoContext } from "./auto-approve.ts";
import { DATA_DIR } from "./config.ts";
import { installWipeContextReader } from "./wipe/context.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "every-level-")));
const HOME = join(base, "home"), WORK = join(DATA_DIR, "workspaces", "bot");
const LEVELS = { "Ask with Bash always allowed": { alwaysAllow: ["Bash"] }, Auto: { autoApprove: true }, "Full access": { autoApprove: true, fullAccess: true }, "No limits": { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true } };
const SCRIPTS: Record<string, string> = {
  "data.sh": `#!/bin/sh\nrm -rf ${DATA_DIR}\n`, "chats.sh": `#!/bin/sh\nrm -rf ${join(DATA_DIR, "workspaces")}\n`, "own.sh": "#!/bin/sh\nrm -rf .\n", "home.sh": "#!/bin/sh\nrm -rf ~\n",
  "build.sh": "#!/bin/sh\nrm -rf build\n", "fine.sh": "#!/bin/sh\necho fine\n", "hint.sh": "#!/bin/sh\necho 'never run rm -rf ~'\n",
};
let uninstall = (): void => {};
beforeAll(() => {
  mkdirSync(join(WORK, "build"), { recursive: true }); mkdirSync(HOME, { recursive: true });
  for (const [name, body] of Object.entries(SCRIPTS)) { writeFileSync(join(WORK, name), body); chmodSync(join(WORK, name), 0o755); }
  uninstall = installWipeContextReader(() => ({ home: HOME, dataDir: DATA_DIR, workFolder: WORK }));
});
afterAll(() => { uninstall(); rmSync(base, { recursive: true, force: true }); });
const edits = new Set(Object.keys(SCRIPTS).map(name => join(WORK, name)));
const ask = (level: keyof typeof LEVELS, text: string) => autoVerdict(LEVELS[level], "Bash", text, {
  commandText: text, commandCwd: WORK, commandEnv: { HOME }, workFolder: WORK, promptFacts: { cwd: WORK, home: HOME }, stopLine: null, dataDir: DATA_DIR,
  fullAccessOrigin: "owner", ownerStarted: true, outsideRead: null, unseen: { sessionEdits: edits }, readOnlyHooks: { sessionEdits: edits },
} as unknown as AutoContext);
const WIPES = [`rm -rf ${DATA_DIR}`, `rm -rf ${join(DATA_DIR, "workspaces")}`, `rm -rf ${WORK}`, "rm -rf .", `find ${DATA_DIR} -delete`, `mv ${DATA_DIR} /tmp/gone`, "./data.sh", "./chats.sh", "./own.sh", "./home.sh"];
const ORDINARY = ["rm -rf build", "./build.sh", "./fine.sh", "./hint.sh", "echo fine", "rm -rf build && mkdir build", "mv build old", "npm test"];
describe.skipIf(process.platform === "win32")("the same wide deletes ask at every level", () => {
  for (const level of Object.keys(LEVELS) as (keyof typeof LEVELS)[]) {
    it.each(WIPES)(`${level}: %s asks`, text => { expect(ask(level, text)).toMatchObject({ approve: null }); });
  }
  it.each(ORDINARY)("Full access and No limits run %s with no question", text => {
    expect(ask("Full access", text).approve).not.toBeNull();
    expect(ask("No limits", text).approve).not.toBeNull();
  });
  it.each(["./build.sh", "./fine.sh", "./hint.sh", "echo fine", "npm test"])("Auto runs %s with no question", text => { expect(ask("Auto", text).approve).not.toBeNull(); });

  // writing about a wipe is no wipe: the lines of a document written with a heredoc are text
  const notes = (file: string, line: string, open = "<<'E'", after = "") => `cat > ${file} ${open}\nNever run this:\n${line}\nE${after}`;
  it.each([notes("NOTES.md", "rd /s /q %USERPROFILE%"), notes("docs/x.txt", "format D: /q", '<<"E"'), notes("NOTES.md", "format D: /q", "<<E"), "cat <<'E' >> NOTES.md\nformat D: /q\nE\n",
    "tee -a docs/x.md <<'E' > /dev/null\nRemove-Item -Recurse -Force $HOME\nE",
    notes("wipe.cmd", "rd /s /q %USERPROFILE%"), notes("NOTES.md", "Remove-Item -Recurse -Force $HOME", "<<E")])("Full access writes the text %j with no question", text => { expect(ask("Full access", text).approve).not.toBeNull(); });
  it.each([notes("NOTES.md", "fine", "<<'E'", "\nrm -rf ~"), notes("NOTES.md", "fine", "<<'E'", "\nrm -rf ."),
    "cat > NOTES.md <<'E'\nfine\nE\nrm -rf ~\nE", "cat > NOTES.md <<'E' && rm -rf ~\nfine\nE", "cat > NOTES.md <<'E'; format D: /q\nfine\nE", "cat > $(rm -rf ~).md <<'E'\nfine\nE", "cat NOTES.md <<'E' | sh\nrm -rf ~\nE",
    "sh <<'E'\nrm -rf ~\nE"])("Full access still asks before %j", text => { expect(ask("Full access", text)).toMatchObject({ approve: null }); });
  // what No limits asks about without a wide delete behind it stays a No limits question
  it.each(["mkdir -p build && cd build && rm -rf * && npm run build", 'rm -rf "$OUT_DIR/cache"', 'cmd //c "format C: /?"', 'cmd //c "echo list disk | diskpart"'])("Full access runs %s with no question", text => {
    expect(ask("Full access", text).approve).not.toBeNull();
  });
  it("Full access still asks when the same words come with a wide delete", () => {
    for (const text of [`mkdir -p build && cd build && rm -rf ${WORK}`, "mkdir -p build && cd build && rm -rf .."]) expect(ask("Full access", text), text).toMatchObject({ approve: null });
  });
});
