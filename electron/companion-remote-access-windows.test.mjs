// C05 (1.0.26): the desktop finds the Tailscale CLI on Windows the same way the
// sidecar does. Without it, a Windows desktop whose Tailscale is not on the GUI
// PATH reports Tailscale "missing", never starts `tailscale serve`, and its QR
// code carries the plain-HTTP door, which the phone app refuses as insecure.
// Each OS gets only its own list: on Windows a POSIX path resolves against the
// drive root (C:\usr\local\bin), a folder any account on the PC can create.
import { afterEach, describe, expect, it } from "vitest";

import { tailscaleCandidates as sidecarCandidates } from "../companion/src/listener.ts";
import { findTailscale, tailscaleCandidates } from "./companion-remote-access.mjs";

const saved = { pf: process.env.ProgramFiles, pf86: process.env["ProgramFiles(x86)"], platform: process.platform };
const onPlatform = (value) => Object.defineProperty(process, "platform", { value, configurable: true });
afterEach(() => {
  onPlatform(saved.platform);
  if (saved.pf === undefined) delete process.env.ProgramFiles;
  else process.env.ProgramFiles = saved.pf;
  if (saved.pf86 === undefined) delete process.env["ProgramFiles(x86)"];
  else process.env["ProgramFiles(x86)"] = saved.pf86;
});
const clearRoots = () => {
  delete process.env.ProgramFiles;
  delete process.env["ProgramFiles(x86)"];
};

describe("Tailscale CLI on Windows (C05)", () => {
  it("lists the Windows install paths, then the bare PATH lookup, and no POSIX path", () => {
    onPlatform("win32");
    clearRoots();
    expect(tailscaleCandidates("/home/x")).toEqual([
      "C:\\Program Files\\Tailscale\\tailscale.exe",
      "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
      "tailscale",
    ]);
  });

  it("follows a custom ProgramFiles drive", () => {
    onPlatform("win32");
    process.env.ProgramFiles = "D:\\Apps";
    expect(tailscaleCandidates("/home/x")).toContain("D:\\Apps\\Tailscale\\tailscale.exe");
  });

  it("finds a CLI that answers only at the Windows install path", async () => {
    onPlatform("win32");
    clearRoots();
    const winCli = "C:\\Program Files\\Tailscale\\tailscale.exe";
    const run = async (cli) => ({ ok: cli === winCli, stdout: "", stderr: "" });
    await expect(findTailscale({ run })).resolves.toBe(winCli);
  });

  it("keeps macOS and Linux unchanged, with no Windows path", () => {
    onPlatform("darwin");
    const list = tailscaleCandidates("/home/x");
    expect(list[0]).toBe("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    expect(list.at(-1)).toBe("tailscale");
    expect(list.some((p) => p.includes("Program Files"))).toBe(false);
  });

  it.each(["win32", "darwin", "linux"])("matches the sidecar's list on %s", (platform) => {
    onPlatform(platform);
    clearRoots();
    expect(tailscaleCandidates("/home/x")).toEqual(sidecarCandidates("/home/x"));
  });
});
