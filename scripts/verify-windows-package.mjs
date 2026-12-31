#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WINDOWS_PREVIOUS } from "../shared/cua-driver-windows-pins.mjs";
import { verifyPackagedWindowsDriver, verifyDriverNotices } from "./cua-modified.mjs";

function verifyWindowsDriverFiles(resources, currentSha256) {
  for (const [folder, expected] of [
    ["cua-win32-x64", { "cua-driver.exe": currentSha256 }],
    ["cua-previous-win32-x64", { "cua-driver.exe": WINDOWS_PREVIOUS.driver, "cua-cursor-theme.exe": WINDOWS_PREVIOUS.cursor }],
  ]) {
    const dir = path.join(resources, folder);
    const present = fs.readdirSync(dir).sort();
    if (JSON.stringify(present) !== JSON.stringify(Object.keys(expected).sort())) throw new Error(`staged files are ${present.join(", ")}`);
    for (const [name, sha] of Object.entries(expected)) {
      const file = path.join(dir, name);
      if (!fs.lstatSync(file).isFile() || createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== sha) {
        throw new Error(`${name} sha256 is not the pinned ${sha}`);
      }
    }
  }
}

const resources = process.argv[2];
if (!resources) { console.error("usage: verify-windows-package.mjs <win-unpacked/resources>"); process.exit(2); }
verifyWindowsDriverFiles(resources, verifyPackagedWindowsDriver(resources).sha256);
verifyDriverNotices(resources);
console.log("packaged Windows driver files match the pins");
