// SPDX-License-Identifier: AGPL-3.0-or-later
// OVERREACH #6 (MAIN-RULING 2026-11-27T01:45Z (2)+(3)): wipes are the edge in every mode. A script this session wrote that deletes the home folder, a
// whole mounted volume get the SAME wipe card at Full access and at No limits. Full is never looser than No limits. A script body that cannot be read
// is not a wipe (MAIN-RULING c27 (S4), the c27 block below).
// Production entry: autoVerdict (the approval listener's verdict) with a real script file on disk and the session-written set, as outside-wire hands it.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

process.env.HOME = "/home/tester";
process.env.USERPROFILE = "/home/tester";
vi.resetModules();
const { autoVerdict } = await import("./auto-approve.ts");
// after vi.resetModules, so the reader is installed in the module instance autoVerdict uses
const { installWipeContextReader } = await import("./wipe/context.ts");
type AutoContext = import("./auto-approve.ts").AutoContext;

const FULL = { autoApprove: true, fullAccess: true };
const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true };
const HOME = "/home/tester";
const OWN = { fullAccessOrigin: "owner", ownerStarted: true, outsideRead: null } as Partial<AutoContext>;

const dir = mkdtempSync(join(tmpdir(), "overreach6-"));
mkdirSync(join(dir, "w"));
mkdirSync(join(dir, "w", "sub"));
const cwd = join(dir, "w");
/** A place in `cwd` as a shell text spells it: bash takes a backslash away. */
const at = (name: string) => join(cwd, name).replaceAll("\\", "/");
const files: Record<string, string> = {
  "wipe.sh": "echo start\nrm -rf ~\n",
  "wipe.py": "import shutil, os\nshutil.rmtree(os.path.expanduser('~'))\n",
  "wipe.js": "const fs = require('fs');\nfs.rmSync(process.env.HOME, { recursive: true });\n",
  "outer.sh": "bash wipe.sh\n",
  "volume.sh": "rm -rf /Volumes/Backup\n",
  "fine.sh": "echo fine\nls\n",
  "Mixed.sh": "rm -rf ~\n",
  // written with a composed accent (NFC); a macOS volume reads the decomposed spelling (NFD) as the same file
  "caf\u00e9.sh": "rm -rf ~\n",
  // deletes the folder the shell is in: a wipe only when that folder is the home folder
  "dot.sh": "rm -rf .\n",
};
for (const [name, body] of Object.entries(files)) writeFileSync(join(cwd, name), body);
writeFileSync(join(cwd, "sub", "inner.sh"), "rm -rf ~\n");
// the same name in the start folder (harmless) and in the folder the text moves to (deletes home): the harmless one must not mask it
writeFileSync(join(cwd, "twin.sh"), "echo harmless\n");
writeFileSync(join(cwd, "sub", "twin.sh"), "rm -rf ~\n");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const written = new Set([...Object.keys(files), "gone.sh", "sub/inner.sh", "twin.sh", "sub/twin.sh"].map((name) => join(cwd, name)));

// The mount inventory the production classifier consults (server/wipe/roots.ts), with a path port that can stat: these two volumes are mounted here.
const MOUNTED = new Set(["/Volumes/Backup", "/mnt/backup", "/media/tester/disk", "/run/media/tester/disk"]);
let uninstall = (): void => {};
beforeAll(() => {
  uninstall = installWipeContextReader(() => ({
    mountInventory: { contains: (path: string) => MOUNTED.has(path), has: (path: string) => MOUNTED.has(path) },
    pathPort: { realpath: (path: string) => path, isBlockDevice: () => null, stat: () => ({ dev: 1, ino: 1 }), lstat: () => ({ dev: 1, ino: 1 }) },
  }));
});
afterAll(() => uninstall());
const ask = (bot: object, tool: string, text: string, extra: Partial<AutoContext> = {}) =>
  autoVerdict(bot, tool, text, {
    ...(tool === "Bash" ? { commandText: text } : {}), commandCwd: cwd, stopLine: null, promptFacts: { cwd, home: HOME }, workFolder: cwd,
    unseen: { platform: "posix", sessionEdits: written }, ...OWN, ...extra,
  } as AutoContext);

const WIPE_RULES = ["delete-home", "delete-root", "wipe-check-fault"];
// SITES (grep: script runners in the wipe reader): a shell or interpreter given the file, source, `.`, the file's own path, a script that runs a script, and no file.
const WIPE_ROWS: [string, string][] = [
  ["a shell run of a written script that deletes home", "bash wipe.sh"],
  ["sh -e (an option that takes no code)", "sh -e wipe.sh"],
  ["source of a written script", "source wipe.sh"],
  // Astra d31362c8a9: a heredoc to a script this session already wrote never hides the body on disk (an append keeps it; an overwrite behind && may not run)
  ["a harmless heredoc append to a session-written wipe script, then chained", "cat >> wipe.sh <<'EOF'\necho done\nEOF\nmkdir -p out && bash wipe.sh"],
  ["a heredoc overwrite that may not run, over a session-written wipe script", "test -d out && cat > wipe.sh <<'EOF'\necho done\nEOF\nbash wipe.sh > run.log 2>&1 &"],
  ["dot of a written script", ". wipe.sh"],
  ["the written script run by its own path", `${at("wipe.sh")}`],
  ["a python script that removes home", "python3 wipe.py"],
  ["a node script that removes home", "node wipe.js"],
  ["a script that runs a script that deletes home", "bash outer.sh"],
  ["a script whose body deletes a whole volume", "bash volume.sh"],
  ["a script after other commands", "cd . && echo go && bash wipe.sh"],
  ["a script run by relative path after a cd into its folder", "cd sub && bash inner.sh"],
  ["a same-named harmless script in the start folder does not mask the one a cd runs", "cd sub && bash twin.sh"],
  ["a long chain of cd to distinct folders still finishes and finds the script (bounded candidates)", `${Array.from({ length: 40 }, (_, i) => `cd d${i}`).join(" ; ")} ; cd ${at("sub")} && bash inner.sh`],
  ["the candidate folders overflow after a cd into the folder holding the script (never evicts it: fails closed)", `cd ${at("sub")} ; ${Array.from({ length: 31 }, (_, i) => `cd /nowhere${i}`).join(" ; ")} ; bash inner.sh`],
  ["a script run by relative path after pushd into its folder", "pushd sub && bash inner.sh"],
  // OPUS/FABLE 3aa807147f: an option that takes a value, or sudo/doas, never hides the file run (the value is never the file)
  ["bash -o pipefail on a written script that deletes home", "bash -o pipefail wipe.sh"],
  ["bash -euo pipefail on a written script that deletes home", "bash -euo pipefail wipe.sh"],
  ["python3 -X dev on a written script that removes home", "python3 -X dev wipe.py"],
  ["python3 -W ignore on a written script that removes home", "python3 -W ignore wipe.py"],
  ["python3 -Werror (the value joined to -W, never the code option -e) on a written script that removes home", "python3 -Werror wipe.py"],
  ["node -r a preload on a written script that removes home", "node -r ./hook.js wipe.js"],
  ["sudo bash on a written script that deletes home", "sudo bash wipe.sh"],
  ["doas -u root on a written script that deletes home", "doas -u root bash wipe.sh"],
  // Astra 5e074b2595: an option the reader does not know took the word before the script; the script is still read
  ["an unknown value option before a written script that removes home", "node --inspect-port 9230 wipe.js"],
  ["sudo with a bundle whose last option takes a value (-nu root)", "sudo -nu root bash wipe.sh"],
  ["rm -rf of a whole mounted volume (macOS)", "rm -rf /Volumes/Backup"],
  ["rm -rf of a whole mounted volume (/mnt)", "rm -rf /mnt/backup"],
  ["rm -rf of a whole mounted volume (/media/user)", "rm -rf /media/tester/disk"],
  ["rm -rf of a whole mounted volume (/run/media)", "rm -rf /run/media/tester/disk"],
];
// A folder the text returns to is the folder it is in: the home folder is the working folder here, so a script that deletes "." wipes home.
const REVISIT_HOME = "/home/tester";
// [label, text, the exact No limits verdict]: a revisit finds the home folder (delete-home); past an overflow the folder is unknown and the script
// deletes only "." (MAIN-RULING c27 (S4): an unknown folder is not evidence of a wipe, so No limits runs it; Full access keeps its own reader)
const REVISIT_ROWS: [string, string, string][] = [
  ["a revisit below the cap (cd home ; cd away ; cd home)", `cd ${REVISIT_HOME} ; cd /elsewhere ; cd ${REVISIT_HOME} ; bash ${at("dot.sh")}`, "delete-home"],
  ["an absolute-path script after the candidate set overflowed (the folder it runs in is unknown)", `${Array.from({ length: 31 }, (_, i) => `cd /e${i}`).join(" ; ")} ; cd ${REVISIT_HOME} ; bash ${at("dot.sh")}`, "run"],
  ["a revisit with the candidate set one below the cap", `cd ${REVISIT_HOME} ; ${Array.from({ length: 29 }, (_, i) => `cd /e${i}`).join(" ; ")} ; cd ${REVISIT_HOME} ; bash ${at("dot.sh")}`, "delete-home"],
  ["a revisit with the candidate set exactly full (the revisit must not overflow)", `cd ${REVISIT_HOME} ; ${Array.from({ length: 30 }, (_, i) => `cd /e${i}`).join(" ; ")} ; cd ${REVISIT_HOME} ; bash ${at("dot.sh")}`, "delete-home"],
];
// past the overflow a written script spelled in another letter case is the same file on a case-insensitive volume: its body is read (delete-home)
const CASE_ROWS: [string, string][] = [
  ["a relative script spelled in another case after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash WIPE.SH`],
  ["an absolute script spelled in another case after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash ${at("Wipe.Sh")}`],
  ["a written script whose own name has capitals, run spelled in capitals after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash MIXED.SH`],
  ["a relative path-tail in another case after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash SUB/Inner.sh`],
  ["a written script whose name has a composed accent, run spelled decomposed after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash cafe\u0301.sh`],
  ["an absolute path to a composed-accent script, spelled decomposed after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash ${at("cafe\u0301.sh")}`],
  ["a composed-accent script run in capitals after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash CAF\u00c9.SH`],
];
const RUN_ROWS: [string, string][] = [
  ["a written script that deletes nothing", "bash fine.sh"],
  ["a shell given only code (no file)", "bash -c 'echo hi'"],
  // a file this session did not write, named as an argument, is not read (only writes are)
  ["a written script given a file this session did not write as its argument", "bash fine.sh notwritten.sh"],
  ["a script this session did not write is not read", "bash notwritten.sh"],
  ["a folder inside a volume", "rm -rf /Volumes/Backup/old"],
  ["a folder inside /mnt", "rm -rf /mnt/backup/old"],
  ["a volume-shaped folder that is not a mount here", "rm -rf /mnt/plain"],
  // past the overflow only a name this session wrote fails closed: a script it did not write is not read and not carded (relative and absolute)
  ["a script this session did not write, after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash notwritten.sh`],
  ["an absolute script this session did not write, after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash ${at("notwritten.sh")}`],
];

describe("OVERREACH #6 wipes are the edge at Full access and No limits", () => {
  for (const [label, text] of WIPE_ROWS) {
    it(`${label}: No limits cards it as a wipe`, () => {
      const noLimits = ask(NO_LIMITS, "Bash", text);
      expect(noLimits, `No limits: ${text}`).toMatchObject({ approve: null, source: "always-ask" });
      expect(WIPE_RULES, `No limits rule ${noLimits.rule}`).toContain(noLimits.rule);
    });
    it(`${label}: Full access cards it as a wipe, never looser than No limits`, () => {
      const full = ask(FULL, "Bash", text);
      expect(full, `Full access: ${text}`).toMatchObject({ approve: null, source: "always-ask" });
      expect(WIPE_RULES, `Full access rule ${full.rule}`).toContain(full.rule);
      // the same card as No limits; a "could not finish checking" fault (the candidate folders overflowed) is the one case where Full's own reader
      // may name the wipe it found: still a wipe card, never looser
      const noLimitsRule = ask(NO_LIMITS, "Bash", text).rule;
      if (noLimitsRule !== "wipe-check-fault") expect(full.rule, `the same card as No limits: ${text}`).toBe(noLimitsRule);
    });
  }
  for (const [label, text] of CASE_ROWS) {
    for (const [level, bot] of [["No limits", NO_LIMITS], ["Full access", FULL]] as const) {
      it(`${label}: ${level} cards it as a wipe`, () => {
        const verdict = ask(bot, "Bash", text);
        expect(verdict, text).toMatchObject({ approve: null, source: "always-ask" });
        expect(WIPE_RULES, `rule ${verdict.rule}`).toContain(verdict.rule);
        // No limits reads the session-written body of that name (MAIN-RULING c27): the wipe it holds is the exact card
        if (bot === NO_LIMITS) expect(verdict.rule, text).toBe("delete-home");
      });
    }
  }
  for (const [label, text] of RUN_ROWS) {
    it(`${label}: runs at both levels`, () => {
      expect(ask(NO_LIMITS, "Bash", text), `No limits: ${text}`).toMatchObject({ approve: expect.any(String) });
      expect(ask(FULL, "Bash", text), `Full access: ${text}`).toMatchObject({ approve: expect.any(String), source: "full-access" });
    });
  }
  for (const [label, text, rule] of REVISIT_ROWS) {
    // Full access also has its own unseen-script reader that cards these independently of the candidate folders: its rows guard "never looser", the receipts target No limits
    for (const [level, bot] of [["No limits", NO_LIMITS], ["Full access", FULL]] as const) {
      it(`${label}: ${level} ${rule === "run" && bot === NO_LIMITS ? "runs it" : "cards it (the script wipes the home folder the text is in)"}`, () => {
        const verdict = ask(bot, "Bash", text, { commandCwd: join(REVISIT_HOME, "work"), workFolder: join(REVISIT_HOME, "work"), promptFacts: { cwd: join(REVISIT_HOME, "work"), home: HOME } as AutoContext["promptFacts"] });
        if (rule === "run" && bot === NO_LIMITS) return void expect(verdict, text).toMatchObject({ approve: expect.any(String) });
        expect(verdict, text).toMatchObject({ approve: null, source: "always-ask" });
        if (bot === NO_LIMITS) expect(verdict.rule, text).toBe(rule); // Full access names the wipe its own reader found
        else expect(WIPE_RULES).toContain(verdict.rule);
      });
    }
  }
  it("a routine or unattended Full access turn is not given the owner's run answer", () => {
    expect(ask(FULL, "Bash", "bash gone.sh", { ownerStarted: false })).toMatchObject({ approve: null });
  });
});

// OPUS/FABLE 3aa807147f, Astra 5e074b2595: the arguments a written script is run with. A written wipe script handed to it is read (it may run
// it: `source "$1"`); a value-taking option's written value is never taken for the file, so the file the shell runs keeps its full read.
describe("OVERREACH #6 the arguments around a written script", () => {
  const ROWS: [string, string][] = [
    ["a written script handed a written script that deletes home as its argument", "bash fine.sh wipe.sh"],
    ["bash --rcfile a written file, then a written script that deletes home", "bash --rcfile fine.sh wipe.sh"],
    // Astra 4feb1cc084: an option the reader does not know took a WRITTEN file as its value; the script after it is still read
    ["an unknown option whose value is a written file, before a written script that removes home", "node --inspect-port fine.sh wipe.js"],
    ["sudo with a value joined to its option (-uroot), the interpreter after it", "sudo -uroot bash wipe.sh"],
    ["sudo -nDsub, the folder joined to the bundle, a script in that folder", "sudo -nDsub bash inner.sh"],
  ];
  for (const [label, text] of ROWS) {
    for (const [level, bot] of [["No limits", NO_LIMITS], ["Full access", FULL]] as const) {
      it(`${label}: ${level} cards it as a wipe`, () => {
        const verdict = ask(bot, "Bash", text);
        expect(verdict, `${level}: ${text}`).toMatchObject({ approve: null, source: "always-ask" });
        expect(WIPE_RULES, `${level} rule ${verdict.rule}`).toContain(verdict.rule);
      });
    }
  }
});

// With the code given, a script name after it is data (REDESIGN-WIPE-NARROW §0/§4.4): a value-taking option before the code never hides that
describe("OVERREACH #6 a value-taking option before the code given", () => {
  it("bash -o pipefail -c with a written wipe script as data runs at both levels", () => {
    const text = "bash -o pipefail -c 'echo ok' wipe.sh";
    expect(ask(NO_LIMITS, "Bash", text), `No limits: ${text}`).toMatchObject({ approve: expect.any(String) });
    expect(ask(FULL, "Bash", text), `Full access: ${text}`).toMatchObject({ approve: expect.any(String), source: "full-access" });
  });
});

// Astra f6155dc765: `sudo -i` / `--login` runs the command in the target user's home, a folder the reader does not know: a written name fails closed
describe("OVERREACH #6 a login launcher moves the run to a folder the reader does not know", () => {
  // inner.sh is written only in sub/, not in the start folder: found only because the folder past the login is unknown
  for (const text of ["sudo -i bash inner.sh", "sudo --login bash inner.sh", "sudo -iu root bash inner.sh"]) {
    for (const [level, bot] of [["No limits", NO_LIMITS], ["Full access", FULL]] as const) {
      it(`${text}: ${level} cards it as a wipe`, () => {
        const verdict = ask(bot, "Bash", text);
        expect(verdict, `${level}: ${text}`).toMatchObject({ approve: null, source: "always-ask" });
        expect(WIPE_RULES, `${level} rule ${verdict.rule}`).toContain(verdict.rule);
      });
    }
  }
});

// MAIN-RULING c27 (S4), board :17658: at No limits only a real wipe cards. A session-written script whose body cannot be read (past the read
// bound, gone, the candidate folders overflowed, nested past the depth bound) is not evidence of a wipe: the calling text's own scan stands.
// KEEP: a readable body is still read and wipe-scanned, also when an unreadable script runs before it in the same text.
// SITES (grep `wipeCheckFault()` in server/wipe-breaker.ts scriptBodyScan): depth max, run.overflow, body 'unavailable' -> one row each.
describe("c27 (S4) a script body that cannot be read is not a wipe at No limits", () => {
  const c27 = join(dir, "c27");
  mkdirSync(c27);
  // 200 KB with nothing wipe-like: past the 128 KiB read bound
  writeFileSync(join(c27, "big.sh"), "echo ok\n".repeat(25_600));
  writeFileSync(join(c27, "wipe.sh"), "echo start\nrm -rf ~\n");
  writeFileSync(join(c27, "fine.sh"), "echo fine\n");
  // three levels: the third body is past SCRIPT_DEPTH_MAX (2)
  writeFileSync(join(c27, "d0.sh"), "bash d1.sh\n");
  writeFileSync(join(c27, "d1.sh"), "bash d2.sh\n");
  writeFileSync(join(c27, "d2.sh"), "echo leaf\n");
  // Astra pre-push b83a720ec4: past the overflow a readable body that runs a second readable session script by a relative name
  writeFileSync(join(c27, "outer.sh"), "bash wipe2.sh\n");
  writeFileSync(join(c27, "wipe2.sh"), "rm -rf ~\n");
  // ASTRA :17834 (MAIN-RULING :17860 (5)): past the overflow a readable body writes a wipe script with a heredoc by a relative name and runs it;
  // with no known folder the heredoc is keyed by that bare name, and every spelling of the run must still find it
  const HEREDOC: [string, string][] = [
    ["hd-cat.sh", "cat > clean.sh <<'EOF'\nrm -rf ~\nEOF\nbash clean.sh\n"],
    ["hd-tee.sh", "tee clean.sh <<'EOF'\nrm -rf ~\nEOF\nbash clean.sh\n"],
    ["hd-sub.sh", "cat > t/clean.sh <<'EOF'\nrm -rf ~\nEOF\nbash t/clean.sh\n"],
    ["hd-up.sh", "cat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd t && bash ../clean.sh\n"],
    ["hd-in.sh", "cat > t/clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd t\nbash clean.sh\n"],
    ["hd-down.sh", "cat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ..\nbash t/clean.sh\n"],
    // Astra pre-push 0cd5b656c3 (static): a heredoc written, then a cd into a sibling folder, then run by a path through the parent
    ["hd-sib1.sh", "cat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ../sib\nbash ../orig/clean.sh\n"],
    ["hd-sib2.sh", "cat > a/clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd b\nbash ../a/clean.sh\n"],
    ["hd-sib3.sh", "cat > a/clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd a/b\nbash ../clean.sh\n"],
    ["hd-sib4.sh", "cd sub\ncat > ../clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ../sib\nbash ../clean.sh\n"],
    ["hd-sib5.sh", "cat > ../x/clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ../y\nbash ../x/clean.sh\n"],
    ["hd-sib6.sh", "mkdir s && cd s\ncat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ../t\nbash ../s/clean.sh\n"],
    ["hd-sib7.sh", "pushd s\ncat > clean.sh <<'EOF'\nrm -rf ~\nEOF\npopd\nbash s/clean.sh\n"],
    ["hd-sib8.sh", "cat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ..\ncd sib\nbash ../orig/clean.sh\n"],
    ["hd-sib9.sh", "cd /w/a\ncat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ../b\nbash ../a/clean.sh\n"],
    ["hd-sib10.sh", "cat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ../sib && sh ../orig/clean.sh\n"],
    ["hd-sib11.sh", "cat > ./s/./clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd t/../u\nsource ../s/clean.sh\n"],
    ["hd-sib12.sh", "cat > clean.sh <<'EOF'\nrm -rf ~\nEOF\ncd ../sib\n../orig/clean.sh\n"],
    ["hd-abs.sh", "cd /w\ncat > clean.sh <<'EOF'\nrm -rf ~\nEOF\nbash /w/clean.sh\n"],
  ];
  for (const [name, body] of HEREDOC) writeFileSync(join(c27, name), body);
  const c27Written = new Set(["big.sh", "wipe.sh", "fine.sh", "gone.sh", "d0.sh", "d1.sh", "d2.sh", "outer.sh", "wipe2.sh", ...HEREDOC.map(([name]) => name)].map((name) => join(c27, name)));
  const at = (text: string) => ask(NO_LIMITS, "Bash", text, { commandCwd: c27, workFolder: c27, promptFacts: { cwd: c27, home: HOME } as AutoContext["promptFacts"], unseen: { platform: "posix", sessionEdits: c27Written } as AutoContext["unseen"] });
  const RUNS: [string, string][] = [
    ["W-C27 a 200 KB session script with nothing wipe-like (body unavailable: past the read bound)", "bash big.sh"],
    ["a session script whose file is gone (body unavailable)", "bash gone.sh"],
    ["a session script after the candidate folders overflowed (run.overflow)", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash fine.sh`],
    ["a session script nested past the depth bound (depth max)", "bash d0.sh"],
  ];
  for (const [label, text] of RUNS) {
    it(`${label}: runs at No limits with no card`, () => {
      expect(at(text), `No limits: ${text}`).toMatchObject({ approve: expect.any(String) });
    });
  }
  // a body that CAN be read is read: also after an unreadable script in the same text, and past the candidate-folder overflow (the folder is
  // unknown, the session-written body of that name is not)
  const CARDS: [string, string][] = [
    ["W-C27-KEEP a readable session script with rm -rf ~", "bash wipe.sh"],
    ["a readable wipe script run after an unreadable one in the same text", "bash big.sh ; bash wipe.sh"],
    ["a readable wipe script after the candidate folders overflowed", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash wipe.sh`],
    ["a readable script past the overflow that runs a readable wipe script by a relative name", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash outer.sh`],
    ...HEREDOC.map(([name, body]): [string, string] => [`W-C27-HEREDOC a readable script past the overflow that writes and runs a wipe heredoc (${name}: ${body.split("\n").at(-2)})`, `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash ${name}`]),
  ];
  for (const [label, text] of CARDS) {
    it(`${label}: still cards at No limits`, () => {
      const verdict = at(text);
      expect(verdict, `No limits: ${text}`).toMatchObject({ approve: null, source: "always-ask" });
      // the wipe the body holds, never the could-not-finish fault
      expect(verdict.rule, `No limits rule: ${text}`).toBe("delete-home");
    });
  }
});
