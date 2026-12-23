// Main-app permission and external-link policy (0.1.52 S1-T2).
//
// Adapted from OpenMausBot PR #986 (merge 7aa86499bca77253d971c52826956d8c1bb639d9,
// electron/app-permissions.mjs), Copyright the OpenMausBot authors, licensed
// under the Apache License, Version 2.0. Murage changes: the policy is bound to
// the owned main window's top frame as well as its origin, media requests also
// check Chromium's security origin, the external-link IPC is gated by the K0
// owned-main-sender predicate (main-trust.mjs) instead of upstream's localOnly
// helper, and the startup error page keeps an exact, trusted server-log link.
//
// The local UI needs a small set of capabilities: audio media (microphone for
// push-to-talk and the skill recorder), notifications, clipboard and full
// screen. Screen preview keeps its own one-shot, user-gesture-bound display
// media guard (screen-preview.cjs); this policy only lets Electron route the
// request there.
//
// Everything else stays off: camera/video, geolocation, USB, HID, serial, MIDI,
// unguarded screen capture, window management, pointer/keyboard lock, storage
// access, external protocol launches. The allow-list applies only to the
// verified renderer origin; opaque, look-alike and foreign origins are refused.
// This policy is for the default session's main window only. The desktop
// viewer, browser panel, VM workspaces and server-connection windows keep their
// own deny-by-default sessions.

import { isOwnedMainSender } from "./main-trust.mjs";

const ALLOWED_APP_PERMISSIONS = new Set([
  "notifications",
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
]);

// Opaque origins (data:, about:blank, javascript:) serialise as the string
// "null"; never let two of them match each other.
export function webOrigin(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const origin = new URL(value).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Pure policy: may this permission be granted to a page on this origin?
 *
 * Electron 45 routes getDisplayMedia through permission "display-capture"
 * with `mediaTypes` naming what is captured, before calling the display-media
 * request handler. Only a video-only capture is allowed here and the guarded
 * handler still decides; display audio, omitted and unknown types are refused.
 * "media" is now only the camera/microphone, so it admits the microphone alone
 * (Electron 43's empty-list screen-capture routing is no longer honoured).
 *
 * @param {string} permission Electron/Chromium permission name
 * @param {string} requestingUrlOrOrigin URL or origin asking for it
 * @param {string | null | undefined} rendererOrigin trusted main renderer origin
 * @param {{ mediaTypes?: unknown, mediaType?: unknown, securityOrigin?: unknown } | null} [details]
 * @returns {boolean}
 */
export function appPermissionAllowed(permission, requestingUrlOrOrigin, rendererOrigin, details = {}) {
  const requesting = webOrigin(requestingUrlOrOrigin);
  const allowed = webOrigin(rendererOrigin);
  if (!requesting || !allowed || requesting !== allowed) return false;

  if (permission === "media") {
    if (!details || typeof details !== "object") return false;
    // Chromium's security origin for the media request must be ours as well.
    if (details.securityOrigin !== undefined && webOrigin(details.securityOrigin) !== allowed) return false;
    if (details.mediaType !== undefined && details.mediaType !== "audio") return false;
    if (details.mediaTypes !== undefined) {
      // ["audio"] is the microphone; [] no longer means screen capture.
      return Array.isArray(details.mediaTypes) && details.mediaTypes.length > 0 && details.mediaTypes.every((type) => type === "audio");
    }
    return details.mediaType === "audio";
  }

  if (permission === "display-capture") {
    if (!details || typeof details !== "object") return false;
    if (details.securityOrigin !== undefined && webOrigin(details.securityOrigin) !== allowed) return false;
    // Screen preview is video only; display audio is refused here and by the handler.
    return Array.isArray(details.mediaTypes) && details.mediaTypes.length === 1 && details.mediaTypes[0] === "video";
  }

  return ALLOWED_APP_PERMISSIONS.has(permission);
}

/**
 * Session permission *request* decision for the default session.
 * Only the owned main window's top frame on the renderer origin qualifies.
 *
 * @param {{ contents: any, permission: string, details: any, ownedContents: any, origin: string | null | undefined }} input
 */
export function mainAppPermissionRequestAllowed({ contents, permission, details, ownedContents, origin } = {}) {
  try {
    if (!contents || !ownedContents || contents !== ownedContents) return false;
    if (typeof contents.isDestroyed === "function" && contents.isDestroyed()) return false;
    if (!details || details.isMainFrame !== true) return false;
    return appPermissionAllowed(permission, details.requestingUrl, origin, details);
  } catch {
    return false;
  }
}

/**
 * Session permission *check* decision for the default session.
 *
 * Electron passes a null webContents for cross-origin subframes and for some
 * checks such as notifications, so a null sender is judged by origin alone,
 * while a present sender must be the owned main window's top frame. When an
 * embedding origin is reported it must also be the renderer origin, so our
 * origin framed inside a foreign page is refused.
 *
 * @param {{ contents: any, permission: string, requestingOrigin: string, details: any, ownedContents: any, origin: string | null | undefined }} input
 */
export function mainAppPermissionCheckAllowed({ contents, permission, requestingOrigin, details, ownedContents, origin } = {}) {
  try {
    if (contents) {
      if (!ownedContents || contents !== ownedContents) return false;
      if (typeof contents.isDestroyed === "function" && contents.isDestroyed()) return false;
      if (details?.isMainFrame === false) return false;
    }
    if (details?.embeddingOrigin !== undefined && details.embeddingOrigin !== "" &&
      webOrigin(details.embeddingOrigin) !== webOrigin(origin)) return false;
    return appPermissionAllowed(permission, requestingOrigin, origin, details ?? {});
  } catch {
    return false;
  }
}

/**
 * Both explicit IPC links and window.open use the same web-only policy.
 * Returns the normalized URL string, or throws without echoing the input.
 */
export function externalWebUrl(rawUrl) {
  if (typeof rawUrl !== "string") throw new Error("A web address is required");
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("That web address is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only web links can be opened");
  if (url.username || url.password) throw new Error("Web links must not include user credentials");
  return url.toString();
}

/**
 * The Cloud-home window's link policy: the same check as externalWebUrl, and https only. That page is run by a home,
 * not by this computer, so it gets the narrower of the two.
 * Returns the normalized URL string, or throws without echoing the input.
 */
export function cloudExternalWebUrl(rawUrl) {
  const url = externalWebUrl(rawUrl);
  if (new URL(url).protocol !== "https:") throw new Error("Only secure web links can be opened");
  return url;
}

/** The private address "Show the log" links point at: the server's setup page and the startup error page. Opening it asks the
 *  window-open handler to open server.log; it is honoured only from the two senders mainWindowOpenAction trusts. */
export const OPEN_LOG_URL = "murage-open-log:now";

/**
 * Decide what a main-window `window.open` does. Every popup is denied; a
 * credential-free web URL opens in the default browser, an obsidian:// note
 * link opens Obsidian, and OPEN_LOG_URL opens the server log, but only from the
 * app's own origin (where the server's setup page is served) or from the exact
 * startup error page main last built (a data: URL, see buildErrorPage).
 * Anything else, including every file: address, is refused.
 *
 * @param {unknown} url requested popup URL
 * @param {{ currentUrl?: string, trustedOrigin?: string | null, errorPageUrl?: string | null }} context
 * @returns {{ kind: "external", url: string } | { kind: "diagnostics-log" } | { kind: "refuse" }}
 */
export function mainWindowOpenAction(url, { currentUrl, trustedOrigin, errorPageUrl } = {}) {
  if (url === OPEN_LOG_URL && logLinkSenderTrusted({ currentUrl, trustedOrigin, errorPageUrl })) return { kind: "diagnostics-log" };
  try {
    return { kind: "external", url: externalWebUrl(url) };
  } catch {
    // An obsidian:// note link from a chat reply opens the owner's Obsidian (adapted from OpenMausBot #3687).
    // Only that one app scheme, only from a click (window.open); navigation and the IPC door stay web-only.
    const note = obsidianNoteUrl(url);
    return note ? { kind: "external", url: note } : { kind: "refuse" };
  }
}

/** The app origin (exact scheme, host and port; opaque origins never match), or the one data: page main last built. Fails closed on anything unset or malformed. */
function logLinkSenderTrusted({ currentUrl, trustedOrigin, errorPageUrl }) {
  if (typeof currentUrl !== "string" || !currentUrl) return false;
  const trusted = webOrigin(trustedOrigin);
  if (trusted !== null && webOrigin(currentUrl) === trusted) return true;
  // A built error page has content after the comma; a bare "data:text/html" is malformed and never trusted.
  return typeof errorPageUrl === "string" && errorPageUrl.startsWith("data:text/html") && errorPageUrl.indexOf(",") > 0 && errorPageUrl.indexOf(",") < errorPageUrl.length - 1 && currentUrl === errorPageUrl;
}

const OBSIDIAN_OPEN_PARAMS = new Set(["vault", "file", "path"]);

/** A read-only obsidian://open note link naming only a vault, file or path, normalized, or null. Every other Obsidian
 *  action (new, search, clipboard, plugin handlers) and every other app scheme is refused. */
export function obsidianNoteUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !/^obsidian:\/\/open\?/i.test(rawUrl)) return null;
  try {
    const url = new URL(rawUrl);
    const keys = [...url.searchParams.keys()];
    if (url.protocol !== "obsidian:" || url.host !== "open" || url.username || url.password || (url.pathname && url.pathname !== "/")) return null;
    return keys.length > 0 && keys.every((key) => OBSIDIAN_OPEN_PARAMS.has(key)) ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Build the main window's setWindowOpenHandler. Always denies the popup.
 * Opening failures are logged without the raw URL.
 */
export function createMainWindowOpenHandler({ openExternal, openDiagnosticsLog, currentUrl, trustedOrigin, errorPageUrl, warn = () => {} }) {
  return ({ url } = {}) => {
    let action;
    try {
      action = mainWindowOpenAction(url, { currentUrl: currentUrl?.(), trustedOrigin: trustedOrigin?.(), errorPageUrl: errorPageUrl?.() });
    } catch {
      action = { kind: "refuse" };
    }
    const failed = (message) => () => warn(message);
    try {
      if (action.kind === "external") {
        void Promise.resolve(openExternal(action.url)).catch(failed("The external web link could not be opened"));
      } else if (action.kind === "diagnostics-log") {
        void Promise.resolve(openDiagnosticsLog()).catch(failed("The server log could not be opened"));
      }
    } catch {
      warn(action.kind === "diagnostics-log" ? "The server log could not be opened" : "The external web link could not be opened");
    }
    return { action: "deny" };
  };
}

/**
 * Build the `desktop:open-external` IPC handler. The sender is checked before
 * the URL is even parsed, so a foreign, subframe or navigated-away caller
 * learns nothing about the link policy and nothing is opened.
 *
 * A Cloud-home window's top frame is the one other sender, and gets cloudExternalWebUrl.
 *
 * @param {{ isTrustedSender: (event: any) => boolean, isCloudSender?: (event: any) => boolean, openExternal: (url: string) => Promise<unknown> }} deps
 */
export function createOpenExternalHandler({ isTrustedSender, isCloudSender, openExternal }) {
  const passes = (gate, event) => {
    try {
      return gate?.(event) === true;
    } catch {
      return false;
    }
  };
  return async (event, rawUrl) => {
    if (passes(isTrustedSender, event)) {
      await openExternal(externalWebUrl(rawUrl));
      return true;
    }
    if (passes(isCloudSender, event)) {
      await openExternal(cloudExternalWebUrl(rawUrl));
      return true;
    }
    throw new Error("Web links can be opened only from the main Murage window");
  };
}

/** The owned-main-sender predicate bound to a lazily read window and origin. */
export function ownedMainSenderGate({ window, origin }) {
  return (event) => isOwnedMainSender(event, { window: window(), origin: origin() });
}
