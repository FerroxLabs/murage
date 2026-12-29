// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FILESUI-1029 F9: the queue behind "Upload files" and a drop. One file at a time, nothing replaced, every end said as it was.
import { describe, expect, it } from "vitest";
import { WORKSPACE_ADD_MAX_BYTES } from "../../shared/workspace-files";
import { AddRefused, WorkspaceAdds, canRetry, numberedPath, type SendFile } from "./workspace-adds";

const scope = { botId: "b", threadId: "t" };
const file = (name: string, size = 4) => ({ path: name, file: new File([new Uint8Array(size)], name.split("/").pop()!) });
const tick = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
/** A folder that refuses taken names, as the server does. */
function folder(taken: string[] = []) {
  const there = new Set(taken), sent: string[] = [];
  const send: SendFile = async (_scope, path, data, _progress, _signal, uploadId) => { sent.push(path); if (there.has(path)) throw new AddRefused("already-exists", 409); there.add(path); return { relativePath: path, bytes: data.size, uploadId }; };
  return { there, sent, send };
}
const states = (adds: WorkspaceAdds) => adds.get().rows.map(row => `${row.path} ${row.state}${row.problem ? ` ${row.problem}` : ""}`);

describe("adding files to a chat's folder", () => {
  it("adds them one after another, in the order given, into the open directory and refuses nested input", async () => {
    const disk = folder(), adds = new WorkspaceAdds(scope, disk.send);
    adds.add("invoices", [file("a.pdf"), file("receipts/january/b.jpg")]);
    adds.add("", [file("c.txt")]);
    expect(adds.get().busy).toBe(true);
    await tick();
    expect(disk.sent).toEqual(["invoices/a.pdf", "c.txt"]);
    expect(states(adds)).toEqual(["a.pdf added", "receipts/january/b.jpg failed bad-name", "c.txt added"]);
    expect(adds.get().busy).toBe(false);
  });

  it("asks when a name is taken; Keep both takes the next free number and never the taken name", async () => {
    const disk = folder(["a.pdf", "a (2).pdf"]), adds = new WorkspaceAdds(scope, disk.send);
    adds.add("", [file("a.pdf"), file("b.pdf")]);
    await tick();
    expect(states(adds)).toEqual(["a.pdf clash", "b.pdf added"]);
    adds.keepBoth();
    await tick();
    expect(adds.get().rows[0]).toMatchObject({ state: "added", relativePath: "a (3).pdf" });
    expect(disk.sent).toEqual(["a.pdf", "b.pdf", "a (2).pdf", "a (3).pdf"]);
  });

  it("Cancel on the question adds nothing", async () => {
    const disk = folder(["a.pdf"]), adds = new WorkspaceAdds(scope, disk.send);
    adds.add("", [file("a.pdf")]);
    await tick();
    adds.dropClashes();
    expect(adds.get().rows).toEqual([]);
    expect(disk.sent).toEqual(["a.pdf"]);
  });

  it("says what a name or size rules out without sending a byte", async () => {
    const disk = folder(), adds = new WorkspaceAdds(scope, disk.send), huge = file("film.mov");
    Object.defineProperty(huge.file, "size", { value: WORKSPACE_ADD_MAX_BYTES + 1 });
    adds.add("", [huge, file(".env"), file("site/.git/config"), file("a:b.txt")]);
    await tick();
    expect(states(adds)).toEqual(["film.mov failed too-large", ".env failed dot-name", "site/.git/config failed dot-name", "a:b.txt failed bad-name"]);
    expect(disk.sent).toEqual([]);
    expect(adds.get().rows.some(row => canRetry(row.problem))).toBe(false);
  });

  it.each([["private-file", 403, "kept-name", false], ["root-changed", 409, "no-folder", false], ["write-failed", 500, "no-write", true], ["quota-exceeded", 507, "no-write", true], [null, 404, "not-here", false]] as const)("a refusal %s (%i) is told as %s", async (code, status, problem, again) => {
    const adds = new WorkspaceAdds(scope, async () => { throw new AddRefused(code, status); });
    adds.add("", [file("a.txt")]);
    await tick();
    expect(states(adds)).toEqual([`a.txt failed ${problem}`]);
    expect(canRetry(problem)).toBe(again);
  });

  it("a lost answer after partial progress remains unknown; Try again adds it", async () => {
    const disk = folder(); let broken = true;
    const adds = new WorkspaceAdds(scope, async (...args) => { if (broken) { args[3](1); throw new AddRefused(null, 0); } return disk.send(...args); });
    adds.add("", [file("a.txt")]);
    await tick();
    expect(states(adds)).toEqual(["a.txt failed unheard"]);
    broken = false;
    adds.retry(adds.get().rows[0]!.id);
    await tick();
    expect(states(adds)).toEqual(["a.txt added"]);
  });

  const lost: SendFile = async (_scope, _path, data, onSent) => { onSent(data.size); throw new AddRefused(null, 0); };
  it.each([
    ["this upload", (uploadId: string) => ({ uploadId, relativePath: "a.txt", bytes: 4 }), "a.txt added"],
    ["another file", () => ({ relativePath: "a.txt", bytes: 9, modifiedAt: Date.now() }), "a.txt failed unheard"],
    ["an older file of the same size", () => ({ relativePath: "a.txt", bytes: 4, modifiedAt: 1 }), "a.txt failed unheard"],
    ["a different upload", () => ({ uploadId: crypto.randomUUID(), relativePath: "a.txt", bytes: 4 }), "a.txt failed unheard"],
    ["a different path", (uploadId: string) => ({ uploadId, relativePath: "b.txt", bytes: 4 }), "a.txt failed unheard"],
    ["no receipt", () => ({}), "a.txt failed unheard"],
    ["nobody could look", () => { throw new Error("offline"); }, "a.txt failed unheard"],
  ] as const)("every byte sent and no answer: ask for this upload only (%s)", async (_name, probe, end) => {
    let sentId = "";
    const adds = new WorkspaceAdds(scope, (...args) => { sentId = args[5]; return lost(...args); }, async url => {
      const id = new URL(url, "http://test").searchParams.get("uploadId")!;
      return probe(id === sentId ? id : "");
    });
    adds.add("", [file("a.txt")]);
    await tick();
    expect(states(adds)).toEqual([end]);
  });

  it("× stops the file being sent, Cancel the rest stops everything not added, and what is added stays", async () => {
    const disk = folder();
    const send: SendFile = (scopeArg, path, data, onSent, signal, ...rest) => path === "slow.txt" ? new Promise((_done, fail) => signal.addEventListener("abort", () => fail(new AddRefused(null, 0)))) : disk.send(scopeArg, path, data, onSent, signal, ...rest);
    const adds = new WorkspaceAdds(scope, send);
    adds.add("", [file("a.txt"), file("slow.txt"), file("b.txt")]);
    await tick();
    expect(states(adds)).toEqual(["a.txt added", "slow.txt sending", "b.txt waiting"]);
    adds.remove(adds.get().rows[1]!.id);
    await tick();
    expect(states(adds)).toEqual(["a.txt added", "b.txt added"]);
    adds.add("", [file("slow.txt"), file("c.txt")]);
    await tick();
    adds.cancelRest();
    await tick();
    expect(adds.get()).toMatchObject({ busy: false });
    expect(states(adds)).toEqual([]);
    expect([...disk.there]).toEqual(["a.txt", "b.txt"]);
  });

  it("goes on when the panel closes; only a finished note is cleared", async () => {
    const disk = folder(), adds = new WorkspaceAdds(scope, disk.send);
    adds.add("", [file("a.txt")]);
    adds.leave();
    await tick();
    expect(states(adds)).toEqual(["a.txt added"]);
    adds.leave();
    expect(adds.get().rows).toEqual([]);
  });

  it("numbers a name before its ending", () => {
    expect([numberedPath("in/a.b.pdf", 2), numberedPath("README", 3), numberedPath("x.d/README", 2)]).toEqual(["in/a.b (2).pdf", "README (3)", "x.d/README (2)"]);
  });
});

it("a lost conflict cannot claim another writer's recent same-size file", async () => {
  const { vi } = await import("vitest");
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (path: string) => {
    requests.push(path);
    return Response.json({ entries: [{ name: "a.txt", relativePath: "a.txt", bytes: 4, modifiedAt: Date.now() }], incomplete: false });
  });
  try {
    const adds = new WorkspaceAdds(scope, async (_scope, _path, data, progress) => { progress(data.size); throw new AddRefused(null, 0); });
    adds.add("", [file("a.txt")]);
    await tick();
    expect(states(adds)).toEqual(["a.txt failed unheard"]);
    expect(requests.some(url => url.includes("/add?") && url.includes("uploadId="))).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});
