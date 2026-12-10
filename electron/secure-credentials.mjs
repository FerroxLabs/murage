// Reading the OS-encrypted credential store (credentials.bin via safeStorage).
//
// The whole point of this module is one distinction main.mjs used to lose:
//
//   empty        the store was read, and the user has saved nothing
//   ok           the store was read, here is what is in it
//   unavailable  the store could NOT be read — we know nothing
//
// Those first two are facts. The third is ignorance, and it must not be
// spelled the same way as "empty": a caller that cannot tell them apart
// starts the app as though the user had never connected anything, and — far
// worse — registers a fresh installation over the top of the real one.
//
// macOS says "temporarily unavailable. Please try again." for a keychain that
// is merely busy at that instant, which is exactly what happens when the app
// asks a few hundred milliseconds too early. So we try again, briefly, before
// admitting ignorance.
export const CREDENTIAL_READ_DELAYS_MS = [100, 200, 400, 800];

/** Forward one serialized credential update while keeping it visible to the
 * shutdown and recovery drains until it settles. Options such as
 * `skipUnchanged` pass through untouched; the state decides what they mean. */
export async function trackedCredentialUpdate(state, writes, derive, afterPersist, options) {
  const write = state.update(derive, afterPersist, options);
  writes.add(write);
  try {
    return await write;
  } finally {
    writes.delete(write);
  }
}

/** Why the store could not be read, in a closed set: the log line, the server
 * and the banner all key off these words, never off the raw OS message (which
 * may carry paths). `unknown` is the honest fallback. */
export const CREDENTIAL_CAUSE_WORDS = {
  locked: "the keychain or keyring is locked",
  denied: "the operating system denied access to the credential store",
  missing: "no keychain or keyring service is available, or its entry is missing",
  timeout: "the credential store did not answer in time",
  corrupt: "the saved credentials file could not be decoded",
  unknown: "the credential store failed for a reason the system did not name",
};

export function classifyCredentialFailure(text) {
  const t = String(text ?? "").toLowerCase();
  if (/locked|interaction (is )?not allowed|user interaction|keyring.*(lock|unlock)|unlock/.test(t)) return "locked";
  if (/timed? ?out|timeout|etimedout|temporarily unavailable|try again|busy/.test(t)) return "timeout";
  if (/denied|not permitted|eacces|eperm|not authori[sz]ed|cancell?ed by the user|user cancel/.test(t)) return "denied";
  if (/enoent|no such file|not found|no (keychain|keyring|secret ?service)|backend.*unavailable|credential store is unavailable|not available/.test(t)) return "missing";
  return "unknown";
}

/** A bounded, path-free form of the OS message for the LOG line only (never env, route or banner): names and codes stay, file paths and long text do not. */
export function scrubbedOsDetail(raw) {
  return String(raw ?? "")
    .replace(/(?:[A-Za-z]:)?[\\/][^\s"'`;,)]*/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** The closed cause word and the plain-words log line for an "unavailable" read result. Known causes never carry raw OS text; `unknown` adds a bounded, path-scrubbed detail so the log still says what the OS said. */
export function describeCredentialStoreFailure(result) {
  const cause = result?.cause in CREDENTIAL_CAUSE_WORDS ? result.cause : "unknown";
  const detail = cause === "unknown" ? scrubbedOsDetail(result?.error) : "";
  return { cause, logLine: `credential store unreadable after retries: ${CREDENTIAL_CAUSE_WORDS[cause]} (cause ${cause})${detail ? ` [os: ${detail}]` : ""}; saved keys are not loaded this launch` };
}

/** Write the plain-words line for an "unavailable" read result through `log` and return the cause word. */
export function reportCredentialStoreFailure(result, log) {
  const { cause, logLine } = describeCredentialStoreFailure(result);
  log(logLine);
  return cause;
}

const message = (error) => (error instanceof Error ? error.message : String(error));

export async function readSecureCredentials({
  exists,
  isAvailable,
  readFile,
  decrypt,
  sleep,
  delays = CREDENTIAL_READ_DELAYS_MS,
}) {
  if (!exists()) return { status: "empty", credentials: {} };

  let lastError = "the operating-system credential store is unavailable";
  let lastCause = "missing";
  // delays.length retries AFTER the first attempt
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    try {
      if (!(await isAvailable())) {
        lastError = "the operating-system credential store is unavailable";
        lastCause = "missing";
        continue;
      }
      const decrypted = await decrypt(readFile());
      const text = typeof decrypted === "string" ? decrypted : decrypted?.result;
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { status: "unavailable", credentials: {}, error: "the credential store is not readable", cause: "corrupt" };
        }
        return { status: "ok", credentials: parsed };
      } catch {
        // Corruption is not a timing problem; retrying only delays the
        // report. It is still ignorance, never emptiness.
        return { status: "unavailable", credentials: {}, error: "the credential store is not readable", cause: "corrupt" };
      }
    } catch (error) {
      lastError = message(error);
      lastCause = classifyCredentialFailure(lastError);
    }
  }
  return { status: "unavailable", credentials: {}, error: lastError, cause: lastCause };
}
