// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

const site = "https://murage.ai";
const page = site + "/cloud";
const consent = "Email me when my Murage Cloud place is ready, and when Team and Business plans open";
const privacy = "One short email now to confirm, then only those. No launch date until there is a real one.";

// The public form has a build-specific Next action. Read only static first-party assets, never execute site code.
async function formAction(options) {
  const response = await fetch(page, options);
  if (!response.ok) return;
  const html = await response.text();
  const form = html.match(/<section id="waitlist"[^>]*>([\s\S]*?)<\/section>/)?.[1];
  if (!form?.includes(`>${consent}</label>`) || !form.includes(`>${privacy}</p>`)) return;

  // Page-specific chunks follow the shared runtime.
  const chunks = [...html.matchAll(/<script src="(\/_next\/static\/chunks\/[\w-]+\.js)(?:\?[^"]*)?"/g)];
  for (const [, path] of chunks.slice(-40).reverse()) {
    const script = await fetch(site + path, options);
    if (!script.ok) return;
    const action = (await script.text()).match(/\.createServerReference\)\("([a-f0-9]{42})",[^()";]{1,160},"joinCloudWaitlist"\)/);
    if (action) return action[1];
  }
}

export async function joinCloudWaitlist(...args) {
  const [email] = args;
  if (args.length !== 1 || typeof email !== "string" || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "invalid";
  const options = { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(25_000) };
  try {
    const action = await formAction(options);
    if (!action) return "error";
    const response = await fetch(page, {
      ...options, method: "POST",
      headers: { Accept: "text/x-component", "Next-Action": action, "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify([{ email, source: "cloud" }]),
    });
    if (response.status === 429) return "rate-limited";
    if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "text/x-component") return "error";
    // Only the result referenced by the action envelope can confirm the write.
    const rows = (await response.text()).split("\n");
    const envelope = JSON.parse(rows.find(row => row.startsWith("0:")).slice(2));
    const id = /^\$@([a-f0-9]+)$/.exec(envelope.a)?.[1];
    if (!id) return "error";
    const result = JSON.parse(rows.find(row => row.startsWith(id + ":")).slice(id.length + 1));
    if (result.validationErrors) return "invalid";
    const status = result.data?.status;
    return !result.serverError && (status === "joined" || status === "rate-limited") ? status : "error";
  } catch {
    return "error";
  }
}
