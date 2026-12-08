/**
 * Provenance for a bot that arrived from a bot package.
 *
 * The harness writes this once at install time and never re-derives it, so
 * it is the only record of which listing an assistant came from and which
 * connected services that listing said the job depends on. It reaches the
 * renderer on GET /api/bots, on the import response and on every SSE bot
 * frame, which is why the shape lives here rather than in the store: the
 * server persists it, the client renders it, and one declaration is what
 * keeps the two from drifting apart.
 *
 * Declaring a required app is NEVER a grant. The apps here describe the
 * shape of the assistant's job; authorization lives entirely in the
 * workspace's connections.
 */

/** One connected service a package declares its assistant's work depends on.
 * `optional` marks a service the job degrades without rather than fails. */
export interface InstalledPackageRequiredApp {
  slug: string;
  label: string;
  reason: string;
  optional?: boolean;
}

export interface InstalledPackageMetadata {
  importRequestId?: string;
  /** Imported intent only; neither field grants authority or active team membership. */
  sourceRole?: "individual" | "member" | "leader" | "chief";
  sourceTeam?: string;
  id: string;
  name: string;
  release: string;
  requiredApps: InstalledPackageRequiredApp[];
  /** Bot email (BOT-EMAIL-MURAGE-109 section 7): the package said this bot had an address where it came from. Never an address, never
   *  a grant: email starts off and the bot's Email section offers to give it one. */
  emailIntent?: "was-on";
}
