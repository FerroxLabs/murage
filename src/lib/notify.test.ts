import { afterEach, describe, expect, it, vi } from "vitest";
import { resetAttentionOffer, routeNotification, type AttentionBridge, type AttentionMessage } from "./attention-offer";

const sounds = vi.hoisted(() => ({ enabled: true }));
vi.mock("./notification-sounds", () => ({
  notificationSoundsEnabled: () => sounds.enabled,
}));

import {
  buildNotificationOptions,
  createApprovalDeduper,
  requestNotificationPermission,
  showNotification,
  type NotifyFrame,
} from "./notify";

const frame: NotifyFrame = {
  kind: "done",
  botId: "bot-1",
  botName: "Ember",
  threadId: "thread-1",
  title: "Ember finished",
  body: "All done",
};

function installNotification(permission: NotificationPermission, focused = false) {
  const notices: Array<{ title: string; options?: NotificationOptions; onclick: (() => void) | null }> = [];
  const requestPermission = vi.fn(async () => "granted" as NotificationPermission);
  class FakeNotification {
    static permission = permission;
    static requestPermission = requestPermission;
    onclick: (() => void) | null = null;
    constructor(public title: string, public options?: NotificationOptions) {
      notices.push(this);
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("document", { hasFocus: () => focused });
  vi.stubGlobal("window", { focus: vi.fn() });
  return { notices, requestPermission };
}

afterEach(() => {
  resetAttentionOffer();
  vi.unstubAllGlobals();
  sounds.enabled = true;
});

describe("S3R notification display fields", () => {
  it.each(["darwin", "win32", "linux"])("presents through attention on %s without either renderer display path", async (platform) => {
    const { notices } = installNotification("denied", true);
    let push: ((message: AttentionMessage) => void) | undefined;
    let session = "";
    let ref = "";
    const nativeShow = vi.fn();
    const present = vi.fn(async (_payload: unknown) => ({ ok: true as const, kept: false, retired: [] }));
    const attention: AttentionBridge = {
      hello: async (payload) => { session = payload.session; return { ok: true, ledgerMax: 288, retired: [] }; },
      offer: async (payload) => { if ("ref" in payload) ref = payload.ref; return { ok: true, decision: "notify", retired: [] }; },
      present, gone: async () => ({ ok: true, retired: [] }), freed: vi.fn(),
      visible: async () => ({ ok: true, retired: [] }),
      onShow: (callback) => { push = callback; return () => {}; },
    };
    Object.assign(window, { muragebox: { platform, attention, approvalNotifications: { show: nativeShow } } });
    sounds.enabled = false;
    const approval = { ...frame, kind: "approval" as const, requestId: `router-${platform}`, messageId: "card" };
    routeNotification(approval, (value) => showNotification(value as unknown as NotifyFrame, vi.fn(), "data:image/png;base64,YQ==", frame.threadId));
    await new Promise((resolve) => setTimeout(resolve, 0));
    push?.({ type: "show", session, ref, gen: 7, previews: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(present).toHaveBeenCalledWith({ session, ref, gen: 7, title: frame.title, body: frame.body, botId: frame.botId, threadId: frame.threadId, privatePreview: false, silent: true, icon: "data:image/png;base64,YQ==" });
    expect(nativeShow).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
  });

  it("bounds display words and accepts only bounded PNG data icons, omitting private avatars", () => {
    installNotification("granted");
    Object.assign(window, { muragebox: { attention: {} } });
    const words = { ...frame, title: "t".repeat(300), body: "b".repeat(1100) };
    expect(showNotification(words, vi.fn(), "data:image/png;base64,YQ==")).toMatchObject({ title: "t".repeat(256), body: "b".repeat(1024), icon: "data:image/png;base64,YQ==", silent: false });
    for (const icon of ["https://example.com/avatar.png", "data:image/svg+xml,svg", `data:image/png;base64,${"a".repeat(65536)}`]) {
      expect(showNotification(words, vi.fn(), icon)).not.toHaveProperty("icon");
    }
    expect(showNotification({ ...words, privatePreview: true }, vi.fn(), "data:image/png;base64,YQ==")).not.toHaveProperty("icon");
  });
});

describe("desktop notifications", () => {
  // R5 (Sean YES, KILLLIST-1025.md:246, GH#24): these two used to show while the approval's own thread was on screen.
  // That is now the on-screen case (see "R5 approvals banner" below), so they deliver while another task is visible.
  it("delivers a fresh focused approval through the native bridge once", () => {
    const { notices } = installNotification("granted", true);
    const show = vi.fn(async () => ({ accepted: true }));
    Object.assign(window, { muragebox: { platform: "darwin", approvalNotifications: { show } } });
    const approval = { ...frame, kind: "approval" as const, requestId: "focused-approval", messageId: "card" };
    showNotification(approval, vi.fn(), undefined, "another-thread");
    showNotification(approval, vi.fn(), undefined, "another-thread");
    expect(show).toHaveBeenCalledOnce();
    expect(show).toHaveBeenCalledWith({ botId: frame.botId, threadId: frame.threadId, requestId: approval.requestId, messageId: "card", title: frame.title, body: frame.body });
    expect(notices).toHaveLength(0);
  });
  it("delivers an image approval (no turn id) through the native bridge once while another task is on screen", () => {
    const { notices } = installNotification("granted", true);
    const show = vi.fn(async () => ({ accepted: true }));
    Object.assign(window, { muragebox: { platform: "darwin", approvalNotifications: { show } } });
    const approval = { ...frame, kind: "approval" as const, requestId: "image-9b0e", messageId: "image-card", title: "Ember needs approval", body: "One image · flux" };
    showNotification(approval, vi.fn(), undefined, "another-thread");
    showNotification(approval, vi.fn(), undefined, "another-thread");
    expect(show).toHaveBeenCalledOnce();
    expect(show).toHaveBeenCalledWith({ botId: frame.botId, threadId: frame.threadId, requestId: "image-9b0e", messageId: "image-card", title: approval.title, body: approval.body });
    expect(notices).toHaveLength(0);
  });
  it.each(["default", "denied"] as const)("does not deliver an approval with permission %s", permission => {
    const { notices } = installNotification(permission, true);
    const show = vi.fn();
    Object.assign(window, { muragebox: { platform: "darwin", approvalNotifications: { show } } });
    showNotification({ ...frame, kind: "approval", requestId: `permission-${permission}`, messageId: "card" }, vi.fn());
    expect(show).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
  });
  it("does not retry a failing native alert through an audible web fallback", async () => {
    const { notices } = installNotification("granted");
    const show = vi.fn(async () => { throw new Error("native refused"); });
    Object.assign(window, { muragebox: { platform: "win32", approvalNotifications: { show } } });
    const approval = { ...frame, kind: "approval" as const, requestId: "failed-native", messageId: "card" };
    showNotification(approval, vi.fn());
    await Promise.resolve();
    showNotification(approval, vi.fn());
    expect(show).toHaveBeenCalledOnce();
    expect(notices).toHaveLength(0);
  });
  it("does not request permission from a background notification frame", () => {
    const { notices, requestPermission } = installNotification("default");
    showNotification(frame, vi.fn());
    expect(requestPermission).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
  });

  it("requests permission through the explicit settings action", async () => {
    const { requestPermission } = installNotification("default");
    await requestNotificationPermission();
    expect(requestPermission).toHaveBeenCalledOnce();
  });

  it("shows a notification after permission is granted", () => {
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ title: frame.title, options: { body: frame.body, tag: `murage:${frame.botId}` } });
  });

  it("stays quiet only when the exact target thread is already visible", () => {
    const { notices } = installNotification("granted", true);

    showNotification(frame, vi.fn(), undefined, frame.threadId);

    expect(notices).toHaveLength(0);
  });

  it("still alerts a focused app when another task is visible", () => {
    const { notices } = installNotification("granted", true);

    showNotification(frame, vi.fn(), undefined, "another-thread");

    expect(notices).toHaveLength(1);
  });

  it("opens the exact detached task carried by the notification", () => {
    const { notices } = installNotification("granted");
    const onOpen = vi.fn();

    showNotification({ ...frame, threadId: "detached-routine-thread" }, onOpen);
    notices[0]!.onclick?.();

    expect(window.focus).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledWith({
      botId: frame.botId,
      threadId: "detached-routine-thread",
    });
  });

  it("does not reintroduce a profile image into private lock-screen previews", () => {
    const { notices } = installNotification("granted");
    const onOpen = vi.fn();
    showNotification({ ...frame, title: "Murage", body: "Open Murage to review.", botName: "", privatePreview: true }, onOpen, "https://example.com/private-avatar.png");
    expect(notices[0].options?.icon).toBeUndefined();
    expect(notices[0].title).toBe("Murage");
    notices[0].onclick?.();
    expect(onOpen).toHaveBeenCalledWith({ botId: frame.botId, threadId: frame.threadId });
  });

  it("groups under the bot, not the thread", () => {
    const { notices } = installNotification("granted");

    showNotification(frame, vi.fn());
    showNotification(
      { ...frame, threadId: "thread-2", body: "Second task done" },
      vi.fn(),
    );

    // one bot across two threads shares a tag, so the platform replaces
    // rather than stacks; another bot gets its own key
    expect(notices[0]?.options?.tag).toBe(`murage:${frame.botId}`);
    expect(notices[1]?.options?.tag).toBe(`murage:${frame.botId}`);
    showNotification({ ...frame, botId: "bot-2" }, vi.fn());
    expect(notices[2]?.options?.tag).toBe(`murage:bot-2`);
  });

  it("carries the bot's avatar when its profile has one", () => {
    const { notices } = installNotification("granted");
    const avatarUrl = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png";

    showNotification(frame, vi.fn(), avatarUrl);
    expect(notices[0]?.options?.icon).toBe(avatarUrl);

    showNotification(frame, vi.fn(), null);
    expect(notices[1]?.options?.icon).toBeUndefined();
  });
});

it("dedupes request identity rather than copy, with bounded recent retention", () => {
  const claim = createApprovalDeduper(2);
  const approval = { ...frame, kind: "approval" as const, requestId: "same-id", messageId: "card" };
  expect(claim(approval)).toBe(true);
  expect(claim({ ...approval, body: "changed", messageId: "duplicate-card" })).toBe(false);
  expect(claim({ ...approval, threadId: "different" })).toBe(true);
  expect(claim({ ...approval, requestTurnId: "next-turn" })).toBe(true);
  expect(claim(approval)).toBe(true);
  expect(claim({ ...approval, botId: "other-bot" })).toBe(true);
  expect(claim({ ...approval, requestId: undefined })).toBe(false);
});

describe("buildNotificationOptions", () => {
  it("keys coalescing on botId and omits a missing avatar", () => {
    expect(buildNotificationOptions({ id: "bot-9" })).toEqual({
      tag: "murage:bot-9",
      icon: undefined,
    });
  });
});

// Upstream OpenMausBot #1274: someone on a call with a bot hears it talk, then
// the platform's chime for the same reply. This computer can mute the sound
// and keep the banner.
describe("notification sounds", () => {
  it("lets the platform play its sound by default", () => {
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices[0]?.options?.silent).toBeUndefined();
  });

  it("posts silently when sounds are muted on this computer, keeping the banner", () => {
    sounds.enabled = false;
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(1);
    expect(notices[0]?.options).toMatchObject({ body: frame.body, silent: true });
  });

  it("asks the native approval banner to stay silent too", () => {
    sounds.enabled = false;
    installNotification("granted");
    const show = vi.fn(async () => ({ accepted: true }));
    Object.assign(window, { muragebox: { platform: "darwin", approvalNotifications: { show } } });
    const approval = { ...frame, kind: "approval" as const, requestId: "muted-approval", messageId: "card" };
    showNotification(approval, vi.fn());
    expect(show).toHaveBeenCalledWith({ botId: frame.botId, threadId: frame.threadId, requestId: "muted-approval", messageId: "card", title: frame.title, body: frame.body, silent: true });
  });
});

it("deduplicates connector incidents in the browser fallback", () => {
  const r = installNotification("granted");
  const incident = { ...frame, kind: "connector-reconnect" as const, deliveryId: "browser-connector-test", title: "Buffer needs you to sign in again" };
  showNotification(incident, () => {});
  showNotification(incident, () => {});
  expect(r.notices).toHaveLength(1);
});

// R5 approvals banner (Sean YES; KILLLIST-1025.md:246, GH#24, GH#33): no banner while the owner is looking at that
// thread. Entered as the store's SSE fold does (store.tsx routeNotification -> showNotification) on the renderer
// display path (no attention router: browser, or a desktop bridge without it). Guard rows keep #33 from getting worse:
// a focused app showing another task, or an unfocused window, still alerts.
describe("R5 approvals banner: on-screen approvals stay in the app", () => {
  const approval = (id: string) => ({ ...frame, kind: "approval" as const, requestId: id, messageId: `card-${id}` });
  const deliver = (shown: NotifyFrame, visible: string | null) =>
    routeNotification({ ...shown }, () => showNotification(shown, vi.fn(), undefined, visible), undefined);
  const rows = [
    { name: "browser, focused, its thread visible", native: false, focused: true, visible: frame.threadId, banners: 0 },
    { name: "native bridge, focused, its thread visible", native: true, focused: true, visible: frame.threadId, banners: 0 },
    { name: "browser, focused, another task visible (guard)", native: false, focused: true, visible: "another-thread", banners: 1 },
    { name: "native bridge, focused, another task visible (guard)", native: true, focused: true, visible: "another-thread", banners: 1 },
    { name: "browser, not focused, its thread visible (guard)", native: false, focused: false, visible: frame.threadId, banners: 1 },
  ];
  it.each(rows)("$name -> $banners banner(s)", (row) => {
    const { notices } = installNotification("granted", row.focused);
    const show = vi.fn(async () => ({ accepted: true }));
    if (row.native) Object.assign(window, { muragebox: { platform: "darwin", approvalNotifications: { show } } });
    deliver(approval(`r5-${rows.indexOf(row)}`), row.visible);
    expect(notices.length + show.mock.calls.length).toBe(row.banners);
  });
});
