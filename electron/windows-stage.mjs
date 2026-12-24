import { readFile, rm } from "node:fs/promises";
import { win32 } from "node:path";
import { windowsNative } from "./windows-native.mjs";

// The process table as "pid<TAB>name<TAB>path" lines, from the engine-exclusion addon (Toolhelp32 and QueryFullProcessImageNameW):
// no PowerShell or other program is started (murage-releases #1). The name is the file name without ".exe", the path "" when
// Windows would not give it. No addon, or a list it could not read, throws: the caller keeps the stage.
export async function windowsProcessOutput(native = windowsNative()) {
  const list = native?.processes?.();
  if (!Array.isArray(list)) throw new Error("the Windows process list could not be read");
  return list.map(({ pid, comm, exe }) => `${pid}\t${String(comm ?? "").replace(/\.exe$/i, "")}\t${exe ?? ""}`).join("\n");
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
