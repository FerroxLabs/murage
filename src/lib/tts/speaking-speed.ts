// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H64 (Sean, 0.1.63 list; kept 12-09): one speaking speed for the owner, for what they hear inside Murage on this computer. It is the
// playback rate of the client's players with pitch kept, so it is the same for every voice and provider and costs nothing. Voice
// notes sent to chat apps are files the listener plays; the phone app is Mobile's.
export const SPEAKING_SPEED_KEY = "murage-speaking-speed";
export const SPEAKING_SPEEDS = { slower: 0.85, normal: 1, faster: 1.2 } as const;
export type SpeakingSpeed = keyof typeof SPEAKING_SPEEDS;

/** The saved choice; anything else (nothing saved, an old or edited value, no storage) is Normal. */
export function speakingSpeed(): SpeakingSpeed {
  let saved: string | null = null;
  try { saved = globalThis.localStorage?.getItem(SPEAKING_SPEED_KEY) ?? null; } catch { /* private browsing: Normal */ }
  return saved === "slower" || saved === "faster" ? saved : "normal";
}

export function setSpeakingSpeed(speed: SpeakingSpeed): void {
  try { globalThis.localStorage?.setItem(SPEAKING_SPEED_KEY, speed); } catch { /* private browsing keeps Normal */ }
}

/** Every in-app player calls this on its element before it plays. */
export function applySpeakingSpeed(audio: HTMLAudioElement): void {
  const rate = SPEAKING_SPEEDS[speakingSpeed()];
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
  audio.preservesPitch = true;
}
