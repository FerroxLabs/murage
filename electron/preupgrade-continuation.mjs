/** Existing host/coordinator own persistence and artifact validation. These
 * joins never infer installation from a void native-updater result. */
export async function prepareBackedUpInstall(candidate,{backup,prepareNormal,withoutBackup}) {
  let result;
  try{result=backup?await backup.requestUpgrade(candidate,withoutBackup):{status:"continue"};}
  catch(error){
    const state=backup?.internalStatus?.();
    if(!candidate||!state?.enabled||!state.schedule.preUpgrade||error?.stopped||
      !(error?.backupFailed||["BACKUP_TOOL_UNAVAILABLE","BACKUP_BUSY"].includes(error?.message)))throw error;
    return {status:"backup-failed",revision:state.revision,jobId:state.job?.id};
  }
  if(result?.status==="deferred"||result?.status==="stopped"||result?.status==="backup-failed")return result;
  if(result?.status!=="continue")throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
  await prepareNormal();
  return {status:"continue"};
}

/** Only a failed safety copy, never an ambiguous installer, may offer this decision. */
export async function recoverBackedUpInstall({backup,failed,updater,proceed,cleanup,assertActive=()=>{}}){
  const candidate=failed.job?.handoff?.upgrade;
  if(!candidate||failed.phase!=="needs-review"||failed.offerInvalid||failed.hopsInvalid)throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
  return updater.resumeInstall(candidate,{assertActive,beforeInstall:async actual=>{
    assertActive();
    if(proceed)backup.dismissFailedUpgrade(failed);
    else{
      await backup.retryUpgradeOffline(failed);
      assertActive();
      await backup.markUpgradeInstallRequested(actual);
    }
    assertActive();
    await cleanup();
    return {status:"continue"};
  }});
}

export async function resumeBackedUpInstall({backup,updater,currentVersion,cleanup,operation}) {
  operation?.assertActive();
  const pending=backup.pendingUpgrade();
  if(!pending)return {status:"none"};
  if(pending.phase==="install-requested"){
    if(currentVersion!==pending.candidate.version)throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
    operation?.assertActive();
    await backup.completeUpgrade(currentVersion);
    return {status:"completed"};
  }
  if(pending.phase!=="return-pending")throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
  await backup.verifyUpgrade(pending.candidate);
  operation?.assertActive();
  const result=await updater.resumeInstall(pending.candidate,{assertActive:()=>operation?.assertActive(),onFailure:error=>operation?.fail(error),beforeInstall:async actual=>{
    operation?.assertActive();
    await backup.markUpgradeInstallRequested(actual);
    operation?.assertActive();
    await cleanup();
    operation?.assertActive();
    return {status:"continue"};
  }});
  if(result?.status==="stopped")return result;
  if(result?.status!=="install-requested")throw Error("BACKUP_UPGRADE_REVIEW_REQUIRED");
  return result;
}
