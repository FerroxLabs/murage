// When the Flux offer is allowed to appear, and the two states in which
// showing it would be a bug rather than a nag.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { connectedAppsLockState } from "@/components/ConnectedAppsLock";

import {
  FLUX_COPY,
  FLUX_INVITE_DISMISSED_KEY,
  fluxInviteVisible,
  fluxKeyPatch,
  fluxKeyPlaceholder,
  type FluxInviteFacts,
} from "./flux-invite";

const facts = (over: Partial<FluxInviteFacts> = {}): FluxInviteFacts => ({
  desktop: true,
  configured: false,
  dismissed: false,
  firstRunGate: false,
  ...over,
});

const srcRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("who gets offered a Flux key", () => {
  it("offers it on a fresh desktop with no key", () => {
    // The POSITIVE control for every refusal below. Without this the rig
    // could be a function that returns false and every other test would pass.
    expect(fluxInviteVisible(facts())).toBe(true);
  });

  it("says nothing to someone who already has a key", () => {
    expect(fluxInviteVisible(facts({ configured: true }))).toBe(false);
  });

  it("takes no for an answer, permanently", () => {
    expect(fluxInviteVisible(facts({ dismissed: true }))).toBe(false);
    // and the no outlives not having a key, which is the whole point
    expect(fluxInviteVisible(facts({ dismissed: true, configured: false }))).toBe(false);
  });

  it("does not flash before config has answered", () => {
    // `null` is "GET /api/config has not come back yet", not "no key". Reading
    // it as no-key would show the offer for a frame on every single launch of
    // a machine that already has one.
    expect(fluxInviteVisible(facts({ configured: null }))).toBe(false);
  });

  it("stays off any surface that is not a confirmed desktop", () => {
    // The Connections section it points at is desktopOnly: a phone through the
    // browser door is not allowed to see or edit workspace keys, so offering
    // there is an invitation to open a door that surface does not have.
    expect(fluxInviteVisible(facts({ desktop: false }))).toBe(false);
    // Not answered yet takes the same silent answer the welcome gate does.
    expect(fluxInviteVisible(facts({ desktop: undefined }))).toBe(false);
  });

  it("does not stack itself on the first-run welcome screen", () => {
    expect(fluxInviteVisible(facts({ firstRunGate: true }))).toBe(false);
  });
});

describe("the dismissal is remembered, and survives a browser that refuses to", () => {
  it("keys off one stable name", () => {
    expect(FLUX_INVITE_DISMISSED_KEY).toBe("murage-flux-invite-dismissed");
  });

  it("writes the no to localStorage and reads it back on the next launch", () => {
    const hook = readFileSync(join(srcRoot, "lib/use-flux-invite.ts"), "utf8");
    expect(hook).toMatch(/localStorage\.setItem\(key, "1"\)/);
    expect(hook).toMatch(/return localStorage\.getItem\(key\) === "1"/);
    // Seeded from storage at mount, not defaulted to false: a dismissal made
    // last launch has to be in hand before the first render decides.
    expect(hook).toMatch(/useState\(\(\) => stored\(FLUX_INVITE_DISMISSED_KEY\)\)/);
  });

  it("never throws in a private window", () => {
    const hook = readFileSync(join(srcRoot, "lib/use-flux-invite.ts"), "utf8");
    expect(hook).toMatch(/try \{\s*return localStorage\.getItem/);
    expect(hook).toMatch(/try \{\s*localStorage\.setItem/);
  });
});

describe("the key never leaves the renderer except as a write", () => {
  it("patches exactly the field the server accepts", () => {
    expect(fluxKeyPatch("flux-live-abc")).toBe('{"flux":{"apiKey":"flux-live-abc"}}');
  });

  it("clears the key with an empty string rather than a delete", () => {
    // server/config.ts syncCredentialEnv reads "" as "the user cleared this"
    // and drops FLUX_API_KEY; `undefined` would mean "leave it alone".
    expect(fluxKeyPatch("")).toBe('{"flux":{"apiKey":""}}');
  });

  it("has no saved value to put in the placeholder, and does not pretend to", () => {
    // GET /api/config answers `flux: { configured }` and nothing else, so
    // there is no key here to mask. The configured placeholder must say a key
    // is saved without presenting itself AS the key.
    expect(fluxKeyPlaceholder(true)).toBe("Saved. Paste a new key to replace it.");
    expect(fluxKeyPlaceholder(false)).toBe("Paste your Flux Router key");
    expect(fluxKeyPlaceholder(true)).not.toMatch(/[•*]/);
  });
});

describe("copy rules", () => {
  it("uses no em dashes anywhere a person can read", () => {
    for (const [name, line] of Object.entries(FLUX_COPY)) {
      expect(`${name}: ${line}`).not.toContain("—");
    }
    // POSITIVE control: prove the assertion above can actually fail, rather
    // than passing because the matcher never sees the character.
    expect(() => expect("a — dash").not.toContain("—")).toThrow();
  });

  it("promises only what Murage actually routes today", () => {
    // WHY THE GUARD THAT USED TO BE HERE WAS WRONG, so nobody restores it.
    //
    // It read `expect(claims).not.toMatch(/voice|speech|image|picture|avatar/)`
    // and its comment said Flux "is not voice, not image generation". That was
    // a claim about FLUX, and it was false. FluxRouter serves a metered
    // POST /v1/images/generations across
    // seven provider arms, and an audio route besides.
    // Probed live 2026-09-03: an unauthenticated POST to
    // https://api.fluxrouter.ai/v1/images/generations answers 401
    // {"error":{"message":"unauthorized"}}, which is that handler's own 401 and
    // only runs AFTER the server-side rollout gate would have returned
    // 404. The capability is live, so a blanket ban on the word "image" was
    // guarding a fact that was not true.
    //
    // The real risk was never "Flux cannot do this". It is "MURAGE DOES NOT
    // ROUTE THIS YET" — copy that sends someone to a key that then does
    // nothing. So the list below is unrouted CAPABILITIES, and whether images
    // count is read off the code rather than off anybody's belief. An entry
    // leaves this list in the same change that wires it.
    const avatarSource = readFileSync(join(srcRoot, "..", "server", "avatar-image.ts"), "utf8");
    const routesImages = /images\/generations/.test(avatarSource) && /flux/i.test(avatarSource);

    const unrouted: [string, RegExp][] = [
      // Voice is being wired separately and is NOT this key yet: `tts` is its
      // own credential (server/config.ts) and nothing in tts.ts reads
      // flux-config.ts. Delete this row in the change that routes it.
      ["voice", /voice|speech|speak|out loud/],
      ["video", /video/],
    ];
    if (!routesImages) unrouted.push(["image generation", /image|picture|avatar/]);
    const promises = (copy: string) =>
      unrouted.filter(([, pattern]) => pattern.test(copy)).map(([name]) => name);

    const claims = [FLUX_COPY.keyHelp, FLUX_COPY.inviteBody].join(" ").toLowerCase();
    expect(promises(claims)).toEqual([]);
    expect(claims).not.toMatch(/every (agent|bot|engine)|all (agents|bots|engines)/);
    // and it does name the three engines that are actually routable
    expect(claims).toContain("claude");
    expect(claims).toContain("codex");
    expect(claims).toContain("qwen");

    // POSITIVE control, unrouted side: copy that promised speech would fail.
    expect(promises("your bots can speak their replies out loud")).toEqual(["voice"]);
    // POSITIVE control, routed side: images are wired, so naming them is
    // allowed now — and the SAME sentence is caught the moment they are not.
    expect(routesImages).toBe(true);
    expect(promises("it also draws your bot avatars")).toEqual([]);
    const asIfUnwired: [string, RegExp][] = [...unrouted, ["image generation", /image|picture|avatar/]];
    expect(
      asIfUnwired.filter(([, pattern]) => pattern.test("it also draws your bot avatars")).map(([name]) => name),
    ).toEqual(["image generation"]);
  });

  it("says what the person gets, not what the system is", () => {
    const all = Object.values(FLUX_COPY).join(" ").toLowerCase();
    expect(all).not.toMatch(/configure your|set up your .*api key|enter your api key/);
  });
});

describe("nothing in the app is gated on a Flux key", () => {
  // Murage's engines are separately authenticated: a signed-in Claude, Codex
  // or Gemini CLI is what makes the app work. A Flux key is additive, so no
  // surface outside the card that enters it, the offer that points at the card,
  // and the one panel whose work the key actually performs may condition
  // anything on it.
  //
  // BotProfileAvatarCard was added to this list deliberately, not to quiet a
  // failure. Avatar generation now routes at Flux when a Flux key exists
  // (server/avatar-image.ts), so the panel has to name the provider that will
  // really send the bill. It is NOT gated: with no Flux key the panel keeps the
  // OpenAI image key path exactly as it was and only adds a pointer to
  // Settings. A new entry here has to clear that same bar.
  const OWNERS = new Set([
    "components/BotProfileAvatarCard.tsx",
    "components/FluxKeyCard.tsx",
    // Displays saved-key status only; native engines remain usable without it.
    "components/ModelsSettings.tsx",
    // UX-L2C spend meter: shows Flux spend, so with no Flux key and no monthly limit there is no figure to draw. It gates
    // only its own display; no feature, engine or pointer goes away with the key.
    "components/today/MonthCard.tsx",
    // FluxInvite.tsx was the floating offer. 0.1.58 deleted it: the key is
    // now asked for once, in the Chief's own thread, by the card below.
    "components/FirstRunFluxCard.tsx",
    "lib/flux-key-paste.ts",
    "lib/flux-invite.ts",
    "lib/use-flux-invite.ts",
    // Composer reads it to tell PushToTalk whether to OFFER voice typing or to
    // point at Settings. It clears the same bar: with no Flux key the mic is
    // still drawn, muted, and pressing it says where to add one — the feature
    // is not removed, a pointer is added. If that ever becomes a `hidden`,
    // this entry has to go with it.
    "components/Composer.tsx",
    // ConnectedAppsLock reads it to decide whether the Connected apps panel is
    // the offer or the catalog. It clears the same bar: Ferrox-paid Composio
    // is brokered only through FluxRouter, so with no Flux key the panel has
    // nothing it could fetch, a remembered inventory stays visible, MCP
    // servers are untouched, and the locked panel says where to unlock
    // (Add FluxRouter key).
    "components/ConnectedAppsLock.tsx",
    // RoomRoutingSettings reads it (or a BYO decider key) to show the CLEF room-routing switch as on-capable or
    // muted with a note. It clears the same bar: the switch only controls work the key performs (the CLEF decision
    // model, on by default once a key exists), room routing itself keeps working without it, and the muted switch
    // says why (the key is needed). Nothing is hidden or removed.
    "components/RoomRoutingSettings.tsx",
    // BotEmailSettings reads it (with the key's state) only to choose which line the Bot email stub shows while email is
    // off: "Not on for your account yet" when a working key exists, otherwise "Needs a Flux Router account". It clears the
    // same bar: bot email is work the key performs (the mail account lives in Flux), the card and the section render with
    // or without a key, and nothing is hidden or removed; the key only changes the explanation (SETTINGS-UX-1011 S1).
    "components/BotEmailSettings.tsx",
    // settings/pages/BotEmailReadout.tsx (1.0.19) is the phone and Cloud readout of the same Bot email card: it words one line from the saved state and hides nothing.
    "components/settings/pages/BotEmailReadout.tsx",
    // bot-email.ts signInFluxAgain reads the /api/flux-connection answer's `configured` only to pick the sign-in action
    // ("replace" the saved key or "connect" a first one) for the Bot email stub's Sign in with Flux (1.0.11
    // FLUX-SIGNIN-DEFAULT). It gates nothing: the stub and the section render either way.
    "lib/bot-email.ts",
    // today/use-engine-health.ts reads `configured` only to word the Health line when the server has no answer yet
    // (UX L2A). It gates nothing: every screen and engine works either way.
    "components/today/use-engine-health.ts",
    // cloud-signin-status.ts fluxReadyOf turns a Flux status reading into ready, not ready or unknown (CLOUD-NOKEY-FALLBACK,
    // b6b9912cd). On a Cloud home only, while the credit is not ready, the gate shows "Getting Fuigo ready" in place of another
    // engine's sign-in bar. It clears the same bar: every engine still signs in and works, nothing is hidden or removed,
    // and off a Cloud home the answer is never used.
    "lib/cloud-signin-status.ts",
    // The Models page's own row for Flux says "Not connected" or "Connected" and offers Connect (settings-page-2, 1.0.29).
    // It gates nothing: every other account row, and every engine, stands whatever this one says.
    "lib/settings-accounts.ts",
    // Helpers (MAIN r1747) uses the saved state only to offer the Connected apps sidebar tip.
    "components/HelperCard.tsx",
  ]);

  const sources = (): string[] => {
    const out: string[] = [];
    (function walk(dir: string) {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(path);
      }
    })(srcRoot);
    return out;
  };

  it("reads flux?.configured only in explicit saved-state and offer owners", () => {
    const readers = sources()
      .filter((path) => /flux\?\.configured|flux\.configured/.test(readFileSync(path, "utf8")))
      .map((path) => path.slice(srcRoot.length + 1).replace(/\\/g, "/"))
      // store.tsx declares the type; declaring it is not gating on it
      .filter((rel) => rel !== "state/store.tsx");
    expect(readers.sort()).toEqual([...OWNERS].filter((o) => readers.includes(o)).sort());
    for (const rel of readers) expect(OWNERS.has(rel)).toBe(true);
    // POSITIVE control: the scan does find real readers, so an empty result
    // cannot be mistaken for a clean one.
    expect(readers).toContain("lib/use-flux-invite.ts");
  });

  it("Connected apps lock is an offer with one way in: the Flux key", () => {
    const noKeys = { composio: { configured: false, mode: "unavailable" as const }, flux: { configured: false } };
    expect(connectedAppsLockState(noKeys)).toBe("locked");
    expect(connectedAppsLockState({ composio: { configured: false, mode: "unavailable", ownKeyRetired: true }, flux: { configured: false } })).toBe("locked");
    const lock = readFileSync(join(srcRoot, "components/ConnectedAppsLock.tsx"), "utf8");
    expect(lock).not.toContain("onOwnKey");
    expect(lock).not.toContain("connectedApps.lock.ownKey");
  });

  it("Models uses Flux configuration only as saved-key status", () => {
    const models = readFileSync(join(srcRoot, "components/ModelsSettings.tsx"), "utf8");
    const reads = models.split("\n").filter(line => /flux\?\.configured|flux\.configured/.test(line));
    expect(reads.length).toBeGreaterThan(0);
    expect(models).toContain('<FluxRouterConnection configured={flux?.configured ?? null}');
    expect(models).not.toContain('<ExistingKey id="legacy-flux"');
    expect(models).not.toContain('state.config?.flux?.configured');
  });

  it("offers the key without blocking anything: no overlay, no dialog", () => {
    // THE SAME RULE, AGAINST THE THING THAT REPLACED THE FLOATING OFFER.
    //
    // FluxInvite was a card that floated over the app, and the rule was that
    // it must never become something a person has to deal with before using
    // an app that already works. The key card inherits that rule and keeps it
    // more easily, because it is a MESSAGE in a conversation: a backdrop over
    // the viewport or a dialog role would be absurd there, and is still
    // forbidden. "Not now" is on the card, and the app underneath is fully
    // usable whether or not a key is ever pasted.
    const card = readFileSync(join(srcRoot, "components/FirstRunFluxCard.tsx"), "utf8");
    expect(card).not.toMatch(/inset-0/);
    expect(card).not.toMatch(/role="dialog"|aria-modal/);
    expect(card).toContain("dismiss");
    // And the phase bar above it is a passenger, not a gate: a <nav>, not a
    // dialog, with no backdrop and a close button. It was an <aside> down the
    // right hand side until W16 replaced the rail with the pill bar the
    // approved flow shows; the rule is the landmark, not which one. Comments
    // are stripped first, because this file's own comments name the thing it
    // forbids.
    const phases = readFileSync(join(srcRoot, "components/FirstRunPhases.tsx"), "utf8")
      .replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(phases).not.toMatch(/role="dialog"|aria-modal/);
    expect(phases).not.toMatch(/fixed inset-0/);
    expect(phases).toContain("<nav");
    expect(phases).toContain("onClick={onClose}");
  });
});
