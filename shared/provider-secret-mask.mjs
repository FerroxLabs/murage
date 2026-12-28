// Vendor additions have one vocabulary for server logs, turn detection and
// feedback. Patterns identify credentials for redaction, not API validation.
// Prefixes follow the vendors' public documentation; the floors below are
// redaction precision choices, not promised credential validation formats.
// Contiguous provider shapes adapted from OpenMausBot (Apache-2.0, see NOTICE).
export const KEY_PREFIXES = Object.freeze([
  /\bpypi-AgE[A-Za-z0-9_-]{82,}/g, // pypi and testpypi api tokens (macaroons)
  /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // sendgrid api keys
  /\bom[dg]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // desktop device and model-only credentials
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, // anthropic / openai
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, // stripe secret and restricted keys
  /\bxai-[A-Za-z0-9_-]{20,}/g, // xai (grok)
  /\bgsk_[A-Za-z0-9]{40,}/g, // groq
  /\bcsk-[A-Za-z0-9]{32,}/g, // cerebras
  /\bLLM\|\d{6,}\|[A-Za-z0-9_-]{16,}/g, // meta model api
  /\bhf_[A-Za-z0-9]{30,}/g, // hugging face
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // github classic
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g, // github fine-grained
  /\bgl(?:pat|dt|rtr?)-[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g, // gitlab personal, deploy and runner tokens (routable ones carry .-parts)
  /\bxox[abposr]-[A-Za-z0-9-]{20,}/g, // slack
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g, // slack app-level (socket mode) tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS long-term access key ID
  /\bAIza[0-9A-Za-z_-]{30,}/g, // google api key
  /\bnpm_[A-Za-z0-9]{20,}/g, // npm
  /\bntn_[A-Za-z0-9]{46}(?![A-Za-z0-9_-])/g, // notion integration tokens
  /\bpplx-[A-Za-z0-9]{48}(?![A-Za-z0-9_-])/g, // perplexity api keys
  /\bwhsec_[A-Za-z0-9_-]{20,}/g, // webhook secrets, alone or in an automation's address
  /\bbak_[A-Za-z0-9_-]{20,}/g, // Bot API keys
  /\bsk_[a-f0-9]{32,}(?![A-Za-z0-9_-])/g, // elevenlabs api keys (lowercase hex; stripe's sk_live_ and sk_test_ are above)
  /\bya29\.(?:[A-Za-z0-9]{1,2}\.)?[A-Za-z0-9_-]{20,}/g, // google oauth access tokens (service accounts carry a short part first)
]);

// The strict turn scanner accepts folded SendGrid and short/folded PyPI forms
// and extends these matches through their original scalar tails.
const FOLDED_PREFIXES = [
  /\bSG\.[A-Za-z0-9_-]{22}\.[ \t]*(?:\r?\n[ \t]*)?[A-Za-z0-9_-]{43,}/g,
  /\bpypi-[A-Za-z0-9_-]{16,}(?:\r?\n[ \t]*[A-Za-z0-9_-]+)?/g,
];
export const TURN_PROVIDER_PATTERN = new RegExp(
  [...FOLDED_PREFIXES, ...KEY_PREFIXES].map(rule => rule.source).join("|"), "g",
);

const FOLD = String.raw`\r?\n[ \t]*`;
const ALNUM = "[A-Za-z0-9]";
/** A bounded lookahead counts material across line wraps. The body
 * consumes disjoint alphanumeric runs separated by LF/CRLF and optional indentation.
 * Prefixes contain punctuation outside ALNUM, so failed candidates cannot
 * repeatedly rescan the same suffix. No nested ambiguous repetitions. */
function foldedValue(chars, minimum) {
  return String.raw`(?=(?:${chars}(?:${FOLD})?){${minimum - 1}}${chars})${chars}+(?:${FOLD}${chars}+)*`;
}
const insensitive = s => s.replace(/[A-Za-z]/g, c => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const sessionNames = ["AWS_SESSION_TOKEN", "AWS_SECURITY_TOKEN", "SessionToken", "X-Amz-Security-Token"].map(insensitive).join("|");
export const VENDOR_SECRET_RULES = Object.freeze([
  // Wrapped IDs omit a trailing boundary so completion probes can append
  // material while deciding whether to hold an unfinished stream value.
  ["AWS_WRAPPED_ACCESS_KEY_ID", new RegExp(String.raw`\b(?:AKIA|ASIA)(?=[A-Z0-9]{0,15}${FOLD})(?:${FOLD})?(?:[A-Z0-9](?:${FOLD})?){15}[A-Z0-9]`, "g")],
  ["AWS_ACCESS_KEY_ID", new RegExp(String.raw`\b(?:AKIA|ASIA)(?:[A-Z0-9](?:${FOLD})?){15}[A-Z0-9](?![A-Za-z0-9_])`, "g")],
  // Neither vendor promises a fixed suffix size. Notion uses a 43-character
  // material floor to preserve long words after the common secret_ spelling;
  // Perplexity uses 32 to preserve short model names.
  ["NOTION_INTEGRATION_TOKEN", new RegExp(String.raw`\b(?:secret_|ntn_)${foldedValue(ALNUM, 43)}`, "g")],
  ["PERPLEXITY_API_KEY", new RegExp(String.raw`\bpplx-${foldedValue(ALNUM, 32)}`, "g")],
  // STS tokens are opaque and variable-length: recognize the AWS field, not
  // arbitrary base64. Capture 1 is the label/separator, which stays visible.
  // Percent escapes cover presigned query values without decoding the text.
  ["AWS_SESSION_TOKEN", new RegExp(String.raw`(\b(?:${sessionNames})["']?[ \t]*[=:][ \t]*["']?)${foldedValue("[A-Za-z0-9+/=_%~-]", 8)}`, "g")],
]);
// Detection sees the original input once. No legacy provider or scalar tail
// participates: those belong exclusively to each caller's release-base pipeline.
export const VENDOR_SECRET_PATTERN = new RegExp(VENDOR_SECRET_RULES.map(([, re]) => re.source).join("|"), "g");
export function vendorSecretValueOffset(match) { return match[1]?.length ?? 0; }
/** Sorted, disjoint original UTF-16 value extents; session labels are excluded. */
export function vendorSecretSpans(text) {
  const spans = [];
  VENDOR_SECRET_PATTERN.lastIndex = 0;
  for (let m; (m = VENDOR_SECRET_PATTERN.exec(text));) {
    spans.push({ start: m.index + vendorSecretValueOffset(m), end: m.index + m[0].length });
  }
  return spans;
}
