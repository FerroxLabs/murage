// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs

export type PublishErrorCode =
  | "outside" | "no-folder" | "symlink" | "not-a-file" | "no-index" | "too-many-files" | "too-large" | "bad-name" | "bad-id"
  | "reconnect" | "rate-limited" | "host-down" | "name-taken" | "not-found" | "not-live" | "declined" | "unanswered" | "cancelled" | "changed" | "not-yours";

/** An error whose text is fixed here and written for the owner. It never carries
 * an upstream response body or a credential. */
export class PublishError extends Error {
  readonly code: PublishErrorCode;
  /** The request was sent, but nobody knows whether it was carried out: no answer, a server fault, or an answer that cannot be read. */
  readonly unconfirmed: boolean;
  constructor(code: PublishErrorCode, message: string, unconfirmed = false) { super(message); this.name = "PublishError"; this.code = code; this.unconfirmed = unconfirmed; }
}
