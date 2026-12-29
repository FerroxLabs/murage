// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// FILESUI-1029 F11: a file's own bytes as a download, through the booted server, to the callers that may read the folder and no others.
import { readFileSync, linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

let fixture: VerificationServer, desktop: Record<string, string>, base: string, folder: string, bot: { id: string; threadId: string };
const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => (await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).json() as Promise<any>;
const get = async (path: string, headers = desktop, more = "") => {
  const response = await fetch(`${fixture.info.url}/api/workspace-files/download?botId=${bot.id}&threadId=${bot.threadId}&path=${encodeURIComponent(path)}${more}`, { headers });
  return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
};
beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-download-"))); folder = join(base, "chosen"); mkdirSync(join(folder, "in"), { recursive: true });
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const path = ${JSON.stringify(join(folder, "tick.bin"))};
    const { lstatSync, fstatSync, openSync } = fs;
    const large = ${JSON.stringify(join(folder, "large-tick.bin"))};
    let opens = 0;
    fs.openSync = (name, ...args) => {
      if (name === large && typeof args[0] === "number") fs.writeFileSync(large + ".opens", String(++opens));
      return openSync(name, ...args);
    };
    let original;
    const coarse = stat => original && original.ino === stat.ino && original.dev === stat.dev ? original : stat;
    fs.lstatSync = (name, ...args) => {
      const stat = lstatSync(name, ...args);
      if ((name === path || name === large) && original?.ino !== stat.ino) original = stat;
      return coarse(stat);
    };
    fs.fstatSync = (fd, ...args) => coarse(fstatSync(fd, ...args));
    fs.read = new Proxy(fs.read, { apply(read, self, args) {
      if (original && args[4] === 65536 && fstatSync(args[0]).ino === original.ino)
        fs.writeFileSync(original.size > 2097152 ? large : path, Buffer.alloc(original.size, 2), { flag: "r+" });
      return Reflect.apply(read, self, args);
    } });
    syncBuiltinESMExports();
  ` });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await call("GET", "/api/desktop-secret", {})).secret };
  const model = (await call("GET", "/api/instances", desktop)).instances.find((item: any) => item.instanceId === "verification").models.options[0].id;
  bot = (await call("POST", "/api/bots", desktop, { name: "Sable", modelSelection: { instanceId: "verification", model } })).bot;
  await call("PATCH", `/api/bots/${bot.id}`, desktop, { cwd: folder });
}, 60_000);
afterAll(async () => { await fixture?.close(); if (base) removeTempDirSync(base); });

it("F11: gives exactly the file's bytes, as a download and never as a page", async () => {
  const bytes = randomBytes(3_000_000);
  writeFileSync(join(folder, "in", "photos ü.zip"), bytes); writeFileSync(join(folder, "empty.bin"), ""); writeFileSync(join(folder, "page.html"), "<script>1</script>");
  const zip = await get("in/photos ü.zip");
  expect([zip.status, zip.bytes.equals(bytes), zip.headers.get("content-length")]).toEqual([200, true, "3000000"]);
  expect(await get("empty.bin")).toMatchObject({ status: 200, bytes: Buffer.alloc(0) });
  const page = await get("page.html");
  expect([page.headers.get("content-type"), page.headers.get("content-disposition"), page.headers.get("x-content-type-options"), page.headers.get("cache-control")]).toEqual(["application/octet-stream", "attachment", "nosniff", "no-store"]);
});
it("F11: a caller that is not the owner's own window gets the answer of a route that is not there", async () => {
  writeFileSync(join(folder, "a.zip"), "secret");
  for (const headers of [{}, { "x-murage-surface": "desktop" }, { "x-murage-surface": "desktop", "x-murage-surface-secret": "wrong" }, { "x-murage-surface": "remote" }] as Record<string, string>[]) {
    const answer = await get("a.zip", headers);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(answer.bytes.includes("secret")).toBe(false);
  }
});
it("F11: nothing outside the folder, no link, no private file, no folder, no unknown question", async () => {
  writeFileSync(join(base, "outside.txt"), "outside"); symlinkSync(join(base, "outside.txt"), join(folder, "link.txt")); symlinkSync(base, join(folder, "up"));
  writeFileSync(join(folder, "one.bin"), "x"); linkSync(join(folder, "one.bin"), join(folder, "two.bin")); writeFileSync(join(folder, "MEMORY.md"), "private words");
  const statuses: Record<string, number> = {};
  for (const path of ["../outside.txt", "link.txt", "up/outside.txt", "two.bin", "MEMORY.md", "in", "gone.zip", ""]) { const answer = await get(path); statuses[path] = answer.status; expect(answer.bytes.toString()).not.toMatch(/outside words|private words|^outside$/); }
  expect(Object.values(statuses).every(status => status >= 400 && status < 500), JSON.stringify(statuses)).toBe(true);
  expect((await get("one.bin", desktop, "&inline=1")).status).toBe(400);
});

it("breaks the HTTP download on a same-size in-place rewrite", async () => {
  const path = join(folder, "changing.bin"), bytes = Buffer.alloc(32 * 1024 * 1024, 1);
  writeFileSync(path, bytes);
  const response = await fetch(`${fixture.info.url}/api/workspace-files/download?botId=${bot.id}&threadId=${bot.threadId}&path=changing.bin`, { headers: desktop });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).value?.[0]).toBe(1);
  writeFileSync(path, bytes.fill(2), { flag: "r+" });
  const consume = async () => { while (!(await reader.read()).done) { /* drain */ } };
  await expect(consume()).rejects.toThrow();
});

it.each([["tick.bin", 192 * 1024], ["large-tick.bin", 3 * 1024 * 1024]] as const)("rejects mixed bytes in one timestamp tick (%s)", async (name, size) => {
  const bytes = Buffer.alloc(size, 1);
  writeFileSync(join(folder, name), bytes);
  const response = await fetch(`${fixture.info.url}/api/workspace-files/download?botId=${bot.id}&threadId=${bot.threadId}&path=${name}`, { headers: desktop });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  expect((await reader.read()).value?.[0]).toBe(1);
  const finish = async () => { while (!(await reader.read()).done) { /* drain */ } };
  const completed = finish();
  await expect(completed).rejects.toThrow();
  if (name === "large-tick.bin") {
    expect(readFileSync(join(folder, name + ".opens"), "utf8")).toBe("1");
    expect(readFileSync(join(folder, name))[0]).toBe(2);
  }
});
