// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The upload over the page check's connection, against a scripted browser. The same steps in real Chromium: browser-upload.real-chrome.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { BrowserDocumentGuard } from "./browser-document-guard.ts";
import { EXTENSION_NO_UPLOAD_TEXT } from "./browser-extension-prompt.ts";
import { BrowserExtensionExecutor } from "./browser-extension-executor.ts";
import type { UploadFile } from "./browser-upload-files.ts";

const servers: WebSocketServer[] = [];
const guards: BrowserDocumentGuard[] = [];
afterEach(() => { for (const g of guards.splice(0)) g.close(); for (const s of servers.splice(0)) s.close(); });

type Sent = { method: string; params: Record<string, unknown>; sessionId?: string };
const FIELD = { connected: true, name: "cv", id: "", label: "CV", title: "", near: "", accept: "", multiple: true, disabled: false, visible: true, asked: false };
const file: UploadFile = { path: "/bot/one.pdf", name: "one.pdf", type: "application/pdf", bytes: Buffer.from("one"), modified: 1 };

async function page(options: { failOff?: boolean; failOn?: boolean; moved?: boolean; left?: { name: string; size: number }[]; label?: () => string; loader?: () => string; fields?: () => unknown[] } = {}) {
  const sent: Sent[] = [];
  let peer: WebSocket | undefined;
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(wss);
  await new Promise<void>(resolve => wss.once("listening", resolve));
  wss.on("connection", socket => {
    peer = socket;
    socket.on("message", raw => {
      const m = JSON.parse(raw.toString());
      sent.push({ method: m.method, params: m.params, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
      const tag = { id: m.id, ...(m.sessionId ? { sessionId: m.sessionId } : {}) };
      const reply = (result: unknown) => socket.send(JSON.stringify({ ...tag, result }));
      const refuse = () => socket.send(JSON.stringify({ ...tag, error: { message: "nope" } }));
      switch (m.method) {
        case "Target.getTargets": return reply({ targetInfos: [{ targetId: "t1", type: "page" }] });
        case "Target.attachToTarget": return reply({ sessionId: "s1" });
        case "Page.getFrameTree": return reply({ frameTree: { frame: { id: "f1", loaderId: options.loader?.() ?? "l1", url: "https://shop.example/form", securityOrigin: "https://shop.example" } } });
        case "Page.createIsolatedWorld": return reply({ executionContextId: 7 });
        case "Page.setInterceptFileChooserDialog": return (m.params.enabled ? options.failOn : options.failOff) ? refuse() : reply({});
        case "Runtime.evaluate": {
          const code = String(m.params.expression);
          if (code.startsWith("__murageUpload.part(")) return reply({ result: { value: true } });
          if (code.startsWith("__murageUpload.put(")) return reply({ result: { value: JSON.stringify(options.moved ? { moved: true } : { taken: [{ name: "one.pdf", size: 3 }], now: options.left ?? [{ name: "one.pdf", size: 3 }] }) } });
          return reply({ result: { value: JSON.stringify({ origin: "https://shop.example", url: "https://shop.example/form", fields: options.fields?.() ?? [{ ...FIELD, label: options.label?.() ?? "CV" }] }) } });
        }
        default: return reply({});
      }
    });
  });
  const port = (wss.address() as { port: number }).port;
  const guard = new BrowserDocumentGuard(async () => ({ cdpUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
  guards.push(guard);
  const picker = () => sent.filter(m => m.method === "Page.setInterceptFileChooserDialog").map(m => m.params.enabled);
  const handed = () => sent.filter(m => String(m.params?.expression ?? "").startsWith("__murageUpload."));
  const drop = () => peer!.send(JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId: "s1", targetId: "t1" } }));
  return { guard, sent, picker, handed, drop, ask: () => peer!.send(JSON.stringify({ method: "Page.fileChooserOpened", sessionId: "s1", params: { frameId: "f1", mode: "selectSingle", backendNodeId: 9 } })) };
}

describe("files onto a page's field", () => {
  it("hands the bytes over and says what the page holds", async () => {
    const f = await page();
    const reply = await f.guard.upload("t1", { files: [file], site: "https://shop.example" }, () => true);
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0]!.text).toContain('now holds "one.pdf" (3 bytes)');
    expect(reply.facts, "BROWSER-1028 U2: read back from the page").toEqual({ site: "shop.example", asked: ["one.pdf"], held: ["one.pdf"] });
    expect(f.handed()[0]!.params.expression).toBe(`__murageUpload.part(0,"${Buffer.from("one").toString("base64")}")`);
  });
  it("BROWSER-1028 U2: a file the page let go again is not among the held ones", async () => {
    const f = await page({ left: [] });
    const reply = await f.guard.upload("t1", { files: [file], site: "https://shop.example" }, () => true);
    expect(reply.facts).toEqual({ site: "shop.example", asked: ["one.pdf"], held: [] });
  });
  it("hands nothing over when the field belongs to another site than the call named", async () => {
    const f = await page();
    const reply = await f.guard.upload("t1", { files: [file], site: "https://other.example" }, () => true);
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toContain("belongs to shop.example");
    expect(reply.facts, "BROWSER-1028 U2: nothing is claimed").toBeUndefined();
    expect(f.handed()).toEqual([]);
  });
  it("says only what was seen, not that nothing was sent", async () => {
    const f = await page();
    expect((await f.guard.upload("t1", { files: [file], site: "shop.example" }, () => true)).content[0]!.text).not.toContain("Nothing was submitted");
  });
  it("hands nothing over before the owner's yes, and says what to ask with the site the page itself is on", async () => {
    const f = await page();
    const reply = await f.guard.upload("t1", { files: [file], site: "shop.example", approved: "" }, () => true);
    expect(reply).toMatchObject({ isError: true, ask: { site: "shop.example", files: [{ path: "/bot/one.pdf", name: "one.pdf", size: "3 bytes" }] } });
    expect(f.handed()).toEqual([]);
    expect(await f.guard.upload("t1", { files: [file], site: "shop.example", approved: reply.ask!.key }, () => true)).not.toHaveProperty("isError");
  });
  it("a yes counts for those files on that field only, and is not asked again", async () => {
    let label = "CV";
    const f = await page({ label: () => label });
    const key = (await f.guard.upload("t1", { files: [file], site: "shop.example", approved: "" }, () => true)).ask!.key;
    const other = await f.guard.upload("t1", { files: [{ ...file, bytes: Buffer.from("two") }], site: "shop.example", approved: key }, () => true);
    expect(other).toMatchObject({ isError: true }); expect(other.ask).toBeUndefined();
    label = "Passport";
    expect(await f.guard.upload("t1", { files: [file], site: "shop.example", approved: key }, () => true)).toMatchObject({ isError: true });
    expect(f.handed()).toEqual([]);
  });
  it("a yes counts for the document it was given on, not for one that looks the same", async () => {
    let loader = "l1";
    const f = await page({ loader: () => loader });
    const key = (await f.guard.upload("t1", { files: [file], site: "shop.example", approved: "" }, () => true)).ask!.key;
    loader = "l2";
    const reply = await f.guard.upload("t1", { files: [file], site: "shop.example", approved: key }, () => true);
    expect(f.handed()).toEqual([]);
    expect(reply).toMatchObject({ isError: true }); expect(reply.ask).toBeUndefined();
    expect(reply.content[0]!.text).toContain("take a fresh snapshot");
  });
  it("hands nothing over when the document changes while its fields are looked at", async () => {
    let asked = 0;
    const f = await page({ loader: () => `l${++asked}` });
    const reply = await f.guard.upload("t1", { files: [file], site: "shop.example" }, () => true);
    expect(f.handed()).toEqual([]);
    expect(reply.content[0]!.text).toContain("take a fresh snapshot");
  });
  it.each([
    ["no file field", [], {}], ["another number of fields", [FIELD], { field: 2 }], ["two fields", [FIELD, FIELD], {}], ["a field that is off", [{ ...FIELD, disabled: true }], {}], ["another site", [FIELD], { site: "https://other.example" }],
  ])("a page the bot has not looked at yet gets a new look first, never advice about it: %s", async (_name, fields, more) => {
    const f = await page({ fields: () => fields });
    const say = async (loader: string) => (await f.guard.upload("t1", { files: [file], site: "https://shop.example", ...more, seen: { target: "t1", documents: new Map([["f1", JSON.stringify([loader, "https://shop.example/form"])]]) } }, () => true)).content[0]!.text;
    expect(await say("l0")).toContain("not the page as you last looked at it");
    expect(await say("l1")).not.toContain("not the page as you last looked at it");
    expect(f.handed()).toEqual([]);
  });
  it("a field that changed at the last moment gets nothing", async () => {
    const f = await page({ moved: true });
    const reply = await f.guard.upload("t1", { files: [file], site: "shop.example" }, () => true);
    expect(reply.isError).toBe(true); expect(reply.content[0]!.text).toContain("Nothing was attached");
  });
  it("hands nothing over once the step was stopped", async () => {
    const f = await page();
    let live = true;
    const upload = f.guard.upload("t1", { files: [file], site: "shop.example", floor: () => { live = false; return { floor: null, reason: "", rule: "none" }; } }, () => live);
    await expect(upload).rejects.toThrow();
    expect(f.handed()).toEqual([]);
  });
});

it("a page whose session the browser let go is attached afresh, not refused for good", async () => {
  const f = await page();
  await (await f.guard.holdPicker("t1"))();
  f.drop();
  await expect.poll(async () => { await (await f.guard.holdPicker("t1"))(); return f.sent.filter(m => m.method === "Target.attachToTarget").length; }).toBe(2);
});

describe("the system file picker while the bot clicks", () => {
  it("is held back for the click only, and a page that asked is reported", async () => {
    const f = await page();
    const release = await f.guard.holdPicker("t1");
    expect(f.picker()).toEqual([true]);
    f.ask();
    expect(await release()).toBe(true);
    expect(f.picker()).toEqual([true, false]);
  });
  it("is the owner's again when the page refuses to end it: the session is let go", async () => {
    const f = await page({ failOff: true });
    expect(await (await f.guard.holdPicker("t1"))()).toBe(false);
    expect(f.sent.at(-1)).toMatchObject({ method: "Target.detachFromTarget", params: { sessionId: "s1" } });
  });
  it("is ended when it could not be held back on every part of the page", async () => {
    const f = await page({ failOn: true });
    await expect(f.guard.holdPicker("t1")).rejects.toThrow();
    expect(f.picker()).toEqual([true, false]);
  });
});

it("the owner's browser through the extension says that it cannot attach files, and what to do", async () => {
  const executor = new BrowserExtensionExecutor({} as ConstructorParameters<typeof BrowserExtensionExecutor>[0]);
  await expect(executor.call("agent_browser_upload", { files: ["/a/one.pdf"], site: "shop.example" })).rejects.toThrow(EXTENSION_NO_UPLOAD_TEXT);
});
