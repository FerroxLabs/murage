// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openSse } from "../testing/sse.ts";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../../scripts/control-murage.ts";

// Claude Code 2.1.358, captured at CLAUDE_CODE_SHELL_PREFIX with only paths and the command replaced.
const linux = "source /snapshot 2>/dev/null || true && { \\builtin shopt -u extglob failglob || \\builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST NO_RC_QUOTES NO_EQUALS; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && { 'eval' 'case \":${LD_LIBRARY_PATH:-/}:\" in *[:\\;[:cntrl:]][!/]*) __cc_lib_rest=\"${LD_LIBRARY_PATH}:\"; __cc_lib_kept=; __cc_lib_drop=; while :; do case \"$__cc_lib_rest\" in '\"'\"''\"'\"') break;; esac; __cc_lib_size=${#__cc_lib_rest}; __cc_lib_entry=\"${__cc_lib_rest%%[:;[:cntrl:]]*}\"; __cc_lib_rest=\"${__cc_lib_rest#\"$__cc_lib_entry\"?}\"; case $((${#__cc_lib_rest} < __cc_lib_size)) in 0*) __cc_lib_drop=1; break;; esac; case \"$__cc_lib_entry\" in /*|'\"'\"'$ORIGIN'\"'\"'|'\"'\"'$ORIGIN/'\"'\"'*|'\"'\"'${ORIGIN}'\"'\"'|'\"'\"'${ORIGIN}/'\"'\"'*) __cc_lib_kept=\"${__cc_lib_kept:+${__cc_lib_kept}:}$__cc_lib_entry\";; *) __cc_lib_drop=1;; esac; done; case \"$__cc_lib_drop\" in '\"'\"''\"'\"') ;; *) ( LD_LIBRARY_PATH= ) 2>/dev/null && LD_LIBRARY_PATH=\"${__cc_lib_kept:-/dev/null/none}\";; esac; unset -v __cc_lib_rest __cc_lib_kept __cc_lib_entry __cc_lib_size __cc_lib_drop;; esac' 2>/dev/null || :; } && eval {command} < /dev/null && pwd -P >| /tmp/command-cwd";

const mac = "source /snapshot 2>/dev/null || true && { \\builtin shopt -u extglob failglob || \\builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST NO_RC_QUOTES NO_EQUALS; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && { \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && { { \\builtin test -x /fixture/.claude/rm-guard/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/rm && PATH=\"/bin:${PATH-}\" /fixture/.claude/rm-guard/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/rm -f >/dev/null && \\builtin test -x /bin/sh && \\builtin export PATH=/fixture/.claude/rm-guard/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"${PATH:+:$PATH}\" && \\builtin shopt -s checkhash; } 2>/dev/null || :; } && eval {command} < /dev/null && pwd -P >| /tmp/command-cwd";

let fixture: VerificationServer;
let headers: Record<string, string>;
let how: string;
let activeVersion: string;

async function start(version: string) {
  activeVersion = version;
  fixture = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_PERM_INPUT: JSON.stringify({ command: "pwd -P >> runs" }) }, instrumentationSource: `
    process.env.PATH = "/usr/bin:/bin"; process.env.FAKE_CLAUDE_VERSION = "${version}";
    process.env.FAKE_CLAUDE_PERM_RUN_FILE = process.env.MURAGE_DATA_DIR + "/how";
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret, "content-type": "application/json" };
  how = join(fixture.info.dataDir, "how");
}
beforeAll(() => start("2.1.358"), 120_000);
afterAll(async () => { await fixture?.close(); });

async function api(path: string, body?: object) {
  const res = await fetch(fixture.info.url + path, { headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
  const answer = await res.json() as any;
  expect(res.ok, JSON.stringify(answer)).toBe(true);
  return answer;
}

const unknown = "source /snapshot 2>/dev/null || true && : && eval {command}";
for (const [platform, wrapper, action] of [["Mac", mac, "allow"], ["Linux", linux, "allow"], ["Mac", mac, "deny"], ["Late", unknown, "allow"], ["Future", unknown, "allow"], ["Future", unknown, "deny"]]) {
  // Claude sends the Mac and Linux forms on those systems only, so nothing on Windows has to allow them. A refusal is checked everywhere.
  it.skipIf(process.platform === "win32" && (platform === "Mac" || platform === "Linux") && action === "allow")(`${platform === "Future" ? "2.1.999" : "2.1.358"} ${platform} first Bash: one Ask-first row, ${action} once`, async () => {
    if (platform === "Future" && activeVersion !== "2.1.999") {
      await fixture.close();
      await start("2.1.999");
    }
    const { bot } = await api("/api/bots", { name: platform + action, modelSelection: { instanceId: "verification", model: "sonnet" } });
    const cwd = join(fixture.info.dataDir, platform + action);
    mkdirSync(cwd);
    for (const [path, body] of [["", { cwd, computer: "off", browser: false, composio: false }], ["/tasks/" + bot.threadId, { autoApprove: false }]] as const) {
      expect((await fetch(fixture.info.url + "/api/bots/" + bot.id + path, { headers, method: "PATCH", body: JSON.stringify(body) })).ok).toBe(true);
    }
    writeFileSync(how, wrapper.replaceAll("/fixture/", fixture.info.dataDir + "/"));
    const thread = "/api/threads/" + bot.threadId;
    const cards = async () => ((await api(thread + "/messages?limit=100")).messages as any[]).filter(m => m.card?.requestHandle);
    await api("/api/bots/" + bot.id + "/messages", { text: "__fixture_permission_tool__", threadId: bot.threadId });
    await expect.poll(async () => (await cards()).find(m => m.card.requestHandle)?.card.requestHandle, { timeout: 15_000 }).toBeTruthy();
    const [row] = await cards();
    expect.soft(readFileSync(how + ".proof", "utf8")).toBe(platform === "Future" ? "0" : "1");
    const reply = { requestHandle: row.card.requestHandle, action };
    const live = platform === "Late" ? await openSse(fixture.info.url + "/api/events", headers) : undefined;
    const result = await api(thread + "/respond", reply);
    expect(result.outcome).toBe(action === "allow" ? "allowed-once" : "rejected");
    await runControlMurage(["wait", "--bot", bot.id, "--timeout", "10", "--url", fixture.info.url]);
    const file = join(cwd, "runs");
    if (platform === "Late") {
      live!.close();
      expect(existsSync(file)).toBe(false);
      expect.soft(live!.frames.some(f => f.kind === "message.patch" && f.message?.id === row.id && f.message.card?.startFailed)).toBe(true);
      expect.soft((await cards())[0]?.card.startFailed).toBe(true);
      await api("/api/bots/" + bot.id + "/messages", { text: "__fixture_permission_tool__", threadId: bot.threadId });
      await expect.poll(async () => (await cards()).find(m => !m.card.answered)?.card.requestHandle, { timeout: 15_000 }).toBeTruthy();
      const next = (await cards()).find(m => !m.card.answered);
      expect(next.id).not.toBe(row.id);
      expect(existsSync(file)).toBe(false);
      expect((await api(thread + "/respond", { requestHandle: next.card.requestHandle, action })).outcome).toBe("allowed-once");
      await runControlMurage(["wait", "--bot", bot.id, "--timeout", "10", "--url", fixture.info.url]);
      expect(readFileSync(file, "utf8")).toBe(realpathSync(cwd) + "\n");
      expect((await cards()).find(m => m.id === next.id)?.card.startFailed).toBeUndefined();
      return;
    }
    expect({ rows: (await cards()).map(m => m.id), runs: existsSync(file) ? readFileSync(file, "utf8") : "" })
      .toEqual({ rows: [row.id], runs: action === "allow" ? realpathSync(cwd) + "\n" : "" });
  }, 60_000);
}
