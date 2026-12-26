import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const {
  buildDiagnosticsReport,
  collectChannelDiagnostics,
  decodeLogTail,
  diagnosticsFileName,
  formatDesktopCrashRecord,
  installDesktopCrashListeners,
  createRendererMemorySampler,
  readSafeLogTail,
  redactSecretsInLine,
  summarizeSentinel,
  CREDENTIAL_ENV_NAMES,
} = require("./diagnostics.mjs");

describe("channel diagnostics", () => {
  it("exports useful channel health while dropping private fields and raw errors", async () => {
    const requested = [];
    const summary = await collectChannelDiagnostics(async channel => {
      requested.push(channel);
      return { enabled: true, paired: true, pending: 2, uncertain: 1, canReplaceToken: true,
        resumeState: "blocked", error: "PRIVATE_ERROR", deliveryError: "PRIVATE_DELIVERY",
        ownerUserId: "PRIVATE_ID", token: "PRIVATE_TOKEN", resumeMessage: "PRIVATE_MESSAGE",
        nextRetryAt: 123456, invented: true };
    });
    expect(requested).toEqual(["telegram", "slack", "discord"]);
    const report = buildDiagnosticsReport({ channelSummary: summary });
    expect(report).toContain("telegram.pending=2");
    expect(report).toContain("slack.resumeState=blocked");
    expect(report).toContain("discord.canReplaceToken=true");
    expect(report).toContain("telegram.hasError=true");
    expect(report).toContain("telegram.hasDeliveryError=true");
    expect(report).not.toMatch(/PRIVATE_|ownerUserId|nextRetryAt|invented/);
  });
  it("retains healthy channels when one rejects and another returns malformed data", async () => {
    const summary = await collectChannelDiagnostics(async channel => {
      if (channel === "telegram") throw Error("PRIVATE_EXCEPTION");
      return channel === "slack" ? [] : { enabled: false, pending: 0 };
    });
    const report = buildDiagnosticsReport({ channelSummary: summary });
    expect(report).toContain("telegram.available=false");
    expect(report).toContain("slack.available=false");
    expect(report).toContain("discord.available=true");
    expect(report).toContain("discord.pending=0");
    expect(report).not.toContain("PRIVATE_EXCEPTION");
  });
  it("revalidates report input rather than trusting a caller supplied summary", () => {
    const report = buildDiagnosticsReport({ channelSummary: { telegram: {
      available: true, state: "PRIVATE_STATE", resumeState: "PRIVATE_RESUME", pending: -1,
      uncertain: Infinity, rejected: 1.5, enabled: "PRIVATE_VALUE", token: "PRIVATE_TOKEN", hasError: "PRIVATE_ERROR",
    }, PRIVATE_CHANNEL: { available: true } } });
    expect(report).toContain("telegram.available=true");
    expect(report).toContain("telegram.hasError=false");
    expect(report).not.toMatch(/PRIVATE_|pending=|uncertain=|rejected=|enabled=/);
  });
});

// The desktop shell cannot import TypeScript, so its credential list is a
// hand copy of server/workspace-credential-env.ts WORKSPACE_CREDENTIAL_ENV
// (re-exported by server/config.ts). This test is the
// drift alarm: a name added server-side without updating the copy here would
// otherwise ship an unredacted export path.
describe("credential env parity with server/workspace-credential-env.ts", () => {
  it("matches WORKSPACE_CREDENTIAL_ENV exactly", () => {
    const config = readFileSync(new URL("../server/workspace-credential-env.ts", import.meta.url), "utf8");
    const match = config.match(/WORKSPACE_CREDENTIAL_ENV = \[([\s\S]*?)\] as const/);
    expect(match).not.toBeNull();
    const names = [...match[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]);
    expect(CREDENTIAL_ENV_NAMES).toEqual(names);
    for (const key of ["MURAGE_DISCORD_BOT_TOKEN","MURAGE_SLACK_APP_TOKEN","MURAGE_SLACK_BOT_TOKEN"]) {
      for (const value of ["channel-private-canary",'"channel private canary"']) {
        const masked=redactSecretsInLine(`${key}=${value}`);
        expect(masked).toContain("redacted");
        expect(masked).not.toContain("channel-private-canary");
        expect(masked).not.toContain("channel private canary");
      }
    }
  });
});

it("masks a bare voice or model key in the log tail", () => {
  for (const key of ["s" + "k_" + "0fa1b2c3d4e5".repeat(4), "gs" + "k_" + "Ab3Cd5Ef7Gh9".repeat(4)]) {
    expect(redactSecretsInLine(`voice failed for ${key} (401)`)).toBe(`voice failed for «redacted ${key.length} chars» (401)`);
  }
  expect(redactSecretsInLine("sk_buff and sk_test_ stay")).toBe("sk_buff and sk_test_ stay");
});

it("redacts nested provider banks and private commit credentials", () => {
  const bank = JSON.stringify([{ id: "fixture", key: "opaque-provider-value" }]);
  for (const line of [
    `MURAGE_MODEL_PROVIDER_CONNECTIONS=${bank}`,
    `MURAGE_MODEL_PROVIDER_CONNECTIONS='${bank}' trailing metadata`,
    JSON.stringify({ MURAGE_MODEL_PROVIDER_CONNECTIONS: bank }),
  ]) {
    expect(redactSecretsInLine(line)).not.toContain("opaque-provider-value");
    expect(redactSecretsInLine(line)).toContain("redacted");
  }
  expect(redactSecretsInLine("MURAGE_MODEL_PROVIDER_COMMIT_TOKEN=opaque-private-commit-value"))
    .not.toContain("opaque-private-commit-value");
});

describe("buildDiagnosticsReport", () => {
  const appInfo = {
    version: "0.1.27",
    platform: "darwin",
    arch: "arm64",
    electron: "43.4.0",
    node: "24.0.0",
    packaged: true,
    uptimeSeconds: 42,
  };

  it("renders app facts and a sorted config summary", () => {
    const report = buildDiagnosticsReport({
      appInfo,
      configSummary: {
        xai: { configured: true },
        box: { configured: false },
        rooms: { turnTimeoutMinutes: 5 },
      },
      logTail: "",
    });
    expect(report).toContain("version=0.1.27");
    expect(report).toContain("platform=darwin");
    expect(report).toContain("arch=arm64");
    expect(report).toContain("xai.configured=true");
    expect(report).toContain("box.configured=false");
    expect(report).toContain("rooms.turnTimeoutMinutes=5");
    expect(report).toContain("(no desktop crash events available)");
    expect(report).toContain("(server log unavailable)");
  });

  it("includes privacy-safe desktop crash metadata separately from the server log", () => {
    const desktopLogTail =
      "[2026-08-31T11:00:00.000Z] event=render-process-gone surface=main-window reason=crashed exitCode=5";
    const report = buildDiagnosticsReport({
      appInfo,
      configSummary: {},
      desktopLogTail,
      logTail: "server ready",
    });
    expect(report).toContain("## Desktop crash events: no private details, event metadata only");
    expect(report).toContain(desktopLogTail);
    expect(report.indexOf(desktopLogTail)).toBeLessThan(report.indexOf("server ready"));
  });

  it("redacts desktop crash lines again before exporting them", () => {
    const report = buildDiagnosticsReport({
      appInfo,
      configSummary: {},
      desktopLogTail: "event=future-crash token=abcdefghijklmnop",
      logTail: "",
    });
    expect(report).not.toContain("abcdefghijklmnop");
    expect(report).toContain("token=«redacted");
  });

  it("drops strings, non-scalars and credential-shaped summary values", () => {
    const report = buildDiagnosticsReport({
      appInfo,
      configSummary: {
        xai: { key: "xai-real-secret" },
        composio: { apiKey: "ak_live_abcdef123456789" },
        vps: { sshAlias: "" },
        profile: { name: "Ada" },
        instances: [{ driver: "claudeAgent", environment: { TOKEN: "hunter2" } }],
        note: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      },
      logTail: "",
    });
    expect(report).not.toContain("xai-real-secret");
    expect(report).not.toContain("ak_live_abcdef123456789");
    expect(report).not.toContain("hunter2");
    expect(report).not.toContain("driver");
    expect(report).not.toContain("environment");
    expect(report).not.toContain("profile.name=");
    expect(report).not.toContain("Ada");
    expect(report).not.toContain("note=");
  });

  it("never includes an absolute log path in the report heading", () => {
    const report = buildDiagnosticsReport({
      appInfo,
      configSummary: {},
      logTail: "server ready",
      logPath: "/Users/ada/Library/Logs/Murage/server.log",
    });
    expect(report).toContain("## Server log tail");
    expect(report).not.toContain("/Users/ada");
  });

  it.each(CREDENTIAL_ENV_NAMES)("masks any value riding on %s in the log tail", (name) => {
    const value = "s3cr3t-value-123456";
    const line = `spawn env ${name}=${value} ready`;
    const report = buildDiagnosticsReport({ appInfo, configSummary: {}, logTail: line });
    expect(report).not.toContain(value);
    expect(redactSecretsInLine(line)).toBe(`spawn env ${name}=«redacted ${value.length} chars» ready`);
  });

  it("masks generic key=value secrets and content-shaped tokens in the log tail", () => {
    const report = buildDiagnosticsReport({
      appInfo,
      configSummary: {},
      logTail: [
        'config {"apiKey":"sk-proj-abcdefghijklmnop"}',
        "Authorization: Bearer abcdefghijklmnop",
        "password=hunter2000",
      ].join("\n"),
    });
    expect(report).not.toContain("sk-proj-abcdefghijklmnop");
    expect(report).not.toContain("abcdefghijklmnop");
    expect(report).not.toContain("hunter2000");
    expect(report).toContain("«redacted");
  });

  it("masks GitLab and Slack app-level tokens in the log tail, as server/redact.ts does", () => {
    const tail = "abcdefghijklmnopqrstuvwxyz";
    const tokens = [`${"glp" + "at-"}${tail}`, `${"gld" + "t-"}${tail}`, `${"glr" + "t-"}${tail}`, `${"xa" + "pp-"}1-A0123456789-${tail}`];
    const report = buildDiagnosticsReport({ appInfo, configSummary: {}, logTail: tokens.map((token) => `saw ${token} once`).join("\n") });
    for (const token of tokens) expect(report).not.toContain(token);
    expect(report).not.toContain(tail);
  });

  it.each(["Bearer abcdefghijklmnop", "Basic dXNlcjpwYXNzd29yZA=="])(
    "masks the full Authorization credential for %s",
    (authorization) => {
      const report = buildDiagnosticsReport({
        appInfo,
        configSummary: {},
        logTail: `request Authorization: ${authorization}`,
      });
      expect(report).not.toContain(authorization);
      expect(report).not.toContain(authorization.split(" ")[1]);
      expect(report).toContain("Authorization=«redacted");
    },
  );

  it.each([
    ['{"Authorization":"Basic dXNlcjpodW50ZXIy"}', "dXNlcjpodW50ZXIy"],
    ["{'authorization': 'Basic dXNlcjpodW50ZXIy'}", "dXNlcjpodW50ZXIy"],
    ['{"api_key":"k9-plain-credential-value"}', "k9-plain-credential-value"],
  ])("masks a credential whose header name is quoted, as JSON spells it: %s", (line, secret) => {
    const report = buildDiagnosticsReport({ appInfo, configSummary: {}, logTail: `request headers ${line}` });
    expect(report).not.toContain(secret);
    expect(report).toContain("«redacted");
  });

  it("masks a multiline PEM private key as one value", () => {
    const report = buildDiagnosticsReport({
      appInfo,
      configSummary: {},
      logTail: [
        "loading credential",
        ("-----BEGIN PRIVATE " + "KEY-----"),
        "super-secret-line-one",
        "super-secret-line-two",
        ("-----END PRIVATE " + "KEY-----"),
        "ready",
      ].join("\n"),
    });
    expect(report).not.toContain("super-secret-line-one");
    expect(report).not.toContain("super-secret-line-two");
    expect(report).toContain("«redacted private key»");
  });

  it("leaves ordinary log lines untouched", () => {
    const line = "[2026-08-22T20:00:00.000Z] [out] fork server/index.js port=8799 spawned pid=4242";
    expect(redactSecretsInLine(line)).toBe(line);
  });

  it("handles an empty or missing log gracefully", () => {
    for (const logTail of ["", null, undefined]) {
      const report = buildDiagnosticsReport({ appInfo, configSummary: {}, logTail });
      expect(report).toContain("(server log unavailable)");
      expect(report.endsWith("\n")).toBe(true);
    }
  });

  it("keeps long prose lines that merely mention a key by name", () => {
    const line = "user asked whether the XAI_API_KEY variable needs to be set manually";
    expect(redactSecretsInLine(line)).toBe(line);
  });
});

describe("formatDesktopCrashRecord", () => {
  it("records renderer and child failures without accepting arbitrary fields", () => {
    expect(
      formatDesktopCrashRecord({
        kind: "renderer",
        surface: "main-window",
        reason: "crashed",
        exitCode: 9,
        url: "https://example.test/private?token=secret",
      }),
    ).toBe("event=render-process-gone surface=main-window reason=crashed exitCode=9 mem=none");
    expect(
      formatDesktopCrashRecord({
        kind: "child",
        type: "GPU",
        reason: "oom",
        exitCode: 34,
        commandLine: "--password=secret",
      }),
    ).toBe("event=child-process-gone type=GPU reason=oom exitCode=34");
  });

  it("adds the renderer's last memory sample to the crash line, integers only", () => {
    expect(
      formatDesktopCrashRecord({
        kind: "renderer",
        surface: "main-window",
        reason: "crashed",
        exitCode: 5,
        memory: { sampleAgeSec: 12, workingSetKb: 1500000, peakWorkingSetKb: 1800000, privateKb: 1400000, sysFreeMb: 900, note: "C:\\Users\\Ada" },
      }),
    ).toBe(
      "event=render-process-gone surface=main-window reason=crashed exitCode=5 mem=sampled sampleAgeSec=12 workingSetKb=1500000 peakWorkingSetKb=1800000 privateKb=1400000 sysFreeMb=900",
    );
    expect(formatDesktopCrashRecord({ kind: "renderer", reason: "oom", exitCode: 9, memory: { workingSetKb: "1; rm" } })).toContain("workingSetKb=unknown");
    expect(formatDesktopCrashRecord({ kind: "renderer", reason: "crashed", exitCode: 5 })).toMatch(/ mem=none$/);
  });

  it("samples a live renderer and reports the reading after its process is gone", () => {
    let now = 1_000_000;
    const contents = { getOSProcessId: () => 4242 };
    const sampler = createRendererMemorySampler({
      listContents: () => [contents],
      getMetrics: () => [{ pid: 4242, memory: { workingSetSize: 2048, peakWorkingSetSize: 4096, privateBytes: 1024 } }],
      freeMemoryMb: () => 512,
      now: () => now,
    });
    expect(sampler.last(contents)).toBeNull();
    sampler.sample();
    now += 7_000;
    expect(sampler.last(contents)).toEqual({ workingSetKb: 2048, peakWorkingSetKb: 4096, privateKb: 1024, sysFreeMb: 512, sampleAgeSec: 7 });
    const appTarget = new EventEmitter();
    const records = [];
    installDesktopCrashListeners({ appTarget, processTarget: new EventEmitter(), record: (event) => records.push(event), mainWebContents: () => contents, memoryFor: sampler.last });
    appTarget.emit("render-process-gone", {}, contents, { reason: "crashed", exitCode: 5 });
    expect(formatDesktopCrashRecord(records[0])).toContain("mem=sampled sampleAgeSec=7 workingSetKb=2048");
  });

  it("omits normal clean exits", () => {
    expect(formatDesktopCrashRecord({ kind: "renderer", reason: "clean-exit" })).toBeNull();
    expect(formatDesktopCrashRecord({ kind: "child", reason: "clean-exit" })).toBeNull();
  });

  it("reduces a fatal main-process error to its type without reading its message or stack", () => {
    const error = new TypeError("secret user text from C:\\Users\\Ada\\private.txt");
    error.stack = [
      "TypeError: secret user text from C:\\Users\\Ada\\private.txt",
      "secret-client.ts:1:1",
      "    at boot (file:///C:/Users/Ada/Murage/electron/main.mjs:412:7)",
    ].join("\n");
    const record = formatDesktopCrashRecord({ kind: "main", origin: "unhandledRejection", error });
    expect(record).toBe("event=main-process-failure origin=unhandledRejection error=TypeError");
    expect(record).not.toContain("Ada");
    expect(record).not.toContain("secret user text");
    expect(record).not.toContain("secret-client");
  });

  it("fails closed for unknown Electron metadata", () => {
    expect(
      formatDesktopCrashRecord({
        kind: "renderer",
        surface: "private-window-name",
        reason: "token=super-secret",
        exitCode: "5; password=secret",
      }),
    ).toBe("event=render-process-gone surface=auxiliary reason=unknown exitCode=unknown mem=none");
    expect(formatDesktopCrashRecord({ kind: "anything", payload: "secret" })).toBeNull();
  });
});

describe("installDesktopCrashListeners", () => {
  it("observes fatal, renderer and child failures through structural fields only", () => {
    const appTarget = new EventEmitter();
    const processTarget = new EventEmitter();
    const records = [];
    const mainContents = {};
    const dispose = installDesktopCrashListeners({
      appTarget,
      processTarget,
      record: (event) => records.push(event),
      mainWebContents: () => mainContents,
    });
    const error = new TypeError("private message");
    processTarget.emit("uncaughtExceptionMonitor", error, "unhandledRejection");
    appTarget.emit(
      "render-process-gone",
      {},
      mainContents,
      { reason: "crashed", exitCode: 7, url: "https://private.test" },
    );
    appTarget.emit(
      "child-process-gone",
      {},
      { type: "GPU", reason: "oom", exitCode: 34, name: "private-service" },
    );
    expect(records).toEqual([
      { kind: "main", error, origin: "unhandledRejection" },
      { kind: "renderer", surface: "main-window", reason: "crashed", exitCode: 7 },
      { kind: "child", type: "GPU", reason: "oom", exitCode: 34 },
    ]);
    dispose();
    expect(processTarget.listenerCount("uncaughtExceptionMonitor")).toBe(0);
    expect(appTarget.listenerCount("render-process-gone")).toBe(0);
    expect(appTarget.listenerCount("child-process-gone")).toBe(0);
  });

  it("ignores process exits after Electron has begun its normal shutdown", () => {
    const appTarget = new EventEmitter();
    const processTarget = new EventEmitter();
    const records = [];
    installDesktopCrashListeners({
      appTarget,
      processTarget,
      record: (event) => records.push(event),
      isShuttingDown: () => true,
    });
    appTarget.emit("render-process-gone", {}, {}, { reason: "killed", exitCode: 0 });
    appTarget.emit("child-process-gone", {}, { type: "Utility", reason: "killed", exitCode: 0 });
    expect(records).toEqual([]);
  });
});

describe("decodeLogTail", () => {
  it("preserves the full buffer when the read starts at the beginning", () => {
    expect(decodeLogTail(Buffer.from("first\nsecond"), false)).toEqual({ tail: "first\nsecond", bytes: 12 });
  });

  it("drops a credential assignment split by a bounded tail read", () => {
    const decoded = decodeLogTail(Buffer.from("RET=split-secret\nserver ready\n"), true);
    expect(decoded).toEqual({ tail: "server ready\n", bytes: 13 });
    expect(decoded.tail).not.toContain("split-secret");
  });

  it("returns an empty tail when a truncated buffer has no complete line", () => {
    expect(decodeLogTail(Buffer.from("partial-secret"), true)).toEqual({ tail: "", bytes: 0 });
  });
});

describe("readSafeLogTail", () => {
  it("reads a bounded tail from a regular app-owned log", () => {
    const directory = mkdtempSync(join(tmpdir(), "murage-log-tail-"));
    try {
      const log = join(directory, "server.log");
      writeFileSync(log, "partial-secret\nfirst\nsecond\n", { mode: 0o600 });
      expect(readSafeLogTail(log, 17)).toEqual({ tail: "first\nsecond\n", bytes: 13 });
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it.skipIf(process.platform === "win32")("rejects a log-path symlink", () => {
    const directory = mkdtempSync(join(tmpdir(), "murage-log-symlink-"));
    try {
      const privateFile = join(directory, "private.txt");
      const log = join(directory, "desktop-crashes.log");
      writeFileSync(privateFile, "private user content", { mode: 0o600 });
      symlinkSync(privateFile, log);
      expect(readSafeLogTail(log)).toBeNull();
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });
});

describe("diagnosticsFileName", () => {
  it("uses murage-diagnostics-YYYYMMDD-HHmmss.txt", () => {
    expect(diagnosticsFileName(new Date(2026, 7, 22, 16, 5, 9))).toBe(
      "murage-diagnostics-20260822-160509.txt",
    );
  });
});

describe("Sentinel self-health in diagnostics", () => {
  it("lists only the closed states and bounded counts, never a path, name or free text", () => {
    const report = buildDiagnosticsReport({
      sentinelSummary: {
        available: true, rootState: "ready", registration: "proven", mechanism: "launchd", heartbeat: "fresh",
        rootDeferred: 2, revision: 4, pagesShown: 1, heartbeatAgeMinutes: 12,
        installationRoot: "/Users/someone/.murage", reason: "sk-ant-secret", outputRoot: "C:\\Users\\someone",
      },
    });
    expect(report).toContain("## Health checks: states and counts only");
    for (const line of ["sentinel.available=true", "sentinel.rootState=ready", "sentinel.registration=proven", "sentinel.mechanism=launchd", "sentinel.heartbeat=fresh", "sentinel.rootDeferred=2", "sentinel.revision=4", "sentinel.pagesShown=1", "sentinel.heartbeatAgeMinutes=12"]) {
      expect(report).toContain(line);
    }
    expect(report).not.toContain("someone");
    expect(report).not.toContain("sk-ant");
  });

  it("drops values outside the closed sets and counts outside their bounds", () => {
    expect(summarizeSentinel({ available: true, rootState: "/etc/passwd", registration: "hacked", heartbeat: "stale", revision: -1, pagesShown: 1.5, rootDeferred: 1_000_001, heartbeatAgeMinutes: "none" }))
      .toEqual({ available: true, heartbeat: "stale", heartbeatAgeMinutes: "none" });
    expect(summarizeSentinel(null)).toEqual({ available: false });
    expect(summarizeSentinel({ available: "yes", rootState: "ready" })).toEqual({ available: false });
    expect(buildDiagnosticsReport({})).toContain("sentinel.available=false");
  });
});

// REDACT-MD-SINKS (designs/REDACT-MD-SINKS-1104.md §4, §5 rows 12, 13, 19).
// Each row fails on the base (int/1015 b47ece583) on an assertion.
describe("REDACT-MD-SINKS electron tail", () => {
  // red-at-6ba44ff37: an ordinary line exhausted the shared scan in diagnostics.
  it("masks a desktop line when the label scan budget is exhausted", () => {
    const source = "z".repeat(524_289);
    let output = "";
    expect(() => { output = redactSecretsInLine(source); }).not.toThrow();
    expect(output).toBe("«redacted»");
    expect(output).not.toContain("z");
  });

  const twice = (line) => {
    const once = redactSecretsInLine(line);
    expect(redactSecretsInLine(once)).toBe(once);
    return once;
  };

  it.each([
    ["XAI_API_KEY: **alpha1234)TAILSECRET9**", ["TAILSECRET9", "alpha1234"]],
    ["XAI_API_KEY=x«redactedSECRET", ["SECRET", "x«redacted"]],
    ["password=x«redactedSECRET", ["SECRET"]],
  ])("row 12 masks %j", (line, secrets) => {
    const out = twice(line);
    for (const secret of secrets) expect(out).not.toContain(secret);
  });

  const MARKERS = ["«redacted 12 chars»", "«redacted»", "«redacted private key»", "«redacted provider credentials»"];
  it.each(MARKERS)("row 13 keeps the exact marker %j whole, twice", (marker) => {
    for (const line of [`XAI_API_KEY: ${marker}`, `password=${marker}`, `my.secret = ${marker}`]) {
      expect(redactSecretsInLine(line)).toBe(line);
      expect(redactSecretsInLine(redactSecretsInLine(line))).toBe(line);
    }
  });
  it.each(MARKERS)("row 13 masks the marker %j whole when anything follows it", (marker) => {
    for (const line of [`XAI_API_KEY: ${marker}TAILSECRET9`, `XAI_API_KEY=${marker}x`, `password=${marker}TAILSECRET9`, `my.api_key: ${marker}x`]) {
      const out = twice(line);
      expect(out).not.toContain("TAILSECRET9");
      expect(out).not.toMatch(/(?:chars|key|credentials|redacted)»(?:TAIL|x)/);
    }
  });
  // GrokBuild round 1 H1: only a WHOLE marker is kept; any glued tail masks the marker and the tail together.
  const LONG = ["«redacted 1 chars»", "«redacted 12 chars»", "«redacted 123456789 chars»", "«redacted private key»", "«redacted provider credentials»"];
  it.each(LONG)("row 13 never keeps a prefix of %j and leaves a glued tail", (marker) => {
    const names = ["XAI_API_KEY", "ANTHROPIC_API_KEY", "password", "my.secret", "auth_token"];
    for (const name of names) for (const sep of [": ", "=", " = ", ":"]) for (const tail of ["TAILSECRET9", "-TAILSECRET9", "«redacted»TAILSECRET9", "»TAILSECRET9"]) {
      const line = `${name}${sep}${marker}${tail}`;
      const out = twice(line);
      expect(out, line).not.toContain("TAILSECRET9");
      expect(out, line).not.toContain(`${marker}${tail}`);
    }
  });

  it("row 22: electron still masks the prose values it masks today", () => {
    expect(redactSecretsInLine("the token: leave this prose alone")).toBe("the token=«redacted 5 chars» this prose alone");
    expect(redactSecretsInLine("const token = await getToken();")).toBe("const token=«redacted 5 chars» getToken();");
    expect(redactSecretsInLine("my_token: x")).toBe("my_token=«redacted 1 chars»");
  });

  // Equivalence corpus: on text with no wrapped label and no marker, the port
  // matches exactly what today's PEM_BLOCK and KEY_VALUE_PAIR matched.
  const OLD_KEY_VALUE_PAIR = /\b([A-Za-z0-9_.-]*(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s"',;)\]}]+)/gi;
  const OLD_PEM = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g;
  const oldMask = (v) => `«redacted ${v.length} chars»`;
  const oldUnquote = (v) => v.replace(/^["']|["']$/g, "");
  const today = (line) => line
    .replace(OLD_PEM, (_m, open, close) => `${open}«redacted private key»${close}`)
    .replace(OLD_KEY_VALUE_PAIR, (_m, key, value) => `${key}=${oldMask(oldUnquote(value))}`);
  it.each([
    'password="hunter2 two" ok',
    "token='abc def' ok",
    "xpassword=abc",
    "a.b.api_key: zz9 done",
    "x-.secret=val; .token = 'q'",
    "one token=aa\ntwo password = bb;\nthree",
    "k=v auth-token:abc, access_key=def)",
    ("x -----BEGIN RSA PRIVATE " + "KEY-----\nabc\n-----END RSA PRIVATE " + "KEY----- y"),
    ("-----BEGIN PRIVATE " + "KEY-----a-----END PRIVATE " + "KEY----- mid -----BEGIN EC PRIVATE " + "KEY-----\nb\n-----END EC PRIVATE " + "KEY-----"),
    ("-----BEGIN PRIVATE " + "KEY----- no end here"),
    "a-b-c-d-e-api_key=zz secrets=1 passwords: 2",
    "Xtoken9=abc tokentoken=def",
  ])("equivalence corpus %j", (line) => {
    expect(redactSecretsInLine(line)).toBe(today(line));
  });

  // Row 19, electron. Run in a child with a time limit: today's quadratic
  // KEY_VALUE_PAIR and PEM_BLOCK would hang this worker, so the base fails on
  // the assertion instead.
  it("row 19 stays linear at 64 and 256 KiB", { tags: ["perf-budget"], timeout: 60_000 }, async () => {
    const { spawnSync } = await import("node:child_process");
    const { pathToFileURL } = await import("node:url");
    const url = pathToFileURL(join(import.meta.dirname, "diagnostics.mjs")).href;
    const code = `
      const { redactSecretsInLine } = await import(${JSON.stringify(url)});
      const units = [["a-", "api_key="], [("-----BEGIN PRIVATE " + "KEY-----"), ""], ["**password**: alpha1234 ", ""], ["«", ""], ["a_", ""], ["\`", ""]];
      const out = [];
      for (const [unit, tail] of units) {
        const text = (n) => unit.repeat(Math.ceil(n / unit.length)) + tail;
        const time = (s) => { const t = performance.now(); redactSecretsInLine(s); return performance.now() - t; };
        const best = (s) => Math.min(time(s), time(s), time(s));
        out.push({ unit, t64: Math.max(best(text(64 * 1024)), 1), t256: best(text(256 * 1024)) });
      }
      process.stdout.write(JSON.stringify(out));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true, encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr || "timed out").toBe(0);
    for (const { unit, t64, t256 } of JSON.parse(child.stdout)) {
      expect(t256 / t64, unit).toBeLessThan(6);
      expect(t256, unit).toBeLessThan(250);
    }
  });
});

// L5a T9/S11: full exported report bytes, not just the line helper. These
// are preservation guards: the complete-tail-before-split order already exists.
describe("diagnostics-md-order-and-suffix", () => {
  const cases = [
    ["env-wrapper", "XAI_API_KEY: **alpha1234)TAILSECRET9**", ["alpha1234", "TAILSECRET9"]],
    ["multiline", "**password**: hunter2\n\nTAILSECRET9\n```\nAFTERSECRET", ["hunter2", "TAILSECRET9", "AFTERSECRET"]],
    ["fake-marker", "**token**: «redacted 1234567890 chars»TAILSECRET9\nAFTERSECRET", ["TAILSECRET9", "AFTERSECRET"]],
    ["embedded-marker", "**secret**: prefix«redacted»TAILSECRET9\nAFTERSECRET", ["TAILSECRET9", "AFTERSECRET"]],
    ["pem-order", ("**private key**: -----BEGIN PRIVATE " + "KEY-----\nYWJjZA==\n-----END PRIVATE " + "KEY-----\nTAILSECRET9"), ["YWJjZA", "TAILSECRET9"]],
    ["kv-order", "**password**: api_key=abcdefghijklmnop\nTAILSECRET9", ["abcdefghijklmnop", "TAILSECRET9"]],
    ["crlf", "**password**: hunter2\r\nTAILSECRET9", ["hunter2", "TAILSECRET9"]],
  ];
  for (const field of ["desktopLogTail", "logTail"]) {
    it.each(cases)(`${field}.%s`, (_name, text, sentinels) => {
      const untouched = field === "logTail" ? "desktopLogTail" : "logTail";
      const input = { [field]: `durationMs=17 safe prefix\n${text}`, [untouched]: "count=3 independent clean tail", now: "2026-11-10" };
      const original = structuredClone(input);
      const bytes = Buffer.from(buildDiagnosticsReport(input), "utf8").toString("utf8");
      for (const sentinel of sentinels) expect(bytes).not.toContain(sentinel);
      // MAIN RULING INT-CONFLICT-DEFAULT 57f9095f737 43e2125698: diagnostics retain metadata and scrubber markers, withholding prose in both independent tails.
      expect(bytes).not.toContain("safe prefix");
      expect(bytes).not.toContain("independent clean tail");
      expect(bytes).toContain("durationMs=17");
      expect(bytes).toContain("count=3");
      expect(bytes).toContain("«redacted");
      expect(input).toEqual(original);
    });
  }
});

// U1 M2: the key=value and private-key rules run in linear time on a whole log
// tail, and keep masking what they masked before.
describe("diagnostics redaction stays linear (U1 M2)", () => {
  it("masks a long name's value, private-key blocks, and leaves an unclosed BEGIN as text", () => {
    // MAIN RULING INT-CONFLICT-DEFAULT 76e4f565de 26d4947565: keep newer reviewed neutral fixture and redaction assertions.
    const token = "b".repeat(16);
    const long = `${"a".repeat(120)}_token=${token}`;
    // MAIN RULING 2026-11-14 neutral generated fixture value keeps the long-name redaction assertion.
    expect(redactSecretsInLine(long)).not.toContain(token);
    const begin = "-----BEGIN " + ("PRIVATE " + "KEY-----"), end = "-----END " + ("PRIVATE " + "KEY-----");
    expect(redactSecretsInLine(`x ${begin}\nMIIEvQIBADANBgkqhkiG9w0B\n${end} y ${begin}Zm9vYmFy${end}`))
      .toBe(`x ${begin}«redacted private key»${end} y ${begin}«redacted private key»${end}`);
    expect(redactSecretsInLine(`${begin} no end here`)).toBe(`${begin} no end here`);
  });
  it("handles adversarial runs well inside a fixed budget", () => {
    const shapes = [
      "a-".repeat(15_000),
      ("-----BEGIN " + ("PRIVATE " + "KEY-----")).repeat(4_000),
    ];
    for (const shape of shapes) {
      const started = performance.now();
      redactSecretsInLine(shape);
      expect(performance.now() - started, shape.slice(0, 20)).toBeLessThan(300);
    }
  }, 60_000);
});
