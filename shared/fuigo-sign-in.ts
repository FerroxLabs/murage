// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Fuigo's own ChatGPT and xAI sign-ins in a turn that starts Fuigo in a private home: a bot at No limits, or a folder whose Trust the
// owner forgot. Fuigo (up to 1.0.54) uses a sign-in only from the home it runs in: its store refuses a linked folder, and a copy would
// sign the owner out of the real one at the first renewal. Until Fuigo can be told where the store is, that turn is refused before
// anything is sent. Any other turn runs on the owner's own Fuigo home, where these models work.
export const FUIGO_SIGN_IN_SENTENCES = {
  chatgpt: "Fuigo's own ChatGPT sign-in doesn't work here yet. Choose Codex, a GPT model under Flux Router, or a ChatGPT plan model.",
  xai: "Fuigo's own xAI sign-in doesn't work here yet. Choose a Grok model under Flux Router, or a Grok plan model.",
} as const;
export type FuigoSignIn = keyof typeof FUIGO_SIGN_IN_SENTENCES;

/** Which of Fuigo's sign-ins a Fuigo model id runs on (`chatgpt/<model>`, `xai/<model>`), or null. */
export function fuigoSignInOf(model: string | null | undefined): FuigoSignIn | null {
  const at = model?.indexOf("/") ?? -1;
  const name = at > 0 ? model!.slice(0, at) : "";
  return Object.hasOwn(FUIGO_SIGN_IN_SENTENCES, name) ? name as FuigoSignIn : null;
}
