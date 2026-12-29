// SPDX-License-Identifier: AGPL-3.0-or-later
// F9: a file added to a chat's folder. The first group goes through the booted server; the second drives the route
// function where a race, a stopped copy or a swapped folder has to be placed exactly.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { addWorkspaceFile } from "./workspace-files-add.ts";
import type { WorkspaceFilesDeps } from "./workspace-files.ts";

const tree = (dir: string): string[] => existsSync(dir) ? readdirSync(dir, { recursive: true }).map(name => String(name).replaceAll("\\", "/")).sort() : [];

describe("PUT /api/workspace-files/add on the booted server", () => {
  let fixture: VerificationServer, desktop: Record<string, string>, base: string, model: string;
  const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const add = async (bot: any, path: string, data: string | Uint8Array, headers = desktop) => {
    const response = await fetch(`${fixture.info.url}/api/workspace-files/add?botId=${bot.id}&threadId=${bot.threadId}&path=${encodeURIComponent(path)}`, { method: "PUT", headers: { "content-type": "application/octet-stream", ...headers }, body: data as never });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const bot = async (cwd?: string) => {
    const made = await call("POST", "/api/bots", desktop, { name: "Sable", modelSelection: { instanceId: "verification", model } });
    expect(made.status).toBe(201);
    if (cwd) expect((await call("PATCH", `/api/bots/${made.body.bot.id}`, desktop, { cwd })).status).toBe(200);
    return made.body.bot;
  };
  const root = async (of: any) => (await call("GET", `/api/workspace-files/root?botId=${of.id}&threadId=${of.threadId}`, desktop)).body;
  beforeAll(async () => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-add-")));

    fixture = await launchVerificationServer(process.env, undefined, {
      separateWindowsTemp: true,
      seedFiles: { "bots.json": JSON.stringify([{ id: "archive", name: "Archive", threadId: "old", title: "", description: "", createdAt: 1,
        modelSelection: { instanceId: "verification", model: "fixture" }, resumeCursors: {},
        tasks: [{ threadId: "old", title: "Work", createdAt: 1, resumeCursors: {}, channelProjectDesk: { groupId: "project" } }] }]) },
      instrumentationSource: `
        import drive from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        const { linkSync, renameSync, opendirSync, lstatSync, writeSync, unlinkSync } = drive;
        const { dirname, join, basename } = await import("node:path");
        let retained;
        drive.unlinkSync = path => {
          if (basename(path) === "swap-last") {
            renameSync(path, path + "-held");
            drive.writeFileSync(path, "last save");
          }
          if (path === retained) throw Object.assign(new Error("Busy"), { code: "EBUSY" });
          return unlinkSync(path);
        };
        function swap(dst) {
          const parent = dirname(dst);
          renameSync(parent, parent + "-original");
          drive.mkdirSync(parent);
          drive.writeFileSync(join(parent, "other"), "keep");
        }
        function change(dst) {
          if (basename(dst).includes("replace")) renameSync(dst, dst + "-held");
          if (basename(dst).includes("edit") || basename(dst).includes("replace")) drive.writeFileSync(dst, "edit");
        }
        drive.lstatSync = (path, ...args) => {
          const stat = lstatSync(path, ...args);
          if (stat && String(path).endsWith("other-drive")) stat.dev++;
          return stat;
        };
        drive.writeSync = (fd, data, ...rest) => {
          if (Buffer.isBuffer(data) && data.toString() === "disk-full") throw Object.assign(new Error("Full"), { code: "ENOSPC" });
          return writeSync(fd, data, ...rest);
        };
        drive.opendirSync = (path, ...args) => {
          if (String(path).endsWith("unreadable")) throw Object.assign(new Error("Cannot read"), { code: "EACCES" });
          return opendirSync(path, ...args);
        };
        drive.linkSync = (src, dst) => {
          if (String(dst).endsWith("contested.txt")) {
            drive.writeFileSync(dst, "theirs", { flag: "wx" });
            throw Object.assign(new Error("No links"), {code:"ENOTSUP"});
          }
          if (String(dst).endsWith("race.txt")) throw Object.assign(new Error("No links"), {code:"ENOTSUP"});
          if (basename(dst) === "late-move") {
            linkSync(src, dst);
            renameSync(dirname(dst), dirname(dst) + "-original");
            return;
          }
          if (basename(dst) === "changed-file") {
            linkSync(src, dst);
            renameSync(dst, dst + "-held");
            drive.writeFileSync(dst, "edit");
            return;
          }
          if (basename(dst) === "retained.txt") retained = src;
          if (basename(dst).startsWith("swap-")) {
            swap(dst);
            linkSync(src, dst);
            change(dst);
            return;
          }
          return linkSync(src, dst);
        };
        drive.renameSync = (src, dst) => {
          if (String(dst).endsWith("race.txt")) { drive.unlinkSync(dst); drive.writeFileSync(dst, "theirs"); }
          return renameSync(src, dst);
        };
        syncBuiltinESMExports();
        const { linkMoves } = await import((await import("node:url")).pathToFileURL(process.cwd() + "/server/link-removal.ts"));
        const move = linkMoves.moveNoReplace;
        linkMoves.moveNoReplace = (src, dst) => {
          if (String(dst).endsWith("race.txt")) return "unsupported";
          if (String(dst).endsWith("contested.txt")) drive.writeFileSync(dst + ".attempted", "yes");
          return move(src, dst);
        };
      `,
    });
    const proof = await call("GET", "/api/desktop-secret", {});
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
    model = (await call("GET", "/api/instances", desktop)).body.instances.find((item: any) => item.instanceId === "verification").models.options[0].id;
  }, 60_000);
  afterAll(async () => { await fixture?.close(); if (base) removeTempDirSync(base); });

  const stages = () => join(fixture.info.dataDir, "tmp", "workspace-drops");
  const partials = (size: number) => tree(stages()).filter(name => lstatSync(join(stages(), name)).size === size);
  const batchFor = async (folder: string) => {
    const target = await bot(folder), url = `/api/workspace-files/add?botId=${target.id}&threadId=${target.threadId}`;
    const headers: Record<string, string> = { ...desktop, "x-murage-folder": (await root(target)).folderId };
    const batch = await call("POST", url, headers);
    expect(batch.status).toBe(201);
    headers["x-murage-batch"] = batch.body.batchId;
    const put = async (path: string, data: string | Buffer, extra = {}, id = crypto.randomUUID()) => {
      const result = await fetch(fixture.info.url + url + "&path=" + encodeURIComponent(path) + "&uploadId=" + id,
        { method: "PUT", headers: { ...headers, ...extra }, body: data as never });
      return { status: result.status, ...await result.json() as any };
    };
    return { put, check: (suffix = "") => call("GET", url + suffix, headers) };
  };

  it.each(["album", "album/photo.txt", "late-folder", "free"])("rejects former multi-file bodies without touching the destination (%s)", async conflict => {
    const folder = join(base, "set-" + conflict.replace("/", "-")), top = conflict === "late-folder" ? conflict : "photos";
    mkdirSync(folder);
    if (conflict.startsWith("album")) {
      mkdirSync(join(folder, top, conflict.includes("/") ? "album" : ""), { recursive: true });
      writeFileSync(join(folder, top, conflict), "theirs");
    }
    const before = tree(folder), { put, check } = await batchFor(folder);
    const files = [[top + "/first.txt", 3], [top + "/album/photo.txt", 4], [top + "/empty", 0]];
    const manifest = Buffer.from(JSON.stringify(files));
    const reply = await put(top + "/first.txt", Buffer.concat([manifest, Buffer.from("onetwoo")]), { "x-murage-manifest": String(manifest.length) });
    expect([reply.status, tree(folder), tree(stages()), (await check()).body.uploads]).toEqual([400, before, [], []]);
    if (conflict.startsWith("album")) expect(readFileSync(join(folder, top, conflict), "utf8")).toBe("theirs");
  });

  it.each(["short", "extra", "duplicate", "escape", "private"])("refuses a broken folder body (%s)", async kind => {
    const folder = join(base, "broken-" + kind); mkdirSync(folder);
    const { put } = await batchFor(folder);
    const next = kind === "duplicate" ? "set/a" : kind === "escape" ? "set/../b" : kind === "private" ? "set/.hidden" : "set/b";
    const manifest = Buffer.from(JSON.stringify([["set/a", 1], [next, 1]]));
    const reply = await put("set/a", Buffer.concat([manifest, Buffer.from(kind === "short" ? "a" : kind === "extra" ? "abc" : "ab")]), { "x-murage-manifest": String(manifest.length) });
    expect([reply.status >= 400, tree(folder), tree(stages())]).toEqual([true, [], []]);
  });

  it.each(["replace", "rewrite", "resize", "remove"])("drops only the stale upload from verification and receipts (%s)", async action => {
    const folder = join(base, "verify-" + action); mkdirSync(folder);
    const { put, check } = await batchFor(folder), path = join(folder, "one.txt");
    const a = await put("one.txt", "mine"), b = await put("two.txt", "also");
    const receipt = "&path=one.txt&uploadId=" + a.uploadId;
    expect((await check(receipt)).status).toBe(200);
    if (action === "replace" || action === "remove") renameSync(path, path + ".held");
    if (action === "rewrite") await new Promise(resolve => setTimeout(resolve, 30));
    if (action !== "remove") writeFileSync(path, action === "resize" ? "more bytes" : "edit");
    expect([(await check()).body.uploads, (await check(receipt)).status]).toEqual([[[b.uploadId, "two.txt"]], 404]);
  });

  it("a full drive leaves the other upload and the batch usable", async () => {
    const folder = join(base, "space"); mkdirSync(folder);
    const { put, check } = await batchFor(folder);
    expect((await put("ok.txt", "ok")).status).toBe(201);
    const failed = await put("one.txt", "disk-full");
    expect([failed.code, tree(folder), (await check()).status, (await put("one.txt", "ok")).status]).toEqual(["quota-exceeded", ["ok.txt"], 200, 201]);
  });

  it("refuses another drive before writing any file bytes", async () => {
    const folder = join(base, "other-drive"); mkdirSync(folder);
    const result = await add(await bot(folder), "first.txt", "disk-full");
    expect([result.body.code, result.body.error, tree(folder)]).toEqual(["unsafe-drive", "Choose a folder on the same drive as Murage.", []]);
  });

  it("the upload move keeps the competing writer", async () => {
    const folder = join(base, "contest"); mkdirSync(folder);
    const result = await add(await bot(folder), "contested.txt", "mine");
    expect([result.body.code, tree(folder), readFileSync(join(folder, "contested.txt"), "utf8")]).toEqual(["already-exists", ["contested.txt", "contested.txt.attempted"], "theirs"]);
  });

  it("a moved destination contains no bytes even before crash cleanup", async () => {
    const folder = join(base, "before-crash"), moved = join(base, "another-chat");
    mkdirSync(folder);
    const sable = await bot(folder);
    const req = httpRequest(new URL(`/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}&path=move.txt`, fixture.info.url),
      { method: "PUT", headers: { ...desktop, "content-length": "6" } });
    req.on("error", () => undefined);
    try {
      req.write("first");
      await expect.poll(() => partials(5).length + tree(folder).filter(name => lstatSync(join(folder, name)).size === 5).length).toBe(1);
      renameSync(folder, moved);
      expect([tree(moved), partials(5).length]).toEqual([[], 1]);
    } finally { req.destroy(); }
    await expect.poll(() => tree(stages())).toEqual([]);
  });

  it("refuses a batch on another drive before the first PUT", async () => {
    const folder = join(base, "batch-other-drive"); mkdirSync(folder);
    const target = await bot(folder);
    const url = `/api/workspace-files/add?botId=${target.id}&threadId=${target.threadId}`;
    const start = await call("POST", url, { ...desktop, "x-murage-folder": (await root(target)).folderId });
    expect([start.status, start.body.error, tree(folder)]).toEqual([500, "Choose a folder on the same drive as Murage.", []]);
  });

  it("adds a file to a folder the person chose, never over a name that is there", async () => {
    const folder = join(base, "chosen"); mkdirSync(join(folder, "invoices"), { recursive: true });
    writeFileSync(join(folder, "invoices", "invoice.pdf"), "theirs");
    const sable = await bot(folder), bytes = Uint8Array.from([0, 255, 10, 13, 128]);
    expect(await root(sable)).toMatchObject({ state: "ready", managed: false, displayPath: folder });
    expect(await add(sable, "invoices/photo.jpg", bytes)).toEqual({ status: 201, body: { relativePath: "invoices/photo.jpg", bytes: 5 } });
    expect(new Uint8Array(readFileSync(join(folder, "invoices", "photo.jpg")))).toEqual(bytes);
    expect(await add(sable, "invoices/invoice.pdf", "mine")).toMatchObject({ status: 409, body: { code: "already-exists" } });
    expect(readFileSync(join(folder, "invoices", "invoice.pdf"), "utf8")).toBe("theirs");
    expect((await add(sable, "invoices/invoice (2).pdf", "mine")).status).toBe(201);
    expect(tree(folder)).toEqual(["invoices", "invoices/invoice (2).pdf", "invoices/invoice.pdf", "invoices/photo.jpg"]);
    const listed = await call("GET", `/api/workspace-files/list?botId=${sable.id}&threadId=${sable.threadId}&directory=invoices`, desktop);
    expect(listed.body.entries.map((entry: any) => entry.name)).toEqual(["invoice (2).pdf", "invoice.pdf", "photo.jpg"]);
  });

  it("adds to the bot's own folder before its first message, and that message works in the same folder", async () => {
    const sable = await bot();
    expect((await add(sable, "one.csv", "a,b")).status).toBe(201);
    const place = (await root(sable)).displayPath;
    expect(place).toBe(join(realpathSync.native(fixture.info.dataDir), "workspaces", sable.id, "threads", sable.threadId));
    expect((await call("POST", `/api/bots/${sable.id}/messages`, desktop, { threadId: sable.threadId, text: "read it" })).status).toBe(202);
    await expect.poll(async () => (await call("GET", "/api/bots?messages=0", desktop)).body.bots.find((item: any) => item.id === sable.id)?.tasks?.find((task: any) => task.threadId === sable.threadId)?.busy, { timeout: 15_000 }).toBe(false);
    expect((await root(sable)).displayPath).toBe(place);
    expect(readFileSync(join(place, "one.csv"), "utf8")).toBe("a,b");
  }, 30_000);

  it("answers a guest, a companion and a caller without the app's proof as if it were not there", async () => {
    const folder = join(base, "private"); mkdirSync(folder);
    const sable = await bot(folder);
    for (const headers of [{}, { "x-murage-surface": "desktop" }, { ...desktop, "x-murage-companion": "1" }] as Record<string, string>[]) {
      expect(await add(sable, "in.txt", "no", headers)).toEqual({ status: 404, body: { error: "no such route" } });
    }
    expect(tree(folder)).toEqual([]);
  });

  it("refuses names kept for the bot, hidden names and paths out of the folder", async () => {
    const folder = join(base, "names"); mkdirSync(folder);
    const sable = await bot(folder);
    for (const path of ["MEMORY.md", "claude.md", "skills/a.md", "memory/a.md", "credentials/key"]) expect(await add(sable, path, "x"), path).toMatchObject({ status: 403, body: { code: "private-file" } });
    for (const path of [".env", "a/.git/config", "../out.txt", "/etc/x", "a\\b", "a:b", ""]) expect(await add(sable, path, "x"), path).toMatchObject({ status: 400, body: { code: "invalid-path" } });
    expect(tree(folder)).toEqual([]);
    expect(existsSync(join(base, "out.txt"))).toBe(false);
  });

  it("leaves nothing when the browser stops sending", async () => {
    const folder = join(base, "stopped"); mkdirSync(folder);
    const sable = await bot(folder), url = new URL(fixture.info.url);
    const req = httpRequest({ host: url.hostname, port: url.port, method: "PUT", path: `/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}&path=big.bin`, headers: { ...desktop, "content-type": "application/octet-stream", "content-length": "5000000" } });
    req.on("error", () => undefined);
    req.write(Buffer.alloc(200_000, 1));
    await expect.poll(() => partials(200_000), { timeout: 5_000 }).toEqual([expect.stringMatching(/^\.murage-drop-/)]);
    expect(tree(folder)).toEqual([]);
    req.destroy();
    await expect.poll(() => [tree(folder), tree(stages())], { timeout: 5_000 }).toEqual([[], []]);
  });
  it("a move after bytes arrived leaves no partial contents in the moved folder", async () => {
    const folder = join(base, "writing"), moved = join(base, "moved");
    mkdirSync(folder);
    const sable = await bot(folder), url = new URL(fixture.info.url);
    const req = httpRequest({ host: url.hostname, port: url.port, method: "PUT", path: `/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}&path=report.bin`, headers: { ...desktop, "content-type": "application/octet-stream", "content-length": "65537" } });
    const status = new Promise<number | undefined>((resolve, reject) => {
      req.on("error", reject);
      req.on("response", response => { response.resume(); resolve(response.statusCode); });
    });
    try {
      req.write(Buffer.alloc(65536, 1));
      await expect.poll(() => partials(65536)).toHaveLength(1);
      renameSync(folder, moved);
      mkdirSync(folder);
      req.end("x");
      expect(await status).toBe(409);
      expect(tree(folder)).toEqual([]);
      expect(tree(moved).filter(name => lstatSync(join(moved, name)).size > 0)).toEqual([]);
    } finally { req.destroy(); }
  });

  it.each(["choice", "move", "replacement"])("holds the original destination through PUT (%s)", async change => {
    const folder = join(base, change), sub = join(folder, "in"), other = join(base, change + "-other");
    mkdirSync(sub, { recursive: true });
    const sable = await bot(folder);
    const req = httpRequest(new URL(`/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}&path=in%2Fa.txt`, fixture.info.url),
      { method: "PUT", headers: { ...desktop, "content-length": "6" } });
    const status = new Promise<number | undefined>((resolve, reject) => {
      req.on("error", reject);
      req.on("response", response => { response.resume(); resolve(response.statusCode); });
    });
    try {
      req.write("first");
      await expect.poll(() => partials(5)).toHaveLength(1);
      if (change === "choice") {
        mkdirSync(other);
        expect((await call("PATCH", `/api/bots/${sable.id}/tasks/${sable.threadId}`, desktop, { cwd: other })).status).toBe(200);
        expect((await root(sable)).displayPath).toBe(other);
      } else {
        renameSync(sub, other);
        if (change === "replacement") mkdirSync(sub);
      }
      req.end("!");
      expect([await status, tree(folder), tree(other), tree(stages())]).toEqual([409, change === "move" ? [] : ["in"], [], []]);
    } finally { req.destroy(); }
  });

  it("refuses a legacy project desk like a Markdown save", async () => {
    const desk = { id: "archive", threadId: "old" };
    const folder = join(fixture.info.dataDir, "workspaces", desk.id, "threads", desk.threadId);
    mkdirSync(folder, { recursive: true });
    expect(await root(desk)).toMatchObject({ state: "ready", displayPath: realpathSync.native(folder) });
    expect(await add(desk, "private.txt", "mine")).toMatchObject({ status: 409, body: { code: "workspace-read-only" } });
    expect(tree(folder)).toEqual([]);
  });

  it("refuses an unsafe drive before a competing file can be replaced", async () => {
    const folder = join(base, "drive"); mkdirSync(folder);
    const result = await add(await bot(folder), "race.txt", "mine");
    expect(result).toMatchObject({ status: 500, body: { code: "unsafe-drive", error: "This drive can't prevent files from being replaced." } });
    expect(tree(folder)).toEqual([]);
  });

  it("an old listing cannot authorize a replacement folder", async () => {
    const folder = join(base, "listed"), sub = join(folder, "in");
    mkdirSync(sub, { recursive: true });
    const sable = await bot(folder), query = `botId=${sable.id}&threadId=${sable.threadId}&directory=in`;
    const list = "/api/workspace-files/list?" + query;
    const id = (await call("GET", list, desktop)).body.folderId;
    renameSync(sub, join(base, "original"));
    mkdirSync(sub);
    const headers = { ...desktop, "x-murage-folder": String(id) };
    const again = await call("GET", list, headers);
    const result = await fetch(fixture.info.url + "/api/workspace-files/add?" + query + "&path=in%2Fa.txt", { method: "PUT", headers, body: "text" });
    expect([again.status, result.status, tree(sub)]).toEqual([409, 409, []]);
  });

  it("reports an unreadable folder instead of an empty or missing one", async () => {
    const folder = join(base, "visible");
    mkdirSync(join(folder, "unreadable"), { recursive: true });
    const sable = await bot(folder);
    const list = `/api/workspace-files/list?botId=${sable.id}&threadId=${sable.threadId}&directory=unreadable`;
    expect(await call("GET", list, desktop)).toMatchObject({ status: 409, body: { code: "folder-unreadable" } });
  });

  it("only the exact upload id can recover its receipt", async () => {
    const folder = join(base, "receipt"); mkdirSync(folder);
    const sable = await bot(folder), uploadId = crypto.randomUUID();
    const url = `/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}&path=a.txt&uploadId=`;
    const response = await fetch(fixture.info.url + url + uploadId, { method: "PUT", headers: desktop, body: "mine" });
    const receipt = { relativePath: "a.txt", bytes: 4, uploadId, folderIds: [expect.any(String)] };
    expect(await response.json()).toEqual(receipt);
    expect(await call("GET", url + uploadId, desktop)).toMatchObject({ status: 200, body: receipt });
    expect((await call("GET", url + crypto.randomUUID(), desktop)).status).toBe(404);
    expect((await call("GET", url + uploadId, {})).status).toBe(404);
    expect((await call("GET", url.replace("a.txt", "b.txt") + uploadId, desktop)).status).toBe(404);
  });

  it.each(["move", "replace"])("first clash pins the selected directory through Keep both (%s)", async action => {
    const folder = join(base, "first-" + action), leaf = join(folder, "photos");
    mkdirSync(leaf, { recursive: true });
    writeFileSync(join(leaf, "one.txt"), "old");
    const sable = await bot(folder), url = `/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}`;
    const headers: Record<string, string> = { ...desktop, "x-murage-folder": (await root(sable)).folderId };
    const start = await call("POST", url, headers);
    if (start.body.batchId) headers["x-murage-batch"] = start.body.batchId;
    const put = (path: string) => call("PUT", url + "&path=" + encodeURIComponent(path) + "&uploadId=" + crypto.randomUUID(), headers, "new");
    expect((await put("photos/one.txt")).body.code).toBe("already-exists");
    renameSync(leaf, join(base, "held-" + action));
    if (action === "replace") mkdirSync(leaf);
    const retry = await put("photos/one (2).txt"), next = await put("next.txt");
    expect([retry.body.code, next.body.code, tree(folder)]).toEqual(["root-changed", "root-changed", action === "move" ? [] : ["photos"]]);
  });

  it("stages private bytes outside every workspace", async () => {
    const folder = join(base, "shared"), leaf = join(folder, "private");
    mkdirSync(leaf, { recursive: true, mode: 0o700 });
    const sable = await bot(folder);
    const req = httpRequest(new URL(`/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}&path=private%2Fa.txt`, fixture.info.url),
      { method: "PUT", headers: { ...desktop, "content-length": "6" } });
    req.on("error", () => undefined);
    try {
      req.write("first");
      await expect.poll(() => partials(5)).toHaveLength(1);
      expect(tree(folder)).toEqual(["private"]);
      const path = join(stages(), partials(5)[0]!);
      expect(readFileSync(path, "utf8")).toBe("first");
      if (process.platform !== "win32") expect([lstatSync(stages()).mode & 0o077, lstatSync(path).mode & 0o077]).toEqual([0, 0]);
    } finally { req.destroy(); }
    await expect.poll(() => [tree(folder), tree(stages())]).toEqual([["private"], []]);
  });

  it("makes the fresh destination before sending and never remakes a lost batch", async () => {
    const sable = await bot(), url = `/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}`;
    const headers = { ...desktop, "x-murage-folder": "pending" };
    const start = await call("POST", url, headers), made = await root(sable);
    expect([start.status, made.folderId]).toEqual([201, expect.stringMatching(/^.{20,}$/)]);
    expect(start.body.folderId).toBe(made.folderId);
    const batch = { ...desktop, "x-murage-folder": made.folderId, "x-murage-batch": start.body.batchId };
    const path = url + "&path=a.txt&uploadId=" + crypto.randomUUID();
    expect((await call("PUT", path, batch, "mine")).status).toBe(201);
    expect((await call("GET", path, batch)).status).toBe(200);
    expect((await call("GET", path, { ...batch, "x-murage-batch": crypto.randomUUID() })).status).toBe(409);
    expect((await call("GET", path, desktop)).status).toBe(404);
    renameSync(made.displayPath, join(fixture.info.dataDir, "held-task"));
    expect((await call("PUT", path, batch, "again")).status).toBe(409);
    expect(existsSync(made.displayPath)).toBe(false);
  });

  it.each(["clean", "replace", "edit", "last", "move", "file"])("keeps the published file and reports its last known path (%s)", async action => {
    const folder = join(base, "late-" + action), name = action === "move" ? "late-move" : action === "file" ? "changed-file" : "swap-" + action;
    mkdirSync(folder);
    const { put } = await batchFor(folder);
    const result = await put(name, "mine"), original = folder + "-original";
    const path = join(action === "move" ? original : folder, name);
    const swapped = action !== "move" && action !== "file";
    expect([result.status, result.warning, result.relativePath, result.bytes, tree(stages()),
      tree(original), swapped && readFileSync(join(folder, "other"), "utf8"),
      existsSync(path) && readFileSync(path, "utf8"), existsSync(path + "-held") && readFileSync(path + "-held", "utf8")])
      .toEqual([201, action === "file" ? "unverified" : "folder-changed", name, 4, [],
        action === "move" ? [name] : [], swapped && "keep", ["replace", "edit", "file"].includes(action) ? "edit" : "mine",
        (action === "replace" || action === "file") && "mine"]);
  });

  it("does not create missing directories for a file", async () => {
    const folder = join(base, "missing"); mkdirSync(folder);
    const result = await add(await bot(folder), "new/one.txt", "mine");
    expect([result.status, result.body.code, tree(folder), tree(stages())]).toEqual([409, "root-changed", [], []]);
  });

  it("a retained staging link still reports added", async () => {
    const folder = join(base, "linked-stage"); mkdirSync(folder);
    const { put, check } = await batchFor(folder), name = "retained.txt", id = crypto.randomUUID();
    const reply = await put(name, "complete", {}, id);
    expect([reply.status, reply.bytes, readFileSync(join(folder, name), "utf8"), (await check()).body.uploads,
      (await check("&path=" + name + "&uploadId=" + id)).status]).toEqual([201, 8, "complete", [[id, name]], 200]);
  });

  it("on restart removes only its own interrupted file and preserves strangers at the staging path", async () => {
    const folder = join(base, "interrupted"); mkdirSync(folder);
    const sable = await bot(folder), foreign = ".murage-drop-" + crypto.randomUUID();
    writeFileSync(join(folder, foreign), "keep");
    const start = (name: string) => {
      const req = httpRequest(new URL(`/api/workspace-files/add?botId=${sable.id}&threadId=${sable.threadId}&path=${name}`, fixture.info.url),
        { method: "PUT", headers: { ...desktop, "content-length": "6" } });
      req.on("error", () => undefined);
      req.write("first");
      return req;
    };
    const requests = [start("a"), start("b"), start("c")];
    try {
      await expect.poll(() => partials(5)).toHaveLength(3);
      const [replaced, inner] = partials(5) as [string, string, string];
      const strangers = [foreign, replaced, inner + "/inside/b"];
      writeFileSync(join(folder, replaced), "previous");
      renameSync(join(folder, replaced), join(base, "held"));
      writeFileSync(join(folder, replaced), "other");
      const moved = join(base, "moved-before-crash");
      renameSync(folder, moved);
      expect(tree(moved)).toEqual([foreign, replaced].sort());
      const child = fixture.child;
      if (process.platform === "linux") expect(readFileSync(`/proc/${child.pid}/cmdline`, "utf8")).toContain("server/index.ts");
      const exited = new Promise(resolve => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
      renameSync(join(stages(), inner), join(base, "saved-child"));
      mkdirSync(join(stages(), inner, "inside"), { recursive: true });
      for (const name of strangers) {
        const path = join(stages(), name);
        if (name === replaced) renameSync(path, join(base, "saved"));
        writeFileSync(path, "stranger");
      }
      const records = readdirSync(join(fixture.info.dataDir, "tmp")).filter(name => name.endsWith(".ids"));
      await fixture.restart();
      expect([tree(stages()), records]).toEqual([[...strangers, inner, inner + "/inside"].sort(), []]);
      for (const name of strangers) expect(readFileSync(join(stages(), name), "utf8")).toBe("stranger");
      expect(tree(moved)).toEqual([foreign, replaced].sort());
      expect(readFileSync(join(moved, replaced), "utf8")).toBe("other");
      expect(readFileSync(join(moved, foreign), "utf8")).toBe("keep");
    } finally { for (const req of requests) req.destroy(); }
  }, 60_000);

});

describe("addWorkspaceFile", () => {
  const roots: string[] = [];
  afterEach(() => { for (const dir of roots.splice(0)) removeTempDirSync(dir); });
  const setup = () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "murage-add-unit-"))); roots.push(base);
    const folder = join(base, "folder"); mkdirSync(folder);
    const bot = { id: "bot", name: "Sable", threadId: "thread", resumeCursors: {}, tasks: [{ threadId: "thread", cwd: folder, resumeCursors: {} }] };
    const deps = { dataDir: join(base, "data"), database: () => { throw new Error("not used"); }, store: { bots: [bot], groups: [] }, artifactScopes: () => [{ botId: "bot", botName: "Sable", threadId: "thread", workspaceRoot: folder }] } as unknown as WorkspaceFilesDeps;
    const add = (relativePath: string, body: Readable, limit?: number) => addWorkspaceFile(deps, { scope: { botId: "bot", threadId: "thread" }, relativePath }, body, limit);
    return { base, folder, add };
  };
  /** A body that runs `midway` once the first part has been taken. */
  const body = (midway?: () => void) => Readable.from((async function* () { yield Buffer.from("first "); midway?.(); yield Buffer.from("second"); })());

  it("lets one of two files with the same name win and keeps it whole", async () => {
    const { folder, add } = setup();
    const results = await Promise.allSettled([add("a.txt", Readable.from([Buffer.from("one")])), add("a.txt", Readable.from([Buffer.from("two")]))]);
    expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((results.find(result => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "already-exists" });
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe(results[0]!.status === "fulfilled" ? "one" : "two");
    expect(tree(folder)).toEqual(["a.txt"]);
  });
  it("does not replace a file the bot writes under that name during the copy", async () => {
    const { folder, add } = setup();
    await expect(add("a.txt", body(() => writeFileSync(join(folder, "a.txt"), "the bot's")))).rejects.toMatchObject({ code: "already-exists" });
    expect(readFileSync(join(folder, "a.txt"), "utf8")).toBe("the bot's");
    expect(tree(folder)).toEqual(["a.txt"]);
  });
  it("stops at the limit and leaves neither file nor folders", async () => {
    const { folder, add } = setup();
    await expect(add("a.txt", body(), 8)).rejects.toMatchObject({ code: "too-large" });
    expect(tree(folder)).toEqual([]);
  });
  it("never follows a linked folder, also one put there during the copy", async () => {
    const { base, folder, add } = setup(), outside = join(base, "outside"); mkdirSync(outside);
    symlinkSync(outside, join(folder, "linked"), "junction");
    await expect(add("linked/a.txt", body())).rejects.toMatchObject({ code: "linked-file" });
    mkdirSync(join(folder, "later"));
    await expect(add("later/a.txt", body(() => {
      if (existsSync(join(folder, "later"))) renameSync(join(folder, "later"), join(base, "held"));
      symlinkSync(outside, join(folder, "later"), "junction");
    }))).rejects.toMatchObject({ code: "linked-file" });
    expect(tree(outside)).toEqual([]);
    expect(tree(join(base, "held")).filter(name => lstatSync(join(base, "held", name)).size)).toEqual([]);
    expect(tree(folder)).toEqual(["later", "linked"]);
  });
  it("says the folder is gone when it is moved during the copy, and leaves nothing in either place", async () => {
    const { base, folder, add } = setup(), moved = join(base, "moved");
    const moving = Readable.from((async function* () {
      yield Buffer.from("first ");
      await new Promise<void>(resolve => setImmediate(resolve));
      const stages = join(base, "data", "tmp", "workspace-drops");
      expect(tree(stages).map(name => lstatSync(join(stages, name)).size)).toEqual([6]);
      expect(tree(folder)).toEqual([]);
      renameSync(folder, moved);
      mkdirSync(folder);
      yield Buffer.from("second");
    })());
    await expect(add("a.txt", moving)).rejects.toMatchObject({ code: "root-changed" });
    expect(tree(folder)).toEqual([]);
    expect(tree(moved).filter(name => lstatSync(join(moved, name)).size > 0)).toEqual([]);
  });
});
