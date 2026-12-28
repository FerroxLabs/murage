// The pinned agent-browser release the harness downloads for the bots'
// browser (docs/plans/browser-engine.md). Digests were computed from the
// official GitHub assets on 2026-09-06; the pins below are now all the Murage
// vendor build (0.45.1-omb.3) with the control-token patch, hashed from its CI build assets. Update pins through a reviewed native end-to-end run.
// The Dockerfile retains the official Linux version.
import { CLOUD_BROWSER_PINS } from "./cloud-home/browser-pins.ts";
export const AGENT_BROWSER_VERSION = "0.45.1";

export interface AgentBrowserReleaseAsset {
  /** `<platform>-<arch>`; Linux adds `-musl` on Alpine-style systems. */
  target: string;
  /** File name on the GitHub release. */
  asset: string;
  sha256: string;
  bytes: number;
  /** A reviewed platform-specific vendor revision; other assets use the upstream version. */
  version?: string;
  /** Exact `--version` text when it differs from `version`. */
  reportedVersion?: string;
  /** Exact release URL for a reviewed vendor build, never a mutable latest URL. */
  url?: string;
}

/** The Murage vendor build of the pinned engine: agent-browser 0.45.1 plus the control-token and session-file-name patches (Windows adds the
 * no-console patch; linux-x64 builds in the glibc 2.28 floor image), one revision for every target (release
 * browser-engine-v0.45.1-omb.3 on FerroxLabs/murage). */
const VENDOR_REVISION = `${AGENT_BROWSER_VERSION}-omb.3`;
function vendorAsset(target: string, bytes: number, sha256: string): AgentBrowserReleaseAsset {
  const revision = VENDOR_REVISION;
  const asset = `agent-browser-${target}-${revision}${target.startsWith("win32") ? ".exe" : ""}`;
  return { target, asset, version: revision, bytes, sha256,
    url: `https://github.com/FerroxLabs/murage/releases/download/browser-engine-v${revision}/${asset}` };
}

const RELEASES = new Map<string, AgentBrowserReleaseAsset>([
  [
    "darwin-arm64",
    vendorAsset("darwin-arm64", 22865040, "dab37f552c33f1b5970a9d8983edafcb612eb06e81a8ae5f45222b87791f8ee1"),
  ],
  [
    "darwin-x64",
    vendorAsset("darwin-x64", 25190948, "8a23b694051109a189cdc5482a07f2916bd399811a99dc6fbc41eadccc8c9d0b"),
  ],
  [
    "linux-arm64",
    vendorAsset("linux-arm64", 23106992, "033f1ba54dab58bdfc8b1ae04a54dc298fcc424a11d8fbb1eab782b720788a43"),
  ],
  [
    "linux-musl-arm64",
    vendorAsset("linux-musl-arm64", 22881176, "520d461cc1ca67e02eaae1c986495d641ddd08c7c746d0e70198db4123b88841"),
  ],
  [
    "linux-musl-x64",
    vendorAsset("linux-musl-x64", 26564080, "941156e9adc1d4bbfe38b226decca9e5032cd55082946f3d6bae1dbba26517e9"),
  ],
  [
    "linux-x64",
    vendorAsset("linux-x64", 26351912, "7ed96768ad5bf458d2361e35dde4e67cffd12caa06cfe31eade47ccc1230551a"), // built in the AlmaLinux 8 floor image
  ],
  [
    "win32-x64",
    vendorAsset("win32-x64", 25596928, "5e2856db4c55a24186a4ddcd0584ae67d83a8322e0f84528e4ad44707ded687f"),
  ],
]);

export function agentBrowserReleaseUrl(asset: AgentBrowserReleaseAsset): string {
  return asset.url ?? `https://github.com/vercel-labs/agent-browser/releases/download/v${AGENT_BROWSER_VERSION}/${asset.asset}`;
}

export function agentBrowserReleaseVersion(asset: AgentBrowserReleaseAsset | null): string {
  return asset?.version ?? AGENT_BROWSER_VERSION;
}

/** THE rule for what `agent-browser --version` may print for an asset: the upstream version (for the Cloud home the one it declares) or that asset's own
 * reviewed vendor version, and nothing else (an older vendor revision must not pass). The launch check and the
 * vendor smoke both call this one function, so they cannot drift apart. */
export function agentBrowserVersionOutputAccepted(output: string, asset: AgentBrowserReleaseAsset | null): boolean {
  return output === `agent-browser ${asset?.reportedVersion ?? AGENT_BROWSER_VERSION}` || output === `agent-browser ${agentBrowserReleaseVersion(asset)}`;
}

/** The asset for this machine, or null where Vercel publishes none. */
export function resolveAgentBrowserReleaseAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  musl = false,
): AgentBrowserReleaseAsset | null {
  if (process.env.MURAGE_CLOUD_ROLE === "home" && platform === "linux" && (arch === "x64" || arch === "arm64") && !musl) {
    return cloudHomeReleaseAsset(arch);
  }
  const key = platform === "linux" && musl ? `linux-musl-${arch}` : `${platform}-${arch}`;
  return RELEASES.get(key) ?? null;
}

/** The reviewed Cloud home asset, which stays on 0.45.0-omb.1 (cloud-home/browser-pins.ts), independent of the current process environment. */
export function cloudHomeReleaseAsset(arch: "x64" | "arm64"): AgentBrowserReleaseAsset {
  const pin = arch === "arm64" ? CLOUD_BROWSER_PINS.arm64 : CLOUD_BROWSER_PINS;
  return { target: `linux-${arch}`, asset: `agent-browser-linux-${arch}`, version: CLOUD_BROWSER_PINS.agentVersion,
    reportedVersion: CLOUD_BROWSER_PINS.agentReportedVersion,
    url: pin.agentUrl, bytes: pin.agentBytes, sha256: pin.agentSha256 };
}
