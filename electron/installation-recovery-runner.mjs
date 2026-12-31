import { normalizeBackupAgeDiagnostic } from "./backup-age-attestation.mjs";
import { captureFailureObject, captureFailurePath, normalizeCaptureCause } from "../shared/backup-capture-failure.mjs";
import { recoveryDesktopSummary } from "./installation-recovery-protocol.mjs";
import { stepBackReason } from "./prepare-work-pending.mjs";
import { BACKUP_PROGRESS_MESSAGE, normalizeBackupProgress } from "../shared/backup-progress.mjs";

const fail = code => Object.assign(new Error(code), { code });
/** Keep an exact utility child tracked until exit and stdout completion.
 * Raw stderr is drained, not forwarded to the recovery UI or logs. */
export async function runInstallationRecoveryWorker({ fork, entry, args, env, track, readIdentity, onProgress, timeoutMs = 20 * 60_000 }) {
  const child = fork(entry, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const lifecycle = track(child);
  let bytes = 0, output = "", exitCode = null, invalidOutput = false;
  const recovery = args[0] === "inspect-encrypted" || args[0] === "restore-encrypted-new";
  let timer, lastStep, lastDone;
  let receivedPrivateResult = false;
  let inputUsed=false;
  child.once("exit", code => { exitCode = code; });
  child.stderr?.on("data", () => {});
  const drained = new Promise(resolve => {
    child.on("message", raw => {
      const message = raw?.data ?? raw;
      // Progress can extend the wait, never establish success.
      if(message?.type===BACKUP_PROGRESS_MESSAGE){
        const note = normalizeBackupProgress(message);
        if (!note || receivedPrivateResult || lifecycle.exited) return;
        if (recovery && (note.step !== lastStep || note.done > (lastDone ?? 0))) {
          lastStep = note.step;
          lastDone = note.done;
          timer?.refresh();
        }
        if (args[0] === "backup-encrypted") try { onProgress?.(note); } catch { /* Display only. */ }
        return;
      }
      if(message?.type==="murage:recovery-input-ready"){
        if(inputUsed||typeof readIdentity!=="function"||!args[0]?.includes("encrypted")||!/^[a-f0-9-]{36}$/.test(message.nonce)){
          invalidOutput=true;resolve();void lifecycle.stop().catch(()=>{});return;
        }
        inputUsed=true;
        void Promise.resolve().then(()=>{if(invalidOutput||lifecycle.exited)throw fail("INVALID_RECOVERY_INPUT");return readIdentity();}).then(identity=>{
          if(invalidOutput||typeof identity!=="string"||Buffer.byteLength(identity)>4096||lifecycle.exited)throw fail("INVALID_RECOVERY_INPUT");
          child.postMessage({type:"murage:recovery-input",nonce:message.nonce,identity});
        }).catch(()=>{invalidOutput=true;resolve();void lifecycle.stop().catch(()=>{});});
        return;
      }
      if (message?.type !== "murage:recovery-result") return;
      try {
        if (receivedPrivateResult || !/^[a-f0-9-]{36}$/.test(message.nonce) || !message.result || typeof message.result !== "object") throw fail("INVALID_RECOVERY_RESULT");
        const encoded = JSON.stringify(message.result);
        if (Buffer.byteLength(encoded) > 256 * 1024) throw fail("INVALID_RECOVERY_RESULT");
        receivedPrivateResult = true;
        output = encoded;
        child.postMessage({ type: "murage:recovery-result-ack", nonce: message.nonce });
        resolve();
      } catch {
        invalidOutput = true;
        resolve();
        void lifecycle.stop().catch(() => {});
      }
    });
    if (!child.stdout) { invalidOutput = true; resolve(); return; }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 256 * 1024) {
        invalidOutput = true;
        void lifecycle.stop().catch(() => {});
      } else if (!invalidOutput && !receivedPrivateResult) output += String(chunk);
    });
    child.stdout.once("end", resolve);
    child.stdout.once("error", () => { invalidOutput = true; resolve(); });
  });
  const stalled = new Promise((_, reject) => { timer = setTimeout(reject, timeoutMs); });
  try { await Promise.race([Promise.all([lifecycle.exit, drained]), stalled]); }
  catch {
    invalidOutput = true;
    const observation = { workerExited: lifecycle.exited, outputBytes: bytes, workerExitCode: exitCode };
    await lifecycle.stop();
    throw Object.assign(fail("RECOVERY_WORKER_TIMEOUT"), observation);
  } finally { clearTimeout(timer); }
  if (invalidOutput || lifecycle.failed) throw fail("INVALID_RECOVERY_RESULT");
  let result;
  try { result = JSON.parse(output); } catch { throw fail("INVALID_RECOVERY_RESULT"); }
  if (exitCode !== 0 || result?.ok !== true) {
    const code = typeof result?.error === "string" && /^[A-Z][A-Z0-9_]{0,100}$/.test(result.error) ? result.error : "RECOVERY_OPERATION_FAILED";
    const backupAgeAttestation=code==="AGE_TOOL_UNVERIFIED"?normalizeBackupAgeDiagnostic(result.backupAgeAttestation):null;
    // Redacted again here: the worker's record is not trusted to be clean.
    let captureCause=null;try{captureCause=normalizeCaptureCause(result.cause);}catch{/* Log detail never changes the result. */}
    const path=captureFailurePath(result.path);
    const object=captureFailureObject(code,result.object);
    const reason=stepBackReason(code,result?.reason);
    throw Object.assign(fail(code),reason?{reason}:{},result?.notebooksCleaned===true?{notebooksCleaned:true}:{},(process.platform==="win32"||code==="AGE_PROCESS_CLOSE_UNCONFIRMED")&&typeof result.retainedDirectory==="string"&&result.retainedDirectory.length<=8192?{retainedDirectory:result.retainedDirectory}:{},backupAgeAttestation?{backupAgeAttestation}:{},captureCause?{captureCause}:{},path?{path}:{},object?{object}:{});
  }
  // memory-downgrade --to 14 (to 1.0.24), --to 15 (to 1.0.25) and --to 16 (to 1.0.26) answer as memory-step-back; any
  // other answer to them is refused
  const stepBack = args[0] === "memory-downgrade" && args[3] === "--to" && ["14", "15", "16"].includes(args[4]) ? args[4] : null;
  const expected = stepBack ? "memory-step-back" : args[0];
  if (result.operation !== expected) throw fail("INVALID_RECOVERY_RESULT");
  // a downgrade answers for the version it was asked for: a 1.0.2 prepare (--to 10) never reads a --to 13 answer as done, nor the reverse
  if (expected === "memory-downgrade" && (args[3] !== "--to" || result.to !== Number(args[4]))) throw fail("INVALID_RECOVERY_RESULT");
  let summary;
  try { summary = recoveryDesktopSummary(result); } catch { throw fail("INVALID_RECOVERY_RESULT"); }
  // and a step back answers for its own release: the 1.0.24 notebook fields to --to 14 only, the memory format alone to --to 15 and 16,
  // never one newer than the format that release reads
  if (stepBack && ((stepBack === "14") !== (summary.exported !== undefined) || summary.memoryFormat?.to > Number(stepBack))) throw fail("INVALID_RECOVERY_RESULT");
  return summary;
}
