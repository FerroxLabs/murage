import { withHideInherit } from "../shared/win-hide-child-process.mjs";
// Lifecycle for the remotely-managed Cloudflare Tunnel connector.
//
// This module deliberately knows nothing about account UI or Electron IPC.
// Its only secret input is the connector token already held in Electron's OS
// credential store. The token is handed to cloudflared through a private,
// short-lived file; it is never put in argv, the environment, status, or logs.
import { execFile } from "node:child_process";
import { spawnOwnFds as spawn } from "./spawn-own-fds.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MANAGED_COMPANION_ORIGIN_PORT,
  validCompanionOriginTarget,
} from "./companion-origin-gateway.mjs";
import { minimalGuardianEnvironment } from "./managed-companion-guardian.mjs";

export const MANAGED_COMPANION_ENDPOINT_FIELD = "managedCompanionEndpointUrl";
export const MANAGED_COMPANION_TOKEN_FIELD = "managedCompanionConnectorToken";
export const MANAGED_COMPANION_ORIGIN_VERSION_FIELD = "managedCompanionOriginVersion";
export const MANAGED_COMPANION_ORIGIN_VERSION = 2;

const TOKEN_FILE_PATTERN = /^connector-([1-9][0-9]*)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.token$/;
const TOKEN_MIN_BYTES = 40;
const TOKEN_MAX_BYTES = 16 * 1024;
const isString = (value) => Object.prototype.toString.call(value) === "[object String]";

/** Only a complete HTTPS origin can ever become a phone route. */
export function normalizeManagedCompanionEndpoint(value) {
  if (!isString(value) || !value.trim()) return "";
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    return "";
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "" && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    return "";
  }
  return parsed.origin;
}

function validConnectorToken(value) {
  if (!isString(value)) return false;
  const bytes = Buffer.byteLength(value);
  return (
    bytes >= TOKEN_MIN_BYTES &&
    bytes <= TOKEN_MAX_BYTES &&
    value.trim() === value &&
    !/[\0\r\n\t ]/.test(value)
  );
}

function normalizeManagedCompanionAccess(credentials) {
  const endpoint = normalizeManagedCompanionEndpoint(
    credentials?.[MANAGED_COMPANION_ENDPOINT_FIELD],
  );
  const token = credentials?.[MANAGED_COMPANION_TOKEN_FIELD];
  if (!endpoint || !validConnectorToken(token)) return null;
  return { endpoint, token };
}

/** Read the all-or-nothing tunnel credential from Electron's encrypted blob.
 * The version gate is fail-closed migration: an older tunnel still points at
 * the reusable LAN port, so it must be reconciled by the control plane before
 * its cached connector token may ever start again. */
export function managedCompanionTunnelAccess(credentials) {
  if (credentials?.[MANAGED_COMPANION_ORIGIN_VERSION_FIELD] !== MANAGED_COMPANION_ORIGIN_VERSION) {
    return null;
  }
  return normalizeManagedCompanionAccess(credentials);
}

/** Validate a control-plane provision response and return a copy to persist. */
export function withManagedCompanionTunnelAccess(credentials, provision) {
  const endpoint = normalizeManagedCompanionEndpoint(provision?.endpoint?.url);
  const token = provision?.connectorToken;
  if (!endpoint || !validConnectorToken(token)) {
    throw new Error("The companion service returned an invalid managed endpoint");
  }
  return {
    ...credentials,
    [MANAGED_COMPANION_ENDPOINT_FIELD]: endpoint,
    [MANAGED_COMPANION_TOKEN_FIELD]: token,
    [MANAGED_COMPANION_ORIGIN_VERSION_FIELD]: MANAGED_COMPANION_ORIGIN_VERSION,
  };
}

export function withoutManagedCompanionTunnelAccess(credentials) {
  const next = { ...credentials };
  delete next[MANAGED_COMPANION_ENDPOINT_FIELD];
  delete next[MANAGED_COMPANION_TOKEN_FIELD];
  delete next[MANAGED_COMPANION_ORIGIN_VERSION_FIELD];
  return next;
}

/** Packaged apps only trust the connector shipped in Resources. Development
 * can opt into an absolute binary path, use a freshly-staged release, or fall
 * back to PATH for contributor convenience. */
export function resolveCloudflaredBinary({
  isPackaged,
  resourcesPath,
  appPath,
  platform = process.platform,
  arch = process.arch,
  environment = process.env,
  exists = fs.existsSync,
} = {}) {
  const executable = platform === "win32" ? "cloudflared.exe" : "cloudflared";
  const bundled = path.join(String(resourcesPath ?? ""), "cloudflared", executable);
  if (isPackaged) return exists(bundled) ? bundled : null;

  const override = environment.MURAGE_CLOUDFLARED_PATH?.trim();
  if (override) return path.isAbsolute(override) && exists(override) ? override : null;

  const staged = path.join(
    String(appPath ?? ""),
    "dist-native",
    "cloudflared",
    `${platform}-${arch}`,
    executable,
  );
  if (exists(staged)) return staged;
  const pathEntry = Object.entries(environment).find(([name]) => name.toLowerCase() === "path");
  const pathValue = pathEntry?.[1];
  if (!pathValue) return null;
  const delimiter = platform === "win32" ? ";" : ":";
  for (const directory of pathValue.split(delimiter)) {
    if (!directory || !path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, executable);
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function resolveManagedCompanionGuardian({ appPath, exists = fs.existsSync } = {}) {
  const entry = path.join(String(appPath ?? ""), "electron", "managed-companion-guardian.mjs");
  return exists(entry) ? entry : null;
}

function ensurePrivateDirectory(directory, fileSystem, currentUid) {
  fileSystem.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fileSystem.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("The managed companion runtime folder is not a plain folder");
  }
  if (currentUid !== undefined && stat.uid !== currentUid) {
    throw new Error("The managed companion runtime path has an unexpected owner");
  }
  fileSystem.chmodSync(directory, 0o700);
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

// Node reports synthetic, non-matching uid values for Windows directory
// stats and os.userInfo(). ACLs on Electron's per-user data directory are the
// ownership boundary there; applying the Unix uid comparison would reject
// every valid Windows runtime directory.
const currentUserId = () =>
  process.platform === "win32" ? undefined : (process.getuid?.() ?? os.userInfo().uid);

/** Remove only token files created by a dead Murage process. Suspicious
 * paths are preserved instead of broadening cleanup around a secret. */
export function cleanupStaleManagedCompanionTokens(
  runtimeRoot,
  {
    fileSystem = fs,
    currentUid = currentUserId(),
    isProcessAlive = processIsAlive,
  } = {},
) {
  let entries;
  try {
    ensurePrivateDirectory(runtimeRoot, fileSystem, currentUid);
    entries = fileSystem.readdirSync(runtimeRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const match = TOKEN_FILE_PATTERN.exec(entry.name);
    if (!match || !entry.isFile() || entry.isSymbolicLink()) continue;
    const ownerPid = Number(match[1]);
    if (!Number.isSafeInteger(ownerPid) || isProcessAlive(ownerPid)) continue;
    const file = path.join(runtimeRoot, entry.name);
    try {
      const stat = fileSystem.lstatSync(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        (currentUid !== undefined && stat.uid !== currentUid) ||
        (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
      ) {
        continue;
      }
      fileSystem.unlinkSync(file);
      removed += 1;
    } catch {
      // Best effort. A concurrently changed file is safer left untouched.
    }
  }
  return removed;
}

function writePrivateToken(runtimeRoot, token, { fileSystem, processId, identifier, currentUid }) {
  ensurePrivateDirectory(runtimeRoot, fileSystem, currentUid);
  const file = path.join(runtimeRoot, `connector-${processId}-${identifier()}.token`);
  let descriptor;
  try {
    descriptor = fileSystem.openSync(file, "wx", 0o600);
    fileSystem.writeFileSync(descriptor, token, "utf8");
    fileSystem.fsyncSync(descriptor);
    fileSystem.closeSync(descriptor);
    descriptor = undefined;
    fileSystem.chmodSync(file, 0o600);
    return file;
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        fileSystem.closeSync(descriptor);
      } catch {}
    }
    try {
      fileSystem.unlinkSync(file);
    } catch {}
    throw error;
  }
}

async function waitForExit(child, milliseconds) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const finish = () => {
      child.off("exit", finish);
      clearTimeout(timer);
      resolve();
    };
    child.once("exit", finish);
    const timer = setTimeout(finish, milliseconds);
    timer.unref?.();
  });
}

// The guardian reports cloudflared's PID on stdout. Stop is complete only
// when that PID is gone and an OS check finds no connector: on macOS and
// Linux the guardian's process group, on Windows its kill-on-close job.
const connectors = new WeakMap();
// What is known of each guardian's connector. The current one is mirrored in
// the connector record, so the next launch can prove it gone too.
const identities = new WeakMap();
const CONNECTOR_RECORD = /^connector ([1-9][0-9]{0,9})$/;
const MAX_RECORD_LENGTH = 64;
const RECORD_VERSION = 1;
const BOOT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function trackConnector(guardian, onReport = () => {}) {
  const pids = new Set();
  connectors.set(guardian, pids);
  // Only complete, newline-terminated records count. A split write is held
  // until its newline, so a fragment such as "connector 1" is never a PID.
  let pending = "";
  let discarding = false;
  guardian.stdout?.setEncoding?.("utf8");
  guardian.stdout?.on?.("data", (chunk) => {
    pending += chunk;
    let newline;
    while ((newline = pending.indexOf("\n")) !== -1) {
      const record = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (discarding) {
        discarding = false;
        continue;
      }
      const match = CONNECTOR_RECORD.exec(record);
      if (match && Number(match[1]) <= 0x7fffffff && !pids.has(Number(match[1]))) {
        pids.add(Number(match[1]));
        onReport(Number(match[1]));
      }
    }
    if (pending.length > MAX_RECORD_LENGTH) {
      // Too long to be a report: drop it through its newline, never a tail.
      pending = "";
      discarding = true;
    }
  });
  guardian.stdout?.on?.("error", () => {});
}

function linuxBootId() {
  try {
    const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return BOOT_ID.test(bootId) ? bootId : null;
  } catch {
    return null;
  }
}

function macBootId() {
  return new Promise((resolve) => {
    execFile("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { timeout: 5_000 }, (error, stdout) => {
      const bootId = error ? "" : String(stdout).trim().toLowerCase();
      resolve(BOOT_ID.test(bootId) ? bootId : null);
    });
  });
}

/** The OS creation identity of a running process, or null when unavailable. */
function defaultProcessCreatedAt(platform) {
  if (platform === "darwin") {
    return async (pid, bootId) => {
      bootId ??= await macBootId();
      if (!bootId) return null;
      return new Promise((resolve) => {
        execFile("/bin/ps", ["-o", "lstart=", "-p", String(pid)], withHideInherit({
          timeout: 5_000,
          env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
        }), (error, stdout) => {
          const startedAt = error ? "" : String(stdout).trim();
          resolve(startedAt ? `${bootId}:${startedAt}` : null);
        });
      });
    };
  }
  return async (pid, bootId = platform === "linux" ? linuxBootId() : null) => {
    if (platform === "linux" && !bootId) return null;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
      return bootId && ticks ? `${bootId}:${ticks}` : ticks;
    } catch {
      return null;
    }
  };
}

// The previous launch's connector, from its record (macOS and Linux).
// "ours" is a running process whose PID and creation time both match: only
// that may be ended.
async function previousConnectorState(identity, check) {
  const record = identity.record;
  if (!record?.guardian) return "unknown";
  if (!record.connector) {
    // The group outlives the guardian while cloudflared runs, but with no
    // connector PID its members cannot be told apart from a reused group.
    return processIsAlive(-record.guardian.pid) ? "unknown" : "gone";
  }
  const { pid, created } = record.connector;
  const mac = check.platform === "darwin";
  const bootScoped = mac || check.platform === "linux";
  const [recordedBootId, startedAt] = created?.split(":", 2) ?? [];
  if (bootScoped && (!startedAt || !BOOT_ID.test(recordedBootId))) return "unknown";
  const bootId = mac ? await macBootId() : bootScoped ? linuxBootId() : undefined;
  if (bootScoped && !bootId) return "unknown";
  // A connector from an earlier boot cannot own the PID today.
  if (bootId && bootId !== recordedBootId) return "gone";
  if (!processIsAlive(pid)) return "gone";
  if (!created) return "unknown";
  const current = await Promise.resolve()
    .then(() => check.processCreatedAt(pid, bootId))
    .catch(() => null);
  if (!current) return processIsAlive(pid) ? "unknown" : "gone";
  // Same PID, different creation time: the PID was reused.
  return current === created ? "ours" : "gone";
}

// "gone", "alive" or "unknown", or a promise of one when an asynchronous
// check is needed. Fail-closed: on macOS and Linux a missing connector PID is
// never proof by itself, and a failed check is never proof of exit.
function connectorState(guardian, check) {
  const identity = identities.get(guardian);
  if (identity?.record !== undefined) return previousConnectorState(identity, check);
  // Spawn failed: no guardian ever ran, so it started no connector.
  if (!Number.isSafeInteger(guardian.pid)) return "gone";
  const reported = [...(connectors.get(guardian) ?? [])];
  if (reported.some(processIsAlive)) return "alive";
  // On Unix the guardian leads its own process group, which cloudflared
  // inherits, so the whole group must be gone whether or not a PID was
  // reported. -1 would address every process, never a private group.
  if (check.platform !== "win32") {
    return guardian.pid > 1 && processIsAlive(-guardian.pid) ? "alive" : "gone";
  }
  // Windows has no process group, and needs none: Node starts every
  // non-detached child, cloudflared included, in its kill-on-close job
  // object, so the guardian's exit, however it ends, ends cloudflared too.
  // A reported PID still has to be gone, which covers that teardown.
  return "gone";
}

// Release only after stdout closes, so a report that raced the exit is read.
function afterOutputClosed(guardian, callback) {
  const output = guardian.stdout;
  if (!output || typeof output.once !== "function" || output.closed || output.destroyed) {
    callback();
    return;
  }
  output.once("close", callback);
}

const stopping = new WeakSet();

async function terminateChild(child, graceMs, platform = process.platform) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  // Signal each guardian once. A repeated stop never signals it again.
  if (stopping.has(child)) return;
  stopping.add(child);
  // Closing the owner pipe asks the guardian to invalidate the gateway, kill
  // cloudflared, wait for its exact exit, and only then release port 8812.
  // Do this synchronously so stop intent preempts a hanging health probe.
  try {
    child.stdin?.end();
  } catch {}
  await waitForExit(child, graceMs);
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Windows force-terminates on SIGTERM, skipping the guardian's ordered
  // teardown, so the owner pipe is the only stop request there. Elsewhere the guardian handles it.
  if (platform !== "win32") {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  // Never SIGKILL the guardian. If cloudflared were wedged, killing its
  // guardian would release the reserved origin port before the connector was
  // confirmed dead — exactly the fail-open window this process exists to
  // remove. A stuck guardian safely keeps 8812 unavailable.
  await waitForExit(child, Math.min(graceMs, 500));
}

async function verifyHostedEndpoint(
  endpoint,
  { fetchImpl, timeoutSignal, timeoutMs, cancellationSignal },
) {
  const requestSignal = timeoutSignal(timeoutMs);
  const response = await fetchImpl(`${endpoint}/api/health`, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: cancellationSignal
      ? AbortSignal.any([requestSignal, cancellationSignal])
      : requestSignal,
  });
  if (!response.ok) return false;
  const text = await response.text();
  if (Buffer.byteLength(text) > 4096) return false;
  try {
    return JSON.parse(text)?.app === "murage";
  } catch {
    return false;
  }
}

/** A single-owner, restartable connector lifecycle. Its public state is
 * intentionally secret-free so it is safe for diagnostics or future UI. */
export function createManagedCompanionTunnel({
  binaryPath,
  guardianEntry,
  runtimeExecutable = process.execPath,
  originPort = MANAGED_COMPANION_ORIGIN_PORT,
  runtimeRoot,
  environment = process.env,
  fileSystem = fs,
  spawnProcess = spawn,
  fetchImpl = globalThis.fetch,
  timeoutSignal = (milliseconds) => AbortSignal.timeout(milliseconds),
  identifier = randomUUID,
  processId = process.pid,
  currentUid = currentUserId(),
  isProcessAlive = processIsAlive,
  verifyTimeoutMs = 15_000,
  verifyRequestTimeoutMs = 2_500,
  verifyIntervalMs = 250,
  stopGraceMs = 1_500,
  maxRetryMs = 30_000,
  platform = process.platform,
  processCreatedAt = defaultProcessCreatedAt(platform),
  // How long a connector may stay unproven before the owner is asked to
  // restart Murage. Checks that need a query stop then; nothing else starts.
  exitProofLimitMs = 30_000,
  onChange = () => {},
  log = () => {},
} = {}) {
  let desired = false;
  let generation = 0;
  let intentRevision = 0;
  let child = null;
  let tokenFile = null;
  let activeAttempt = null;
  let originTarget = null;
  let access = null;
  let retryAttempt = 0;
  let retryTimer = null;
  let state = Object.freeze({ status: "stopped", ready: false, configured: false });
  let transition = Promise.resolve();
  // A start refused only because the previous connector still lives. It runs
  // once that exit is proven, unless a newer start or stop supersedes it.
  let blockedStart = null;
  const exitCheck = { platform, processCreatedAt };
  const exitRecheckMs = 500;
  // Set once a connector has stayed unproven for exitProofLimitMs.
  let restartRequired = false;
  // The first exit check of each exited guardian, so stop and start can wait
  // briefly for an asynchronous check instead of reporting stopping.
  const exitChecks = new WeakMap();
  const awaitExitCheck = async (guardian) => {
    const checked = guardian && exitChecks.get(guardian);
    if (!checked) return;
    let timer;
    await Promise.race([
      checked,
      new Promise((resolve) => {
        timer = setTimeout(resolve, stopGraceMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  };
  let api;

  cleanupStaleManagedCompanionTokens(runtimeRoot, {
    fileSystem,
    currentUid,
    isProcessAlive,
  });

  // One record beside the runtime folder: the current guardian and its
  // connector, each by PID and start time, and the issuer of the account
  // the connector serves. A later launch reads it before it starts anything.
  // Not on Windows: there the connector cannot outlive its guardian (see
  // connectorState), nor the guardian this app.
  const recordFile = runtimeRoot && platform !== "win32"
    ? path.join(path.dirname(runtimeRoot), `${path.basename(runtimeRoot)}.connector.json`)
    : null;
  const writeRecord = (record) => {
    if (!recordFile) return;
    const temporary = `${recordFile}.${processId}.tmp`;
    fileSystem.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600 });
    fileSystem.renameSync(temporary, recordFile);
  };
  const saveRecord = (guardian) => {
    const identity = identities.get(guardian);
    if (!recordFile || !identity || child !== guardian) return;
    try {
      writeRecord(identity.record ?? {
        version: RECORD_VERSION,
        issuer: identity.issuer,
        guardian: Number.isSafeInteger(guardian.pid)
          ? { pid: guardian.pid, startedAtMs: identity.startedAtMs }
          : null,
        connector: identity.connector,
      });
    } catch {
      log("managed companion connector record could not be saved");
    }
  };
  const removeRecord = () => {
    if (!recordFile) return;
    try {
      fileSystem.unlinkSync(recordFile);
    } catch (error) {
      if (error?.code !== "ENOENT") log("managed companion connector record cleanup failed");
    }
  };
  // undefined: no record. null: unreadable, corrupt or another format.
  const readRecord = () => {
    let text;
    try {
      text = fileSystem.readFileSync(recordFile, "utf8");
    } catch (error) {
      return error?.code === "ENOENT" ? undefined : null;
    }
    try {
      const record = JSON.parse(text);
      const pid = (value) => Number.isSafeInteger(value) && value > 1;
      const { guardian, connector } = record ?? {};
      if (
        record?.version !== RECORD_VERSION ||
        (guardian !== null && !(pid(guardian?.pid) && Number.isSafeInteger(guardian?.startedAtMs))) ||
        (connector !== null &&
          !(pid(connector?.pid) &&
            (connector.created === null ||
              (isString(connector.created) && connector.created.length > 0 && connector.created.length <= 64))))
      ) {
        return null;
      }
      return record;
    } catch {
      return null;
    }
  };

  const publish = (next) => {
    const published = {
      configured: Boolean(access),
      ready: next.status === "ready",
      ...next,
    };
    if (access) published.endpoint = access.endpoint;
    state = Object.freeze(published);
    onChange(state);
    return state;
  };

  const removeTokenFile = (file = tokenFile) => {
    if (!file) return;
    if (tokenFile === file) tokenFile = null;
    try {
      fileSystem.unlinkSync(file);
    } catch (error) {
      if (error?.code !== "ENOENT") log("managed companion connector token cleanup failed");
    }
  };

  const serialize = (work) => {
    const next = transition.then(work, work);
    transition = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  const scheduleRetry = (reason, ownedGeneration) => {
    if (!desired || ownedGeneration !== generation || retryTimer) return;
    const delay = Math.min(1_000 * 2 ** retryAttempt, maxRetryMs);
    retryAttempt += 1;
    publish({ status: "retrying", ready: false, error: reason, retryInMs: delay });
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!desired || ownedGeneration !== generation) return;
      void serialize(() => attempt(ownedGeneration));
    }, delay);
    retryTimer.unref?.();
  };

  const stillRunning = () => publish({
    status: "stopping",
    running: true,
    ...(restartRequired
      ? { restartRequired: true, error: "Restart Murage to finish turning off phone access." }
      : { error: "The previous secure connection is still running. Try again once it stops." }),
  });

  // Prove a guardian's connector gone, then release it: clear `child`, the
  // only thing that lets a new guardian spawn, and run the newest blocked
  // start. Checks repeat until the proof passes. Past exitProofLimitMs the
  // owner is asked to restart, and checks that keep failing stop there.
  const watchExit = (guardian, afterRelease = () => {}, begin = (run) => run()) => {
    const since = Date.now();
    const previous = identities.get(guardian)?.record !== undefined;
    let firstCheckDone;
    exitChecks.set(guardian, new Promise((resolve) => {
      firstCheckDone = resolve;
    }));
    let ended = false;
    const settle = (result) => {
      firstCheckDone();
      const identity = identities.get(guardian);
      if (result === "ours" && !ended) {
        // The previous launch's own connector, by PID and creation time, with
        // no guardian left that will ever stop it.
        ended = true;
        try {
          process.kill(identity.record.connector.pid, "SIGKILL");
        } catch {}
      }
      if (result !== "gone") {
        if (child !== guardian) return;
        const expired = Date.now() - since >= exitProofLimitMs;
        const nowRequired = expired && !restartRequired;
        if (expired) restartRequired = true;
        // A previous launch's record shows only once something waits on it.
        if (state.status === "stopping" ? nowRequired : !previous) stillRunning();
        if (expired && result === "unknown") {
          // Never forever: a record that cannot be checked is dropped once the
          // owner has been asked to restart. This launch still starts nothing.
          if (previous) removeRecord();
          return;
        }
        setTimeout(check, exitRecheckMs).unref?.();
        return;
      }
      if (child === guardian) {
        child = null;
        restartRequired = false;
        removeRecord();
      }
      const resume = blockedStart;
      if (resume && !child) {
        blockedStart = null;
        if (resume.revision === intentRevision) {
          void api.start(resume.access).catch(() => {});
          return;
        }
      }
      if (state.status === "stopping" && !desired) {
        publish({ status: "stopped" });
      } else {
        afterRelease();
      }
    };
    function check() {
      let result;
      try {
        result = connectorState(guardian, exitCheck);
      } catch {
        result = "unknown";
      }
      if (typeof result === "string") settle(result);
      else result.then(settle, () => settle("unknown"));
    }
    begin(check);
  };

  const attempt = async (ownedGeneration) => {
    if (!desired || ownedGeneration !== generation || !access) return state;
    if (
      !binaryPath ||
      !path.isAbsolute(binaryPath) ||
      !guardianEntry ||
      !path.isAbsolute(guardianEntry) ||
      !path.isAbsolute(runtimeExecutable) ||
      !validCompanionOriginTarget(originTarget)
    ) {
      publish({
        status: "unavailable",
        ready: false,
        error: "The managed companion connector is missing from this build.",
      });
      return state;
    }

    publish({ status: "starting", ready: false });
    let attemptHandle = null;
    let attemptTokenFile = null;
    try {
      tokenFile = writePrivateToken(runtimeRoot, access.token, {
        fileSystem,
        processId,
        identifier,
        currentUid,
      });
      attemptTokenFile = tokenFile;
      // Written before the spawn, so a crash right after it leaves a record
      // the next launch cannot prove gone, never no record at all.
      writeRecord({ version: RECORD_VERSION, issuer: access.issuer, guardian: null, connector: null });
      const startedAtMs = Date.now();
      const spawned = spawnProcess(
        runtimeExecutable,
        [
          guardianEntry,
          binaryPath,
          tokenFile,
          originTarget.socketPath,
          String(originTarget.pid),
          String(originPort),
        ],
        withHideInherit({
          env: minimalGuardianEnvironment(environment),
          detached: platform !== "win32",
          shell: false,
          windowsHide: true,
          // This open pipe is the parent-death signal. The guardian owns both
          // gateway and connector and tears them down on EOF.
          stdio: ["pipe", "pipe", "ignore"],
        }),
      );
      child = spawned;
      const identity = { startedAtMs, issuer: access.issuer, connector: null };
      identities.set(spawned, identity);
      saveRecord(spawned);
      trackConnector(spawned, (pid) => {
        if (identity.connector || !recordFile) return;
        identity.connector = { pid, created: null };
        saveRecord(spawned);
        void Promise.resolve()
          .then(() => processCreatedAt(pid))
          .then((created) => {
            if (!created || identity.connector?.pid !== pid || identity.connector.created) return;
            identity.connector.created = created;
            saveRecord(spawned);
          })
          .catch(() => {});
      });
      const cancellationController = new AbortController();
      let resolveCancellation;
      const cancellation = new Promise((resolve) => {
        resolveCancellation = resolve;
      });
      let cancelled = false;
      attemptHandle = {
        generation: ownedGeneration,
        cancel() {
          if (cancelled) return;
          cancelled = true;
          cancellationController.abort();
          resolveCancellation(false);
        },
      };
      activeAttempt = attemptHandle;
      let terminated = false;
      let expectedStop = false;
      let resolveExit;
      const exit = new Promise((resolve) => {
        resolveExit = resolve;
      });
      const onTerminated = () => {
        if (terminated) return;
        terminated = true;
        resolveExit();
        removeTokenFile(attemptTokenFile);
        watchExit(
          spawned,
          () => {
            if (!expectedStop && desired && ownedGeneration === generation) {
              scheduleRetry("The secure connection stopped unexpectedly.", ownedGeneration);
            }
          },
          (run) => afterOutputClosed(spawned, run),
        );
      };
      spawned.once("exit", onTerminated);
      // Only a failed spawn has no process. A failed signal is not an exit.
      spawned.on("error", () => {
        if (!Number.isSafeInteger(spawned.pid)) onTerminated();
      });

      const deadline = Date.now() + verifyTimeoutMs;
      while (desired && ownedGeneration === generation && child === spawned && !terminated) {
        const verified = await Promise.race([
          verifyHostedEndpoint(access.endpoint, {
            fetchImpl,
            timeoutSignal,
            timeoutMs: verifyRequestTimeoutMs,
            cancellationSignal: cancellationController.signal,
          }).catch(() => false),
          exit.then(() => false),
          cancellation,
        ]);
        if (verified && !terminated && child === spawned && desired && ownedGeneration === generation) {
          removeTokenFile(attemptTokenFile);
          retryAttempt = 0;
          publish({ status: "ready", ready: true });
          return state;
        }
        if (Date.now() >= deadline) break;
        await Promise.race([
          new Promise((resolve) => {
            const timer = setTimeout(resolve, verifyIntervalMs);
            timer.unref?.();
          }),
          exit,
          cancellation,
        ]);
      }

      if (child === spawned && ownedGeneration === generation) {
        // Invalidate this exit before asking the child to stop, otherwise its
        // handler and this failed attempt both schedule a retry.
        expectedStop = true;
        await terminateChild(spawned, stopGraceMs, platform);
        expectedStop = false;
      }
      removeTokenFile(attemptTokenFile);
      if (desired && ownedGeneration === generation) {
        if (child) return stillRunning();
        scheduleRetry("The secure connection could not be verified.", ownedGeneration);
      }
      return state;
    } catch {
      removeTokenFile(attemptTokenFile);
      // No guardian was spawned, so the record written before it names none.
      if (!child) removeRecord();
      if (child && ownedGeneration === generation) await terminateChild(child, stopGraceMs, platform);
      if (desired && ownedGeneration === generation) {
        if (child) return stillRunning();
        scheduleRetry("The secure connection could not start.", ownedGeneration);
      }
      return state;
    } finally {
      if (activeAttempt === attemptHandle) activeAttempt = null;
    }
  };

  api = Object.freeze({
    getStatus() {
      return state;
    },

    start(rawAccess) {
      const requestedRevision = ++intentRevision;
      return serialize(async () => {
        // A stop requested before this queued start began wins. This matters
        // during app shutdown, when start and quit can land in one event-loop
        // turn before either transition has acquired the queue.
        if (requestedRevision !== intentRevision) return state;
        const normalized = normalizeManagedCompanionAccess({
          [MANAGED_COMPANION_ENDPOINT_FIELD]: rawAccess?.endpoint,
          [MANAGED_COMPANION_TOKEN_FIELD]: rawAccess?.token,
        });
        const normalizedOriginTarget = validCompanionOriginTarget(rawAccess?.originTarget)
          ? Object.freeze({
              pid: rawAccess.originTarget.pid,
              socketPath: rawAccess.originTarget.socketPath,
            })
          : null;
        if (
          desired &&
          normalized &&
          access?.endpoint === normalized.endpoint &&
          access?.token === normalized.token &&
          originTarget?.pid === normalizedOriginTarget?.pid &&
          originTarget?.socketPath === normalizedOriginTarget?.socketPath &&
          child
        ) {
          return state;
        }
        generation += 1;
        desired = false;
        retryAttempt = 0;
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = null;
        if (child) await terminateChild(child, stopGraceMs, platform);
        await awaitExitCheck(child);
        removeTokenFile();
        if (child) {
          // Never a second connector: this start waits for the proven exit.
          blockedStart = { revision: requestedRevision, access: rawAccess };
          return stillRunning();
        }
        if (requestedRevision !== intentRevision) return state;
        desired = Boolean(normalized);
        // The issuer only labels the record; it is never sent anywhere here.
        access = normalized && {
          ...normalized,
          issuer: isString(rawAccess?.issuer) && rawAccess.issuer.length <= 2_048 ? rawAccess.issuer : null,
        };
        originTarget = normalizedOriginTarget;
        if (!access) {
          return publish({
            status: "unconfigured",
            ready: false,
            error: "Sign in to enable a secure connection from any network.",
          });
        }
        return attempt(generation);
      });
    },

    stop() {
      // Stop intent must not wait behind a 15-second startup probe. Invalidate
      // the attempt, wake its verification race, and signal cloudflared now;
      // the serialized tail only publishes the final stable state.
      const requestedRevision = ++intentRevision;
      desired = false;
      generation += 1;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      activeAttempt?.cancel();
      removeTokenFile();
      blockedStart = null;
      const terminated = terminateChild(child, stopGraceMs, platform);

      return serialize(async () => {
        await terminated;
        await awaitExitCheck(child);
        if (child) return stillRunning();
        if (requestedRevision !== intentRevision) return state;
        return publish({ status: "stopped", ready: false });
      });
    },

    shutdown() {
      return this.stop();
    },
  });

  // A connector the previous launch recorded blocks every start until it is
  // proven gone. Its own connector, matched by PID and creation time, is
  // ended: no guardian of that launch is left to stop it.
  const previous = recordFile ? readRecord() : undefined;
  if (previous !== undefined) {
    const placeholder = { pid: previous?.guardian?.pid ?? 0, exitCode: 0, signalCode: null };
    identities.set(placeholder, { record: previous });
    child = placeholder;
    watchExit(placeholder);
  }
  return api;
}
