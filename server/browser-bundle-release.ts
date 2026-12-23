// Reviewed vendor assets, downloaded and hashed on 2026-09-07. Update all
// pins together and run each platform's packaged, offline browser smoke test.
// This is Chromium's headless shell, not full Chrome (which includes Widevine).
import { join } from "node:path";
import { CLOUD_BROWSER_PINS } from "./cloud-home/browser-pins.ts";
import {
  agentBrowserReleaseUrl,
  agentBrowserReleaseVersion,
  resolveAgentBrowserReleaseAsset,
} from "./browser-engine-release.ts";

export const CHROME_VERSION = "158.0.8127.107";
export const SUPPORTED_BROWSER_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"] as const;
export type BrowserBundleTarget = typeof SUPPORTED_BROWSER_TARGETS[number];

const CHROME_ASSETS = {
  "darwin-arm64": { platform: "mac-arm64", bytes: 105065585, sha256: "9ab7c86e4bee7ad5d0d6ae4eb7f23ebf82392cb404ed1e92664095bd152265e7", executableSha256: "6eb299c93fa56dadeb201176422b8acd3c48e26e68a42e123cec2ba8bf320285" },
  "darwin-x64": { platform: "mac-x64", bytes: 111826542, sha256: "342b6f94805bc36cfd19118e34991d8416956d79189cf027c6c1fd74d75b91b7", executableSha256: "2e9bd467bc59c3444fe5256cb729ffbedd5fe3eccd85e42642808a62b17b365c" },
  "linux-x64": { platform: "linux64", bytes: 132004236, sha256: "a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af", executableSha256: "b47c4d3973e01c41a2cd72b36e44c9140c364fa44739e6cc59faea3c3e769614" },
  "win32-x64": { platform: "win64", bytes: 129064493, sha256: "8d16d67cab7cd6a45a90af8cb56446c02afad7e5d6f2e3741f026054607b7de8", executableSha256: "aee9722746aeb07693b43bde860e393ef4f1507bc39508676ab24cbdc8b88f9c" },
} as const;

export function browserBundleSpec(target: string) {
  // linux-arm64 exists only for Cloud homes (MURAGE_CLOUD_ROLE=home); there is
  // no desktop arm64 Linux browser, so the desktop table stays unchanged.
  const cloudRole = process.env.MURAGE_CLOUD_ROLE === "home";
  const homeArm = cloudRole && target === "linux-arm64";
  if (!Object.hasOwn(CHROME_ASSETS, target) && !homeArm) throw new Error(`Unsupported desktop browser target: ${target}`);
  const home = cloudRole && (target === "linux-x64" || homeArm);
  const version = home ? CLOUD_BROWSER_PINS.chromeVersion : CHROME_VERSION;
  const arm = CLOUD_BROWSER_PINS.arm64;
  const pinned = homeArm
    ? { platform: "linux-arm64", bytes: arm.chromeBytes, sha256: arm.chromeSha256, executableSha256: arm.chromeExecutableSha256 }
    : home ? { platform: "linux64", bytes: CLOUD_BROWSER_PINS.chromeBytes, sha256: CLOUD_BROWSER_PINS.chromeSha256, executableSha256: CLOUD_BROWSER_PINS.chromeExecutableSha256 } : CHROME_ASSETS[target as BrowserBundleTarget];
  const [platform, arch] = target.split("-");
  const engine = resolveAgentBrowserReleaseAsset(platform as NodeJS.Platform, arch)!;
  const suffix = platform === "win32" ? ".exe" : "";
  const directory = `chrome-headless-shell-${pinned.platform}`;
  return {
    schemaVersion: 1,
    target,
    engine: {
      version: agentBrowserReleaseVersion(engine),
      asset: engine.asset,
      url: agentBrowserReleaseUrl(engine),
      bytes: engine.bytes,
      sha256: engine.sha256,
      executable: `agent-browser${suffix}`,
    },
    chrome: {
      version,
      asset: `${directory}.zip`,
      url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/${pinned.platform}/${directory}.zip`,
      bytes: pinned.bytes,
      sha256: pinned.sha256,
      executableSha256: pinned.executableSha256,
      executable: `chrome/${directory}/chrome-headless-shell${suffix}`,
      license: `chrome/${directory}/LICENSE.headless_shell`,
      about: `chrome/${directory}/ABOUT`,
    },
  };
}

/** bundleDirectory is the target's directory, e.g. Resources/browser-engine. */
export function browserBundlePaths(bundleDirectory: string, target: string) {
  const spec = browserBundleSpec(target);
  return {
    directory: bundleDirectory,
    manifest: join(bundleDirectory, "manifest.json"),
    engine: join(bundleDirectory, spec.engine.executable),
    chrome: join(bundleDirectory, spec.chrome.executable),
    licenses: join(bundleDirectory, "licenses"),
  };
}
