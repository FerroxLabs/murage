// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A program stuck in the kernel never answers the question which files it has open (macOS). The look must end all the same. Each case runs in a
// process of its own that says it is a Mac, with a stand-in for the native helper: a look that never ends would take this file with it.
// Nothing here is ever signalled by a process number read from a file: a stand-in that hangs ends itself once its case is over.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { ADDON_VERSION } from "./engine-exclusion.ts";

const dir = mkdtempSync(join(tmpdir(), "writers-fixture-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** What the looks at `asks` answer, one after the other, when the helper's own look does `body`, and how many looks reached the helper.
 * In `body`: `until(name, ms)` waits for a file of that name in the case's folder, at most `ms`; `mark(name)` makes one. */
function look(name: string, body: string, asks: string[][] = [["/a", "/b"], ["/a", "/b"]], prepare = "") {
  const home = join(dir, name), addon = join(home, "helper.cjs"), asked = join(home, "asked");
  mkdirSync(home);
  writeFileSync(addon, `const fs=require("node:fs"),no=()=>{},at=(name)=>${JSON.stringify(home)}+"/"+name,mark=(name)=>fs.writeFileSync(at(name),"");
const until=(name,ms)=>{for(const end=Date.now()+ms;!fs.existsSync(at(name))&&fs.existsSync(at("asked"))&&Date.now()<end;)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)};
module.exports={version:()=>${ADDON_VERSION},lock:no,processes:no,renameNoReplace:no,fullSync:no,writers(paths){fs.appendFileSync(at("asked"),"1");${body}}};`);
  writeFileSync(asked, "");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", `import fs from "node:fs"; Object.defineProperty(process, "platform", { value: "darwin" });
${prepare}
const { exclOps } = await import(${JSON.stringify(new URL("./engine-fs.ts", import.meta.url).href)});
const once = (paths) => { const at = Date.now(); let answer; try { answer = exclOps.writers(paths); } catch (error) { answer = "could not be read"; } return { answer, slow: Date.now() - at > 2000 }; };
console.log("ANSWER" + JSON.stringify(${JSON.stringify(asks)}.map(once)));`], { cwd: home, timeout: 15_000, killSignal: "SIGKILL", encoding: "utf8", env: { ...process.env, NODE_ENV: "test", TMPDIR: home, MURAGE_ENGINE_EXCLUSION_PATH: addon } });
  const line = run.stdout.split("\n").find((text) => text.startsWith("ANSWER"));
  const looks = readFileSync(asked, "utf8").length;
  writeFileSync(join(home, "over"), ""); // a stand-in that still hangs ends now
  return { answers: line ? JSON.parse(line.slice(6)) : `no answer: ${run.signal ?? run.stderr.slice(-800)}`, asked: looks };
}
const NOT_READ = "could not be read";

it.skipIf(process.platform === "win32")("a look that never comes back is given up, and no second one is started while it hangs", { timeout: 40_000 }, () => {
  expect(look("stuck", 'until("over",30000);')).toEqual({ answers: [{ answer: NOT_READ, slow: true }, { answer: NOT_READ, slow: false }], asked: 1 });
});

it.skipIf(process.platform === "win32")("a look that answers says who has which file open", { timeout: 40_000 }, () => {
  const seen = { writers: [{ pid: 4, index: 1 }], unreadable: [{ pid: 7, uid: 0 }] };
  expect(look("fine", `if(paths.join()!=="/a,/b")throw new Error("paths");return ${JSON.stringify(seen)};`)).toEqual({ answers: [{ answer: seen, slow: false }, { answer: seen, slow: false }], asked: 2 });
});

// The first helper starts so late that its look was given up before it said who it is. It then works beside the second and third look.
it.skipIf(process.platform === "win32")("a helper that starts after its look was given up never answers another look", { timeout: 40_000 }, () => {
  const home = join(dir, "late"), late = join(dir, "late-start.sh");
  writeFileSync(late, `#!/bin/sh
if mkdir "${home}/first" 2>/dev/null; then
  while [ ! -e "${home}/second" ] && [ ! -e "${home}/over" ]; do sleep 0.02; done
  LATE=1 exec "${process.execPath}" "$@"
fi
touch "${home}/second"; exec "${process.execPath}" "$@"
`);
  chmodSync(late, 0o755);
  const body = `const answer={writers:[{pid:4,index:0,path:paths[0]}],unreadable:[]};
if(process.env.LATE){mark("late-read");until("third",5000);return answer;}
if(paths[0]==="/second")until("late-read",1000);
if(paths[0]==="/third"){mark("third");until("over",700);}
return answer;`;
  const { answers } = look("late", body, [["/first"], ["/second"], ["/third"]], `Object.defineProperty(process, "execPath", { value: ${JSON.stringify(late)} });`);
  expect(answers.map((item: { answer: { writers?: Array<{ path: string }> } | string }) => typeof item.answer === "string" ? item.answer : item.answer.writers![0]!.path)).toEqual([NOT_READ, "/second", "/third"]);
});

it.skipIf(process.platform === "win32").each([["empty", ""], ["zero", "0"], ["torn", "12x"]] as const)("a look left behind that does not say who asked it (%s) stops no later one and is never signalled", { timeout: 40_000 }, (name, pid) => {
  const seen = { writers: [], unreadable: [] };
  const leave = `for (const left of ["murage-writers-" + process.pid, "murage-writers-" + process.pid + "-left"]) { fs.mkdirSync(left); fs.writeFileSync(left + "/pid", ${JSON.stringify(pid)}); }
const kill = process.kill; process.kill = (pid, signal) => { if (!(Number.isInteger(pid) && pid > 1)) fs.writeFileSync("signalled", String(pid)); return kill.call(process, pid, signal); };`;
  expect(look(name, `return ${JSON.stringify(seen)};`, [["/a"]], leave)).toEqual({ answers: [{ answer: seen, slow: false }], asked: 1 });
  expect(() => readFileSync(join(dir, name, "signalled"))).toThrow("ENOENT");
});
