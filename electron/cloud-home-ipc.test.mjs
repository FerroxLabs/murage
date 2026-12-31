// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// B3 WP4: the cloud-home:* handlers, behind a fake gate and a fake client.
import { describe, expect, it, vi } from "vitest";

import { CloudHomeError } from "./cloud-home-client.mjs";
import { friendlyCloudHomeError, registerCloudHomeIpc } from "./cloud-home-ipc.mjs";

function setup({ token = "cp-secret-token", paired = [{ homeId: "home-1", origin: "https://h.example" }], showConnect, copied = "murage://door?h=home-1&o=x#t=SECRET.TICKET" } = {}) {
  const handlers = new Map();
  const gate = { handle: (channel, fn) => handlers.set(channel, fn) };
  const client = {
    pairedHomes: vi.fn(async () => paired),
    listHomes: vi.fn(async () => [{ id: "home-1", name: "Cloud home", status: "ready", publicOrigin: "https://h.example" }, { id: "home-2", name: "Spare", status: "creating", publicOrigin: null }, { id: "bad id!", name: "x", status: "x", publicOrigin: null }]),
    startConnect: vi.fn(async () => ({ pending: true, startedAt: 1700000000000 })),
    cancelConnect: vi.fn(async () => ({ pending: false })),
    connectStatus: vi.fn(async () => ({ pending: true, startedAt: 1700000000000, attempted: false, paired: false, lastResult: null, disconnected: false, open: true })),
    pasteDoorLink: vi.fn(async () => ({ homeId: "home-1", deviceId: "dev-secret", publicOrigin: "https://h.example", generation: 1 })),
    disconnect: vi.fn(async () => ({ disconnected: true })),
    deactivate: vi.fn(),
    resume: vi.fn(async () => ({ ok: false, disconnected: true, code: "disconnected", message: "This computer was disconnected from your Cloud home. Connect it again." })),
    activate: vi.fn(async () => {}),
    status: vi.fn(async () => ({ ok: true })),
    fetch: vi.fn(async () => new Response(JSON.stringify({ bots: [{ id: "bot-atlas", name: "Atlas", persona: "secret persona", messages: [{ text: "hi" }] }, { id: "../x", name: "bad" }, { id: "bot-2", name: "" }] }), { status: 200 })),
  };
  const cloudHome = { client, open: vi.fn(), close: vi.fn(), senderHomeId: vi.fn(() => "home-1") };
  const clipboard = { readText: vi.fn(() => copied) };
  registerCloudHomeIpc(gate, { cloudHome, getCpToken: () => token, cpEnvironment: "staging", showConnect, clipboard });
  const call = (channel, ...args) => handlers.get(channel)({ sender: "e" }, ...args);
  return { handlers, client, cloudHome, call, clipboard };
}

describe("registerCloudHomeIpc", () => {
  it("registers exactly the supported channels; the emailed-code channels are gone", () => {
    const channels = [...setup().handlers.keys()].sort();
    expect(channels).toEqual(["cloud-home:connect-cancel", "cloud-home:connect-paste", "cloud-home:connect-start", "cloud-home:connect-status", "cloud-home:disconnect", "cloud-home:disconnect-this", "cloud-home:join-waitlist", "cloud-home:list-bots", "cloud-home:list-engines", "cloud-home:list-homes", "cloud-home:open", "cloud-home:open-engine-sign-in", "cloud-home:reachable", "cloud-home:request-sign-in", "cloud-home:state"]);
    expect(channels).not.toContain("cloud-home:start-pairing");
    expect(channels).not.toContain("cloud-home:pair");
  });

  it("state: enabled, signed-in or not, what is paired; no token, key or device id", async () => {
    const t = setup();
    const state = await t.call("cloud-home:state");
    expect(state).toEqual({ enabled: true, cpSignedIn: true, paired: [{ homeId: "home-1", origin: "https://h.example" }] });
    expect(JSON.stringify(state)).not.toMatch(/secret|dev-/);
    expect((await setup({ token: null }).call("cloud-home:state")).cpSignedIn).toBe(false);
    await expect(t.call("cloud-home:state", "extra")).rejects.toThrow("Invalid request.");
  });

  it("list-bots: a paired home's bots, id and name only, no transcript asked for; bad ids dropped", async () => {
    const t = setup();
    const bots = await t.call("cloud-home:list-bots", "home-1");
    expect(bots).toEqual([{ id: "bot-atlas", name: "Atlas" }, { id: "bot-2", name: "bot-2" }]);
    expect(t.client.fetch).toHaveBeenCalledWith("home-1", "/api/bots?messages=0");
    await expect(t.call("cloud-home:list-bots", "../x")).rejects.toThrow("Invalid request.");
    t.client.fetch.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    await expect(t.call("cloud-home:list-bots", "home-1")).rejects.toThrow("Something went wrong. Try again.");
  });

  it("list-homes: the owner's homes with paired / reachable flags; needs the Murage sign-in; bad ids dropped", async () => {
    const t = setup();
    const homes = await t.call("cloud-home:list-homes");
    expect(homes).toEqual([
      { id: "home-1", name: "Cloud home", status: "ready", reachable: true, paired: true },
      { id: "home-2", name: "Spare", status: "creating", reachable: false, paired: false },
    ]);
    expect(t.client.listHomes).toHaveBeenCalledWith({ cpToken: "cp-secret-token", cpEnvironment: "staging" });
    await expect(setup({ token: "" }).call("cloud-home:list-homes")).rejects.toThrow(/Sign in to your Murage account/);
  });

  it("connect-start takes no argument or exactly buy/cloud, connect-cancel its attempt id, and they return nothing secret", async () => {
    const t = setup();
    expect(await t.call("cloud-home:connect-start")).toEqual({ pending: true, startedAt: 1700000000000 });
    expect(t.client.startConnect).toHaveBeenCalledWith({ cpEnvironment: "staging" });
    await expect(t.call("cloud-home:connect-start", "extra")).rejects.toThrow("Invalid request.");
    // BUYCONNECT step 1: exactly "buy" or "cloud" starts the Connect that waits for the purchase; nothing else, never two.
    await t.call("cloud-home:connect-start", "buy");
    expect(t.client.startConnect).toHaveBeenLastCalledWith({ cpEnvironment: "staging", via: "buy" });
    await t.call("cloud-home:connect-start", "cloud");
    expect(t.client.startConnect).toHaveBeenLastCalledWith({ cpEnvironment: "staging", via: "cloud" });
    await expect(t.call("cloud-home:connect-start", "buy", "cloud")).rejects.toThrow("Invalid request.");
    await expect(t.call("cloud-home:connect-start", { via: "buy" })).rejects.toThrow("Invalid request.");
    // door2s I9 (changed by intent): Cancel names its attempt; none is refused
    await expect(t.call("cloud-home:connect-cancel")).rejects.toThrow("Invalid request.");
    expect(await t.call("cloud-home:connect-cancel", "a".repeat(64))).toEqual({ pending: false });
    await expect(t.call("cloud-home:connect-cancel", 1)).rejects.toThrow("Invalid request.");
    expect(await t.call("cloud-home:connect-status")).toMatchObject({ pending: true, paired: false, open: true });
    expect(t.client.connectStatus).toHaveBeenCalledWith({ cpEnvironment: "staging" }); // `open` is answered for the environment main selected
    await expect(t.call("cloud-home:connect-status", "x")).rejects.toThrow("Invalid request.");
  });

  it("connect-paste takes no arguments and returns no text", async () => {
    const t = setup();
    for (const bad of [["murage://door?h=home-1&o=x#t=A.B"], [1], ["a", "b"], [undefined]]) {
      await expect(t.call("cloud-home:connect-paste", ...bad)).rejects.toThrow("Invalid request.");
    }
    expect(t.clipboard.readText).not.toHaveBeenCalled();
    expect(t.client.pasteDoorLink).not.toHaveBeenCalled();
    const done = await t.call("cloud-home:connect-paste");
    expect(done).toEqual({ homeId: "home-1" });
    expect(t.clipboard.readText).toHaveBeenCalledTimes(1);
    expect(t.client.pasteDoorLink).toHaveBeenCalledWith("murage://door?h=home-1&o=x#t=SECRET.TICKET"); // main read it, main used it
    expect(JSON.stringify(done)).not.toMatch(/dev-secret|SECRET|TICKET|murage:/);
    t.client.pasteDoorLink.mockResolvedValueOnce({ ignored: true });
    await expect(t.call("cloud-home:connect-paste")).rejects.toThrow("Press Connect first, then use the copied link.");
    t.client.pasteDoorLink.mockRejectedValueOnce(new CloudHomeError("expired", "This link has expired. Press Connect again."));
    const refused = await t.call("cloud-home:connect-paste").then(() => null, (error) => error);
    expect(refused.message).toBe("This link has expired. Press Connect again.");
    expect(refused.message).not.toMatch(/SECRET|TICKET/);
    // Whatever the clipboard holds, the error never echoes it.
    const junk = setup({ copied: "SECRET.TICKET not a link" });
    junk.client.pasteDoorLink.mockRejectedValueOnce(new CloudHomeError("bad-link", "That is not a Murage connect link."));
    await expect(junk.call("cloud-home:connect-paste")).rejects.toThrow(/^That is not a Murage connect link\.$/);
    // No clipboard injected: an empty paste, refused by the client as not a link.
    const handlers = new Map();
    registerCloudHomeIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, { cloudHome: { client: t.client, open: vi.fn(), senderHomeId: () => null }, getCpToken: () => "x", active: () => true });
    t.client.pasteDoorLink.mockClear();
    await handlers.get("cloud-home:connect-paste")({ sender: "e" }).catch(() => {});
    expect(t.client.pasteDoorLink).toHaveBeenCalledWith("");
  });

  it("state while Cloud is not live is a quiet unavailable answer, never a thrown error; work channels still refuse", async () => {
    // meetgreet 1.0.19: the not-live gate threw "Cloud isn't available yet." from cloud-home:state on every Home render, so
    // Electron logged "Error occurred in handler" again and again. The renderer reads any non-enabled state as off.
    const handlers = new Map();
    const client = { pairedHomes: vi.fn(async () => [{ homeId: "home-1", origin: "https://h.example" }]), listHomes: vi.fn(async () => []) };
    registerCloudHomeIpc({ handle: (channel, fn) => handlers.set(channel, fn) }, { cloudHome: { client, open: vi.fn(), senderHomeId: () => null }, getCpToken: () => "cp-secret-token", active: () => false });
    await expect(handlers.get("cloud-home:state")({ sender: "e" })).resolves.toEqual({ enabled: false });
    expect(client.pairedHomes).not.toHaveBeenCalled();
    await expect(handlers.get("cloud-home:state")({ sender: "e" }, "extra")).rejects.toThrow("Invalid request.");
    expect(() => handlers.get("cloud-home:list-homes")({ sender: "e" })).toThrow("Cloud isn't available yet.");
    expect(client.listHomes).not.toHaveBeenCalled();
  });

  it("disconnect validates the home id, revokes and forgets through the client, and closes that home's window", async () => {
    const t = setup();
    await expect(t.call("cloud-home:disconnect", "../x", "dev-1")).rejects.toThrow("Invalid request.");
    await expect(t.call("cloud-home:disconnect")).rejects.toThrow("Invalid request.");
    // door2s I9 (changed by intent): the card names the device it showed
    await expect(t.call("cloud-home:disconnect", "home-1")).rejects.toThrow("Invalid request.");
    expect(await t.call("cloud-home:disconnect", "home-1", "dev-1")).toEqual({ disconnected: true });
    expect(t.client.disconnect).toHaveBeenCalledWith("home-1", "dev-1");
    expect(t.client.deactivate).toHaveBeenCalledWith("home-1");
    expect(t.cloudHome.close).toHaveBeenCalledWith("home-1");
  });

  it("open: verifies the pin first (activate), then opens the window", async () => {
    const t = setup();
    const order = [];
    t.client.activate.mockImplementation(async () => { order.push("activate"); });
    t.cloudHome.open.mockImplementation(() => { order.push("open"); });
    expect(await t.call("cloud-home:open", "home-1")).toEqual({ opened: true });
    expect(order).toEqual(["activate", "open"]);
    t.client.activate.mockRejectedValueOnce(new CloudHomeError("pin-mismatch", "This isn't the Cloud home you paired with. Pair it again."));
    await expect(t.call("cloud-home:open", "home-1")).rejects.toThrow("This isn't the Cloud home you paired with. Pair it again.");
    expect(t.cloudHome.open).toHaveBeenCalledTimes(1); // a refused pin never opens a window
  });

  it("open: only a caller handling reconnect grace receives a retryable activation result", async () => {
    const t = setup();
    t.client.activate.mockRejectedValue(new CloudHomeError("unreachable", "Your Cloud home isn't reachable"));
    await expect(t.call("cloud-home:open", "home-1")).rejects.toThrow("Your Cloud home isn't reachable");
    expect(await t.call("cloud-home:open", "home-1", true)).toEqual({ opened: false });
    expect(t.cloudHome.open).not.toHaveBeenCalled();
    await expect(t.call("cloud-home:open", "home-1", false)).rejects.toThrow("Invalid request.");
  });

  it("F2 open: an idle computer (a cold start too) goes through resume(): the emailed-code step opens, never 'pair it again'", async () => {
    const t = setup();
    const idle = Object.assign(new CloudHomeError("needs-repair", "Your Cloud home no longer knows this computer. Pair it again.", 403), { reason: "idle" });
    t.client.activate.mockRejectedValueOnce(idle);
    t.client.resume.mockResolvedValueOnce({ ok: false, code: "idle", message: "Enter the code we email you on the page that opened." });
    await expect(t.call("cloud-home:open", "home-1")).rejects.toThrow("Enter the code we email you on the page that opened.");
    expect(t.client.resume).toHaveBeenCalledTimes(1); expect(t.client.resume).toHaveBeenCalledWith("home-1", { openPage: true }); // door2s D1: the Open button
    expect(t.cloudHome.open).not.toHaveBeenCalled();
    // Any other refusal is not resumed: no friction on a routine open.
    t.client.activate.mockRejectedValueOnce(new CloudHomeError("needs-repair", "Your Cloud home no longer knows this computer. Pair it again.", 403));
    await expect(t.call("cloud-home:open", "home-1")).rejects.toThrow("Pair it again.");
    expect(t.client.resume).toHaveBeenCalledTimes(1);
    expect(await t.call("cloud-home:open", "home-1")).toEqual({ opened: true });
    expect(t.client.resume).toHaveBeenCalledTimes(1);
  });

  it("FOLLOW 8 open: a resume that answers disconnected goes back to Connect, as reachable does", async () => {
    const showConnect = vi.fn();
    const t = setup({ showConnect });
    const idle = Object.assign(new CloudHomeError("needs-repair", "Your Cloud home no longer knows this computer. Pair it again.", 403), { reason: "idle" });
    t.client.activate.mockRejectedValueOnce(idle);
    await expect(t.call("cloud-home:open", "home-1")).rejects.toThrow("This computer was disconnected from your Cloud home. Connect it again.");
    expect(showConnect).toHaveBeenCalledTimes(1); expect(showConnect).toHaveBeenCalledWith("home-1");
    expect(t.cloudHome.open).not.toHaveBeenCalled();
  });

  it("reachable: a home that no longer knows this computer is resumed once; a revoked computer is forgotten and its window closed", async () => {
    const t = setup();
    t.client.status.mockResolvedValueOnce({ ok: false, code: "needs-repair", message: "Your Cloud home no longer knows this computer. Pair it again." });
    expect(await t.call("cloud-home:reachable")).toEqual({ ok: false, code: "disconnected", message: "This computer was disconnected from your Cloud home. Connect it again." });
    expect(t.client.resume).toHaveBeenCalledWith("home-1");
    expect(t.cloudHome.close).toHaveBeenCalledWith("home-1");
  });

  it("reachable: a revoked computer goes back to the Connect panel through main's showConnect", async () => {
    const showConnect = vi.fn();
    const t = setup({ showConnect });
    t.client.status.mockResolvedValueOnce({ ok: false, code: "needs-repair", message: "x" });
    expect((await t.call("cloud-home:reachable")).code).toBe("disconnected");
    expect(showConnect).toHaveBeenCalledWith("home-1");
    // a passing failure is not a refusal: nothing is closed and no Connect panel shows
    t.client.status.mockResolvedValueOnce({ ok: false, code: "unreachable", message: "Your Cloud home isn't reachable" });
    expect((await t.call("cloud-home:reachable")).code).toBe("unreachable");
    expect(showConnect).toHaveBeenCalledTimes(1);
  });

  it("disconnect-this: the Cloud window's Settings disconnects the SENDER's home only, then shows the Connect panel", async () => {
    vi.useFakeTimers();
    try {
      const showConnect = vi.fn();
      const t = setup({ showConnect });
      await expect(t.call("cloud-home:disconnect-this", "home-2")).rejects.toThrow("Invalid request.");
      expect(t.client.disconnect).not.toHaveBeenCalled();
      expect(await t.call("cloud-home:disconnect-this")).toEqual({ disconnected: true });
      expect(t.client.disconnect).toHaveBeenCalledWith("home-1");
      expect(t.client.deactivate).toHaveBeenCalledWith("home-1");
      expect(showConnect).not.toHaveBeenCalled(); // the answer reaches the window before it closes
      vi.runAllTimers();
      expect(showConnect).toHaveBeenCalledWith("home-1");
      // a sender that is not a Cloud window is refused before anything is revoked
      t.cloudHome.senderHomeId.mockReturnValueOnce(null);
      await expect(t.call("cloud-home:disconnect-this")).rejects.toThrow("Something went wrong. Try again.");
      expect(t.client.disconnect).toHaveBeenCalledTimes(1);
      // a refused revoke keeps the window and says so in plain words
      t.client.disconnect.mockRejectedValueOnce(new CloudHomeError("disconnect-failed", "Could not disconnect this computer. Try again."));
      await expect(t.call("cloud-home:disconnect-this")).rejects.toThrow("Could not disconnect this computer. Try again.");
      vi.runAllTimers();
      expect(showConnect).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("reachable: answers for the SENDER's home only, takes no argument", async () => {
    const t = setup();
    expect(await t.call("cloud-home:reachable")).toEqual({ ok: true });
    expect(t.client.status).toHaveBeenCalledWith("home-1");
    await expect(t.call("cloud-home:reachable", "home-2")).rejects.toThrow("Invalid request.");
    t.client.status.mockResolvedValueOnce({ ok: false, code: "unreachable", message: "Your Cloud home isn't reachable" });
    expect(await t.call("cloud-home:reachable")).toEqual({ ok: false, code: "unreachable", message: "Your Cloud home isn't reachable" });
    t.cloudHome.senderHomeId.mockReturnValueOnce(null);
    await expect(t.call("cloud-home:reachable")).rejects.toThrow("Something went wrong. Try again.");
  });

  it("an unexpected error never leaks its text; a CloudHomeError shows its plain copy", async () => {
    const t = setup();
    t.client.startConnect.mockRejectedValueOnce(new Error("ECONNRESET 10.0.0.5 token=abc"));
    await expect(t.call("cloud-home:connect-start")).rejects.toThrow("Something went wrong. Try again.");
    // clouddiskdesk P4: a home that does not answer gets the one pointer to My Cloud; an answered refusal keeps its plain copy.
    expect(friendlyCloudHomeError(new CloudHomeError("unreachable", "Your Cloud home isn't reachable"))).toBe("Your Cloud home isn't reachable. If it stays this way, My Cloud on the Murage site shows what is going on.");
    expect(friendlyCloudHomeError(new CloudHomeError("pin-mismatch", "This isn't the Cloud home you paired with. Pair it again."))).toBe("This isn't the Cloud home you paired with. Pair it again.");
    expect(friendlyCloudHomeError(new Error("boom"))).toBe("Something went wrong. Try again.");
  });
});

describe("public Cloud waitlist", () => {
  const page = "https://murage.ai/cloud";
  const chunk = "/_next/static/chunks/form.js";
  const reference = "a".repeat(42);
  const ask = "Email me when my Murage Cloud place is ready, and when Team and Business plans open";
  const note = "One short email now to confirm, then only those. No launch date until there is a real one.";
  const html = `<script src="${chunk}"></script><section id="waitlist"><label>${ask}</label><p>${note}</p></section>`;
  const script = `(0,r.createServerReference)("${reference}",r.callServer,void 0,r.findSourceMapURL,"joinCloudWaitlist")`;
  const reply = (status) => `0:{"a":"$@1","f":""}\n1:{"data":{"status":"${status}"}}\n`;
  const email = "reader@example.com";

  async function submit({ form = html, js = script, result = reply("joined"), status = 200, args = [email] } = {}) {
    const request = vi.fn(async (url, init) => {
      if (init.method === "POST") return new Response(result, { status, headers: { "content-type": "text/x-component" } });
      if (url === page) return new Response(form);
      if (url === "https://murage.ai" + chunk) return new Response(js);
      throw new Error("unexpected destination");
    });
    vi.stubGlobal("fetch", request);
    try {
      const handler = setup({ paired: [] }).handlers.get("cloud-home:join-waitlist");
      const outcome = await handler?.({}, ...args);
      return { outcome, calls: request.mock.calls };
    } finally { vi.unstubAllGlobals(); }
  }

  it("submits only the public form to the fixed destination without credentials or redirects", async () => {
    const { outcome, calls } = await submit();
    expect(outcome).toBe("joined");
    expect(calls.map(([url, init]) => [url, init.credentials, init.redirect, init.body])).toEqual([
      [page, "omit", "error", undefined],
      ["https://murage.ai" + chunk, "omit", "error", undefined],
      [page, "omit", "error", JSON.stringify([{ email, source: "cloud" }])],
    ]);
    expect(new Headers(calls[2][1].headers).get("next-action")).toBe(reference);
    expect(new Headers(calls[2][1].headers).has("authorization")).toBe(false);
  });

  it("rejects extra fields, invalid addresses and changed consent before disclosure", async () => {
    for (const args of [[email, "extra"], ["a@b"], ["a".repeat(250) + "@example.com"], [{}]]) {
      expect(await submit({ args })).toEqual({ outcome: "invalid", calls: [] });
    }
    for (const change of [{ form: html.replace(ask, "News") }, { form: html.replace(note, "Other") },
      { form: html.replace(chunk, "https://other.example" + chunk) }, { js: script.replace("joinCloudWaitlist", "other") }]) {
      const { outcome, calls } = await submit(change);
      expect(outcome).toBe("error");
      expect(calls.every(([url, init]) => url.startsWith("https://murage.ai/") && !init.body)).toBe(true);
    }
  });

  it("only the action result counts, never another row, a failure status, or a malformed response", async () => {
    expect((await submit({ result: reply("rate-limited") })).outcome).toBe("rate-limited");
    for (const change of [{ status: 500 }, { result: "joined" }, { result: reply("ok") },
      { result: reply("joined").replace("$@1", "$@2") }, { result: reply("joined").replace("data", "other") }]) {
      expect((await submit(change)).outcome).toBe("error");
    }
  });
});
