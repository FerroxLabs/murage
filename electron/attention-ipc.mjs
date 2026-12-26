// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NOTIFY-EVERYWHERE-1019 section 5.3 (S3): the IPC gate for the attention windows (flyout, popover, popup, pill, bubble, dock). It is a
// SEPARATE gate from the owned-main gate (main-ipc-trust.mjs stays byte-for-byte unchanged): a registry of attention window ids -> kind,
// and a call is honoured only from a registered window's TOP frame, at its exact file URL (computed by main, packaged or dev), on a
// channel allowed for that kind. Tokens are honoured only from the window they were minted for: this gate passes the SENDER's window id to
// the action path as context and never reads one from the payload. Pure: Electron objects arrive as plain event shapes.

const TOKEN = /^[0-9a-f]{32}$/;
/** The id of one draft: the panel makes it, the server knows the message by it. */
const DRAFT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KINDS = new Set(["flyout", "popover", "popup", "pill", "bubble", "dock"]);
const COMMON = ["attention-window:items", "attention-window:act", "attention-window:open"];
// Notify v2 item 4: the tray panel kinds ask main to fit their window to the content height (main clamps it).
const PANEL = [...COMMON, "attention-window:send-to-chief", "attention-window:pause-automations", "attention-window:fit-height"];
const FLOAT = ["attention-window:hide-for-an-hour", "attention-window:set-expanded", "attention-window:resize-float"];
const BY_KIND = {
  flyout: PANEL,
  popover: PANEL,
  popup: PANEL,
  // v2 item 6: the expanded pill fits its height to the content too (main takes it only while expanded).
  pill: [...COMMON, "attention-window:fit-height"],
  bubble: [...COMMON, ...FLOAT, "attention-window:send-to-pinned"],
  dock: [...COMMON, ...FLOAT, "attention-window:send-to-float-bot"],
};
export const ATTENTION_CHANNELS = Object.freeze({
  all: Object.freeze([...new Set(Object.values(BY_KIND).flat())]),
  byKind: Object.freeze(Object.fromEntries(Object.entries(BY_KIND).map(([kind, list]) => [kind, Object.freeze([...list])]))),
});

/** Shape checks for one call's arguments. Sends are 1..4000 characters; Reply text is validated again by the action path (cleanReply). */
export function validateAttentionArgs(channel, args) {
  const bad = { ok: false, reason: "args" };
  switch (channel) {
    case "attention-window:items": return args.length === 0 ? { ok: true } : bad;
    case "attention-window:hide-for-an-hour": return args.length === 0 ? { ok: true } : bad;
    case "attention-window:set-expanded": return args.length === 1 && typeof args[0] === "boolean" ? { ok: true } : bad;
    case "attention-window:resize-float":
      return args.length === 1 && Number.isSafeInteger(args[0]) && args[0] >= 1 && args[0] <= 560 ? { ok: true } : bad;
    case "attention-window:send-to-float-bot":
      return args.length === 3 && typeof args[0] === "string" && TOKEN.test(args[0]) &&
        typeof args[1] === "string" && args[1].length >= 1 && args[1].length <= 4000 && typeof args[2] === "string" && DRAFT.test(args[2]) ? { ok: true } : bad;
    case "attention-window:open": return args.length === 1 && typeof args[0] === "string" && TOKEN.test(args[0]) ? { ok: true } : bad;
    case "attention-window:act": {
      const [token, action, text] = args;
      if (typeof token !== "string" || !TOKEN.test(token)) return bad;
      if (action !== "allow" && action !== "deny" && action !== "reply") return bad;
      if (action === "reply") return typeof text === "string" && text.length >= 1 && text.length <= 4000 && args.length === 3 ? { ok: true } : bad;
      return args.length === 2 ? { ok: true } : bad;
    }
    case "attention-window:send-to-chief":
    case "attention-window:send-to-pinned":
      return args.length === 2 && typeof args[0] === "string" && args[0].length >= 1 && args[0].length <= 4000 && typeof args[1] === "string" && DRAFT.test(args[1]) ? { ok: true } : bad;
    case "attention-window:pause-automations": return args.length === 0 ? { ok: true } : bad;
    case "attention-window:fit-height": return args.length === 1 && Number.isFinite(args[0]) && args[0] > 0 && args[0] <= 100000 ? { ok: true } : bad;
    default: return bad;
  }
}

/** deps: { urlFor(kind) -> the exact file URL main loaded into that kind of window, or null }. */
export function createAttentionIpc({ urlFor }) {
  const windows = new Map(); // webContents id -> kind
  const ipc = {
    register(windowId, kind) {
      if (!KINDS.has(kind)) throw new Error(`unknown attention window kind: ${kind}`);
      windows.set(windowId, kind);
    },
    unregister(windowId) { windows.delete(windowId); },
    size: () => windows.size,
    /** event: Electron's IpcMainInvokeEvent shape ({ sender: {id}, senderFrame: {url, parent} }). */
    authorize(event, channel) {
      const frame = event?.senderFrame;
      if (!frame || typeof frame.url !== "string") return { ok: false, reason: "frame" };
      if (frame.parent) return { ok: false, reason: "subframe" };
      const windowId = event?.sender?.id;
      const kind = windows.get(windowId);
      if (!kind) return { ok: false, reason: "unregistered" };
      const expected = urlFor(kind);
      if (typeof expected !== "string" || frame.url !== expected) return { ok: false, reason: "url" };
      if (!BY_KIND[kind].includes(channel)) return { ok: false, reason: "channel" };
      return { ok: true, kind, windowId };
    },
    /**
     * Registers every attention-window:* channel on `ipcMain`. handlers: { items(info), act(info, token, action, text), open(info, token),
     * sendToChief(info, text, sendId), pauseAutomations(info), sendToPinned(info, text, sendId), hideForAnHour(info), setExpanded(info, boolean),
     * fitHeight(info, number) }; info = { kind, windowId } from THIS gate only. Hide and expand are limited to bubble/dock, fit to the tray panel kinds and the pill.
     */
    install(ipcMain, handlers) {
      const wire = (channel, run) => ipcMain.handle(channel, async (event, ...args) => {
        const verdict = ipc.authorize(event, channel);
        if (!verdict.ok) return { ok: false, reason: "refused" };
        if (!validateAttentionArgs(channel, args).ok) return { ok: false, reason: "refused" };
        try { return await run({ kind: verdict.kind, windowId: verdict.windowId }, ...args); } catch { return { ok: false, reason: "error" }; }
      });
      wire("attention-window:items", info => handlers.items(info));
      wire("attention-window:act", (info, token, action, text) => handlers.act(info, token, action, text));
      wire("attention-window:open", (info, token) => handlers.open(info, token));
      wire("attention-window:send-to-chief", (info, text, sendId) => handlers.sendToChief(info, text, sendId));
      wire("attention-window:pause-automations", info => handlers.pauseAutomations(info));
      wire("attention-window:send-to-pinned", (info, text, sendId) => handlers.sendToPinned(info, text, sendId));
      wire("attention-window:hide-for-an-hour", info => handlers.hideForAnHour(info));
      wire("attention-window:resize-float", (info, height) => handlers.resizeFloat(info, height));
      wire("attention-window:send-to-float-bot", (info, token, text, sendId) => handlers.sendToFloatBot(info, token, text, sendId));
      wire("attention-window:set-expanded", (info, expanded) => handlers.setExpanded(info, expanded));
      wire("attention-window:fit-height", (info, height) => handlers.fitHeight(info, height));
    },
  };
  return ipc;
}
