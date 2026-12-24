// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H110b: where the server's environment is not hidden (not Linux, or the boot's process protection did not take) the boot
// says so; the desktop with its parent port and a cloud home say nothing.
import { describe, expect, test } from "vitest";
import { guardHeadlessKeys } from "./headless-keys.ts";

function run(headless: boolean, platform: NodeJS.Platform, processProtected: boolean) {
  const lines: string[] = [];
  const result = guardHeadlessKeys(headless, processProtected, { platform, warn: line => lines.push(line) });
  return { ...result, environLine: lines.some(line => line.includes("this server's environment")), folderLine: lines.some(line => line.includes("data folder")) };
}

describe("guardHeadlessKeys", () => {
  test("HK3 Linux with the process protected names only the data folder", () => {
    expect(run(true, "linux", true)).toEqual({ environHidden: true, environLine: false, folderLine: true });
  });
  test("HK4 Linux where the protection did not take names the environment too", () => {
    expect(run(true, "linux", false)).toEqual({ environHidden: false, environLine: true, folderLine: true });
  });
  test("HK5 macOS and Windows headless name the environment even when the process is protected", () => {
    for (const platform of ["darwin", "win32"] as const) expect(run(true, platform, true)).toEqual({ environHidden: false, environLine: true, folderLine: true });
  });
  test("HK6 the packaged desktop and a cloud home are left alone", () => {
    expect(run(false, "linux", true)).toEqual({ environHidden: false, environLine: false, folderLine: false });
  });
});
