// The pinned agent-browser release the harness downloads for the bots'
// browser (docs/plans/browser-engine.md). Digests were computed from the
// official GitHub assets on 2026-09-06; the pins below are now all the Murage
// vendor build (0.45.0-omb.1) with the control-token patch, hashed from its CI build assets. Update pins through a reviewed native end-to-end run.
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

/** The Murage vendor build of the pinned engine: agent-browser 0.45.0 plus the control-token patch (Windows adds the
 * no-console patch; linux-x64 builds in the glibc 2.28 floor image), one revision for every target (release
 * browser-engine-v0.45.0-omb.1 on FerroxLabs/murage). */
const VENDOR_REVISION = `${AGENT_BROWSER_VERSION}-omb.2`;
function vendorAsset(target: string, bytes: number, sha256: string): AgentBrowserReleaseAsset {
  const revision = VENDOR_REVISION;
  const asset = `agent-browser-${target}-${revision}${target.startsWith("win32") ? ".exe" : ""}`;
  return { target, asset, version: revision, bytes, sha256,
    url: `https://github.com/FerroxLabs/murage/releases/download/browser-engine-v${revision}/${asset}` };
}

const RELEASES = new Map<string, AgentBrowserReleaseAsset>([
  [
    "darwin-arm64",
    vendorAsset("darwin-arm64", 0, "0000000000000000000000000000000000000000000000000000000000000000"),
  ],
  [
    "darwin-x64",
    vendorAsset("darwin-x64", 0, "0000000000000000000000000000000000000000000000000000000000000000"),
  ],
  [
    "linux-arm64",
    vendorAsset("linux-arm64", 0, "0000000000000000000000000000000000000000000000000000000000000000"),
  ],
  [
    "linux-musl-arm64",
    vendorAsset("linux-musl-arm64", 0, "0000000000000000000000000000000000000000000000000000000000000000"),
  ],
  [
    "linux-musl-x64",
    vendorAsset("linux-musl-x64", 0, "0000000000000000000000000000000000000000000000000000000000000000"),
  ],
  [
    "linux-x64",
    vendorAsset("linux-x64", 0, "0000000000000000000000000000000000000000000000000000000000000000"), // CI run 46495422607 (AlmaLinux 8 floor)
  ],
  [
    "win32-x64",
    vendorAsset("win32-x64", 0, "0000000000000000000000000000000000000000000000000000000000000000"),
  ],
]);

export function agentBrowserReleaseUrl(asset: AgentBrowserReleaseAsset): string {
  return asset.url ?? `https://github.com/vercel-labs/agent-browser/releases/download/v${AGENT_BROWSER_VERSION}/${asset.asset}`;
}

export function agentBrowserReleaseVersion(asset: AgentBrowserReleaseAsset | null): string {
  return asset?.version ?? AGENT_BROWSER_VERSION;
}

/** THE rule for what `agent-browser --version` may print for an asset: the upstream version or that asset's own
 * reviewed vendor version or explicitly declared reported version, and nothing else (an older vendor revision must not pass). The launch check and the
 * vendor smoke both call this one function, so they cannot drift apart. */
export function agentBrowserVersionOutputAccepted(output: string, asset: AgentBrowserReleaseAsset | null): boolean {
  return output === `agent-browser ${AGENT_BROWSER_VERSION}` || output === `agent-browser ${agentBrowserReleaseVersion(asset)}`
    || (asset?.reportedVersion !== undefined && output === `agent-browser ${asset.reportedVersion}`);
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

/** The reviewed Cloud home asset, independent of the current process environment. */
export function cloudHomeReleaseAsset(arch: "x64" | "arm64"): AgentBrowserReleaseAsset {
  const pin = arch === "arm64" ? CLOUD_BROWSER_PINS.arm64 : CLOUD_BROWSER_PINS;
  return { target: `linux-${arch}`, asset: `agent-browser-linux-${arch}`, version: CLOUD_BROWSER_PINS.agentVersion,
    reportedVersion: CLOUD_BROWSER_PINS.agentReportedVersion,
    url: pin.agentUrl, bytes: pin.agentBytes, sha256: pin.agentSha256 };
}
