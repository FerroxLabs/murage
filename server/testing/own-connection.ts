// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One request on a connection of its own (a fresh undici Agent, never a pooled keep-alive socket). Under a held write lock the server's one thread
// is busy with other writers' 1 s synchronous waits, and a pooled socket that had carried earlier requests was closed by the server as the
// next request went out on it ("other side closed", no answer at all; tip1 of q1025-sendid-build-r3, W4). A witnessed send of DESIGN-SENDID-1025
// goes out on a fresh connection so that cause cannot hide its answer. It is one cause, not all: a reset on a fresh connection was also seen
// once, on the base (W4, base1).

import { Agent, fetch } from "undici";

export async function ownConnection(url: string, method: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: any }> {
  // a pool of its own for this one request: nothing it connects with was used before, and it is closed afterwards
  const dispatcher = new Agent();
  try {
    const response = await fetch(url, { method, dispatcher, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  } finally { await dispatcher.close(); }
}
