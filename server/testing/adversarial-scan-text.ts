// 1.0.26 q1026-exportsecrets (FABLE :15601, MAIN-RULING heartbeat 07:14 (1)): 1 MB of text built to make a
// backtracking rule slow. One long backslash run before "auth" in quotes (run^2 x 4096 steps for a rule that starts with an
// unbounded \\*), then near misses for every secret rule, none of which completes a match.
const NEAR_MISSES = [
  "key= abcdefghijklmnop", "token:\"abcdefghij\"", "x://u:" + "p".repeat(40), "Bearer" + " ".repeat(64) + "abc", "eyJabcdefgh.x", "sk-ab", "AIzaShort",
  "machine a.b login c password", "key=".repeat(32), "\\".repeat(8) + "\"aut", "-----BEGIN RSA PUBLIC KEY-----", "-----END X", "session= x", "LLM|123456 ", "key=1 token=ab1secret=1 passwd=9",
].join(" ") + "\n";

export function adversarialMegabyte(): string {
  const head = "\\".repeat(1500) + "\"auth\"\n";
  return head + NEAR_MISSES.repeat(Math.ceil((1024 * 1024 - head.length) / NEAR_MISSES.length));
}

/** A private key header with no footer, then 1 MB of near-miss footers: the whole-block rule's lazy search. */
export function adversarialKeyMegabyte(): string {
  const miss = "-----END RSA PRIVATE KE\n";
  return ["-----BEGIN", "RSA PRIVATE", "KEY-----"].join(" ") + "\n" + miss.repeat(Math.ceil(1024 * 1024 / miss.length));
}
