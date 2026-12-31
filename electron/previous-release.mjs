// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The release this app can go back to in one step, from its own version (app.getVersion(), package.json's version: the one the release
// preparation sets, scripts/release-preparation.mjs). previous-version-ipc.node-test.mjs goes red at a bump until STEP_BACKS has it.

/** Every release this version can prepare a data folder for, and what `memory-downgrade --to` takes for it. No other version is prepared. */
const STEP_BACKS = Object.freeze({ "1.0.2": "10", "1.0.18": "13", "1.0.24": "14", "1.0.25": "15", "1.0.26": "16", "1.0.27": "16", "1.0.28": "16" });

export const stepBackTarget = version => typeof version === "string" && Object.hasOwn(STEP_BACKS, version) ? STEP_BACKS[version] : null;

/** The release right before `version`; null when its number does not say (a new minor version, or no version at all). */
export function previousRelease(version) {
  const [, line, patch] = /^(\d+\.\d+)\.(\d+)(?:[-+].*)?$/.exec(String(version)) ?? [];
  return Number(patch) > 0 ? `${line}.${Number(patch) - 1}` : null;
}

/** The Help menu's releases, newest first: the previous one (when it can be prepared), then the older ones it has always offered. */
export function helpStepBacks(version) {
  const previous = previousRelease(version), older = ["1.0.26", "1.0.25", "1.0.24", "1.0.18", "1.0.2"].filter(release => release !== version);
  if (previous === "1.0.28") older.unshift("1.0.27");
  return stepBackTarget(previous) && !older.includes(previous) ? [previous, ...older] : older;
}
