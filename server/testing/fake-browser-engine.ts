// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The stand-in browser engine of the booted browser suites: it answers `--version`, or hangs while its mode file says "hang".
// One program, written for the platform it runs on: a shell script on Mac and Linux, the same steps for node on Windows, where the
// fixture server runs it under node (windows-script-programs.mjs). The fixture's own source still writes, names and re-stamps the file.
import { AGENT_BROWSER_VERSION } from "../browser-engine-release.ts";

const windows = process.platform === "win32";

/** An expression for a fixture's instrumentation source: the program's text. `mode` and `spawns` name its own path variables. */
export function fakeBrowserEngineProgram(mode: string, spawns?: string): string {
  const lines = windows ? [
    `'#!' + process.execPath`,
    `"const { appendFileSync, readFileSync } = require('node:fs');"`,
    `"if (process.argv[2] !== '--version') process.exit(1);"`,
    ...(spawns ? [`'appendFileSync(' + JSON.stringify(${spawns}) + ", 'spawn' + String.fromCharCode(10));"`] : []),
    `'if (readFileSync(' + JSON.stringify(${mode}) + ", 'utf8').trim() === 'hang') setTimeout(() => {}, 30_000);"`,
    `"else console.log('agent-browser ${AGENT_BROWSER_VERSION}');"`,
  ] : [
    `'#!/bin/sh'`,
    `'if [ "$1" != "--version" ]; then exit 1; fi'`,
    ...(spawns ? [`'echo spawn >> ' + JSON.stringify(${spawns})`] : []),
    `'read current < ' + JSON.stringify(${mode})`,
    `'if [ "$current" = "hang" ]; then exec /bin/sleep 30; fi'`,
    `'echo "agent-browser ${AGENT_BROWSER_VERSION}"'`,
  ];
  return `[${lines.join(", ")}, ''].join(String.fromCharCode(10))`;
}

/** One more line that changes the file and not what it does: the app sees a replaced engine and checks it again. */
export const fakeBrowserEngineMark = (text: string): string => `${windows ? "//" : "#"} ${text}\n`;

/** The version check's budget in these suites, so a hanging engine fails inside the test. A node start on a loaded Windows machine
 * takes most of 750 ms; the hanging engine sleeps far past either. */
export const FAKE_ENGINE_CHECK_MS = windows ? 5000 : 750;
