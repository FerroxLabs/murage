// Remote providers have no local process launcher and are outside the scan.
export const remoteLaunchDispositions = [{ file: "server/drivers/boxagent.ts", kind: "NOT-ENGINE", reason: "Remote provider events do not create local command approval requests." }] as const;
