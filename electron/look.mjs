// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";

// A data URL or a loopback response cannot link to the packaged file.
export function windowStyles() {
  return readFileSync(new URL("./look.css", import.meta.url), "utf8");
}

export function mark(tone, shape) {
  return `<span class="mark ${tone}" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${shape}</svg></span>`;
}

export const flame = `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="#ff6b35"><path d="M9 0c2 5 0 7-2 10L5 7c0 3-3 5-2 10a9 9 0 0 0 18-2c0-4-2-7-4-9l-1 3c-1-4-4-7-7-9"/><path stroke="white" stroke-width="2" d="M10 14v2m4-2v2"/></svg>`;
