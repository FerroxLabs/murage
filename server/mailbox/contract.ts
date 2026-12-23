import type { FluxEmailClient } from "../email/flux-email-client.ts";

export type MailReadPort = Pick<FluxEmailClient, "listMessages" | "getMessage" | "getThread">;
