export const admissionHeader = "X-Remote-Admission";
export const budget = (op) => op === "ws" ? "UPGRADES" : op === "renew" ? "RENEWALS" : "CONTROLS";

const statuses = {
  invalid: 400, unauthorized: 401, forbidden: 403, block_list_full: 409, endpoint_gone: 409, counter_overflow: 409,
  too_large: 413, limited: 429, retry: 503, logout_unconfirmed: 503,
};

export function response(status, body, extra) {
  const headers = new Headers(extra);
  headers.set("Cache-Control", "no-store");
  if (body !== undefined) headers.set("Content-Type", "application/json");
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
}

export function error(name, retryAfter = null) {
  return response(statuses[name], { error: name }, retryAfter ? { "Retry-After": retryAfter } : undefined);
}
