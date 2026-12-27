// Local updater files only. No publisher is registered with electron-builder.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';

export async function writeAppUpdate(context, resources) {
  const packager = context.packager;
  if (!packager) return; // Partial resource-validation fixtures are not packages.
  if (packager.config.publish !== null) throw new Error('builder publishing must be disabled');
  const qualification = packager.config.extraMetadata?.murageQualification === true;
  let feed;
  if (qualification) {
    const url = new URL(process.env.MURAGE_QUALIFICATION_FEED_URL);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('invalid qualification feed URL');
    feed = { provider: 'generic', url: url.href, channel: 'latest', updaterCacheDirName: 'murage-qualification-updater' };
  } else {
    feed = { provider: 'github', owner: 'FerroxLabs', repo: 'murage-releases', updaterCacheDirName: packager.appInfo.updaterCacheDirName };
  }
  if (context.electronPlatformName === 'win32' && packager.isForceCodeSigningVerification) {
    const publisherName = await (await packager.signingManager.value).computedPublisherName.value;
    if (publisherName != null) feed.publisherName = publisherName;
  }
  writeFileSync(join(resources, 'app-update.yml'), stringify(feed));
}

// electron-updater compares minimumSystemVersion with os.release(), which on a
// Mac is the Darwin kernel version (macOS 13 = Darwin 22), not the macOS one.
// macOS 11-15 are Darwin 20-24; macOS 26 is Darwin 25 and minor releases do not
// map one to one, so any other floor is refused rather than guessed.
export function macFeedMinimumSystemVersion(configuration) {
  const floor = /^(1[1-5])(?:\.0){0,2}$/.exec(String(configuration?.mac?.minimumSystemVersion ?? ''));
  if (!floor) throw new Error('mac.minimumSystemVersion ("11.0" to "15.0") is required for latest-mac.yml');
  return `${Number(floor[1]) + 9}.0.0`;
}

const NOTES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'release-notes');

// afterAllArtifactBuild receives final installer paths, including both Mac
// architectures. Stapling later refreshes their hashes with regenerate-mac-feed.
// A Windows build's zip has the Mac zip's name (Murage-<version>-x64.zip): it is
// a Mac payload only when the builder made Mac targets, so a Windows-only build
// (the sealed signing driver: nsis + zip) neither writes latest-mac.yml nor
// needs a Mac floor. A caller without platformToTargets keeps the Mac reading.
export default function writeUpdateFeeds(result) {
  const platforms = result.platformToTargets ? [...result.platformToTargets.keys()].map(platform => platform.name) : ['mac'];
  const groups = new Map();
  for (const file of result.artifactPaths) {
    const name = basename(file);
    const feed = /\.dmg$/.test(name) || (name.endsWith('.zip') && platforms.includes('mac')) ? 'latest-mac.yml' :
      name.endsWith('-setup.exe') ? 'latest.yml' : /\.(?:AppImage|deb)$/.test(name) ? 'latest-linux.yml' : null;
    if (!feed) continue;
    const files = groups.get(feed) ?? [];
    files.push({ url: name, sha512: createHash('sha512').update(readFileSync(file)).digest('base64'), size: statSync(file).size });
    groups.set(feed, files);
  }
  for (const [feed, files] of groups) {
    // The legacy fallback must select an updater payload (zip, NSIS, AppImage).
    files.sort((a, b) => Number(/\.(?:dmg|deb)$/.test(a.url)) - Number(/\.(?:dmg|deb)$/.test(b.url)) || a.url.localeCompare(b.url));
    const versions = new Set(files.map(file => /^Murage-(\d+\.\d+\.\d+)-/.exec(file.url)?.[1]));
    if (versions.size !== 1 || versions.has(undefined)) throw new Error('update artifacts must have one canonical version');
    const info = {version: [...versions][0], files, path: files[0].url, sha512: files[0].sha512, releaseDate: new Date().toISOString()};
    // The update card's "What's new" lines come from the feed (electron/release-notes-text.mjs). A build without notes has none.
    const notes = join(NOTES_DIR, `${info.version}.md`);
    if (existsSync(notes)) info.releaseNotes = readFileSync(notes, 'utf8');
    if (feed === 'latest-mac.yml') info.minimumSystemVersion = macFeedMinimumSystemVersion(result.configuration);
    writeFileSync(join(result.outDir, feed), stringify(info));
  }
  // Do not return artifact paths: the builder could hand them to a publisher.
}
