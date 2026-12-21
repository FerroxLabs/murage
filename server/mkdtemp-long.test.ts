import { existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// SH08 (Fable :22906 Medium): mkdtempLongSync's platform parameter on Linux. Windows-form templates are answered without touching the
// disk (a verbatim name made for real on Linux would be a junk folder in the working directory); templates under the real temp folder
// pass through to the real mkdtempSync.
const made = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, mkdtempSync: (...args: Parameters<typeof fs.mkdtempSync>) => {
    const prefix = String(args[0]);
    made.calls.push(prefix);
    return prefix.startsWith(tmpdir()) ? fs.mkdtempSync(...args) : `${prefix}AbC123`;
  } };
});
const { mkdtempLongSync } = await import("./installation-database-snapshot.ts");

afterEach(() => { made.calls.length = 0; });

it("win32 drive template goes to mkdtemp in its verbatim form", () => {
  mkdtempLongSync("C:\\Users\\Public\\data\\.murage-archive-inspection-", "win32");
  expect(made.calls).toEqual(["\\\\?\\C:\\Users\\Public\\data\\.murage-archive-inspection-"]);
});

it("win32 drive folder comes back in the plain form", () => {
  expect(mkdtempLongSync("C:\\Users\\Public\\data\\.murage-archive-inspection-", "win32")).toBe("C:\\Users\\Public\\data\\.murage-archive-inspection-AbC123");
});

it("win32 forward-slash drive template is normalised, made verbatim and returned plain", () => {
  expect(mkdtempLongSync("D:/owner/.murage-database-snapshot-", "win32")).toBe("D:\\owner\\.murage-database-snapshot-AbC123");
  expect(made.calls).toEqual(["\\\\?\\D:\\owner\\.murage-database-snapshot-"]);
});

it("win32 non-drive template (UNC share) is left untouched", () => {
  expect(mkdtempLongSync("\\\\server\\share\\.murage-database-snapshot-", "win32")).toBe("\\\\server\\share\\.murage-database-snapshot-AbC123");
  expect(made.calls).toEqual(["\\\\server\\share\\.murage-database-snapshot-"]);
});

it("a drive-looking template on another platform is left untouched", () => {
  expect(mkdtempLongSync("C:\\Users\\Public\\data\\.murage-archive-inspection-", "linux")).toBe("C:\\Users\\Public\\data\\.murage-archive-inspection-AbC123");
  expect(made.calls).toEqual(["C:\\Users\\Public\\data\\.murage-archive-inspection-"]);
});

// On Windows the default platform is win32 and tmpdir() has a drive letter, which the win32 rows above cover with the platform passed in.
it.skipIf(process.platform === "win32")("default platform off Windows makes a real folder from the plain template", () => {
  const dir = mkdtempLongSync(join(tmpdir(), ".murage-database-snapshot-"));
  try {
    expect(made.calls).toEqual([join(tmpdir(), ".murage-database-snapshot-")]);
    expect(dir.startsWith(join(tmpdir(), ".murage-database-snapshot-")) && statSync(dir).isDirectory()).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(existsSync(dir)).toBe(false);
});
