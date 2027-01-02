import "../shared/win-hide-child-process.mjs";
import { enforceProxyLaunchGuard } from "./proxy-launch-guard.mjs";
// 1.0.9 Sentinel: right after the guard module (which only defines the guard), so a Windows Sentinel task launch runs
// its one scan and exits before any other module of the app evaluates.
import "./sentinel-trampoline-entry.mjs";
// q1023-seanclean: the hidden one-time memory clean-up (--memory-reset-hidden-rules) runs and exits here, before the app.
import "./memory-reset-entry.mjs";
// Electron 44: the app's own net requests never hand over a platform client certificate (registered before any request).
import "./net-client-certificate.mjs";
import { protectPasswordProcess } from "../shared/password-process-protection.mjs";
import { loadPasswordNativeAddon } from "./password-native-addon.mjs";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { createBrowserPopouts, BROWSER_POPOUT_PLATFORMS } from "./browser-popout.mjs";
import { createDeferredStartup } from "./deferred-startup.mjs";
import { settleDesktopStartup, fallbackDesktopStartup, terminalDesktopStartup, startupFailureCode, startupFailureBox } from "./startup-settle.mjs";
import { showStillClosing } from "./quit-still-closing.mjs";
import {backupStartupDispatch, explicitBackupReturn} from "./backup-startup.mjs";
import { createSentinelHost } from "./sentinel-host.mjs";
import { sentinelNames } from "./sentinel-schedule.mjs";
import { createUpdateLaunchPause } from "./update-launch-pause.mjs";
import { FluxSigninError, assertFluxDesktopSigninEnabled, cancelFluxDesktopSignin, readEmailOwnerToken, runFluxDesktopSignin, unsavedKeyError } from "./flux-desktop-signin.mjs";
import { writeCallTrace } from "./call-trace.mjs";
import { createProviderBankReconciliation, fenceProviderDocumentUpdate, mutateProviderCredentials } from "./provider-connection-control.mjs";
import { closedVolumeProblem } from "./backup-closed-volume.mjs";
import { portAvailable } from "./port-availability.mjs";
import { launchSecretVia, moveWorkspaceSecrets, sendLaunchSecretParent, WORKSPACE_SECRETS } from "./launch-secret.mjs";
import { mutateFluxCredentials } from "./flux-connection-control.mjs";
import { CRASH_WINDOW_MS, createServerSupervisor, exitCodeNote } from "./server-supervisor.mjs";
import { launchIdOf, openChatThread, postQuestion, restartedWindowTarget } from "./server-follow.mjs";
import { compileCacheEnvironment } from "./compile-cache.mjs";
import { createDesktopTrace } from "./desktop-trace.mjs";
import { app, BaseWindow, BrowserWindow, WebContentsView, clipboard, desktopCapturer, dialog, ipcMain as electronIpcMain, Menu, MenuItem, MessageChannelMain, Notification, Tray, nativeImage, nativeTheme, net, powerMonitor, powerSaveBlocker, safeStorage, screen, session, shell as electronShell, systemPreferences, utilityProcess, webContents } from "electron";
import { createOsShell } from "./os-shell.mjs";
import { protocol as electronProtocol } from "electron";
import { globalShortcut } from "electron";
import { createCrashDumpLinker, crashDumpNamesInLog, pruneCrashDumps, unnamedCrashDumps } from "./crash-dumps.mjs";
import { installCloudHome, cloudHomeEnabled } from "./cloud-home-window.mjs";
import { resolveCloudControlPlane } from "./cloud-control-plane.mjs";
import { createCloudLiveGate } from "./cloud-live.mjs";
import { desktopGrantsEnabled } from "./cloud-desktop-grants.mjs";
import { channelClass } from "./ipc-channel-classes.mjs";
import { writeClipboardText } from "./clipboard-write.mjs";
import { COPY as CLOUD_COPY, createCloudHomeClient, createNativeStepUpConfirm } from "./cloud-home-client.mjs";
import { desktopStepUpLanguage } from "./step-up-locale.mjs";
import { helpStepBacks, previousRelease, stepBackTarget } from "./previous-release.mjs";
import { voiceFinishingDialog } from "./prepare-voice-finishing.mjs";
import { downgradeWorkPendingMessage } from "./prepare-work-pending.mjs";
import { cloudHomesDirectoryName, createCloudHomeStore } from "./cloud-home-store.mjs";
import { applyBrowserNetwork, createBrowserProxyStore, runBrowserNetworkCommand } from "./browser-proxy-settings.mjs";
import { registerCloudHomeIpc } from "./cloud-home-ipc.mjs";
import { doorLinkFromCommandLine, doorLinkFromDeepLink, parseDoorLink, parseOpenCloudLink } from "./cloud-door-link.mjs";
import { createCloudLinkQueue, handleCloudLink } from "./cloud-link-queue.mjs";
import { handOffDoorLink, needsDoorHandoff, sealDuringHandoff, takeLateHandoffLinks, takeStashedDoorLinks } from "./cloud-link-handoff.mjs";
import { configureLinuxPasswordStore } from "./linux-password-store.mjs";
import { ensureLinuxUrlHandler } from "./linux-url-handler.mjs";
import { createEngineLoginRelay, registerEngineLoginIpc } from "./cloud-home-engine-login.mjs";
import { createNotificationAuthorization } from "./notification-authorization.mjs";
import { createApprovalNotifications, createWindowsBanners } from "./approval-notification.mjs";
import { BACKUP_MODE_ARGUMENT, BACKUP_TOOL_STUCK_AFTER, createBackupModeController, createBackupToolCapability, createResticToolCapability, prepareBackupRestart } from "./backup-mode.mjs";
import { BACKUP_SCHEDULE_BINDINGS_KEY, createBackupScheduleHost, firstRunWithoutHost, setUpBackupsRequest, forgetAttemptOfOlderVersion } from "./backup-schedule-host.mjs";
import { BACKUP_UNAVAILABLE_SENTENCES, backupUnavailableCode, captureFailureSentence, describeCaptureError } from "../shared/backup-capture-failure.mjs";
import { pathWithin } from "../shared/path-identity.mjs";
import { cloudNoticeStore, createRecoveryKeyFlow, defaultRecoveryKeyFolder, hostCloudFolder, recoveryKeyAutomaticExclusions, recoveryKeyFolderStore, settleRecoveryKeyRequest } from "./backup-recovery-key.mjs";
import { CLOSED_DUE_FLAG,CLOSED_DESCRIPTOR_FLAG,parseClosedBackupArguments,readClosedBackupDescriptor,closedProfileEnvironment,assertClosedProfileBinding,closedInstallationIdentity } from "./backup-closed-profile.mjs";
import { createClosedBackupController,closedControlDirectory } from "./backup-closed-controller.mjs";
import { tightenOwnedDirectory } from "./private-directory.mjs";
import { acknowledgedRelaunchHandoff, relaunchBlockedCode, relaunchDesktop } from "./desktop-relaunch.mjs";
import { backupRefusal } from "./backup-waiting.mjs";
import { announceBackupFailure, announceBackupResult, backupStopCommitted, serialAnnouncer } from "./backup-failure-notice.mjs";
import { windowsElevated } from "./windows-elevation.mjs";
import { createNativeClosedBackupProvider } from "./backup-closed-native.mjs";
import { createRemotePasswordStore } from "./backup-remote-password.mjs";
import { MAX_BACKUP_BYTES } from "../shared/backup-max-bytes.mjs";
import { MAX_BACKUP_DURATION_MS, withoutBackupBudgetArgument } from "../shared/backup-budget.mjs";
import { downloadFolderShared } from "./backup-remote-export.mjs";
import { backupFolderRefusal } from "./backup-folder-check.mjs";
import { remoteWorkDirectory,remoteSshDirectory,prepareRemoteFolder,remoteControlDirectory,localAppDataDirectory,ensureRemoteControlDirectory,forgetRemoteWorkDirectory,remoteControlSharedFolder } from "./backup-remote-runtime.mjs";
import { packagedResticPath } from "./backup-restic-attestation.mjs";
import { execFile } from "node:child_process";
import { spawnOwnFds as spawn } from "./spawn-own-fds.mjs";
import { createBackgroundLifecycle, linuxTrayHostAvailable } from "./background-lifecycle.mjs";
import { createNotifySurfaces } from "./notify-surfaces.mjs";
import { notifyCapabilities, linuxSessionType } from "./notify-capabilities.mjs";
import { createGlobalShortcut, enableGlobalShortcutPortal, globalShortcutPortalAvailable } from "./global-shortcut.mjs";
import { createBadgeSurfaces, createUnreadBadgeIcon, overlayLabel, parseMurageTask, routeMurageTask } from "./badge-surfaces.mjs";
import { badgeSurfaceText } from "./badge-surface-copy.mjs";
import { createAttentionActions } from "./attention-actions.mjs";
import { createConnectorNoticeReceipts } from "./connector-notice-receipts.mjs";
import { createAttentionMain } from "./attention-main.mjs";
import { createPresenceGuard } from "./presence-guard.mjs";
import { attentionRouterDeps, createAttentionSurfaces } from "./attention-surfaces.mjs";
import { createBannerApprovals, bannerActionsOn } from "./native-banner-approvals.mjs";
import { createMacBanners } from "./mac-banners.mjs";
import { createLinuxBanners, loadSessionBus } from "./linux-notify.mjs";
import { pickNativeBanner } from "./native-banner-pick.mjs";
import { createCloudTransport, createLocalTransport } from "./attention-transport.mjs";
import { createLockState } from "./lock-state.mjs";
import { createLockReader, createLogindWatcher, wireAttentionInvalidation } from "./attention-wiring.mjs";
import { watchInboxChanges } from "./inbox-watch.mjs";
import { createAppReadiness } from "./app-readiness.mjs";
import { createRendererSessions } from "./renderer-session.mjs";
import { wirePresence } from "./presence-wiring.mjs";
import { attachLoadFailureRecovery } from "./load-failure-recovery.mjs";
import { recordedPreviousDataRoots } from "./data-root-history.mjs";
import { applyLoginProfileArguments, createBackgroundLogin, settleLoginProfile } from "./background-login.mjs";
import { createStartupSplash, splashPage, splashMode, noteVersionStarted, showBootStep as showStartupBootStep } from "./startup-splash.mjs";
import { registerStartupIpc } from "./startup-ipc.mjs";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createLoopbackServer } from "node:http";
import { createModelSignIn } from "./model-signin.mjs";
import { DESKTOP_NEW_SIGNINS } from "./model-signin-presets.mjs";
import { createMcpServers } from "./mcp-signin/service.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerRepairIpc, serverLogFile } from "./repair-ipc.mjs";
import { startCua, stopCua, beginCuaShutdown, registerCuaIpc, onServerCuaMessage, setCuaStateListener, setCuaHarnessPort, onCuaHarnessMessage, onCuaHarnessExit } from "./cua.mjs";
import { createAndroidDeviceController } from "./android-device.mjs";
import { assemblyAICredential, mintAssemblyAIStreamingToken } from "./assemblyai.mjs";
import { feedSpeech, finishSpeech, startSpeech, stopSpeech, speechActive, speechToken } from "./speech.mjs";
import {
  recorderPermissionStatus,
  recorderActive,
  saveSkillRecording,
  startRecorder,
  stopRecorder,
} from "./skill-recorder.mjs";
import { harnessResourceEnvironment, packagedGepaManifestEnvironment } from "./harness-resources.mjs";
import { openBlankTerminal } from "./terminal-launch.mjs";
import { createLocalEngineLogin, registerLocalEngineLoginIpc } from "./engine-login-local.mjs";
import { launchRecipeTerminal } from "./engine-login-terminal.mjs";
import { attachUpdaterWindow, checkForUpdatesNow, startUpdater, registerUpdaterIpc, reportUpdateNotice, useUpdateLaunchPause } from "./updater.mjs";
import { hasCustomUpdaterProfile, prepareUpdaterRestart } from "./updater-restart.mjs";
import { quitAnnouncement } from "./quit-notice.mjs";
import { prepareBackedUpInstall, recoverBackedUpInstall, resumeBackedUpInstall } from "./preupgrade-continuation.mjs";
import { createMacInstallerFallback, nativeContractSupported, observeRequestedInstall, decideRequestedInstall, landedArgument, LANDED_ARGUMENT_PREFIX, newer, OFFER_MAX_AGE_MS } from "./mac-install-guard.mjs";
import { runStartGate, refusal, cleanupRefusal } from "./update-start-gate.mjs";
import { backupSentenceWords, updateRecoveryWords } from "./update-recovery-copy.mjs";
import {
  buildDiagnosticsReport,
  readExtraProtection,
  collectChannelDiagnostics,
  diagnosticsFileName,
  formatDesktopCrashRecord,
  installDesktopCrashListeners,
  createRendererMemorySampler,
  readSafeLogTail,
} from "./diagnostics.mjs";
import { desktopFluxEnvironment, migrateMcpServerSecrets, migrateWorkspaceCredentials, workspaceCredentialEnv } from "./workspace-credentials.mjs";
import { writeFileDurable } from "./durable-write.mjs";
import { EMAIL_OWNER_MESSAGE, EMAIL_OWNER_SCOPE, ackFromDisk, isEmailSecretsSave, withEmailOwner, withEmailSecrets } from "./email-secrets.mjs";
import { phoneKeyMessage, phoneSecretsEnv, withPhoneKey } from "./phone-secrets.mjs";
import { assertIncidentExportSender, prepareSelectedIncidentReport, saveDiagnosticsReport, validateIncidentSelection } from "./incident-export.mjs";
import { activateExistingWindow } from "./single-instance.mjs";
import { pollServerIdentity } from "./server-boot-probe.mjs";
import { clearMemoryUpgradeStatus, copiedBytes, isOneTimeIndexNote, MEMORY_INDEX_STOPPED, memoryUpgradeBlockedSentence, readMemoryUpgradeStatus, upgradeTimeoutCode, watchMemoryUpgrade } from "./memory-upgrade-status.mjs";
import { watchBootProgress } from "./boot-progress-watch.mjs";
import { bootStepLine } from "./boot-step-words.mjs";
import { createUpgradeScreen } from "./upgrade-screen.mjs";
import { openNewerDataWindow } from "./newer-data-window.mjs";
import { newerDataVersion, readDataVersion, showsNewerDataScreen } from "../shared/data-version-marker.mjs";
import { restoreWindowOpenOnDisk } from "./restore-window.mjs";
import { acquireDataDirLease, dataDirLeasePaths, foreignDataDirLeaseSetAsideAvailable, inspectDataDirLease, setAsideForeignDataDirLease, unreadableLockFile } from "./data-dir-lease.mjs";
import { migrateLegacyDataDirectory } from "./data-dir-migration.mjs";
import { assertRestoreReviewed, readRestoreReview } from "./restore-review.mjs";
import { restoredConnectionProfile, restoredHarnessEnvironment, restoredBrowserPartition } from "./restored-connections.mjs";
import { openInstallationRecoveryWindow } from "./installation-recovery-window.mjs";
import { startupFailedSentence, startupRecoveryReason } from "./installation-recovery-controller.mjs";
import { backupProgressKind, openBackupProgressWindow } from "./backup-progress-window.mjs";
import { createBackupReturn, createReturnAuthority, joinExplicitQuit, revokeReturn, runOfflineBackup } from "./backup-offline-return.mjs";
import { runInstallationRecoveryWorker } from "./installation-recovery-runner.mjs";
import { captureRecoveryCopy } from "./installation-recovery-snapshot.mjs";
import { resolveInstallationSelection, retireUndoneInstallationSelection, planSeparateInstallation, allocateSeparateInstallation, publishInstallationSelection, discardSeparateInstallation } from "./installation-selection.mjs";
import { createRendererRecovery, repaintAfterGpuLoss, RECONNECTING_LINE } from "./renderer-recovery.mjs";
import { createCompanionRestarter } from "./companion-restart.mjs";
import { safeStorageSeal } from "./companion-stale.mjs";
import { createRevokeRetryWatcher } from "./companion-revoke-watcher.mjs";
import { createServerChildLifecycle, awaitOwnedWork, SERVER_CHILD_STOP_TIMEOUT_MS } from "./server-child-lifecycle.mjs";
import { createSessionEndHandler } from "./session-end.mjs";
import { createServerStopReason } from "./server-stop-reason.mjs";
import { desktopViewerPermissionAllowed } from "./desktop-viewer-permissions.mjs";
import {
  createMainWindowOpenHandler,
  OPEN_LOG_URL,
  createOpenExternalHandler,
  mainAppPermissionCheckAllowed,
  mainAppPermissionRequestAllowed,
  ownedMainSenderGate,
} from "./app-permissions.mjs";
import { explainOwnedMainSender, isOwnedMainSender, mainRendererOrigin } from "./main-trust.mjs";
import { createMainNavigationGuard, createOwnedMainIpc, rendererOriginArguments } from "./main-ipc-trust.mjs";
import { packageUrlFromCommandLine, packageUrlFromDeepLink } from "./package-link.mjs";
import { guardSettingsWindowClose, windowChromeOptions } from "./window-chrome.mjs";
import { defaultSaveName } from "./save-file.mjs";
import { activeDesktopDataRoot, createSaveFileHandler, createSkillRecordingSaveHandler } from "./native-file-handlers.mjs";
import { createConfirmDialogHandler } from "./confirm-dialog.mjs";
import { verifiedArtifactNativePath } from "./artifact-action.mjs";
import { createWorkspaceFileActionHandler, fetchWorkspaceNativeFile } from "./workspace-file-actions.mjs";
import { configureWaylandColorManager, linuxGpuDecision } from "./linux-gpu.mjs";
import { pasteMenuItem } from "./paste-menu-item.mjs";
import { windowStyles, mark as windowMark } from "./look.mjs";
import { createServerConnections, openServerPrompt } from "./server-connection.mjs";
import {
  applyComposioCredentialResult, applyComposioCustodyDelta, readComposioCustody,
  composioLegacyBrokerUntil,
  fluxComposioAccess,
  fluxComposioBrokerUrl,
  MANAGED_COMPOSIO_UPDATE_OPTIONS,
  managedComposioAccess,
  managedComposioChildEnvironment,
  normalizeManagedComposioBrokerUrl,
  publicComposioLegacyClaim,
  withComposioCredentialChange,
} from "./managed-composio.mjs";
import { createDesktopComposioProducers } from "./composio-desktop-producers.mjs";
import { createComposioLifecycle } from "./composio-lifecycle.mjs";
import { createComposioAdmissionHost } from "./composio-admission-port.mjs";
import { createComposioAdmissionStore } from "./composio-admission-store.mjs";
import { mintLabel } from "./install-id.mjs";
import { createLifecycleScheduler, createTokenRejectionHandler, TOKEN_TAKEN_OVER } from "./composio-lifecycle-policy.mjs";
import {
  createManagedCompanionTunnel,
  managedCompanionTunnelAccess,
  resolveCloudflaredBinary,
  resolveManagedCompanionGuardian,
  withManagedCompanionTunnelAccess,
  withoutManagedCompanionTunnelAccess,
} from "./managed-companion-tunnel.mjs";
import { createSecureCredentialState } from "./secure-credential-state.mjs";
import { isKnownSkin, skinChrome } from "./skin-overlay.cjs";
import { readSecureCredentials, trackedCredentialUpdate, reportCredentialStoreFailure } from "./secure-credentials.mjs";
import { answerWhatsAppAuthKeyRequest, isWhatsAppAuthKeyRequest } from "./whatsapp-auth-key.mjs";
import { createControlPlaneClient } from "./control-plane-client.mjs";
import {
  accountTokenFor,
  companionAccountIssuer,
  createCompanionAccountService,
  resolveCompanionControlPlaneURL,
} from "./companion-account-service.mjs";
import capabilitiesModule from "./capabilities.cjs";

// Explicit fixture/profile isolation must precede credentials and the instance lock.
// Ordinary installed launches keep Electron's default paths unchanged.
// A server proxy or worker started without ELECTRON_RUN_AS_NODE would otherwise run on as a second app (G5): it exits
// here, before any other work and before the single-instance lock.
enforceProxyLaunchGuard();
const osShell = createOsShell(electronShell);
const closedBackupRequested=process.argv.includes(CLOSED_DUE_FLAG)||process.argv.includes(CLOSED_DESCRIPTOR_FLAG);
function writeClosedBackupResult(status){fs.writeSync(1,JSON.stringify({type:"murage:closed-backup-result",status})+"\n");}
let closedBackupInvocation=null,closedBackupDescriptor=null;
if(closedBackupRequested){
  try{
    if(!app.isPackaged)throw Error("BACKUP_CLOSED_UNAVAILABLE");
    closedBackupInvocation=parseClosedBackupArguments(process.argv.slice(1));
    closedBackupDescriptor=readClosedBackupDescriptor(closedBackupInvocation.descriptorPath);
    assertClosedProfileBinding(closedBackupDescriptor);
    Object.assign(process.env,closedProfileEnvironment(closedBackupInvocation,closedBackupDescriptor,process.env));
  }catch{
    writeClosedBackupResult("unavailable");process.exit(0);
  }
}
const loginCopyDir=applyLoginProfileArguments(process.argv,process.env)?settleLoginProfile(process.env,{dataDir:path.join(app.getPath("home"),".murage"),userData:app.getPath("userData")}):null;
if (process.env.MURAGE_USER_DATA !== undefined) {
  const userData = process.env.MURAGE_USER_DATA;
  const dataDir = process.env.MURAGE_DATA_DIR;
  if (!userData || !path.isAbsolute(userData) || !dataDir || !path.isAbsolute(dataDir)
    || !fs.lstatSync(userData).isDirectory() || !fs.lstatSync(dataDir).isDirectory()
    || fs.lstatSync(userData).isSymbolicLink() || fs.lstatSync(dataDir).isSymbolicLink()) {
    throw new Error("MURAGE_USER_DATA requires existing absolute non-symlink user-data and MURAGE_DATA_DIR directories");
  }
  const isolatedUserData = fs.realpathSync(userData);
  app.setPath("userData", isolatedUserData);
  app.setPath("sessionData", isolatedUserData);
  app.setAppLogsPath(path.join(isolatedUserData, "logs"));
}

const { desktopCapabilities, nativeDesktopActions } = capabilitiesModule;
// Keep this outside the profile-isolation slice, but before Electron is ready.
configureLinuxPasswordStore({ commandLine: app.commandLine });
if(process.platform==="linux"&&linuxSessionType(process.env)==="wayland")enableGlobalShortcutPortal(app.commandLine);
// Inherit the hard OS core limit before launching renderers or the server.
// This remains a shared process safeguard; users.create has no native password UI.
const nativeAddon = loadPasswordNativeAddon({ packaged: app.isPackaged, resourcesPath: process.resourcesPath });
protectPasswordProcess({ native: nativeAddon });
// Do not start Crashpad: even a local-only minidump persists process memory.
// A process dump can include credentials.
// Legacy dump discovery/export below is retained for files from earlier runs.
const nativeActions = nativeDesktopActions(process.platform);
const companionToken = randomBytes(32).toString("hex");
const require = createRequire(import.meta.url);
// ws is vendored (scripts/bundle-ws.mjs): the packaged app has no node_modules for main.
const { WebSocket: EngineLoginWebSocket } = require("./vendor/ws.cjs");
const { createDisplayMediaGuard, invokeDisplayMediaCallback, selectCaptureSource } = require(
  "./screen-preview.cjs",
);
const { STAGE_PREFIX: APPIMAGE_CUA_STAGE_PREFIX } = require("./cua-linux-bundle.cjs");
const { desktopViewerUrl, sameDesktopViewerOrigin } = require("./desktop-viewer.cjs");
const { createDesktopWorkspaceManager } = require("./desktop-workspace.cjs");
const { createBrowserSurfaceManager } = require("./browser-surface.cjs");
const { browserPartition, browserProfilePartition } = require("./browser-snapshot.cjs");
const { createBrowserHost } = require("./browser-host.cjs");
const { browserSurfaceSupported } = require("./browser-platform.cjs");
const { clearBrowserPartitionSession } = require("./browser-partition-cleanup.cjs");
const {
  postBrowserConnection,
  removeBrowserConnectionDescriptor: removeBrowserConnectionDescriptorFile,
} = require("./browser-connection-sync.cjs");
const {
  applyBrowserControlHold,
  browserLifecycleResult,
  decodeBrowserLifecycleMessage,
} = require("./browser-control-sync.cjs");
const { createCuaConnectionStore: createDescriptorStore } = require("./cua-connection.cjs");
const { normalizeUnreadCount, parseWindowState, resolveWindowState } = require("./window-state.cjs");

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Where Cloud keeps its sealed files: home records, the pending Connect, the revocation queue, the door link handoff. */
const browserProxyStore = () => createBrowserProxyStore({ safeStorage, directory: path.join(app.getPath("userData"), "browser-network") });
// BCAPP2: one folder per control plane ("cloud-homes" stays production's), so a release build never reads staging pairings.
const cloudHomesDirectory = () => path.join(app.getPath("userData"), cloudHomesDirectoryName(CLOUD_CP_ENVIRONMENT));
// Murage Cloud (B3): null only under MURAGE_DESKTOP_CLOUD=0; otherwise inert until the live gate (or, unpackaged only, the force-on flag) turns it on.
// Flag on: registers the murage-home scheme (before app ready) and starts the WP2 store/client; the proxy gets client.provider
// and client.onAuthFailure. WP4 opens the window.
// The force-on override exists only in unpackaged (development / qualification) builds; a packaged build honours only =0.
const cloudDevOverride = cloudHomeEnabled({ env: process.env, userDataDir: () => app.getPath("userData"), packaged: app.isPackaged });
const cloudCp = resolveCloudControlPlane({ env: process.env, qualification: cloudDevOverride });
// Which control plane and site Connect uses: the one the shared resolver pinned (prod in a packaged build).
const CLOUD_CP_ENVIRONMENT = cloudCp?.environment ?? "prod";
const cloudDesktopGrants = desktopGrantsEnabled();
const cloudLive = createCloudLiveGate({ resolve: () => resolveCloudControlPlane({ env: process.env }), cacheDir: () => app.getPath("userData"), warn: (m) => console.warn(`[cloud-live] ${m}`),
  hardOff: () => process.env.MURAGE_DESKTOP_CLOUD === "0" });
// NOTIFY-EVERYWHERE-1019 S4a: set at app ready (initializeAttentionActions); the callbacks below tolerate null.
let attentionActions=null,attentionWiring=null,attentionMain=null,attentionSurfaces=null,bannerNative=null,trayIcon=null;
// DESIGN 1022-cua-windows D10 a: the lock tracker, and its wiring to the current server process (win32 only).
let hostDesktopLock=null,hostDesktopWire=null;
const { cuaCleanupStage, cuaStopStageMs, routeHarnessMessage, wireHostDesktop } = require("./cua-windows-runtime.cjs");
const { LINUX_CUA_STOP_MS } = require("./cua-linux-runtime.cjs");
const cloudHome = installCloudHome({ liveGate: cloudLive, packaged: app.isPackaged, protocol: electronProtocol, session, BrowserWindow, shell: osShell, net, env: process.env,
  userDataDir: () => app.getPath("userData"), downloadsDir: () => app.getPath("downloads"), distDir: path.join(__dirname, "..", "dist"), warn: (m) => console.warn(`[cloud-home] ${m}`),
  createClient: () => createCloudHomeClient({ cp: cloudCp ? { [cloudCp.environment]: cloudCp } : {}, appVersion: app.getVersion(), cpEnvironment: CLOUD_CP_ENVIRONMENT,
    openExternal: (url) => osShell.openExternal(url), desktopGrantsEnabled: cloudDesktopGrants,
    // Both grant journals live under the existing protected Cloud credential path, with separate environment files.
    store: createCloudHomeStore({ safeStorage, directory: cloudHomesDirectory(), environment: CLOUD_CP_ENVIRONMENT,
      desktopGrantDirectory: path.join(app.getPath("userData"), cloudHomesDirectoryName("prod")) }),
    confirmStepUp: createNativeStepUpConfirm({ systemPreferences, dialog, getWindow: () => mainWindow,
      // Security confirmations always use THIS computer's language: its saved app language, then the system language,
      // then English (step-up-locale.mjs). Never the home's, so a home cannot make the dialog unreadable (MurageMain
      // 2026-11-06, design STEPUP-LOOKUPS-R2-1018.md).
      language: () => desktopStepUpLanguage({ system: systemLanguage(),
        readDesktopConfig: () => fs.readFileSync(path.join(ownedDesktopDataDir(), "config.json"), "utf8") }),
      // The bot-name lookup uses fetchHomeInfo, which never steps up, connects or refreshes.
      resolveBotName: async (homeId, botId, { signal }) => { // best effort: a bot's display name in the step-up sentence
        const list = await cloudHome?.client?.fetchHomeInfo(homeId, "/api/bots?messages=0", { signal });
        const name = Array.isArray(list?.bots) ? list.bots.find((bot) => bot?.id === botId)?.name : undefined;
        return typeof name === "string" ? name : undefined; } }) }),
  popoutState: { workAreas: () => [screen.getPrimaryDisplay(), ...screen.getAllDisplays()].map(display => display.workArea) },
  cloudPreload: path.join(__dirname, "preload-cloud.cjs"), onWindowClosed: (homeId) => { attentionWiring?.cloudWindowChanged(); attentionMain?.homeGone(homeId); applyUnreadBadge(); }, onWindowOpened: (homeId) => { attentionWiring?.cloudWindowChanged(); attentionMain?.homeGone(homeId); } });
// 127.0.0.1 explicitly — vite binds IPv4; a bare "localhost" here can
// resolve to ::1 and paint a black window
const DEV_URL = process.env.ELECTRON_START_URL ?? "http://127.0.0.1:5199";
const DEFAULT_COMPOSIO_BROKER_URL = "https://murage-composio.patient-meadow-1a11.workers.dev";
let SERVER_PORT = 8799;
const APP_ICON = path.join(__dirname, "resources/app-icon.png");
// Resolved like APP_ICON: electron/** ships inside app.asar, and fs reads
// are asar-aware, so each representation is read explicitly rather than
// relying on nativeImage finding "@2x" siblings inside the archive.
const TRAY_DIR = path.join(__dirname, "resources/tray");
function trayImage(attention) {
  const read = name => nativeImage.createFromBuffer(fs.readFileSync(path.join(TRAY_DIR, name)));
  if (process.platform === "darwin") {
    const image = nativeImage.createEmpty();
    image.addRepresentation({ scaleFactor: 1, buffer: fs.readFileSync(path.join(TRAY_DIR, "trayTemplate.png")) });
    image.addRepresentation({ scaleFactor: 2, buffer: fs.readFileSync(path.join(TRAY_DIR, "trayTemplate@2x.png")) });
    image.setTemplateImage(true);
    return image;
  }
  const name = attention ? "tray-attention" : "tray";
  if (process.platform === "win32") {
    const icon = nativeImage.createFromPath(path.join(TRAY_DIR, `${name}.ico`));
    if (!icon.isEmpty()) return icon;
    const image = nativeImage.createEmpty();
    for (const [size, scaleFactor] of [[16, 1], [24, 1.5], [32, 2], [48, 3]]) image.addRepresentation({ scaleFactor, buffer: fs.readFileSync(path.join(TRAY_DIR, `${name}-${size}.png`)) });
    return image;
  }
  return read(`${name}-32.png`);
}
let desktopViewerWindow = null;
let desktopViewerOwner = null;
let desktopViewerContextId = null;
let desktopWorkspaceManager = null;
let desktopWorkspaceOwner = null;
// The built-in browser surface (Browser tab of the computer panel): views
// live in this process; bots reach them through a loopback host whose address
// and per-boot token are sent privately to the embedded harness.
let browserSurface = null;
let browserHost = null;
const browserSurfaceIsSupported = browserSurfaceSupported(process.platform);
// Positive server assertions survive renderer reloads and surface recreation.
// A release is deliberately local-panel-only; see browser-control-sync.cjs.
const browserControlHolds = new Set();
const browserConnectionStore = createDescriptorStore({
  getUserData: () => app.getPath("userData"),
  fileName: "browser-connection.json",
});
let pendingPackageInstallUrl = packageUrlFromCommandLine(process.argv);
let mainWindow = null;
const browserPopouts = createBrowserPopouts({
  owner: () => mainWindow, origin: () => trustedRendererOrigin(), preload: path.join(__dirname, "preload.cjs"),
  createWindow: options => new BrowserWindow({ ...options, icon: APP_ICON, backgroundColor: skinChrome(persistedSkin).color }),
  readState: botId => JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), `browser-popout-${botId}.json`), "utf8")),
  writeState: (botId, state) => fs.writeFileSync(path.join(app.getPath("userData"), `browser-popout-${botId}.json`), JSON.stringify(state), { mode: 0o600 }),
  workAreas: () => [screen.getPrimaryDisplay(), ...screen.getAllDisplays()].map(display => display.workArea),
  openExternal: url => osShell.openExternal(url),
});
// When the GPU process last died, and whether a renderer reload is already
// handling the main window (so a GPU loss does not replace it twice).
let gpuLostAt = 0;
const GPU_LOSS_REPLACE_WINDOW_MS = 60_000;
const GPU_LOSS_SETTLE_MS = 3_000;
let mainRendererRecovering = false;
// The swap in progress: the window being replaced, its replacement, and what
// the person wants once the replacement shows (tray, close and focus during
// the swap update this instead of acting on a window that has not painted).
let pendingSwap = null;
let replacingMainWindow = false;
let lastWindowReplaceAt = 0;
let quitRequested = false;
let shutdownCause = null;
let startupFailureExit = false;
function noteShutdownCause(cause) {
  if (!shutdownCause || (shutdownCause === "automatic" && cause !== "automatic")) shutdownCause = cause;
}
function requestOwnerQuit() { noteShutdownCause("owner"); app.quit(); }
function recordStartupRefusal(error) {
  const code = startupFailureCode(error);
  recordDesktopCrash({ kind: "startup-refused", code });
  slog(`desktop startup refused (${code})`);
}

// Windows created to be shown that have not shown yet (startup reveal pending).
const pendingRevealWindows = new WeakSet();
// Hidden windows that should maximize when next shown (carried across swaps).
const maximizeOnShow = new WeakSet();
// B6 (S1-T3): every IPC registration in this file goes through the owned-main
// sender gate. `ipcMain` here is that gate, not Electron's, so a handler added
// later cannot forget it: another window, a subframe, a detached frame or a
// navigated-away origin is refused before any listener runs. The recovery
// window, which checks its own exact file sender, is the one raw registrar.
const refusedIpcChannels = new Set();
let lastRefusalWhy = "";
const ipcMain = createOwnedMainIpc({
  ipcMain: electronIpcMain,
  cloudPopout: { windowFor: sender => cloudHome?.browserPopouts.windowFor(sender) },
  popout: { windowFor: sender => browserPopouts.windowFor(sender), origin: () => trustedRendererOrigin() },
  // B3 WP3: only with the Cloud flag on. Off, this gate is the main-window-only gate it always was.
  cloud: cloudHome ? { isCloudSender: (event) => cloudHome.isCloudSender(event), classOf: channelClass,
    onRefused: (channel) => slog(`refused ${channel} from the Cloud-home window (local-only)`) } : undefined,
  isTrusted: (event) => {
    const expected = { window: mainWindow, origin: trustedRendererOrigin() };
    const ok = isOwnedMainSender(event, expected);
    if (!ok) lastRefusalWhy = explainOwnedMainSender(event, expected);
    return ok;
  },
  onRefused: (channel) => {
    if (refusedIpcChannels.has(channel)) return;
    refusedIpcChannels.add(channel);
    slog(`refused ${channel} from a sender other than the main Murage window (${lastRefusalWhy})`);
  },
});
// B3 WP5: the Cloud engine sign-in terminal relay, main window only. Registered at every start (MURAGE_DESKTOP_CLOUD=0 registers nothing); refuses every call until Cloud is live.
if (cloudHome?.client) registerEngineLoginIpc({ ipcMain, active: () => cloudHome.active(), relay: createEngineLoginRelay({ client: cloudHome.client,
  createSocket: (url, options) => new EngineLoginWebSocket(url, options), openExternal: (url) => osShell.openExternal(url), log: slog }) });
// Start-up screens (FIRSTRUN-1019): the cached picture the splash reads, and the What's new request from the update screen.
const startupIpc = registerStartupIpc({ gate: ipcMain, userData: () => app.getPath("userData"), getMainContents: () => ownedMainContents() });
let backgroundLifecycle=null;
// NOTIFY-EVERYWHERE-1019 S2: the device file that says which outside-the-app surfaces this computer uses. Decided from disk
// before the server spawns (the server creates messages.db), so an upgrade is never mistaken for a new install.
// NOTIFY-EVERYWHERE-1019 S4a: the one action path and the lock state. The lock state starts UNKNOWN (which counts as locked: Allow and
// Reply refused) and is fed an explicit boolean: getSystemIdleState on Mac and Windows, logind LockedHint on Linux. Every event that must
// kill outstanding tokens (lock, suspend, server restart, data-owner change, Cloud window swap, previews change) is wired here.
function initializeAttentionActions(){
  if(attentionActions)return;
  void initializeGlobalShortcut();
  initializeBadgeSurfaces();
  const logind=process.platform==="linux"?createLogindWatcher({spawn: spawnInherited}):null;
  const lock=createLockState({powerMonitor,readLocked:createLockReader({platform:process.platform,getSystemIdleState:seconds=>powerMonitor.getSystemIdleState(seconds),execFile: execFileInherited,env:process.env,healthy:()=>logind?.healthy()??true})});
  attentionActions=createAttentionActions({lock,log:line=>slog(line)});
  hostDesktopLock=lock;
  attentionWiring=wireAttentionInvalidation({actions:attentionActions,lock,powerMonitor,logind});
  // NOTIFY-EVERYWHERE-1019 S3: the router. Windows send routing ids only; main answers with the decision and, for the notification rungs,
  // tells the offering window to show it (S4a/b/c replace that with native actionable banners). Presence (full screen, sharing, Focus,
  // locked) is S3B's (electron/presence-guard.mjs): read once at each decision, and polled only while something is held.
  const presenceRun=(file,args)=>new Promise((resolve,reject)=>execFile(file,[...args],withHideInherit({timeout:1500,maxBuffer:65536,env:process.env}),(error,stdout)=>error?reject(error):resolve(String(stdout))));
  const presenceGuard=createPresenceGuard({platform:process.platform,resourcesPath:process.resourcesPath,env:process.env,run:presenceRun,lock,log:line=>slog(line)});
  // S4a/S4b/S4c: a banner's action token is minted against the transport and identity that were captured WITH the card read (never looked up
  // again at mint time), answers go through the one action path with no window context, and a click opens the card in the offering home.
  const mintBanner=({entry,surface,surfaceId,digest,transport,identity})=>{
    if(!attentionActions||!transport||identity===undefined||identity===null||!entry?.frame?.requestId)return null;
    return attentionActions.mint({approvalId:entry.frame.approvalId,requestRef:entry.frame.requestRef,actionHash:entry.frame.actionHash,home:entry.home,epoch:entry.epoch,threadId:entry.frame.threadId,messageId:entry.frame.messageId,requestId:entry.frame.requestId,digest,surface,surfaceId,identity,transport});
  };
  const bannerAct=(token,action,text)=>attentionActions.act(token,action,text);
  const bannerOpen=(route,home="local")=>{
    const candidate=home==="local"?mainWindow:cloudHome?.windows().get(home);
    const win=candidate&&!candidate.isDestroyed()?candidate:mainWindow;
    if(!win||win.isDestroyed())return;
    if(win.isMinimized())win.restore();win.show();win.focus();
    win.webContents.send("approval-notification:open",{botId:route.botId,threadId:route.threadId,messageId:route.messageId});
  };
  // A banner's Mute button has no server effect in 1.0.19 (no per-bot mute route): it opens the card instead, never answers it.
  const macBanners=process.platform==="darwin"?createMacBanners({platform:"darwin",loadAddon:()=>notificationAuthorization.addon(),mint:mintBanner,act:bannerAct,open:bannerOpen,mute:bannerOpen,log:line=>slog(line)}):null;
  const windowsBanners=process.platform==="win32"?createWindowsBanners({platform:"win32",Notification,mint:mintBanner,act:bannerAct,open:bannerOpen,
    invalidate:id=>attentionActions.invalidateSurface(id),locked:()=>lock.locked(),log:line=>slog(line),
    language:()=>{try{return desktopStepUpLanguage({system:systemLanguage(),readDesktopConfig:()=>fs.readFileSync(path.join(ownedDesktopDataDir(),"config.json"),"utf8")});}catch{return "en";}}}):null;
  const linuxBanners=process.platform==="linux"?createLinuxBanners({platform:"linux",loadBus:loadSessionBus,mint:mintBanner,act:bannerAct,open:bannerOpen,mute:bannerOpen,log:line=>slog(line),
    language:()=>{try{return desktopStepUpLanguage({system:systemLanguage(),readDesktopConfig:()=>fs.readFileSync(path.join(ownedDesktopDataDir(),"config.json"),"utf8")});}catch{return "en";}}}):null;
  attentionMain=createAttentionMain({
    connectorReceipts:createConnectorNoticeReceipts(path.join(ownedDesktopDataDir(),"connector-notice-receipts.json")),
    isAppFocused:()=>BrowserWindow.getFocusedWindow() !== null && !attentionSurfaces?.restingFocus(),
    prefs:()=>notifySurfaces?.get()??null,prefsTrusted:()=>notifySurfaces?.trusted===true,
    shuttingDown:()=>desktopShutdownStarted,
    homes:()=>["local",...(cloudHome?.windows().keys()??[])],
    homeExpected:home=>home==="local"?!desktopShutdownStarted:cloudHome?.windows().get(home)?.isDestroyed()===false,
    presence:presenceGuard,watchPresence:()=>presenceGuard.watch(),
    sendToSession:(home,session,message)=>{
      const win=home==="local"?mainWindow:cloudHome?.windows().get(home);
      if(!win||win.isDestroyed())return false;
      const bound=rendererSessions.current(win.webContents);
      if(!bound?.alive||bound.home!==home||bound.session!==session)return false;
      return attentionSend(home,message);
    },
    createNotice:options=>new Notification(options),
    // S4a/S4b/S4c through S3R's one native seam: actionable banners where they can post, else today's notifier
    // (Mac, Windows) or a plain main notice (Linux). See electron/native-banner-approvals.mjs.
    nativeApprovals:bannerNative=createBannerApprovals({
      banner:pickNativeBanner({platform:process.platform,mac:macBanners,linux:linuxBanners,windows:windowsBanners}),
      base:process.platform==="linux"?null:(()=>{
        let onEvict;
        const notifier=key=>{
          const home=key.split("|")[0];
          const show=home==="local"?showApprovalNotification:cloudApprovalNotifier(home);
          show.setOnEvict?.(onEvict);return show;
        };
        return {
          async prepare(input,options){
            const show=notifier(options.key),result=await show.prepare(input,options);
            return result.ok?{ok:true,prepared:{inner:result.prepared,words:result.prepared.words}}:{ok:false};
          },
          present(prepared,options){prepared.inner.words=prepared.words;return notifier(options.key).present(prepared.inner,options);},
          close:key=>notifier(key).close(key),setOnEvict:fn=>{onEvict=fn;},
        };
      })(),
      createNotice:options=>new Notification(options),transportFor:attentionTransportFor,mint:mintBanner,
      actionsOn:()=>bannerActionsOn(notifySurfaces?.get()),log:line=>slog(line)}),
    // The router's outside surfaces (S9 bubble, N01 pill, pill receipts, counts): attention-surfaces.mjs, built after the router.
    ...attentionRouterDeps(()=>attentionSurfaces),
    onOpen:target=>{
      const candidate=target.home==="local"?mainWindow:cloudHome?.windows().get(target.home);
      const win=target.session&&candidate&&!candidate.isDestroyed()&&rendererSessions.current(candidate.webContents)?.session===target.session?candidate:mainWindow;
      if(!win||win.isDestroyed())return;
      if(win.isMinimized())win.restore();win.show();win.focus();
      win.webContents.send("approval-notification:open",{botId:target.botId,threadId:target.threadId,messageId:target.messageId,...(target.reconnectIncidentId?{reconnectIncidentId:target.reconnectIncidentId}:{})});
    },
    openRecovered:target=>{
      const candidate=target.home==="local"?mainWindow:cloudHome?.windows().get(target.home);
      if(candidate&&!candidate.isDestroyed()&&(target.home==="local"||cloudHome?.client?.homeOrigin(target.home))){
        bannerOpen(target,target.home);return;
      }
      if(mainWindow&&!mainWindow.isDestroyed()){
        if(mainWindow.isMinimized())mainWindow.restore();mainWindow.show();mainWindow.focus();
      }
    },
    transportFor:attentionTransportFor,
    invalidateTokens:()=>{},
    onPreviewsChanged:()=>{attentionWiring?.previewsChanged();attentionSurfaces?.invalidateAll();void attentionSurfaces?.sync();},
    readPreviews:async home=>{
      let config;
      if(home==="local")config=await harnessJson("/api/config");
      else{const client=cloudHome?.client;if(!client)return null;const response=await client.fetch(home,"/api/config");if(response.status!==200)return null;config=JSON.parse(await response.text());}
      const previews=config?.notifications?.previewContent;
      return typeof previews==="boolean"?previews:null;
    },
    pinnedBotId:()=>notifySurfaces?.get()?.pinnedBotId??null,
    log:line=>slog(line)});
  // R6: every presence event bumps the guard's revision and asks for a complete read; only the guard's committed change releases held items.
  wirePresence({lock,presenceGuard,attentionMain,powerMonitor});
  app.on("browser-window-blur",attentionMain.focusChanged);
  app.on("browser-window-focus",attentionMain.focusChanged);
  // The attention windows' OWN gate (never the owned-main gate), registered on Electron's ipcMain directly, on purpose: S6 tray panel and
  // S9 bubble/dock windows. One loadUrlFor serves the gate and every window; the panel is built the first time the tray asks for it.
  attentionSurfaces=createAttentionSurfaces({
    electron:{BrowserWindow,screen,powerMonitor},ipcMain:electronIpcMain,platform:process.platform,
    tray:{getBounds:()=>trayIcon.getBounds()},actions:attentionActions,
    prefs:()=>notifySurfaces?.get()??null,
    capabilities:()=>notifyCapabilities({platform:process.platform,env:process.env,trayHost:null}),
    presence:()=>presenceGuard.quiet(),presenceWatch:()=>presenceGuard.watch(),
    presenceRefresh:()=>presenceGuard.refresh(),getSafeAreaTop:id=>presenceGuard.safeAreaTop(id),
    transportFor:attentionTransportFor,
    readLocal:route=>harnessJson(route),
    readLocalAttachment:route=>harnessResponse(route),
    readPreviews:async()=>{try{return (await harnessJson("/api/config"))?.notifications?.previewContent!==false;}catch{return false;}},
    openApp:async()=>{backgroundLifecycle?.open();},
    openNeedsYou:()=>backgroundLifecycle?.openNeedsYou(),
    openTarget,
    sendToBot:sendDirectToBot,
    pauseAutomations:async()=>{try{await backgroundLifecycle?.pauseAutomations();return {ok:true};}catch{return {ok:false};}},
    loadUrlFor:attentionWindowUrl,log:line=>slog(line),
    floatPlacementsFile:path.join(app.getPath("userData"),"float-placements.json")});
  // Floating surfaces follow presence: a share or a full-screen app hides them, the end of it restores them (the guard's committed change only).
  presenceGuard.onChange(()=>{void attentionSurfaces?.sync();});
  // They also leave while the owner works in a Murage window.
  for(const event of ["browser-window-blur","browser-window-focus"])app.on(event,()=>attentionSurfaces?.focusChanged());
  void attentionSurfaces.sync();
}
/** The exact file URL main loads into each kind of attention window: the gate's urlFor and every window's loadURL (one function). */
function attentionWindowUrl(kind){
  const page=kind==="pill"?"src/pill/index.html":kind==="bubble"?"src/float/bubble.html":kind==="dock"?"src/float/dock.html":kind==="popover"||kind==="flyout"||kind==="popup"?"src/tray-panel/index.html":null;
  if(!page)return null;
  const root=app.isPackaged?path.join(process.resourcesPath,"ui"):path.join(__dirname,"..","dist");
  return pathToFileURL(path.join(root,...page.split("/"))).href;
}
/** The tray panel's and the pinned bubble's "send": one text to the Chief's or the pinned bot's direct thread, through the same route the composer uses. */
// One send id is one draft: the panel keeps it while the same words stay in the box, so a repeat goes to the same bot and chat and the server
// answers with what became of it. The words never go out again under a new id here; that takes an edit, or a press in the chat.
const draftTargets=new Map();
async function sendDirectToBot(who,text,sendId){
  const unknown={ok:false,reason:"delivery-unknown"},earlier=draftTargets.get(sendId),notSent=earlier?unknown:{ok:false};
  if(!serverReady||!desktopSurfaceSecret||desktopShutdownStarted||desktopRecoveryMode||typeof text!=="string"||!text.trim()||typeof sendId!=="string"||!sendId)return notSent;
  const owner=desktopDataOwner,proc=serverProc,secret=desktopSurfaceSecret,port=SERVER_PORT;
  const headers={"x-murage-surface":"desktop","x-murage-surface-secret":secret,"content-type":"application/json"};
  const origin=`http://127.0.0.1:${port}`;
  try{
    let target=earlier;
    if(!target){
      let botId=null;
      if(who==="pinned")botId=notifySurfaces?.get()?.pinnedBotId??null;
      else if(typeof who?.botId==="string")botId=who.botId;
      else{const tray=await harnessJson("/api/desktop/tray");botId=(tray?.bots??[]).find(bot=>bot?.chief===true)?.id??null;}
      if(typeof botId!=="string"||!botId)return {ok:false};
      const list=await fetch(`${origin}/api/bots?messages=0`,{headers,signal:AbortSignal.timeout(5000),redirect:"error"});
      if(!list.ok)return {ok:false};
      const bots=(await list.json())?.bots,bot=Array.isArray(bots)?bots.find(row=>row?.id===botId):null;
      if(Array.isArray(bots)&&!bot)return {ok:false,reason:"gone"};
      if(typeof bot?.threadId!=="string"||!bot.threadId)return {ok:false};
      if(owner!==desktopDataOwner||proc!==serverProc||secret!==desktopSurfaceSecret||port!==SERVER_PORT||!serverReady||desktopShutdownStarted||desktopRecoveryMode)return {ok:false};
      target={botId,threadId:bot.threadId};
    }
    draftTargets.set(sendId,target);
    const sent=await fetch(`${origin}/api/bots/${encodeURIComponent(target.botId)}/messages`,{method:"POST",headers,body:JSON.stringify({text:text.trim(),threadId:target.threadId,sendId,mode:"chat"}),signal:AbortSignal.timeout(8000),redirect:"error"});
    if(sent.status>=500)return unknown;
    if(!sent.ok&&!earlier)draftTargets.delete(sendId);
    // The bot or its chat was deleted. An earlier press of this draft may have run there, so it stays with them and goes to nobody else.
    if(sent.status===404)return {ok:false,reason:"gone"};
    if(!sent.ok)return notSent;
    const answer=await sent.json();
    if(answer?.receipt?.state==="unknown")return unknown;
    // It was taken back: the chat shows nothing of it any more.
    if(answer?.cancelled||answer?.receipt?.state==="removed")return {ok:false,reason:"taken-back"};
    // It arrived and is on hold or over (failed, stopped): the chat shows it, and the draft stays for the owner to decide.
    if(answer?.held)return {ok:false,reason:"held"};
    if(answer?.existing&&answer.ok===false)return {ok:false,reason:"arrived"};
    draftTargets.delete(sendId);
    return {ok:true};
  }catch{return draftTargets.has(sendId)?unknown:{ok:false};}
}
/** One message to the window that owns a home (the local window or that home's Cloud window): a show, a close or a previews change. */
function attentionSend(home,message){
  const win=home==="local"?mainWindow:cloudHome?.windows().get(home);
  if(!win||win.isDestroyed())return false;
  win.webContents.send(home==="local"?"attention:show":"cloud-attention:show",message);return true;
}
/** The transport an attention read or action uses for one home, captured now: null when that home cannot be reached right now. */
function attentionTransportFor(home){
  if(home==="local"){
    const owner=desktopDataOwner,secret=desktopSurfaceSecret,proc=serverProc,port=SERVER_PORT;
    if(!secret||!proc||!serverReady||desktopShutdownStarted||desktopRecoveryMode)return null;
    const identity=()=>owner===desktopDataOwner&&secret===desktopSurfaceSecret&&proc===serverProc&&serverReady&&!desktopShutdownStarted&&!desktopRecoveryMode?`${port}|${proc.pid??"p"}`:"gone";
    return createLocalTransport({origin:`http://127.0.0.1:${port}`,secret,identity});
  }
  const client=cloudHome?.client,win=cloudHome?.windows().get(home);
  if(!client||!win||win.isDestroyed())return null;
  return createCloudTransport({client,homeId:home,windowId:()=>win.isDestroyed()?-1:win.webContents.id});
}
let notifySurfaces=null;
let shortcutOwner=null,shortcutReady=null;
function initializeGlobalShortcut(){
  if(shortcutReady)return shortcutReady;
  shortcutReady=(async()=>{
    const wayland=process.platform==="linux"&&linuxSessionType(process.env)==="wayland";
    const portalAvailable=wayland?await globalShortcutPortalAvailable(execFileInherited):false;
    shortcutOwner=createGlobalShortcut({globalShortcut,platform:process.platform,isWayland:()=>wayland,
      portal:{available:()=>portalAvailable,register:(accelerator,callback)=>{
        if(!globalShortcut.register(accelerator,callback))return null;
        return()=>globalShortcut.unregister(accelerator);
      }},onTrigger:openShortcut,log:slog});
    if(desktopShutdownStarted){shortcutOwner.dispose();return shortcutOwner;}
    const state=notifySurfaces?.get();
    shortcutOwner.sync(state?.surfaces.shortcut?state.shortcut:null);
    return shortcutOwner;
  })();
  return shortcutReady;
}
/** S9 can replace this body with its quick chat window without changing shortcut ownership. */
function openPinnedQuickChat(){
  backgroundLifecycle?.open();
  const botId=notifySurfaces?.get()?.pinnedBotId;
  if(botId)openTarget({kind:"compose",botId});
}
/** MAIN-RULING r197 item 12: with the menu bar popover / tray panel on and its icon showing, the shortcut opens that quick panel
 * (the window takes focus; a second press closes it). Otherwise the app path below; the pill route waits on item 3 (typing in the pill). */
function shortcutPanel(){
  if(notifySurfaces?.get()?.surfaces?.tray!==true||!attentionSurfaces?.trayPanel||!trayIcon||trayIcon.isDestroyed())return null;
  if(process.platform==="darwin"&&notifyCapabilities({platform:process.platform,env:process.env,trayHost:null,tray:trayIcon,screen}).trayHidden===true)return null;
  return attentionSurfaces.trayPanel;
}
async function openShortcut(){
  if(desktopShutdownStarted||desktopRecoveryMode)return;
  const panel=shortcutPanel();
  if(panel){try{await panel.toggle();}catch(error){slog(`shortcut panel: ${error?.message??error}`);}return;}
  // Read on the press, so an old tray snapshot cannot send the owner to a settled card.
  let summary;
  try{summary=await harnessJson("/api/desktop/tray");}catch{summary=null;}
  if(desktopShutdownStarted||desktopRecoveryMode)return;
  if(summary?.needsYou===0){openPinnedQuickChat();return;}
  // Needs you and unknown state both use the tray's existing Inbox open path.
  backgroundLifecycle?.open();
  sendWhenLoaded("startup-background:open-inbox");
}
function initializeNotifySurfaces(){
  if(notifySurfaces)return;
  let profileDir=null;
  try{profileDir=desktopDataDir??(process.env.MURAGE_DATA_DIR&&process.env.MURAGE_USER_DATA?fs.realpathSync(process.env.MURAGE_DATA_DIR):null);}catch{profileDir=null;}
  notifySurfaces=createNotifySurfaces({profileDir,platform:process.platform,onError:error=>slog(`notify-surfaces: ${error.message}`)});
}
let backupScheduleHost=null;
// 1.0.9 Sentinel host (electron/sentinel-host.mjs): the health/ producer root, the desktop producer and the OS schedule.
let sentinelHost=null;
let sentinelIoServer = null;
const SENTINEL_CAPTURE_PHASES=new Set(["claiming","capturing","handoff-prepared","handoff-armed","offline-claimed"]);
/** The data owner's health/ initialization boundary: after the lease, before any backup capture is admitted. */
async function initializeSentinelHost({closed=false}={}){
  if(!app.isPackaged||!desktopDataOwner||sentinelHost)return;
  try{
    sentinelHost=createSentinelHost({
      dataDir:ownedDesktopDataDir(),resourcesPath:process.resourcesPath,closed,
      executable:process.platform==="darwin"?app.getPath("exe"):fs.realpathSync.native(process.env.APPIMAGE??app.getPath("exe")),
      home:app.getPath("home"),userData:app.getPath("userData"),env:process.env,
      configHome:path.isAbsolute(process.env.XDG_CONFIG_HOME??"")?process.env.XDG_CONFIG_HOME:undefined,
      captureActive:()=>{try{return SENTINEL_CAPTURE_PHASES.has(backupScheduleHost?.internalStatus().phase);}catch{return true;}},
      Notification,log:line=>slog(line),
      onIoEvent:event=>{try{sentinelIoServer?.postMessage({type:"murage:sentinel-io",event});}catch{}},
      // S01: the live folder/key check of the backup host (created later); unknown only until it exists.
      bindingCurrent:async()=>backupScheduleHost?backupScheduleHost.bindingCurrent():null,
      onPageClick:()=>{const win=mainWindow;if(!win||win.isDestroyed())return;if(win.isMinimized())win.restore();win.show();win.focus();},
    });
    await sentinelHost.initialize();
  }catch{slog("[sentinel] health checks are waiting: the host did not start");}
}
let backupRemoteHost=null;
let backupProgress=null; // the progress window while the offline capture runs
// The one way back from a backup-mode capture (backup-offline-return.mjs). Defined
// here because the host's relaunch and the run's own ending both use it.
const returnAuthority=createReturnAuthority();
let updateRequester=false;
let updateNativeLaunched=false;
returnAuthority.markInstallPending=()=>{updateRequester=true;};
returnAuthority.markNativeLaunch=()=>{updateNativeLaunched=true;updateRequester=true;};
returnAuthority.releasePendingInstall=()=>{if(!updateNativeLaunched)updateRequester=false;};
let startupDecisionPending=false;
let updateRecoveryDescriptor=null;
const takeBackupProgress=()=>{const progress=backupProgress;backupProgress=null;return progress;};
// The old process destroys the window synchronously on relaunch. Only the reopening process can paint a stopped frame.
const stoppedIndex=process.argv.findIndex(arg=>/^--murage-backup-stopped=[1-3]$/.test(arg));
const stoppedStep=stoppedIndex<0 ? 0 : Number(process.argv.splice(stoppedIndex,1)[0].at(-1));
const normalArgs=()=>[...withoutBackupBudgetArgument(process.argv.slice(1)).filter(arg=>arg!==BACKUP_MODE_ARGUMENT&&!arg.startsWith(LANDED_ARGUMENT_PREFIX)), ...(backupProgress?.returnArgs ?? [])];
function finishUpdateWait(){startupDecisionPending=false;closeStartupSplash();}
const presentedCleanupFailures=new WeakSet();
function cleanupFailed(error){
  if(error&&typeof error==="object"){if(presentedCleanupFailures.has(error))return;presentedCleanupFailures.add(error);}
  takeBackupProgress()?.destroy();
  let committedHandoff;
  try{const status=backupScheduleHost?.internalStatus();if(status?.phase==="return-pending"&&status.job?.receipt)committedHandoff=status.job.handoff?.id;}catch{/* Cleanup failure must remain visible without diagnostics. */}
  pauseForReview("BACKUP_UPGRADE_CLEANUP_FAILED",{cleanupFailure:true,cleanupOnly:true,committedHandoff,detail:`${desktopCleanupStage}: ${error?.message??error?.code}`});
}

let internalBackupQuit=false;
// Both APIs name the same flag, including boundedExit's synchronous quit.
Object.defineProperty(returnAuthority,"internalQuit",{get:()=>internalBackupQuit,set:value=>{internalBackupQuit=value;}});
function quitAfterBackup(){const previous=internalBackupQuit;internalBackupQuit=true;try{noteShutdownCause("automatic");app.murageShutdownCause = "automatic";app.quit();}finally{internalBackupQuit=previous;}}
const returnToWorkspaceAfterBackup=createBackupReturn({
  app,authority:returnAuthority,shutdownStarted:()=>desktopShutdownStarted,
  cleanup:()=>{noteShutdownCause("automatic");serverStopReason.note("backup");return cleanupDesktopForExit("internal").catch(error=>{throw Object.assign(error,{code:"BACKUP_UPGRADE_CLEANUP_FAILED"});});},
  relaunch:destination=>relaunchDesktop({app,args:destination?.kind==="backup"?destination.args:destination?.kind==="landed"?[...normalArgs(),landedArgument(destination.version)]:normalArgs()}),
  takeProgress:takeBackupProgress,onFailure:cleanupFailed,onLeaving:finishUpdateWait,
  log:line=>slog(line),
});
function settleUpdate(){
  if(updateRequester)throw refusal("BACKUP_UPGRADE_REVIEW_REQUIRED");
  if(process.platform!=="darwin")return {kind:"review"};
  return backupScheduleHost.settleRequestedInstall({runningVersion:app.getVersion(),argv:process.argv,
    // Release evidence is required before supported absence can authorize cancellation.
    observe:()=>observeRequestedInstall({execPath:process.execPath,home:app.getPath("home"),supported:nativeContractSupported({electronVersion:process.versions.electron,appVersion:app.getVersion()})}),decide:decideRequestedInstall});
}
function prepareUpdateReturn(explicit=false, verdict){
  if(returnAuthority.userQuitRequested)throw refusal("BACKUP_UPGRADE_ACTION_UNAVAILABLE");
  if(updateRequester)throw refusal("BACKUP_UPGRADE_REVIEW_REQUIRED");
  const pending=backupScheduleHost?.pendingUpgrade();
  if(pending?.offerInvalid||pending?.hopsInvalid)throw refusal("BACKUP_UPGRADE_REVIEW_REQUIRED");
  if(pending?.phase==="install-requested"){
    try { verdict??=settleUpdate(); } catch(error) {throw refusal(/BUSY/.test(error?.message)?"BACKUP_BUSY":"BACKUP_UPGRADE_REVIEW_REQUIRED");}
    if(verdict.kind==="installing")throw refusal("BACKUP_UPGRADE_STAGED");
    if(verdict.kind==="landed"||(explicit&&verdict.reason==="landed-not-running"&&verdict.candidateOnDisk)){
      try {
        if(!backupScheduleHost.spendLandedHop(explicit?"explicit":"automatic",explicit?randomUUID():undefined,verdict))throw refusal("BACKUP_UPGRADE_REVIEW_REQUIRED");
      } catch(error) { throw refusal(/BUSY/.test(error?.code??error?.message)?"BACKUP_BUSY":"BACKUP_UPGRADE_REVIEW_REQUIRED"); }
      return {kind:"landed",version:verdict.version};
    }
    if(verdict.kind==="review")throw refusal("BACKUP_UPGRADE_REVIEW_REQUIRED");
  }else if(pending)backupScheduleHost.returnUpgradeToWorkspace();
  backupScheduleHost?.prepareWorkspaceReturn();
  return {kind:"normal"};
}
function pauseForReview(why,{cleanupFailure=false,cleanupOnly=false,committedHandoff,detail}={}){
  if(!cleanupFailure&&(returnAuthority.userQuitRequested||returnAuthority.leaving))return;
  returnAuthority.cancelGate?.();
  showDesktopRecovery(why,{updatePause:true,cleanupFailure,cleanupOnly,committedHandoff,detail,returnRevoked:returnAuthority.userQuitRequested||updateRequester});
}
function startUpdateGate(){
  runStartGate({authority:returnAuthority,settle:settleUpdate,
    startReturn:verdict=>returnToWorkspaceAfterBackup({prepare:()=>prepareUpdateReturn(false,verdict)}).catch(error=>{if(error?.code!=="BACKUP_UPGRADE_CLEANUP_FAILED")pauseForReview(error?.code??"BACKUP_UPGRADE_REVIEW_REQUIRED");}),
    pause:(why,detail)=>pauseForReview(why,{detail})});
}
function reopenUpdateRecoveryIfNeeded(){
  if(!updateRecoveryDescriptor||returnAuthority.userQuitRequested||returnAuthority.leaving)return false;
  if(recoveryWindow&&!recoveryWindow.isDestroyed()){recoveryWindow.focus();return true;}
  showDesktopRecovery(updateRecoveryDescriptor.reasonCode,updateRecoveryDescriptor);return true;
}
let backupToolSettleUntil=0; // set at each server start: a tool check that fails before this is pending, not failed
let backupRemoteInitializing=false; // the off-site host is still starting: its status reads checking, not unavailable
let backupRemoteReady=Promise.resolve();
const backupRemoteOperations=new Set();
let backupRemoteTimer=null,remoteFailureAnnounced=false;
function pollAutomaticRemoteBackup(){
  const available=()=>backupRemoteHost&&!desktopShutdownStarted&&!desktopRecoveryMode&&!backupMode.isPreparing()&&!backupScheduleHost?.isPreparing()&&!backupRemoteHost.isPending();
  if(backupRemoteOperations.size||!available())return;
  const operation=Promise.resolve().then(async()=>{
    if(!available())return;
    let result;
    try{result=await backupRemoteHost.runAutomaticUpload();}
    catch{
      if(!(await backupRemoteHost.status()).automaticUpload?.enabled)return;
      result={state:"needs-review"};
    }
    if(!result||desktopShutdownStarted)return;
    if(result.state!=="needs-review"){remoteFailureAnnounced=false;return;}
    if(!Notification.isSupported())return;
    const notice=backupRemoteHost.claimAutomaticNotice?await backupRemoteHost.claimAutomaticNotice():!remoteFailureAnnounced;
    if(!notice)return;
    const words=updateRecoveryWords(app.getLocale?.());
    new Notification({title:words.remoteUnconfirmed,body:notice==="paused"?words.autoPaused:words.remoteWaiting}).show();
    remoteFailureAnnounced=true;
  });
  backupRemoteOperations.add(operation);
  void operation.finally(()=>backupRemoteOperations.delete(operation)).catch(()=>{});
}
function stopAutomaticRemoteBackups(){if(backupRemoteTimer!==null)clearInterval(backupRemoteTimer);backupRemoteTimer=null;}
function startAutomaticRemoteBackups(){
  stopAutomaticRemoteBackups();
  if(!backupRemoteHost||desktopShutdownStarted||desktopRecoveryMode)return;
  backupRemoteTimer=setInterval(pollAutomaticRemoteBackup,60000);backupRemoteTimer.unref?.();
  pollAutomaticRemoteBackup();
}
let closedBackupController=null;
let closedBackupFinish=null;
// A closed-app run has no window and no harness log, so until now a run that
// stalled left no trace at all. Record where it got to, stage names only.
function closedTrace(stage){
  if(!closedBackupRequested)return;
  try{fs.mkdirSync(LOG_DIR,{recursive:true});fs.appendFileSync(path.join(LOG_DIR,"server.log"),`[${new Date().toISOString()}] closed backup ${stage}\n`,{mode:0o600});}catch{/* Tracing never changes the run. */}
}
function finishClosedBackup(result){
  if(closedBackupFinish)return closedBackupFinish;
  closedBackupFinish=(async()=>{
    closedTrace("finishing");
    serverStopReason.note("backup");
    try{await cleanupDesktopForExit("internal");closedTrace("cleaned up");}
    catch{
      closedTrace(`cleanup unconfirmed at ${String(desktopCleanupStage??"").replace(/[^\w -]/g,"").slice(0,60)}`);
      // Retain ownership if child shutdown is unconfirmed. Never claim a clean
      // closed-job exit or surface the normal workspace/recovery UI here.
      writeClosedBackupResult("needs-review");return;
    }
    const status=["disabled","not-due","busy","verified","needs-review","unavailable"].includes(result?.status)?result.status:"needs-review";
    writeClosedBackupResult(status);app.exit(0);
  })();return closedBackupFinish;
}
let desktopUpdater=null;
// The OS jobs that start this executable on a timer are taken down for the
// install and put back after it (electron/update-launch-pause.mjs). The
// updater takes the same instance, so a later quitAndInstall pauses them.
let updateLaunchPause=null;
function desktopUpdateLaunchPause(){
  if(!updateLaunchPause){
    updateLaunchPause=createUpdateLaunchPause({home:app.getPath("home"),markerPath:path.join(app.getPath("userData"),"update-launch-pause.json"),
      windowsTasks:()=>{const id=sentinelHost?.installationId;return id?[sentinelNames(id).task]:[];},log:line=>slog(line)});
    useUpdateLaunchPause(updateLaunchPause);
  }
  return updateLaunchPause;
}
const resumedUpdate={cleanup:()=>{noteShutdownCause("automatic");serverStopReason.note("update");return cleanupDesktopForExit("internal").catch(error=>{returnAuthority.releasePendingInstall();cleanupFailed(error);throw cleanupRefusal(desktopCleanupStage,error);});}};
function ensureDesktopUpdater(scheduleChecks=true){
  const fallback=process.platform==="darwin"?createMacInstallerFallback({execPath:process.execPath,getuid:()=>process.getuid(),offerFile:path.join(app.getPath("userData"),"installer-offer.json"),
    recover:async()=>{if(returnAuthority.userQuitRequested)return {status:"stopped"};if(!cuaCleanedUp){cleanupFailed(refusal("BACKUP_UPGRADE_CLEANUP_FAILED"));return;}return returnToWorkspaceAfterBackup();},log:line=>slog(line)}):null;
  const installerFallback=fallback?{...fallback,
    peekPendingOffer:running=>{const offer=backupScheduleHost?.peekInstallerOffer();if(offer){if(offer.at>Date.now()||Date.now()-offer.at>OFFER_MAX_AGE_MS||!newer(offer.version,running)){backupScheduleHost.acknowledgeInstallerOffer(offer);return fallback.peekPendingOffer(running);}return offer;}return fallback.peekPendingOffer(running);},
    acknowledgePendingOffer:offer=>{if(offer.handoffId){backupScheduleHost.acknowledgeInstallerOffer(offer);if(fallback.peekPendingOffer(app.getVersion())?.version===offer.version)fallback.acknowledgePendingOffer();}else fallback.acknowledgePendingOffer();}}:null;
  desktopUpdater=startUpdater({scheduleChecks,notificationServices:{Notification,authorization:notificationAuthorization,powerMonitor,ensureWindow:()=>{if(!mainWindow||mainWindow.isDestroyed())backgroundLifecycle?.open();}},installerFallback,returnAuthority,beforeInstall:async(candidate,withoutBackup)=>{
    checkSkillRecording();
    return prepareBackedUpInstall(candidate,{
    withoutBackup,
    backup:backupScheduleHost,
    prepareNormal:()=>{return prepareUpdaterRestart({
      checkRestart:checkSkillRecording,environment:process.env,isClosing:()=>desktopShutdownStarted,isCleanedUp:()=>cuaCleanedUp,
      readActivity:async()=>{
        if(backupMode.isPreparing()||backupScheduleHost?.isPreparing()||!serverReady||!desktopSurfaceSecret)throw Error("Updater activity check unavailable");
        const response=await fetch(`http://127.0.0.1:${SERVER_PORT}/api/bots?messages=0`,{
          headers:{"x-murage-surface":"desktop","x-murage-surface-secret":desktopSurfaceSecret},signal:AbortSignal.timeout(5000),redirect:"error"});
        if(!response.ok)throw Error("Updater activity check unavailable");return response.json();
      },cleanup:()=>{serverStopReason.note("update");return cleanupDesktopForExit("internal").catch(error=>{returnAuthority.releasePendingInstall();cleanupFailed(error);throw cleanupRefusal(desktopCleanupStage,error);});},
    });},
  });}});
  return desktopUpdater;
}
let recordingOwner;
function checkSkillRecording(){
  if(process.platform==="darwin"&&(recorderActive()||(recordingOwner&&!recordingOwner.isDestroyed())))
    throw Object.assign(Error("Save or discard your skill recording before restarting."),{code:"BACKUP_WORK_ACTIVE"});
}
async function readBackupActivity(upgrade=false){
  checkSkillRecording();
  if(upgrade&&backupRemoteOperations.size){
    remoteBackupAttestation.abort();
    try{await awaitOwnedWork(Promise.allSettled(backupRemoteOperations),"Remote backup operations have not settled");}
    finally{if(!desktopShutdownStarted)remoteBackupAttestation=new AbortController();}
  }
  if(backupRemoteOperations.size)throw new Error("BACKUP_WORK_ACTIVE");
  if(speechActive()||recorderActive())throw new Error("BACKUP_WORK_ACTIVE");
  if(!serverReady||!desktopSurfaceSecret||credentialWrites.size||companionStarts.size)throw new Error("BACKUP_ACTIVITY_UNAVAILABLE");
  const response=await fetch(`http://127.0.0.1:${SERVER_PORT}/api/bots?messages=0`,{headers:{"x-murage-surface":"desktop","x-murage-surface-secret":desktopSurfaceSecret},signal:AbortSignal.timeout(5000),redirect:"error"});
  if(!response.ok)throw new Error("BACKUP_ACTIVITY_UNAVAILABLE");return response.json();
}
// `occasion` tells the server whether a scheduled backup is being held up
// (it then says so in the Inbox and a notification) or one the person asked for.
async function prepareDesktopBackup(occasion="manual"){
  return prepareBackupRestart(async(action,token)=>{
    const response=await fetch(`http://127.0.0.1:${SERVER_PORT}/api/backup-restart`,{method:"POST",headers:{"content-type":"application/json","x-murage-surface":"desktop","x-murage-surface-secret":desktopSurfaceSecret},body:JSON.stringify(action==="prepare"?{action,token,occasion}:{action,token}),signal:AbortSignal.timeout(5000),redirect:"error"});
    if(!response.ok){
      if(action!=="prepare")throw new Error("BACKUP_RELEASE_UNCONFIRMED");
      let body=null;try{body=await response.json();}catch{/* An unreadable refusal is still a refusal. */}
      throw backupRefusal(body);
    }
    return response.json();
  },()=>cuaCleanedUp);
}
/** Why backups can't run from this window, or null: "closing" after a
 * backup's close did not finish, "tool" once the backup tool has failed its
 * check several times in a row. Never while the tool is merely being checked. */
let desktopBackupCleanupFailed = false;
function backupUnavailableReason() {
  if (!app.isPackaged || desktopRecoveryMode) return null;
  if (desktopShutdownStarted) return desktopBackupCleanupFailed ? "closing" : null;
  if (!desktopDataOwner || desktopBackupTool.currentTool() || desktopBackupTool.status().checking) return null;
  return "tool";
}
/** The close before a backup's restart. When it can't finish, this window can
 * no longer back up: say so, instead of every later click just failing. */
async function cleanupForBackupRestart(token) {
  serverStopReason.note("backup");
  try { await cleanupDesktopForExit("internal",token); }
  catch (error) {
    desktopBackupCleanupFailed = true;
    slog(`backup restart cleanup incomplete (${desktopCleanupStage}); installation ownership retained`);
    void announceBackupUnavailable("closing").catch(() => {});
    throw error;
  }
}
const desktopBackupTool = createBackupToolCapability({
  resourcesPath: process.resourcesPath, currentExecutable: process.execPath,
  isUsable: () => Boolean(app.isPackaged && desktopDataOwner && !desktopShutdownStarted),
  // A failed check used to leave no trace at all (0.1.60 Windows final D1).
  // Log only: the step and a path-free reason, never a path.
  onFailure: ({ error, failures }) => {
    const word = value => typeof value === "string" ? value.replace(/[^\w-]/g, "").slice(0, 60) : undefined;
    slog(`backup tool check failed ${JSON.stringify({ platform: process.platform, code: word(error?.code) ?? word(error?.message), step: word(error?.step), reason: word(error?.reason), failures })}`);
    if (failures >= BACKUP_TOOL_STUCK_AFTER) void announceBackupUnavailable("tool").catch(() => {});
  },
  onReady: () => { slog("backup tool check passed again"); void backupAvailableAgain().catch(() => {}); },
  // The server has just started and the backup host is not ready yet: the
  // check waits instead of logging a failure that heals a second later.
  settling: () => Date.now() < backupToolSettleUntil,
  onPending: () => slog("backup tool check pending: the backup host is still starting"),
});
async function requireDesktopBackupTool() {
  const owner = desktopDataOwner, installation = desktopDataDir;
  const tool = await desktopBackupTool.requireFresh();
  if (!owner || owner !== desktopDataOwner || installation !== desktopDataDir || desktopShutdownStarted) throw Object.assign(new Error("BACKUP_UNAVAILABLE"), { code: "BACKUP_UNAVAILABLE" });
  return tool;
}
const backupMode = createBackupModeController({
  // Backup mode is a restart; where a restart would crash, it is not offered.
  supported: () => Boolean(app.isPackaged && !desktopShutdownStarted && !desktopRecoveryMode && !backupScheduleHost?.isPreparing() && desktopDataOwner && desktopBackupTool.currentTool() && !relaunchBlockedCode()),
  unavailableReason: backupUnavailableReason,
  verifyEncrypted: requireDesktopBackupTool,
  readActivity: readBackupActivity,
  confirm: async () => {
    const answer = await dialog.showMessageBox(mainWindow, { title: "Murage", type:"question", buttons:["Cancel","Restart into Backup mode"], defaultId:1, cancelId:0, noLink:true,
      message:"Close this workspace and restart into Backup mode?", detail:"Murage closes and reopens in Backup mode, with your bots, schedules and messaging apps paused. There you can restore a backup using your recovery key, or make a backup. Nothing happens until you choose." });
    return answer.response === 1;
  },
  prepare:async()=>{await requireDesktopBackupTool();return prepareDesktopBackup();},
  restart: async () => {
    await cleanupForBackupRestart();
    relaunchDesktop({ app, args:[...withoutBackupBudgetArgument(process.argv.slice(1)).filter(arg=>arg!==BACKUP_MODE_ARGUMENT),BACKUP_MODE_ARGUMENT] });
    noteShutdownCause("automatic");
    quitAfterBackup();
  },
});
ipcMain.handle("backup-mode:status", (_event,...args) => { if(args.length)throw new Error("INVALID_BACKUP_REQUEST");return backupMode.status(); });
ipcMain.handle("backup-mode:restart", (_event,...args) => { if(args.length)throw new Error("INVALID_BACKUP_REQUEST");return backupMode.restart(); });
// The age identity is generated and written here; only its file name and
// public recipient cross IPC.
const backupKeysUsable=()=>Boolean(app.isPackaged&&desktopDataOwner&&!desktopShutdownStarted&&!desktopRecoveryMode&&backupScheduleHost&&!backupMode.isPreparing());
const backupRecoveryKeys=createRecoveryKeyFlow({
  isUsable:()=>backupKeysUsable()&&!backupScheduleHost.isPreparing(),
  // createFor() runs inside backupScheduleHost.setUpBackups(), which holds the
  // host's own "preparing" flag for the whole act. Counting that as work in
  // progress would refuse the key the setup exists to write.
  isUsableDuringSetup:backupKeysUsable,
  installation:()=>ownedDesktopDataDir(),
  selectedDestination:()=>backupScheduleHost.selectedDestination(),
  // Only the folder of the last key saved or picked is remembered, never the key.
  folderStore:recoveryKeyFolderStore(path.join(app.getPath("userData"),"backup-key-folder.json")),
  defaultFolder:()=>defaultRecoveryKeyFolder(name=>app.getPath(name)),
  // Where a key is written when nobody is asked: the person's home folder,
  // then (Windows) the local app data folder. Never Documents: that is the
  // folder sync clients take over (OneDrive on Windows, iCloud Desktop and
  // Documents on a Mac, a Google Drive computer folder), often under its
  // usual name, so it cannot be told apart. createRecoveryKeyIn refuses any
  // folder inside the installation or inside the chosen backup folder, and
  // the flow skips any whose name says it syncs to the cloud.
  defaultFolders:()=>{const folders=[];for(const name of ["home"]){try{folders.push(app.getPath(name));}catch{/* Not every platform has every folder. */}}if(process.platform==="win32"&&process.env.LOCALAPPDATA)folders.push(process.env.LOCALAPPDATA);return folders;},
  // A key an earlier release left in a folder that syncs (0.1.60 used
  // Documents): the Backups page says so once, and Move takes the backups'
  // own key with it (backup-schedule-host rebindKeyFile).
  keyForCopy:()=>backupScheduleHost.keyForCopy(),
  boundKeyFile:()=>backupScheduleHost?.boundKeyFile?.()??null,
  rebindKeyFile:file=>backupScheduleHost.rebindKeyFile(file),
  noticeStore:cloudNoticeStore(path.join(app.getPath("userData"),"backup-key-cloud-notice.json")),
  // Never written to without asking, even when an earlier key went there.
  neverAutomatic:()=>recoveryKeyAutomaticExclusions(name=>app.getPath(name)),
  // A picked folder that syncs to the cloud is named before the key goes there.
  confirmCloudFolder:async provider=>{
    const answer=await dialog.showMessageBox(mainWindow??undefined,{title:"Murage",type:"warning",buttons:["Choose another place","Save here"],defaultId:0,cancelId:0,noLink:true,
      message:`This folder syncs to ${provider}.`,
      detail:`Your recovery key would be stored in ${provider} as well as on this computer. Choose another place to keep it only on this computer or on a USB drive, or save it here if you want it there.`});
    return answer.response===1;
  },
  // The second copy: somewhere other than the backup folder.
  chooseCopyFile:async suggested=>{
    const answer=await dialog.showSaveDialog(mainWindow??undefined,{title:"Save a copy of your recovery key",buttonLabel:"Save copy",properties:["createDirectory"],
      defaultPath:suggested??path.join(defaultRecoveryKeyFolder(name=>app.getPath(name)),"murage-recovery-key.txt"),nameFieldLabel:"Key file:",
      message:"Save this copy somewhere other than your backup folder: a USB drive, another computer, or your password manager. Without this key nobody, including you, can open your backups."});
    return answer.canceled||!answer.filePath?null:answer.filePath;
  },
  // `suggested` is a name not yet taken in that folder.
  chooseFile:async suggested=>{
    const answer=await dialog.showSaveDialog(mainWindow??undefined,{title:"Save your recovery key",buttonLabel:"Save recovery key",properties:["createDirectory"],
      defaultPath:suggested??path.join(defaultRecoveryKeyFolder(name=>app.getPath(name)),"murage-recovery-key.txt"),nameFieldLabel:"Key file:",
      message:"Keep this key somewhere other than your backup folder, such as a password manager or a USB drive. Without it, backups cannot be restored."});
    return answer.canceled||!answer.filePath?null:answer.filePath;
  },
});
ipcMain.handle("backup-mode:create-recovery-key",(_event,...args)=>{if(args.length)throw new Error("INVALID_BACKUP_REQUEST");if(backupMode.isPreparing())throw new Error("BACKUP_UNAVAILABLE");return settleRecoveryKeyRequest(()=>backupRecoveryKeys.create());});
// A key left in a folder that syncs to the cloud: the service's name and the
// file's name only. Move and Keep here answer with names, never paths.
ipcMain.handle("backup-mode:recovery-key-cloud-notice",async(_event,...args)=>{if(args.length)throw new Error("INVALID_BACKUP_REQUEST");if(!backupKeysUsable())return null;try{return await backupRecoveryKeys.cloudNotice();}catch{return null;}});
ipcMain.handle("backup-mode:move-recovery-key",(_event,...args)=>{if(args.length)throw new Error("INVALID_BACKUP_REQUEST");if(backupMode.isPreparing()||backupScheduleHost?.isPreparing())throw new Error("BACKUP_UNAVAILABLE");return settleRecoveryKeyRequest(()=>backupRecoveryKeys.moveOffCloud());});
ipcMain.handle("backup-mode:keep-recovery-key",(_event,...args)=>{if(args.length)throw new Error("INVALID_BACKUP_REQUEST");return backupRecoveryKeys.keepInCloud();});
// The copy is read and written here; the renderer is told only the new name.
ipcMain.handle("backup-mode:save-recovery-key-copy",(_event,...args)=>{if(args.length)throw new Error("INVALID_BACKUP_REQUEST");if(backupMode.isPreparing())throw new Error("BACKUP_UNAVAILABLE");return settleRecoveryKeyRequest(()=>backupRecoveryKeys.saveCopy());});
ipcMain.handle("backup-schedule:status",(_event,...args)=>{if(args.length)throw new Error("INVALID_BACKUP_REQUEST");return backupScheduleHost?.status()??hostlessBackupStatus();});
/** The status when the backup host could not start: nothing runs, and a
 * first-run step the harness still owes keeps its way out (Settings L5). */
function hostlessBackupStatus(){return {supported:false,pending:false,enabled:false,revision:0,phase:"idle",schedule:{enabled:false,preUpgrade:false},...(desktopDataDir?{firstRun:firstRunWithoutHost(desktopDataDir)}:{})};}
ipcMain.handle("backup-schedule:select",(_event,...args)=>{if(args.length||!backupScheduleHost||backupMode.isPreparing()||backupRecoveryKeys.isPending())throw new Error("BACKUP_UNAVAILABLE");return backupScheduleHost.selectReferences();});
// One act: choose the folder, the key is written here, one confirmation.
ipcMain.handle("backup-schedule:set-up",(_event,...args)=>{
  if(args.length>1||!backupScheduleHost||backupMode.isPreparing()||backupRecoveryKeys.isPending())throw new Error("BACKUP_UNAVAILABLE");
  const request=setUpBackupsRequest(args);if(!request)throw new Error("INVALID_BACKUP_REQUEST");
  return settleRecoveryKeyRequest(()=>backupScheduleHost.setUpBackups(request));
});
ipcMain.handle("backup-schedule:defer-first",(event,...args)=>{
  if(event.sender!==mainWindow?.webContents||args.length!==1||typeof args[0]!=="string")throw Error("INVALID_BACKUP_REQUEST");
  backupScheduleHost?.deferFirst(args[0]);
});
ipcMain.handle("backup-schedule:run-now",(_event,...args)=>{if(args.length!==1||!Number.isSafeInteger(args[0])||args[0]<0)throw new Error("INVALID_BACKUP_REQUEST");if(!backupScheduleHost)throw new Error("BACKUP_UNAVAILABLE");return backupScheduleHost.runNow(args[0],backupMode.isPreparing()||backupRecoveryKeys.isPending());});
ipcMain.handle("backup-schedule:clear-review",async(_event,...args)=>{if(args.length!==1||!Number.isSafeInteger(args[0])||args[0]<0)throw new Error("INVALID_BACKUP_REQUEST");if(!backupScheduleHost||backupMode.isPreparing())throw new Error("BACKUP_UNAVAILABLE");const cleared=await backupScheduleHost.clearReview(args[0]);void announceLastBackupFailure().catch(()=>{});return cleared;});
// How the first run's backup step ends: "verified" (re-checked here) or "off".
// Without a backup host only "off" can be chosen, as a request to the harness.
ipcMain.handle("backup-schedule:finish-first-run",async(_event,...args)=>{if(args.length!==1||!["verified","off"].includes(args[0])||backupMode.isPreparing())throw new Error("INVALID_BACKUP_REQUEST");
  if(backupScheduleHost)return backupScheduleHost.finishFirstRun(args[0]);
  if(args[0]!=="off")throw new Error("BACKUP_UNAVAILABLE");
  await harnessJson("/api/setup/backup",{choice:"off"});return hostlessBackupStatus();});
ipcMain.handle("backup-schedule:configure",(_event,...args)=>{if((args.length!==2&&args.length!==3)||!Number.isSafeInteger(args[0])||args[0]<0||(args.length===3&&typeof args[2]!=="string")||!backupScheduleHost||backupMode.isPreparing())throw new Error("INVALID_BACKUP_REQUEST");return backupScheduleHost.configure(args[0],args[1],args[2]);});
ipcMain.handle("backup-schedule:changes",(_event,...args)=>{if(args.length!==1||!Number.isSafeInteger(args[0])||args[0]<0||!backupScheduleHost)throw new Error("INVALID_BACKUP_REQUEST");return backupScheduleHost.changeLog(args[0]);});
for(const action of ["status","stage","install","disable","undoDefault","applyDefault"]){
  ipcMain.handle(`backup-closed:${action}`,(_event,...args)=>{
    if((action==="undoDefault"||action==="applyDefault"?args.length!==1||!Number.isSafeInteger(args[0])||args[0]<0:args.length)||!closedBackupController||closedBackupRequested||backupMode.isPreparing()||backupScheduleHost?.isPreparing())throw Error("BACKUP_CLOSED_UNAVAILABLE");
    return Promise.resolve().then(()=>closedBackupController[action](...args)).catch(error=>{throw Error(["BACKUP_CLOSED_VOLUME_UNREADABLE","BACKUP_CLOSED_JOB_WONT_RUN"].includes(error?.message)?error.message:"BACKUP_CLOSED_REVIEW_REQUIRED");});
  });
}
for(const [action,arity] of [["status",0],["save",2],["testConnection",2],["trustServer",3],["remove",2],["createRepositoryPassword",2],["saveRepositoryPasswordCopy",2],["selectRepositoryPassword",2],["saveMaintenanceCredentials",3],["connect",2],["uploadLatest",3],["setAutomaticUpload",3],["reconcileLatest",3],["listBackups",2],["downloadBackup",3],["previewRetention",3],["applyRetention",4],["clearRetentionReview",3]]){
  ipcMain.handle(`backup-remote:${action}`,(_event,...args)=>{
    if(args.length!==arity)throw Error("BACKUP_REMOTE_INPUT_INVALID");
    const run=()=>{
      if(!backupRemoteHost||desktopShutdownStarted||desktopRecoveryMode||backupMode.isPreparing()||backupScheduleHost?.isPreparing()){
        if(action==="status")return{supported:false,pending:false,configured:false,state:"unavailable",...(backupRemoteInitializing&&!desktopShutdownStarted&&!desktopRecoveryMode?{checking:true}:{})};
        throw Error("BACKUP_REMOTE_UNAVAILABLE");
      }
      const operation=Promise.resolve().then(()=>backupRemoteHost[action](...args));backupRemoteOperations.add(operation);
      void operation.finally(()=>backupRemoteOperations.delete(operation)).catch(()=>{});return operation;
    };
    // A step that arrives while the off-site host is still starting waits for
    // it (bounded) and then runs, instead of being skipped with a refusal.
    if(action!=="status"&&backupRemoteInitializing&&!desktopShutdownStarted&&!desktopRecoveryMode){
      let timer;return Promise.race([backupRemoteReady,new Promise(resolve=>{timer=setTimeout(resolve,30000);})]).finally(()=>clearTimeout(timer)).then(run);
    }
    return run();
  });
}
const notificationAuthorization=createNotificationAuthorization();
const approvalAuthorize=async request=>{const result=await(request===false?notificationAuthorization.current():notificationAuthorization.ensure());return result.authorized&&!desktopShutdownStarted;};
async function currentDesktopApproval(payload,cloudHomeId){
  // B3 WP4: with a homeId the approval is re-read from THAT Cloud home through the paired client, never from this computer's server.
  const cloud=typeof cloudHomeId==="string";
  let current,read;
  if(cloud){
    if(!cloudHome||desktopShutdownStarted||!cloudHome.windows().has(cloudHomeId))return null;
    current=()=>!desktopShutdownStarted&&cloudHome.windows().has(cloudHomeId);
    read=async route=>{
      const response=await cloudHome.client.fetch(cloudHomeId,route,{headers:{accept:"application/json"},signal:AbortSignal.timeout(5000)});
      if(!response.ok||!current())throw Error("APPROVAL_NO_LONGER_AVAILABLE");return response.json();
    };
  }else{
  const owner=desktopDataOwner,secret=desktopSurfaceSecret,proc=serverProc;
  if(!owner||!secret||!proc||!serverReady||desktopShutdownStarted||desktopRecoveryMode)return null;
  current=()=>owner===desktopDataOwner&&secret===desktopSurfaceSecret&&proc===serverProc&&serverReady&&!desktopShutdownStarted&&!desktopRecoveryMode;
  read=async route=>{
    const response=await fetch(`http://127.0.0.1:${SERVER_PORT}${route}`,{headers:{"x-murage-surface":"desktop","x-murage-surface-secret":secret},signal:AbortSignal.timeout(5000),redirect:"error"});
    if(!response.ok||!current())throw Error("APPROVAL_NO_LONGER_AVAILABLE");return response.json();
  };
  }
  const [config,bot,page]=await Promise.all([read("/api/config"),read("/api/bots?messages=0"),read("/api/threads/"+encodeURIComponent(payload.threadId)+"/messages?around="+encodeURIComponent(payload.messageId)+"&limit=1")]);
  const entry=app.isPackaged?path.join(process.resourcesPath,"server","approval-notification-state.js"):path.join(__dirname,"..","dist-server","approval-notification-state.js");
  const {currentApprovalNotification}=await import(pathToFileURL(entry).href);
  if(!current())return null;
  return currentApprovalNotification(payload,bot.bots?.find(value=>value.id===payload.botId),page.messages,config.notifications);
}
const showApprovalNotification = createApprovalNotifications({ Notification, platform: process.platform,
  authorize:approvalAuthorize,
  revalidate:currentDesktopApproval,
  onOpen: target => {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  win.webContents.send("approval-notification:open", target);
} });
// B3 WP4 (cloud-safe channel, adapted): a notification asked for by a Cloud window is revalidated against THAT home and its click
// opens THAT window. One notifier per home keeps the dedupe sets apart; with the flag off none exists.
const cloudApprovalNotifiers = new Map();
function cloudApprovalNotifier(homeId) {
  let notify = cloudApprovalNotifiers.get(homeId);
  if (!notify) {
    notify = createApprovalNotifications({ Notification, platform: process.platform, authorize: approvalAuthorize,
      revalidate: (payload) => currentDesktopApproval(payload, homeId),
      onOpen: target => {
        const win = cloudHome?.windows().get(homeId);
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show(); win.focus();
        win.webContents.send("approval-notification:open", target);
      } });
    cloudApprovalNotifiers.set(homeId, notify);
  }
  return notify;
}
ipcMain.handle("approval-notification:show", (event, payload) => {
  const homeId = cloudHome?.senderHomeId(event);
  return homeId ? cloudApprovalNotifier(homeId)(payload) : showApprovalNotification(payload);
});
// NOTIFY-EVERYWHERE-1019 S3: a window offers an event or reports what is on screen by ROUTING IDS only. The local window calls
// attention:*; a Cloud window calls cloud-attention:*, and main derives its home from the registered Cloud window, never the payload.
// S3R: every call is bound to the trusted top frame's document nonce. These
// pushes and invokes never enter appReadiness's deferred queue.
const attentionBinder=prefix=>(event,payload,hello=false)=>{
  const home=prefix==="attention"?"local":cloudHome?.senderHomeId(event);
  if(!home||!attentionMain)return null;
  rendererSessions.track(event.sender);
  const trust={top:event.senderFrame?.parent===null,url:event.senderFrame?.url};
  if(prefix==="cloud-attention")trust.trusted=true;
  if(hello)return rendererSessions.hello(event.sender,{...trust,home,session:payload?.session}).record??null;
  const record=rendererSessions.check(event.sender,payload?.session,trust);
  return record?.home===home?record:null;
};
const attentionLocalBound=attentionBinder("attention"),attentionCloudBound=attentionBinder("cloud-attention");
ipcMain.handle("attention:hello",(event,payload)=>{const record=attentionLocalBound(event,payload,true);return record?attentionMain.hello(record):{ok:false};});
ipcMain.handle("attention:offer",(event,payload)=>{const record=attentionLocalBound(event,payload);return record?attentionMain.offer(record,payload):{ok:false};});
ipcMain.handle("attention:visible",(event,payload)=>{const record=attentionLocalBound(event,payload);return record?attentionMain.visible(record,payload):{ok:false};});
ipcMain.handle("attention:present",(event,payload)=>{const record=attentionLocalBound(event,payload);return record?attentionMain.present(record,payload):{ok:false};});
ipcMain.handle("attention:gone",(event,payload)=>{const record=attentionLocalBound(event,payload);return record?attentionMain.gone(record,payload):{ok:false};});
ipcMain.on("attention:freed",(event,payload)=>{const record=attentionLocalBound(event,payload);if(record)attentionMain.freed(record,payload?.refs);});
ipcMain.handle("cloud-attention:hello",(event,payload)=>{const record=attentionCloudBound(event,payload,true);return record?attentionMain.hello(record):{ok:false};});
ipcMain.handle("cloud-attention:offer",(event,payload)=>{const record=attentionCloudBound(event,payload);return record?attentionMain.offer(record,payload):{ok:false};});
ipcMain.handle("cloud-attention:visible",(event,payload)=>{const record=attentionCloudBound(event,payload);return record?attentionMain.visible(record,payload):{ok:false};});
ipcMain.handle("cloud-attention:present",(event,payload)=>{const record=attentionCloudBound(event,payload);return record?attentionMain.present(record,payload):{ok:false};});
ipcMain.handle("cloud-attention:gone",(event,payload)=>{const record=attentionCloudBound(event,payload);return record?attentionMain.gone(record,payload):{ok:false};});
ipcMain.on("cloud-attention:freed",(event,payload)=>{const record=attentionCloudBound(event,payload);if(record)attentionMain.freed(record,payload?.refs);});
// B3 WP4: the pairing UI's channels (local window) and the Cloud window's reachability check. Flag off: not registered at all.
if (cloudHome) cloudHome.onActiveChange((live) => { for (const win of BrowserWindow.getAllWindows()) { try { if (!win.isDestroyed() && win === mainWindow) win.webContents.send("cloud-home:live", { live }); } catch {} } });
// A Cloud link waiting while Cloud was not live drains the moment the gate flips on.
if (cloudHome) cloudHome.onActiveChange((live) => { if (live) cloudLinks.drain(); });
// Cloud Door v2: this computer was disconnected (from the Cloud window's Settings, or revoked from My Cloud). The Cloud window
// closes and the local window comes forward on the Connect panel.
function showCloudConnect(homeId) {
  cloudHome?.close(homeId);
  if (!mainWindow || mainWindow.isDestroyed()) { backgroundLifecycle?.open(); return; }
  activateExistingWindow([mainWindow]);
  mainWindow.webContents.send("cloud-home:show-connect");
}
if (cloudHome) registerCloudHomeIpc(ipcMain, { cloudHome, active: () => cloudHome.active(), showConnect: showCloudConnect, clipboard,
  showSignIn: request => {
    if (!mainWindow || mainWindow.isDestroyed() || !appReadiness.ready(mainWindow.webContents) || mainWindow.webContents.isLoadingMainFrame()) return false;
    activateExistingWindow([mainWindow]);
    mainWindow.webContents.send("cloud-home:sign-in-requested", request);
    return true;
  },
  cpEnvironment: CLOUD_CP_ENVIRONMENT,
  // BCAPP2: only a token the Cloud control plane itself issued; never production's to staging or staging's to production.
  getCpToken: () => accountTokenFor(secureCredentialState?.read() ?? secureCredentials, cloudCp?.baseUrl) });
let unreadCount = 0;
// B3 WP4: unread counts reported by Cloud windows, per home. The badge shows this computer's count plus every OPEN Cloud window's.
const cloudUnreadCounts = new Map();
// One Windows overlay image per shown number (1 to 99, then 99+), made on first use.
const unreadOverlayIcons = new Map();

function windowStateFile() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function readWindowState() {
  try {
    return parseWindowState(fs.readFileSync(windowStateFile(), "utf8"));
  } catch {
    return null;
  }
}

// The palette the renderer last resolved. Persisted beside the window bounds so
// the NEXT cold start can paint `backgroundColor` correctly — without it a light
// user gets a black rectangle for the whole load, which is the flash the inline
// stamp in index.html closes on the renderer side but cannot reach here.
// Always a resolved id ("light" | "dark"), never the "auto" preference.
let persistedSkin = null;

function readPersistedSkin() {
  try {
    const value = JSON.parse(fs.readFileSync(windowStateFile(), "utf8"))?.skin;
    return isKnownSkin(value) ? value : null;
  } catch {
    return null;
  }
}

function writeWindowState(win) {
  if (!win || win.isDestroyed()) return;
  const file = windowStateFile();
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      temporary,
      JSON.stringify({
        bounds: win.getNormalBounds(),
        maximized: win.isMaximized(),
        // parseWindowState ignores unknown keys, so this rides along without
        // touching the bounds contract or its tests.
        ...(persistedSkin ? { skin: persistedSkin } : {}),
      }),
      { mode: 0o600 },
    );
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {}
    slog(`window state save failed: ${error?.message ?? error}`);
  }
}

function installWindowStatePersistence(win) {
  let timer = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    writeWindowState(win);
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, 250);
    timer.unref?.();
  };
  win.on("resize", schedule);
  win.on("move", schedule);
  win.on("maximize", schedule);
  win.on("unmaximize", schedule);
  win.on("close", flush);
}

let badgeSurfaces = null;
function initializeBadgeSurfaces() {
  if (badgeSurfaces) return;
  const language = desktopStepUpLanguage({ system: systemLanguage(),
    readDesktopConfig: () => fs.readFileSync(path.join(ownedDesktopDataDir(), "config.json"), "utf8") });
  badgeSurfaces = createBadgeSurfaces({ app, Menu, platform: process.platform,
    prefs: () => notifySurfaces?.get(), onTask: dispatchBadgeTask,
    t: (key, values) => badgeSurfaceText(language, key, values), window: () => mainWindow,
    overlayIcon: count => {
      const label = overlayLabel(count);
      if (!unreadOverlayIcons.has(label)) unreadOverlayIcons.set(label, createUnreadBadgeIcon(nativeImage, count));
      return unreadOverlayIcons.get(label);
    },
  });
  refreshBadgePreferences();
}
/** What the Dock menu and the jump list say: the tray summary's Needs you and the automation pause state. */
function badgeMenuState() {
  return { needsYou: backgroundLifecycle?.summary()?.needsYou, paused: backgroundLifecycle?.status()?.automationsPaused };
}
function refreshBadgePreferences() {
  badgeSurfaces?.refreshMenu(badgeMenuState());
  applyUnreadBadge();
  // The device's surface choices changed: the tray panel's preference is read on the next click; floating windows follow at once.
  void attentionSurfaces?.sync();
}
function dispatchBadgeTask(task) {
  if (!task) return;
  // A launch action can arrive before the server and tray are ready. Resolve the preference at dispatch time.
  void desktopStartup.then(() => {
    if (desktopRecoveryMode || desktopShutdownStarted || !backgroundLifecycle) return;
    return routeMurageTask({ task, badgeMenuOn: notifySurfaces?.get()?.surfaces?.badge,
      open: () => backgroundLifecycle.open(), openNeedsYou: () => backgroundLifecycle.openNeedsYou(),
      newChiefTask: () => backgroundLifecycle.newChiefTask(), pauseAutomations: () => backgroundLifecycle.pauseAutomations(),
      resumeAutomations: () => backgroundLifecycle.resumeAutomations(),
    });
  }).catch(error => { slog(`badge task: ${error.message}`); backgroundLifecycle?.open(); });
}
function applyUnreadBadge(win = mainWindow) {
  let cloudTotal = 0;
  for (const homeId of cloudHome ? cloudHome.windows().keys() : []) cloudTotal += cloudUnreadCounts.get(homeId) ?? 0;
  const unread = normalizeUnreadCount(normalizeUnreadCount(unreadCount) + cloudTotal);
  badgeSurfaces?.apply({ unread, needsYou: backgroundLifecycle?.summary()?.needsYou }, win);
}

// GNOME groups the window with its installed desktop entry only when both
// identities match. This must run before Electron becomes ready. Software
// rendering is kept only where the GPU process is unreliable (NVIDIA and
// nouveau, or MURAGE_LINUX_GPU=off); see electron/linux-gpu.mjs.
// The smoke reads the rule back here, before ready: from Electron 44 on,
// isHardwareAccelerationEnabled() later also turns false when Chromium gives
// up on a GPU process that cannot start (a host with no usable GL, such as
// Xvfb on a GPU-less runner), so a later reading cannot tell the two apart.
let linuxGpuAtStartup = null;
if (process.platform === "linux") {
  configureWaylandColorManager(app.commandLine);
  const gpu = linuxGpuDecision();
  if (gpu.disable) app.disableHardwareAcceleration();
  linuxGpuAtStartup = app.isHardwareAccelerationEnabled();
  console.log(`[desktop] Linux GPU acceleration ${gpu.disable ? "off" : "on"} (${gpu.reason})`);
  app.setDesktopName("com.murage.app.desktop");
}
// Windows shows an app's toast notifications only under the identity its
// Start-menu shortcut carries, which the installer sets to the appId
// (electron-builder.yml). Without it Windows had no app to put Murage's
// banners under and dropped them (0.1.60 Windows VM, W-D7).
if (process.platform === "win32" && app.isPackaged) app.setAppUserModelId("com.murage.app");

// One instance per user: without this lock a second launch forks a second
// harness server on a fallback port and splits data dirs in two. The loser
// exits before any child or window exists; the winner surfaces itself.
if (!app.requestSingleInstanceLock()) {
  if(closedBackupRequested){writeClosedBackupResult("busy");process.exit(0);}
  console.log("[desktop] Murage is already running — focusing that window");
  process.exit(0);
}
function deliverPackageInstall(win) {
  if (!pendingPackageInstallUrl || !win || win.isDestroyed()) return;
  if (!appReadiness.ready(win.webContents)) return;
  if (win.webContents.isLoadingMainFrame()) return;
  win.webContents.send("package:install", pendingPackageInstallUrl);
  pendingPackageInstallUrl = null;
}

function queuePackageInstall(rawLink) {
  const packageUrl = packageUrlFromDeepLink(rawLink);
  if (!packageUrl) return false;
  pendingPackageInstallUrl = packageUrl;
  if(!activateExistingWindow(BrowserWindow.getAllWindows()))backgroundLifecycle?.open();
  const target = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed());
  deliverPackageInstall(target);
  return true;
}

// Which windows are showing the app (a 200 on the trusted origin) right now. The server answers a page it cannot serve with its
// own setup page (503), and a package install or Cloud link sent there would be swallowed, so both wait, queued, until the app loads.
// A navigation that never committed (a cancelled link, a download) gives readiness back with no did-finish-load, so the queues drain here too.
// The live main document, read in one try/catch (a throw gives null): the committed URL, the main frame's URL and origin ("null" for an
// error document) and the active navigation entry's URL (for an error page, the URL that failed). Load recovery and readiness both decide from it.
function inspectMainDocument(contents) {
  try {
    const history = contents.navigationHistory;
    return {
      committedUrl: contents.getURL(),
      frameUrl: contents.mainFrame.url,
      frameOrigin: contents.mainFrame.origin,
      entryUrl: history.getEntryAtIndex(history.getActiveIndex())?.url,
    };
  } catch { return null; }
}

const appReadiness = createAppReadiness({
  origin: () => trustedRendererOrigin(),
  // A navigation that ended without committing asks the renderer to prove it is alive (A14); only its ack drains the queues.
  probe: (contents, token) => {
    try { contents.send("app-readiness:probe", token); } catch { /* the renderer is gone: no ack, the window stays not ready */ }
  },
  onRestored: (contents) => {
    const win = BrowserWindow.fromWebContents(contents);
    if (!win || win.isDestroyed()) return;
    deliverPackageInstall(win);
    cloudLinks.drain();
    flushCloudLinkEvent(win);
    appReadiness.flush(contents);
  },
  inspect: inspectMainDocument,
});

// NOTIFY-EVERYWHERE S3R R2: the notification delivery session per window, an extension of A14 (the bound nonce, home and payload ledger).
// It ends on a committed cross-document navigation, a crash, destroy or a new-nonce hello, and tells attention-main once.
const rendererSessions = createRendererSessions({
  origin: () => trustedRendererOrigin(),
  onEnd: (webContentsId, session, record) => { attentionMain?.sessionEnded?.(webContentsId, session, record); },
});

// The renderer answers an app-readiness probe from its top frame; the owned-IPC gate has already refused any other sender.
ipcMain.on("app-readiness:alive", (event, token) => {
  appReadiness.alive(event.sender, token, { top: event.senderFrame?.parent === null, url: event.senderFrame?.url, frameOrigin: event.senderFrame?.origin });
});

// Cloud links: murage://open-cloud?h=, murage://connect-cloud and murage://door?h=&o=#t=. Every source (open-url before
// or after ready, argv on a Windows or Linux cold start, second-instance, the sealed handoff, "Use copied link") goes into
// ONE slot (cloud-link-queue.mjs); it drains once the app is ready, Cloud is live and the main window has loaded. A door
// link carries a ticket, so nothing here logs a link: only `[cloud] door: <reason>`. The window hears the kind, never the link.
let cloudLinkReady = false;
const cloudLinkWindowLoaded = () => Boolean(mainWindow && !mainWindow.isDestroyed() && appReadiness.ready(mainWindow.webContents) && !mainWindow.webContents.isLoadingMainFrame());
// A link event the window could not take (it was on the setup page) waits here and is sent once, when the app has loaded.
let pendingCloudLinkEvent = null;
function tellCloudLinkWindow(event) {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (appReadiness.ready(mainWindow.webContents)) mainWindow.webContents.send("cloud-home:link-event", event);
    else pendingCloudLinkEvent = event;
  } catch { /* the window went away */ }
}
function flushCloudLinkEvent(win) {
  try {
    if (!pendingCloudLinkEvent || win !== mainWindow || win.isDestroyed() || !appReadiness.ready(win.webContents)) return;
    const event = pendingCloudLinkEvent;
    pendingCloudLinkEvent = null;
    win.webContents.send("cloud-home:link-event", event);
  } catch { /* the window went away */ }
}
function focusConnectCard(kind) {
  raiseCloudLinkWindow();
  tellCloudLinkWindow({ kind });
}
function raiseCloudLinkWindow() { if (mainWindow && !mainWindow.isDestroyed()) activateExistingWindow([mainWindow]); }
/** One drained Cloud link: cloud-link-queue.mjs handleCloudLink acts on it with main's own deps. */
const handleQueuedCloudLink = (link) => handleCloudLink(link, {
  getCloudHome: () => cloudHome, tellCloudLinkWindow, focusConnectCard, raiseWindow: raiseCloudLinkWindow, showConnect: showCloudConnect, log: (line) => console.log(line),
});
const cloudLinks = createCloudLinkQueue({
  ready: () => cloudLinkReady,
  live: () => cloudHome?.active() === true,
  windowLoaded: cloudLinkWindowLoaded,
  handle: handleQueuedCloudLink,
  probe: async () => { if (!cloudHome) return false; const answer = await cloudLive.probeForLink(); return cloudHome.active() === true || (answer === "unreachable" ? answer : false); },
  notLive: () => {
    console.log("[cloud] door: not-live");
    const options = { type: "info", buttons: ["OK"], defaultId: 0, message: CLOUD_COPY.notLive };
    void (mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options)).catch(() => {});
  },
  // SE07: no answer is the connection, not the app version; the link stays queued (it drains when Cloud answers live) and Try again re-probes
  unreachable: () => {
    console.log("[cloud] door: unreachable");
    const options = { type: "info", buttons: ["Try again", "Close"], defaultId: 0, cancelId: 1, message: CLOUD_COPY.cloudUnreachable };
    void (mainWindow && !mainWindow.isDestroyed() ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options))
      .then(({ response }) => { if (response === 0) cloudLinks.retry(); }).catch(() => {});
  },
});
/** One Cloud link from any source: queued (newer replaces older), a window brought up for it, and drained when it can be. */
function queueCloudLink(rawLink) {
  const link = typeof rawLink === "string" ? doorLinkFromDeepLink(rawLink) : rawLink;
  if (!link) return false;
  cloudLinks.enqueue(link);
  // The link drains into the MAIN window's Connect card: bring that window up (a Cloud window being open is not enough).
  if (cloudLinkReady && !cloudLinkWindowLoaded()) { if (!mainWindow || mainWindow.isDestroyed()) backgroundLifecycle?.open(); else activateExistingWindow([mainWindow]); }
  return true;
}

// macOS, running or cold: open-url is registered here, before ready. A cold start waits in the queue.
app.on("open-url", (event, url) => {
  if (queueCloudLink(url)) { event.preventDefault(); return; }
  if (/^murage:\/\/open(?:[?#]|$)/.test(url)) {
    event.preventDefault();
    if (cloudLinkReady && !activateExistingWindow([mainWindow])) backgroundLifecycle?.open();
    return;
  }
  if (!queuePackageInstall(url)) return;
  event.preventDefault();
});

// Windows/Linux cold start: the OS passes the link as the launch argument. A door link is handed over at ready (sealed,
// relaunched without it, see cloud-link-handoff.mjs) so its ticket leaves the command line; the others carry no secret.
const ownedRelaunchHelpers = new Set();
const launchCloudLink = doorLinkFromCommandLine(process.argv);
/** At ready: hand a cold-start door link over (true: this process is exiting), else queue what this launch brought. */
async function takeLaunchCloudLink() {
  if (cloudHome && launchCloudLink && needsDoorHandoff({ link: launchCloudLink })) {
    const handedOver = await handOffDoorLink({ app, safeStorage, directory: cloudHomesDirectory(), url: launchCloudLink.url,
      relaunch: (args) => acknowledgedRelaunchHandoff({ app, args: withoutBackupBudgetArgument(args), register: helper => ownedRelaunchHelpers.add(helper) }), blocked: () => relaunchBlockedCode() });
    if (handedOver) return true;
    console.log("[cloud] door: handoff-skipped");
  }
  cloudLinkReady = true;
  // door2s: the relaunched process takes the whole list; a handoff not taken keeps its own and its late links here.
  const stashed = await takeStashedDoorLinks({ safeStorage, directory: cloudHomesDirectory() });
  for (const link of stashed) queueCloudLink(link);
  if (stashed.length === 0 && launchCloudLink) queueCloudLink(launchCloudLink);
  for (const link of takeLateHandoffLinks()) queueCloudLink(link);
  return false;
}

app.on("second-instance", (_event, commandLine) => {
  if(commandLine.includes(CLOSED_DUE_FLAG)||commandLine.includes(CLOSED_DESCRIPTOR_FLAG))return;
  // The second process exits within milliseconds (the single-instance lock), so its command line holds a ticket only that long.
  const cloudLink = doorLinkFromCommandLine(commandLine);
  // During a Windows/Linux handoff a door link is sealed for the relaunched process (door2s), never held in memory only.
  if (cloudLink && sealDuringHandoff(cloudLink.url)) return;
  if (cloudLink) { queueCloudLink(cloudLink); activateExistingWindow(BrowserWindow.getAllWindows()); return; }
  const packageUrl = packageUrlFromCommandLine(commandLine);
  if (packageUrl) pendingPackageInstallUrl = packageUrl;
  if(reopenUpdateRecoveryIfNeeded())return;
  const task = parseMurageTask(commandLine);
  if (task) { dispatchBadgeTask(task); return; }
  activateExistingWindow(BrowserWindow.getAllWindows());
  const target = BrowserWindow.getAllWindows().find((win) => !win.isDestroyed());
  deliverPackageInstall(target);
});

// Packaged: the harness server ships in Resources (compiled JS, zero deps)
// and runs on Electron's own Node via utilityProcess. It serves the built
// UI too, so the window talks to one origin and there is no dev proxy.
// A stray server on the default port must not brick the app — fall back to
// alternate ports until one binds AND identifies as ours (the probe checks
// our API shape, not just a 200).
let serverProc = null;
/** Why this run's server is being stopped: one line in the log, so a start can be told from a crash. */
const serverStopReason = createServerStopReason((line) => slog(line));
/** The OS ending the session (session-end.mjs): the live harness writes its deferred saves first, then the app quits. */
const sessionEnd = createSessionEndHandler({
  // every harness this app owns that has not exited, from the moment it is forked (not only once it answered health)
  children: () => [...ownedServerChildren].filter((child) => !child.exited),
  beginQuit: () => { noteShutdownCause("system"); serverStopReason.note("system-shutdown"); backgroundLifecycle?.beginQuit(); },
  quit: () => { noteShutdownCause("system"); app.quit(); },
  ackDir: os.tmpdir(),
  log: (line) => slog(line),
});
// Windows logoff, restart or shutdown reaches every window (main, viewers, Cloud, splash): whichever exist, the harness writes its
// deferred saves before the OS callback returns (session-end.mjs); the committed end then quits.
let sessionStandIn = null;
/** The dock, bubble, pill and menu bar panel are no reason to stay open: once the last other window was closed, the rule for no windows at all decides. */
function quitWithOnlyFloatsLeft() {
  const left = BrowserWindow.getAllWindows().filter(window => !window.isDestroyed());
  if (desktopShutdownStarted || quitRequested || !left.length || !left.every(window => attentionSurfaces?.owns(window))) return;
  app.emit("window-all-closed");
}
const closingWindows = new WeakSet();
function noteWindowClose(win) {
  if (attentionSurfaces?.owns(win)) return;
  if (!closingWindows.has(win)) win.once("closed", () => setImmediate(quitWithOnlyFloatsLeft));
  closingWindows.add(win);
  if (desktopShutdownStarted || startupSplashClosing) return;
  if (BrowserWindow.getAllWindows().filter(window => !window.isDestroyed() && !attentionSurfaces?.owns(window)).length !== 1) return;
  if (backgroundLifecycle?.keepAliveWithoutWindows()) return;
  noteShutdownCause("owner");
}
app.on("browser-window-created", (_event, win) => {
  win.on("query-session-end", () => sessionEnd.query());
  win.on("session-end", () => sessionEnd.end());
  win.on("close", (event) => { if (!event.defaultPrevented) noteWindowClose(win); });
  // the first real window hears the session from now on; the hidden stand-in goes (after this event, so it is never the last window)
  const standIn = sessionStandIn;
  sessionStandIn = null;
  if (standIn) setImmediate(() => { if (!standIn.isDestroyed()) standIn.destroy(); });
});
/** Windows tells only top-level windows that the session ends. A login start has none until background startup is done (no splash), so
 * one hidden BaseWindow (never shown, never listed by BrowserWindow.getAllWindows) hears it until the first BrowserWindow exists. */
function listenForSessionEndWithoutWindows() {
  if (process.platform !== "win32" || sessionStandIn || BrowserWindow.getAllWindows().length) return;
  sessionStandIn = new BaseWindow({ show: false, width: 1, height: 1, skipTaskbar: true, title: "Murage" });
  sessionStandIn.on("query-session-end", () => sessionEnd.query());
  sessionStandIn.on("session-end", () => sessionEnd.end());
}
/** The newest server child, from its spawn, for plan sign-in pushes that must
 * not wait for the health check that sets serverProc. */
let modelSignInTarget = null;
let serverReady = true;

/**
 * THE ENGINE GETS A REPLACEMENT NOW.
 *
 * The exit handler below was already written for one — it drops the desktop
 * surface secret because "a replacement mints its own" and clears the browser
 * capabilities "before any replacement child receives the browser descriptor"
 * — and nothing ever made it. On 2026-09-22 one unhandled WebSocket error
 * killed the server at 02:58:16Z and the window stayed open, looking healthy,
 * until the owner relaunched by hand 53 minutes later. Every bot, memory,
 * every tool, the browser and the phone were gone, and nothing said so.
 */
const serverSupervisor = createServerSupervisor();
/** One restart in flight at a time, and none once we are quitting. */
let serverRestarting = false;
const loadFailureRecoveries = new WeakMap();
/** What the renderer is told, so a dead engine can never again pass for a
 *  dozen broken features. */
let serverLifecycleState = { state: "running", since: null, attempt: 0 };

function publishServerLifecycle(state) {
  // SE04: the banner names THIS OS's log file (app.getPath("logs")), never a macOS path on Windows or Linux.
  const next = { ...state, logPath: serverLogFile(app.getPath("logs")) };
  serverLifecycleState = next;
  const win = mainWindow;
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  try { win.webContents.send("server-lifecycle:state", next); } catch { /* the window is going away */ }
  // A window parked on Chromium's error page (the setup page's refresh met a dead server) reloads as soon as the engine is back.
  if (next.state === "running") loadFailureRecoveries.get(win.webContents)?.kick();
}

/** Watch the child that actually became the engine. Boot attempts that lose a
 *  port race are not failures and are not watched. */
function superviseServerChild(proc, lifecycle) {
  proc.once("exit", (code) => {
    if (proc !== serverProc) return; // superseded by a later child
    serverBootNonce = "";
    attentionWiring?.serverChanged(); // a dead server's cards are not answered
    attentionMain?.serverChanged();
    attentionSurfaces?.invalidateAll(); // and the panel, bubble and dock forget the cards they were shown
    const decision = serverSupervisor.decide({ code, intentional: desktopShutdownStarted || lifecycle?.stopRequested === true });
    if (decision.action === "stay-down") {
      slog(`server supervisor: staying down (${decision.reason})`);
      return;
    }
    if (decision.action === "give-up") {
      slog(`server supervisor: giving up after ${decision.crashes} crashes in two minutes`);
      publishServerLifecycle({ state: "failed", since: Date.now(), attempt: decision.crashes });
      return;
    }
    slog(`server supervisor: restarting in ${decision.delayMs}ms (attempt ${decision.attempt})`);
    publishServerLifecycle({ state: "restarting", since: Date.now(), attempt: decision.attempt });
    if (serverRestarting) return;
    serverRestarting = true;
    setTimeout(() => {
      void (async () => {
        try {
          if (desktopShutdownStarted) return;
          serverProc = null;
          serverReady = await startServerPackaged();
          if (serverReady) {
            slog("server supervisor: engine back up");
            publishServerLifecycle({ state: "running", since: Date.now(), attempt: decision.attempt });
            // The window goes where the replacement is, with this launch's proof (server-follow.mjs).
            followRestartedServer();
            // Only once it has answered health checks does it stop counting
            // against the loop guard; a child that dies during boot is the
            // loop this guards.
            setTimeout(() => serverSupervisor.settled(), CRASH_WINDOW_MS);
          } else {
            slog("server supervisor: replacement child could not start");
            publishServerLifecycle({ state: "failed", since: Date.now(), attempt: decision.attempt });
          }
        } catch (error) {
          slog(`server supervisor: restart threw ${error?.message ?? error}`);
          publishServerLifecycle({ state: "failed", since: Date.now(), attempt: decision.attempt });
        } finally {
          serverRestarting = false;
        }
      })();
    }, decision.delayMs);
  });
}
/** The chat the main window last reported open, so a moved window reopens it. */
let openChat = null;
const FOLLOW_RETRIES = 10;
const FOLLOW_RETRY_MS = 1000;

/** After a replacement engine answers, the main window reloads at the engine's
 *  origin, or is replaced by a window created for it when the port moved. It is
 *  never left on a dead origin: until the swap can happen it shows the
 *  reconnecting page and tries again. */
function followRestartedServer(triesLeft = FOLLOW_RETRIES) {
  const win = mainWindow;
  if (!app.isPackaged || desktopShutdownStarted || !win || win.isDestroyed()) return;
  const target = restartedWindowTarget({ windowOrigin: win.murageRendererOrigin, serverOrigin: `http://127.0.0.1:${SERVER_PORT}`, openThread: openChat });
  if (target.mode === "reload") {
    slog("server supervisor: main window reloads for the new engine launch");
    void win.loadURL(target.url).catch(() => {});
    return;
  }
  slog(`server supervisor: main window moves to port ${SERVER_PORT}`);
  if (replaceMainWindow("server-moved", target.url)) return;
  if (!win.isDestroyed()) void win.loadURL(splashPage({ dark: nativeTheme.shouldUseDarkColors, line: RECONNECTING_LINE })).catch(() => {});
  if (triesLeft > 1) setTimeout(() => followRestartedServer(triesLeft - 1), FOLLOW_RETRY_MS);
}
let desktopRecoveryMode = false;
let recoveryWindow = null;
let recoveryActivateRegistered = false;
let secureCredentials = {};
let secureCredentialState = null;
let desktopDataDir = null;
let desktopDataOwner = null;
let desktopSetupOwner = null;
let desktopRequestedDataDir = null;
let desktopSelectionActive = false;
let retainedSeparateDirectory = null;
const ownedServerChildren = new Set();
const exitedServerChildren = [];
const credentialWrites = new Set();
const managedComposioShutdown = new AbortController();
const companionStarts = new Set();

function assertDesktopStartupActive() {
  if (desktopShutdownStarted || desktopRecoveryMode) throw new Error("Desktop startup was cancelled");
}

function acquireDesktopDataOwner() {
  assertDesktopStartupActive();
  if (!app.isPackaged) return;
  if (desktopDataOwner) return;
  // An empty override is invalid, not permission to open a new default home.
  const raw = process.env.MURAGE_DATA_DIR ?? path.join(app.getPath("home"), ".murage");
  const canonical = dataDirLeasePaths(raw, "RESTORE_DATA_FOLDER_MISSING").canonicalDataDir;
  // Retain the inspected location for recovery without granting ownership.
  desktopDataDir = canonical;
  desktopRequestedDataDir = canonical;
  const selection = resolveInstallationSelection(app.getPath("userData"), canonical);
  desktopDataDir = selection.dataDirectory;
  desktopSelectionActive = selection.selected;
  // Check before taking the lease. A disappearance while claiming it must never authorize setup.
  let unused = false;
  if (!selection.selected && process.env.MURAGE_DATA_DIR === undefined && process.argv.includes(BACKUP_MODE_ARGUMENT)) {
    const profile = app.getPath("userData");
    try {
      const prior = [path.join(profile, "last-started-version"), path.join(profile, "data-folder-seen"),
        path.join(profile, "window-state.json"), path.join(profile, "credentials.bin"),
        path.join(app.getPath("home"), ".opengrokbot")];
      // Startup reconciliation takes a lease here even if the owner cancels setup.
      const control = closedControlDirectory(canonical);
      const stat = fs.lstatSync(control, { throwIfNoEntry: false });
      if ((!stat || (stat.isDirectory() && fs.readdirSync(control).length === 0)) &&
          prior.every(file => !fs.lstatSync(file, { throwIfNoEntry: false }))) {
        if (fs.lstatSync(raw, { throwIfNoEntry: false })) rememberDesktopFolder();
        else unused = true;
      }
    } catch { /* An unreadable location cannot establish a first start. */ }
  }
  let owner;
  try { owner = acquireDataDirLease(desktopDataDir); } catch (error) {
    // LOWDISK-DESIGN rev3a DESIGN 7: no server exists yet to end 74. A lease that could not be written for lack of space gives back the reserve a normal
    // start keeps beside the data dir (the same file as server/read-only-start.ts reservePath) and is tried once more.
    if (error?.ioCause?.errno !== "ENOSPC") throw error;
    try { fs.unlinkSync(path.join(path.dirname(desktopDataDir), `.${path.basename(desktopDataDir)}-low-disk-reserve`)); } catch { throw error; }
    owner = acquireDataDirLease(desktopDataDir);
  }
  desktopDataOwner = owner;
  if (selection.interrupted && !closedBackupRequested) {
    const language = desktopStepUpLanguage({ system: systemLanguage(), readDesktopConfig: () => fs.readFileSync(path.join(desktopDataDir, "config.json"), "utf8") });
    selection.interrupted(desktopDataDir, language, message => dialog.showMessageBoxSync({ type: "warning", title: "Murage", message }));
  }
  if (unused) desktopSetupOwner = owner;
}

// Recovery can see an installation without ever opening the workspace that records last-started-version.
function rememberDesktopFolder() {
  desktopSetupOwner = null;
  try { fs.writeFileSync(path.join(app.getPath("userData"), "data-folder-seen"), "", { flag: "wx", mode: 0o600 }); }
  catch { /* The folder still counts as seen for this launch. */ }
}

/** Dev/test only: an unpackaged start may use the folder named by MURAGE_DEV_DATA_DIR. Never read when packaged; an unset, relative
 * or empty value gives null. The real data folders (MURAGE_DATA_DIR, ~/.murage, the app's userData, which holds the restored and
 * recovered installations) are refused, as is any folder inside one of them or holding one of them, checked before it is created. */
function unpackagedDevDataDir() {
  const raw = process.env.MURAGE_DEV_DATA_DIR;
  if (typeof raw !== "string" || !raw.trim() || !path.isAbsolute(raw)) return null;
  // The real path of the deepest folder that exists, plus the rest: symlinks are followed even when the folder is new.
  // native: only it turns a Windows short name (RUNNER~1) into the long one that dataDirLeasePaths gives.
  const real = (p) => {
    const rest = [];
    let at = path.resolve(p);
    for (;;) {
      try { return path.join(fs.realpathSync.native(at), ...rest.reverse()); } catch {
        const parent = path.dirname(at);
        if (parent === at) return path.resolve(p);
        rest.push(path.basename(at)); at = parent;
      }
    }
  };
  // macOS and Windows folders are case-insensitive: ~/.MURAGE is the real ~/.murage there, so the comparison folds case.
  const fold = process.platform === "darwin" || process.platform === "win32" ? (p) => p.toLowerCase() : (p) => p;
  const within = (child, parent) => { const rel = path.relative(fold(parent), fold(child)); return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
  const chosen = real(raw);
  for (const protectedDir of [process.env.MURAGE_DATA_DIR, path.join(app.getPath("home"), ".murage"), app.getPath("userData")]) {
    if (!protectedDir) continue;
    // MURAGE_DATA_DIR is canonicalized the way the packaged owner does it (symlinks before ".."), so both name the same folder.
    let canonical = protectedDir;
    try { canonical = dataDirLeasePaths(protectedDir).canonicalDataDir; } catch { /* an invalid value protects its plain path */ }
    const there = real(canonical);
    if (within(chosen, there) || within(there, chosen)) throw new Error("MURAGE_DEV_DATA_DIR must not be, hold or sit inside a real data folder");
  }
  fs.mkdirSync(chosen, { recursive: true, mode: 0o700 });
  return chosen;
}

function ownedDesktopDataDir() {
  if (!app.isPackaged) {
    const dev = unpackagedDevDataDir();
    if (dev) return dev;
  }
  if (!app.isPackaged || !desktopDataOwner || !desktopDataDir) {
    throw new Error("The packaged desktop does not own this installation");
  }
  return desktopDataDir;
}

function trackOwnedServerChild(proc, options) {
  const child = createServerChildLifecycle(proc, options);
  ownedServerChildren.add(child);
  void child.exit.then(() => {
    ownedServerChildren.delete(child);
    // Kept for the lease release: a child that exited cleanly before it could
    // release its own lease must not block the parent's release.
    const record = child.exitedRecord;
    if (record) exitedServerChildren.push(record);
  });
  return child;
}

// The harness mints a fresh desktop secret every launch and pushes it here
// over the private utility-process port, before it starts listening. It is
// the renderer's proof that it IS the renderer: `requestSurface()` in
// server/sse-visibility.ts answers "desktop" for nothing else, so the
// execution-class routes stop being reachable by any local process that can
// type a header. Held in memory in this process only — never written to
// userData, never logged, never put in a child environment.
let desktopSurfaceSecret = "";
/** The launch id the current engine puts in every answer (server-follow.mjs LAUNCH_HEADER); the renderer refuses any other responder. */
let serverLaunchId = "";
let serverBootNonce = "";

function receiveDesktopSurfaceSecret(message) {
  if (message?.type !== "murage:desktop-secret") return false;
  if (typeof message.secret === "string" && message.secret) desktopSurfaceSecret = message.secret;
  return true;
}

/**
 * The secret, including on a run where we did not fork the harness.
 *
 * THE BUG THIS FIXES. `desktopSurfaceSecret` arrives over the utility-process
 * channel, and that channel only exists when the PACKAGED app forked the
 * harness itself (`startServerPackaged`, guarded by `app.isPackaged`). Start
 * the harness separately, which is how the app is run in development and
 * against a built bundle, and this process never receives one. Every
 * credential handler then refuses with "Desktop authorization is not ready.
 * Try again shortly." forever, because nothing is ever going to make it
 * ready. Connecting Flux Router was impossible on that run.
 *
 * The renderer already had exactly this problem and already solved it this
 * way: see the long note in src/lib/live-events.ts. It asks the harness for
 * the secret over `/api/desktop-secret`. Main had simply never been given the
 * same fallback, so the renderer believed it was the desktop while this
 * process could not prove it.
 *
 * This opens nothing, and deliberately does not rely on an environment flag
 * to be safe. Two independent structural locks stand in front of it:
 *
 *   We refuse to ask at all once packaged, so a shipped app uses the forked
 *   child's channel and nothing else.
 *
 *   The route itself 404s whenever the harness is a packaged utility child
 *   (`devDesktopSecretOffered`, server/sse-visibility.ts:66, which is false
 *   whenever `parentPort` exists or MURAGE_DESKTOP_PARENT is set). So even if
 *   the first lock were removed, a shipped harness would refuse to answer.
 *
 * Awaited at each gate rather than at boot: in development the harness may
 * still be starting when the window opens, and a one-shot attempt at launch
 * would fail and leave the process permanently unauthorized again.
 */
async function ensureDesktopSurfaceSecret() {
  if (desktopSurfaceSecret) return desktopSurfaceSecret;
  if (app.isPackaged) return "";
  try {
    const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/desktop-secret`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return "";
    const body = await response.json().catch(() => null);
    if (typeof body?.secret === "string" && body.secret) desktopSurfaceSecret = body.secret;
  } catch {
    // The harness is not up yet, or does not offer the handshake. Either way
    // the caller reports "not ready", which is now true rather than forever.
  }
  return desktopSurfaceSecret;
}

let CREDENTIALS_FILE = path.join(app.getPath("userData"), "credentials.bin");
let restoredConnections = null;
function configureRestoredDesktopConnections() {
  if (!app.isPackaged) return;
  restoredConnections = restoredConnectionProfile(ownedDesktopDataDir());
  if (!restoredConnections) return;
  CREDENTIALS_FILE = restoredConnections.credentialsFile;
  configureCompanionStorage({ settingsDirectory: restoredConnections.companionSettings, stateDirectory: restoredConnections.companionState });
}

/** Set once per launch: true when the store could not be READ, which is not
 * the same as the user having saved nothing. Everything downstream — the
 * server's view of "configured", and whether we may register a fresh
 * installation — keys off this rather than off an empty object. */
const modelProviderCommitToken = randomBytes(32).toString("hex");
// The link-server routes have their own token: holding the model-provider one
// must not be enough to push or clear link secrets (MCP-LINK M2).
const mcpCommitToken = randomBytes(32).toString("hex");
let credentialStoreUnavailable = false;
/** Why the store could not be read (a closed word, see secure-credentials.mjs); "" when it could. */
let credentialStoreCause = "";

async function loadSecureCredentials() {
  const result = await readSecureCredentials({
    exists: () => fs.existsSync(CREDENTIALS_FILE),
    isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    readFile: () => fs.readFileSync(CREDENTIALS_FILE),
    decrypt: (buffer) => safeStorage.decryptStringAsync(buffer),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
  credentialStoreUnavailable = result.status === "unavailable";
  if (credentialStoreUnavailable) {
    // Deliberately loud. A silent {} here is what made a keychain hiccup
    // look like "your connected apps are gone".
    credentialStoreCause = reportCredentialStoreFailure(result, slog);
  } else {
    credentialStoreCause = "";
  }
  return result.credentials;
}

/** Audit C7: a secret is written only where it will really be protected. On
 * Linux a "basic_text" safeStorage backend only obfuscates, so the write is
 * refused with a sentence naming the fix (an unlocked keyring) unless the
 * person opted in. The throw reaches the panel that asked, which leaves the
 * feature needing the key off. */
async function assertSecretStorageWritable() {
  // A file this launch could not read is never written over (createSecureCredentialState), however well encryption works.
  if (credentialStoreUnavailable) throw new Error("Murage could not keep the key on this computer.");
  const refusal = await secretWriteRefusal({ safeStorage });
  if (refusal) throw new Error(refusal);
}

/** LINUX-NOKEYRING-ENV-KEY: the reason code for the Flux panel (secret-storage-policy.mjs), never a key. */
const secretSaveRefusedReason = () => saveRefusedReasonFor({ safeStorage, storeUnavailable: credentialStoreUnavailable });

async function saveSecureCredentials(credentials) {
  if (app.isPackaged) ownedDesktopDataDir();
  // A failed read means we do not know what the existing encrypted document
  // contains. Never derive a replacement from that incomplete view: boot
  // migrations must leave plaintext in place so a later launch can retry.
  if (credentialStoreUnavailable) {
    throw new Error("The operating-system credential store could not be read this launch");
  }
  await assertSecretStorageWritable();
  fs.mkdirSync(path.dirname(CREDENTIALS_FILE), { recursive: true });
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(credentials));
  // EMAIL-ACCOUNT-CHANGE r4 section 1: fsync, rename, then make the rename durable (directory fsync, or reopen and flush on Windows)
  writeFileDurable(fs, CREDENTIALS_FILE, encrypted);
}

async function secureComposioConfig() {
  const dataDir = ownedDesktopDataDir();
  const configPath = path.join(dataDir, "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (!config?.composio || typeof config.composio !== "object") return;
    let changed = false;
    const apiKey = config?.composio?.apiKey;
    if (typeof apiKey === "string" && apiKey.trim().startsWith("ak_")) {
      if (!secureCredentials.composioApiKey) {
        secureCredentials.composioApiKey = apiKey.trim();
        await saveSecureCredentials(secureCredentials);
      }
      config.composio.apiKey = "";
      changed = true;
    }
    // Any other saved value is left exactly as it is: retired, never deleted.
    // These were the old Connect credential and endpoint. They are no longer
    // read; remove them during the upgrade so an unused secret is not left in
    // plaintext indefinitely.
    for (const field of ["key", "url"]) {
      if (Object.hasOwn(config.composio, field)) {
        delete config.composio[field];
        changed = true;
      }
    }
    if (!changed) return;
    const temporary = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, configPath);
  } catch (error) {
    if (error?.code !== "ENOENT") slog(`credential migration failed: ${error?.message ?? error}`);
  }
}

// The remaining workspace credentials (xai/box/voice/OpenCode keys) get
// the same at-rest treatment as the Composio key above. New packaged-app
// saves go straight through credential:set below; this boot-time sweep also
// migrates plaintext left by older versions or direct development clients.
// See workspace-credentials.mjs for the exact rules.
async function secureWorkspaceConfig() {
  const dataDir = ownedDesktopDataDir();
  const configPath = path.join(dataDir, "config.json");
  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const workspace = migrateWorkspaceCredentials(config, secureCredentials);
    // Servers added by link: header values and secret-bearing links leave config.json too.
    const links = migrateMcpServerSecrets(workspace.config, workspace.credentials);
    const migrated = {
      config: links.config,
      credentials: links.credentials,
      configChanged: workspace.configChanged || links.configChanged,
      credentialsChanged: workspace.credentialsChanged || links.credentialsChanged,
    };
    // credentials.bin first: if the OS store cannot take the secrets, the
    // plaintext stays put and the next boot retries — losing the only copy
    // is the one unacceptable outcome
    if (migrated.credentialsChanged) await saveSecureCredentials(migrated.credentials);
    secureCredentials = migrated.credentials;
    if (!migrated.configChanged) return;
    const temporary = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(migrated.config, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, configPath);
  } catch (error) {
    if (error?.code !== "ENOENT") slog(`credential migration failed: ${error?.message ?? error}`);
  }
}

function composioBrokerUrl() {
  const configured = process.env.MURAGE_COMPOSIO_BROKER_URL?.trim();
  return normalizeManagedComposioBrokerUrl(
    configured || (app.isPackaged ? DEFAULT_COMPOSIO_BROKER_URL : ""),
  );
}

/** The FluxRouter-hosted connected-apps broker, "" while it is off. Both
 * release constants are gated on `app.isPackaged` inside the helper, so a dev
 * run never points at production FluxRouter with a developer's account. */
function fluxComposioBrokerUrlValue() {
  return fluxComposioBrokerUrl(process.env, { packaged: app.isPackaged });
}

/** The instant after which the Murage Worker broker stops being used. */
function composioLegacyUntilValue() {
  return composioLegacyBrokerUntil(process.env, { packaged: app.isPackaged });
}

/** Whether THIS process mints the FluxRouter broker token and runs the legacy
 * claim. Packaged only, like Worker registration: the token is minted from
 * the encrypted Flux key and delivered to the server child over its private
 * port, and a dev shell has neither — its Flux key lives in the harness's
 * config.json and the harness is a separate `pnpm dev:server` process this
 * shell never forks (`syncManagedComposioCredentials` has no `serverProc`).
 * The dev harness mints for itself instead: server/flux-composio-dev-token.ts,
 * from the same stored key, so dev and packaged land on the same account. */
function fluxComposioLifecycleEnabled() {
  return app.isPackaged && Boolean(fluxComposioBrokerUrlValue()) && !credentialStoreUnavailable;
}

// The packaged app has no terminal: everything about the server child's life
// goes to server.log in the OS log dir (~/Library/Logs/Murage on macOS,
// Console.app-visible; %APPDATA%\Murage\logs on Windows), which is also
// why stdio is piped, not inherited — under a Finder/Explorer launch the
// parent's stdio leads nowhere and a failed boot is otherwise undiagnosable.
const LOG_DIR = app.getPath("logs");
const DESKTOP_CRASH_LOG = path.join(LOG_DIR, "desktop-crashes.log");
const DESKTOP_CRASH_LOG_MAX_BYTES = 512 * 1024;
let logStream = null;
// Past the single-instance lock, before the first line of this run.
if (rotateLogAtLaunch(path.join(LOG_DIR, "server.log"))) slog("earlier lines are in server.log.1");
let desktopShutdownStarted = false;
import {
  companionAdvertisedHostedUrl,
  configureCompanionStorage,
  companionEnabledAtRest,
  companionOriginTarget,
  companionPairing,
  companionRefreshTailscale,
  companionRemoteAccessAtRest,
  companionRemoteAccessOrigin,
  rememberCompanionRemoteAccess,
  reconcileCompanionHttps,
  BROWSER_LOOPBACK_TARGET,
  companionCloudDesktopAccess,
  companionShareAskAccess,
  companionRevoke,
  companionRemovalStatus,
  companionLanPairingAtRest,
  companionRunning,
  companionState,
  rememberCompanionEnabled,
  rememberCompanionKeepAwake,
  rememberCompanionLanPairing,
  setCompanionHostedUrl,
  setCompanionLifecycleListener,
  reconcileCompanionOrphans,
  startCompanion,
  stopCompanion,
} from "./companion.mjs";
import {
  disableServe,
  enableServe,
  serveState,
} from "./companion-remote-access.mjs";
import { companionShouldStayAwake, createWorkKeepAwake } from "./companion-keep-awake.mjs";
import { lanPairingView } from "./companion-lan-pairing.mjs";
import { LINUX_KEYRING_REQUIRED, secretSaveRefusedReason as saveRefusedReasonFor, secretWriteRefusal } from "./secret-storage-policy.mjs";
import { DESK_POST_TIMEOUT_MS, startDeskPresence } from "./desk-presence.mjs";
import { createServerLog, rotateLogAtLaunch } from "./log-rotate.mjs";

let companionPowerBlocker = null, phonesHoldAwake = false, workHoldsAwake = false;

/** The one power blocker: a paired phone or bots at work hold it, a quit always lets it go. The screen may go dark. */
function applyKeepAwake() {
  const shouldBlock = !desktopShutdownStarted && (phonesHoldAwake || workHoldsAwake);
  if (shouldBlock && companionPowerBlocker === null) {
    companionPowerBlocker = powerSaveBlocker.start("prevent-app-suspension");
  } else if (!shouldBlock && companionPowerBlocker !== null) {
    if (powerSaveBlocker.isStarted(companionPowerBlocker)) powerSaveBlocker.stop(companionPowerBlocker);
    companionPowerBlocker = null;
  }
}

function syncCompanionKeepAwake(state) {
  const failed=state?.error;
  if (desktopShutdownStarted || !companionRunning()) state = null;
  if (state || failed) backgroundLifecycle?.observePhones(state);
  let onBattery;
  if (state?.keepAwakeOnMains) {
    try { onBattery = powerMonitor.isOnBatteryPower(); } catch { /* unknown power lets the computer sleep */ }
  }
  phonesHoldAwake = companionShouldStayAwake(state, onBattery);
  applyKeepAwake();
}

const desktopMark = createDesktopTrace({ sink: (line) => slog(line) });

const workKeepAwake = createWorkKeepAwake({
  enabled: () => !desktopShutdownStarted && backgroundLifecycle?.status().awakeForWork === true,
  onBattery: () => powerMonitor.isOnBatteryPower(),
  // Electron tells mains from battery but not the level; the app's own window reads it.
  batteryLevel: () => mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.executeJavaScript("navigator.getBattery().then(battery=>battery.level)") : null,
  hold: held => { workHoldsAwake = held; applyKeepAwake(); },
  lowBattery: () => {
    if (!Notification.isSupported()) return;
    const words = updateRecoveryWords(app.getLocale?.());
    new Notification({ title: words.workAwakeLow, body: words.workAwakeLowBody }).show();
  },
});
// End of the work rule

function slog(line) {
  try {
    if (!logStream) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      logStream = createServerLog(path.join(LOG_DIR, "server.log"));
    }
    logStream.write(`[${new Date().toISOString()}] ${line}\n`);
  } catch {
    /* logging must never break startup */
  }
}

// The server stream is intentionally asynchronous, but a fatal main-process
// exception may terminate Electron before such a write is flushed. Crash
// metadata gets its own tiny synchronous file. The formatter admits only a
// fixed set of fields, so renderer URLs, page titles, exception messages and
// absolute paths never land on disk or in a public bug report.
function recordDesktopCrash(event) {
  let handle = null;
  try {
    const record = formatDesktopCrashRecord(event);
    if (!record) return;
    fs.mkdirSync(LOG_DIR, { recursive: true });

    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_APPEND |
      (process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW);
    let before = null;
    try {
      before = fs.lstatSync(DESKTOP_CRASH_LOG);
      if (!before.isFile() || before.nlink !== 1) return;
      handle = fs.openSync(DESKTOP_CRASH_LOG, flags);
    } catch (error) {
      if (error?.code !== "ENOENT") return;
      // O_EXCL makes first creation race-safe on Windows, where O_NOFOLLOW is
      // unavailable, as well as on POSIX.
      try {
        handle = fs.openSync(
          DESKTOP_CRASH_LOG,
          flags | fs.constants.O_CREAT | fs.constants.O_EXCL,
          0o600,
        );
      } catch {
        return;
      }
    }

    const stats = fs.fstatSync(handle);
    // A hard-linked or non-regular target is not an app-owned crash log.
    if (!stats.isFile() || stats.nlink !== 1) return;
    if (before && (before.dev !== stats.dev || before.ino !== stats.ino)) return;
    // A renderer crash loop must not grow a persistent log without bound.
    // The diagnostics export reads only a bounded tail, so dropping older
    // crash metadata here preserves the useful part of the record.
    if (stats.size >= DESKTOP_CRASH_LOG_MAX_BYTES) fs.ftruncateSync(handle, 0);
    if (process.platform !== "win32") fs.fchmodSync(handle, 0o600);
    fs.writeFileSync(handle, `[${new Date().toISOString()}] ${record}\n`, "utf8");
  } catch {
    /* crash diagnostics must never change app lifecycle */
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle);
      } catch {}
    }
  }
}

// uncaughtExceptionMonitor observes Node's fatal path without converting it
// into a handled exception. In particular, an unhandled rejection still
// follows Node's normal exit behaviour after its metadata is persisted.
// The last memory reading of each renderer, so a crash line can say whether the process was near its limits.
const rendererMemory = createRendererMemorySampler({
  listContents: () => webContents.getAllWebContents(),
  getMetrics: () => app.getAppMetrics(),
  freeMemoryMb: () => Math.round(os.freemem() / (1024 * 1024)),
});
setInterval(rendererMemory.sample, 30_000).unref?.();
// Crash lines for gone processes wait briefly for Crashpad's dump so they can
// name it. At startup, old dumps are pruned (newest 10, about 200 MB) and any
// dump from a crash that closed the whole app gets its own line.
const crashDumpDirectory = () => { try { return app.getPath("crashDumps"); } catch { return ""; } };
const claimedCrashDumps = new Set();
const crashDumpLinker = createCrashDumpLinker({ directory: crashDumpDirectory, write: recordDesktopCrash, claimed: claimedCrashDumps });
try {
  pruneCrashDumps(crashDumpDirectory());
  for (const name of crashDumpNamesInLog(readSafeLogTail(DESKTOP_CRASH_LOG)?.tail)) claimedCrashDumps.add(name);
  for (const name of unnamedCrashDumps(crashDumpDirectory(), claimedCrashDumps)) {
    claimedCrashDumps.add(name);
    recordDesktopCrash({ kind: "earlier-dump", dump: name });
  }
} catch { /* crash diagnostics must never change app lifecycle */ }
process.on("exit", () => crashDumpLinker.flush());
installDesktopCrashListeners({
  appTarget: app,
  processTarget: process,
  record: (event) => (event.kind === "main" ? recordDesktopCrash(event) : crashDumpLinker.record(event)),
  isShuttingDown: () => desktopShutdownStarted,
  mainWebContents: () => mainWindow?.webContents ?? null,
  memoryFor: (contents) => rendererMemory.last(contents),
});

// ── managed companion connection ───────────────────────────────────────
// Account onboarding provisions one remote Cloudflare Tunnel per desktop,
// then calls reconcileManagedCompanionEndpointProvision below. Only the
// endpoint is public state. The connector token stays in credentials.bin and
// is passed to cloudflared through a private token file by the lifecycle
// module — never through IPC, argv, the environment, or logs.
let managedCompanionConnector = null;
let companionAccountService = null;
const COMPANION_USAGE_REPORT_MS = 24 * 60 * 60_000;
let companionDesiredThisLaunch = false;
// H89: who else uses this computer's hosted address right now (a P18 folder shared with another computer).
const hostedAddressUsers = new Set();
let companionLaunchGeneration = 0;
let advertisementTransition = Promise.resolve();

/** The one serialized credential mutation hook. Account onboarding and every
 * other runtime credential writer share this state, so persisting a tunnel
 * token can never overwrite an API key saved at the same time (or vice
 * versa). */
export async function updateSecureCredentialDocument(derive, afterPersist, options) {
  assertDesktopStartupActive();
  if (app.isPackaged) ownedDesktopDataDir();
  if (!secureCredentialState) throw new Error("Secure credentials are not ready");
  try {
    return await trackedCredentialUpdate(secureCredentialState, credentialWrites, derive, afterPersist, options);
  } finally {
    secureCredentials = secureCredentialState.read();
  }
}

function publicManagedCompanionState() {
  const access = managedCompanionTunnelAccess(secureCredentials);
  const status = managedCompanionConnector?.getStatus();
  if (status) {
    const publicState = {
      status: status.status,
      configured: status.configured,
      ready: status.ready,
      // H184-A row K: the hosted address only while its connector is ready.
      url: status.ready && status.status === "ready" ? status.endpoint ?? null : null,
    };
    if (status.retryInMs) publicState.retryInMs = status.retryInMs;
    if (status.error) publicState.error = status.error;
    if (status.restartRequired) publicState.restartRequired = true;
    return publicState;
  }
  return access
    ? { status: "stopped", configured: true, ready: false, url: null }
    : { status: "unconfigured", configured: false, ready: false, url: null };
}

// ── remote browser access ──────────────────────────────────────────────
// One switch: `tailscale serve` in front of the browser door, and the door
// bound to loopback where serve connects. The two are one decision and were
// two, which is why the door came up on the tailnet address while serve
// forwarded to a loopback port nothing was listening on.
//
// The last observed serve arrangement, so the panel can render without paying
// for a subprocess on every poll. Refreshed by every toggle, by startup, and
// by the explicit re-check — never inferred from the remembered setting,
// because "what the user asked for" and "what Tailscale is doing" are exactly
// the two things that disagree when this is broken.
let remoteAccessObserved = null;

/** The public, secret-free shape the renderer renders.
 *
 * Three separate facts, deliberately not collapsed into one boolean:
 *   `on`      — serve is fronting the door AND the sidecar knows it, so the
 *               advertised link really is the portless HTTPS one.
 *   `desired` — what the user last asked for. Differs from `on` while a
 *               toggle is failing, which is when the difference matters.
 *   `problem` — the honest reason, when there is one. */
function publicRemoteAccessState() {
  const origin = companionRemoteAccessOrigin();
  const observed = remoteAccessObserved;
  const active = Boolean(observed?.on && origin && origin === `https://${observed.host}`);
  const listenerMismatch = Boolean(observed?.on && !active);
  return {
    on: active,
    desired: companionRemoteAccessAtRest(),
    url: active ? origin : null,
    available: observed ? observed.available !== false : null,
    reason: observed?.reason ?? (listenerMismatch ? "listener" : null),
    problem: observed?.message ?? (listenerMismatch ? "HTTPS is configured, but the browser door is not ready on its matching private listener." : null),
  };
}

/** Look at what Tailscale is actually doing, and remember it. */
async function refreshRemoteAccessObservation() {
  try {
    remoteAccessObserved = await serveState({ proxyTarget: BROWSER_LOOPBACK_TARGET });
    reconcileCompanionHttps(remoteAccessObserved, slog);
  } catch {
    remoteAccessObserved = {
      available: false,
      on: false,
      host: null,
      reason: "failed",
      message: "Tailscale could not be checked on this computer.",
    };
  }
  return remoteAccessObserved;
}

/** The launch options for the sidecar, honouring the remote-access decision.
 *
 * `null` when remote access is off or unavailable, which is the fallback path
 * and is a complete, working configuration: the door binds the tailnet
 * address and answers plain HTTP over WireGuard exactly as it does today. */
function remoteAccessLaunch() {
  const observed = remoteAccessObserved;
  if (!observed?.on || !observed.host) return null;
  return { origin: `https://${observed.host}` };
}

function decorateDesktopCompanionState(state) {
  syncCompanionKeepAwake(state);
  return {
    ...state,
    managedConnection: publicManagedCompanionState(),
    remoteAccess: publicRemoteAccessState(),
    // Pairing over the local network is plain HTTP and a choice (audit C6).
    lanPairing: lanPairingView({ setting: companionLanPairingAtRest(), deviceDoor: state?.deviceDoor, deviceCount: state?.devices?.length ?? 0 }),
  };
}

async function desktopCompanionState() {
  return decorateDesktopCompanionState(await companionState());
}

function companionLaunchOptions(hostedUrl = null) {
  return {
    companionToken,
    resourcesPath: process.resourcesPath,
    harnessPort: SERVER_PORT,
    hostedUrl,
    remoteAccess: remoteAccessLaunch(),
    // Encrypts the record that lets the next launch stop a sidecar this one
    // leaves behind after a crash (electron/companion-stale.mjs).
    sidecarSeal: safeStorageSeal(safeStorage),
    log: slog,
  };
}

function ensureManagedCompanionConnector() {
  if (managedCompanionConnector) return managedCompanionConnector;
  managedCompanionConnector = createManagedCompanionTunnel({
    binaryPath: resolveCloudflaredBinary({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
    }),
    guardianEntry: resolveManagedCompanionGuardian({ appPath: app.getAppPath() }),
    runtimeExecutable: process.execPath,
    runtimeRoot: restoredConnections?.tunnelRuntime ?? path.join(app.getPath("userData"), "managed-companion-tunnel"),
    onChange: (status) => {
      slog(`managed companion connection ${status.status}`);
      if (!companionDesiredThisLaunch) return;
      void reconcileCompanionAdvertisement(status.ready ? status.endpoint : null);
    },
    log: slog,
  });
  return managedCompanionConnector;
}

/** Publish a hosted address only after its connector has passed public health
 * verification. Updating the owned sidecar in place preserves the exact
 * private origin generation and cannot invalidate an open pairing window. */
function reconcileCompanionAdvertisement(
  endpoint,
  ownedGeneration = companionLaunchGeneration,
) {
  const work = advertisementTransition.then(async () => {
    // Checked again right before advertising: a sign-out (or an account this
    // control plane did not issue) that began while the connector came up wins.
    const normalizedEndpoint =
      endpoint && ensureCompanionAccountService().hostedAccessOwned() ? endpoint : null;
    if (
      ownedGeneration !== companionLaunchGeneration ||
      !companionDesiredThisLaunch ||
      !companionRunning() ||
      companionAdvertisedHostedUrl() === normalizedEndpoint
    ) {
      return desktopCompanionState();
    }
    const updated = await setCompanionHostedUrl(normalizedEndpoint);
    return { ...updated, managedConnection: publicManagedCompanionState() };
  });
  advertisementTransition = work.then(
    () => {},
    () => {},
  );
  return work;
}

async function startManagedCompanionConnection({ waitForVerification = true } = {}) {
  assertDesktopStartupActive();
  // Only this control plane's own account, with no sign-out pending, starts its connector.
  if (!ensureCompanionAccountService().hostedAccessOwned()) {
    return publicManagedCompanionState();
  }
  const access = managedCompanionTunnelAccess(secureCredentials);
  if (!access) return publicManagedCompanionState();
  const target = companionOriginTarget();
  if (!target) return publicManagedCompanionState();
  const operation = ensureManagedCompanionConnector().start({
    ...access,
    originTarget: target,
    issuer: companionAccountIssuer(secureCredentials),
  });
  if (!waitForVerification) {
    void operation.catch(() => {});
    return publicManagedCompanionState();
  }
  const status = await operation;
  await reconcileCompanionAdvertisement(status.ready ? status.endpoint : null);
  return publicManagedCompanionState();
}

async function startDesktopCompanion({ waitForHosted = true, remember = true, automatic = false } = {}) {
  assertDesktopStartupActive();
  const pending = Promise.withResolvers();
  companionStarts.add(pending.promise);
  try {
    companionDesiredThisLaunch = true;
    const generation = ++companionLaunchGeneration;
    // Before the fork, not after: the fork's environment is where the door
    // learns it is behind a proxy, and a sidecar started without that knowledge
    // advertises its own socket. Only when remote access is actually wanted —
    // the default costs no subprocess.
    await refreshRemoteAccessObservation();
    assertDesktopStartupActive();
    // An automatic start (launch retry or exit restart) gives way when the
    // person stopped or started the companion while it was getting ready.
    if (automatic && generation !== companionLaunchGeneration) {
      return { ...(await desktopCompanionState()), superseded: true };
    }
    // Direct LAN comes up first. The hosted endpoint is added in place only
    // after the guardian has verified the public route to this exact sidecar.
    const localState = await startCompanion(companionLaunchOptions());
    assertDesktopStartupActive();
    if (!localState.enabled || localState.error) {
      companionDesiredThisLaunch = false;
      return desktopCompanionState();
    }
    if (remember) rememberCompanionEnabled(true);
    // H89: phone access on makes this computer's tunnel before the connector looks for it, when there is none
    // (no restart).
    await companionAccountService?.restore().catch(() => {});
    // A Stop (or a newer start) while the tunnel was being made wins: this start does not start the connector.
    if (generation !== companionLaunchGeneration) return desktopCompanionState();
    await startManagedCompanionConnection({ waitForVerification: waitForHosted });
    return desktopCompanionState();
  } finally {
    companionStarts.delete(pending.promise);
    pending.resolve();
  }
}

/** Re-probe Tailscale for the panel. Starting the sidecar when it is off is
 * the honest reading of the request: the answer is a property of the sidecar,
 * and "off" is not an answer about Tailscale. The hosted route is not waited
 * on, because nothing here depends on it. */
async function refreshDesktopCompanionTailscale() {
  if (!companionRunning()) {
    const started = await startDesktopCompanion({ waitForHosted: false });
    if (!started.enabled || started.error) return started;
  }
  // The proxy in front is part of "is this reachable", and it is the half a
  // person is most likely to have just changed by hand.
  await refreshRemoteAccessObservation();
  return decorateDesktopCompanionState(await companionRefreshTailscale());
}

/** Turn remote browser access on or off. One action, both halves.
 *
 * ON, in order, and the order is the design:
 *   1. read `tailscale serve status` — a config that belongs to something
 *      else is refused here, before any write, and nothing is changed;
 *   2. `tailscale serve --bg --https=443 http://127.0.0.1:8813`, then read it
 *      back, because the exit code is not evidence and the host in the
 *      config is the name the certificate was issued for;
 *   3. only then restart the sidecar, with the door on loopback and the
 *      front's origin in its environment.
 *
 * A failure at 1 or 2 leaves the sidecar exactly as it was. That is the
 * honest downgrade: plain HTTP on the tailnet keeps working, the switch does
 * not stick, and the panel says why.
 *
 * OFF removes only an arrangement that is ours, then restarts the sidecar
 * back onto its ordinary tailnet bind.
 *
 * Idempotent: asking for the state it is already in re-reads Tailscale, does
 * not write, and does not restart. */
async function setDesktopCompanionRemoteAccess(enabled) {
  const wanted = Boolean(enabled);
  const observed = wanted
    ? await enableServe({ proxyTarget: BROWSER_LOOPBACK_TARGET })
    : await disableServe({ proxyTarget: BROWSER_LOOPBACK_TARGET });
  remoteAccessObserved = observed;

  if (wanted && !observed.on) {
    // Nothing was changed on this machine, so nothing is remembered either.
    // Remembering a wish that failed would restore a broken pair on the next
    // launch — serve config absent, door on loopback, unreachable.
    rememberCompanionRemoteAccess(false);
    slog(`remote browser access refused: ${observed.reason ?? "unknown"} — ${observed.message ?? ""}`);
    return desktopCompanionState();
  }
  rememberCompanionRemoteAccess(wanted);

  // The sidecar learns which side of this it is on through its environment,
  // so the change lands on a restart and only when it actually differs.
  const already = companionRemoteAccessOrigin();
  const target = wanted && observed.host ? `https://${observed.host}` : null;
  if (!companionRunning() || already === target) return desktopCompanionState();
  await stopCompanion();
  return startDesktopCompanion({ waitForHosted: false });
}

/** Turn pairing over the local network on or off. The sidecar reads its bind
 * once, at launch, so a change lands on a restart and only when the choice
 * actually moved. Remembered either way, which also ends the one-time note. */
async function setDesktopCompanionLanPairing(enabled) {
  const wanted = Boolean(enabled);
  const changed = companionLanPairingAtRest() !== wanted;
  rememberCompanionLanPairing(wanted);
  if (!companionRunning() || !changed) return desktopCompanionState();
  await stopCompanion();
  return startDesktopCompanion({ waitForHosted: false });
}

async function stopDesktopCompanion({ remember = true } = {}) {
  companionDesiredThisLaunch = false;
  companionLaunchGeneration += 1;
  if (remember) rememberCompanionEnabled(false);
  syncCompanionKeepAwake(false);
  await managedCompanionConnector?.stop();
  await stopCompanion();
  // H90: the person's Stop tells the control plane this computer's tunnel is idle when nothing else uses it.
  if (remember) void companionAccountService?.restore().catch(() => {});
  return desktopCompanionState();
}

/** H89 seam for every other user of this computer's hosted address (DESIGN-PROJREMOTE-1026: the computer that
 * holds a shared folder). While any user is registered the tunnel is made if there is none. */
export function setHostedAddressUse(user, inUse) {
  const had = hostedAddressUsers.has(user);
  if (inUse) hostedAddressUsers.add(user);
  else hostedAddressUsers.delete(user);
  // H90: the last user leaving is a demand change too (idle is reported when nothing else needs the address).
  if (inUse !== had) void companionAccountService?.restore().catch(() => {});
}

/** H90 (P18-H89-IDLE-CONTRACT-v4): the tunnel use report repeats at least daily while the app runs. */
function startCompanionUsageReports(service) {
  setInterval(() => void service.restore().catch(() => {}), COMPANION_USAGE_REPORT_MS).unref?.();
}

setCompanionLifecycleListener(({ expected, pid }) => {
  if (expected) return;
  slog(`owned companion exited unexpectedly pid=${pid ?? "unknown"}`);
  const wasEnabled = companionDesiredThisLaunch;
  companionDesiredThisLaunch = false;
  companionLaunchGeneration += 1;
  syncCompanionKeepAwake(false);
  // stop() invalidates the guardian's owner pipe synchronously, before the
  // sidecar module removes this generation's private socket.
  void managedCompanionConnector?.stop().catch(() => {});
  companionRestarter.onExit({ expected, wasEnabled });
});

const companionRestarter = createCompanionRestarter({
  start: () => startDesktopCompanion({ waitForHosted: false, remember: false, automatic: true }),
  shuttingDown: () => desktopShutdownStarted || desktopRecoveryMode,
  // The launch retry is keyed off the saved phone-on flag, so turning the
  // phone off during a wait cancels it.
  wanted: () => companionEnabledAtRest(),
  generation: () => companionLaunchGeneration,
  log: slog,
});

/** Narrow main-process hook for the account onboarding flow. Its return value
 * is explicitly secret-free and can be used to refresh the settings panel. */
export async function reconcileManagedCompanionEndpointProvision(provision) {
  await updateSecureCredentialDocument((credentials) =>
    withManagedCompanionTunnelAccess(credentials, provision),
  );
  if (companionDesiredThisLaunch) {
    await startManagedCompanionConnection({ waitForVerification: true });
  }
  return publicManagedCompanionState();
}

/** Called only after the control plane has revoked/deleted the endpoint. */
export async function clearManagedCompanionEndpointCredentials() {
  await updateSecureCredentialDocument((credentials) =>
    withoutManagedCompanionTunnelAccess(credentials),
  );
  await managedCompanionConnector?.stop();
  if (companionDesiredThisLaunch) await reconcileCompanionAdvertisement(null);
  return publicManagedCompanionState();
}

/** Account sign-out must stop advertising the hosted route before it asks
 * the control plane to revoke anything, but it must not erase the retry
 * credentials until that remote cleanup is durably scheduled. */
async function stopManagedCompanionEndpointLocally() {
  await managedCompanionConnector?.stop();
  if (companionDesiredThisLaunch) await reconcileCompanionAdvertisement(null);
  return publicManagedCompanionState();
}

async function activatePersistedManagedCompanionEndpoint() {
  if (companionDesiredThisLaunch) {
    return startManagedCompanionConnection({ waitForVerification: true });
  }
  return publicManagedCompanionState();
}

function installationDisplayName() {
  const hostname = [...os.hostname()]
    .filter((character) => character.codePointAt(0) >= 32 && character.codePointAt(0) !== 127)
    .join("")
    .trim();
  return hostname.slice(0, 80) || "This computer";
}

function ensureCompanionAccountService() {
  if (companionAccountService) return companionAccountService;
  const baseURL = resolveCompanionControlPlaneURL({
    isPackaged: app.isPackaged,
    environment: process.env,
  });
  let client = null;
  if (baseURL) {
    try {
      client = createControlPlaneClient({ baseURL });
    } catch {
      // An invalid explicit override disables hosted access. Direct LAN,
      // Bonjour, and Tailscale pairing remain completely independent.
    }
  }
  companionAccountService = createCompanionAccountService({
    client,
    // Only ever asked for the issuer sealed with a saved account token.
    clientFor: (origin) => createControlPlaneClient({ baseURL: origin }),
    readCredentials: () => secureCredentialState?.read() ?? secureCredentials,
    updateCredentials: updateSecureCredentialDocument,
    identity: {
      name: installationDisplayName(),
      platform:
        process.platform === "win32"
          ? "windows"
          : process.platform === "darwin"
            ? "darwin"
            : "linux",
      appVersion: app.getVersion().slice(0, 64),
    },
    newClientInstanceId: randomUUID,
    activatePersistedEndpoint: activatePersistedManagedCompanionEndpoint,
    stopManagedEndpoint: stopManagedCompanionEndpointLocally,
    managedConnectionState: publicManagedCompanionState,
    companionIsOn: () => companionDesiredThisLaunch,
    tunnelNeeded: () => companionEnabledAtRest() || companionDesiredThisLaunch || hostedAddressUsers.size > 0,
  });
  return companionAccountService;
}

// Everything the bug-report bundle needs. The config summary comes from the
// server's own booleans-only /api/config status (credentials are never
// echoed), and the log goes through the redactor in diagnostics.mjs — so the
// file is safe to paste into a public issue even if a future log line ever
// carried a secret.
async function gatherDiagnostics() {
  const channelSummary = await collectChannelDiagnostics(async channel => {
    if (!serverReady || !desktopSurfaceSecret) return null;
    const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/${channel}/status`, {
      headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret },
      signal: AbortSignal.timeout(3_000), redirect: "error",
    });
    return response.ok ? response.json() : null;
  });
  const serverStatus = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/config`, {
    // /api/config needs a proven caller (audit C5): this is the desktop's own read.
    headers: desktopSurfaceSecret ? { "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret } : {},
    signal: AbortSignal.timeout(3_000), redirect: "error",
  })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  // H71: the same "Extra protection on this computer" line the Diagnostics card shows (server/procs.ts extraProtection).
  const extraProtection = await readExtraProtection({ port: SERVER_PORT, surfaceSecret: desktopSurfaceSecret });
  const logPath = path.join(LOG_DIR, "server.log");
  const log = readSafeLogTail(logPath);
  const desktopLog = readSafeLogTail(DESKTOP_CRASH_LOG);
  return buildDiagnosticsReport({
    extraProtection,
    appInfo: {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      node: process.versions.node,
      packaged: app.isPackaged,
      uptimeSeconds: Math.round(process.uptime()),
    },
    configSummary: serverStatus ?? {},
    channelSummary,
    desktopLogTail: desktopLog?.tail ?? "",
    logTail: log?.tail ?? "",
    sentinelSummary: sentinelHost?.diagnosticsSummary() ?? null,
  });
}

// Set by startServerPackaged: true only when every failing candidate port was
// taken by another process — decides which error-page message renders.
let serverStartConflictOnly = false;
// LOWDISK-DESIGN rev3a DESIGN 5: a server child that met a full disk while starting ends with 74 (server/boot-writer-wait.ts LOW_DISK_START_EXIT) and
// the next fork opens read-only. If no fork comes up, ANY 74 in this launch (not only the last exit) names the full disk on the recovery page.
let serverStartLowDisk = false;
// Set by startServerPackaged: a child stayed alive and silent to the end of the limit. Another fork would repeat the same work from the start.
let serverStartSlow = false;
// Set by startServerPackaged: the last child's exit code as a code the startup page can print (SE08), null when no child exited with one.
let serverStartFailureCode = null;
// True while the machine is asleep: the server boot probe does not spend its budget meanwhile (electron/server-boot-probe.mjs isSuspended).
let bootSystemSuspended = false;
// Set when the server child stopped because the memory upgrade could not run
// (not enough disk space, a newer data format): the note it left, validated.
let memoryUpgradeBlocked = null;
// The wait while the memory upgrades. There is one window for the whole start: the start-up splash (startup-splash.mjs). It stays up through
// the upgrade, shows what the upgrade is doing (upgrade-screen.mjs turns the note into words and numbers), and goes on to open the app. A
// second window for the upgrade would be a second thing to wait on.
let upgradeScreen = null;
/** The system language for the wait window's words (a missing locale reads as English). */
function systemLanguage() { try { return app.getLocale(); } catch { return undefined; } }
let lastUpgradeView = "";
/** One look at the note (or, when it cannot be read, nothing): the reducer in upgrade-screen.mjs takes it in and the window shows what it selects. A
 * look that changes nothing is not sent again. A look with no note while no upgrade has been seen is ignored. */
function showMemoryUpgradeProgress(status, percent) {
  if (desktopShutdownStarted) return;
  if (status && status.state !== "upgrading") return;
  try {
    if (!status && !upgradeScreen) return;
    if (status && !startupSplash) {
      // an unpackaged run, or one opened at login, has no splash: the upgrade still needs somewhere to be seen
      startupSplash = createStartupSplash({ BrowserWindow, dark: nativeTheme.shouldUseDarkColors, icon: APP_ICON, language: systemLanguage(), onUserClose: requestOwnerQuit, workArea: (w) => screen.getDisplayMatching(w.getBounds()).workArea, mode: "update", grace: 0 });
    }
    upgradeScreen ??= createUpgradeScreen({ language: systemLanguage() });
    const view = upgradeScreen.update(status, percent, { copiedBytes: status && desktopDataDir ? copiedBytes(status, desktopDataDir) : null });
    if (!view || !startupSplash) return;
    const json = JSON.stringify(view);
    if (json !== lastUpgradeView) { lastUpgradeView = json; startupSplash.set(view); }
  } catch { /* a screen glitch never blocks the upgrade */ }
}
/** 1.0.22 q1022-startmem (MAIN-RULING 2026-11-25T18:04Z): the rescue copy made before listen when memory cannot be read shows its progress
 * in the start-up window (startup-splash.mjs bootStep turns the note's step into "Making a copy first (42%)"). A start with no splash
 * (unpackaged, or opened at login) gets one, as an upgrade does. Every other step is not shown. */
function showRescueCopyStep(step) {
  if (desktopShutdownStarted) return;
  try {
    startupSplash = showStartupBootStep(startupSplash, step, () => createStartupSplash({ BrowserWindow, dark: nativeTheme.shouldUseDarkColors, icon: APP_ICON, language: systemLanguage(), onUserClose: requestOwnerQuit, workArea: (w) => screen.getDisplayMatching(w.getBounds()).workArea, mode: "first", grace: 0 }));
  } catch { /* a screen glitch never blocks the start */ }
}
/** The upgrade is over. Keep its splash until the main window paints or
 * recovery creates a replacement. Closing the only window here can quit
 * Linux/Windows while the failed child is still being stopped. */
function closeMemoryUpgradeWindow(ready = false) {
  if (ready) return;
  upgradeScreen = null; lastUpgradeView = "";
  // showDesktopRecovery or the main window reveal owns the splash close.
}
let lastBootStepLine = "";
/** One look at the start-up note (server/boot-progress.ts) while the child boots: after the first 5 s the start screen names the inner step in
 * plain words (boot-step-words.mjs); no note clears it. A line that changes nothing is not sent again. It never touches the wait. */
function showBootStep(status, { sinceMs } = {}) {
  if (desktopShutdownStarted) return;
  try {
    // The copy owns the same line, even if the following step belongs to the same family.
    if (status?.step?.startsWith("database.memory-rescue-copy")) { lastBootStepLine = null; return; }
    const line = bootStepLine(status, { language: systemLanguage(), sinceMs: Math.max(sinceMs ?? 0, (process.uptime?.() ?? 0) * 1000) }) ?? "";
    if (line !== lastBootStepLine && startupSplash?.step(line)) lastBootStepLine = line;
  } catch { /* a screen glitch never blocks startup */ }
}

function syncBrowserConnection(proc) {
  try {
    postBrowserConnection(proc, browserHost?.url ? browserHost.descriptor() : null);
  } catch (error) {
    slog(`browser connection sync failed: ${error?.message ?? error}`);
  }
}

function receiveBrowserControlHold(rawMessage) {
  const message = rawMessage?.data ?? rawMessage;
  return applyBrowserControlHold(message, (botId) => {
    browserControlHolds.add(botId);
    browserSurface?.setHumanControl(botId, true);
  });
}

async function clearBrowserPartition(partition) {
  await clearBrowserPartitionSession(session.fromPartition(partition));
}
const desktopBrowserPartition = botId => restoredBrowserPartition(browserPartition(botId), restoredConnections);
const desktopBrowserProfilePartition = profileId => restoredBrowserPartition(browserProfilePartition(profileId), restoredConnections);

async function applyBrowserLifecycleCleanup(lifecycle) {
  if (lifecycle.type === "bot-deleted") {
    browserSurface?.close(lifecycle.botId);
    browserControlHolds.delete(lifecycle.botId);
    browserHost?.revokeCapabilitiesForBot(lifecycle.botId);
    await clearBrowserPartition(desktopBrowserPartition(lifecycle.botId));
  } else {
    browserSurface?.forgetProfile(lifecycle.partitionId);
    browserHost?.revokeCapabilitiesForProfile(lifecycle.partitionId);
    await clearBrowserPartition(desktopBrowserProfilePartition(lifecycle.partitionId));
  }
  return true;
}

const browserLifecycleCleanups = new Map();
const completedBrowserLifecycleCleanups = new Set();
const MAX_COMPLETED_BROWSER_CLEANUPS = 512;

function rememberBrowserLifecycleCleanup(requestId) {
  if (!requestId) return;
  completedBrowserLifecycleCleanups.delete(requestId);
  completedBrowserLifecycleCleanups.add(requestId);
  while (completedBrowserLifecycleCleanups.size > MAX_COMPLETED_BROWSER_CLEANUPS) {
    completedBrowserLifecycleCleanups.delete(completedBrowserLifecycleCleanups.values().next().value);
  }
}

/** Run one private cleanup request at most once and acknowledge only after
 * Chromium confirms its session data is gone. Duplicate retries join the
 * same promise; a retry whose success ACK was lost receives a cached ACK. */
function receiveBrowserLifecycleCleanup(proc, rawMessage) {
  if (desktopRecoveryMode || desktopShutdownStarted) return false;
  const message = rawMessage?.data ?? rawMessage;
  const lifecycle = decodeBrowserLifecycleMessage(message);
  if (!lifecycle) return false;
  const requestId = lifecycle.requestId;
  let cleanup = requestId ? browserLifecycleCleanups.get(requestId) : null;
  if (!cleanup) {
    cleanup = requestId && completedBrowserLifecycleCleanups.has(requestId)
      ? Promise.resolve(true)
      : applyBrowserLifecycleCleanup(lifecycle).then((result) => {
          rememberBrowserLifecycleCleanup(requestId);
          return result;
        });
    if (requestId) {
      browserLifecycleCleanups.set(requestId, cleanup);
      void cleanup.finally(() => {
        if (browserLifecycleCleanups.get(requestId) === cleanup) browserLifecycleCleanups.delete(requestId);
      }).catch(() => {});
    }
  }
  void cleanup.then(
    () => {
      if (requestId) proc.postMessage(browserLifecycleResult(requestId, true));
    },
    (error) => {
      slog(`browser lifecycle cleanup failed: ${error?.message ?? error}`);
      if (requestId) {
        try {
          proc.postMessage(browserLifecycleResult(requestId, false));
        } catch (postError) {
          slog(`browser lifecycle result send failed: ${postError?.message ?? postError}`);
        }
      }
    },
  ).catch((error) => {
    slog(`browser lifecycle result send failed: ${error?.message ?? error}`);
  });
  return true;
}

async function startServerOn(port) {
  assertDesktopStartupActive();
  if (!desktopDataOwner || !desktopDataDir) throw new Error("The packaged desktop does not own this installation");
  // Never fork onto a port another program holds: the child would only die
  // with EADDRINUSE. Counted as a foreign owner, as a health answer is.
  if (!await portAvailable(port)) {
    slog(`port ${port} is in use by another process; not starting the server there`);
    return { proc: null, reason: "foreign-owner" };
  }
  assertDesktopStartupActive();
  const entry = path.join(process.resourcesPath, "server", "index.js");
  const bootNonce = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");
  const saveRefused = await secretSaveRefusedReason();
  assertDesktopStartupActive();
  // The companion token reaches the harness over the private utility parent
  // port, never the environment, an argument or a file: an environment copy
  // stays readable at /proc/<pid>/environ on Linux and a file can be raced
  // (audit P1, S1b R8).
  const childEnv = managedComposioChildEnvironment(composioBrokerUrl(), secureCredentials, {
    // The shell's FLUX_API_KEY never reaches the child as a key: only the
    // store's does (workspaceCredentialEnv below), and the shell value is
    // offered as MURAGE_FLUX_AMBIENT_KEY, a choice, when the store is not managed.
    ...desktopFluxEnvironment(restoredHarnessEnvironment(process.env, restoredConnections), secureCredentials),
    // A packaged utility child must never fall back to a descriptor inherited
    // from the launching shell. It starts fail-closed until this exact main
    // process sends the private in-memory connection after spawn.
    MURAGE_DESKTOP_PARENT: "1",
    // Set by this launch only (an inherited value is overwritten): the Flux panel says why no key can be saved.
    MURAGE_SECRET_SAVE_REFUSED: saveRefused,
    ...launchSecretVia("MURAGE_COMPANION_TOKEN", "parent"),
    MURAGE_DATA_DIR: desktopDataDir,
    // Where the backup host keeps its schedule, receipt and first-run record,
    // so the harness derives the first run's backup step from them (Settings
    // L5) instead of taking it from a caller.
    ...(desktopDataDir ? { MURAGE_BACKUP_CONTROL_DIR: closedControlDirectory(desktopDataDir) } : {}),
    ...desktopDataOwner.utilityServerLeaseEnvironment(),
    // ui / skills / skills-library, all resolved out of Resources. Set here,
    // before the fork, because the child reads them at module load.
    ...harnessResourceEnvironment(process.resourcesPath),
    MURAGE_PORT: String(port),
    // A random value for this launch only, for this child only: the child echoes it in its health answers and the boot probe compares it (never logged).
    MURAGE_BOOT_NONCE: bootNonce,
    MURAGE_USER_DATA: app.getPath("userData"),
    MURAGE_CREDENTIAL_TUNNEL_ROOT: restoredConnections?.tunnelRuntime ?? path.join(app.getPath("userData"), "managed-companion-tunnel"),
    MURAGE_CREDENTIAL_BACKUP_ROOT: (() => {
      // An unavailable local backup root cannot produce SSH material. It must not prevent the app starting.
      if (!desktopDataDir) return "";
      try { return path.join(remoteControlDirectory({control:closedControlDirectory(desktopDataDir),userData:app.getPath("userData"),localAppData:process.platform === "win32" ? localAppDataDirectory() : null}), "remote"); }
      catch { return ""; }
    })(),
    // V8 compile cache, per app version; {} (no cache) on any failure.
    ...compileCacheEnvironment({ userData: () => app.getPath("userData"), appVersion: () => app.getVersion() }),
    // Shown to WhatsApp as the linked device label ("Murage Desktop <version>"). Not a secret.
    MURAGE_APP_VERSION: app.getVersion().slice(0, 64),
    // The app language when Settings follows the system: lines the server writes into Telegram, Slack,
    // Discord and WhatsApp read in it (server/channels/reply-text.ts). Not a secret.
    ...(systemLanguage() ? { MURAGE_SYSTEM_LANGUAGE: String(systemLanguage()).slice(0, 35) } : {}),
    // Connected apps run through Flux Router only. A key saved here in an
    // earlier version stays in the credential store, unused: the server is
    // only told that one exists, never given it.
    ...(secureCredentials.composioApiKey
      ? { MURAGE_CONNECTED_APPS_OWN_KEY_RETIRED: "1" }
      : {}),
    // "we could not read your keys" must not reach the UI as "you have none"
    MURAGE_CREDENTIAL_STORE: credentialStoreUnavailable ? "unavailable" : "ok",
    MURAGE_MAILBOX_STORAGE: credentialStoreUnavailable || await secretWriteRefusal({ safeStorage, env: {} }) ? "unavailable" : "ok",
    ...(credentialStoreUnavailable && credentialStoreCause ? { MURAGE_CREDENTIAL_STORE_CAUSE: credentialStoreCause } : {}),
    MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: modelProviderCommitToken,
    MURAGE_MCP_COMMIT_TOKEN: mcpCommitToken,
    // one env var per stored workspace secret (xai/box/voice/OpenCode Go);
    // the server prefers these over config.json, whose plaintext fields
    // the boot migration has deleted
    ...workspaceCredentialEnv(secureCredentials),
    // The phone-call key (BOT-CALLS-1020 3a): always set here, "{}" with no key, so only a desktop run offers phone calls.
    // The server reads and deletes it before any child is spawned (WORKSPACE_CREDENTIAL_ENV).
    MURAGE_PHONE_CALL_SECRETS: phoneSecretsEnv(secureCredentials),
  }, { fluxBrokerUrl: fluxComposioBrokerUrlValue(), legacyUntil: composioLegacyUntilValue() });
  Object.assign(childEnv, packagedGepaManifestEnvironment({ packaged: app.isPackaged, appPath: app.getAppPath() }));
  delete childEnv.MURAGE_BROWSER_CONNECTION;
  delete childEnv.MURAGE_COMPANION_TOKEN;
  // Every saved secret reaches the server over the parent port, after the fork, never as its environment (H110 F1).
  const workspaceSecrets = moveWorkspaceSecrets(childEnv, "parent");
  slog(`fork ${entry} port=${port}`);
  desktopMark("server.fork");
  // A note a killed launch left must not read as this launch's when the pid comes round again: this launch owns the folder, and nothing of ours is running on it.
  if (desktopDataDir) clearMemoryUpgradeStatus(desktopDataDir);
  let proc;
  try {
    proc = utilityProcess.fork(entry, [], withHideInherit({
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    }));
  } catch (error) {
    throw error;
  }
  sendLaunchSecretParent(proc, "MURAGE_COMPANION_TOKEN", companionToken);
  sendLaunchSecretParent(proc, WORKSPACE_SECRETS, workspaceSecrets);
  // Quit asks the harness to close first, so a run it ends says "Murage
  // closed while this was running" on Windows too (G12).
  const lifecycle = trackOwnedServerChild(proc, { gracefulClose: true });
  lifecycle.writing = "startup";
  proc.stdout?.on("data", (d) => slog(`[out] ${String(d).trimEnd()}`));
  proc.stderr?.on("data", (d) => slog(`[err] ${String(d).trimEnd()}`));
  proc.on("message", (message) => {
    try {
      if (message?.type === "murage:backup-writing") {
        if (message.active) lifecycle.writing = "your backup";
        else if (lifecycle.writing === "your backup") lifecycle.writing = null;
        return;
      }
      if (receiveComposioChildMessage(proc, message)) return;
      if (message?.type === "murage:sentinel-io-ready") { sentinelIoServer = proc; sentinelHost?.replayIo(); return; }
      // Windows computer use (DESIGN 1022-cua-windows D10 a, D16, D20): the harness is listening, or reports a stuck
      // or failed driver generation. The runtime decides; -ready also re-sends the desktop state.
      // MAC LAUNCH PROMPT: the engine called its first computer-use tool; ask macOS once if a permission is missing.
      if (onServerCuaMessage(message, proc === serverProc)) return;
      if (routeHarnessMessage(message, { isCurrent: proc === serverProc, wire: hostDesktopWire, deliver: (routed) => onCuaHarnessMessage(routed, proc) })) return;
      if (message?.type === "murage:sentinel-io-ack") { if (sentinelIoServer === proc) sentinelHost?.acceptIo(message.event); return; }
      if (message?.type === "startup-stage") {
        const stage = String(message.stage);
        // the upgrade is over: its window goes on with the start's own milestones, and says the app is opening once the server listens
        if (upgradeScreen && startupSplash?.upgrading) { const view = upgradeScreen.stage(stage); if (view) { lastUpgradeView = JSON.stringify(view); startupSplash.set(view); } }
        if (startupSplash?.stage(stage)) lastBootStepLine = "";
        return;
      }
      if (receiveDesktopSurfaceSecret(message)) return;
      if (receiveBrowserControlHold(message)) return;
      if (receiveBrowserLifecycleCleanup(proc, message)) return;
      // The server asks for the WhatsApp auth key the first time the owner links, and on every bridge spawn. The key
      // lives in the encrypted credential document and goes back over this private port only (never logged).
      if (isWhatsAppAuthKeyRequest(message)) {
        void answerWhatsAppAuthKeyRequest({
          credentialStoreUnavailable: () => credentialStoreUnavailable,
          readCredentials: () => secureCredentialState?.read() ?? secureCredentials,
          updateCredentials: updateSecureCredentialDocument,
          reply: (reply) => proc.postMessage(reply),
        });
        return;
      }
      // FluxRouter revoked the connected-apps broker token (a re-keyed or
      // blocked Flux key). Re-mint now rather than at the next timer tick, so
      // connected apps come back within one request instead of ten minutes.
      // The model gateway saw a refused plan token: refresh it now (one
      // refresher, here; the server never holds a refresh token).
      if (message?.type === "murage:model-signin-refresh") {
        void modelSignIn.refresh(message.provider, { reactive: true });
        return;
      }
      // Every bot moved to Grok's own program: the earlier Grok plan sign-in leaves this computer. A failed write is asked for again.
      if (message?.type === "murage:model-signin-remove" && message.provider === "supergrok") {
        void modelSignIn.signOut("supergrok").catch(() => slog("the earlier Grok plan sign-in could not be removed yet"));
        return;
      }
      // A server of the owner's own was removed or edited: drop its encrypted
      // secrets too, so they cannot come back for whatever is later added under
      // the same name. A failed drop is logged with the name only (L-f).
      if (message?.type === "murage:mcp-secrets-stale") {
        void mcpServers.handleSecretsStale(message);
        return;
      }
      // A server was renamed and nothing else changed: its encrypted secrets move to the new name.
      if (message?.type === "murage:mcp-secrets-renamed") {
        void mcpServers.handleSecretsRenamed(message);
        return;
      }
      // Bot email (2.3, 2.4): the server minted, rotated or revoked an email key; the whole sanitized doc replaces the stored copy.
      if (isEmailSecretsSave(message)) {
        // EMAIL-ACCOUNT-CHANGE r3: the server uses a new key only after this ack, so a crash can never bring back a key that was not saved.
        // A failed write sends none; the server pushes the doc again.
        // r4 section 1: the ack is built from a read-back of credentials.bin (decrypted, key ids listed); a failed read-back sends none
        const ack = () => ackFromDisk({ readFile: () => fs.readFileSync(CREDENTIALS_FILE), decrypt: (buffer) => safeStorage.decryptStringAsync(buffer) }, message)
          .then((saved) => { try { serverProc?.postMessage(saved); } catch { /* the server is restarting; its next push is answered */ } });
        if (!credentialStoreUnavailable) {
          void updateSecureCredentialDocument((current) => withEmailSecrets(current, message.doc), undefined, { skipUnchanged: true })
            .then(ack)
            .catch(() => slog("bot email keys not saved"));
        }
        // r4 section 1: with no readable key store the shell sends NO ack and saves nothing; the server keeps bot email off
        return;
      }
      // A link server answered 401 to its access token: refresh it here (the
      // one refresher; the harness never holds a refresh token). Names the
      // server only.
      if (message?.type === "murage:mcp-token-rejected") {
        void mcpServers.handleTokenRejected(message.name);
        return;
      }
      if (message?.type === "murage:flux-composio-token-rejected") {
        if (fluxComposioLifecycleEnabled()) {
          void composioTokenRejections.onRejected({
            tokenFingerprint: typeof message.tokenFingerprint === "string" ? message.tokenFingerprint : undefined,
            code: typeof message.code === "string" ? message.code : undefined,
          }).catch(() => {});
        }
        return;
      }
    } catch (error) {
      slog(`browser private sync rejected: ${error?.message ?? error}`);
    }
  });
  proc.once("spawn", () => {
    slog(`spawned pid=${proc.pid}`);
    backupToolSettleUntil = Date.now() + 20000;
    syncBrowserConnection(proc);
    // Plan sign-ins (ChatGPT, Grok) reach the server over this private port
    // only. The server keeps them in memory; nothing is written there.
    modelSignInTarget = proc;
    try { modelSignIn.resume(); } catch (error) { slog(`plan sign-in resume failed: ${error?.message ?? error}`); }
  });
  let exited = false, exitCode = null;
  proc.once("exit", (code) => {
    cancelComposioChild(proc);
    exited = true;
    exitCode = code;
    // The secret belonged to THAT child. A replacement mints its own, and
    // holding a dead one would let the renderer keep presenting a proof the
    // new harness has never heard of.
    desktopSurfaceSecret = "";
    // Capabilities belong to turns in this exact server child. A crash or
    // restart invalidates them before any replacement child receives the
    // browser descriptor.
    browserHost?.clearCapabilities();
    slog(`exited code=${code}${exitCodeNote(code)}`);
  });
  // wait for the port to answer (fresh machine: first boot writes data dirs).
  // Identity check is by the launch nonce: a dev harness server has the same API shape,
  // so only the child we actually forked (echoing the nonce + static serving)
  // counts as ours.
  // The budget is wall-clock, not a fixed poll count: a healthy boot can take
  // well past 20s on cold machines or when pre-listen network calls stall
  // (issue #506), and reaping an about-to-listen child reads to the user as
  // "something else is using its ports" even though nothing was on them.
  // The probe itself is deadline-bounded (a hung health endpoint cannot wedge
  // us here forever) and reports WHY it gave up, so the error page can tell
  // port conflict apart from slow startup.
  let identity;
  const slowNote = setTimeout(() => slog(`child on port ${port} has not answered /api/health after ${SERVER_BOOT_TIMEOUT_MS / 1000}s; still waiting`), SERVER_BOOT_TIMEOUT_MS);
  const upgradeWatch = desktopDataDir
    ? watchMemoryUpgrade({ dataDir: desktopDataDir, pid: () => proc.pid, onReading: showMemoryUpgradeProgress })
    : null;
  // every step before listen writes its own note (server/boot-progress.ts): while it is this child's and moving, the 5-minute limit waits;
  // after 5 s the start screen names the step it is in (showBootStep)
  const bootWatch = desktopDataDir ? watchBootProgress({ dataDir: desktopDataDir, pid: () => proc.pid, onReading: (status, at) => showBootStep(status, at), onStatus: status => showRescueCopyStep(status.step) }) : null;
  try {
    identity = await Promise.race([pollServerIdentity({
    extendWhile: () => upgradeWatch?.active() ?? false,
    onUpgrading: (body) => upgradeWatch?.feed(body),
    isSuspended: () => bootSystemSuspended,
    progressFresh: () => upgradeWatch?.fresh() ?? false,
    liveWithoutLimit: () => (upgradeWatch?.fresh() ?? false) && isOneTimeIndexNote(upgradeWatch?.status()),
    bootProgressFresh: () => bootWatch?.fresh() ?? false,
    port,
    // The launch nonce, not the pid: the pid is public, so a foreign listener could echo it.
    nonce: () => bootNonce,
    bootTimeoutMs: SERVER_BOOT_SLOW_LIMIT_MS,
    isExited: () => exited || lifecycle.failed || desktopShutdownStarted,
    }), lifecycle.exit.then(() => ({ outcome: "exited" }))]).finally(() => { clearTimeout(slowNote); bootWatch?.stop(); });
    // The note must be read before the watcher stops: a child that ended on a
    // blocked upgrade has already written why.
    const finalNote = desktopDataDir ? readMemoryUpgradeStatus(desktopDataDir, { pid: proc.pid }) : null;
    upgradeWatch?.stop();
    closeMemoryUpgradeWindow(identity.outcome === "ready" && !lifecycle.exited && !desktopShutdownStarted);
    if (identity.outcome === "ready" && !lifecycle.exited && !desktopShutdownStarted) {
      if (lifecycle.writing === "startup") lifecycle.writing = null;
      return { proc, lifecycle, bootNonce, launch: launchIdOf(bootNonce) };
    }
    // The 30-minute cap ran out with the upgrade still running: another port or
    // another try would start the same upgrade from the beginning again.
    const upgradeSeen = finalNote?.state === "upgrading";
    if (identity.outcome === "timeout" && upgradeSeen) {
      memoryUpgradeBlocked = { state: "blocked", code: upgradeTimeoutCode(finalNote) };
      slog(`child on port ${port} stopped: memory upgrade still running at the start-up limit`);
      await lifecycle.stop({ graceful: desktopShutdownStarted });
      if (desktopDataDir) clearMemoryUpgradeStatus(desktopDataDir);
      assertDesktopStartupActive();
      return { proc: null, reason: "memory-blocked", ...(exitCode === null ? {} : { exitCode }) };
    }
    if (identity.outcome === "exited" && finalNote?.state === "blocked") {
      memoryUpgradeBlocked = finalNote;
      slog(`child on port ${port} stopped: memory upgrade blocked (${finalNote.code})`);
      await lifecycle.stop({ graceful: desktopShutdownStarted });
      if (desktopDataDir) clearMemoryUpgradeStatus(desktopDataDir);
      assertDesktopStartupActive();
      return { proc: null, reason: "memory-blocked", ...(exitCode === null ? {} : { exitCode }) };
    }
  } catch (error) {
    upgradeWatch?.stop();
    closeMemoryUpgradeWindow();
    // A harness that never came up has no work to close.
    await lifecycle.stop({ graceful: desktopShutdownStarted });
    if (desktopDataDir) clearMemoryUpgradeStatus(desktopDataDir);
    throw error;
  }
  if (identity.outcome === "exited") {
    slog(`child on port ${port} exited before answering /api/health`);
  } else {
    slog(
      identity.outcome === "foreign-owner"
        ? `port ${port} answered health checks from another process`
        : `child on port ${port} did not answer /api/health within ${SERVER_BOOT_SLOW_LIMIT_MS / 1000}s`,
    );
  }
  await lifecycle.stop({ graceful: desktopShutdownStarted });
  // The child is gone: a note it left must not outlive it (see clearMemoryUpgradeStatus).
  if (desktopDataDir) clearMemoryUpgradeStatus(desktopDataDir);
  assertDesktopStartupActive();
  return { proc: null, reason: identity.outcome, ...(exitCode === null ? {} : { exitCode }) };
}

async function startServerPackaged() {
  // two passes: a quit-and-reopen relaunch can race the dying instance's
  // server during teardown — one settle-and-retry covers it
  let everyPortForeignOwned = true;
  memoryUpgradeBlocked = null;
  serverStartSlow = false;
  serverStartLowDisk = false;
  serverStartFailureCode = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const port of [8799, 18799, 28799]) {
      assertDesktopStartupActive();
      if (attempt || port !== 8799) {
        startupSplash?.restart();
        lastBootStepLine = "";
      }
      const started = await startServerOn(port);
      if (started.proc) {
        serverProc = started.proc;
        // the computer-use harness port on every platform (DESIGN CUARETIRE-1026 (b)); the desktop-lock wire is win32
        setCuaHarnessPort(started.proc);
        started.proc.once?.("exit", () => onCuaHarnessExit(started.proc));
        if (process.platform === "win32") {
          hostDesktopWire?.dispose();
          hostDesktopWire = hostDesktopLock ? wireHostDesktop({ lock: hostDesktopLock, port: started.proc }) : null;
        }
        SERVER_PORT = port;
        serverLaunchId = started.launch ?? "";
        serverBootNonce = started.bootNonce ?? "";
        superviseServerChild(started.proc, started.lifecycle);
        attentionWiring?.serverChanged(); // a new server run: tokens minted against the old one die
        attentionMain?.serverChanged();
        attentionSurfaces?.invalidateAll();
        // The owner's own MCP servers: hand the new harness every saved doc
        // (each naming its origin), then refresh what expired while closed.
        void mcpServers.resume().catch((error) => slog(`mcp server secrets resume failed: ${error?.message ?? error}`));
        serverStartFailureCode = null; // an earlier port's exit is not this launch's failure
        return true;
      }
      if (started.exitCode === 74) serverStartLowDisk = true;
      if (Number.isInteger(started.exitCode)) serverStartFailureCode = `SERVER_EXIT_${started.exitCode < 0 ? `N${-started.exitCode}` : started.exitCode}`;
      // A child that exited or timed out is not evidence of a port conflict —
      // only "another process answered health checks" is.
      if (started.reason !== "foreign-owner") everyPortForeignOwned = false;
      // Another port or another try would only repeat the same refusal.
      if (started.reason === "memory-blocked") { serverStartConflictOnly = false; return false; }
      // A live child that took the whole limit is slow work, not a busy port: the same work on another port would take as long.
      if (started.reason === "timeout") { serverStartSlow = true; serverStartConflictOnly = false; return false; }
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  serverStartConflictOnly = everyPortForeignOwned;
  return false;
}

function syncManagedComposioCredentials() {
  if (!serverProc) return;
  try {
    const legacyUntil = composioLegacyUntilValue();
    const fluxBrokerUrl = fluxComposioBrokerUrlValue();
    serverProc.postMessage({
      type: "murage:managed-composio",
      admission: composioAuthority?.inspect(),
      // The Murage Worker broker, until its cut-off.
      access: managedComposioAccess(composioBrokerUrl(), secureCredentials, { legacyUntil }),
      // The FluxRouter broker. The URL travels even without a token, so the
      // harness can tell "this build has FluxRouter connected apps but no
      // token yet" from "this build has none".
      fluxBrokerUrl,
      fluxAccess: fluxComposioAccess(fluxBrokerUrl, secureCredentials),
      // Set only by a successful mint from the stored key, never by the renderer.
      fluxOwner: secureCredentials.fluxComposioBrokerTokenKeyFingerprint ?? null,
      legacyUntil,
      legacyClaim: publicComposioLegacyClaim(secureCredentials),
      accountKind: secureCredentials.fluxComposioAccountKind ?? null,
      tokenError: secureCredentials.fluxComposioTokenError ?? null,
    });
  } catch (error) {
    slog(`connected-apps credential sync failed: ${error?.message ?? error}`);
  }
}

// ── connected-apps credential lifecycle ────────────────────────────────
// Minting the FluxRouter broker token and moving a Worker-registered install
// onto a FluxRouter account are network work. `updateSecureCredentialDocument`
// serializes every credential write, so running that network INSIDE it would
// block a concurrent "save my Flux key" for tens of seconds. Instead each pass
// reads a snapshot, does its network outside the lock, and writes under the
// lock only if the credentials it derived from are unchanged
// (`applyComposioCredentialResult`). A stale result is discarded and the next
// tick recomputes it.
// How long after a pass the next one runs is `lifecycleDelay`'s call (a failed
// mint retries in seconds, backing off; the ordinary timer is ten minutes).
const composioProducers = createDesktopComposioProducers(connectedAppsAuthority);
const composioScheduler = createLifecycleScheduler({
  net,
  powerMonitor,
  run: options => options.force ? composioProducers.scheduledForce(options) : runComposioLifecycle(options),
  dispatchers: {
    online: options => runComposioLifecycle({ ...options, trigger: "online" }),
    resume: options => runComposioLifecycle({ ...options, trigger: "resume" }),
  },
  isShuttingDown: () => desktopShutdownStarted,
});

function composioLifecycleOptions() {
  return {
    fetchImpl: globalThis.fetch,
    log: slog,
    timeoutSignal: (milliseconds) => AbortSignal.any([
      managedComposioShutdown.signal,
      AbortSignal.timeout(milliseconds),
    ]),
  };
}

const composioChildPorts = new Map();
function receiveComposioChildMessage(proc, message) {
  if (!String(message?.type).startsWith("murage:connected-apps-admission-")) return false;
  let port = composioChildPorts.get(proc);
  if (!port) {
    port = createComposioAdmissionHost({ authority: connectedAppsAuthority, send: message => proc.postMessage(message),
      isCurrent: () => !desktopShutdownStarted && (serverProc === null || serverProc === proc) });
    composioChildPorts.set(proc, port);
  }
  return port.receive(message);
}
function composioChildTransport(url, init) {
  const port = serverProc ? composioChildPorts.get(serverProc) : [...composioChildPorts.values()].at(-1);
  if (!port) throw new Error("admission_port_unavailable");
  return port.transport(url, init);
}
function cancelComposioChild(proc) { composioChildPorts.get(proc)?.dispose(); composioChildPorts.delete(proc); }

let composioAuthority;
function connectedAppsAuthority() {
  if (composioAuthority) return composioAuthority;
  const readProtectedComposioDocument = async () => {
    const result = await readSecureCredentials({ exists: () => fs.existsSync(CREDENTIALS_FILE),
      isAvailable: () => safeStorage.isAsyncEncryptionAvailable(), readFile: () => fs.readFileSync(CREDENTIALS_FILE),
      decrypt: buffer => safeStorage.decryptStringAsync(buffer), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), delays: [] });
    if (result.status === "unavailable") throw new Error("credential_recovery_failed");
    return result.credentials;
  };
  const saveProtectedCleanup = async (entries, delta) => {
      const committed = await updateSecureCredentialDocument(async () => { const current = await readProtectedComposioDocument(); return { ...current, composioPendingRevocations: JSON.stringify(applyComposioCustodyDelta(current.composioPendingRevocations, entries, delta)) }; }, undefined, MANAGED_COMPOSIO_UPDATE_OPTIONS);
      return readComposioCustody(committed.composioPendingRevocations);
    };
  composioAuthority = createComposioLifecycle({
    getConfiguration: () => ({ fluxBrokerUrl: fluxComposioBrokerUrlValue(), legacyBrokerUrl: composioBrokerUrl(),
      label: desktopDataDir ? mintLabel(desktopDataDir) : undefined, timeoutSignal: composioLifecycleOptions().timeoutSignal }),
    getCredentials: () => secureCredentials,
    requireDurableCustody: true,
    readDurableCredentials: readProtectedComposioDocument,
    onAutomaticReplacement: event => composioTokenRejections.noteReplacement(event.tokenFingerprint, event.at),
    trackRequest: work => { credentialWrites.add(work); void work.finally(() => credentialWrites.delete(work)).catch(() => {}); },
    saveCredentials: async (next, snapshot) => {
      let saved = false;
      await updateSecureCredentialDocument(async () => {
        const current = await readProtectedComposioDocument();
        const result = applyComposioCredentialResult(current, snapshot, next);
        saved = result.applied;
        return result.credentials;
      }, undefined, MANAGED_COMPOSIO_UPDATE_OPTIONS);
      return saved;
    },
    store: createComposioAdmissionStore(desktopDataDir ?? app.getPath("userData")),
    lifecycleTransport: globalThis.fetch,
    transport: (url, init) => composioChildTransport(url, init),
    isOnline: () => net.isOnline(), isShuttingDown: () => desktopShutdownStarted, log: slog,
    pendingRevocationsVersion: () => secureCredentials.composioPendingRevocations,
    getPendingRevocations: () => {
      return readComposioCustody(secureCredentials.composioPendingRevocations);
    },
    savePendingCredentialWrite: saveProtectedCleanup,
    savePendingRevocations: saveProtectedCleanup,
  });
  composioAuthority.subscribe(() => syncManagedComposioCredentials());
  return composioAuthority;
}

async function runComposioLifecyclePass({ claim = false, force = false, rejectedTokenFingerprint, trigger } = {}) {
  if (!fluxComposioLifecycleEnabled() || !secureCredentialState) return { ...publicComposioLegacyClaim(secureCredentials), outcome: "deferred", reason: "unavailable", attempted: false };
  const result = await (trigger === "startup" ? composioProducers.startup()
    : trigger === "credentials" ? composioProducers.credentialChange()
    : trigger === "online" ? composioProducers.online({ force, rejectedTokenFingerprint })
    : trigger === "resume" ? composioProducers.resume({ force, rejectedTokenFingerprint })
    : claim ? composioProducers.claim()
    : force ? rejectedTokenFingerprint ? composioProducers.rejected(rejectedTokenFingerprint) : composioProducers.reconnect()
    : composioProducers.scheduled());
  composioScheduler.afterPass();
  syncManagedComposioCredentials();
  return { ...publicComposioLegacyClaim(secureCredentials), ...result, credentials: undefined };
}

/** One pass at a time. The authority owns the queue and re-admits each leg. */
const runComposioLifecycle = options => runComposioLifecyclePass(options ?? { trigger: "startup" });

/** The retry clock. Pending claims and confirmations used to wait for the next
 * boot; now they retry while the app is open, backing off after a 429. */
function startComposioLifecycleTimer() {
  if (!fluxComposioLifecycleEnabled()) return;
  // Idempotent: one five-second tick and one wake listener for the app's life.
  composioScheduler.start();
}

// A rejected broker token. One automatic re-mint for a token that is the one
// held now (mint first, then end the old one); an eviction, or a rejection right
// after our own re-mint, means another device took over: said once in the panel
// with a Reconnect button, never a retry loop (composio-lifecycle-policy.mjs).
const composioTokenRejections = createTokenRejectionHandler({
  getCredentials: () => secureCredentials,
  markTakenOver: async () => {
    await updateSecureCredentialDocument(
      (current) => ({ ...current, fluxComposioTokenError: TOKEN_TAKEN_OVER }),
      undefined,
      MANAGED_COMPOSIO_UPDATE_OPTIONS,
    );
    syncManagedComposioCredentials();
  },
  remint: (rejectedTokenFingerprint) => runComposioLifecycle({ force: true, rejectedTokenFingerprint }),
});

// The page is built at failure time (not import time): the message depends on
// how the boot failed, and the log path comes from LOG_DIR so Windows and
// Linux users see their real location instead of a macOS guess. The link
// opens the log through the window's setWindowOpenHandler, which routes to
// the platform handler.
function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

// The exact data: URL buildErrorPage last made: the one page besides the app's own origin the log link is trusted from.
let lastErrorPageUrl = null;
function buildErrorPage({ allPortsOccupied }) {
  const serverLogPath = path.join(LOG_DIR, "server.log");
  const reason = allPortsOccupied
    ? "Another program is using every port Murage can use (8799, 18799 and 28799). It is most likely a second copy of Murage. Quit that program, then quit and reopen Murage."
    : "Murage's background server didn't start in time. This is usually a slow start, not a problem with your data. Quit and reopen Murage.";
  // The log link is the private OPEN_LOG_URL (a file: address is never offered from a data: page); the open handler maps it to server.log.
  lastErrorPageUrl =
    "data:text/html;charset=utf-8," +
    encodeURIComponent(
      `<body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;background:#070707;color:#fcfcfc;font:15px -apple-system,system-ui"><div style="text-align:center;max-width:360px"><div style="font-size:40px">🔥</div><h2 style="font-weight:600;margin:12px 0 6px">Couldn't start the bot server</h2><p style="color:#fcfcfc99;line-height:1.5">${escapeHtml(reason)} If it keeps happening, check <a target="_blank" rel="noopener" href="${OPEN_LOG_URL}" style="color:#fcfcfc">${escapeHtml(serverLogPath)}</a>.</p></div></body>`,
    );
  return lastErrorPageUrl;
}

// How long one packaged-server child gets to answer /api/health before the
// parent reaps it and tries the next port. Wall-clock, deliberately generous:
// first boots write data dirs and pre-listen network calls (managed composio,
// workspace credentials) can stall a healthy child far past 20s on some
// machines, which used to surface as the misleading "ports are busy" page.
const SERVER_BOOT_TIMEOUT_MS = 60_000;
// The limit itself: a child still silent then is stopped once and the recovery page opens. No second fork: it would start the same work over.
const SERVER_BOOT_SLOW_LIMIT_MS = 5 * 60_000;

let cuaReady = Promise.resolve({ mode: "unavailable", reason: "not-started" });
const androidDevice = createAndroidDeviceController({ resourcesPath: process.resourcesPath, ownershipFile: path.join(app.getPath("userData"), "adb-daemon-owned.json") });
const displayMediaGuard = createDisplayMediaGuard();
let displayMediaRequestCount = 0;

function rendererOrigin() {
  return new URL(app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : DEV_URL).origin;
}

function respondToDisplayMediaRequest(callback, response) {
  const error = invokeDisplayMediaCallback(callback, response);
  // An empty response intentionally rejects the renderer request, and Electron
  // can surface that rejection by throwing from the callback. A selected
  // source should never fail delivery, so keep that path visible in logs.
  if (error && response.video) {
    console.error("[screen-preview] failed to deliver selected source:", error);
  }
}

function notifyDesktopViewer(open) {
  if (!desktopViewerOwner?.isDestroyed()) {
    desktopViewerOwner.send("desktop-viewer:state", {
      open,
      contextId: desktopViewerContextId,
    });
  }
}

function desktopViewerErrorPage(message, retryUrl) {
  const escape = (value) =>
    String(value)
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  return (
    "data:text/html;charset=utf-8," +
    encodeURIComponent(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Desktop unavailable</title><style>${windowStyles()}</style>
      <body class="window"><main class="center">
        ${windowMark("warn", '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-5 0h10"/>')}
        <h1>Couldn't open the live desktop</h1><p>${escape(message)}</p>
        <div class="actions"><a href="${escape(retryUrl)}" target="_blank" rel="noreferrer" class="primary">Open in browser<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6m0-6L10 14m0-9H5q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-5"/></svg></a></div>
      </main></body>`)
  );
}

function openDesktopViewer(owner, rawUrl, rawTitle, contextId) {
  if (!owner || owner.isDestroyed()) throw new Error("The Murage window is unavailable");
  const url = desktopViewerUrl(rawUrl);
  const titleCandidate = Object.prototype.toString.call(rawTitle) === "[object String]" ? rawTitle.trim() : "";
  const title = titleCandidate ? titleCandidate.slice(0, 80) : "Live desktop";

  const nextContextId =
    Object.prototype.toString.call(contextId) === "[object String]" ? contextId.slice(0, 120) : null;

  // Desktop URLs contain rotating access tokens. A newly minted URL replaces
  // the old viewer instead of being retained anywhere after its window closes.
  // Clear the ref first so the stale window's close handler no-ops; on a bot
  // change, tell the previous bot to release (same-bot reopen stays quiet).
  if (desktopViewerWindow && !desktopViewerWindow.isDestroyed()) {
    const previous = desktopViewerWindow;
    const previousOwner = desktopViewerOwner;
    const previousContextId = desktopViewerContextId;
    desktopViewerWindow = null;
    previous.close();
    if (previousContextId !== nextContextId && previousOwner && !previousOwner.isDestroyed()) {
      previousOwner.send("desktop-viewer:state", { open: false, contextId: previousContextId });
    }
  }
  desktopViewerOwner = owner.webContents;
  desktopViewerContextId = nextContextId;

  const viewer = new BrowserWindow({
    width: 1220,
    height: 820,
    minWidth: 760,
    minHeight: 520,
    parent: owner,
    // Not modal: the person still needs the app's "Hand control back" button
    // while the desktop is open. `parent` keeps it floating above the app.
    modal: false,
    show: false,
    title,
    icon: APP_ICON,
    backgroundColor: skinChrome(persistedSkin).color,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      // Keep provider cookies away from the app renderer and discard them on
      // app exit. The secret-bearing URL is sufficient to authenticate.
      partition: "murage-desktop-viewer",
    },
  });
  desktopViewerWindow = viewer;
  const viewerOrigin = url.origin;

  // VNC needs rendering, keyboard/mouse input and WebSockets, plus the few
  // permission-gated input capabilities a viewer page asks for: keyboard and
  // pointer capture, the clipboard for paste, full screen. Those go to the
  // viewer's own origin only — never camera, microphone, geolocation,
  // notifications, USB, or any other privileged browser capability in this
  // remote-content window (see desktop-viewer-permissions.mjs).
  viewer.webContents.session.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
    desktopViewerPermissionAllowed(permission, requestingOrigin, viewerOrigin),
  );
  viewer.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) =>
    callback(desktopViewerPermissionAllowed(permission, details?.requestingUrl || webContents.getURL(), viewerOrigin)),
  );

  // A child window floats above the app but does not take the keyboard until
  // it is focused: clicks land in the VNC canvas either way, keystrokes only
  // reach the key window. Left unfocused, typing "into the VM" lands in the
  // composer and ⌘1–9 switch bots while the mouse appears to work.
  viewer.once("ready-to-show", () => {
    if (viewer.isDestroyed()) return;
    viewer.show();
    viewer.focus();
    viewer.webContents.focus();
  });
  viewer.on("closed", () => {
    if (desktopViewerWindow !== viewer) return;
    desktopViewerWindow = null;
    // The panel drops its "viewer open" state and releases control on this.
    notifyDesktopViewer(false);
    desktopViewerOwner = null;
    desktopViewerContextId = null;
  });
  viewer.on("page-title-updated", (event) => {
    event.preventDefault();
    viewer.setTitle(title);
  });
  viewer.webContents.setWindowOpenHandler(({ url: target }) => {
    try {
      const external = desktopViewerUrl(target);
      void osShell.openExternal(external.toString());
    } catch {
      // Ignore non-web and insecure URLs from the remote viewer.
    }
    return { action: "deny" };
  });
  viewer.webContents.on("will-navigate", (event, target) => {
    if (sameDesktopViewerOrigin(target, viewerOrigin)) return;
    event.preventDefault();
    try {
      void osShell.openExternal(desktopViewerUrl(target).toString());
    } catch {
      // Keep privileged or malformed navigation out of the viewer.
    }
  });
  viewer.webContents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame || code === -3 || viewer.isDestroyed() || failedUrl.startsWith("data:")) return;
    void viewer.loadURL(desktopViewerErrorPage(description || "The viewer did not respond.", url.toString()));
  });

  notifyDesktopViewer(true);
  void viewer.loadURL(url.toString()).catch((error) => {
    if (viewer.isDestroyed()) return;
    void viewer.loadURL(desktopViewerErrorPage(error?.message ?? "The viewer did not respond.", url.toString()));
  });
  return true;
}

function ensureDesktopWorkspace(owner) {
  if (!owner || owner.isDestroyed()) throw new Error("The Murage window is unavailable");
  if (desktopWorkspaceManager) {
    if (desktopWorkspaceOwner !== owner) {
      throw new Error("The desktop workspace belongs to another app window");
    }
    return desktopWorkspaceManager;
  }

  desktopWorkspaceOwner = owner;
  const manager = createDesktopWorkspaceManager({
    owner,
    createView: (options) => new WebContentsView(options),
    partitionPrefix: `murage-desktop-workspace-${randomUUID()}`,
    notify: (state) => {
      if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) {
        owner.webContents.send("desktop-workspace:state", state);
      }
    },
  });
  desktopWorkspaceManager = manager;

  // Native child views outlive the renderer DOM unless we explicitly tear
  // them down. Reloads, renderer crashes and owner destruction all close both
  // panes without retaining their secret-bearing noVNC URLs.
  owner.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) manager.closeAll();
  });
  owner.webContents.on("render-process-gone", () => manager.closeAll());
  owner.once("closed", () => {
    manager.closeAll();
    if (desktopWorkspaceManager === manager) {
      desktopWorkspaceManager = null;
      desktopWorkspaceOwner = null;
    }
  });
  return manager;
}

function desktopWorkspaceForEvent(event, create = false) {
  const owner = mainWindow;
  if (!owner || owner.isDestroyed() || event.sender !== owner.webContents) {
    throw new Error("The desktop workspace is available only to the main app window");
  }
  if (desktopWorkspaceManager && desktopWorkspaceOwner !== owner) {
    throw new Error("The desktop workspace belongs to another app window");
  }
  return create ? ensureDesktopWorkspace(owner) : desktopWorkspaceManager;
}

/** The built-in browser: WebContentsViews per bot inside the app window,
 * plus the loopback host the bot's tools call. The host and its in-memory
 * master token live for the whole process; the surface belongs to a
 * window and is rebuilt for every window created — macOS keeps the app
 * alive with none open, and `activate` makes a new one. Never blocks the
 * window: without it the Browser tab simply reports itself unavailable. */
function removeBrowserConnectionDescriptor() {
  try {
    removeBrowserConnectionDescriptorFile({ userData: app.getPath("userData") });
  } catch (error) {
    slog(`could not remove stale browser descriptor: ${error?.message ?? error}`);
  }
}

async function ensureBrowserHost() {
  if (!browserSurfaceIsSupported) {
    removeBrowserConnectionDescriptor();
    throw new Error("The built-in browser is not yet available on this platform");
  }
  if (browserHost?.url) return browserHost;
  const candidate = createBrowserHost({ manager: () => browserSurface });
  try {
    await candidate.start();
    if (app.isPackaged) removeBrowserConnectionDescriptor();
    else browserConnectionStore.persist(candidate.descriptor());
    // Publish only after listen + descriptor handling both succeed. A failed
    // candidate is stopped below so the next window can retry cleanly.
    browserHost = candidate;
    if (serverProc) syncBrowserConnection(serverProc);
    return candidate;
  } catch (error) {
    await candidate.stop().catch(() => {});
    throw error;
  }
}

async function startBrowserSurface(owner) {
  if (!browserSurfaceIsSupported) {
    // Never leave a development descriptor behind that could make the server
    // advertise browser tools while the native surface is deliberately gated.
    removeBrowserConnectionDescriptor();
    if (serverProc) syncBrowserConnection(serverProc);
    return;
  }
  let surface = null;
  try {
    surface = createBrowserSurfaceManager({
      owner,
      partitionFor: desktopBrowserPartition,
      profilePartitionFor: desktopBrowserProfilePartition,
      applyNetwork: async (ses) => applyBrowserNetwork(ses, await browserProxyStore().read()),
      createView: (options) => new WebContentsView(options),
      notify: (state) => {
        if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send("browser:state", state);
      },
      onUserInteraction: (state) => {
        if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) owner.webContents.send("browser:user-interaction", state);
      },
    });
    for (const botId of browserControlHolds) surface.setHumanControl(botId, true);
    browserSurface = surface;
    await ensureBrowserHost();
    // A renderer reload or crash loses the panel that positioned the views;
    // hide them until a mounted Browser tab lays them out again. The pages
    // themselves stay alive — a bot mid-task must not lose its tab.
    owner.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) browserSurface?.hideAll();
    });
    owner.webContents.on("render-process-gone", () => browserSurface?.hideAll());
    owner.once("closed", () => {
      surface.closeAll();
      if (browserSurface === surface) browserSurface = null;
    });
    slog(`browser surface ready for window ${owner.id} (host ${browserHost.url})`);
  } catch (error) {
    slog(`browser surface unavailable: ${error?.message ?? error}`);
    surface?.closeAll();
    if (browserSurface === surface) browserSurface = null;
  }
}

function browserSurfaceForEvent(event) {
  const owner = mainWindow;
  if (!owner || owner.isDestroyed() || event.sender !== owner.webContents) {
    throw new Error("The browser is available only to the main app window");
  }
  if (!browserSurface) throw new Error("The built-in browser is unavailable");
  return browserSurface;
}

ipcMain.handle("browser:available", () => Boolean(browserSurface && browserHost?.url));
ipcMain.handle("browser:state", (event, botId) => browserSurfaceForEvent(event).state(botId));
ipcMain.handle("browser:layout", (event, botId, bounds, profile, mode, layoutOwner) =>
  browserSurfaceForEvent(event).layout(
    botId,
    bounds ?? null,
    Object.prototype.toString.call(profile) === "[object String]" ? profile : undefined,
    mode === "expanded" ? "expanded" : "compact",
    Object.prototype.toString.call(layoutOwner) === "[object String]" && layoutOwner.length <= 128
      ? layoutOwner
      : undefined,
  ),
);
const browserProfileFromRenderer = (profile) =>
  Object.prototype.toString.call(profile) === "[object String]" ? profile : undefined;

ipcMain.handle("browser:forward", async (event, botId, profile) => {
  const result = await browserSurfaceForEvent(event).forward(botId, browserProfileFromRenderer(profile), { source: "user" });
  return { url: result.url, title: result.title };
});
ipcMain.handle("browser:reload", async (event, botId, profile) => {
  const result = await browserSurfaceForEvent(event).reload(botId, browserProfileFromRenderer(profile), { source: "user" });
  return { url: result.url, title: result.title };
});
ipcMain.handle("browser:navigate", async (event, botId, url, profile) => {
  const result = await browserSurfaceForEvent(event).navigate(botId, url, browserProfileFromRenderer(profile), { source: "user" });
  return { url: result.url, title: result.title };
});
ipcMain.handle("browser:back", async (event, botId, profile) => {
  const result = await browserSurfaceForEvent(event).back(botId, browserProfileFromRenderer(profile), { source: "user" });
  return { url: result.url, title: result.title };
});
ipcMain.handle("browser:set-human-control", (event, botId, held, profile) => {
  const owner = mainWindow;
  if (!owner || owner.isDestroyed() || event.sender !== owner.webContents) {
    throw new Error("The browser is available only to the main app window");
  }
  const id = String(botId ?? "");
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new Error("A bot id is required");
  // Computer takeover is bot-wide even when the native browser is absent.
  // Remember the gate now; startBrowserSurface applies it before publishing
  // a future surface or exposing its host. Release clears that remembered gate.
  if (!browserSurface) {
    if (held === true) browserControlHolds.add(id);
    else browserControlHolds.delete(id);
    return true;
  }
  const surface = browserSurface;
  const applied = surface.setHumanControl(id, held === true, browserProfileFromRenderer(profile));
  if (held === true) browserControlHolds.add(id);
  else browserControlHolds.delete(id);
  return applied;
});
ipcMain.handle("browser:close", (event, botId) => browserSurfaceForEvent(event).close(botId));
// Deleting a profile: every bot's view on it goes, then its cookies, storage
// and cache. The partition directory itself is left for Chromium to reuse
// (removing it while the session object lives is the EBUSY trap every
// Electron app with profiles has hit); nothing identifying remains in it.
ipcMain.handle("browser:forget-profile", async (event, partitionId) => {
  const surface = browserSurfaceForEvent(event);
  const id = String(partitionId ?? "");
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || id === "guest") throw new Error("That browser partition id is invalid");
  const dropped = surface.forgetProfile(id);
  browserHost?.revokeCapabilitiesForProfile(id);
  await clearBrowserPartition(desktopBrowserProfilePartition(id));
  return { dropped };
});

ipcMain.on("screen:preview-intent", (event) => {
  event.returnValue = displayMediaGuard.begin(event.senderFrame);
}, { refusedReturnValue: false });

// Synchronous on purpose: the preload reads this once while the page is
// still loading, so the first `fetch` and the first `EventSource` already
// carry the proof. An async invoke would leave a window in which the app's
// own hydration looked like a paired phone's.
//
// "" in development — there is no forked child to have sent one, and the dev
// renderer asks the harness directly instead (GET /api/desktop-secret).
// Any sender other than the owned window's top frame on the renderer origin
// gets "" (B6), exactly what a harness-less development renderer sees.
ipcMain.on("desktop:surface-secret", (event) => {
  event.returnValue = desktopSurfaceSecret;
}, { refusedReturnValue: "" });

// Synchronous for the same reason: the first answer the page reads is already
// checked against this launch (src/lib/live-events.ts responderIsOurs).
ipcMain.on("desktop:server-launch", (event) => {
  event.returnValue = app.isPackaged ? serverLaunchId : { development: true };
}, { refusedReturnValue: "" });

ipcMain.handle("desktop:post-question", (_event, launch, path, body) => {
  const nonce = () => serverReady && !desktopShutdownStarted && !desktopRecoveryMode && launch === serverLaunchId ? serverBootNonce : null;
  if (!nonce()) return null;
  return postQuestion({ port: SERVER_PORT, launch, nonce, secret: desktopSurfaceSecret }, path, body);
});

// The chat on screen, so a window that follows a moved engine reopens it (followRestartedServer).
ipcMain.on("desktop:open-chat", (event, threadId) => {
  if (BrowserWindow.fromWebContents(event.sender) !== mainWindow) return;
  const thread = openChatThread(threadId);
  if (thread) openChat = thread;
});

ipcMain.on("desktop:call-active", (event, active) => {
  if (typeof active === "boolean") event.sender.murageCallActive = active;
});

ipcMain.on("desktop:unread-count", (event, value) => {
  const cloudId = cloudHome?.senderHomeId(event); // B3 WP4: a Cloud window reports its own count; the badge lives on the main window
  if (cloudId) {
    cloudUnreadCounts.set(cloudId, normalizeUnreadCount(value));
    if (mainWindow && !mainWindow.isDestroyed()) applyUnreadBadge(mainWindow);
    return;
  }
  const sender = BrowserWindow.fromWebContents(event.sender);
  if (!sender || sender !== mainWindow || sender.isDestroyed()) return;
  unreadCount = normalizeUnreadCount(value);
  applyUnreadBadge(sender);
});

// First-paint splash (packaged only). Inert: it never loads the app, so Send
// stays impossible until the real window exists, and that window is still
// created only after /api/health succeeded (serverReady).
let desktopStartupFulfilled = false;
const deferredStartup = createDeferredStartup({
  record: recordStartupRefusal,
  changed: () => { if (desktopStartupFulfilled) closeSplashWhenNoMainWindow(); },
  failure: error => {
    if (startupDecisionPending) {
      recordStartupRefusal(error);
      try { pauseForReview("BACKUP_UPGRADE_REVIEW_REQUIRED"); return; } catch (presentationError) { error = presentationError; }
    }
    void settleDesktopStartup(Promise.reject(error), startupSettleDeps).catch(error => terminalDesktopStartup(error, startupSettleDeps)); },
});
function deferredStartupWork(run, options) {
  const operation = deferredStartup.begin(options);
  operation.observe(Promise.resolve().then(() => { operation.assertActive(); return run(operation); }));
  return operation;
}
let startupSplash = null;
let startupSplashClosing = false;
let startupSplashCloseAttempt = null;
function closeStartupSplash({ afterMainWindowClosed = false } = {}) {
  if (afterMainWindowClosed) startupSplashClosing = false;
  if (!startupSplash) return;
  const splash = startupSplash;
  const win = splash.win;
  const live = win && !win.isDestroyed();
  const windows = BrowserWindow.getAllWindows().filter(w => !w.isDestroyed());
  const lastWindow = live && windows.length === 1 && windows[0] === win;
  const attempt = {};
  startupSplashCloseAttempt = attempt;
  startupSplashClosing = Boolean(!afterMainWindowClosed && lastWindow);
  if (startupSplashClosing) setImmediate(() => {
    if (startupSplashCloseAttempt === attempt) startupSplashClosing = false;
  });
  try { splash.close(); }
  finally {
    startupSplash = null;
    if (!live || !win.isDestroyed()) startupSplashClosing = false;
  }
}

/** Help menu: prepare the previous release under the recovery lease. The
 * separate 1.0.2 item keeps the older, deeper rollback available. 1.0.24 is the
 * 1.0.25 step back (memory-downgrade --to 14, DESIGN-MEMRAW-1025 section 9; owner
 * q1025-memraw-migrate): its confirm says the two declared losses (memcore/step-back.ts
 * STEP_BACK_CONFIRM_LINES) and what a forget in this version leaves for 1.0.24. */
const STEP_BACK_1024_DETAIL = "Murage will close. Your chats stay, and notes saved in this version are copied into each bot's notebook. If you forgot anything, deleted a chat or left a chat out of memory in this version, the memory list in 1.0.24 starts empty and learns again from your chats. Notes saved for a room, team or project are kept in the bot's own notebook; in 1.0.24 the bot does not recall them in that room. In 1.0.24, turning memory off does not stop a bot from searching your chats. After Murage closes, install 1.0.24.";
// After the step back: what 1.0.24 will show, from the step back's own summary (purged copy, chats newly left out of memory).
function stepBack1024Done(summary) {
  const left = Number.isSafeInteger(summary?.excluded) && summary.excluded > 0 ? summary.excluded : 0;
  return "Install it now. Your chats are kept, and notes saved in this version are in each bot's notebook." + (summary?.purged === true ? " The memory list in 1.0.24 starts empty and learns again from your chats." : " The memories brought over from 1.0.24 are there as before.") + (left ? ` ${left} ${left === 1 ? "chat that holds words kept out of memory is" : "chats that hold words kept out of memory are"} left out of memory in 1.0.24.` : "");
}
/* 1.0.25 is the 1.0.26 step back (memory-downgrade --to 15, server/installation-memory-downgrade.ts stepBackMemoryFormatTo15; owner
 * q1026-stepback25, MAIN-RULING :34079). It hides, for good, each saved prompt block version a forgotten reply saved (1.0.25 cannot tell
 * which reply saved it); the rest is set aside and comes back with the next start of this version. A stop after its first write is never
 * "as they were": open this version again (it takes the memory format back up) and prepare again. */
const STEP_BACK_1025_DETAIL = "Murage will close. Your chats and memories stay. A saved prompt block that came from a reply you forgot leaves the image library. Details that only this version uses are set aside, and the next start of this version brings them up to date again. After Murage closes, install 1.0.25.";
const STEP_BACK_1025_STOPPED = "The step back may have done part of its work. Open this version of Murage again and prepare again before installing 1.0.25.";
// 1.0.26 and 1.0.27 read this version's data as it is: their step back (--to 16, stepBackTo1026) only finishes a Forget 1.0.26 would leave unfinished and, on Windows, clears answered skill changes 1.0.26 cannot save.
async function prepareForPreviousVersion(release) {
  const to = stepBackTarget(release);
  if (!app.isPackaged || prepareForPreviousVersion.running || desktopRecoveryMode || desktopShutdownStarted || !desktopDataOwner || !desktopDataDir) return;
  prepareForPreviousVersion.running = true;
  try {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    // a version with no step back of its own is refused, never prepared as another one
    if (!to) { await dialog.showMessageBox(...(parent ? [parent] : []), { type: "warning", buttons: ["OK"], title: "Murage", message: `Murage can't go back to ${release ?? "the previous version"}.`, detail: "This version of Murage can't prepare your data for it. Nothing was changed." }); return; }
    const confirm = await dialog.showMessageBox(...(parent ? [parent] : []), { type: "question", buttons: ["Prepare and quit", "Cancel"], defaultId: 0, cancelId: 1, title: `Prepare to reinstall Murage ${release}`, message: `Prepare to reinstall Murage ${release}?`, detail: release === "1.0.24" ? STEP_BACK_1024_DETAIL : release === "1.0.25" ? STEP_BACK_1025_DETAIL : to === "16" ? `Murage will close. Your chats and memories stay as they are. After Murage closes, install ${release}.` : `Murage will close. Your chats and memories stay. Details that only this version uses are set aside, and the next start of this version brings them up to date again. After Murage closes, install ${release}.` });
    if (confirm.response !== 0 || desktopRecoveryMode || desktopShutdownStarted) return;
    desktopRecoveryMode = true;
    let failure = null;
    let failureReason, notebooksCleaned;
    let phoneCallsPreservedAt;
    let applicationDataPreservedAt;
    let stepBack;
    try { const result = await runDesktopRecovery("memory-downgrade", { to }); phoneCallsPreservedAt = result?.phoneCallsPreservedAt; applicationDataPreservedAt = result?.applicationDataPreservedAt; if (result?.operation === "memory-step-back") stepBack = result; } catch (error) { if (error?.code !== "MEMORY_DATABASE_MISSING" && error?.message !== "MEMORY_DATABASE_MISSING") failure = typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,100}$/.test(error.code) ? error.code : "RECOVERY_OPERATION_FAILED"; failureReason = error?.reason; notebooksCleaned = error?.notebooksCleaned === true; }
    // work that is still owed is named in plain words, with nothing to look up
    const language = (() => { try { return desktopStepUpLanguage({ system: systemLanguage(), readDesktopConfig: () => fs.readFileSync(path.join(ownedDesktopDataDir(), "config.json"), "utf8") }); } catch { return "en"; } })();
    const PREPARE_WAITING = { PHONE_CALLS_PENDING: "Some phone calls are unfinished or their status is unknown. Reopen this version of Murage, finish or cancel them in Phone calls settings, then try again.", PHONE_CALLS_UNREADABLE: "Murage could not read your phone call history. Keep this version installed and repair or restore the data before trying again.", DOWNGRADE_WORK_PENDING: downgradeWorkPendingMessage(language, failureReason), DOWNGRADE_RESTORE_OPEN: "A restore has not finished. Open this version of Murage to finish recovery, then try going back to the earlier version.", DOWNGRADE_CARD_DELIVERY_OWED: "Some card results have not reached their room yet. Reopen this version of Murage to retry delivery, then try again.", DOWNGRADE_MEMORY_CHECKPOINTS: "This version's memory keeps conversation summaries that 1.0.18 and earlier can't read, so Murage can't go back that far. To go back, choose Help > Prepare to reinstall Murage 1.0.24.", MEMORY_STEP_BACK_TO_1024_FIRST: "This version keeps saved notes in a file that earlier versions cannot read. Choose Help > Prepare to reinstall Murage 1.0.24 first and install 1.0.24, then go back further from there.", MEMORY_FORGET_UNFINISHED: "A forget is not finished yet. Open this version of Murage again so it finishes, then try again. If Settings > Memory shows Try again, choose it." + (failureReason === "notebook-unreachable" ? " Murage could not open a bot's notebook. If your workspaces folder is on another disk, connect that disk first." : ""), STEP_BACK_SKILL_CARD_OPEN: "A bot asked to change a skill and is waiting for your answer. Reopen this version of Murage, answer its card, then try again.", STEP_BACK_SKILL_CHANGE_UNCONFIRMED: "Murage couldn't confirm the skill change, so preparation stopped.", STEP_BACK_SKILL_RECORD_UNSAVED: "Murage could not confirm that its record of a skill change is saved on disk. Close other programs that use Murage's data folder, then try again. Nothing was changed.", STEP_BACK_NOT_SENT: `Murage could not make sure that messages shown as Not sent stay unsent in ${release}. Free up some disk space, open this version of Murage again, then try again. Nothing was changed.`, STEP_BACK_MAILBOX_CONNECTED: `A bot mailbox is connected, and Murage ${release} can't keep it. Disconnect each bot's mailbox in this version, then try again.` };
    // a refusal no waiting ends: by its code, or a work-pending refusal by its reason (a failover row is kept for good, prepare-work-pending.mjs)
    const PREPARE_NEVER = new Set(["DOWNGRADE_MEMORY_CHECKPOINTS", "STEP_BACK_SKILL_CHANGE_UNCONFIRMED", "limit-failover", "send-record", "send-unknown", "send-forgotten", "send-unsent", "folder-forget"]);
    // a voice reply still finishing: the minutes left, in the app's language (prepare-voice-finishing.mjs)
    const finishing = voiceFinishingDialog(failure, language);
    // a step back that stopped may have done part of its work: never "as they were"; the next start of this version takes it back out
    // the 1.0.25 step back stops on a connected mailbox, a refused message it could not hold, an open or unconfirmed skill change or an unfinished forget before any change (stepBackMemoryFormatTo15); any other stop may come after its first write
    const earlyStop = failure === "STEP_BACK_NOT_SENT" || failure === "STEP_BACK_SKILL_CARD_OPEN" || failure === "STEP_BACK_SKILL_CHANGE_UNCONFIRMED" || failure === "STEP_BACK_SKILL_RECORD_UNSAVED"; // before any change, whatever the target
    const asTheyWere = release === "1.0.24" && !earlyStop ? "The step back may have done part of its work. Open this version of Murage again before installing 1.0.24; it puts back what the step back began." : release === "1.0.25" && failure !== "STEP_BACK_MAILBOX_CONNECTED" && !earlyStop && failure !== "MEMORY_FORGET_UNFINISHED" ? STEP_BACK_1025_STOPPED : notebooksCleaned ? "Your chats stay. Lines you asked Murage to forget may already have left some bots' notebooks." : "Your chats and memories are as they were.";
    // a Forget the older build cannot keep: refused in the step back's read-only preflight before any change, and no start ends it
    // (installation-memory-downgrade.ts FORGOTTEN_CORE_IDS_UNKEPT, the same approved words; 1.0.24 and 1.0.25 step back elsewhere)
    const forgetUnkept = (release === "1.0.2" || release === "1.0.18") && (failure === "MEMORY_PROJECT_FORGET_CUT_UNKEPT" || failure === "MEMORY_FORGOTTEN_IDS_UNKEPT");
    if (finishing) await dialog.showMessageBox(finishing);
    else if (forgetUnkept) await dialog.showMessageBox({ type: "warning", buttons: ["Quit"], title: "Murage", message: `Murage can't go back to ${release}.`, detail: "Murage cannot go back to the older version: it would lose its list of memories you asked it to forget, and they could come back. Nothing was changed. Contact support." });
    // a refusal that no waiting ends says so plainly in its title; its line says why and the way that is left
    else if (failure && PREPARE_WAITING[failure]) await dialog.showMessageBox({ type: "warning", buttons: ["Quit"], title: "Murage", message: PREPARE_NEVER.has(failure) || failure === "DOWNGRADE_WORK_PENDING" && PREPARE_NEVER.has(failureReason) ? `Murage can't go back to ${release}.` : `Murage will be ready for ${release} once this is done.`, detail: `${asTheyWere} ${PREPARE_WAITING[failure]}` });
    else if (failure && release === "1.0.25") await dialog.showMessageBox({ type: "warning", buttons: ["Quit"], title: "Murage", message: "Murage is not ready for 1.0.25 yet.", detail: `${asTheyWere} Code: ${failure}` });
    else if (failure) await dialog.showMessageBox({ type: "warning", buttons: ["Quit"], title: "Murage", message: `Murage will be ready for ${release} after another start.`, detail: `${asTheyWere} The next start of this version picks up where it left off. Code: ${failure}` });
    else await dialog.showMessageBox({ type: "info", buttons: ["Quit"], title: "Murage", message: `Ready for Murage ${release}.`, detail: (release === "1.0.24" ? stepBack1024Done(stepBack) : "Install it now; your chats and memories are kept.") + (typeof phoneCallsPreservedAt === "string" ? ` Phone call history and settings were saved in ${phoneCallsPreservedAt}. Keep this folder to restore them after upgrading again.` : "") + (typeof applicationDataPreservedAt === "string" ? ` Pending request data and local backup archives were saved in ${applicationDataPreservedAt}. Keep this folder for recovery after upgrading again.` : "") });
    noteShutdownCause("automatic");
    app.quit();
  } finally { prepareForPreviousVersion.running = false; }
}

// The renderer reports the ready notice it is showing; gated here like every main.mjs channel.
ipcMain.handle("update:notice-report", (_event, value) => reportUpdateNotice(value));

// Settings > About & updates: the same step back as the Help menu's first item, the version before this
// one. No arguments; refused while recovery or shutdown is under way. Answers at once; the native confirm dialog does the rest.
ipcMain.handle("update:prepare-previous-version", (_event, ...args) => {
  if (args.length) throw new Error("INVALID_REQUEST");
  if (!app.isPackaged || desktopRecoveryMode || desktopShutdownStarted || prepareForPreviousVersion.running) return { started: false };
  void prepareForPreviousVersion(previousRelease(app.getVersion())).catch(() => {});
  return { started: true };
});

let recoveryAttempt = null;
let newerDataWindow = null;
/** The start stopped on data a newer Murage saved (memory-upgrade-status.mjs note): one plain screen naming the version to install (the
 * data folder's data-version.json, when newer than this build) with the download page and Quit. Closing it ends Murage: no second start. */
function showNewerDataScreen() {
  if (newerDataWindow && !newerDataWindow.isDestroyed()) { newerDataWindow.focus(); return newerDataWindow; }
  const version = newerDataVersion(desktopDataDir ? readDataVersion(desktopDataDir) : null, app.getVersion());
  slog(`start stopped: data saved by a newer Murage (${memoryUpgradeBlocked?.code}; newest recorded ${version ?? "unknown"}); showing the install screen`);
  newerDataWindow = openNewerDataWindow({ BrowserWindow, openExternal: url => osShell.openExternal(url), language: systemLanguage(), version, dark: nativeTheme.shouldUseDarkColors, icon: APP_ICON, onQuit: requestOwnerQuit }).window;
  deferredStartup.presented();
  closeStartupSplash();
  return newerDataWindow;
}
function showDesktopRecovery(reasonCode = "STARTUP_FAILED", descriptor = {}) {
  if(descriptor.updatePause)updateRecoveryDescriptor={...descriptor,reasonCode};
  startupDecisionPending=false;
  desktopRecoveryMode = true;
  serverReady = false;
  // Data a newer Murage saved is not damaged: its one screen says what to install, never the restore page. A memory object this build
  // does not know, with no newer release recorded for the folder, is not newer data: it gets the recovery window as before.
  if (reasonCode === "MEMORY_UPGRADE_BLOCKED" && showsNewerDataScreen(memoryUpgradeBlocked?.code, desktopDataDir ? readDataVersion(desktopDataDir) : null, app.getVersion())) return showNewerDataScreen();
  if (recoveryWindow && !recoveryWindow.isDestroyed()) {
    if(!descriptor.updatePause){recoveryWindow.focus();return recoveryWindow;}
    recoveryWindow.destroy();recoveryWindow=null;
  }
  const ownership = reasonCode === "LEASE_FOREIGN_HOST" && desktopDataDir ? inspectDataDirLease(desktopDataDir) : null;
  // A backup that stopped now says what stopped it, on the page the person is
  // looking at. Stage and code only, both from closed sets, so nothing from
  // the failure itself — no path, no filename, no secret — can be printed.
  let captureFailure = null, backupError = null, recoveryStatus = null;
  try { const status = recoveryStatus = backupScheduleHost?.internalStatus(); captureFailure = status?.captureFailure ?? null; backupError = status?.error ?? null; } catch { /* A missing note never blocks recovery. */ }
  const words=updateRecoveryWords(app.getLocale?.());
  // SE08: a startup failure leads with Retry startup, not restore. "unnamed" keeps the restore sections below (the cause may be the data);
  // a named cause that is not the data ("not-data") offers no restore at all.
  let startupFailure = ["PORT_CONFLICT", "STARTUP_SLOW", "DISK_FULL"].includes(reasonCode) && !descriptor.updatePause ? "not-data" : null;
  const reason = descriptor.updatePause ? [
    descriptor.cleanupFailure&&recoveryStatus?.phase==="upgrade-cancelled"?words[descriptor.returnRevoked?"settled-stopped":"return-unconfirmed"]:null,
    descriptor.returnRevoked&&descriptor.cleanupFailure?words["cleanup-stopped"]:words[descriptor.detail]??words[reasonCode]??words.BACKUP_UPGRADE_REVIEW_REQUIRED,
    descriptor.cleanupFailure&&descriptor.detail?String(descriptor.detail):null,
    descriptor.returnRevoked?words["return-revoked"]:null,
  ].filter(Boolean).join(" ") : reasonCode === "BACKUP_REQUESTED"
    ? (descriptor.updateNotApplied ? words["update-not-applied"] + " " : "")
      + (captureFailure ? captureFailureSentence(captureFailure, { translate: () => words[captureFailure.code] ?? captureFailureSentence(captureFailure) }) + " " : backupError ? "Murage could not complete this backup. Choose Return to workspace to continue. " : "")
      + "You are in Backup mode. Your bots, schedules and messaging apps are paused while you are here. Restore a backup or make one, or choose Return to workspace."
    : reasonCode === "LEASE_FOREIGN_HOST"
    ? "Murage's data folder says it was last used on a computer with a different name. That does not mean anything is damaged, and reinstalling Murage won't change it."
    : reasonCode === "RESTORE_DATA_FOLDER_MISSING"
    ? words[reasonCode]
    : reasonCode === "LEASE_BUSY"
    ? words["lease-busy"]
    // SR12, SR12w: nothing proved that no other Murage holds the folder, so it says what to do; renaming the record lets the next start through.
    : reasonCode === "LEASE_INVALID"
    ? words["lease-invalid"].replace("{lock file}", () => unreadableLockFile(desktopDataDir)).replace("{log file}", () => path.join(LOG_DIR, "server.log"))
    : reasonCode === "RESTORE_REVIEW_REQUIRED"
    ? "Your restored copy is paused until you review it. Your previous data is kept as it was."
    : reasonCode === "MEMORY_UPGRADE_BLOCKED"
    ? memoryUpgradeBlockedSentence(memoryUpgradeBlocked, app.getLocale(), { logPath: path.join(LOG_DIR, "server.log") })
    : reasonCode === "STARTUP_SLOW"
    ? `Murage is taking longer than usual to start. Your data is kept as it is. Choose Retry startup. If this keeps happening, the details are in ${path.join(LOG_DIR, "server.log")}.`
    : reasonCode === "PORT_CONFLICT"
      ? "Another program is using Murage's ports. Quit it, then choose Retry startup. Restoring a backup won't help with this."
    : reasonCode === "DISK_FULL"
      ? "Your disk is full. Free some space, then open Murage again."
      : (startupFailure = "unnamed", startupFailedSentence({ code: descriptor.startupCode ?? serverStartFailureCode ?? reasonCode, logPath: path.join(LOG_DIR, "server.log") }));
  const attempt = {};
  const recoveryOptions = () => ({
    BrowserWindow, ipcMain: electronIpcMain, dialog, baseDir: __dirname,
    updatePause:()=>descriptor.updatePause===true,returnRevoked:()=>returnAuthority.userQuitRequested||updateRequester,
    updateBackup:descriptor.backupFailed&&recoveryStatus?.phase==="needs-review"?async proceed=>{
      const failed=recoveryStatus;
      try{
        if(!desktopDataOwner||desktopShutdownStarted)throw refusal("BACKUP_UPGRADE_ACTION_UNAVAILABLE");
        if(!proceed)await requireDesktopBackupTool();
        await recoverBackedUpInstall({backup:backupScheduleHost,failed,updater:desktopUpdater,proceed,
          assertActive:()=>{if(returnAuthority.userQuitRequested||returnAuthority.leaving||recoveryAttempt!==attempt)throw refusal("BACKUP_UPGRADE_ACTION_UNAVAILABLE");},
          cleanup:()=>resumedUpdate.cleanup()});
      }catch(error){
        const next=backupScheduleHost.internalStatus();
        if(next.phase==="needs-review"&&next.job?.handoff?.upgrade?.candidateId===failed.job?.handoff?.upgrade?.candidateId)recoveryStatus=next;
        throw error;
      }
    }:undefined,
    relaunchAfterRestore:()=>returnToWorkspaceAfterBackup({prepare:()=>{backupScheduleHost?.prepareWorkspaceReturn();return {kind:"normal"};}}),
    context: { reason, returnRevoked:descriptor.returnRevoked===true, updateMessages:words, updatePause:descriptor.updatePause===true, ownership, backupMode: reasonCode === "BACKUP_REQUESTED", oneTimeStep: reasonCode === "MEMORY_UPGRADE_BLOCKED" && memoryUpgradeBlocked?.code === MEMORY_INDEX_STOPPED, startupFailure, dataDirectory: desktopDataDir, skin: readPersistedSkin() ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light") },
    isAvailable: () => Boolean(desktopDataOwner && desktopDataDir && !desktopShutdownStarted),
    canRestoreSeparate: canRestoreSeparateInstallation,
    canSetAsideForeign: canSetAsideForeignLease,
    setAsideForeign: async () => {
      if (!canSetAsideForeignLease()) throw Object.assign(new Error("LEASE_TAKEOVER_REFUSED"), { code: "LEASE_TAKEOVER_REFUSED" });
      const moved = setAsideForeignDataDirLease(desktopDataDir);
      slog(`data folder lock set aside by the owner (${moved} files renamed, none deleted)`);
      await explicitBackupReturn(backupScheduleHost,returnToWorkspaceAfterBackup);
    },
    canCaptureSeparate: canCaptureSeparateInstallation,
    runCaptureSeparate: runSnapshotDesktopRecovery,
    restoreProfile: () => ({ userData: app.getPath("userData"), requestedRoot: desktopRequestedDataDir }),
    planSeparate: () => planSeparateInstallation(app.getPath("userData"), desktopRequestedDataDir, desktopDataDir),
    runSeparate: runSeparateDesktopRecovery,
    runEncryptedSeparate: runEncryptedSeparateDesktopRecovery,
    retainedDestination: () => retainedSeparateDirectory,
    // A backup made here counts: from its start the Backups page can't call the older one the newest good answer. Its own coordinator,
    // because this page also opens after a start that never got as far as the schedule host. It never stops the backup itself.
    noteBackup: async () => {
      if (!desktopDataDir) return;
      try {
        const { BackupCoordinator } = await import(pathToFileURL(path.join(process.resourcesPath, "server", "backup-coordinator.js")).href);
        new BackupCoordinator({ stateDirectory: closedControlDirectory(desktopDataDir) }).voidAttempt();
      } catch (error) { slog(`backup attempt not noted: ${error?.code ?? "unknown"}`); }
    },
    run: runDesktopRecovery,
    encryptedAvailable: () => Boolean(desktopDataOwner && desktopBackupTool.currentTool()),
    verifyEncrypted: requireDesktopBackupTool,
    retry: async () => {
      if(returnAuthority.userQuitRequested)throw refusal("BACKUP_UPGRADE_ACTION_UNAVAILABLE");
      if(descriptor.updatePause&&updateRequester)throw refusal("BACKUP_UPGRADE_REVIEW_REQUIRED");
      if(descriptor.cleanupOnly)return returnToWorkspaceAfterBackup({retry:true});
      if(!descriptor.updatePause){
        await explicitBackupReturn(backupScheduleHost,returnToWorkspaceAfterBackup);return;
      }
      backupScheduleHost?.noteStop?.();
      if(backupScheduleHost?.reconcileStartup?.().blocked)throw refusal("BACKUP_STATE_SAVE_FAILED");
      try { await returnToWorkspaceAfterBackup({retry:true,prepare:()=>{
        if(descriptor.backupFailed&&backupScheduleHost.internalStatus().phase==="needs-review")backupScheduleHost.dismissFailedUpgrade(recoveryStatus);
        return prepareUpdateReturn(true);
      }}); }
      catch(error){if(error?.code)throw error;throw cleanupRefusal(desktopCleanupStage,error);}
    },
    openDiagnostics: async () => { const error = await osShell.openPath(LOG_DIR); if (error) throw new Error("DIAGNOSTICS_UNAVAILABLE"); },
    onClosed: () => { if (recoveryAttempt === attempt) { recoveryAttempt = null; recoveryWindow = null; } },
  });
  function presentRecovery() {
    deferredStartup.presented();
    if (recoveryActivateRegistered) return;
    recoveryActivateRegistered = true;
    app.on("activate", () => {
      if (reopenUpdateRecoveryIfNeeded()) return;
      if (startupSplash?.win && !startupSplash.win.isDestroyed()) return;
      if (desktopRecoveryMode && !desktopShutdownStarted && !recoveryWindow) showDesktopRecovery(reasonCode);
    });
  }
  if (startupFailure && app.isPackaged && !descriptor.more && startupSplash) {
    const splash = startupSplash;
    const more = () => {
      if (desktopShutdownStarted) return;
      try { showDesktopRecovery(reasonCode, { ...descriptor, more: true }); }
      catch (error) { void fallbackDesktopStartup(error, startupSettleDeps).catch(error => terminalDesktopStartup(error, startupSettleDeps)); }
    };
    const code = descriptor.startupCode ?? serverStartFailureCode;
    if (splash.fail(reasonCode, code, () => recoveryOptions().retry(), more)) {
      presentRecovery();
      return splash.win;
    }
  }
  const recovery = openInstallationRecoveryWindow(recoveryOptions());
  recoveryAttempt = attempt;
  recoveryWindow = recovery.window;
  presentRecovery();
  closeStartupSplash();
  void recovery.loaded.catch(error => {
    if (recoveryAttempt !== attempt || recoveryWindow !== recovery.window) { recordStartupRefusal(error); return; }
    return fallbackDesktopStartup(error, startupSettleDeps);
  }).catch(error => terminalDesktopStartup(error, startupSettleDeps));
  return recoveryWindow;
}

/** "This is my computer, continue": only in the recovery window this start
 * opened for a foreign claim, before any owner, on a local volume. */
function canSetAsideForeignLease() {
  return Boolean(desktopRecoveryMode && !desktopShutdownStarted && !desktopDataOwner && desktopDataDir &&
    foreignDataDirLeaseSetAsideAvailable(desktopDataDir));
}

function canRestoreSeparateInstallation() {
  return Boolean(desktopRecoveryMode && !desktopShutdownStarted && !desktopDataOwner && desktopDataDir && desktopRequestedDataDir &&
    inspectDataDirLease(desktopDataDir)?.code === "LEASE_FOREIGN_HOST");
}

function canCaptureSeparateInstallation() {
  return Boolean(process.platform === "win32" && app.isPackaged && canRestoreSeparateInstallation() &&
    fs.existsSync(path.join(process.resourcesPath, "murage-recovery.exe")));
}

async function runSnapshotDesktopRecovery(confirm) {
  if (!canCaptureSeparateInstallation()) throw Object.assign(new Error("Recovery unavailable"), { code: "RECOVERY_CAPTURE_UNAVAILABLE" });
  const plan = planSeparateInstallation(app.getPath("userData"), desktopRequestedDataDir, desktopDataDir);
  const captureDirectory = path.join(app.getPath("userData"), `recovery-capture-${plan.id}`);
  const archive = `${captureDirectory}.zip`;
  const env = {};
  for (const key of ["PATH", "USERPROFILE", "SystemRoot", "TEMP", "TMP"]) if (process.env[key] !== undefined) env[key] = process.env[key];
  const cancellation = new AbortController();
  const cancelled = () => cancellation.abort();
  const window = recoveryWindow;
  window?.once("closed", cancelled);
  app.once("before-quit", cancelled);
  try {
    const captured = await captureRecoveryCopy({ spawn: (...args) => {
      const proc = spawnInherited(...args);
      if (proc.pid) {
        const writer = trackOwnedServerChild(proc);
        writer.recovery = writer.exit;
        writer.writing = "your copy";
      }
      return proc;
    }, helper: path.join(process.resourcesPath, "murage-recovery.exe"),
      source: desktopDataDir, destination: captureDirectory,
      restoreJournalLeaf: path.basename(`${dataDirLeasePaths(desktopDataDir).leasePath}.restore.json`),
      env, signal: cancellation.signal, confirm: preview => confirm({ ...preview, installation: plan.dataDirectory }) });
    if (captured.directory !== captureDirectory || !canCaptureSeparateInstallation() || cancellation.signal.aborted) throw Object.assign(new Error("Recovery stopped"), { code: "RECOVERY_CAPTURE_FAILED" });
    retainedSeparateDirectory = captureDirectory;
    const owner = acquireDataDirLease(captureDirectory);
    let saved;
    try { saved = await runDesktopRecovery("backup", { output: archive }, { owner, dataDirectory: captureDirectory }); }
    finally { owner.release(); }
    if (cancellation.signal.aborted) throw Object.assign(new Error("Recovery stopped"), { code: "RECOVERY_CAPTURE_CANCELLED" });
    const result = await runSeparateDesktopRecovery({ archive, sha256: saved.sha256 }, plan, cancellation.signal);
    // Skill shortcuts the capture left out (C8): listed, and re-created by
    // Murage from each bot's skill manifest in the restored copy.
    return { ...result, recoveryArchive: archive, skillLinksOmitted: captured.skillLinksOmitted, skillLinks: captured.skillLinks };
  } catch (error) {
    if (retainedSeparateDirectory !== plan.dataDirectory && (fs.existsSync(captureDirectory) || fs.existsSync(`${captureDirectory}.capture.json`))) retainedSeparateDirectory = captureDirectory;
    throw error;
  } finally { window?.removeListener("closed", cancelled); app.removeListener("before-quit", cancelled); }
}

async function runSeparateDesktopRecovery(parameters, plan, signal = null) {
  if (!canRestoreSeparateInstallation() || signal?.aborted) throw Object.assign(new Error("Recovery unavailable"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
  const allocated = allocateSeparateInstallation(plan);
  retainedSeparateDirectory = allocated.dataDirectory;
  let selected = false, owner = null;
  try {
    owner = acquireDataDirLease(allocated.dataDirectory);
    const result = await runDesktopRecovery("restore", parameters, { owner, dataDirectory: allocated.dataDirectory });
    if (desktopShutdownStarted || signal?.aborted) throw Object.assign(new Error("Recovery stopped"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
    // A memory the user told a bot to forget must not come back with the
    // backup (audit A-1): carry the original's deletion ledger into the paused
    // target before it is selected. The restore worker has exited and both
    // installations are fenced; the original is the root this session was
    // started on. A merge failure stops the recovery before selection.
    if (plan.originalRoot !== desktopDataDir) throw Object.assign(new Error("Recovery ownership changed"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
    const { mergeOriginalMemoryDeletions } = await import(pathToFileURL(path.join(process.resourcesPath, "server", "memory", "restore.js")).href);
    owner.utilityServerLeaseEnvironment();
    mergeOriginalMemoryDeletions(desktopDataDir, allocated.dataDirectory);
    owner.utilityServerLeaseEnvironment();
    if (desktopShutdownStarted || signal?.aborted) throw Object.assign(new Error("Recovery stopped"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
    publishInstallationSelection(allocated, result);
    selected = true;
    return { ...result, separateDataDirectory: allocated.dataDirectory, retainedOriginal: desktopDataDir };
  } finally {
    try { owner?.release(); }
    finally { if (!selected) dropRefusedSeparateInstallation(allocated); }
  }
}

/** MC63 (rv-restoreforget1 note 5): a separate restore refused or stopped before its selection was published (the worker refused, the
 * carry of the original's Forgets refused, the session ended) leaves a copy nothing opens, holding the backup's words, among them words
 * forgotten since. It is removed once its lease is released; a removal that fails is finished at the next start
 * (installation-selection.mjs discardSeparateInstallation). A copy whose selection may have been published is kept. */
function dropRefusedSeparateInstallation(allocated) {
  // Runs in a finally after the refusal: it never throws, so the owner sees the refusal that stopped the restore.
  try {
    const outcome = discardSeparateInstallation(allocated);
    if (outcome !== "kept" && typeof retainedSeparateDirectory === "string" && (retainedSeparateDirectory === allocated.container || retainedSeparateDirectory.startsWith(allocated.container + path.sep))) retainedSeparateDirectory = null;
  } catch (error) { console.warn(`[recovery] a refused separate restore's copy was not removed (${error?.code ?? error?.name ?? "error"})`); }
}

async function runEncryptedSeparateDesktopRecovery(parameters, plan) {
  if (!desktopRecoveryMode || desktopShutdownStarted || !desktopDataOwner) throw Object.assign(new Error("Recovery unavailable"), { code:"RECOVERY_OWNERSHIP_REQUIRED" });
  const originalOwner=desktopDataOwner, originalRoot=desktopDataDir;
  const originalIdentity=fs.lstatSync(originalRoot);
  const assertOriginalOwner=()=>{
    if(!desktopRecoveryMode||desktopShutdownStarted||desktopDataOwner!==originalOwner||desktopDataDir!==originalRoot||plan.originalRoot!==originalRoot)throw Object.assign(new Error("Recovery ownership changed"),{code:"RECOVERY_OWNERSHIP_REQUIRED"});
    const current=fs.lstatSync(originalRoot);
    if(!current.isDirectory()||current.isSymbolicLink()||current.dev!==originalIdentity.dev||current.ino!==originalIdentity.ino||fs.realpathSync(originalRoot)!==originalRoot)throw Object.assign(new Error("Recovery ownership changed"),{code:"RECOVERY_OWNERSHIP_REQUIRED"});
    originalOwner.utilityServerLeaseEnvironment();
  };
  assertOriginalOwner();
  await requireDesktopBackupTool();
  assertOriginalOwner();
  // This allocates only the exclusive container, not its data target.
  const allocated=allocateSeparateInstallation(plan);
  retainedSeparateDirectory=allocated.dataDirectory;
  let selected=false,owner=null;
  try {
    owner=acquireDataDirLease(allocated.dataDirectory);
    const result=await runDesktopRecovery("restore-encrypted-new",parameters,{owner,dataDirectory:allocated.dataDirectory});
    const {mergeOriginalMemoryDeletions}=await import(pathToFileURL(path.join(process.resourcesPath,"server","memory","restore.js")).href);
    assertOriginalOwner();
    owner.utilityServerLeaseEnvironment();
    // Both installations remain leased and their writers have exited. Carry
    // post-backup deletions into the paused target before selecting it.
    mergeOriginalMemoryDeletions(originalRoot,allocated.dataDirectory);
    assertOriginalOwner();
    owner.utilityServerLeaseEnvironment();
    // Selection binds to the validated paused projection's receipt, not to raw data.
    publishInstallationSelection(allocated,{...result,operation:"restore",sha256:result.archiveSha256});
    selected=true;
    return{...result,separateDataDirectory:allocated.dataDirectory,retainedOriginal:desktopDataDir};
  }finally{
    try{owner?.release();}
    finally{if(!selected)dropRefusedSeparateInstallation(allocated);}
  }
}

async function runDesktopRecovery(operation, parameters, separate = null) {
  const owner = separate?.owner ?? desktopDataOwner;
  const dataDirectory = separate?.dataDirectory ?? desktopDataDir;
  const archiveOnly = operation === "plan-restore" && canRestoreSeparateInstallation();
  if (!desktopRecoveryMode || desktopShutdownStarted || (!archiveOnly && (!owner || !dataDirectory))) throw Object.assign(new Error("Recovery unavailable"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
  // Bind the in-place choice before preview or writer shutdown can yield to a drive change.
  const inPlace = operation === "restore" && !separate;
  let originalIdentity;
  if ((operation === "plan-restore" && !archiveOnly) || inPlace) {
    const journal = dataDirLeasePaths(dataDirectory, "RESTORE_DATA_FOLDER_MISSING").leasePath + ".restore.json";
    if (fs.lstatSync(journal, { throwIfNoEntry: false }))
      throw Object.assign(new Error("INTERRUPTED_RESTORE_REQUIRES_ROLLBACK"), { code: "INTERRUPTED_RESTORE_REQUIRES_ROLLBACK" });
    const stat = fs.lstatSync(dataDirectory, { bigint: true, throwIfNoEntry: false });
    if (stat && owner === desktopSetupOwner) rememberDesktopFolder();
    originalIdentity = stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : owner === desktopSetupOwner ? "new" : null;
    if (!originalIdentity || (inPlace && parameters.originalIdentity !== originalIdentity))
      throw Object.assign(new Error("RESTORE_DATA_FOLDER_MISSING"), { code: "RESTORE_DATA_FOLDER_MISSING" });
  }
  const ageTool=operation.includes("encrypted")?await requireDesktopBackupTool():null;
  if (!desktopRecoveryMode || desktopShutdownStarted || (!separate && (owner !== desktopDataOwner || dataDirectory !== desktopDataDir))) throw Object.assign(new Error("Recovery ownership changed"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
  if(operation.includes("encrypted")&&(!ageTool||typeof parameters.readIdentity!=="function"))throw Object.assign(new Error("BACKUP_UNAVAILABLE"),{code:"BACKUP_UNAVAILABLE"});
  const args = operation === "backup-encrypted" ? ["backup-encrypted","--data-dir",dataDirectory,"--output",parameters.output,"--age-tool",ageTool,"--recipient",parameters.recipient,"--credential-policy","preserve-in-encrypted-fidelity"]
    : operation === "inspect-encrypted" ? ["inspect-encrypted","--archive",parameters.archive,"--age-tool",ageTool,"--data-dir",dataDirectory]
    : operation === "restore-encrypted-new" ? ["restore-encrypted-new","--data-dir",dataDirectory,"--archive",parameters.archive,"--sha256",parameters.sha256,"--age-tool",ageTool]
    : operation === "plan-restore" ? ["plan-restore", "--archive", parameters.archive]
    : operation === "review" ? ["review", "--data-dir", dataDirectory]
    : operation === "activate" ? ["activate", "--data-dir", dataDirectory, "--review-hash", parameters.reviewHash, ...(parameters.acknowledgedNotice === true ? ["--acknowledge-notice", "yes"] : [])]
    : operation === "backup" ? ["backup", "--data-dir", dataDirectory, "--output", parameters.output]
    : operation === "restore" ? ["restore", "--data-dir", dataDirectory, "--archive", parameters.archive, "--sha256", parameters.sha256, "--target", separate ? "new" : originalIdentity]
    : operation === "rollback" ? ["rollback", "--data-dir", dataDirectory]
    : operation === "memory-downgrade" ? ["memory-downgrade", "--data-dir", dataDirectory, "--to", parameters.to] : null;
  if (!args || args.some(value => typeof value !== "string" || !value)) throw Object.assign(new Error("Invalid recovery request"), { code: "INVALID_RECOVERY_REQUEST" });
  if(operation==="backup-encrypted"&&parameters.maxBytes!==undefined){
    if(!Number.isSafeInteger(parameters.maxBytes)||parameters.maxBytes<1||parameters.maxBytes>MAX_BACKUP_BYTES||!Number.isSafeInteger(parameters.maxDurationMs)||parameters.maxDurationMs<1000||parameters.maxDurationMs>MAX_BACKUP_DURATION_MS)throw new Error("INVALID_BACKUP_BUDGET");
    args.push("--max-bytes",String(parameters.maxBytes),"--max-duration-ms",String(parameters.maxDurationMs));
  }
  await awaitOwnedWork(desktopStartup.catch(() => {}), "Desktop startup has not settled");
  // As in cleanupDesktopForExit: the harness exit below must not restart the win32 computer-use driver before stopCua.
  beginCuaShutdown();
  if ([...ownedServerChildren].some(child => child.recovery)) throw refusal("RECOVERY_OWNERSHIP_REQUIRED");
  await awaitOwnedWork(Promise.all([...ownedServerChildren].map(child => child.stop())), "Owned writers have not exited", SERVER_CHILD_STOP_TIMEOUT_MS);
  serverProc = null;
  await awaitOwnedWork(Promise.allSettled([...credentialWrites]), "Credential writes have not settled");
  await awaitOwnedWork(Promise.all([...companionStarts]), "Companion startup has not settled");
  await awaitOwnedWork(stopDesktopCompanion({ remember: false }), "Companion has not stopped");
  await awaitOwnedWork(Promise.all([...browserLifecycleCleanups.values()]), "Browser cleanup has not settled");
  browserSurface?.closeAll();
  await awaitOwnedWork(browserHost?.stop() ?? Promise.resolve(), "Browser host has not stopped");
  await awaitOwnedWork(cuaReady, "Computer-use startup has not settled");
  await awaitOwnedWork(stopCua(), "Computer-use cleanup has not completed");
  if (desktopShutdownStarted || (!archiveOnly && !owner) || (archiveOnly && !canRestoreSeparateInstallation())) throw Object.assign(new Error("Recovery unavailable"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
  // The writers of the selected copy have exited: its Forgets go to the folder the Undo hands the next start to, before anything moves.
  const forgetsCarried = operation === "rollback" && !separate && desktopSelectionActive ? await carryUndoneSelectionForgets(dataDirectory) : false;
  const env = { MURAGE_RESOURCES_PATH: process.resourcesPath }; // where the packaged worker finds the native addon
  for (const key of ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TMPDIR", "TEMP", "TMP"]) if (process.env[key] !== undefined) env[key] = process.env[key];
  if (operation !== "plan-restore") Object.assign(env, owner.utilityServerLeaseEnvironment());
  // The proof rollbackInstallationRestore asks of a separate installation's Undo (hadOriginal=false): its Forgets are in the original now.
  if (forgetsCarried === true) env.MURAGE_RECOVERY_FORGETS_CARRIED = "1";
  if (desktopShutdownStarted || [...ownedServerChildren].some(child => child.recovery)) throw refusal("RECOVERY_OWNERSHIP_REQUIRED");
  let writer;
  try { const work = runInstallationRecoveryWorker({
    fork: (entry, argv, options) => utilityProcess.fork(entry, [...argv], withHideInherit(options)),
    entry: path.join(process.resourcesPath, "server", "installation-recovery-worker.js"),
    args, env, track: proc => (writer = trackOwnedServerChild(proc)),
    ...(operation.includes("encrypted") ? {readIdentity:parameters.readIdentity} : {}),
    ...(operation==="backup-encrypted"&&parameters.maxDurationMs!==undefined?{timeoutMs:parameters.maxDurationMs+30_000}:{}),
    ...(operation==="backup-encrypted"&&typeof parameters.onProgress==="function"?{onProgress:parameters.onProgress}:{}),
  });
    // Quit joins the private reply within its stop budget.
    if (writer) {
      writer.recovery = work;
      writer.writing = operation.startsWith("backup") ? "your backup" : "recovery";
    }
    const result = await work;
    if (inPlace && originalIdentity === "new") rememberDesktopFolder();
    if (operation === "plan-restore" && originalIdentity) return { ...result, originalIdentity };
    // Undoing the restore of a separate installation leaves nothing for the
    // selection to open: hand the next start back to the original (D2).
    if (operation === "rollback" && !separate && desktopSelectionActive && result?.status === "rolled-back") {
      // A later restore made inside the selected copy was undone, not the copy's own: the copy stays the installation (MC63 n1c).
      if (retireUndoneInstallationSelection(app.getPath("userData"), desktopRequestedDataDir, dataDirectory, result.receipt) === "kept") return { ...result, selectionKept: true };
      desktopSelectionActive = false;
      return { ...result, opensNext: desktopRequestedDataDir };
    }
    return result;
  } catch(error) {
    if((process.platform==="win32"||error?.code==="AGE_PROCESS_CLOSE_UNCONFIRMED")&&typeof error?.retainedDirectory==="string"&&error.retainedDirectory.length<=8192)retainedSeparateDirectory=error.retainedDirectory;
    throw error;
  }
}

/** Undoing the restore of a separate installation hands the next start back to the original folder (D2). A Forget the owner made in the
 * selected copy lives in its ledger alone, so it is carried into the original first, by the rule an Undo in place follows (rv-memgate1o
 * item 5, server/memory/restore.ts carryRestoredMemoryDeletions): only rows the original lacks, applied there. The original is not this
 * start's folder: it is claimed under its own lease only when it lacks a row. When the rows cannot be carried (the selected copy's ledger
 * stays busy, or is damaged after it was approved; the original is held by another start or cannot take them) the Undo is refused,
 * RESTORE_ROLLBACK_FAILED before anything moves. The same lease covers the core's Forget carry. */
/* A review marker that cannot be read counts as approved: a damaged ledger in a copy that may have run then refuses instead of losing its Forgets.
 * A block comment: electron/backup-tool-capability.node-test.mjs cuts runDesktopRecovery at the next "\nfunction " and wraps it in (). */
function approvedOrUnknown(selected) { try { return readRestoreReview(selected)?.status !== "review-required"; } catch { return true; } }
async function carryUndoneSelectionForgets(selected) {
  const original = desktopRequestedDataDir;
  if (!original || original === selected || selected !== desktopDataDir) throw Object.assign(new Error("Recovery ownership changed"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
  const { carryRestoredMemoryDeletions, carryCoreForgets, claimWithForgetStamp, coreForgetsRefusal } = await import(pathToFileURL(path.join(process.resourcesPath, "server", "memory", "restore.js")).href);
  if (desktopShutdownStarted || !desktopSelectionActive || desktopDataDir !== selected) throw Object.assign(new Error("Recovery unavailable"), { code: "RECOVERY_OWNERSHIP_REQUIRED" });
  let held;
  // H211 (b2) S4: the first claim also gives the original a fresh Forget stamp, before any Forget is written there
  const claimOriginal = claimWithForgetStamp(original, () => { held ??= acquireDataDirLease(original); });
  try {
    carryRestoredMemoryDeletions(selected, original, { activated: approvedOrUnknown(selected), claimOriginal });
    try { carryCoreForgets(selected, original, claimOriginal); }
    catch (cause) { throw coreForgetsRefusal(cause); }
  } finally {
    try { held?.release(); }
    catch (cause) { throw Object.assign(new Error("Could not release the original installation", { cause }), { code: "RESTORE_ROLLBACK_FAILED", path: "messages.db" }); }
  }
  return true;
}

function sendWhenLoaded(channel,payload,onSent){
  const win=mainWindow;if(!win||win.isDestroyed())return;
  const send=()=>{
    if(win.isDestroyed())return;
    if(payload===undefined)win.webContents.send(channel);
    else win.webContents.send(channel,payload);
    onSent?.();
  };
  // Tray and inbox events wait, queued, until the window is showing the app (a 503 setup page would swallow them).
  if(appReadiness.ready(win.webContents)&&!win.webContents.isLoadingMainFrame())send();else appReadiness.defer(win.webContents,send);
}
function openTarget(target){sendWhenLoaded("tray:open",target);}
/** The tray menu's reads and answers: the desktop surface, like the app. */
async function harnessResponse(route,body){
  if(!serverReady||!desktopSurfaceSecret||desktopShutdownStarted)throw new Error("Murage is not ready yet.");
  return fetch(`http://127.0.0.1:${SERVER_PORT}${route}`,{method:body===undefined?"GET":"POST",
    headers:{"content-type":"application/json","x-murage-surface":"desktop","x-murage-surface-secret":desktopSurfaceSecret},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(5000),redirect:"error"});
}
async function harnessJson(route,body){
  const response=await harnessResponse(route,body);
  const value=await response.json().catch(()=>null);
  if(!response.ok)throw Object.assign(new Error(typeof value?.error==="string"?value.error:"Murage could not do that."),{status:response.status});
  return value;
}
// The tray's Inbox change watcher (electron/inbox-watch.mjs), bound to this
// process's server port and desktop surface proof.
const watchTrayInbox=onChange=>watchInboxChanges(change=>{attentionMain?.reconcile();if(change?.connected===true){void attentionMain?.previewsCheck("local");attentionMain?.trayConnected();}void attentionSurfaces?.sync();onChange(change);},{
  onFrame:frame=>{attentionMain?.watcherFrame(frame);attentionSurfaces?.botFrame(frame);},
  ready:()=>serverReady&&Boolean(desktopSurfaceSecret)&&!desktopShutdownStarted,
  url:()=>`http://127.0.0.1:${SERVER_PORT}/api/events?screens=off`,
  headers:()=>({accept:"text/event-stream","x-murage-surface":"desktop","x-murage-surface-secret":desktopSurfaceSecret}),
});
function closeMessage(){
  try{
    const code=desktopStepUpLanguage({system:systemLanguage(),readDesktopConfig:()=>fs.readFileSync(path.join(ownedDesktopDataDir(),"config.json"),"utf8")});
    const message=JSON.parse(fs.readFileSync(new URL(`../src/locales/${code}.json`,import.meta.url),"utf8"))["startup.close"];
    if(message)return message;
  }catch{ /* fall back to English */ }
  return "Murage keeps running. Use the tray or menu bar to open it or quit.";
}
function initializeBackgroundLifecycle(){
  const profileDir=desktopDataDir??(process.env.MURAGE_DATA_DIR&&process.env.MURAGE_USER_DATA?fs.realpathSync(process.env.MURAGE_DATA_DIR):null);
  const preferenceFile=profileDir?path.join(profileDir,"startup-background.json"):null;
  const primaryPath=path.join(app.getPath("home"),".murage");
  // A Mac sign-in item carries no folders, so only the installation in the default ones may register it.
  // Sign-in startup asks for the folder this start was asked for: a restored copy opens through its selection, and an Undo leads back to the original.
  const loginDir=desktopRequestedDataDir??profileDir;
  const login=createBackgroundLogin({platform:process.platform,app,installed:app.isPackaged,previousProfileDirs:profileDir?[loginCopyDir,profileDir,...recordedPreviousDataRoots(profileDir)].filter(dir=>dir&&dir!==loginDir):[],primaryProfile:process.env.MURAGE_USER_DATA===undefined&&loginDir===(fs.existsSync(primaryPath)?fs.realpathSync(primaryPath):primaryPath),profileDir:loginDir,userDataDir:app.getPath("userData"),executable:process.env.APPIMAGE??app.getPath("exe"),autostartDir:path.join(path.isAbsolute(process.env.XDG_CONFIG_HOME??"")?process.env.XDG_CONFIG_HOME:path.join(app.getPath("home"),".config"),"autostart")});
  void login.reconcile().catch(()=>console.warn("Sign-in startup needs review after the data folder moved."));
  const automation=async(paused)=>{
    if(!serverReady||!desktopSurfaceSecret)throw new Error("Automatic-work controls are unavailable until the desktop server is ready.");
    const response=await fetch(`http://127.0.0.1:${SERVER_PORT}/api/automation-admission`,{method:paused===undefined?"GET":"POST",headers:{"content-type":"application/json","x-murage-surface":"desktop","x-murage-surface-secret":desktopSurfaceSecret},...(paused===undefined?{}:{body:JSON.stringify({paused})}),signal:AbortSignal.timeout(5000),redirect:"error"});
    if(!response.ok)throw new Error("Automatic-work settings could not be confirmed.");
    const value=await response.json();if(typeof value.paused!=="boolean")throw new Error("Automatic-work status is unavailable.");workKeepAwake.seen(value.working);return value;
  };
  const refreshPhones=()=>{
    workKeepAwake.tick();
    if(!companionRunning()||desktopShutdownStarted)return;
    const generation=companionLaunchGeneration;
    void companionState().then(state=>{
      if(generation===companionLaunchGeneration)syncCompanionKeepAwake(state);
    }).catch(()=>syncCompanionKeepAwake(false));
  };
  for(const event of ["on-ac","on-battery","resume"])powerMonitor.on(event,refreshPhones);
  let lastNeedsYou=0;
  backgroundLifecycle=createBackgroundLifecycle({platform:process.platform,login,window:()=>mainWindow,isQuitting:()=>desktopShutdownStarted,serviceReady:()=>serverReady,
    expectPhones:companionEnabledAtRest(),refreshPhones,
    preferencesWritable:()=>Boolean(preferenceFile),
    loadPreferences:()=>{try{if(!preferenceFile)return {};const stat=fs.lstatSync(preferenceFile);if(!stat.isFile()||stat.size>8192)throw Error();return JSON.parse(fs.readFileSync(preferenceFile,"utf8"));}catch(error){return error.code==="ENOENT"?{}:{keepRunning:false,loginChoice:"system"};}},
    savePreferences:value=>{if(!preferenceFile)throw new Error("An owned installation is required to save startup settings.");if(app.isPackaged)ownedDesktopDataDir();const temporary=`${preferenceFile}.${process.pid}.tmp`;fs.writeFileSync(temporary,JSON.stringify(value),{mode:0o600});fs.renameSync(temporary,preferenceFile);},
    dockAvailable:()=>process.platform==="darwin"&&app.dock?.isVisible()===true,
    createTray:onOpen=>{const tray=new Tray(trayImage(false));tray.setToolTip("Murage");tray.on("click",onOpen);trayIcon=tray;return tray;},
    // S6: the tray panel (built on first use) and the device's tray preference. Off, a tray click opens the window as before.
    trayPanel:attentionSurfaces?.trayPanel,trayPanelOn:()=>notifySurfaces?.get()?.surfaces?.tray===true,
    presentTray:(()=>{let shown=null;return(tray,view)=>{
      tray.setToolTip(view.tooltip);
      if(process.platform==="darwin")tray.setTitle(view.title);
      else if(shown!==view.attention){tray.setImage(trayImage(view.attention));shown=view.attention;}
    };})(),
    harness:{get:route=>harnessJson(route),post:(route,body)=>harnessJson(route,body)},
    watch:watchTrayInbox,
    openTarget,
    checkForUpdates:app.isPackaged?()=>{checkForUpdatesNow();}:undefined,
    // With a panel the menu is built and RETURNED unattached (a right click pops it up); without, it is attached as before.
    setTrayMenu:(tray,items,{manual=false}={})=>{const menu=Menu.buildFromTemplate(items);if(!manual)tray.setContextMenu(menu);return menu;},
    probeTray:tray=>process.platform==="linux"?linuxTrayHostAvailable(execFileInherited):(()=>{try{const bounds=tray.getBounds();return bounds.width>0&&bounds.height>0;}catch{return false;}})(),
    openWindow:()=>{if(pendingSwap&&!pendingSwap.done){pendingSwap.wantVisible=true;pendingSwap.wantFocus=true;const old=pendingSwap.old;if(!old.isDestroyed()){if(old.isMinimized())old.restore();old.show();old.focus();}return;}const win=mainWindow&&!mainWindow.isDestroyed()?mainWindow:createWindow();if(win.isMinimized())win.restore();win.show();win.focus();},
    openInbox:()=>sendWhenLoaded("startup-background:open-inbox"),
    explainClose:async win=>{
      const options={type:"info",title:"Murage",message:closeMessage()};
      if(win)await dialog.showMessageBox(win,options);else await dialog.showMessageBox(options);
    },
    automationStatus:()=>automation(),setAutomationsPaused:paused=>automation(paused),quit:requestOwnerQuit,
    onChange:(state,win=mainWindow)=>{applyUnreadBadge();badgeSurfaces?.refreshMenu(badgeMenuState());
      const needsYou=backgroundLifecycle.summary()?.needsYou??0;
      if(process.platform==="darwin"&&lastNeedsYou!==needsYou){lastNeedsYou=needsYou;void attentionSurfaces?.sync();}
      if(win&&!win.isDestroyed())win.webContents.send("startup-background:changed",state);
    },
    onError:error=>{slog(`startup/background: ${error.message}`);},
  });
  return {lifecycle:backgroundLifecycle,login};
}
function backgroundForEvent(event){
  if(!mainWindow||mainWindow.isDestroyed()||event.sender!==mainWindow.webContents||event.senderFrame!==event.sender.mainFrame||new URL(event.senderFrame.url).origin!==rendererOrigin()||!backgroundLifecycle)throw new Error("Startup settings are available only in the main Murage window.");
  return backgroundLifecycle;
}
ipcMain.handle("startup-background:status",event=>backgroundForEvent(event).status());
ipcMain.handle("startup-background:update",async(event,patch)=>{const state=await backgroundForEvent(event).update(patch);workKeepAwake.tick();return state;});
// Device notification surfaces: the main window only (local-only class); one key per set, validated in main.
const notifySurfacesForEvent=()=>{initializeNotifySurfaces();return notifySurfaces;};
ipcMain.handle("notify-surfaces:get",()=>notifySurfacesForEvent().get());
ipcMain.handle("notify-surfaces:set",async(_event,key,value)=>{
  const prefs=notifySurfacesForEvent();
  if(key!=="shortcut"&&key!=="surfaces.shortcut"){const state=prefs.set(key,value);refreshBadgePreferences();return state;}
  const owner=await initializeGlobalShortcut(),before=prefs.get();
  let result;
  if(key==="shortcut")result=value===null?owner.sync(null):owner.trySet(value);
  else if(value===true)result=owner.trySet(before.shortcut);
  else if(value===false)result=owner.sync(null);
  else return {ok:false,reason:"invalid"};
  if(!result.ok)return result;
  try{
    const state=prefs.set(key,value);
    // Recording tests the key even when the surface is off; enabling the row activates it.
    if(!state.surfaces.shortcut||state.shortcut===null)owner.sync(null);
    refreshBadgePreferences();
    return state;
  }catch(error){
    const restored=owner.sync(before.surfaces.shortcut?before.shortcut:null);
    if(!restored.ok)owner.sync(null);
    throw error;
  }
});
ipcMain.handle("notify-surfaces:reset",()=>{
  const state=notifySurfacesForEvent().reset();
  shortcutOwner?.sync(null);
  refreshBadgePreferences();
  return state;
});
// The Mac permission prompt, asked only from the first-run chooser's Continue click (design 3.1); nothing to ask on other systems.
ipcMain.handle("notify-surfaces:ensure-permission",async()=>{notifySurfacesForEvent();if(process.platform!=="darwin")return{authorized:true};try{const result=await notificationAuthorization.ensure();return{authorized:result?.authorized===true};}catch{return{authorized:false};}});
ipcMain.handle("notify-surfaces:capabilities",async()=>{
  const caps=notifyCapabilities({platform:process.platform,env:process.env,trayHost:process.platform==="linux"?await linuxTrayHostAvailable(execFileInherited).catch(()=>null):null,tray:trayIcon,screen});
  const owner=await initializeGlobalShortcut();
  if(owner.status().disabledReason)caps.surfaces.shortcut={available:false,reason:"portal-needed"};
  return caps;
});

// The origin the owned main window should show, read lazily because the
// packaged server port is chosen at boot. null (never trusted) if unparsable.
function trustedRendererOrigin() {
  return mainRendererOrigin({ packaged: app.isPackaged, serverPort: SERVER_PORT, devUrl: DEV_URL });
}

function ownedMainContents() {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
}

let lastDesktopInput=0;
app.on("web-contents-created",(_event,contents)=>{
  contents.on("before-input-event",()=>{lastDesktopInput=Date.now();});
  const pageGone=()=>{
    if(recordingOwner!==contents)return;
    recordingOwner=undefined;
    void reportNativeHelperStop("recorder",stopRecorder()).catch(()=>{});
  };
  contents.on("did-navigate",pageGone);
  contents.on("render-process-gone",pageGone);
  contents.on("destroyed",pageGone);
});
function createWindow({quiet=false,url=null}={}) {
  if (app.isPackaged && desktopRecoveryMode) return showDesktopRecovery();
  const primary = screen.getPrimaryDisplay();
  const displays = [primary, ...screen.getAllDisplays().filter((display) => display.id !== primary.id)];
  const restored = resolveWindowState(readWindowState(), displays.map((display) => display.workArea));
  // The palette the last session resolved, or — on a genuinely first run — what
  // the OS is doing right now, which is also what the renderer's "auto" default
  // will resolve to. Either way the very first frame is the right colour.
  persistedSkin = readPersistedSkin() ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light");
  const rendererOrigin = trustedRendererOrigin();
  const win = new BrowserWindow({
    ...restored.bounds,
    minWidth: 900,
    minHeight: 600,
    // Shown immediately. This used to stay hidden on Windows until the
    // `desktop:skin` handshake recoloured the native caption overlay — but that
    // handler never called show(), nothing ever calls setTitleBarOverlay, and
    // windowChromeOptions() returns {} on Windows, so there was no overlay to
    // wait for and every Windows cold start sat invisible for the full 5s
    // fallback. Hidden now for a different reason: on macOS the window used to
    // appear seconds before its page could paint (measured 9 s of black on
    // mobile.29), so the startup progress box stays up until the first paint
    // and the window appears with content in it.
    show: false,
    icon: APP_ICON,
    backgroundColor: skinChrome(persistedSkin).color,
    autoHideMenuBar: process.platform !== "darwin",
    ...windowChromeOptions(process.platform),
    webPreferences: {
      contextIsolation: true,
      preload: path.join(__dirname, "preload.cjs"),
      // The preload exposes the bridge only on this origin (B6).
      additionalArguments: [...rendererOriginArguments(trustedRendererOrigin()), ...(cloudHome ? ["--murage-cloud=1"] : []), ...(cloudHome && cloudDesktopGrants ? ["--murage-desktop-grants=1"] : []), ...(process.mas || process.windowsStore ? ["--murage-store=1"] : [])],
    },
  });
  // The origin this window was created for: its preload's bridge belongs to that origin only (B6, followRestartedServer).
  win.murageRendererOrigin = rendererOrigin;
  mainWindow = win;
  win.on("focus", () => cloudLive.probeOnFocus());
  win.webContents.on("did-finish-load", () => startupIpc.deliver());
  desktopMark("window.created");
  win.once("ready-to-show", () => { desktopMark("window.ready-to-show"); noteVersionStarted({ userData: () => app.getPath("userData"), appVersion: () => app.getVersion() }); });
  // The fourth segment belongs to the first paint. The upgrade view keeps its own timing.
  if (startupSplash) {
    if (startupSplash.stoppedFrame) win.once("show", startupSplash.stoppedFrame.destroy);
    if (startupSplash.upgrading) startupSplash.stage("ready");
    else win.once("ready-to-show", () => { if (mainWindow === win) startupSplash?.stage("ready"); });
    if (quiet) win.once("ready-to-show", closeStartupSplash);
  }
  if (!quiet) {
    pendingRevealWindows.add(win);
    // A swap takes the reveal over by removing the window from the set.
    const reveal = () => {
      if (!pendingRevealWindows.has(win) || win.isDestroyed()) return;
      pendingRevealWindows.delete(win);
      if (restored.maximized) win.maximize();
      win.show();
      desktopMark("splash.handoff");
      closeStartupSplash();
    };
    // The splash decides when: at once if it was never drawn (a fast start), else after its minimum dwell and any fade in progress.
    // A window that is closed or swapped while that is pending is dropped by reveal's own checks above.
    win.once("ready-to-show", () => {
      const splash = startupSplash;
      if (splash && typeof splash.whenRevealable === "function") splash.whenRevealable(reveal); else reveal();
    });
  }
  win.deferSettingsClose = guardSettingsWindowClose(win, {
    canAsk: frame => !desktopShutdownStarted && !quitRequested && !!rendererOrigin && frame.origin === rendererOrigin,
    channel: () => new MessageChannelMain(),
  });
  win.prependListener("close", event => {
    if (!win.deferSettingsClose(event, backgroundLifecycle?.keepAliveWithoutWindows())) backgroundLifecycle?.handleClose(event);
  });
  if (process.platform === "darwin") {
    win.on("enter-full-screen", () => win.webContents.send("desktop:window-chrome", "native"));
    win.on("leave-full-screen", () => win.webContents.send("desktop:window-chrome", "mac-inset"));
  }
  attachUpdaterWindow(win);
  // Browser execution and viewing are owned by the unified harness engine.
  installWindowStatePersistence(win);
  applyUnreadBadge(win);
  win.once("closed", () => {
    if (mainWindow !== win) return;
    mainWindow = null;
    // Closed before its first paint: the reveal never runs, so the splash goes
    // here and the normal last-window rule decides whether Murage quits.
    startupSplashClosing = false;
    closeStartupSplash({ afterMainWindowClosed: true });
  });

  // Popups never open inside Murage. Credential-free http(s) links go to the
  // default browser; the startup error page's own server-log link opens that
  // one file. Everything else is refused (S1-T2, adapted from OpenMausBot #986).
  win.webContents.setWindowOpenHandler(createMainWindowOpenHandler({
    openExternal: (url) => osShell.openExternal(url),
    openDiagnosticsLog: async () => {
      const error = await osShell.openPath(path.join(LOG_DIR, "server.log"));
      if (error) throw new Error("DIAGNOSTICS_UNAVAILABLE");
    },
    currentUrl: () => (win.isDestroyed() ? "" : win.webContents.getURL()),
    trustedOrigin: () => trustedRendererOrigin(),
    errorPageUrl: () => lastErrorPageUrl,
    warn: (message) => console.warn(`[external-link] ${message}`),
  }));
  // The privileged preload must never end up on another origin (B6). A link
  // that would navigate the app away opens in the default browser when it is
  // a credential-free web address; anything else, and every main-frame
  // redirect off the renderer origin, is refused.
  const navigationGuard = createMainNavigationGuard({
    origin: trustedRendererOrigin,
    openExternal: (url) => osShell.openExternal(url),
    warn: (message) => console.warn(`[navigation] ${message}`),
  });
  win.webContents.on("will-navigate", navigationGuard.willNavigate);
  win.webContents.on("will-redirect", navigationGuard.willRedirect);
  appReadiness.track(win.webContents);
  rendererSessions.track(win.webContents);
  // A window left on Chromium's error document (the setup page's refresh met a dead server) reloads once the server answers: decided
  // level-triggered from the live committed document, never from failure events (WIN-NOROUTE-1019 S7, A15).
  loadFailureRecoveries.set(win.webContents, attachLoadFailureRecovery(win.webContents, {
    origin: () => trustedRendererOrigin(),
    inspect: () => inspectMainDocument(win.webContents),
    readiness: () => appReadiness.stateOf(win.webContents),
    busy: () => mainRendererRecovering,
    quitting: () => desktopShutdownStarted || win.isDestroyed(),
    documentHref: () => win.webContents.mainFrame.executeJavaScript("location.href", false),
    healthy: async () => {
      const res = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/health`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    },
    reload: (target) => {
      if (win.isDestroyed()) return;
      // A window created for another port has no bridge on this one: it is replaced, never reloaded there.
      if (app.isPackaged && win === mainWindow && win.murageRendererOrigin !== trustedRendererOrigin()) { followRestartedServer(); return; }
      void win.loadURL(target).catch(() => {});
    },
    log: slog,
  }));
  win.webContents.on("did-finish-load", () => { deliverPackageInstall(win); cloudLinks.drain(); appReadiness.flush(win.webContents); });
  win.webContents.on("did-finish-load", () => flushCloudLinkEvent(win));

  // A renderer crash used to leave NO trace anywhere. RootErrorBoundary logs
  // "Murage failed to render" to the renderer console, and the renderer
  // console is not the terminal -- so a black window was the only artefact a
  // developer or a packaged user ever saw. That is the exact mystery the
  // boundary's own header comment says it exists to prevent, undone one
  // process boundary later.
  //
  // Errors and warnings only: forwarding `info` would tee every log the app
  // makes into the terminal it was never written for.
  win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    if (level < 2) return;
    // Call diagnostics are counts and states only; keep them in call-trace.log
    // (a Finder-launched app discards stderr).
    if (writeCallTrace(message)) return;
    console.error(`[renderer] ${message}${sourceId ? ` (${sourceId}:${line})` : ""}`);
  });
  const rendererRecovery = createRendererRecovery({
    quitting: () => desktopShutdownStarted || win.isDestroyed(),
    serverState: () => (app.isPackaged ? serverLifecycleState.state : "running"),
    documentHref: () => win.webContents.mainFrame.executeJavaScript("location.href", false),
    healthy: async () => {
      if (!app.isPackaged) return true;
      const res = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/health`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    },
    showReconnecting: () => { if (!win.isDestroyed()) void win.loadURL(splashPage({ dark: nativeTheme.shouldUseDarkColors, line: RECONNECTING_LINE })).catch(() => {}); },
    load: () => {
      mainRendererRecovering = false;
      if (win.isDestroyed()) return;
      // A window whose GPU process died with it stays black on macOS even after
      // a reload (measured: page running, nothing painted); a fresh window paints.
      if (win === mainWindow && Date.now() - gpuLostAt < GPU_LOSS_REPLACE_WINDOW_MS && lastWindowReplaceAt < gpuLostAt && replaceMainWindow("gpu-lost")) return;
      if (app.isPackaged && win === mainWindow && win.murageRendererOrigin !== trustedRendererOrigin()) { followRestartedServer(); return; }
      void win.loadURL(app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : DEV_URL).catch(() => {});
    },
    showRecovery: () => { showDesktopRecovery("STARTUP_FAILED"); },
    log: slog,
  });
  // The renderer dying outright -- OOM, a GPU fault, a killed process. Same
  // symptom as a render throw (black window), completely different cause, and
  // previously indistinguishable from it.
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error(`[renderer] process gone: ${details.reason} (exitCode ${details.exitCode})`);
    if (win === mainWindow) mainRendererRecovering = true;
    void rendererRecovery.onGone(details).catch((error) => slog(`renderer recovery threw ${error?.message ?? error}`)).finally(() => { mainRendererRecovering = false; });
  });
  // The dev server being down is the other black-window cause, and it is the
  // one that has actually bitten: Electron loads DEV_URL once and never
  // retries, so a vite that died during sleep leaves a window with nothing in
  // it and no message.
  win.webContents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    console.error(`[renderer] failed to load ${failedUrl}: ${description} (${code})`);
  });

  // Native context menu for text inputs — without this, right-click does
  // nothing in the Electron window (no Cut/Copy/Paste/Select All).
  win.webContents.on("context-menu", async (_event, params) => {
    // nothing actionable here — no menu at all, rather than a wall of
    // disabled items
    if (!params.isEditable && !params.linkURL && !params.misspelledWord && !params.selectionText) return;
    const menuItems = [];
    if (params.misspelledWord) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
        menuItems.push({
          label: suggestion,
          click: () => win.webContents.replaceMisspelling(suggestion),
        });
      }
      if (menuItems.length) menuItems.push({ type: "separator" });
    }
    if (params.linkURL) {
      menuItems.push(
        { label: "Copy Link", click: () => { clipboard.writeText(params.linkURL).catch(() => {}); } },
        { type: "separator" },
      );
    }
    menuItems.push(
      { label: "Undo", role: "undo", enabled: params.editFlags.canUndo },
      { label: "Redo", role: "redo", enabled: params.editFlags.canRedo },
      { type: "separator" },
      { label: "Cut", role: "cut", enabled: params.editFlags.canCut },
      { label: "Copy", role: "copy", enabled: params.editFlags.canCopy },
      await pasteMenuItem(params, clipboard, win.webContents),
      { label: "Paste and Match Style", role: "pasteAndMatchStyle", enabled: params.editFlags.canPaste },
      { type: "separator" },
      { label: "Select All", role: "selectAll", enabled: params.editFlags.canSelectAll },
    );
    // The paste probe awaits the clipboard (Electron 45), so the window may be gone by now.
    if (win.isDestroyed()) return;
    Menu.buildFromTemplate(menuItems).popup({ window: win, frame: params.frame });
  });

  // Packaged CI smoke hook. It validates the real renderer/preload bridge and
  // same-origin embedded server, then follows the normal window-close path.
  // No debugging port or sandbox override is needed.
  if (process.env.MURAGE_SMOKE_TEST === "1") {
    win.webContents.once("did-finish-load", async () => {
      try {
        const result = await win.webContents.executeJavaScript(`
          (async () => {
            if (!window.muragebox?.getCapabilities) throw new Error("desktop preload bridge is unavailable");
            let crashPromise = null;
            if (${JSON.stringify(process.env.MURAGE_SMOKE_CUA === "1")}) {
              crashPromise = new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                  unsubscribe?.();
                  reject(new Error("timed out waiting for CUA crash invalidation"));
                }, 10000);
                const unsubscribe = window.muragebox.onCapabilitiesChanged((next) => {
                  if (next.localComputer.reasonCode !== "daemon-exited") return;
                  clearTimeout(timeout);
                  unsubscribe();
                  resolve(next.localComputer.reasonCode);
                });
              });
            }
            const [initialCapabilities, healthResponse] = await Promise.all([
              window.muragebox.getCapabilities(),
              fetch("/api/health"),
            ]);
            if (!healthResponse.ok) {
              throw new Error(\`health request failed: \${healthResponse.status} \${healthResponse.statusText}\`);
            }
            const health = await healthResponse.json();
            let capabilities = initialCapabilities;
            let cuaCrashReason = null;
            let cuaRetryStatus = null;
            if (crashPromise) {
              if (!initialCapabilities.localComputer.available) {
                throw new Error("CUA was not ready before the simulated crash");
              }
              cuaCrashReason = await crashPromise;
              cuaRetryStatus = await window.muragebox.localControl.retry();
              capabilities = await window.muragebox.getCapabilities();
            }
            return {
              initialCapabilities,
              capabilities,
              cuaCrashReason,
              cuaRetryStatus,
              health,
              desktopSurfaceSecretIssued: typeof window.muragebox.desktopSurfaceSecret === "string"
                && window.muragebox.desktopSurfaceSecret.length > 0,
              location: window.location.href,
              title: document.title,
            };
          })()
        `);
        const expectedLocation = `http://127.0.0.1:${SERVER_PORT}/`;
        if (result.location !== expectedLocation) {
          throw new Error(
            `unexpected packaged renderer URL: ${result.location} (expected ${expectedLocation})`,
          );
        }
        // B6: the owned-main gate must still issue the secret to the real
        // renderer's preload, or the app would look like a paired phone.
        if (!result.desktopSurfaceSecretIssued) {
          throw new Error("the desktop surface secret was not issued to the owned main window");
        }
        if (process.env.MURAGE_SMOKE_BUNDLED_CUA === "1") {
          const connection = await cuaReady;
          const expectedDriver = path.join(
            process.resourcesPath,
            "cua-x11-x64",
            "cua-driver",
          );
          let exactBundledPath = false;
          try {
            exactBundledPath =
              Boolean(connection?.driver?.path) &&
              fs.realpathSync(connection.driver.path) === fs.realpathSync(expectedDriver);
          } catch {}
          result.cuaRuntime = {
            driverSource: connection?.driver?.source,
            exactBundledPath,
            appImagePrivateStage:
              Boolean(process.env.APPIMAGE) &&
              connection?.driver?.path !== expectedDriver &&
              path.basename(path.dirname(connection?.driver?.path ?? "")).startsWith(
                APPIMAGE_CUA_STAGE_PREFIX,
              ),
            driverPath: connection?.driver?.path,
            driverVersion: connection?.driver?.version,
            daemonPid: connection?.daemon?.pid,
            socketPath: connection?.daemon?.socketPath,
            pidFile: connection?.daemon?.socketPath
              ? path.join(path.dirname(connection.daemon.socketPath), "driver.pid")
              : undefined,
            mcpEnv: connection?.mcp?.env,
          };
        }
        result.hardwareAccelerationAtStartup = linuxGpuAtStartup;
        result.hardwareAccelerationEnabled = app.isHardwareAccelerationEnabled();
        result.gpuAccess = await app.getGPUInfo("basic").then(
          () => "available",
          (error) => String(error?.message ?? error),
        );
        result.displayMediaRequests = displayMediaRequestCount;
        console.log(`[smoke] renderer-ready ${JSON.stringify(result)}`);
      } catch (error) {
        console.error(`[smoke] renderer-failed ${error?.stack ?? error}`);
      } finally {
        if (process.env.MURAGE_SMOKE_KEEP_OPEN !== "1") win.close();
      }
    });
  }

  if (app.isPackaged) {
    // A window that follows a moved engine opens at the chat it had (followRestartedServer), on this window's own origin only.
    const start = url && new URL(url).origin === rendererOrigin ? url : `http://127.0.0.1:${SERVER_PORT}`;
    win.loadURL(serverReady ? start : buildErrorPage({ allPortsOccupied: serverStartConflictOnly }));
  } else {
    win.loadURL(DEV_URL);
  }
  return win;
}

// Local-control screen preview — served from the main process so the Screen
// Recording permission prompt attributes to the app, never the server
ipcMain.handle("screen:frame", async () => {
  if (process.platform !== "darwin") return null;
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 1280, height: 800 },
  });
  return sources[0]?.thumbnail.toDataURL() ?? null;
});

// Onboarding permission checks. Status reads are free; the mic request
// pops the real TCC prompt attributed to the app.
//
// Screen Recording deliberately has NO request path here. On macOS 15+
// every pre-grant mechanism is broken: getMediaAccessStatus("screen")
// wraps CGPreflightScreenCaptureAccess, which caches per-process (stays
// "denied" for the whole session after the user grants); a helper child
// binary gets TCC-attributed to ITSELF on macOS 26, not the app, and
// plain executables no longer appear in the Settings pane at all; and
// Sequoia+ re-prompts periodically regardless, so a pre-grant expires.
// The one reliable path is the first real in-process capture
// (screen:frame above / getDisplayMedia via the handler below) — macOS
// prompts then, attributed correctly, at the moment of actual use. The
// perm:open-settings opens the exact Privacy pane as the repair path for denials.
// window.muragebox.copyText: write-only, text only, capped at 1 MB (clipboard-write.mjs).
ipcMain.handle("clipboard:write", (event, text) => writeClipboardText(event, text, {
  clipboard, window: mainWindow, origin: trustedRendererOrigin(),
}));

// Copy the engine command, then open a blank terminal. Renderer-controlled
// text must never become a process argument: the user reviews and pastes it.
// Returns false when the renderer should show the clipboard fallback.
ipcMain.handle("engine:open-terminal", async (_event, command) => {
  if (typeof command !== "string" || !command.trim()) return false;
  try { await clipboard.writeText(command); } catch { return false; }
  return openBlankTerminal();
});

ipcMain.handle("engine:open-setup-terminal", async (event, input) => {
  if (!BrowserWindow.fromWebContents(event.sender) || event.senderFrame !== event.sender.mainFrame
    || !input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !["instanceId", "action"].includes(key))
    || typeof input.instanceId !== "string" || input.instanceId.length > 180
    || !["install", "connect"].includes(input.action) || !desktopSurfaceSecret) return false;
  // Sign-in runs the recipe in a real terminal (A7, G4). Install still copies its command and opens a blank window.
  if (input.action === "connect") return localEngineLogin.openRecipeTerminal({ instanceId: input.instanceId });
  try {
    const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/engine-setup-command`, {
      method: "POST", headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret },
      body: JSON.stringify(input), signal: AbortSignal.timeout(10000), redirect: "error",
    });
    const result = await response.json();
    if (!response.ok || typeof result.command !== "string" || !result.command.trim() || result.command.length > 2000) return false;
    await clipboard.writeText(result.command);
    return openBlankTerminal();
  } catch { return false; }
});

// Engine sign-in on this computer (1.0.14). The recipe comes from the local server by instance id, never from a window.
const localEngineApi = async (path, body, { timeoutMs = 20000, signal } = {}) => {
  if (!desktopSurfaceSecret) throw new Error("not ready");
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await fetch(`http://127.0.0.1:${SERVER_PORT}${path}`, {
    method: body === undefined ? "GET" : "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};
const localEngineLogin = createLocalEngineLogin({
  api: localEngineApi, spawn: spawnInherited, native: nativeAddon, launchTerminal: (recipe) => launchRecipeTerminal(recipe, { native: nativeAddon }), log: slog,
  killTree: (child, signal) => {
    try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
  },
});
registerLocalEngineLoginIpc({ ipcMain, runner: localEngineLogin });

// OAuth/connect links are returned asynchronously, after Chromium's direct
// click gesture has ended. Opening them through window.open can therefore be
// rejected as a popup before setWindowOpenHandler ever sees the URL. Keep the
// renderer sandboxed and let the main process open only ordinary web links.
// A bot's working folder: the native picker, so the path is real and the
// user never types one. Returns null when they cancel.
ipcMain.handle("desktop:pick-folder", async (event, current) => {
  const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
  const result = await dialog.showOpenDialog(win, {
    title: "Choose a working folder",
    properties: ["openDirectory", "createDirectory"],
    ...(typeof current === "string" && current ? { defaultPath: current } : {}),
  });
  return result.canceled ? null : (result.filePaths[0] ?? null);
});

// One-click bug-report bundle. Secrets are never read; the report is
// redacted again on the way out (diagnostics.mjs). null means the user
// cancelled the save dialog.
// SE04 (the stopped banner's Open log) and SE06 (the computer-limit list and Remove): electron/repair-ipc.mjs.
registerRepairIpc(ipcMain, { logsDir: LOG_DIR, openPath: (file) => osShell.openPath(file), accountService: ensureCompanionAccountService });
ipcMain.handle("desktop:export-diagnostics", async (event, selection, ...extra) => {
  if(extra.length)throw new Error("Invalid diagnostics request");
  const owner = BrowserWindow.fromWebContents(event.sender) ?? undefined;
  let report;
  if(selection!==undefined){
    const selected=validateIncidentSelection(selection);
    const expectedOrigin=new URL(app.isPackaged?`http://127.0.0.1:${SERVER_PORT}`:DEV_URL).origin;
    assertIncidentExportSender(event,mainWindow,{origin:expectedOrigin,ready:serverReady,secret:desktopSurfaceSecret});
    const parserPath=app.isPackaged?path.join(process.resourcesPath,"server","incident-diagnostics.js"):path.join(__dirname,"..","dist-server","incident-diagnostics.js");
    const {parseIncidentDiagnostics}=await import(pathToFileURL(parserPath).href);
    report=await prepareSelectedIncidentReport(selected,{
      parseIncident:parseIncidentDiagnostics,
      fetchIncident:input=>fetch(`http://127.0.0.1:${SERVER_PORT}/api/diagnostics/incident?${new URLSearchParams(input)}`,{
        headers:{"x-murage-surface":"desktop","x-murage-surface-secret":desktopSurfaceSecret},signal:AbortSignal.timeout(5000),redirect:"error"}),
      appInfo:{version:app.getVersion(),platform:process.platform,arch:process.arch,electron:process.versions.electron,node:process.versions.node},
    });
  }else report = await gatherDiagnostics();
  return saveDiagnosticsReport(report,{chooseFile:()=>dialog.showSaveDialog(owner, {
    title: "Export diagnostics",
    defaultPath: diagnosticsFileName(),
    filters: [{ name: "Text", extensions: ["txt"] }],
  }),writeFile:(filePath,content)=>{
  if (process.platform === "win32") {
    fs.writeFileSync(filePath, content, { mode: 0o600 });
  } else {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW;
    const handle = fs.openSync(filePath, flags, 0o600);
    try {
      fs.fchmodSync(handle, 0o600);
      fs.writeFileSync(handle, content, "utf8");
    } finally {
      fs.closeSync(handle);
    }
  }
  }});
});

// Bots hand users files as markdown links to paths inside the Murage
// home (workspaces, attachments). As plain anchors those resolved against the
// page origin, so the click opened http://127.0.0.1:8799<path> in the default
// browser and the server's SPA fallback answered with index.html — a second
// copy of the chat UI instead of the file. Ask where to put it and copy it
// there instead: a save dialog tells the user the file landed somewhere and
// where, which a silent copy into ~/Downloads does not. The path is
// renderer-controlled, so it must resolve inside the active owned installation
// root and be a regular file — never a symlink escape or directory.
ipcMain.handle("desktop:reveal-workspace", async (event, botId, threadId) => {
  const parent = BrowserWindow.fromWebContents(event.sender);
  const expectedOrigin = new URL(app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : DEV_URL).origin;
  if (!parent || event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== expectedOrigin
    || [botId, threadId].some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) || !desktopSurfaceSecret) throw new Error("Working folder is unavailable here.");
  const query = new URLSearchParams({ botId, threadId });
  const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/artifacts/workspace?${query}`, { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret }, signal: AbortSignal.timeout(10000), redirect: "error" });
  if (!response.ok) throw new Error("Working folder is unavailable. Refresh Files.");
  const result = await response.json();
  if (typeof result.path !== "string" || !path.isAbsolute(result.path)) throw new Error("Working folder could not be verified.");
  const stat = fs.lstatSync(result.path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Working folder changed. Refresh Files.");
  const error = await osShell.openPath(result.path);
  if (error) throw new Error("The operating system could not open this folder.");
});

ipcMain.handle("desktop:artifact-action", async (event, id, action) => {
  const parent = BrowserWindow.fromWebContents(event.sender);
  const expectedOrigin = new URL(app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : DEV_URL).origin;
  if (!parent || event.senderFrame !== event.sender.mainFrame || new URL(event.senderFrame.url).origin !== expectedOrigin
    || typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || !["open", "reveal"].includes(action) || !desktopSurfaceSecret) throw new Error("File action is unavailable here.");
  const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/artifacts/${id}/native`, {
    headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret }, signal: AbortSignal.timeout(10000), redirect: "error",
  });
  if (!response.ok) throw new Error("This saved file is unavailable. Refresh Files.");
  const record = await response.json();
  if (action === "open" && record.kind === "html") {
    const decision = await dialog.showMessageBox(parent, { type: "warning", title: "Open HTML report?", message: "Your browser may run scripts or access the network when opening this file. Use Preview in Murage for an isolated view.", buttons: ["Cancel", "Open in browser"], defaultId: 0, cancelId: 0 });
    if (decision.response !== 1) return;
  }
  const savedPath = verifiedArtifactNativePath(record, ownedDesktopDataDir());
  if (action === "open" && ![".html", ".htm", ".txt", ".md", ".csv", ".json", ".pdf", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(path.extname(savedPath).toLowerCase())) {
    throw new Error("This file type cannot be opened directly by Murage. Download or reveal it for manual review.");
  }
  if (action === "reveal") osShell.showItemInFolder(savedPath);
  else { const error = await osShell.openPath(savedPath); if (error) throw new Error(error); }
});

// F4-T5: open or reveal a live workspace file (the Workspace view and the
// workspace pane), as opposed to the immutable saved copies above. The
// renderer names a conversation or project and a relative path, never a path on
// disk; the server re-resolves the authorized root, applies the same link,
// hard-link and private-file policy as a read, and answers with the canonical
// root plus the observed file identity. workspace-file-actions.mjs rebuilds
// the path from that root and revalidates it immediately before the OS call.
ipcMain.handle("desktop:workspace-file-action", createWorkspaceFileActionHandler({
  window: () => mainWindow,
  origin: trustedRendererOrigin,
  authorize: input => fetchWorkspaceNativeFile(`http://127.0.0.1:${SERVER_PORT}`, desktopSurfaceSecret, input),
  // Fixed wording: the file name is renderer-controlled and never becomes
  // dialog text.
  confirmBrowserOpen: async ({ event }) => {
    const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const decision = await dialog.showMessageBox(parent, { type: "warning", title: "Open in your browser?",
      message: "Your browser may run scripts or access the network when opening this file. Use Preview in Murage for an isolated view.",
      buttons: ["Cancel", "Open in browser"], defaultId: 0, cancelId: 0 });
    return decision.response === 1;
  },
  openPath: (file) => osShell.openPath(file),
  revealPath: (file) => osShell.showItemInFolder(file),
}));

// Native writers use the installation this process owns (B1/B3): after a
// separate restore that is the selected installation, never the retained
// original that MURAGE_DATA_DIR or ~/.murage still names. Recovery and closing
// refuse. Only the owned main window's top frame may ask (K0 main-trust).
function activeNativeDataRoot() {
  return activeDesktopDataRoot({
    packaged: app.isPackaged,
    recovery: desktopRecoveryMode,
    closing: desktopShutdownStarted,
    owner: desktopDataOwner,
    dataDirectory: desktopDataDir,
    env: process.env,
    home: os.homedir(),
  });
}
const ownedMainRenderer = {
  window: () => mainWindow,
  origin: () => mainRendererOrigin({ packaged: app.isPackaged, serverPort: SERVER_PORT, devUrl: DEV_URL }),
};

// Confirmations anchored to the Murage window (confirm-dialog.mjs): a bare
// window.confirm() lands at the screen origin on tiling window managers.
ipcMain.handle("dialog:confirm", createConfirmDialogHandler({
  ...ownedMainRenderer,
  showMessageBox: (parent, options) => dialog.showMessageBox(parent, options),
}));

// Same-file saves are a no-op and other destinations are staged then renamed
// (B2, save-file.mjs), so a save can never truncate its own source.
ipcMain.handle("desktop:save-file", createSaveFileHandler({
  ...ownedMainRenderer,
  activeRoot: activeNativeDataRoot,
  chooseDestination: async ({ event, defaultName }) => {
    const parent = BrowserWindow.fromWebContents(event.sender);
    const defaultPath = await defaultSaveName(app.getPath("downloads"), defaultName);
    const choice = await dialog.showSaveDialog(parent ?? undefined, {
      title: "Where do you want to save it?",
      message: "Where do you want to save it?",
      defaultPath,
      buttonLabel: "Save",
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    return choice.canceled || !choice.filePath ? null : choice.filePath;
  },
  reveal: (filePath) => osShell.showItemInFolder(filePath),
}));

// The renderer owns the palette. Native Windows/Linux chrome is intentionally
// outside that surface; acknowledge the renderer handshake without creating a
// frameless caption overlay that can cover page controls.
//
// This takes a RESOLVED id ("light" | "dark"), never the "auto" preference:
// isKnownSkin("auto") is false, so a caller that piped the preference through
// would be rejected here rather than silently getting dark chrome on a light
// desktop. Recording it is what makes the NEXT cold start open with the right
// window background instead of a black rectangle.
ipcMain.handle("desktop:skin", (event, skin) => {
  if (browserPopouts.isSender(event)) return persistedSkin;
  if (!isKnownSkin(skin)) return false;
  if (skin !== persistedSkin) {
    persistedSkin = skin;
    writeWindowState(mainWindow);
  }
  return true;
});

// Connector login, plugin/team links and browser-panel "open in browser" all
// come from the owned main window's top frame. A Cloud-home window's top frame
// may ask too, https only. Any other sender is refused before the address is
// parsed; the address must be credential-free http(s).
ipcMain.handle("desktop:open-external", createOpenExternalHandler({
  isTrustedSender: ownedMainSenderGate({ window: () => mainWindow, origin: trustedRendererOrigin }),
  isCloudSender: (event) => cloudHome?.isCloudSender(event) === true,
  openExternal: (url) => osShell.openExternal(url),
}));

// The terms screen's Quit (src/components/TermsGate.tsx): the person who will
// not accept has no other way out of a screen that blocks the app. Same
// owned-main-window sender gate as above.
const isTermsQuitSender = ownedMainSenderGate({ window: () => mainWindow, origin: trustedRendererOrigin });
ipcMain.handle("desktop:quit", (event) => {
  if (isTermsQuitSender(event) !== true) throw new Error("Quit is available only from the main Murage window");
  requestOwnerQuit();
});

// Pop out view is available on macOS, Windows and Linux. This child window
// shares the existing browser session and never changes its control hold.
ipcMain.handle("browser-popout:open", (_event, botId) => {
  if (!BROWSER_POPOUT_PLATFORMS.includes(process.platform)) throw Error("Pop out view is unavailable on this platform");
  return browserPopouts.open(botId);
});
ipcMain.handle("browser-popout:close", (event, botId) => browserPopouts.close(botId, browserPopouts.isSender(event) ? event.sender : undefined));
ipcMain.handle("browser-popout:state-now", event => ({
  available: BROWSER_POPOUT_PLATFORMS.includes(process.platform),
  windows: browserPopouts.isSender(event)
    ? browserPopouts.states(event.sender)
    : browserPopouts.states(),
}));

if (cloudHome) {
  ipcMain.handle("cloud-home:browser-popout:open", (event, botId) => {
    if (!BROWSER_POPOUT_PLATFORMS.includes(process.platform)) throw Error("Pop out view is unavailable on this platform");
    if (!cloudHome) throw Error("The Cloud window is unavailable");
    return cloudHome.browserPopouts.open(event, botId);
  });
  ipcMain.handle("cloud-home:browser-popout:close", (event, botId) => cloudHome?.browserPopouts.close(event, botId) ?? false);
  ipcMain.handle("cloud-home:browser-popout:state-now", event => ({
    available: BROWSER_POPOUT_PLATFORMS.includes(process.platform),
    windows: cloudHome?.browserPopouts.states(event) ?? [],
  }));
}

// The Box VNC viewer must be a top-level page for its token exchange. A
// sandboxed modal BrowserWindow satisfies that requirement while keeping the
// live desktop inside Murage instead of sending the person to a browser.
ipcMain.handle("desktop-viewer:open", (event, rawUrl, title, contextId) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  return openDesktopViewer(owner, rawUrl, title, contextId);
});

// Two Local VM desktops share the existing app BrowserWindow. The renderer
// supplies only layout and intent; URL validation, sandboxing, session
// isolation and the one-interactive-pane invariant stay in the main process.
ipcMain.handle("desktop-workspace:open", (event, input) =>
  desktopWorkspaceForEvent(event, true).open(input),
);
ipcMain.handle("desktop-workspace:layout", (event, items) => {
  const manager = desktopWorkspaceForEvent(event);
  if (!manager) return false;
  return manager.layout(items);
});
ipcMain.handle("desktop-workspace:set-interactive", (event, contextId) => {
  const manager = desktopWorkspaceForEvent(event);
  if (!manager) return contextId == null;
  return manager.setInteractive(contextId);
});
ipcMain.handle("desktop-workspace:close", (event, contextId) => {
  const manager = desktopWorkspaceForEvent(event);
  if (!manager) return true;
  return manager.close(contextId);
});

// Close only when the caller owns the current viewer — otherwise one bot's
// "Hand control back" would close (and release) another bot's viewer.
ipcMain.handle("desktop-viewer:close", (_event, contextId) => {
  const scoped = Object.prototype.toString.call(contextId) === "[object String]" ? contextId : null;
  if (scoped !== desktopViewerContextId) return false;
  if (desktopViewerWindow && !desktopViewerWindow.isDestroyed()) desktopViewerWindow.close();
  return true;
});

// Lets a (re)mounted panel seed viewer-open state instead of defaulting to false.
ipcMain.handle("desktop-viewer:state-now", () => ({
  open: Boolean(desktopViewerWindow && !desktopViewerWindow.isDestroyed()),
  contextId: desktopViewerContextId,
}));

ipcMain.handle("perm:status", () => ({
  mic:
    nativeActions.appleMediaPermissions
      ? systemPreferences.getMediaAccessStatus?.("microphone") ?? "unknown"
      : "unsupported",
}));
ipcMain.handle("perm:request-mic", async () => {
  if (!nativeActions.appleMediaPermissions) return false;
  try {
    return await systemPreferences.askForMediaAccess("microphone");
  } catch {
    return false;
  }
});

// A denied macOS permission is repaired in the user's System Settings app.
// OS URL handlers are restricted to web and mail links by the shell boundary.
ipcMain.handle("perm:open-settings", async (_event, pane) => {
  if (!nativeActions.applePrivacySettings) return false;
  await osShell.openPrivacySettings(pane);
});

ipcMain.handle("speech:start", (event, options) => {
  if(backupMode.isPreparing()||backupScheduleHost?.isPreparing())throw new Error("BACKUP_RESTART_PENDING");
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (!nativeActions.appleSpeech) {
    const session = speechToken(options?.session);
    win.webContents.send("speech:end", session === undefined ? { code: 2, reason: "unsupported-platform" } : { code: 2, reason: "unsupported-platform", session });
    return;
  }
  return startSpeech(win, options);
});
// B5: Stop resolves only after the helper's exit is observed. A failed stop
// marker, or a helper past the owned-work deadline, rejects to the renderer
// and the session stays owned so the next Stop, Start or Quit retries it.
function reportNativeHelperStop(kind, operation) {
  return operation.catch((error) => {
    slog(`${kind} stop incomplete (${error?.code ?? "STOP_FAILED"}); helper ownership retained`);
    throw error;
  });
}
ipcMain.handle("speech:stop", (_event, token) => {
  if (nativeActions.appleSpeech) return reportNativeHelperStop("dictation", stopSpeech(token));
});
ipcMain.handle("speech:finish", (_event, token) => {
  if (nativeActions.appleSpeech) finishSpeech(token);
});
// Call audio for a fed recognizer session: fire-and-forget, one message per
// ~64 ms of 16 kHz PCM, so it is `on`, not `handle`.
ipcMain.on("speech:pcm", (_event, bytes) => {
  if (nativeActions.appleSpeech) feedSpeech(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ?? []));
});

ipcMain.handle("skill-recorder:permissions", () => recorderPermissionStatus());
ipcMain.handle("skill-recorder:start", (event) => {
  if(backupMode.isPreparing()||backupScheduleHost?.isPreparing())throw new Error("BACKUP_RESTART_PENDING");
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) throw new Error("The recorder window is unavailable");
  if(desktopShutdownStarted)throw Error("BACKUP_RESTART_PENDING");
  recordingOwner=event.sender;
  return startRecorder(win);
});
ipcMain.handle("skill-recorder:stop", (event,reason) => {
  // Stop and review ends the helper, but the only copy is still in the window.
  if(reason!=="review"&&recordingOwner===event.sender)recordingOwner=undefined;
  return reportNativeHelperStop("recorder", stopRecorder());
});
// B1: the recording lands under the installation this process owns (the
// selected one after a separate restore), never the env/default original.
const saveReviewedSkill=createSkillRecordingSaveHandler({
  ...ownedMainRenderer,
  activeRoot: activeNativeDataRoot,
  saveRecording: saveSkillRecording,
});
ipcMain.handle("skill-recorder:save", async(event,payload)=>{
  const result=await saveReviewedSkill(event,payload);
  if(recordingOwner===event.sender)recordingOwner=undefined;
  return result;
});

// ── companion sidecar ──────────────────────────────────────────────────
// The renderer gets these and nothing else: it can turn the companion on and
// off, look at it, ask it to re-read Tailscale, open or cancel a pairing
// window, and remove a device. It cannot reach the sidecar's control port
// itself.
ipcMain.handle("companion:state", () => desktopCompanionState());
ipcMain.handle("companion:start", () => startDesktopCompanion());
ipcMain.handle("companion:stop", () => stopDesktopCompanion());
ipcMain.handle("companion:keep-awake", async (_event, enabled) => {
  if(typeof enabled!=="boolean"&&enabled!=="mains")throw new Error("Invalid sleep setting.");
  rememberCompanionKeepAwake(enabled);
  return desktopCompanionState();
});
ipcMain.handle("companion:lan-pairing", (_event, enabled) => setDesktopCompanionLanPairing(Boolean(enabled)));
ipcMain.handle("companion:refresh-tailscale", () => refreshDesktopCompanionTailscale());
ipcMain.handle("companion:remote-access", (_event, enabled) =>
  setDesktopCompanionRemoteAccess(Boolean(enabled)),
);
ipcMain.handle("companion:pairing", (_event, open, expectedToken) =>
  companionPairing(Boolean(open), expectedToken).then(decorateDesktopCompanionState),
);
ipcMain.handle("companion:cloud-desktop", (_event, deviceId, allowed) =>
  companionCloudDesktopAccess(deviceId, Boolean(allowed)).then(() => desktopCompanionState()),
);
ipcMain.handle("companion:share-ask", (_event, deviceId, allowed) =>
  companionShareAskAccess(deviceId, Boolean(allowed)).then(() => desktopCompanionState()),
);
ipcMain.handle("companion:revoke", async (_event, deviceId) => {
  const { removal } = await companionRevoke(deviceId);
  return { ...(await desktopCompanionState()), ...(removal ? { removal } : {}) };
});
ipcMain.handle("companion:removal-status", (_event, deviceId) => companionRemovalStatus(deviceId));

// Auth and connector credentials never cross this boundary. Every handler
// returns the same deliberately tiny, secret-free public account state.
ipcMain.handle("companion-account:state", () => ensureCompanionAccountService().state());
ipcMain.handle("companion-account:request-code", (_event, email) =>
  ensureCompanionAccountService().requestCode(email),
);
ipcMain.handle("companion-account:verify-code", (_event, email, code) =>
  ensureCompanionAccountService().verifyCode(email, code),
);
ipcMain.handle("companion-account:retry", () => ensureCompanionAccountService().retry());
ipcMain.handle("companion-account:sign-out", () => ensureCompanionAccountService().signOut());
// SE06: at the computer limit, the account's other computers and removing one of them

function desktopWindowCapabilities(window, localConnection) {
  return desktopCapabilities({
    platform: process.platform,
    env: process.env,
    packaged: app.isPackaged,
    localConnection,
    fullscreen: window?.isFullScreen(),
  });
}
ipcMain.handle("desktop:capabilities", async (event) =>
  desktopWindowCapabilities(BrowserWindow.fromWebContents(event.sender), await cuaReady),
);

ipcMain.handle("assemblyai:status", () => ({
  configured: Boolean(assemblyAICredential(secureCredentials)),
}));

ipcMain.handle("assemblyai:set-key", async (_event, value) => {
  if (typeof value !== "string") throw new Error("Unsupported credential");
  await assertSecretStorageWritable();
  const secret = value.trim();
  await updateSecureCredentialDocument((credentials) => {
    if (secret) credentials.assemblyAiApiKey = secret;
    else delete credentials.assemblyAiApiKey;
    return credentials;
  });
  return { configured: Boolean(secret) };
});

ipcMain.handle("assemblyai:streaming-token", () =>
  mintAssemblyAIStreamingToken(assemblyAICredential(secureCredentials)),
);

const CREDENTIAL_PATCH = {
  xaiApiKey: (value) => ({ xai: { key: value } }),
  boxToken: (value) => ({ box: { token: value } }),
  opencodeGoApiKey: (value) => ({ opencodeGo: { apiKey: value } }),
  ttsKey: (value) => ({ tts: { key: value } }),
  openaiImageApiKey: (value) => ({ imageGen: { key: value } }),
  tavilySearchApiKey: (value) => ({ webSearch: { tavilyApiKey: value } }),
  exaSearchApiKey: (value) => ({ webSearch: { exaApiKey: value } }),
  firecrawlSearchApiKey: (value) => ({ webSearch: { firecrawlApiKey: value } }),
  telegramBotToken: (value) => ({ telegram: { botToken: value } }),
  slackAppToken: (value) => ({ slack: { appToken: value } }),
  slackBotToken: (value) => ({ slack: { botToken: value } }),
  discordBotToken: (value) => ({ discord: { botToken: value } }),
};

// Private harness routes gated by the per-launch commit token that only this
// process holds, in addition to the desktop surface proof.
async function modelProviderCommitRequest(route, { method = "POST", body, failure }) {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  const response = await fetch(`http://127.0.0.1:${SERVER_PORT}${route}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret, authorization: `Bearer ${modelProviderCommitToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(result?.error || failure);
  return result;
}
const postModelProviderCommit = (route, body) => modelProviderCommitRequest(route, { body, failure: "Could not save model connection." });

// B4 (U-14): when a replace acknowledgement is lost and its compensation cannot
// be confirmed, provider writes stay fenced here and new dispatch stays fenced
// in the harness until a revision readback, at the next write or when a
// harness starts, confirms the live bank. In memory only; revisions, no keys.
const providerBankReconciliation = createProviderBankReconciliation({
  readRevision: async () => {
    const result = await modelProviderCommitRequest("/api/provider-connections/revision", { method: "GET", failure: "Could not read model connections." });
    if (typeof result?.revision !== "string") throw new Error("Could not read model connections.");
    return result.revision;
  },
  publish: (held) => {
    if (!serverProc) return;
    try {
      serverProc.postMessage({ type: "murage:provider-bank-fence", held });
    } catch (error) {
      slog(`model connection fence sync failed: ${error?.message ?? error}`);
    }
  },
});

/** What has to hold on this computer for a Flux key to be kept. */
async function assertFluxKeyCanBeKept() {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  if (app.isPackaged) await assertSecretStorageWritable();
}

/** The browser sign-in asks this before a key is made: one refused afterwards, by the keyring or by the server, would exist
 * on the person's Flux account and nowhere else. Answers the revision to save the key at, or null in a development
 * window, whose server has no private route. */
async function checkFluxSignin(action) {
  await assertFluxKeyCanBeKept();
  if (!app.isPackaged) return null;
  // The save settles an unconfirmed model connection first; without that the check would refuse what the save repairs.
  if (providerBankReconciliation.uncertain) await fenceProviderDocumentUpdate(updateSecureCredentialDocument, { reconciliation: providerBankReconciliation, post: postModelProviderCommit })((current) => current, undefined, { skipUnchanged: true });
  return modelProviderCommitRequest("/api/flux-connection/replace", { body: { phase: "check", action }, failure: "Could not save Flux connection." });
}

async function mutateFluxConnectionInMain(input) {
  const runComposioLifecycle = () => runComposioLifecyclePass({ trigger: "credentials" });
  await assertFluxKeyCanBeKept();
  return mutateFluxCredentials(input, {
    packaged: app.isPackaged,
    // Flux also writes the provider bank, so it settles the same fence first.
    updateDocument: fenceProviderDocumentUpdate((derive, afterPersist, options) => updateSecureCredentialDocument(
      async current => withComposioCredentialChange(current, await derive(current), fluxComposioBrokerUrlValue()), afterPersist, options,
    ), { reconciliation: providerBankReconciliation, post: postModelProviderCommit }),
    post: (route, body) => modelProviderCommitRequest(route, { body, failure: "Could not save Flux connection." }),
    afterDocument: () => syncManagedComposioCredentials(),
  }).then((status) => {
    // The connected-apps broker token is minted from the STORED Flux key, so a
    // key that just arrived (or just left) changes it. Removing the key clears
    // and revokes the token; the claim state is left alone, because the user's
    // connections did not move.
    if (fluxComposioLifecycleEnabled()) {
      void runComposioLifecycle().catch(() => {});
      startComposioLifecycleTimer();
    }
    return status;
  });
}
ipcMain.handle("flux-connection:mutate", (_event, input) => mutateFluxConnectionInMain(input));
// Settings: after a Flux key change, running engines keep the key they were
// spawned with until Murage restarts. The same relaunch-then-quit pair backup
// mode uses; refused where Murage cannot reopen itself.
ipcMain.handle("flux-connection:restart-app", (_event, ...args) => {
  if (args.length) throw new Error("Invalid restart request.");
  if (relaunchBlockedCode()) throw new Error("Murage can't restart itself on this computer. Quit and open it again.");
  serverStopReason.note("restart");
  relaunchDesktop({ app, args: process.argv.slice(1).filter(arg => arg !== BACKUP_MODE_ARGUMENT) });
  noteShutdownCause("automatic");
  app.quit();
});

// One-click Flux sign-in. The key is minted by the token endpoint and stored by
// the SAME road a pasted key takes; it never reaches the renderer.
ipcMain.handle("flux-signin:start", async (_event, input) => {
  const action = input?.action === "replace" ? "replace" : "connect";
  let revision = typeof input?.revision === "string" ? input.revision : "", before = null;
  const canKeep = async () => {
    const now = await checkFluxSignin(action);
    if (!now) return;
    // First the page's own view has to be the current one; from then on only another Flux key stands in the way.
    if (before ? now.flux !== before.flux : now.revision !== revision) throw new Error("Flux connections changed. Refresh before saving.");
    ({ revision } = before = now);
  };
  try {
    let config = null;
    try { config = JSON.parse(fs.readFileSync(path.join(ownedDesktopDataDir(), "config.json"), "utf8")); } catch { /* unreadable config follows the default (on) */ }
    assertFluxDesktopSigninEnabled(config);
    const { key } = await runFluxDesktopSignin({ openExternal: (url) => osShell.openExternal(url), canKeep });
    let status;
    try { status = await mutateFluxConnectionInMain({ action, revision, key }); }
    catch (error) {
      if (secureCredentials.fluxApiKey === key) throw error; // saved; only what follows the save failed
      slog(`flux sign-in: the new key was not saved: ${error?.message ?? error}`);
      throw unsavedKeyError();
    }
    return { ok: true, status };
  } catch (error) {
    if (error instanceof FluxSigninError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
});
ipcMain.handle("flux-signin:cancel", () => { cancelFluxDesktopSignin(); });

// Bot email (BOT-EMAIL-MURAGE-109 2.4): the owner act of turning email on obtains the email:owner token from the same PKCE desktop flow,
// stores it encrypted and hands it to the server over the private port. The token never reaches the renderer, an engine or config.flux.
ipcMain.handle("email-owner-signin:start", async () => {
  try {
    let config = null;
    try { config = JSON.parse(fs.readFileSync(path.join(ownedDesktopDataDir(), "config.json"), "utf8")); } catch { /* unreadable config follows the default (on) */ }
    // the explicit-off switch answers first, before the storage gate (Astra 1.0.11 L)
    assertFluxDesktopSigninEnabled(config);
    const gate = await modelSignInGate();
    if (gate) return { ok: false, code: gate.error, message: "Murage could not keep the sign-in on this computer." };
    const { key: owner } = await runFluxDesktopSignin({ openExternal: (url) => osShell.openExternal(url), scope: EMAIL_OWNER_SCOPE, readToken: readEmailOwnerToken });
    await updateSecureCredentialDocument((current) => withEmailOwner(current, owner), undefined, { skipUnchanged: true });
    serverProc?.postMessage({ type: EMAIL_OWNER_MESSAGE, owner });
    return { ok: true };
  } catch (error) {
    if (error instanceof FluxSigninError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
});
ipcMain.handle("email-owner-signin:cancel", () => { cancelFluxDesktopSignin(); });

// Phone calls (BOT-CALLS-1020 3a): the owner pastes the Vapi private key in the Settings key box (never chat). Main keeps it in the
// encrypted credential document, bound to https://api.vapi.ai, and hands it to the server over the private port. Nothing returns
// the key to the renderer, and it never goes to config.json, an engine, an MCP server or a child environment.
ipcMain.handle("phone-key:save", async (_event, input) => {
  if (credentialStoreUnavailable) return { ok: false, code: "store_unavailable", message: "Murage could not keep the key on this computer." };
  const key = typeof input?.key === "string" ? input.key : "";
  let next;
  try { next = withPhoneKey({}, key); } catch { return { ok: false, code: "bad_key", message: "That does not look like a Vapi private key." }; }
  await updateSecureCredentialDocument((current) => withPhoneKey(current, next.phoneCallSecrets), undefined, { skipUnchanged: true });
  serverProc?.postMessage(phoneKeyMessage(next));
  return { ok: true };
});
ipcMain.handle("phone-key:remove", async () => {
  if (credentialStoreUnavailable) return { ok: false, code: "store_unavailable", message: "Murage could not change the key on this computer." };
  await updateSecureCredentialDocument((current) => withPhoneKey(current, null), undefined, { skipUnchanged: true });
  serverProc?.postMessage(phoneKeyMessage({}));
  return { ok: true };
});

// The consent button in Connected apps. It is the ONLY trigger for a shared
// (team) FluxRouter account, because every holder of that account's keys would
// then be able to use these connections.
ipcMain.handle("composio:claim-legacy", async () => {
  if (credentialStoreUnavailable) throw new Error("The operating-system credential store is unavailable");
  if (!fluxComposioBrokerUrlValue()) throw new Error("FluxRouter connected apps are not available in this build");
  // A dev shell holds no Worker token to move (they live in the packaged
  // app's encrypted store); the migration can only be exercised packaged.
  if (!app.isPackaged) throw new Error("Moving connected apps runs from the installed Murage app, not a development launch");
  return runComposioLifecycle({ claim: true });
});

// "Reconnect" on the notice that says another device took over: the one manual
// mint. Mint first, then end this install's old token.
ipcMain.handle("composio:reconnect", async () => {
  if (!fluxComposioLifecycleEnabled()) throw new Error("FluxRouter connected apps run from the installed Murage app, not a development launch");
  return composioTokenRejections.reconnect();
});

// Plan sign-in (ChatGPT, Grok). Ported from Wayland's chatgptAuth/xaiAuth
// bridges; custody is Murage's own encrypted document (model-signin.mjs).
const modelSignIn = createModelSignIn({
  readDocument: () => secureCredentialState?.read() ?? secureCredentials,
  updateDocument: (derive, afterPersist) => {
    if (credentialStoreUnavailable) throw new Error("The operating-system credential store could not be read this launch");
    // `afterPersist` is the generation fence: it runs inside the credential queue after the encrypted write, and a throw restores the previous document.
    return updateSecureCredentialDocument(derive, afterPersist, { skipUnchanged: true });
  },
  publish: (entries) => {
    const target = serverProc ?? modelSignInTarget;
    if (!target) return;
    target.postMessage({ type: "murage:model-signin", entries });
  },
  openExternal: (url) => osShell.openExternal(url),
  createServer: () => createLoopbackServer(),
  newSignIns: DESKTOP_NEW_SIGNINS,
  randomId: randomUUID,
  log: slog,
});
async function modelSignInGate() {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  if (credentialStoreUnavailable) return { ok: false, error: "storage" };
  // Audit C7: a sign-in is a stored secret; on Linux without a keyring it is not stored.
  const refusal = await secretWriteRefusal({ safeStorage });
  if (refusal) return { ok: false, error: refusal === LINUX_KEYRING_REQUIRED ? "keyring" : "storage" };
  if (!serverProc) return { ok: false, error: "desktop-only" };
  return null;
}
ipcMain.handle("model-signin:status", async () => ({ providers: modelSignIn.status(), ready: Boolean(serverProc) }));
ipcMain.handle("model-signin:start", async (_event, provider) => (await modelSignInGate()) ?? modelSignIn.start(provider));
ipcMain.handle("model-signin:start-device", async (_event, provider) => (await modelSignInGate()) ?? modelSignIn.startDevice(provider));
ipcMain.handle("model-signin:cancel", async (_event, provider) => {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  return modelSignIn.cancel(provider);
});
ipcMain.handle("model-signin:submit-code", async (_event, provider, code) => {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  return modelSignIn.submitCode(provider, code);
});
ipcMain.handle("model-signin:sign-out", async (_event, provider) => {
  const refused = await modelSignInGate();
  if (refused && refused.error !== "desktop-only") return refused;
  return { ok: await modelSignIn.signOut(provider) };
});

// The owner's own MCP servers (MCP-LINK T11): keys, links, env values and
// sign-in. Values go renderer -> here -> credentials.bin -> the commit route;
// nothing that returns to the renderer carries a value.
async function mcpCommitRequest(route, { method = "GET", body } = {}) {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  const response = await fetch(`http://127.0.0.1:${SERVER_PORT}${route}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), "x-murage-surface": "desktop", "x-murage-surface-secret": desktopSurfaceSecret, authorization: `Bearer ${mcpCommitToken}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(90_000),
    redirect: "error",
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const mcpServers = createMcpServers({
  readDocument: () => secureCredentialState?.read() ?? secureCredentials,
  updateDocument: (derive) => {
    if (credentialStoreUnavailable) throw new Error("The operating-system credential store could not be read this launch");
    return updateSecureCredentialDocument(derive, undefined, { skipUnchanged: true });
  },
  commit: mcpCommitRequest,
  openExternal: (url) => osShell.openExternal(url),
  createServer: () => createLoopbackServer(),
  log: slog,
});
async function mcpServersGate() {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  if (!app.isPackaged || !serverProc) return { ok: false, error: "desktop-only", message: "This needs the Murage desktop app." };
  if (credentialStoreUnavailable) {
    return { ok: false, error: "storage", message: "Murage could not save this to the secure store on this computer." };
  }
  // Audit C7: on Linux without a keyring the secret would only be hidden, so say how to fix it.
  const refusal = await secretWriteRefusal({ safeStorage });
  if (refusal) return { ok: false, error: "storage", message: refusal };
  return null;
}
// "desktop": values go through the bridge below. "local-config": a development
// launch whose harness has no desktop shell and keeps values in config.json.
ipcMain.handle("mcp-servers:mode", () => (app.isPackaged ? "desktop" : "local-config"));
ipcMain.handle("mcp-servers:save-secrets", async (_event, name, input) => (await mcpServersGate()) ?? mcpServers.saveSecrets(name, input));
ipcMain.handle("mcp-servers:sign-in", async (_event, name) => (await mcpServersGate()) ?? mcpServers.signIn(name));
ipcMain.handle("mcp-servers:use-own-app", async (_event, name, input) => (await mcpServersGate()) ?? mcpServers.useOwnApp(name, input));
ipcMain.handle("mcp-servers:cancel-sign-in", async (_event, name) => {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  return mcpServers.cancelSignIn(name);
});
ipcMain.handle("mcp-servers:sign-out", async (_event, name) => (await mcpServersGate()) ?? mcpServers.signOut(name));
ipcMain.handle("mcp-servers:remove", async (_event, name) => (await mcpServersGate()) ?? mcpServers.remove(name));

ipcMain.handle("model-provider:mutate", async (_event, input) => {
  if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Try again shortly.");
  if (app.isPackaged) await assertSecretStorageWritable();
  return mutateProviderCredentials(input, {
    packaged: app.isPackaged, updateDocument: updateSecureCredentialDocument, createId: randomUUID,
    post: postModelProviderCommit, reconciliation: providerBankReconciliation,
  });
});

ipcMain.handle("credential:set", async (_event, name, value) => {
  const patchFor = CREDENTIAL_PATCH[name];
  if (!patchFor || typeof value !== "string") {
    throw new Error("Unsupported credential");
  }
  const encryptedOnly = app.isPackaged || name === "slackAppToken" || name === "slackBotToken" || name === "discordBotToken";
  if (encryptedOnly) await assertSecretStorageWritable();
  const secret = value.trim();
  const applyToHarness = async () => {
    // In development the server is a separately launched process, so it
    // cannot receive credentials from Electron at boot. Keep its established
    // local config path there; Slack and production always use the encrypted store.
    const secretStorage = encryptedOnly ? "?secretStorage=external" : "";
    if (!(await ensureDesktopSurfaceSecret())) throw new Error("Desktop authorization is not ready. Wait and retry saving the credential.");
    const response = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/config${secretStorage}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-murage-surface": "desktop",
        "x-murage-surface-secret": desktopSurfaceSecret,
      },
      body: JSON.stringify(patchFor(secret)),
      redirect: "error",
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.error || `Could not save credential (HTTP ${response.status})`);
    return body;
  };
  if (!encryptedOnly) return applyToHarness();

  // Commit the encrypted value before the server makes it live. The shared
  // state rolls credentials.bin back if validation/reload fails, while also
  // keeping concurrent account and provider updates serialized.
  return updateSecureCredentialDocument(
    (credentials) => {
      if (secret) credentials[name] = secret;
      else delete credentials[name];
      return credentials;
    },
    applyToHarness,
  );
});

async function broadcastDesktopCapabilities() {
  const connection = await cuaReady;
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send("desktop:capabilities-changed", desktopWindowCapabilities(window, connection));
  }
}

setCuaStateListener((connection) => {
  cuaReady = Promise.resolve(connection);
  void broadcastDesktopCapabilities().catch((error) => {
    console.error("[desktop] capability broadcast failed:", error);
  });
});

let desktopResticTool = null;
let remoteBackupAttestation = new AbortController();
/** Tells the harness about a backup that stopped (Inbox row, one notification)
 * or that none is pending review. Waits for the harness, briefly; never throws. */
/** Asks the harness to re-derive the first run's backup step (Settings L5)
 * from the backup host's own files, now rather than at its next read. The
 * request carries no state: the harness never takes "verified" or "off" from
 * a caller. Waits for the harness, briefly; never throws. */
async function firstRunBackupChanged(){
  for(let tries=0;tries<120&&!(serverReady&&desktopSurfaceSecret)&&!desktopShutdownStarted;tries++)await new Promise(resolve=>setTimeout(resolve,1000));
  if(desktopShutdownStarted||desktopRecoveryMode||!serverReady||!desktopSurfaceSecret)return;
  try{await harnessJson("/api/setup/backup",{});}catch{/* the harness re-derives on its next read */}
}
async function announceLastBackupFailureNow(){
  for(let tries=0;tries<120&&!(serverReady&&desktopSurfaceSecret)&&!desktopShutdownStarted;tries++)await new Promise(resolve=>setTimeout(resolve,1000));
  if(!backupScheduleHost||desktopShutdownStarted||desktopRecoveryMode||!serverReady||!desktopSurfaceSecret)return;
  let folderName;try{folderName=await backupScheduleHost.destinationLabel();}catch{/* the sentence says "your backup folder" */}
  await announceBackupFailure({status:backupScheduleHost.internalStatus(),folderName,userData:app.getPath("userData"),
    post:body=>harnessJson("/api/backup-failure-notice",body.action==="clear"?{...body,verifiedAt:backupScheduleHost.internalStatus().lastVerified?.verifiedAt??0}:body),words:backupSentenceWords(app.getLocale?.()),
    showNotice:sentence=>{
      if(!Notification.isSupported())return;
      const notice=new Notification({title:"The last backup didn't finish",body:sentence});
      // Opens the Inbox, whose row carries the same words and Open Backups.
      notice.on("click",()=>{const win=mainWindow;if(win&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus();}sendWhenLoaded("startup-background:open-inbox");});
      notice.show();
    }});
}
const announceLastBackupFailure=serialAnnouncer(announceLastBackupFailureNow);
/** 1.0.7: a Back up now that worked says so once Murage reopens (one
 * notification per backup; daily backups stay quiet). */
async function announceLastBackupResult(){
  for(let tries=0;tries<120&&!(serverReady&&mainWindow)&&!desktopShutdownStarted;tries++)await new Promise(resolve=>setTimeout(resolve,1000));
  if(!backupScheduleHost||desktopShutdownStarted||desktopRecoveryMode||!serverReady)return;
  let folderName;try{folderName=await backupScheduleHost.destinationLabel();}catch{/* the sentence says "your backup folder" */}
  announceBackupResult({status:backupScheduleHost.internalStatus(),folderName,userData:app.getPath("userData"),
    showFirst:({firstTime,count,recovered},sent)=>sendWhenLoaded("backup-schedule:first",{kind:"done",time:firstTime,count,recovered},sent),
    showNotice:({title,body})=>{
      if(!Notification.isSupported())return;
      const notice=new Notification({title,body});
      notice.on("click",()=>{const win=mainWindow;if(win&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus();}});
      notice.show();
    }});
}
/** Backups can't run from this window (D1): the Inbox row when the harness
 * can take it, one notification, once per episode. The Backups page says the
 * same words from its own status. Daily backups never just stop. */
let backupUnavailableAnnounced=null;
async function announceBackupUnavailable(reason){
  const code=backupUnavailableCode(reason);
  if(!code||backupUnavailableAnnounced===code||!backupScheduleHost)return;
  // The tool: only where daily backups are on; a closed window: always.
  if(reason==="tool"&&(backupUnavailableReason()!=="tool"||!backupScheduleHost.internalStatus().enabled))return;
  backupUnavailableAnnounced=code;
  let sentence=BACKUP_UNAVAILABLE_SENTENCES[reason];
  try{const answer=await harnessJson("/api/backup-failure-notice",{action:"report",stage:"precondition",code,notify:true});if(typeof answer?.sentence==="string"&&answer.sentence.length<=1000)sentence=answer.sentence;}catch{/* the notification still says it */}
  slog(`backup unavailable announced (${code})`);
  try{
    if(!Notification.isSupported())return;
    const notice=new Notification({title:"Backups can't run right now",body:sentence});
    notice.on("click",()=>{const win=mainWindow;if(win&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus();}sendWhenLoaded("startup-background:open-inbox");});
    notice.show();
  }catch{/* the page still says it */}
}
/** The tool passed its check again: take the row back down (or put up the
 * last backup's own failure, if one is waiting to be cleared). */
async function backupAvailableAgain(){
  if(!backupUnavailableAnnounced)return;
  backupUnavailableAnnounced=null;
  await announceLastBackupFailure();
}
async function initializeBackupRemoteHost(){
  if(!app.isPackaged||!desktopDataOwner||desktopRecoveryMode||closedBackupRequested||!backupScheduleHost)return;
  const installation=ownedDesktopDataDir(),control=remoteControlDirectory({control:closedControlDirectory(installation),userData:app.getPath("userData"),localAppData:process.platform==="win32"?localAppDataDirectory():null});
  // Windows: the owner-only "remote" folder is made here, asynchronously, so
  // later adapter setup never runs icacls or PowerShell in the main process.
  // A failure is reported when an off-site step first needs the folder.
  if(process.platform==="win32")try{await prepareRemoteFolder(control);}catch{/* the adapter-time check names it */}
  const [{createBackupRemoteHost},{BackupRestic,resolveSshTools,runArchiveWorker}]=await Promise.all([
    import(pathToFileURL(path.join(process.resourcesPath,"server","backup-remote-host.js")).href),
    import(pathToFileURL(path.join(process.resourcesPath,"server","backup-restic.js")).href),
  ]);
  const readProtected=async()=>{const document=secureCredentialState?.read()??await loadSecureCredentials();if(credentialStoreUnavailable)throw Error("BACKUP_REMOTE_UNAVAILABLE");return document;};
  const passwords=createRemotePasswordStore({
    excludedRoots:()=>[installation,app.getPath("userData"),ensureRemoteControlDirectory(control)],readProtected,updateProtected:updateSecureCredentialDocument,
    chooseFile:async()=>{
      const answer=await dialog.showOpenDialog(mainWindow,{title:"Choose your off-site password file",properties:["openFile"]});if(answer.canceled)return null;
      const confirmed=await dialog.showMessageBox(mainWindow,{title:"Murage",type:"question",buttons:["Cancel","Use this file"],defaultId:0,cancelId:0,noLink:true,message:"Use this file as your off-site password?",detail:"It locks your off-site copy and is separate from your recovery key and your storage access keys. Keep it outside Murage and your backup folder, and keep a copy somewhere else: without it the off-site copy can't be restored. Choosing it doesn't connect or upload anything."});
      return confirmed.response===1?answer.filePaths[0]??null:null;
    },
    // Murage's own off-site password goes where the recovery key went, else
    // the home folder, else (Windows) the local app data folder: never the
    // data, settings, control or backup folder, and never Documents, which
    // sync clients take over under its usual name (the recovery key's rule).
    // The store skips any folder that syncs to the cloud, the remembered one
    // included.
    createFolders:()=>{const folders=[];const remembered=recoveryKeyFolderStore(path.join(app.getPath("userData"),"backup-key-folder.json")).read()?.folder;let documents=null;try{documents=fs.realpathSync(app.getPath("documents"));}catch{/* none */}let within=false;try{within=Boolean(remembered&&documents&&pathWithin(documents,fs.realpathSync(remembered)));}catch{/* a folder that is gone is skipped when written */}if(remembered&&!within)folders.push(remembered);try{folders.push(app.getPath("home"));}catch{/* not on every platform */}if(process.platform==="win32"){const local=localAppDataDirectory();if(local)folders.push(local);}return folders;},
    createExcludedRoots:async()=>{let destination=null;try{destination=await backupScheduleHost?.selectedDestination?.();}catch{/* no backup folder chosen */}return typeof destination==="string"&&path.isAbsolute(destination)?[destination]:[];},
    // A picked folder that syncs to the cloud is named before the copy goes there.
    chooseCopyFile:async suggested=>{
      for(;;){
        const answer=await dialog.showSaveDialog(mainWindow??undefined,{title:"Save a copy of your off-site password",buttonLabel:"Save copy",properties:["createDirectory"],defaultPath:suggested,nameFieldLabel:"Password file:",
          message:"Keep this copy away from this computer, for example on a USB drive or in your password manager. You need it, with your recovery key, to restore the off-site copy on a new computer."});
        if(answer.canceled||!answer.filePath)return null;
        const provider=hostCloudFolder(path.dirname(answer.filePath));
        if(!provider)return answer.filePath;
        const confirm=await dialog.showMessageBox(mainWindow??undefined,{title:"Murage",type:"warning",buttons:["Choose another place","Save here"],defaultId:0,cancelId:0,noLink:true,
          message:`This folder syncs to ${provider}.`,
          detail:`Your off-site password would be stored in ${provider} as well as on this computer. Choose another place to keep it only on this computer or on a USB drive, or save it here if you want it there.`});
        if(confirm.response===1)return answer.filePath;
      }
    },
  });
  // One pinned restic per shipped platform and arch (shared/backup-restic-pin.mjs).
  const tool=packagedResticPath(process.resourcesPath);
  const owner=desktopDataOwner;
  desktopResticTool=createResticToolCapability({resourcesPath:process.resourcesPath,currentExecutable:process.execPath,
    isUsable:()=>Boolean(tool&&!desktopShutdownStarted&&!desktopRecoveryMode&&desktopDataOwner===owner&&ownedDesktopDataDir()===installation&&!credentialStoreUnavailable)});
  try{await desktopResticTool.requireTool();}catch{ /* Observational availability remains false; actions still attest afresh. */ }
  assertDesktopStartupActive();
  if(desktopDataOwner!==owner||ownedDesktopDataDir()!==installation)return;
  backupRemoteHost=createBackupRemoteHost({
    supported:()=>Boolean(!desktopShutdownStarted&&!desktopRecoveryMode&&desktopDataOwner&&!credentialStoreUnavailable&&desktopResticTool.currentTool()),
    checking:()=>Boolean(desktopResticTool?.status().checking),
    readProtected,updateProtected:updateSecureCredentialDocument,selectPassword:()=>passwords.select(),createPassword:()=>passwords.create(),copyPassword:passwordRef=>passwords.saveCopy(passwordRef),
    // Log-only, redacted (no path, key or password): what really refused an off-site step.
    reportOutcome:line=>slog(line),
    reportFailure:error=>{
      let cause=null;try{cause=describeCaptureError(error);}catch{/* never changes the result */}
      if(cause)try{fs.mkdirSync(LOG_DIR,{recursive:true});fs.appendFileSync(path.join(LOG_DIR,"server.log"),`[${new Date().toISOString()}] backup off-site step refused ${JSON.stringify(cause)}\n`,{mode:0o600});}catch{/* Logging never changes the result. */}
    },
    latestVerified:()=>backupScheduleHost.latestVerifiedArtifact({forUpload:true}),
    latestReceipt:()=>backupScheduleHost.internalStatus().lastVerified,
    // Starts in the home folder, which only its owner can change on every
    // desktop Murage runs on. A folder others can change (Ubuntu's ~/Documents
    // is group-writable) is refused right here, by name, with what to pick,
    // instead of after the download as "could not be confirmed" (Linux D8).
    // The download waits on this dialog, so the page says so ("choosing"),
    // and the window is brought forward first so the dialog is never left
    // behind another window (0.1.60 Windows re-test 3 D1: the page read
    // "Downloading and verifying…" while the folder dialog sat unanswered).
    chooseDownloadFolder:async()=>{
      const phase=value=>{try{if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send("backup-remote:download-phase",value);}catch{/* the page keeps its busy label */}};
      for(;;){
        phase("choosing");
        try{if(mainWindow&&!mainWindow.isDestroyed()){if(mainWindow.isMinimized())mainWindow.restore();mainWindow.show();mainWindow.focus();}}catch{/* the dialog still opens */}
        const result=await dialog.showOpenDialog(mainWindow,{title:"Save remote backup in a new subfolder",defaultPath:app.getPath("home"),properties:["openDirectory","createDirectory"]});
        const folder=result.canceled?null:result.filePaths[0]??null;
        if(!folder||!downloadFolderShared(folder)){if(folder)phase("downloading");return folder;}
        const answer=await dialog.showMessageBox(mainWindow,{title:"Murage",type:"warning",buttons:["Cancel","Choose another folder"],defaultId:1,cancelId:0,noLink:true,
          message:`Other accounts on this computer can change the folder "${path.basename(folder)||folder}", so Murage won't save a backup there.`,
          detail:`A backup is only saved where nobody else can swap the file while it is written. Folder: ${folder}\n\nChoose your home folder, or a folder only you can change. To keep using this one, remove the others' write access first, for example: chmod go-w "${folder}"`});
        if(answer.response!==1)return null;
      }
    },
    exportDownloaded:async(copy,folder)=>runArchiveWorker({copy,folder,options:{sourceRoot:control,excludedRoots:[installation,app.getPath("userData"),control]}},remoteBackupAttestation.signal),
    // SFTP uses the system's own OpenSSH client at a fixed absolute path; a
    // missing one reaches the window as "how to add it". The owner pressing
    // Test connection is what authorizes creating an S3 repository.
    createAdapter:binding=>{
      let sshTools;if(binding.target.kind==="sftp")try{sshTools=resolveSshTools();}catch{sshTools=undefined;}
      return new BackupRestic({executable:tool,attestationSignal:remoteBackupAttestation.signal,repository:binding.target,workDirectory:remoteWorkDirectory(control,binding.target.remoteRef,binding.target.revision),...(process.platform==="win32"&&binding.target.kind==="sftp"?{sshDirectory:remoteSshDirectory(control)}:{}),password:()=>passwords.read(binding.passwordRef),credentials:async()=>binding.credentials,
        ...(sshTools?{sshTools}:{}),...(binding.target.kind==="s3"?{authorizeInitialization:async()=>{}}:{}),...(binding.maintenanceCredentials?{maintenanceCredentials:async()=>binding.maintenanceCredentials}:{})});
    },
    forgetLocalState:remoteRef=>forgetRemoteWorkDirectory(control,remoteRef),
    sharedFolder:()=>remoteControlSharedFolder(control),
  });
}
let backupToolCheck=Promise.resolve();
async function initializeBackupScheduleHost(){
  if(!app.isPackaged||!desktopDataOwner)return;
  closedTrace("tool");
  // The attestation (up to four codesign spawns over the whole app bundle) is
  // the slow part of cold start, and an ordinary launch does not need its
  // answer before the server forks: the capability tolerates a late tool
  // (waitReady joins the pending check; every action re-requires it). Only the
  // closed-app run must have it settled before it reads the host.
  backupToolCheck=requireDesktopBackupTool().then(()=>{},()=>{ /* Keep backup unavailable without blocking ordinary startup. */ });
  if(closedBackupRequested)await backupToolCheck;
  closedTrace("tool-checked");
  assertDesktopStartupActive();
  const installation=ownedDesktopDataDir();
  // The closed-app profile refuses a data folder other accounts can write to;
  // an older install or a umask of 002 left Murage's own folder like that.
  for(const directory of new Set([desktopRequestedDataDir,installation]))try{tightenOwnedDirectory(directory);}catch{/* The closed-app status names a folder that stays shared. */}
  // Read-only selected-profile routing must precede the first protected backup
  // reference read, including closed startup and existing offline returns.
  closedTrace("folders");
  const selectedProfile=restoredConnectionProfile(installation);
  if(selectedProfile)CREDENTIALS_FILE=selectedProfile.credentialsFile;
  closedTrace("importing coordinator");
  const {BackupCoordinator}=await import(pathToFileURL(path.join(process.resourcesPath,"server","backup-coordinator.js")).href);
  closedTrace("coordinator imported");
  const stateDirectory=closedControlDirectory(installation);
  // 1.0.9 Sentinel: the backup-status manifest follows each durable commit of this coordinator (never ahead of it).
  // Every path into review commits here. Told on the next turn, after any note
  // the same step writes; Backup mode and closed runs are told after they reopen.
  const coordinator=new BackupCoordinator({stateDirectory,restoreWindow:()=>restoreWindowOpenOnDisk(installation),onCommitted:state=>{sentinelHost?.backupCommitted(state);if(backupStopCommitted(state)&&!desktopRecoveryMode)setImmediate(()=>{void announceLastBackupFailure().catch(()=>{});});}});
  forgetAttemptOfOlderVersion(coordinator,{userData:app.getPath("userData"),appVersion:app.getVersion()});
  closedTrace("coordinator ready");
  const provider=createNativeClosedBackupProvider({home:app.getPath("home")});
  closedBackupController=createClosedBackupController({
    profile:()=>({version:1,platform:process.platform,owner:{uid:process.getuid?.()},requestedRoot:desktopRequestedDataDir,userData:fs.realpathSync.native(app.getPath("userData")),installation,installationIdentity:closedInstallationIdentity(installation),executable:fs.realpathSync.native(process.env.APPIMAGE??app.getPath("exe"))}),
    triggerSource:path.join(process.resourcesPath,"server","backup-schedule-trigger.js"),
    volumeProblem:()=>closedVolumeProblem({appPaths:[process.execPath,process.resourcesPath],dataPaths:[desktopRequestedDataDir,installation,app.getPath("userData")]}),
    backupSupported:()=>Boolean(!desktopShutdownStarted&&desktopDataOwner&&desktopBackupTool.currentTool()),provider,backup:()=>backupScheduleHost,
    confirmInstall:async()=>{const answer=await dialog.showMessageBox(mainWindow,{title:"Murage",type:"question",buttons:["Cancel","Set up background job"],defaultId:0,cancelId:0,noLink:true,message:"Let Murage back up while it's closed?",detail:"This adds a small background job to your user account that checks whether a backup is due. Nothing is backed up until you turn on daily backups. It runs only while you're signed in and doesn't store any passwords."});return answer.response===1;},
  });
  // An upgrade brings a new trigger, and the registered background job still
  // names the previous version's. Replace it here, once, without asking again:
  // it is the same job the person already agreed to. A closed-app run is
  // exactly when that job is firing, so this never runs there.
  if(!closedBackupRequested){
    const owner=desktopDataOwner,controller=closedBackupController;
    backupToolCheck=backupToolCheck.then(async()=>{
      if(desktopShutdownStarted||desktopDataOwner!==owner||ownedDesktopDataDir()!==installation||closedBackupController!==controller||!desktopBackupTool.currentTool())return;
      await controller.restageForUpgrade();
    }).catch(()=>{/* The Backups page reports a job that needs attention. */});
  }
  const choose=async(properties,title,defaultPath)=>{const answer=await dialog.showOpenDialog(mainWindow??undefined,{title,properties,...(defaultPath?{defaultPath}:{})});return answer.canceled?null:answer.filePaths[0]??null;};
  backupScheduleHost=createBackupScheduleHost({
    coordinator,installation:()=>installation,shutdownStarted:()=>desktopShutdownStarted,
    publishCommitted:()=>sentinelHost?.backupCommitted(coordinator.committedState()),
    assertUpgradeAllowed:()=>{
      if(!app.isPackaged||!desktopDataOwner||hasCustomUpdaterProfile(process.env)||desktopSelectionActive||!desktopUpdater?.supportsInstallContinuation)throw Error("BACKUP_PREUPGRADE_UNAVAILABLE");
    },
    assertClosedAllowed:()=>closedBackupController.assertInstalled(),
    applyClosedDefault:()=>closedBackupController.applyDefault(),
    assertClosedStartup:async()=>{
      if(!closedBackupInvocation||!closedBackupDescriptor||!desktopDataOwner||!desktopRecoveryMode||desktopShutdownStarted||serverProc||ownedServerChildren.size||credentialWrites.size||companionStarts.size||desktopUpdater)throw Error("BACKUP_CLOSED_OWNER_UNAVAILABLE");
      if(installation!==closedBackupDescriptor.installation||desktopRequestedDataDir!==closedBackupDescriptor.requestedRoot||fs.realpathSync.native(app.getPath("userData"))!==closedBackupDescriptor.userData)throw Error("BACKUP_CLOSED_PROFILE_CHANGED");
      if(desktopDataOwner.ownerPid!==process.pid||desktopDataOwner.delegated)throw Error("BACKUP_CLOSED_OWNER_UNAVAILABLE");
      // Existing method revalidates the held nonce/closing seal; discard its
      // capability object here. Only the private worker receives delegation.
      desktopDataOwner.utilityServerLeaseEnvironment();
      assertClosedProfileBinding(closedBackupDescriptor);
      await closedBackupController.assertInvocation(closedBackupDescriptor,closedBackupInvocation.descriptorPath);
    },
    supported:()=>Boolean(!desktopShutdownStarted&&desktopDataOwner&&desktopBackupTool.currentTool()),
    checking:()=>Boolean(desktopDataOwner&&desktopBackupTool.status().checking),
    unavailableReason:backupUnavailableReason,
    announceUnavailable:reason=>announceBackupUnavailable(reason),
    // Who a held-up backup still waits for, so an answered card stops being named.
    waitingNow:async()=>(await harnessJson("/api/backup-waiting"))?.bots,
    // A code, not a flag: an AppImage whose file was moved needs its own words.
    relaunchBlocked:()=>relaunchBlockedCode(),
    elevated:()=>windowsElevated(),
    verifyEncrypted:requireDesktopBackupTool,
    readProtected:async key=>{
      if(key!==BACKUP_SCHEDULE_BINDINGS_KEY)throw new Error("BACKUP_BINDINGS_UNAVAILABLE");
      const document=secureCredentialState?.read()??await loadSecureCredentials();
      if(credentialStoreUnavailable)throw new Error("BACKUP_BINDINGS_UNAVAILABLE");return document[key];
    },
    writeProtected:async(key,value)=>{
      if(key!==BACKUP_SCHEDULE_BINDINGS_KEY)throw new Error("BACKUP_BINDINGS_UNAVAILABLE");
      await updateSecureCredentialDocument(current=>({...current,[key]:value}));
    },
    chooseDestination:()=>choose(["openDirectory","createDirectory"],"Choose scheduled backup destination"),
    // First run only: where backups go when nobody has been asked. Settings > Backups > Advanced shows it as the backup folder.
    defaultDestination:()=>path.join(os.homedir(),"Murage Backups"),
    backupFolderRefusal:folder=>backupFolderRefusal(folder),
    // Start where a key was just created here; the user still picks it.
    chooseKey:()=>choose(["openFile"],"Choose your recovery key file",backupRecoveryKeys.lastFolder()),
    rememberKeyFile:file=>backupRecoveryKeys.rememberKeyFile(file),
    // Writes the key without a dialog, outside the installation and outside
    // the folder the backups go to.
    createRecoveryKey:destination=>backupRecoveryKeys.createFor(destination),
    discardRecoveryKey:file=>backupRecoveryKeys.discard(file),
    // The one confirmation of the whole setup. It names both choices, says
    // where the key was put, and is where the person consents to Murage
    // closing and reopening its own window to take a backup.
    confirmReferences:async summary=>{
      const detail=[
        summary?.createdKey?`Your recovery key ${summary.recoveryKey} was created in ${summary.recoveryKeyFolder}. It is the only thing that can open your backups: if you lose it, nobody (not even Murage) can get your work back. Keep a copy somewhere else, such as a USB drive or your password manager.`
          :`Murage will use the recovery key ${summary?.recoveryKey}. Leave it where it is, and keep a copy somewhere other than your backup folder.`,
        "To take a backup, Murage closes and reopens its own window when you are not using it. Murage does that itself, so you never need to quit it.",
      ].join("\n\n");
      const answer=await dialog.showMessageBox(mainWindow??undefined,{title:"Murage",type:"question",buttons:["Cancel","Back up every day"],defaultId:1,cancelId:0,noLink:true,
        message:`Back up to ${summary?.destination} every day?`,detail});
      return answer.response===1;
    },
    prepare:async (occasion,token)=>{if(backupMode.isPreparing())throw new Error("BACKUP_BUSY");await requireDesktopBackupTool();await readBackupActivity(token?.upgrade);return prepareDesktopBackup(occasion==="daily"?"daily":"manual");},
    cleanupIdle:cleanupForBackupRestart,
    // Closed main has no harness logger and exits immediately after cleanup.
    // The host supplies only its finite stage/code record; synchronously retain
    // that tiny line in this profile's existing log before generic refusal.
    traceClosed:stage=>closedTrace(`stage ${stage}`),
    // A backup stopped before it could start (folder or key gone): the Inbox
    // row and one notification, as after a failed capture (D3).
    announceFailure:()=>announceLastBackupFailure(),
    // A key Murage made or was shown before: the first run then asks first.
    recoveryKeyKnown:()=>Boolean(backupRecoveryKeys.lastKeyFile()),
    firstRunChanged:()=>firstRunBackupChanged(),
    setupView:()=>harnessJson("/api/setup?peek=1"),
    hasWindow:()=>BrowserWindow.getAllWindows().some(win=>!win.isDestroyed()&&win.isVisible()),
    idleSeconds:()=>{try{return powerMonitor.getSystemIdleTime();}catch{return null;}},
    recentInput:()=>Date.now()-lastDesktopInput<120000,
    firstNotice:async message=>{
      if(message.kind==="warning"){
        const activity=await readBackupActivity();
        if(activity.bots.some(bot=>bot.busy)||activity.groups.some(group=>group.working))return false;
      }
      if(!mainWindow||mainWindow.isDestroyed()||desktopShutdownStarted)return false;
      mainWindow.webContents.send("backup-schedule:first",message);
    },
    reportOutcome:line=>slog(line),
    reportProgress:name=>backupProgress?.stage(name),
    reportWorkerProgress:progress=>backupProgress?.worker(progress),
    reportCaptureFailure:(failure,handoff)=>{
      try{fs.mkdirSync(LOG_DIR,{recursive:true});fs.appendFileSync(path.join(LOG_DIR,"server.log"),`[${new Date().toISOString()}] backup capture failed ${JSON.stringify({...failure,...handoff})}\n`,{mode:0o600});}catch{/* Logging never changes backup authority or result. */}
    },
    capture:parameters=>runDesktopRecovery("backup-encrypted",parameters),
    argv:()=>process.argv,
    noteBudget:budget=>sentinelHost?.backupBudget(budget),
    restartForBackup:(arm,token)=>{
      const args=[...normalArgs(),BACKUP_MODE_ARGUMENT];
      return returnToWorkspaceAfterBackup({destination:{kind:"backup",args},afterCleanup:()=>{if(token?.cancelled)throw Error("BACKUP_ADMISSION_STOPPED");const budget=arm();if(budget)args.push(budget);}});
    },
    relaunch:async(mode,budgetArgument,token)=>{
      // Back to the workspace after a backup-mode capture, whatever its
      // outcome: one relaunch, the progress window destroyed before the quit,
      // and a bounded exit if the quit is still held (backup-offline-return.mjs).
      if(mode==="normal")return returnToWorkspaceAfterBackup();
      const args=withoutBackupBudgetArgument(process.argv.slice(1)).filter(arg=>arg!==BACKUP_MODE_ARGUMENT);
      serverStopReason.note(mode==="backup"?"backup":"restart");
      if(mode==="backup"){args.push(BACKUP_MODE_ARGUMENT);if(budgetArgument)args.push(budgetArgument);}
      return await new Promise((resolve,reject)=>{
        const queued=setImmediate(()=>{
          if(token?.cancelled){reject(Error("BACKUP_ADMISSION_STOPPED"));return;}
          try{
            Promise.resolve(returnToWorkspaceAfterBackup({destination:{kind:mode==="backup"?"backup":"normal",args},
              afterCleanup:()=>{if(token?.cancelled)throw Error("BACKUP_ADMISSION_STOPPED");}})).then(resolve,reject);
          }catch(error){reject(error);}
        });
        if(token)token.cancelQueued=()=>{clearImmediate(queued);reject(Error("BACKUP_ADMISSION_STOPPED"));};
      });
    },
  });
  // 1.0.9 Sentinel: publish the committed backup state once, now that the folder/key check exists, so a restart or an
  // upgrade states it again (before the first backup: on or off and when one is due, never a verification).
  // Publication occurs only after backupStartupDispatch reconciles the raw state.
}
// The OS ending the session is heard from the first moment, before any window (session-end.mjs): Linux/macOS through powerMonitor,
// Windows through a hidden stand-in window until the first real one. Queued ahead of the boot block, like the sleep hook below.
app.whenReady().then(() => {
  powerMonitor.on("shutdown",()=>sessionEnd.shutdown());
  listenForSessionEndWithoutWindows();
}).catch((error) => slog(`session-end listener: ${error?.message ?? error}`));
// Registered before the first boot (this callback is queued ahead of the boot block below, and powerMonitor may only be used once the app is ready): a sleep
// during a long upgrade must not read as a stalled start when the machine wakes. It is its own callback so the boot block references nothing but its own wiring.
app.whenReady().then(() => {
  powerMonitor.on("suspend", () => { bootSystemSuspended = true; try { upgradeScreen?.suspend(); } catch { /* cosmetic */ } });
  powerMonitor.on("resume", () => { bootSystemSuspended = false; try { upgradeScreen?.wake(); } catch { /* cosmetic */ } });
}).catch(() => { /* without the hook the boot probe simply keeps its own clock */ });
// The explicit configuration command owns stdin; it exits before desktop
// startup and never places proxy credentials in process arguments or logs.
// Do not await at module scope: Electron must finish loading main before ready.
const browserNetworkConfiguration = runBrowserNetworkCommand({
  argv: process.argv, input: process.stdin, store: browserProxyStore(),
  ready: () => app.whenReady(), exit: code => app.exit(code),
  write: line => process.stdout.write(line),
});

const desktopStartup = app.whenReady().then(async () => {
  if (process.argv.includes("--browser-network-config")) { await browserNetworkConfiguration; return; } // configuration exits without starting the desktop
  if (await takeLaunchCloudLink()) return; // a cold-start door link was handed to a relaunched copy; this one exits
  cloudLive.start(); // schedules the first probe ~15 s out, unref'd; never awaited, never blocks the first paint
  desktopMark("app.ready");
  assertDesktopStartupActive();
  if(closedBackupRequested){
    closedTrace("ready");acquireDesktopDataOwner();closedTrace("owner");await initializeSentinelHost({closed:true});await initializeBackupScheduleHost();closedTrace("host");desktopRecoveryMode=true;
    const dispatch=backupStartupDispatch({host:backupScheduleHost,closed:true,publish:()=>backupScheduleHost?.publishCommitted()});
    if(dispatch.route==="closed-blocked"){void finishClosedBackup({status:"unavailable",reason:"state-unavailable"});return;}
    // The worker waits for desktopStartup; never await it from this callback.
    void desktopStartup.then(()=>desktopBackupTool.waitReady().catch(()=>{})).then(()=>{closedTrace("run");return backupScheduleHost.runClosedDue();}).then(result=>{closedTrace(`result ${result?.status}${result?.reason?" "+result.reason:""}`);return finishClosedBackup(result);}).catch(()=>{closedTrace("failed");return finishClosedBackup({status:"unavailable"});});
    return;
  }
  // An install this app (any version since 1.0.20) started paused these jobs;
  // whatever runs next puts them back, before the closed-app job is rebuilt.
  if (app.isPackaged) desktopUpdateLaunchPause().resume();
  // Show something now: browser host, backup check and server boot (up to the
  // 60s health cap) all run before the real window can load. Not for login
  // launches, which start quietly, nor for backup-mode relaunches.
  if (app.isPackaged && !process.argv.includes(BACKUP_MODE_ARGUMENT) && !process.argv.includes("--murage-login")) {
    let wasOpenedAtLogin = false;
    try { wasOpenedAtLogin = app.getLoginItemSettings().wasOpenedAtLogin === true; } catch { /* unsupported platform */ }
    if (!wasOpenedAtLogin) {
      const splashUserData = () => app.getPath("userData"), splashVersion = () => app.getVersion();
      const picture = null; // No saved faces or tips on the startup page.
      const mode = splashMode({ userData: splashUserData, appVersion: splashVersion });
      let reducedMotion = false;
      try { reducedMotion = systemPreferences.getAnimationSettings?.().prefersReducedMotion === true; } catch { /* not supported here */ }
      // created hidden: it is drawn after the grace, and only if the window is not ready by then (splash.shown, splash.line come from its own clock)
      startupSplash = createStartupSplash({ BrowserWindow, dark: () => (readPersistedSkin() ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light")) === "dark", icon: APP_ICON, language: app.getLocale?.(), onUserClose: requestOwnerQuit, mode, picture, workArea: (w) => screen.getDisplayMatching(w.getBounds()).workArea, version: splashVersion, reducedMotion, sinceLaunchMs: () => process.uptime() * 1000, onWhatsNew: () => startupIpc.requestWhatsNew(), onMark: desktopMark });
      desktopMark("splash.created");
    }
  }
  const connectionError = error => dialog.showErrorBox("Murage server connection", error.message);
  const serverConnections = createServerConnections({ BrowserWindow, session, onError: connectionError });
  const serverMenu = Menu.buildFromTemplate([{ label: "Server", submenu: [{ label: "Connect to server…", click: () => openServerPrompt({ BrowserWindow, session, connections: serverConnections, parent: mainWindow ?? undefined, onError: connectionError }) }] }]);
  // Electron 45 has no Menu.clear (it was never public), so the menu is rebuilt rather than emptied and refilled.
  function ownerQuitMenu(menu) {
    const rebuilt = new Menu();
    for (const item of menu.items) {
      if (item.role === "quit") rebuilt.append(new MenuItem({ label: item.label, accelerator: item.accelerator, click: requestOwnerQuit }));
      else if (item.submenu) rebuilt.append(new MenuItem({ id: item.id, label: item.label, sublabel: item.sublabel, toolTip: item.toolTip, role: item.role,
        type: "submenu", enabled: item.enabled, visible: item.visible, submenu: ownerQuitMenu(item.submenu) }));
      else rebuilt.append(item);
    }
    return rebuilt;
  }
  const applicationMenu = Menu.getApplicationMenu() && ownerQuitMenu(Menu.getApplicationMenu());
  if (applicationMenu) {
    applicationMenu.append(serverMenu.items[0]);
    Menu.setApplicationMenu(applicationMenu);
  } else Menu.setApplicationMenu(serverMenu);
  if (app.isPackaged) {
    const stepBackItems = helpStepBacks(app.getVersion()).map(release => ({ label: `Prepare to reinstall Murage ${release}…`, click: () => { void prepareForPreviousVersion(release).catch(() => {}); } }));
    const currentMenu = Menu.getApplicationMenu();
    const helpItem = currentMenu?.items.find(item => item.role === "help" || item.label === "Help");
    if (helpItem?.submenu) { for (const item of stepBackItems) helpItem.submenu.append(new MenuItem(item)); Menu.setApplicationMenu(currentMenu); }
    else if (currentMenu) { currentMenu.append(new MenuItem({ label: "Help", submenu: stepBackItems })); Menu.setApplicationMenu(currentMenu); }
  }
  if (app.isPackaged) acquireDesktopDataOwner();
  // Arbiter imgA F4: a sidecar a crashed launch left behind is stopped on every boot, before any route below can
  // return (offline backup, update wait, recovery page). Stop-only and bounded; companion starts join it.
  void reconcileCompanionOrphans({ sidecarSeal: safeStorageSeal(safeStorage), log: slog });
  if (app.isPackaged) await initializeSentinelHost();
  await initializeBackupScheduleHost();
  desktopMark("backup-host.ready");
  initializeNotifySurfaces();
  initializeAttentionActions();
  const backupDispatch=backupStartupDispatch({host:backupScheduleHost,runningVersion:app.getVersion(),backupMode:process.argv.includes(BACKUP_MODE_ARGUMENT),publish:()=>backupScheduleHost?.publishCommitted()});
  if(backupDispatch.blocked){showDesktopRecovery("BACKUP_REQUESTED");return;}
  // A settled wait whose installer offer or landed hops were unreadable pauses for review (BW-B9).
  if(backupDispatch.offerInvalid||backupDispatch.hopsInvalid){ensureDesktopUpdater(false);pauseForReview("BACKUP_UPGRADE_REVIEW_REQUIRED");return;}
  const openProgress=failedStep=>openBackupProgressWindow({BrowserWindow,baseDir:__dirname,failedStep,
    language:desktopStepUpLanguage({system:systemLanguage(),readDesktopConfig:()=>fs.readFileSync(path.join(ownedDesktopDataDir(),"config.json"),"utf8")}),
    skin:readPersistedSkin()??(nativeTheme.shouldUseDarkColors?"dark":"light"),kind:backupProgressKind(backupScheduleHost.internalStatus())});
  if(stoppedStep && backupDispatch.route==="workspace" && startupSplash?.win){
    try{
      if(!startupSplash.win.isDestroyed() && backupScheduleHost?.internalStatus().phase==="needs-review"){
        const frame=startupSplash.stoppedFrame=openProgress(stoppedStep);
        startupSplash.win.once("show",frame.destroy);
        startupSplash.win.once("resize",frame.destroy);
        startupSplash.win.once("closed",frame.destroy);
      }
    }catch{ /* A stopped frame must never hold up the workspace. */ }
  }
  if(backupDispatch.route==="offline"){
    // No normal writers or credential migrations start before this private claim.
    desktopRecoveryMode=true;
    // A slow first check of the backup tool (macOS still assessing the app)
    // must not turn this backup into one that needs review: wait for it.
    // The window would otherwise stay blank while the first backup is taken.
    try{backupProgress=openProgress();}catch(error){slog(`backup progress window not shown: ${error?.message??error}`);}
    // 1.0.7 RC6: every outcome ends with Murage open again. Success, failure,
    // a thrown error or the ceiling destroy the progress window and relaunch
    // normally (the failure notice follows once it is open); only a run that
    // never got as far as closing anything shows the Backup mode page.
    const operation = deferredStartup.begin({ deadlineMs: backupScheduleHost.offlineCeilingMs() + 30_000 });
    void runOfflineBackup({
      operation,
      run:()=>desktopStartup.then(()=>desktopBackupTool.waitReady().catch(()=>{})).then(()=>backupScheduleHost.resumeOffline()),
      abandon:()=>backupScheduleHost.abandonOffline(),
      ceilingMs:backupScheduleHost.offlineCeilingMs(),
      returnToWorkspace:returnToWorkspaceAfterBackup,
      shutdownStarted:()=>desktopShutdownStarted,
      showCleanupFailure:cleanupFailed,
      showBackupMode:()=>showDesktopRecovery("BACKUP_REQUESTED"),
      destroyProgress:()=>{const progress=backupProgress;backupProgress=null;progress?.destroy();},
      log:line=>slog(line),
    }).then(result => operation.observe(Promise.resolve(result)), error => operation.fail(error));
    return;
  }
  if(backupDispatch.route==="upgrade-failed"){
    ensureDesktopUpdater(false);
    showDesktopRecovery("backup-failed",{updatePause:true,backupFailed:true});
    return;
  }
  // W-D7: say so when the last backup stopped, once the harness is up.
  if(backupScheduleHost)void desktopStartup.then(announceLastBackupFailure).catch(()=>{});
  // 1.0.7: and say so when the Back up now that closed Murage worked.
  if(backupScheduleHost)void desktopStartup.then(announceLastBackupResult).catch(()=>{});
  if(["handoff-prepared","offline-claimed","capturing"].includes(backupScheduleHost?.internalStatus().phase))backupScheduleHost.interruptIncomplete();
  const upgrade=backupScheduleHost?.pendingUpgrade();
  if(upgrade){
    const updater=ensureDesktopUpdater(false);
    if(upgrade.offerInvalid||upgrade.hopsInvalid){pauseForReview("BACKUP_UPGRADE_REVIEW_REQUIRED");return;}
    if(upgrade.phase==="install-requested"&&upgrade.candidate.version===app.getVersion()){
      await backupToolCheck;
      await backupScheduleHost.completeUpgrade(app.getVersion());
    }else if(upgrade.phase==="install-requested"&&process.platform!=="darwin"){
      // A fresh process is running the old version. Retire this request without replaying the installer.
      backupScheduleHost.abandonRequestedInstall(app.getVersion(),upgrade);
    }else{
      desktopRecoveryMode=true;
      startupDecisionPending=true;
      startupSplash?.set({title:"Murage",line:updateRecoveryWords(app.getLocale?.())["installer-wait"],controls:{quit:updateRecoveryWords(app.getLocale?.()).quit},keepOpen:true});
      if(upgrade.phase==="install-requested")void desktopStartup.then(startUpdateGate).catch(()=>pauseForReview("BACKUP_UPGRADE_REVIEW_REQUIRED"));
      else{
        const operation = deferredStartup.begin();
        void desktopStartup.then(()=>resumeBackedUpInstall({backup:backupScheduleHost,updater,currentVersion:app.getVersion(),operation,cleanup:()=>resumedUpdate.cleanup()})).then(result => { operation.observe(Promise.resolve(result)); }, error => { if(error?.code==="BACKUP_UPGRADE_CLEANUP_FAILED")operation.terminal();else operation.fail(error); });
      }
      return;
    }
  }

  if(!process.argv.includes(BACKUP_MODE_ARGUMENT))backupScheduleHost?.completeReturn();
  if (app.isPackaged && backupDispatch.route==="recovery") {
    await backupToolCheck;
    showDesktopRecovery("BACKUP_REQUESTED");
    return;
  }
  if (app.isPackaged) {
    assertRestoreReviewed(ownedDesktopDataDir());
    // The child receives a canonical explicit override, so only this parent
    // can decide whether this was originally the default legacy installation.
    // Both target ownership and source ownership precede the rename.
    migrateLegacyDataDirectory({
      dataDir: ownedDesktopDataDir(),
      legacyDataDir: path.join(app.getPath("home"), ".opengrokbot"),
      enabled: process.env.MURAGE_DATA_DIR === undefined && !desktopSelectionActive,
    });
    assertRestoreReviewed(ownedDesktopDataDir());
  }
  if (app.isPackaged) app.setAsDefaultProtocolClient("murage");
  // Linux AppImage: nothing registers murage:// unless something integrates it; write the handler for this copy at ready.
  if (app.isPackaged && process.platform === "linux") void ensureLinuxUrlHandler({ app }).then((outcome) => { if (outcome.reason === "failed") console.warn("[cloud] linux url handler: not registered"); }).catch(() => console.warn("[cloud] linux url handler: not registered"));
  configureRestoredDesktopConnections();
  if (process.platform === "darwin") app.dock.setIcon(APP_ICON);
  secureCredentials = await loadSecureCredentials();
  desktopMark("credentials.loaded");
  assertDesktopStartupActive();
  if (app.isPackaged) {
    await secureComposioConfig();
    desktopMark("composio-config.secured");
    assertDesktopStartupActive();
    await secureWorkspaceConfig();
    desktopMark("workspace-config.secured");
    assertDesktopStartupActive();
  }
  // Boot migrations above are deliberately sequential. From this point on,
  // every account/API-key writer must use the shared serialized state.
  // An unreadable store must not become a WRITE of an empty document.
  secureCredentialState = createSecureCredentialState(secureCredentials, saveSecureCredentials, {
    writable: !credentialStoreUnavailable,
  });
  secureCredentials = secureCredentialState.read();
  const hostedAccount = ensureCompanionAccountService();
  // Main-app permissions (S1-T2, adapted from OpenMausBot #986). Only the owned
  // main window's top frame on the renderer origin gets the microphone,
  // notifications, clipboard and full screen, plus Electron 45's video-only display-capture
  // routing into the guarded display handler below. Camera, devices and every
  // foreign, opaque, subframe or unowned-window request are refused. The viewer,
  // browser, VM workspace and server windows keep their own deny-by-default
  // partitions and are not governed by this default-session policy.
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    let allowed = false;
    try {
      allowed = mainAppPermissionRequestAllowed({ contents, permission, details, ownedContents: ownedMainContents(), origin: trustedRendererOrigin() });
    } catch {
      allowed = false;
    }
    callback(allowed);
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    try {
      return mainAppPermissionCheckAllowed({ contents, permission, requestingOrigin, details, ownedContents: ownedMainContents(), origin: trustedRendererOrigin() });
    } catch {
      return false;
    }
  });
  // Display capture remains user-initiated. The renderer first sends a
  // short-lived one-shot intent, then calls getDisplayMedia in the same click.
  // The handler binds that request to the same frame/origin, rejects audio,
  // and requires Electron's active user-gesture signal.
  if (process.platform === "darwin" || process.platform === "linux") {
    session.defaultSession.setDisplayMediaRequestHandler(
      (request, callback) => {
        displayMediaRequestCount += 1;
        if (!displayMediaGuard.consume(request, rendererOrigin())) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        const capabilities = desktopCapabilities({
          platform: process.platform,
          env: process.env,
          packaged: app.isPackaged,
        });
        const captureHost =
          process.platform === "darwin" ? "darwin" : capabilities.host.session;
        if (!capabilities.screenPreview.available) {
          respondToDisplayMediaRequest(callback, {});
          return;
        }

        desktopCapturer
          .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
          .then((sources) => {
            const source = selectCaptureSource({
              sources,
              host: captureHost,
              primaryDisplayId:
                process.platform === "linux" && captureHost === "x11"
                  ? screen.getPrimaryDisplay().id
                  : null,
            });
            if (!source) {
              console.warn(
                `[screen-preview] rejected ${captureHost} source set (${sources.length} candidates)`,
              );
            }
            respondToDisplayMediaRequest(callback, source ? { video: source } : {});
          })
          .catch((error) => {
            console.warn("[screen-preview] source discovery failed:", error);
            respondToDisplayMediaRequest(callback, {});
          });
      },
      { useSystemPicker: false },
    );
  }
  // The owned-main gate above, not Electron's raw ipcMain (B6).
  registerCuaIpc(ipcMain);
  androidDevice.registerIpc(ipcMain);
// W-D5: an adb daemon a crashed or force-closed run left behind still holds
// that run's sockets (the old debugging port on Windows). Stop it now.
void androidDevice.reclaimOrphan().catch(() => {});
  registerUpdaterIpc(ipcMain);
  // Start the CUA daemon before the window so the harness can pick up the
  // connection descriptor on first render. Never blocks window creation on
  // failure — computer use degrades to "unavailable", the rest still works.
  cuaReady =
    process.platform === "darwin" || process.platform === "linux" || process.platform === "win32"
      ? startCua().catch((e) => {
          console.error("[cua] start failed:", e);
          return { mode: "unavailable", reason: String(e) };
        })
      : Promise.resolve({ mode: "unavailable", reason: "unsupported-platform" });
  if (app.isPackaged) {
    // The embedded harness receives this descriptor only over its private
    // utility-process port. Never leave the master token in userData where a
    // shell-capable bot running as the same OS user could read it.
    removeBrowserConnectionDescriptor();
    await ensureBrowserHost().catch((error) => {
      slog(`browser host unavailable before server start: ${error?.message ?? error}`);
    });
    desktopMark("browser-host.ready");
    assertDesktopStartupActive();
    serverReady = await startServerPackaged();
    desktopMark("server.ready");
    // U-14 startup readback: a harness spawned from the encrypted document
    // releases any fence left by a previous child once its revision matches.
    if (serverReady && providerBankReconciliation.uncertain) {
      void providerBankReconciliation
        .settle({ diskBank: secureCredentials.modelProviderConnections ?? "[]", post: postModelProviderCommit })
        .catch(() => slog("model connections remain fenced: startup readback did not confirm the saved bank"));
    }
  }
  assertDesktopStartupActive();
  // The companion the user left on comes back without anyone finding the
  // toggle again, after the harness port is settled, with the exact options
  // the IPC handler uses. A failed start is retried a few times by the one
  // restart owner (companion-restart.mjs), and the panel shows the last
  // error if every try fails; it never delays
  // the window.
  if (app.isPackaged && !serverReady) {
    // LOWDISK-DESIGN rev3a DESIGN 5: a 74 anywhere in the launch names the full disk, whatever the last attempt ended as.
    showDesktopRecovery(serverStartLowDisk ? "DISK_FULL" : memoryUpgradeBlocked ? "MEMORY_UPGRADE_BLOCKED" : serverStartSlow ? "STARTUP_SLOW" : serverStartConflictOnly ? "PORT_CONFLICT" : "STARTUP_FAILED");
    return;
  }
  if (serverReady && companionEnabledAtRest()) {
    // Retried after 5, 15 and 30 s while still wanted; never rejects.
    void companionRestarter.launchStart().then(state=>{
      if(state===null)backgroundLifecycle?.observePhones(null);
    });
  }
  const background=initializeBackgroundLifecycle();
  // Off-site backup controls are set up while the window opens (two module loads
  // and a tool check); until then their status reads "unavailable", and the
  // automatic upload poll starts once they are ready (below).
  backupRemoteInitializing=true;
  backupRemoteReady=initializeBackupRemoteHost().catch(()=>{backupRemoteHost=null;slog("remote backup controls unavailable; normal workspace startup continues");}).finally(()=>{backupRemoteInitializing=false;});
  const backgroundReady=background.lifecycle.start();
  const loginLaunch=background.login.launchedAtLogin();
  if(loginLaunch)await backgroundReady;else void backgroundReady.catch(error=>slog(`background startup: ${error.message}`));
  assertDesktopStartupActive();
  if(mainWindow&&!mainWindow.isDestroyed())background.lifecycle.open();
  else createWindow({quiet:loginLaunch&&background.lifecycle.shouldStartQuietly()});
  // Cloud Door v2: a Connect the home enrolled before a restart is finished, and a device from a cancelled Connect that the
  // home has not confirmed forgetting yet is removed there now. Never throws; the next door open tries again.
  if(cloudHome?.client?.settleUnfinished)void cloudHome.client.settleUnfinished().catch(()=>console.log("[cloud] door: settle-failed"));
  powerMonitor.on("suspend",()=>backgroundLifecycle?.setSuspended(true));
  powerMonitor.on("resume",()=>{backgroundLifecycle?.setSuspended(false);void attentionSurfaces?.sync();});
  // 1.0.10 C3: the server counts the suspension as sleep, so an open card's deadline and the stall watchdog do not read it as silence.
  // The server also measures a frozen process itself; this covers a suspension it kept running through (Windows modern standby).
  for(const state of ["suspend","resume"])powerMonitor.on(state,()=>{try{serverProc?.postMessage({type:"murage:power",state});}catch{/* the server is restarting; its own tick covers a freeze */}});
  // 1.0.9 Sentinel: sleep pauses sampling (no missed-window catch-up); registration and proof run in the background.
  powerMonitor.on("suspend",()=>sentinelHost?.suspend());
  powerMonitor.on("resume",()=>sentinelHost?.resume());
  sentinelHost?.startBackground();
  // Cloud Door v2: silent reattach after sleep. A revoked computer closes its Cloud window; the Connect panel then shows.
  powerMonitor.on("resume",()=>{
    const client=cloudHome?.client;
    if(!client)return;
    void client.pairedHomes().then(homes=>Promise.all(homes.map(async({homeId})=>{
      const result=await client.resume(homeId);
      if(result.disconnected){showCloudConnect(homeId);console.log("[cloud] door: revoked");}
    }))).catch(()=>console.log("[cloud] door: resume-failed"));
  });
  stopDeskPresence=startDeskPresenceReporting();
  // Reconcile incomplete setup and resume interrupted sign-out only after the
  // local app is usable. This background network work never gates LAN pairing
  // or the first window.
  startCompanionUsageReports(hostedAccount);
  void hostedAccount.restore().catch(() => {});
  // H184-A row B: a sign-out owed to the server is retried on reconnect (checked every minute) and on resume, before any
  // connector may start (startManagedCompanionConnection refuses while it is owed).
  const companionRevokeWatcher = createRevokeRetryWatcher({
    pending: () => hostedAccount.revokeOwed(),
    isOnline: () => net.isOnline(),
    retry: () => hostedAccount.retryOwedRevoke(),
  });
  void companionRevokeWatcher.start();
  powerMonitor.on("resume", () => void companionRevokeWatcher.wake());
  // Registration is optional network work. Start it only after the local
  // server and first window are usable, then update the server child over its
  // private parent port so Connected Apps becomes available without restart.
  // Registering while the store is unreadable would mint a SECOND installation
  // identity for a user who already has one — the first thing they would
  // notice is every connected app gone, permanently.
  if (credentialStoreUnavailable) {
    slog("skipping connected-apps registration: the credential store was unreadable this launch");
  }
  if (app.isPackaged && composioBrokerUrl() && !credentialStoreUnavailable) {
    // Optional writer: an unchanged derivation (registration aborted at quit,
    // transient broker outage) skips native encryption. A 401 invalidation or
    // a completed registration still persists through the same queue.
    //
    // `registrationAllowed` is false once the FluxRouter broker is configured:
    // connected apps then come from a FluxRouter account and a new install
    // must never mint another anonymous Worker identity. An existing Worker
    // token is left untouched — it is what the claim moves, and what the app
    // falls back to while FluxRouter is unreachable.
    void connectedAppsAuthority().request({ operation: "register" }).finally(syncManagedComposioCredentials).catch(() => {
      if (!desktopShutdownStarted) slog("connected-apps registration did not complete");
    });
  }
  // FluxRouter connected apps: mint the broker token, then PREPARE the legacy
  // claim (health + /v1/me). Boot never asks the Worker to sign a claim for a
  // shared account — that waits for the user's button in Connected apps.
  if (fluxComposioLifecycleEnabled()) {
    void runComposioLifecycle().catch(() => {});
    startComposioLifecycleTimer();
  }
  // in-app auto-update (packaged only) — checks GitHub releases, downloads on
  // the user's click, installs on "Restart to update"
  ensureDesktopUpdater();
  app.on("activate", () => {
    if (!desktopShutdownStarted)backgroundLifecycle?.open();
  });
});
// With a main window, its first-paint reveal closes the splash; this is only for paths that never make one.
function closeSplashWhenNoMainWindow() {
  if (startupDecisionPending || startupSplash?.failed) return;
  if (recoveryWindow && !recoveryWindow.isDestroyed()) { closeStartupSplash(); return; }
  if (mainWindow && !mainWindow.isDestroyed()) return; // its reveal owns the splash
  if (desktopStartupFulfilled && deferredStartup.size === 0) closeStartupSplash();
}
// A Cloud link that arrived during startup drains once startup is through (and again on window load and the live flip).
void desktopStartup.then(() => cloudLinks.drain()).catch(() => {});
dispatchBadgeTask(parseMurageTask(process.argv));
void desktopStartup.then(()=>{if(!desktopRecoveryMode&&!desktopShutdownStarted){backupScheduleHost?.start();void backupRemoteReady.then(()=>{if(!desktopRecoveryMode&&!desktopShutdownStarted)startAutomaticRemoteBackups();});}}).catch(()=>{});
const startupSettleDeps = {
  record: recordStartupRefusal,
  cause: () => shutdownCause,
  automatic: () => { noteShutdownCause("automatic"); startupFailureExit = true; },
  closedBackup: () => closedBackupRequested,
  finishClosedBackup: error => {
    closedTrace(`startup failed ${String(error?.name??"Error").replace(/[^\w]/g,"").slice(0,40)} ${String(error?.code??error?.message??"").replace(/[^A-Z0-9_]/g,"").slice(0,60)}`);
    return finishClosedBackup({status:error?.name==="DataDirLeaseError"?"busy":"unavailable"});
  },
  success: () => { desktopStartupFulfilled = true; closeSplashWhenNoMainWindow(); },
  packaged: () => app.isPackaged,
  shutdownStarted: () => desktopShutdownStarted,
  closeSplash: closeStartupSplash,
  showRecovery: error => showDesktopRecovery(startupRecoveryReason(error?.code, error?.ioCause?.errno), { startupCode: error?.code }),
  showError: async error => { if ((await dialog.showMessageBox(startupFailureBox(error, LOG_DIR))).response === 0) await osShell.openPath(LOG_DIR); },
  cleanup: cleanupDesktopForExit,
  retain: retry => {
    void showStillClosing({ dialog, stage: desktopCleanupStage, quitAgain: retry, openDiagnostics: () => osShell.openPath(LOG_DIR) }).catch(recordStartupRefusal);
  },
  exit: code => app.exit(code),
};
void settleDesktopStartup(desktopStartup, startupSettleDeps).catch(error => terminalDesktopStartup(error, startupSettleDeps));

app.on("window-all-closed", () => {
  if(startupSplashClosing){startupSplashClosing=false;return;}
  if(backgroundLifecycle?!backgroundLifecycle.keepAliveWithoutWindows():process.platform!=="darwin") {
    if (!shutdownCause && !desktopStartupFulfilled) {
      noteShutdownCause("automatic");
      recordStartupRefusal({ code: "STARTUP_WINDOW_CLOSED" });
    }
    noteShutdownCause("automatic");
    app.quit();
  }
});
app.on("will-quit",()=>backgroundLifecycle?.dispose());
app.on("will-quit",()=>shortcutOwner?.dispose());

// EMBEDDING.md lifecycle rule: defer the first quit until the embedded
// daemon's async cleanup completes — it can't run after the host exits.
// Deadlines report incomplete cleanup; they never authorize releasing a live
// installation writer. The person may retry Quit or force quit through the OS.
// Covers the Linux daemon stop (stdin close, SIGTERM, SIGKILL; it may join a stop already in flight) with 1 s to spare.
const CUA_STOP_TIMEOUT_MS = LINUX_CUA_STOP_MS + 1_000;
let cuaCleanedUp = false;
let desktopCleanup = null;
let desktopCleanupStage = "owned harness";
let signalQuitRequested = false;

// Package managers, desktop watchdogs, and terminal launchers commonly stop
// Linux apps with SIGTERM/SIGINT. Convert the first signal into Electron's
// normal quit path so the embedded server, Cua descriptor/socket, and private
// AppImage stage receive the same bounded cleanup as a window close. A second
// signal keeps Node's default force-quit behavior because these are `once`
// listeners.
const requestSignalQuit = () => {
  if (signalQuitRequested) return;
  signalQuitRequested = true;
  noteShutdownCause("system");
  app.quit();
};
process.once("SIGINT", requestSignalQuit);
process.once("SIGTERM", requestSignalQuit);

/** "At the desk" is the Mac in use, not the window on screen (E1,
 * 2026-09-29): Electron reads a window covered by a terminal as hidden, and
 * the phones buzzed while Sean worked at the Mac. This process reports the
 * desk from powerMonitor as its own presence client (one id per launch, so a
 * fresh seq never meets a harness that remembers an older launch's), and the
 * window itself no longer reports (src/lib/presence.ts). */
let stopDeskPresence=()=>{};
function startDeskPresenceReporting(){
  const events=["lock-screen","unlock-screen","suspend","resume"];
  return startDeskPresence({
    clientId:`desk${randomUUID().replaceAll("-","")}`,
    idleState:(seconds)=>powerMonitor.getSystemIdleState(seconds),
    onPower:(listener)=>{
      const handlers=events.map(event=>[event,()=>listener(event)]);
      for(const [event,handler] of handlers)powerMonitor.on(event,handler);
      return()=>{for(const [event,handler] of handlers)powerMonitor.removeListener(event,handler);};
    },
    every:(fn,ms)=>{const timer=setInterval(fn,ms);timer.unref?.();return()=>clearInterval(timer);},
    // The route admits only the proven desktop surface, as every harness call
    // from this process is. A refused or failed report is dropped; the next
    // beat or change sends the state again.
    post:async(body)=>{
      const secret=serverReady&&!desktopShutdownStarted?await ensureDesktopSurfaceSecret():"";
      if(!secret)throw new Error("Murage is not ready yet.");
      const response=await fetch(`http://127.0.0.1:${SERVER_PORT}/api/presence`,{method:"POST",
        headers:{"content-type":"application/json","x-murage-surface":"desktop","x-murage-surface-secret":secret},
        body:JSON.stringify(body),signal:AbortSignal.timeout(DESK_POST_TIMEOUT_MS),redirect:"error"});
      if(!response.ok)throw new Error(`presence report refused (${response.status})`);
    },
    log:slog,
  });
}

function cleanupDesktopForExit(reason="user-stop",token) {
  if(reason==="user-stop"&&!token?.stopNoted)backupScheduleHost?.noteStop?.({quit:true});
  if(token?.cancelled)throw Error("BACKUP_ADMISSION_STOPPED");
  serverStopReason.logOnce();
  stopDeskPresence();stopDeskPresence=()=>{};
  // 1.0.9 Sentinel: flush the desktop producer. Quitting never unregisters Sentinel or stops a scheduled scanner; on
  // Windows it ends only the fallback supervisor this app started (sentinel-host.mjs shutdown).
  void sentinelHost?.shutdown().catch(()=>{});
  stopAutomaticRemoteBackups();
  backupScheduleHost?.stopPolling();
  desktopShutdownStarted = true;
  // Before the harness stop below: its exit would otherwise restart the win32 computer-use driver mid-cleanup.
  beginCuaShutdown();
  const localEngineLoginEnded = localEngineLogin.shutdown().catch(() => {});
  modelSignIn.dispose();
  mcpServers.dispose();
  notificationAuthorization.invalidate();showApprovalNotification.dispose();bannerNative?.dispose();attentionMain?.stopRecovery();attentionSurfaces?.dispose();
  desktopBackupTool.invalidate();
  desktopResticTool?.invalidate();
  remoteBackupAttestation.abort();
  // Optional hosted registration must not hold the credential queue open for
  // its network timeout. Cancel the request, then drain actual writes below.
  managedComposioShutdown.abort();
  // An internal cleanup (update, backup, restore) goes on to restart into this installation, so it succeeds only once ownership is released: never
  // on an owner Quit that left the lease on a full data disk (D7 below; ASTRA n4:16271), whether it joins that Quit or comes after it.
  const released = () => { if (desktopDataOwner) throw Object.assign(new Error("Installation ownership was kept: the data disk is full"), { code: "LEASE_IO" }); };
  if (cuaCleanedUp) return reason === "user-stop" ? Promise.resolve() : Promise.resolve().then(released);
  const pending = [...ownedServerChildren].find(child => child.writing);
  // A kill request is not an exit receipt. Leave the lease for crash recovery if the OS never answers.
  if (reason === "user-stop" && pending?.writing !== "recovery") {
    const deadline = setTimeout(() => {
      if (pending && !pending.exited) void pending.stop({ graceful: false }).catch(() => {});
      app.exit(0);
    }, SERVER_CHILD_STOP_TIMEOUT_MS);
    void Promise.allSettled([desktopStartup, pending?.exit]).then(() => clearTimeout(deadline));
  }
  if (desktopCleanup) return reason === "user-stop" ? desktopCleanup : desktopCleanup.then(released);
  // Release the sleep blocker synchronously; child shutdown is awaited below.
  syncCompanionKeepAwake(false);
  // The bundled adb daemon is not a child: it forks itself off the first adb
  // command and stays, holding its port. Stop the one this app started now
  // so it overlaps the rest of shutdown. The bounded stage below observes
  // completion before installation ownership can be released.
  const androidStopped = Promise.all([androidDevice.stop().catch(() => {}), localEngineLoginEnded]);
  // A live dictation or recorder session runs its own helper app that holds
  // the mic or a global event tap. Signal both now so they exit in parallel
  // with the harness. The first stage below keeps cleanup, and installation
  // ownership, pending until each helper's exit is observed (B5). A failed
  // stop marker or the owned-work deadline rejects that stage and is reported;
  // the next Quit signals the still-owned helper again.
  const nativeHelpersStopped = Promise.all([
    nativeActions.appleSpeech ? stopSpeech() : undefined,
    stopRecorder(),
  ]);
  nativeHelpersStopped.catch(() => {});
  try {
    browserSurface?.closeAll();
  } catch {}
  desktopCleanup = (async () => {
    // Reuse the existing owned-process cleanup copy for this helper too.
    desktopCleanupStage = "owned harness";
    await Promise.all([...ownedRelaunchHelpers].map(helper => helper.stop()));
    desktopCleanupStage = "native speech and recorder helpers";
    await awaitOwnedWork(nativeHelpersStopped, "Native speech or recorder helpers have not exited");
    const say = body => {
      slog(body);
      try { if (Notification.isSupported()) new Notification({ title: "Closing Murage", body, silent: true }).show(); } catch { /* the log remains */ }
    };
    if (pending && reason === "user-stop") say(pending.writing === "recovery"
      ? "Murage will close after finishing recovery."
      : `Murage is closing. Allow up to 20 seconds for ${pending.writing}.`);
    const writers = [...ownedServerChildren].map(child => child.recovery).filter(Boolean);
    const capture = reason === "user-stop" && backupScheduleHost?.captureSettled?.();
    if (capture) writers.push(capture);
    if (writers.length) {
      desktopCleanupStage = "backup or restore";
      const settled = Promise.allSettled(writers);
      if (pending?.writing === "recovery") await settled;
      else {
        try { await awaitOwnedWork(settled, "Backup is still running", SERVER_CHILD_STOP_TIMEOUT_MS / 2); }
        catch {
          if (capture) backupScheduleHost.abandonOffline();
          // The remaining half is for stopping and observing the exact writer below.
        }
      }
    }
    desktopCleanupStage = "owned harness";
    // A boot probe can join this stop. The lifecycle already bounds both grace and kill.
    if (pending && !pending.recovery) await Promise.all([...ownedServerChildren].map(child => child.stop()));
    else await awaitOwnedWork(Promise.all([...ownedServerChildren].map((child) => child.stop())), "The owned harness has not exited", SERVER_CHILD_STOP_TIMEOUT_MS);
    desktopCleanupStage = "desktop startup";
    try { await awaitOwnedWork(desktopStartup.catch(() => {}), "Desktop startup has not settled"); }
    catch (error) {
      if (reason === "user-stop") app.exit(0);
      throw error;
    }
    await awaitOwnedWork(desktopBackupTool.settled(), "Backup resource verification has not settled");
    await awaitOwnedWork(backupToolCheck, "Background job migration has not settled");
    await awaitOwnedWork(desktopResticTool?.settled() ?? Promise.resolve(), "Remote backup resource verification has not settled");
    desktopCleanupStage = "credential writes";
    await awaitOwnedWork(Promise.allSettled([...backupRemoteOperations]), "Remote backup operations have not settled");
    await awaitOwnedWork(Promise.allSettled([...credentialWrites]), "Credential writes have not settled");
    desktopCleanupStage = "companion startup";
    await awaitOwnedWork(Promise.all([...companionStarts]), "Companion startup has not settled");
    desktopCleanupStage = "owned companion";
    await awaitOwnedWork(stopDesktopCompanion({ remember: false }), "The owned companion has not stopped");
    desktopCleanupStage = "browser cleanup";
    await awaitOwnedWork(Promise.all([...browserLifecycleCleanups.values()]), "Browser cleanup has not settled");
    desktopCleanupStage = "browser host";
    await awaitOwnedWork(browserHost?.stop() ?? Promise.resolve(), "The owned browser host has not stopped");
    desktopCleanupStage = "computer-use startup/cleanup";
    if (process.platform === "win32") {
      // D14: ONE barrier on win32. The runtime's stop handles a pending start itself, so no cuaReady await first.
      await awaitOwnedWork(cuaCleanupStage({ stop: stopCua, ms: cuaStopStageMs("win32") }), "Computer-use cleanup has not completed");
    } else {
      await awaitOwnedWork(cuaReady, "Computer-use startup has not settled", CUA_STOP_TIMEOUT_MS);
      await awaitOwnedWork(stopCua(), "Computer-use cleanup has not completed", CUA_STOP_TIMEOUT_MS);
    }
    desktopCleanupStage = "android helper";
    // Both Android stop and a sign-in already finishing can remain pending.
    // A backup return must report that uncertainty, retaining the lease, just
    // like every owned-work stage above; it must never join this wait forever.
    await awaitOwnedWork(androidStopped, "Android helper or engine sign-in has not stopped");
    desktopCleanupStage = "installation lease release";
    if (desktopDataOwner) {
      try { desktopDataOwner.release({ exitedChildren: exitedServerChildren }); desktopDataOwner = null; } catch (error) {
        // MAIN-RULING n4:16195 (1), lowdisk-sites-DESIGN D7: an owner's Quit always completes on a full data disk. The release must first write its
        // closing seal (data-dir-lease.mjs publishRecord), which a full disk refuses; the record then stays exactly as a crash leaves it, and the next
        // start recovers a dead owner's record. An internal cleanup (update, backup, restore) and any other release failure keep ownership as before.
        if (reason !== "user-stop" || error?.code !== "LEASE_IO" || error.ioCause?.errno !== "ENOSPC") throw error;
        slog("installation lease left for the next start to recover: the data disk is full");
      }
    }
    cuaCleanedUp = true;
  })();
  const operation = desktopCleanup;
  void operation.finally(() => { if (desktopCleanup === operation) desktopCleanup = null; }).catch(() => {});
  return operation;
}

// Electron restarts a lost GPU process by itself; make the windows repaint.
// On macOS the main window can stay black anyway, so it is replaced: by the
// renderer recovery when the page died too, otherwise here once the new GPU
// process has had a moment to start.
app.on("child-process-gone", (_event, details) => {
  if (details?.type !== "GPU") return;
  gpuLostAt = Date.now();
  repaintAfterGpuLoss(BrowserWindow.getAllWindows());
  const lostAt = gpuLostAt;
  setTimeout(() => {
    // Renderer recovery may already have replaced the window for this loss.
    if (!mainRendererRecovering && lastWindowReplaceAt < lostAt) replaceMainWindow("gpu-lost");
  }, GPU_LOSS_SETTLE_MS).unref?.();
});

/** Swap the main window for a fresh one at the same place, shown only once it
 * has painted. The old window stays up until then. False when nothing was done. */
function replaceMainWindow(reason, url = null) {
  const old = mainWindow;
  if (pendingSwap || replacingMainWindow || desktopShutdownStarted || quitRequested || !old || old.isDestroyed()) return false;
  replacingMainWindow = true;
  lastWindowReplaceAt = Date.now();
  slog(`main window: replacing after ${reason}`);
  // A window still waiting for its startup reveal was meant to be shown.
  const revealWasPending = pendingRevealWindows.has(old);
  pendingRevealWindows.delete(old);
  let fresh = null;
  try { fresh = createWindow({ quiet: true, url }); } catch (error) { slog(`main window: replacement failed ${error?.message ?? error}`); }
  replacingMainWindow = false;
  if (!fresh || fresh === old || fresh.isDestroyed?.()) {
    if (mainWindow !== old && !old.isDestroyed()) mainWindow = old;
    return false;
  }
  const swap = pendingSwap = {
    old, fresh, done: false,
    wantVisible: old.isVisible() || revealWasPending,
    wantFocus: old.isFocused() || revealWasPending,
    wantMaximized: old.isMaximized() || maximizeOnShow.has(old),
  };
  // Closing the old window during the swap hides it and records the intent;
  // the lifecycle's own close handling would act on mainWindow, the fresh one.
  old.removeAllListeners("close");
  old.on("close", (event) => {
    if (desktopShutdownStarted || quitRequested || swap.done) return;
    const keepSettings = backgroundLifecycle?.keepAliveWithoutWindows?.() === true;
    if (old.deferSettingsClose?.(event, keepSettings)) return;
    if (!keepSettings) {
      // Closing means closing here: drop the replacement and let it close.
      swap.done = true;
      if (pendingSwap === swap) pendingSwap = null;
      if (!fresh.isDestroyed()) fresh.destroy();
      noteWindowClose(old); // its own listener went with the others above
      return;
    }
    event.preventDefault();
    swap.wantVisible = false;
    swap.wantFocus = false;
    backgroundLifecycle.notifyClosing(old);
    old.hide();
  });
  const finish = () => {
    if (swap.done) return;
    swap.done = true;
    if (pendingSwap === swap) pendingSwap = null;
    if (!fresh.isDestroyed()) {
      if (!old.isDestroyed() && old.webContents?.murageCallActive) {
        fresh.once("show", () => void dialog.showMessageBox(fresh, {
          type: "info", title: "Murage", message: "The call ended because Murage had to reopen this window.",
        }));
      }
      if (swap.wantMaximized) {
        if (swap.wantVisible) fresh.maximize();
        else {
          maximizeOnShow.add(fresh);
          fresh.once("show", () => { maximizeOnShow.delete(fresh); if (!fresh.isDestroyed()) fresh.maximize(); });
        }
      }
      // Focus follows the old window as it is now (the person may have
      // opened it from the tray and then switched away).
      const focus = !old.isDestroyed() && old.isVisible() ? old.isFocused() : swap.wantFocus;
      if (swap.wantVisible) {
        if (focus) { fresh.show(); fresh.focus(); } else fresh.showInactive();
      }
    }
    if (!old.isDestroyed()) old.destroy();
  };
  fresh.once("ready-to-show", finish);
  return true;
}

app.on("before-quit", () => { browserPopouts.closeAll(); cloudHome?.browserPopouts.closeAll(); });
// meetgreet 1.0.19 (quit-notice.mjs): one line per quit naming its cause and profile; a separate-profile copy that is quit by
// someone else (another app's quit to the shared bundle id, the system, automation) says so on screen before it closes.
let quitAnnounced = false;
function announceQuit(cause) {
  if (quitAnnounced) return;
  quitAnnounced = true;
  const { log, notice } = quitAnnouncement({ cause, customProfile: hasCustomUpdaterProfile(process.env) });
  slog(log);
  if (notice) { try { if (Notification.isSupported()) new Notification({ title: notice.title, body: notice.body, silent: true }).show(); } catch { /* the log line stands */ } }
}
app.on("before-quit", (e) => {
  const backupInternalQuit=internalBackupQuit||returnAuthority.internalQuit;
  if(!backupInternalQuit)backupScheduleHost?.noteStop?.({quit:true});
  if (!shutdownCause) {
    // Backup and the vendored updater mark their native app before calling quit.
    shutdownCause = app.murageShutdownCause || (backupInternalQuit ? "automatic" : "unclassified");
    if (shutdownCause === "unclassified") slog("desktop quit unclassified");
  }
  noteShutdownCause(shutdownCause);
  announceQuit(shutdownCause);
  app.murageShutdownCause=shutdownCause;
  quitRequested = true;
  backgroundLifecycle?.beginQuit();
  if (cuaCleanedUp && startupFailureExit) { e.preventDefault(); app.exit(1); return; }
  if(backupInternalQuit){
    if(!cuaCleanedUp){
      e.preventDefault();
      void cleanupDesktopForExit("internal").then(()=>setImmediate(quitAfterBackup)).catch(cleanupFailed);
    }
    return;
  }
  if(returnAuthority.nativeQuit){if(!cuaCleanedUp)e.preventDefault();return;}
  const updateCleanup = startupDecisionPending || updateRecoveryDescriptor || updateRequester || returnAuthority.attempt;
  revokeReturn(returnAuthority);
  finishUpdateWait();
  e.preventDefault();
  // The shared quit attempt joins cleanup and queues reentry after this native invocation unwinds.
  void joinExplicitQuit({app,authority:returnAuthority,cleanup:()=>cleanupDesktopForExit("user-stop",{stopNoted:true}),takeProgress:takeBackupProgress,
    onLeaving:()=>{finishUpdateWait();noteShutdownCause(shutdownCause || "unclassified");app.murageShutdownCause=shutdownCause;},
    onFailure:err=>{
      slog(`desktop cleanup incomplete (${desktopCleanupStage}, ${typeof err?.code === "string" ? err.code : "no code"}); installation ownership retained`);
      if (shutdownCause === "unclassified") return;
      if (updateCleanup) cleanupFailed(err);
      else void showStillClosing({ dialog, stage: desktopCleanupStage, quitAgain: requestOwnerQuit, openDiagnostics: () => osShell.openPath(LOG_DIR) }).catch(() => {});
    },log:line=>slog(line)}).catch(()=>{});
});

// Dependency-injected launchers keep inheritance at their own call boundary.
function spawnInherited(file, args, options) { return spawn(file, [...args], withHideInherit(options)); }
function execFileInherited(file, args, options, callback) { return execFile(file, [...args], withHideInherit(options), callback); }
