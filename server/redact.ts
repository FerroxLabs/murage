// Adapted from OpenMausBot (Apache-2.0, see NOTICE).
// Native protocol logs keep field names and lengths for diagnosis.
import { isSecretName, mask, redactText } from "../shared/redact.ts";

export * from "../shared/redact.ts";

/** A JSON tool error can carry credential names with numeric or object values. */
export function redactToolErrorText(text: string): string {
  if (!/^\s*[[{]/.test(text)) return redactText(text, "shared");
  let json: unknown;
  try { json = JSON.parse(text); } catch { return redactText(text, "shared"); }
  try {
    return JSON.stringify(json, (key, value: unknown) => {
      if (isSecretName(key)) return typeof value === "string" ? mask(value) : "«redacted»";
      return typeof value === "string" ? redactText(value, "shared") : value;
    });
  } catch { return "«redacted»"; }
}

/** `redactSecrets` for machine sinks: every string leaf, the depth fallback and
 * env-array values go through `redactSecretsForSink`. */
export function redactSecretsForSinkWalk(input: unknown): unknown {
  return redactWalk(input, 0, false, true);
}

/** Deep copy with credential VALUES replaced. Handles the two shapes that
 * actually carry them: a plain object of env vars ({KEY: "v"}) and the ACP
 * wire shape (env: [{name, value}]). Anything unrecognised is copied as-is. */
/** How deep the structural walk goes before it stops descending.
 *
 * Twelve is far past any real provider payload. What matters is what happens
 * AT the limit: see below. */
const MAX_DEPTH = 12;

/** Approval cards show the owner what is asked, so a name-shaped key with a
 * short plain value ({token: "USDC"}) stays readable; the text rules still
 * catch real credentials. These names are always masked. */
const ALWAYS_MASK_NAMES = new Set(["password", "passphrase", "passwd", "pwd", "pin", "secret", "authorization", "cookie"]);
const CARD_NAME_MIN_VALUE = 8;

export function redactSecretsForCard(input: unknown): unknown {
  return redactWalk(input, 0, true);
}

export function redactSecrets(input: unknown, depth = 0): unknown {
  return redactWalk(input, depth, false);
}

function redactWalk(input: unknown, depth: number, card: boolean, sink = false): unknown {
  const secretName = (name: string, value: string) =>
    isSecretName(name) && (!card || ALWAYS_MASK_NAMES.has(name.toLowerCase()) || value.length >= CARD_NAME_MIN_VALUE);
  const audience = sink ? "sink" : "shared";
  if (typeof input === "string") return redactText(input, audience);
  if (input === null || typeof input !== "object") return input;
  if (depth > MAX_DEPTH) {
    // FAIL CLOSED. This used to `return input`, which handed the entire
    // remaining subtree back unscrubbed — `{token: "…"}` nested thirteen deep
    // was written verbatim into ~/.murage/events/*.ndjson, the file people
    // paste into bug reports. Exhausting a traversal budget is not evidence
    // that the subtree is safe.
    //
    // The content pass still runs over the serialised form, so a credential
    // down here is masked and the shape stays legible for debugging.
    // Serialisation can throw on a cycle or a BigInt; that is exactly the
    // case where guessing is worst, so it collapses to a marker.
    try {
      return redactText(JSON.stringify(input) ?? "", audience);
    } catch {
      return "«redacted: unserialisable subtree past depth budget»";
    }
  }

  if (Array.isArray(input)) {
    return input.map((item) => {
      // ACP env entries: {name: "MURAGE_COMMS_TOKEN", value: "…"}
      if (
        item !== null &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof (item as { name?: unknown }).name === "string" &&
        typeof (item as { value?: unknown }).value === "string"
      ) {
        const entry = item as { name: string; value: string } & Record<string, unknown>;
        // Scrub the WHOLE entry first, then decide about `value`.
        //
        // This used to spread `{...entry}` and rewrite only `value`, so every
        // other property rode through untouched — and the shortcut is not
        // limited to ACP env arrays, it fires on ANY array element that
        // happens to have string `name` and `value`. An element like
        // `{name, value, authorization: "Bearer …", metadata: {password}}`
        // therefore defeated the only scrub standing between a provider
        // payload and the on-disk log.
        const scrubbed = redactWalk({ ...entry }, depth + 1, card, sink) as Record<string, unknown>;
        // A non-secret-shaped name (a custom env var, a feature flag) does
        // not clear the value of suspicion — the same content pass every
        // other string in this tree gets is what catches a credential
        // someone stashed under an ordinary-looking name.
        return {
          ...scrubbed,
          value: secretName(entry.name, entry.value) ? mask(entry.value) : redactText(entry.value, audience),
        };
      }
      return redactWalk(item, depth + 1, card, sink);
    });
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === "string" && secretName(key, value)) {
      out[key] = mask(value);
      continue;
    }
    // any other string may still CONTAIN a credential (a command line, a
    // header value, a bot's reply) — the content pass catches those
    out[key] = redactWalk(value, depth + 1, card, sink);
  }
  return out;
}
