// SPDX-License-Identifier: AGPL-3.0-or-later
// The real phone proxy, spawned over stdio, runs concurrent tool calls one at a time: a clear-and-type pair never has another call between its steps.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { spawnBoundProxy } from "../testing/bound-proxy-fixture.ts";

const PROXY = fileURLToPath(new URL("./phone-proxy.ts", import.meta.url));

it("keeps a clear-and-type pair whole when another call arrives while it waits on the device", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phone-serial-"));
  try {
    const log = join(dir, "calls.log"), adb = join(dir, "adb.cjs");
    // Run the fixture device in its own Node process even where shebangs are not executable.
    writeFileSync(adb, `
      if (Object.keys(process.env).some(name => /^MURAGE_(RELEASE_|CONTROL_TOKEN$|CRED_(FILE|SERVER)$)/i.test(name))) {
        require("node:fs").appendFileSync(${JSON.stringify(log)}, "inherited\\n");
      }
      const calls = process.argv.slice(2).join(" ");
      require("node:fs").appendFileSync(${JSON.stringify(log)}, calls + "\\n");
      if (calls.startsWith("devices")) console.log("List of devices attached\\nUSB_FIXTURE device model:Fixture");
      else if (calls.includes("settings get")) process.stdout.write("com.android.adbkeyboard/.AdbIME");
      else if (calls.includes("dumpsys")) setTimeout(() => process.stdout.write("mServedInputConnection=ControlledInputConnection{active=true}"), 1000);
    `);
    chmodSync(adb, 0o755);
    const launch = join(dir, "launch.cjs");
    const preload = fileURLToPath(new URL("../../shared/win-hide-child-process.cjs", import.meta.url));
    writeFileSync(launch, `
      Object.defineProperty(process, "platform", { value: "win32" });
      // Give the explicit transport env a valid flag without the preload after startup.
      process.stdin.prependOnceListener("data", () => { process.env.NODE_OPTIONS = "--no-warnings"; });
      const cp = require("node:child_process"), spawn = cp.spawn;
      cp.spawn = (file, args, options) => {
        if (file !== process.env.MURAGE_ADB_PATH) return spawn(file, args, options);
        const hidden = options.windowsHide === true && options.env?.NODE_OPTIONS === ${JSON.stringify("--require=" + JSON.stringify(preload) + " --no-warnings")};
        require("node:fs").appendFileSync(${JSON.stringify(log)}, "adb launch guarded: " + hidden + "\\n");
        return spawn(process.execPath, [file, ...args], options);
      };
      require("node:module").syncBuiltinESMExports();
    `);
    const child = await spawnBoundProxy("phone", process.execPath, ["--require", launch, PROXY], { windowsHide: true, env: { PATH: process.env.PATH, MURAGE_ADB_PATH: adb, MURAGE_CONTROL_TOKEN: "fixture", MURAGE_CRED_FILE: "fixture", MURAGE_CRED_SERVER: "fixture" }, stdio: ["pipe", "pipe", "inherit"] });
    const closed = new Promise(resolve => child.once("close", resolve));
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    const replies = () => output.trim().split("\n").filter(Boolean);
    const call = (id: number, name: string, args: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })}\n`);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "status", arguments: null } }) + "\n");
    call(1, "type_text", { text: "replacement", clear: true });
    call(2, "press", { key: "enter" });
    for (let waited = 0; replies().length < 3 && waited < 15000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    child.stdin.end();
    await closed;
    const responses = replies().map(line => JSON.parse(line));
    expect(responses.map(reply => reply.id).sort()).toEqual([1, 2, 3]);
    const status = responses.find(reply => reply.id === 3);
    expect(status.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/object/i) }] });
    const calls = readFileSync(log, "utf8");
    expect(calls).not.toContain("inherited");
    const lines = calls.split("\n").filter((line) => /ADB_CLEAR_TEXT|ADB_INPUT_B64|keyevent/.test(line));
    expect(lines.map((line) => /ADB_CLEAR_TEXT/.test(line) ? "clear" : /ADB_INPUT_B64/.test(line) ? "type" : "key")).toEqual(["clear", "type", "key"]);
    expect([...new Set(calls.split("\n").filter(line => line.startsWith("adb launch guarded: ")))]).toEqual(["adb launch guarded: true"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);
