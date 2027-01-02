/** Profile input limits shared by every web and server write surface. */
export const BOT_PROFILE_LIMITS = {
  name: 100,
  title: 200,
  description: 8_000,
  /** The voice note, not a second brief. `description` already reaches the
   * model verbatim on every turn — but it is also what a Chief of Staff, the
   * avatar prompt, the team manifest and the project scout read when they
   * decide who does the work. "Be snarky" does not belong in any of those.
   * `persona` is appended to the persona string and read by NOTHING else, and
   * the small cap is the design: a person who cannot write a full brief of
   * voice writes a voice note instead of a second brief. */
  persona: 280,
  voice: 200,
} as const;

/** Export every editable brief and keep older descriptions round-trippable. */
export const BOT_DESCRIPTION_PORTABLE_MAX = Math.max(BOT_PROFILE_LIMITS.description, 100_000);
