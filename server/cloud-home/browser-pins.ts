// SPDX-License-Identifier: AGPL-3.0-or-later
/** Linux home assets: the agent-browser entries are the Murage vendor build (0.45.0 plus the control-token patch, release browser-engine-v0.45.0-omb.1, the same assets as the desktop pins); the Chrome entries were checked against primary releases on 2026-09-30. */
export const CLOUD_BROWSER_PINS = {
  // what the omb.1 binary prints for `--version`; the control-token patch does not stamp the package version
  agentReportedVersion: "0.45.0",
  agentVersion: "0.45.0-omb.1", agentBytes: 23485056,
  agentSha256: "a8265e3af1c76615ac360b97e18b4d3253abac815111c4363cb7c2299049d0d5",
  agentUrl: "https://github.com/FerroxLabs/murage/releases/download/browser-engine-v0.45.0-omb.1/agent-browser-linux-x64-0.45.0-omb.1",
  chromeVersion: "154.0.8037.92", chromeBytes: 120477194,
  chromeSha256: "636aa5c79f2693632e9921b8bbb050038ba11672e02346c06c20f991aed096f9",
  chromeExecutableSha256: "7c141b276aacc74fe51f06986345fb0dbce0e3756413746fb18541b878c17706",
  // linux-arm64 homes (Hetzner CAX). Same agent-browser and Chrome for Testing
  // versions as x64. agent-browser sha256 equals the GitHub release asset
  // digest; the Chrome zip md5 equals the object md5Hash that Google Cloud
  // Storage publishes for it (Chrome for Testing ships no checksum file), and
  // the sha256s were computed from those verified bytes on 2026-10-09.
  arm64: {
    agentBytes: 20595984,
    agentSha256: "22037ef1f8457105e9ebd5ca908803ff67a72ee1ed5b94cda831adec489c8bb2",
    agentUrl: "https://github.com/FerroxLabs/murage/releases/download/browser-engine-v0.45.0-omb.1/agent-browser-linux-arm64-0.45.0-omb.1",
    chromeBytes: 121182296,
    chromeSha256: "0ed0e47d9e9f639197f508d62ada09e5c6b4c4c60edab3160a9312a733091df6",
    chromeExecutableSha256: "8ef1e673b0083695a65e383dedf07fca9ecc1cffebf02b92c0059eb3879d8a9e",
  },
} as const;
