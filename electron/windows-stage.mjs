import { execFile } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function windowsProcessOutput() {
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Process | ForEach-Object { \"$($_.Id)`t$($_.ProcessName)`t$($_.Path)\" }"],
  { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  return stdout;
}

// Earlier stage builds recorded the setup path before appending its PID. Missing or torn PID lines leave only the name and path.
export async function windowsStageClear(file, list = windowsProcessOutput) {
  let record;
  try { record = await readFile(file, "utf8"); } catch (error) { return error?.code === "ENOENT"; }
  const [path, pidText, end, ...extra] = record.split(/\r?\n/);
  if (!win32.isAbsolute(path)) return false;
  const parsedPid = Number(pidText);
  const pid = end === "" && extra.length === 0 && /^\d+$/.test(pidText) && Number.isSafeInteger(parsedPid) ? parsedPid : 0;
  const setup = win32.normalize(path).toLowerCase();
  const image = win32.basename(setup, ".exe");
  try {
    const rows = (await list()).split(/\r?\n/).filter(Boolean);
    if (!rows.length) return false;
    for (const row of rows) {
      const [id, name, ...parts] = row.split("\t");
      if (!/^\d+$/.test(id) || !name || !parts.length) return false;
      const exe = parts.join("\t");
      const possibleSetup = pid ? Number(id) === pid : name.toLowerCase() === image;
      if (exe ? win32.normalize(exe).toLowerCase() === setup : possibleSetup) return false;
    }
    if (await readFile(file, "utf8") !== record) return false;
    await rm(file, { force: true });
    return true;
  } catch {
    return false;
  }
}
