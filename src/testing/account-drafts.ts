// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Profiler, act, createElement as h } from "react";
import { vi } from "vitest";
import type { Action, AppState, Bot, Group } from "../state/store";
import { TERMS_VERSION } from "../../shared/terms";
import { mount } from "./dom-harness";

export const A = crypto.randomUUID(), B = crypto.randomUUID();
const bot = { id: "blue", name: "Blue", threadId: "main", modelSelection: { instanceId: "engine" }, messages: [] } as unknown as Bot;
const group = { id: "green", name: "Green", threadId: "other", memberIds: [bot.id], messages: [] } as unknown as Group;
const question = { id: "question", kind: "options", role: "bot", card: { intake: { step: "open", asked: 1 } } };
export const id = "bot:blue:main", room = "group:green:other";
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export async function flush(ms = 0) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

class Stream {
  static latest: Stream;
  onopen?: () => void;
  onerror?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  seq = 0;
  constructor() { Stream.latest = this; }
  close() {}
  send(frame: object) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: "seq:" + ++this.seq }); }
}

export function browser() {
  const config = (subject: string) => ({
    surface: device.surface, composio: {}, profile: { name: "Fixture", email: device.email, subject },
  });
  const posts: { sendId: string; text: string; threadId?: string }[] = [];
  const intake: string[] = [];
  const lookups: string[] = [];
  /** Per message POST, in order: the autoRetry value it carried, null for a press. */
  const retries: (string | null)[] = [];
  let tail = Promise.resolve<unknown>(undefined);
  const locks = {
    request<T>(_name: string, run: () => T | Promise<T>) {
      const task = tail.then(run);
      tail = task.catch(() => undefined);
      return task;
    },
  };
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });

  let nextConfig: Promise<ReturnType<typeof config>>;
  const registrations = vi.spyOn(window, "addEventListener");
  const signedOut = vi.fn(async () => {});
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: signedOut });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/api/desktop-secret")) return new Response(null, { status: 404 });
    // H211 (b2) S5: the owner's Forget stamp; an automatic attempt goes only on the value its press held (store.tsx readForgetStamp)
    if (path.endsWith("/api/forget-stamp")) return Response.json({ stamp: device.forgetStamp });
    if (path.endsWith("/api/config")) {
      if (device.surfaceWait && init?.redirect === "error" && init.cache !== "no-store") {
        await device.surfaceWait;
      }
      return Response.json(await nextConfig);
    }
    if (path.includes("/api/sends/")) lookups.push(path);
    if (path.includes("/api/files?")) return device.upload();
    if (path.endsWith("/api/starter-profiles")) {
      const action = JSON.parse(String(init?.body)).action;
      if (action === "catalog") return Response.json({ profiles: [{ id: "starter-personal-home", name: "Home", agents: [], outcomes: [], routines: [] }] });
      if (action === "preview") return Response.json({ summary: { name: "Home" }, scan: { findings: [] }, missingDependencies: [] });
      return Response.json({ bots: [bot] });
    }
    if (path.endsWith("/intake") && init?.method === "POST") {
      intake.push(JSON.parse(String(init.body)).text);
      return device.answer();
    }
    if (path.endsWith("/api/routines/daily") && init?.method === "PATCH") return device.save();
    if (path.endsWith("/tasks/main") && init?.method === "PATCH") return device.save();
    const task = /^\/api\/bots\/blue\/tasks(?:\/([^?]+))?(?:\?|$)/.exec(path);
    if (task && device.conversation && init?.method === "POST") return device.conversation(task[1]);
    if (path.endsWith("/engine-commands")) return Response.json({
      status: "ready", commands: ["run", "inspect"].map((label, index) => ({ label, handle: "c." + "a".repeat(16) + "." + index, takesArguments: label === "run" })),
    });
    if (path.endsWith("/api/instances")) return Response.json({ instances: [] });
    if (path.endsWith("/api/routines")) return Response.json({ routines: device.routine ? [{ id: "daily", name: "Daily", botId: bot.id, threadId: bot.threadId, permissionMode: "full" }] : [], runs: [] });
    if (path.endsWith("/api/webhooks")) return Response.json({ webhooks: [] });
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: [device.currentBot ?? (device.automatic ? { ...bot, autoApprove: true, fullAccess: true } : bot)], groups: [group], pendingSends: device.pendingSends });
    if (path.endsWith("/session")) return device.revoked ? new Response(null, { status: 401 }) : Response.json({ device: { name: "Fixture" } });
    if (path.endsWith("/api/terms")) return Response.json({ accepted: true, version: TERMS_VERSION });
    if (path.endsWith("/session/device") && init?.method === "DELETE") {
      device.deletes++;
      return new Response(null, { status: 204 });
    }
    if (init?.method === "DELETE" && path.startsWith("/api/bots/")) return Response.json({ ok: true });
    // An automatic attempt carries ?autoRetry=<the stamp it went on> (store.tsx apiCore); the body is the press's own.
    const [route = "", query] = path.split("?");
    if (route.endsWith("/messages") && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      retries.push(new URLSearchParams(query).get("autoRetry"));
      return device.post();
    }
    return Response.json({});
  });

  const device = {
    automatic: false, routine: false,
    currentBot: undefined as Bot | undefined,
    conversation: undefined as ((threadId?: string) => Promise<Response>) | undefined,
    pendingSends: undefined as Record<string, object[]> | undefined,
    /** Another window signed this device out: the door answers 401 from now on. */
    revoked: false,
    /** The page behind the terms gate, as the app mounts it. */
    gated: false,
    posts, retries, intake, lookups, deletes: 0, signedOut, surface: "remote", email: "",
    /** The value GET /api/forget-stamp answers; a test sets a new one to stand for a Forget. */
    forgetStamp: "fixture-forget-stamp-1" as string | null,
    surfaceWait: undefined as Promise<void> | undefined,
    upload: vi.fn(async () => Response.json({ name: "note.zip", bytes: 1, path: "/data/attachments/note.zip" })),
    dispose() {
      for (const [type, listener, options] of registrations.mock.calls) window.removeEventListener(type, listener, options);
    },
    holdLock() {
      const gate = deferred<void>();
      tail = tail.then(() => gate.promise);
      return gate.resolve;
    },
    answer: () => Promise.resolve(Response.json({})),
    save: () => Promise.resolve(Response.json({})),
    post: () => new Promise<Response>(() => {}),
    // A fresh module graph per tab, with jsdom's origin storage shared across them.
    async open(subject?: string, kind: "bot" | "group" = "bot", layout: "compact" | "full" | "starter" = "compact") {
      const start = registrations.mock.calls.length;
      vi.resetModules();
      const [{ StoreProvider, useStore, useStreaming }, { Composer }, { RemoteSignOut }, drafts, native, { StarterProfiles }, { TermsGate }] = await Promise.all([
        import("../state/store"), import("../components/Composer"), import("../components/RemoteSignOut"),
        import("../lib/drafts"), import("../lib/native-shell"), layout === "starter" ? import("../components/StarterProfiles") : { StarterProfiles: () => null },
        device.gated ? import("../components/TermsGate") : { TermsGate: undefined },
      ]);
      await native.nativeHello();
      const pending = deferred<ReturnType<typeof config>>();
      nextConfig = subject ? Promise.resolve(config(subject)) : pending.promise;
      let dispatch!: (action: Action) => void;
      const target = device.automatic ? { ...bot, autoApprove: true, fullAccess: true } : device.surface === "desktop" ? { ...bot, messages: [question], activeLeafId: question.id } as unknown as Bot : bot;
      const conversation = kind === "group" ? { group, members: [bot] } : { bot: target };
      let messages: string[] = [];
      let owner: string | undefined;
      const commits: { owner?: string; text: string; visible: string; locked: boolean }[] = [];
      let root: HTMLElement | null = null;
      const record = () => {
        const input = root?.querySelector("textarea");
        if (input) commits.push({ owner, text: input.value, visible: root?.textContent ?? "", locked: input.disabled || input.readOnly });
      };
      const logicalId = kind === "group" ? room : id;
      function Page() {
        const store = useStore();
        dispatch = store.dispatch;
        messages = store.state.bots.find(b => b.id === bot.id)?.messages.flatMap(m => m.kind === "text" && m.text ? [m.text] : []) ?? [];
        owner = (store.state.config?.profile as { subject?: string } | undefined)?.subject;
        const reply = drafts.useReplyDraft(kind === "group" ? "other" : "main", logicalId, [] as { id: string; text: string }[]);
        return h("main", { ref: (node: HTMLElement | null) => { root = node; } },
          h(RemoteSignOut), h("section", null, messages.join(" ")),
          layout === "starter" && h<{ initialProfileId: string }>(StarterProfiles, { initialProfileId: "starter-personal-home" }),
          h("button", { onClick: () => reply.selectReply({ id: "target", text: "picked reply" }) }, "Reply"),
          h("output", null, reply.replyTo?.text),
          device.conversation && h("button", { onClick: () => dispatch({ type: "newTask", botId: bot.id }) }, "New chat"),
          device.conversation && h("button", { onClick: () => dispatch({ type: "switchTask", botId: bot.id, threadId: "main" }) }, "Previous chat"),
          h(Composer, { ...conversation, ...(device.conversation ? { bot: store.state.bots.find(b => b.id === bot.id) } : {}), compact: layout === "full" ? undefined : { placeholder: "Message", sendLabel: "Send" } }));
      }
      // Beside the gate, as the app has it too: what the store itself still holds.
      let held: { state: AppState; stream: unknown };
      const Held = () => { held = { state: useStore().state, stream: useStreaming() }; return null; };
      const view = mount(h(Profiler, { id: "draft", onRender: record }, h(StoreProvider, null, TermsGate ? h(TermsGate, null, h(Page)) : h(Page), h(Held))));
      await act(async () => {
        // The bot composer always mounts this lazy card, including in the compact layout.
        if (kind === "bot") await import("../components/SpendPauseCard");
        await vi.advanceTimersByTimeAsync(0);
      });
      let events = Stream.latest;
      await act(async () => {
        events.onopen?.();
        events.send({ kind: "hello", resumed: false, cursor: "seq:1" });
      });
      await flush(100);
      const listeners = registrations.mock.calls.slice(start);
      function deliver(event: Event) {
        for (const [type, listener] of listeners) {
          if (type !== event.type) continue;
          if (typeof listener === "function") listener.call(window, event);
          else listener.handleEvent(event);
        }
      }
      function checkSubject(expected?: string) {
        if (owner !== expected) throw new Error("Profile change did not reach the store");
      }
      checkSubject(subject);
      const field = () => view.container.querySelector("textarea")!;
      const click = async (label: string) => {
        const button = [...view.container.querySelectorAll("button")].find(node => node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
        if (!button) throw new Error("Missing button " + label);
        await act(async () => button.click());
        await flush(100);
      };
      return {
        drafts, dispatch, click, commits, subject: () => owner, field, root: view.container, close: view.unmount,
        visible: () => view.container.textContent ?? "",
        locked: () => field().disabled || field().readOnly,
        current: () => drafts.readComposerDraft(logicalId),
        async paste(text: string) {
          const event = new Event("paste", { bubbles: true, cancelable: true });
          Object.defineProperty(event, "clipboardData", { value: { getData: () => text, files: [], items: [], types: ["text/plain"] } });
          await act(async () => { field().dispatchEvent(event); });
          if (!event.defaultPrevented && !this.locked()) {
            const input = field();
            await this.type(input.value.slice(0, input.selectionStart) + text + input.value.slice(input.selectionEnd));
          }
          await flush(100);
        },
        async upload() {
          const input = view.container.querySelector('input[type="file"]')!;
          const file = new File(["a"], "note.zip", { type: "application/zip" });
          Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(1) });
          Object.defineProperty(input, "files", { configurable: true, value: [file] });
          await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
          await flush(100);
        },
        async acknowledge(sendId: string) {
          await act(async () => events.send({ kind: "message", threadId: "main",
            message: { id: "received", kind: "text", role: "user", text: "original", sendId },
          }));
          await flush(150);
        },
        async queue(pending: object[], threadId = "main") {
          await act(async () => events.send({ kind: "sends", threadId, pending }));
          await flush(150);
        },
        async refused(sendId: string, text: string) {
          await act(async () => events.send({ kind: "sends", threadId: "main", pending: [
            { queueId: "refused", state: "refused", sendId, text },
          ] }));
          await flush(150);
        },
        async reconnect() {
          // Each simulated tab reconnects with its own session, even after another tab opened.
          if (owner !== undefined) nextConfig = Promise.resolve(config(owner));
          const seq = events.seq;
          await act(async () => deliver(new Event("online")));
          await flush(50);
          if (events === Stream.latest || !Stream.latest.onmessage) throw new Error("Missing reconnect stream");
          events = Stream.latest;
          events.seq = seq;
          await act(async () => {
            events.onopen?.();
            events.send({ kind: "hello", resumed: false, cursor: "seq:" + (seq + 1) });
          });
          await flush(100);
        },
        text: () => field().value,
        messages: () => messages,
        /** The store's own copy, whether or not the page is still mounted. */
        held: () => held,
        async say(text: string, threadId = "main") {
          await act(async () => {
            events.send({ kind: "message", threadId, message: { id: "said-" + events.seq, at: 2, kind: "text", role: "bot", text } });
            events.send({ kind: "runtime", event: { type: "content.delta", threadId, turnId: "t", streamKind: "assistant_text", delta: text + " live" } });
          });
          await flush(100);
        },
        /** Any frame of the server's event stream. */
        async frame(payload: object) { await act(async () => { events.send(payload); }); await flush(100); },
        /** Another window signed this device out, and this one's connection ends. */
        async revoke() { device.revoked = true; await act(async () => { events.onerror?.(); }); await flush(100); },
        rows: () => [...view.container.querySelectorAll("[data-queued-row]")].map(row => row.textContent),
        async storageChanges(before: Record<string, string>) {
          await act(async () => {
            for (const key of new Set([...Object.keys(before), ...Object.keys(localStorage)])) {
              const oldValue = before[key] ?? null, newValue = localStorage.getItem(key);
              if (oldValue === newValue) continue;
              const event = new StorageEvent("storage", { key, oldValue, newValue, storageArea: localStorage });
              deliver(event);
            }
          });
          await flush(100);
        },
        async type(value: string, wait = 100) {
          if (this.locked()) return;
          await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), value);
            field().dispatchEvent(new Event("input", { bubbles: true }));
          });
          await flush(wait);
        },
        async identify(subject: string) {
          pending.resolve(config(subject));
          await flush(100);
          checkSubject(subject);
        },
        async switchTo(subject: string) {
          nextConfig = Promise.resolve(config(subject));
          await act(async () => events.send({ kind: "config", ...config(subject) }));
          await flush(100);
          checkSubject(subject);
        },
        async signOut() {
          await click("Sign out this device");
          const warning = view.container.textContent;
          await click("Sign out");
          if (device.deletes !== 1 || signedOut.mock.calls.length !== 1) throw new Error("Device sign-out did not complete");
          return warning;
        },
      };
    },
  };
  return device;
}
