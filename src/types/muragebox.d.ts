// The narrow bridge the Electron preload exposes. Absent in the browser.

declare global {
type NativeSkillRecordingEvent = {
  type: "app" | "click" | "scroll" | "key" | "typing" | "clipboard" | "download";
  atMs: number;
  app?: string;
  windowTitle?: string;
  x?: number;
  y?: number;
  button?: "left" | "right" | "other";
  deltaY?: number;
  keycode?: number;
  meta?: boolean;
  control?: boolean;
  option?: boolean;
  shift?: boolean;
  /** Element identity for a click, from the accessibility tree. */
  role?: string;
  name?: string;
  identifier?: string;
  ancestry?: string[];
  /** Typed keystroke count (never the characters themselves). */
  keyCount?: number;
  /** Clipboard action kind — never its contents. */
  op?: "copy" | "cut" | "paste";
  /** Downloaded file name and its origin URLs. */
  filename?: string;
  whereFroms?: string[];
};

type SkillRecordingPayload = {
  name: string;
  description: string;
  /** TEACH-ENTRY D5: "Only {bot}" sends [botId]; absent = All my bots. */
  bots?: string[];
  durationMs: number;
  transcript: string;
  transcription?: { provider: "assemblyai"; model: string };
  audio?: string;
  events: Array<{
    type: "app" | "click" | "scroll" | "shortcut" | "typing" | "clipboard" | "download";
    atMs: number;
    app?: string;
    windowTitle?: string;
    direction?: "up" | "down";
    shortcut?: string;
    keyCount?: number;
    screenshot?: string;
    /** Element identity for a click. */
    role?: string;
    name?: string;
    identifier?: string;
    ancestry?: string[];
    /** Clipboard action kind — never its contents. */
    op?: "copy" | "cut" | "paste";
    /** Downloaded file name and its origin URLs. */
    filename?: string;
    whereFroms?: string[];
  }>;
};

  type DesktopCapabilities = {
    host: {
      platform: "darwin" | "linux" | "win32" | "other";
      /** The user's home folder, for showing paths as ~/… */
      homeDir?: string;
      label: string;
      session: "x11" | "wayland" | "headless" | "unknown";
      packaged: boolean;
    };
    windowChrome: "mac-inset" | "native";
    screenPreview: {
      available: boolean;
      interaction: "direct" | "portal-picker" | "none";
      reasonCode?: string;
    };
    dictation: {
      available: boolean;
      engine: "apple-speech" | "none";
      onDevice: boolean;
      reasonCode?: string;
    };
    localComputer: {
      available: boolean;
      support: "supported" | "limited" | "unsupported";
      enabled: boolean;
      status: "disabled" | "checking" | "starting" | "ready" | "error" | "stopped" | "unavailable";
      reasonCode?: string;
      message?: string;
      messageKey?: string;
      driverPath?: string;
      driverVersion?: string;
      driverSource?: "bundled" | "environment" | "user-local" | "path";
      session?: "x11" | "wayland" | "headless" | "unknown";
      compositor?: "gnome-mutter";
    };
  };

  interface DesktopWorkspaceBounds {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  interface BrowserSurfaceState {
    botId: string;
    open: boolean;
    url: string;
    title: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward?: boolean;
    visible: boolean;
    partition?: string | null;
    profile?: string | null;
    mode?: "compact" | "expanded" | null;
    code?: "renderer-gone" | "profile-deleted" | "evicted";
  }

  interface DesktopWorkspaceState {
    contextId: string;
    open: boolean;
    status: "opening" | "ready" | "error" | "closed";
    interactive: boolean;
    code?: "load-failed" | "renderer-gone";
  }

  type FirstBackupNotice = {kind:"warning";id:string}|{kind:"waiting"}|{kind:"done";time:string;count:number;recovered:boolean}|{kind:"clear"};
  interface BackupScheduleStatus {
    firstIdle?: boolean;
    retryAt?: number;
    supported:boolean; pending:boolean; enabled:boolean; revision:number; phase:string;
    /** 1.0.18: a backup waiting for space, its drive, or a busy file; it starts by itself. */
    waiting?:{drive:"backup"|"data"|null;volumes:{kind:"backup"|"data"|"shared";requiredBytes:number;freeBytes?:number;neededBytes?:number}[];cause:"space"|"drive"|"busy"|"interrupted";code:string;requiredBytes?:number;neededBytes?:number;since:number;nextAt:number;attempts:number};
    /** Unsupported only for now: the backup tool is still being checked. */
    checking?:boolean;
    /** Unsupported, and why, when it is not just the check: the backup tool
     * keeps failing its check, or a backup's close did not finish. */
    unavailable?:"tool"|"closing";
    preUpgradeSupported?:boolean;
    schedule:import("../../shared/backup-schedule").BackupSchedule;
    lastVerified?:import("../../shared/backup-schedule").BackupReceipt;
    closedAppSupported?:boolean;
    /** Why Murage can't reopen itself here (a BACKUP_RELAUNCH_* code). Every
     * backup reopens Murage, so setup is refused while this is set. */
    relaunchBlocked?:string;
    /** The last backup that couldn't start because these bots were waiting
     * for the person's answer: a due daily one (retried every minute) or a
     * Back up now. See shared/backup-waiting.ts. */
    heldBy?:{occasion:"daily"|"manual";since:number;bots:import("../../shared/backup-waiting").BackupWaitingBot[]};
    lastClosedResult?:import("../../shared/backup-schedule").BackupClosedResult;
    refs?:{installationRef:string;destinationRef:string;recoveryRef:string;destinationLabel:string;recoveryLabel:string};
    recoveryFolder?:string;
    /** Settings L5, decided by the desktop: whether this data folder may still
     * set backups up without a dialog, and how the first run's backup step ended. */
    firstRun?:{eligible:boolean;completed:"verified"|"off"|null;owed?:boolean};
    error?:string|null;
    /** Why the last backup stopped, while it waits to be cleared. */
    reviewReason?:string;
    /** The step it stopped on and the refusal that stopped it, both from
     * closed sets, and the item inside the data folder it was about. */
    captureFailure?:import("../../shared/backup-capture-failure.mjs").BackupCaptureFailure;
    /** What the last verified backup left out of the data folder, listed
     * after it (0.1.60 audit A-01). */
    lastSkipped?:import("../../shared/backup-skipped.mjs").BackupSkipped;
    /** Are the folder, the key file and Murage's data folder still the ones of set-up, checked now. Absent before set-up. */
    binding?:"current"|"changed"|"folder-missing"|"key-missing"|"unknown";
    /** How the newest attempt of any kind ended, from its one record. "succeeded" is the last checked backup itself. The others:
     * one that began and didn't end well, one that never began, one while Murage was closed that never began, no record of the
     * last attempt (a backup from an older version), or a record that can't be read or written. */
    lastAttempt?:"succeeded"|"failed"|"refused"|"closed"|"none"|"unknown";
    /** The last checked backup's file, looked for in the chosen folder now. */
    file?:"there"|"gone"|"changed"|"unknown";
    /** The next daily time after the last checked backup, with the time to catch up. */
    dueBy?:number;
    /** Scheduled backups are on but wait while a restore is finishing; they run by themselves afterwards. */
    restoreDeferred?:boolean;
  }
  interface BackupClosedStatus {
    supported:boolean;
    state:"unconfigured"|"staged"|"installed"|"disabled"|"disabled-removal-pending"|"unavailable";
    closedApp:boolean;
    lastClosedResult?:import("../../shared/backup-schedule").BackupClosedResult;
    /** Why the job can't be set up, when Murage can tell. */
    blocked?:"data-folder-shared"|"volume-app"|"volume-data"|"volume-both"|"app-file-shared"|"app-moved"|"job-wont-run"|"job-outdated";
    /** With blocked "app-file-shared": the app file to fix (chmod 755). */
    appFile?:string;
  }
  interface Window {
    /** B3 WP4: the Cloud-home window's own small bridge (electron/preload-cloud.cjs). Never present in the main window. */
    muragecloud?: {
      browserPopout?: {
        open?(botId: string): Promise<boolean>;
        close(botId: string): Promise<boolean>;
        currentState(): Promise<{ available: boolean; windows: { botId: string; open: boolean }[] }>;
        onState?(cb: (state: { botId: string; open: boolean }) => void): () => void;
      };
      homeId: string;
      platform: NodeJS.Platform;
      /** A Mac App Store or Windows Store build (preload-cloud.cjs): the star ask stays hidden. */
      storeBuild?: boolean;
      setUnreadCount(count: number): void;
      /** Seam S2 (provider MAIN): focus the main window's sign-in row for this engine. Absent until it lands. */
      openEngineSignIn?(engine: string): Promise<unknown> | void;
      /** S3R session, offers, display hand-off and payload acknowledgements over cloud-attention:*; main derives the home. */
      attention?: import("@/lib/attention-offer").AttentionBridge;
      approvalNotifications: {
        show(payload: { approvalId?: string; requestRef?: string; actionHash?: string; botId: string; threadId: string; requestId: string; messageId: string; requestTurnId?: string; title: string; body: string; silent?: boolean }): Promise<{ accepted: boolean }>;
        onOpen(callback: (target: { botId: string; threadId: string; messageId?: string; reconnectIncidentId?: string }) => void): () => void;
      };
      reachable(): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
      /** Settings: disconnect this computer from this window's own home. Main then closes the window and shows the Connect panel. */
      disconnectThisComputer?(): Promise<{ disconnected: true }>;
      /** Open an https link in the default browser. Main validates it; a Cloud-home window gets https only. */
      openExternal?(url: string): Promise<boolean>;
      /** A new bot's "Sign <bot> in to <engine>": main opens that sign-in in the local window. A bot id and an engine name only. */
      requestSignIn?(request: { bot: string; engine: string }): Promise<{ requested: true }>;
    };
    muragebox?: {
      platform: NodeJS.Platform;
      arch?: string;
      /** True in the Mac App Store and Windows Store builds. */
      storeBuild?: boolean;
      /** Write text to the system clipboard from the desktop process. Write-only, capped at 1 MB; there is no read. */
      copyText?(text: string): Promise<boolean>;
      backup?: {
        status(): Promise<{ supported:boolean; pending:boolean; unavailable?:"tool"|"closing" }>; restart(): Promise<{ restarting:boolean }>;
        /** Native save dialog; the private key never reaches the renderer. */
        createRecoveryKey(): Promise<{ cancelled:true }|{ saved:true; label:string; publicKey:string }>;
        /** A second copy of the key Murage made, saved where the person picks.
         * The secret is read and written in the desktop process. */
        saveRecoveryKeyCopy?(): Promise<{ cancelled:true }|{ saved:true; label:string; publicKey:string }|{ refused:string }>;
        /** A key an earlier release left in a folder that syncs to the cloud: names only. */
        recoveryKeyCloudNotice?(): Promise<{ provider:string; label:string }|null>;
        /** Moves that key, and the backups' reference to it, to this computer only. */
        moveRecoveryKey?(): Promise<{ moved:true; provider:string; label:string; folder:string; oldRemoved:boolean }|{ refused:string }>;
        keepRecoveryKeyHere?(): Promise<{ kept:true }>;
      };
      backupSchedule?: {
        onFirstNotice?(listener:(message:FirstBackupNotice)=>void):()=>void;
        deferFirst?(id:string):Promise<void>;
        status():Promise<BackupScheduleStatus>;
        selectReferences():Promise<BackupScheduleStatus|{cancelled:true}>;
        /** One act of setup: choose the backup folder, Murage writes the
         * recovery key itself, one confirmation. Older apps do not have it. */
        setUp?(options?:{existingKey?:boolean}|{firstRun:true}):Promise<(BackupScheduleStatus|{cancelled:true})&{created?:{label:string;publicKey:string|null;folder:string};refused?:string}>;
        configure(revision:number,choices:import("../../shared/backup-schedule").BackupSchedule&{allowIdleRestart?:boolean;allowClosedApp?:boolean}):Promise<BackupScheduleStatus>;
        /** One backup now through the Backup-mode restart; resolves as Murage restarts. */
        runNow(revision:number):Promise<BackupScheduleStatus>;
        /** Clears a backup that stopped without a confirmed result. */
        clearReview?(revision:number):Promise<BackupScheduleStatus>;
        /** Ends the first run's backup step: "verified" (the desktop re-checks
         * the receipt and archive) or "off" (backups stay off). Older apps do not have it. */
        finishFirstRun?(choice:"verified"|"off"):Promise<BackupScheduleStatus>;
      };
      backupClosed?: {
        status():Promise<BackupClosedStatus>;
        stage():Promise<BackupClosedStatus>;
        install():Promise<BackupClosedStatus&{cancelled?:boolean}>;
        disable():Promise<BackupClosedStatus>;
        applyDefault?(revision:number):Promise<BackupClosedStatus>;
        undoDefault?(revision:number):Promise<BackupClosedStatus>;
      };
      backupRemote?: {
        status():Promise<import("../../server/backup-remote-host").BackupRemoteStatus>;
        save(revision:number,input:{kind?:"s3";label:string;endpoint:string;bucket:string;prefix:string;region:string;bucketLookup:"auto"|"path"|"dns";credentials:{accessKeyId:string;secretAccessKey:string;sessionToken?:string}}|{kind:"sftp";label:string;host:string;port:number;user:string;folder:string}):Promise<{saved:boolean}>;
        testConnection?(remoteRef:string,revision:number):Promise<{state:"trust-required";fingerprint:string;keyType:string}|{state:"connected";created:boolean;remoteRef:string;revision:number;repositoryId:string}>;
        trustServer?(remoteRef:string,revision:number,fingerprint:string):Promise<{trusted:boolean;fingerprint:string}>;
        remove?(remoteRef:string,revision:number):Promise<{removed:boolean}>;
        createRepositoryPassword?(remoteRef:string,revision:number):Promise<{created:boolean;path:string}>;
        saveRepositoryPasswordCopy?(remoteRef:string,revision:number):Promise<{saved?:boolean;path?:string;cancelled?:boolean}>;
        selectRepositoryPassword(remoteRef:string,revision:number):Promise<{cancelled?:boolean;selected?:boolean}>;
        connect(remoteRef:string,revision:number):Promise<{connected:boolean;remoteRef:string;revision:number;repositoryId:string}>;
        uploadLatest(remoteRef:string,revision:number,jobId:string):Promise<{state:string;jobId:string;remoteRef:string;revision:number;snapshotId?:string}>;
        reconcileLatest(remoteRef:string,revision:number,jobId:string):Promise<{state:string;jobId:string;snapshotId?:string}>;
        listBackups(remoteRef:string,revision:number):Promise<{repositoryId:string;backups:{snapshotId:string;jobId:string;createdAt:number;verified:false}[];ignored:number}>;
        downloadBackup(remoteRef:string,revision:number,snapshotId:string):Promise<{cancelled?:boolean;saved?:boolean;archivePath?:string;directory?:string}>;
        /** "choosing" while the folder dialog is open, "downloading" once a folder is chosen. Returns an unsubscribe. */
        onDownloadPhase?(listener:(phase:"choosing"|"downloading")=>void):()=>void;
        setAutomaticUpload(remoteRef:string,revision:number,enabled:boolean):Promise<{saved:boolean}>;
        saveMaintenanceCredentials?(remoteRef:string,revision:number,credentials:{accessKeyId:string;secretAccessKey:string;sessionToken?:string}):Promise<{saved:boolean}>;
        previewRetention?(remoteRef:string,revision:number,policy:{keepLast?:number;keepDaily?:number;keepWeekly?:number;keepMonthly?:number;keepYearly?:number}):Promise<{previewId:string;remove:string[];keep:number;lockRelease?:"unconfirmed"}>;
        applyRetention?(remoteRef:string,revision:number,policy:{keepLast?:number;keepDaily?:number;keepWeekly?:number;keepMonthly?:number;keepYearly?:number},previewId:string):Promise<{state:"nothing-to-remove"|"complete"|"needs-review";previewId:string;removed:number;error?:"repository-locked"|"forget-failed"|"prune-failed"|"operation-failed";lockRelease?:"unconfirmed"}>;
        clearRetentionReview?(remoteRef:string,revision:number,previewId:string):Promise<{cleared:boolean}>;
      };
      /** B3 WP4: pairing with a Cloud home, from the local window. Present only on a desktop build; with the Cloud flag off every call rejects. */
      cloudHome?: {
        state(): Promise<{ enabled: true; cpSignedIn: boolean; paired: { homeId: string; origin: string }[] }>;
        listHomes(): Promise<{ id: string; name: string; status: string; reachable: boolean; paired: boolean }[]>;
        ownedSpend?(homeId: string): Promise<{
          plan: string | null; periodStart: number | null; periodEnd: number | null;
          fluxSpentUsd: number | null; fluxCapUsd: number | null; spendingEnabled: boolean | null;
          resetsAt: number | null; asOf: number | null;
        }>;
        /** The bots of a paired home (id and name only): a per-bot engine sign-in names one. */
        /** `signIn`: the engine the bot uses and whether it is signed in (F4 C2); absent when the home cannot say. `uses` is Claude's: the home-wide or the bot's own. */
        /** E1/S1: the sign-in engines the home has installed and signed in; null when the home cannot say. */
        listEngines?(homeId: string): Promise<{ engine: string; installed: boolean; signedIn: boolean }[] | null>;
        listBots(homeId: string): Promise<{ id: string; name: string; signIn?: { engine: string; label: string; signedIn: boolean; uses: "home" | "own" | null; signedInEngines?: string[]; dismissed?: string[] } }[]>;
        /** "Not now" on a sign-in offer, kept on the home for good. */
        dismissOffer?(homeId: string, bot: string, engine: string): Promise<{ dismissed: true }>;
        /** main -> this window: a Cloud window asked for a bot's engine sign-in (names only). */
        onSignInRequested?(callback: (request: { homeId: string; bot?: string; engine: string }) => void): () => void;
        /** Fires when Cloud goes live (true) or stops being live (false); the entry appears or disappears without a restart. */
        onLive(callback: (live: boolean) => void): () => void;
        joinWaitlist(email: string): Promise<"joined" | "invalid" | "rate-limited" | "error">;
        /** Door v2: Connect from the browser. connectStart opens the system browser; the window then carries on by itself. */
        /** BUYCONNECT: "buy" opens the plans (Get Murage Cloud), "cloud" opens My Cloud (Connect my Cloud); both wait up to two hours. */
        connectStart(via?: "buy" | "cloud"): Promise<{ pending: true; startedAt: number }>;
        /** door2s: `op` is the attempt the card shows (connectStatus().op); another attempt answers `over`. */
        connectCancel(op: string): Promise<{ pending: boolean; over?: true }>;
        /** "Use copied link": no arguments; main reads the clipboard, so the link never reaches this window. */
        connectPaste(): Promise<{ homeId: string }>;
        /** `open` is false while Cloud is not open on this build yet (no pinned control-plane key): the panel says so instead of offering Connect. */
        /** `attempted`: the home was asked and its answer may be lost (the key is kept). `lastResult`: what happened last, kept
         * until the next Connect or ten minutes, whether or not a Connect is still pending. */
        /** `windowMs`: how long this pending Connect waits; `via` when it waits for a purchase; `site`: the Murage site origin (Manage plan). */
        connectStatus(): Promise<{ pending: boolean; startedAt: number | null; attempted: boolean; paired: boolean; lastResult: { code: string; message: string; at: number; retryAfterMs?: number } | null; disconnected: boolean; open: boolean; windowMs?: number; via?: "buy" | "cloud"; site?: string; op?: string }>;
        /** door2s: the device the card showed (PairedHome.deviceId); another device answers "connection changed" and nothing is sent. */
        disconnect(homeId: string, deviceId: string): Promise<{ disconnected: true }>;
        open(homeId: string, reconnecting?: true): Promise<{ opened: boolean }>;
        /** main -> this window: this computer was disconnected from its Cloud home; show the Connect panel. */
        onShowConnect?(callback: () => void): () => void;
        /** main -> this window: main handled a Cloud link. Only its kind and, for open-cloud, the home id: never the link. */
        onLinkEvent?(callback: (event: { kind: "door" | "connect-cloud" | "open-cloud" | "unreachable"; homeId?: string }) => void): () => void;
      };
      approvalNotifications?: {
        show(payload: { approvalId?: string; requestRef?: string; actionHash?: string; botId: string; threadId: string; requestId: string; messageId: string; requestTurnId?: string; title: string; body: string; silent?: boolean }): Promise<{ accepted: boolean }>;
        onOpen(callback: (target: { botId: string; threadId: string; messageId?: string; reconnectIncidentId?: string }) => void): () => void;
      };
      /** S3R desktop session, offers, display hand-off and payload acknowledgements. */
      attention?: import("@/lib/attention-offer").AttentionBridge;
      /** Menu bar / system tray menu intents (electron/background-lifecycle.mjs). */
      tray?: {
        onOpen(callback: (target: TrayOpenTarget) => void): () => void;
      };
      /** Device notification surfaces (electron/notify-surfaces.mjs). Main window only. */
      notifySurfaces?: import("@/lib/notify-surfaces").NotifySurfacesBridge;
      startup?: {
        status(): Promise<StartupBackgroundState>;
        update(patch:{keepRunning?:boolean;startAtLogin?:boolean;dismissLoginNotice?:true;awakeForWork?:boolean}):Promise<StartupBackgroundState>;
        onChange(callback:(state:StartupBackgroundState)=>void):()=>void;
        onOpenInbox(callback:()=>void):()=>void;
        /** Has the person pressed What's new on the update screen and not yet had it shown. */
        pendingWhatsNew():Promise<boolean>;
        /** The renderer has shown What's new: clear the request. */
        ackWhatsNew():Promise<boolean>;
        onWhatsNew(callback:()=>void):()=>void;
      };
      /** The cached start-up picture (two faces and the next tip); main validates it and the next splash reads it. */
      startupPicture?: {
        save(payload:unknown):Promise<boolean>;
        /** The tip index this start showed (null when no picture was saved): the point the daily tip rotates from. */
        sessionTip():Promise<number|null>;
      };
      /** Engine sign-in on this computer (main runs it; see src/lib/local-engine-login.ts). Main window only. */
      localEngineLogin?: import("@/lib/local-engine-login").LocalEngineLoginBridge;
      /** Cloud home engine sign-in terminal relay (main holds the token and step-up). Present only on a desktop with the Cloud flag. */
      cloudEngineLogin?: {
        start(request: { homeId: string; engine: "codex" | "claudeAgent" | "grokAgent" | "kimiAgent" | "opencodeGo"; action?: "login" | "logout" | "enroll-key"; bot?: string; provider?: string; secret?: string }): Promise<{ ok: true; id: string } | { ok: false; code: string; message: string }>;
        input(request: { id: string; data: string }): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
        stop(request: { id: string }): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
        openLink(request: { id: string; url: string }): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
        onData(listener: (payload: { id: string; data: Uint8Array }) => void): () => void;
        onClosed(listener: (payload: { id: string; reason: string }) => void): () => void;
      };
      /** The launch id this launch's engine puts in every answer (x-murage-launch); "" when main has none. */
      serverLaunch?: string;
      postQuestion?(path: string, body: string): Promise<{ status: number; headers: Record<string, string>; body: string } | null>;
      reportCallActive?(active: boolean): void;
      /** The chat on screen, so a window that follows a restarted engine reopens it. */
      reportOpenChat?(threadId: string): void;
      getCapabilities(): Promise<DesktopCapabilities>;
      onCapabilitiesChanged(cb: (capabilities: DesktopCapabilities) => void): () => void;
      onWindowChromeChanged?(set: (chrome: DesktopCapabilities["windowChrome"]) => void): () => void;
      onWindowCloseRequested?(ask: (confirm: () => void, keepSettings: boolean) => void): () => void;
      /** Whether the engine is alive, and whether it is coming back. A dead
       *  server presents as a dozen broken features; this is how the renderer
       *  can tell the difference and say which. */
      onServerLifecycle(cb: (state: { state: "running" | "restarting" | "failed"; since: number | null; attempt: number; logPath?: string }) => void): () => void;
      openServerLog?(): Promise<boolean>;
      companionAccount?: {
        state(): Promise<CompanionAccountState>;
        requestCode(email: string): Promise<CompanionAccountState>;
        verifyCode(email: string, code: string): Promise<CompanionAccountState>;
        retry(): Promise<CompanionAccountState>;
        signOut(): Promise<CompanionAccountState>;
        /** SE06: at the computer limit, the account's other computers; removing one frees the slot. */
        computers?(): Promise<CompanionAccountComputer[]>;
        removeComputer?(id: string): Promise<CompanionAccountComputer[]>;
      };
      localControl: {
        status(): Promise<LinuxLocalControlStatus>;
        enable(): Promise<LinuxLocalControlStatus>;
        disable(): Promise<LinuxLocalControlStatus>;
        /** grant:false re-reads the permissions without asking macOS (the return from System Settings). */
        retry(options?: { grant?: boolean }): Promise<LinuxLocalControlStatus>;
      };
      /** Arms one user-initiated display capture request from this frame. */
      beginScreenPreviewIntent(): boolean;
      screenFrame(): Promise<string | null>;
      androidDevice?: {
        status(): Promise<AndroidDeviceStatus>;
        frame(serial: string): Promise<{ serial: string; dataUrl: string }>;
        input(serial: string, payload: AndroidDeviceInput): Promise<void>;
      };
      /** Start native dictation. Call mode supplies endpointMs so silence
       * finalizes a turn (endpointLongMs applies when the last word sounds
       * unfinished); composer dictation omits it and remains manual. */
      speechStart(options?: { endpointMs?: number; endpointLongMs?: number; fed?: boolean; hints?: string[]; session?: string }): Promise<void>;
      /** Call mode: echo-cancelled microphone audio (16 kHz mono s16le) for a fed session. */
      speechFeed?(bytes: Uint8Array): void;
      speechStop(session?: string): Promise<void>;
      /** Finish capture and emit the recognizer's final transcript. */
      speechFinish?(session?: string): Promise<void>;
      onSpeechTranscript(
        cb: (line: { partial?: boolean; text?: string; error?: string; longEndpoint?: boolean }) => void,
      ): () => void;
      onSpeechEnd(cb: (info: { code: number | null; reason?: string }) => void): () => void;
      /** Composer dictation events only: those that carry the session token. */
      onDictationTranscript(
        cb: (line: { partial?: boolean; text?: string; error?: string; session: string }) => void,
      ): () => void;
      onDictationEnd(cb: (info: { code: number | null; reason?: string; session: string }) => void): () => void;
      skillRecorder?: {
        permissions(): Promise<{ supported: boolean; reason?: string }>;
        start(): Promise<{ recording: boolean }>;
        stop(reason?: "review"): Promise<{ recording: boolean }>;
        save(payload: SkillRecordingPayload): Promise<{ id: string; path: string; events: number }>;
        onEvent(cb: (event: NativeSkillRecordingEvent) => void): () => void;
        onEnd(cb: (info: { code: number | null; reason?: string }) => void): () => void;
      };
      transcription?: {
        status(): Promise<{ configured: boolean }>;
        setKey(value: string): Promise<{ configured: boolean }>;
        streamingToken(): Promise<{ token: string; expiresInSeconds: number }>;
      };
      /** Absolute path of a dropped File ("" when the drag carried no
       * file on disk). Absent in older builds of the shell. */
      getPathForFile?(file: File): string;
      /** {mic} TCC status: granted|denied|not-determined|unknown. Screen
       * status is deliberately absent — macOS 15+ caches it per-process,
       * so it lies for the whole session after a grant. */
      permStatus(): Promise<{ mic: string }>;
      /** Triggers the macOS microphone prompt; resolves true when granted. */
      permRequestMic(): Promise<boolean>;
      /** Opens System Settings on a privacy pane: mic|screen|speech|accessibility. */
      permOpenSettings(pane: "mic" | "screen" | "speech" | "accessibility"): Promise<void>;
      /** Copies an engine install command and opens a blank terminal. False
       * when no terminal could be launched; the clipboard still has it. */
      openInstallTerminal?(command: string): Promise<boolean>;
      openEngineSetupTerminal?(input: { instanceId: string; action: "install" | "connect" }): Promise<boolean>;
      /** Opens an http(s) link in the user's default browser. */
      openExternal?(url: string): Promise<boolean>;
      /** Quit the app; the terms screen offers it beside Accept. */
      quit?(): Promise<void>;
      /** Recolor the native window chrome for a skin; absent on older builds. */
      applySkin?(skin: string): Promise<boolean>;
      /** Receives a GitHub package URL opened through murage://install. */
      onPackageInstall?(cb: (url: string) => void): () => void;
      /** Updates the native Dock/taskbar unread indicator. */
      setUnreadCount?(count: number): void;
      /** Opens a live desktop as a sandboxed window owned by Murage. */
      browserPopout?: {
        open(botId: string): Promise<boolean>;
        close(botId: string): Promise<boolean>;
        currentState(): Promise<{ available: boolean; windows: { botId: string; open: boolean }[] }>;
        onState(cb: (state: { botId: string; open: boolean }) => void): () => void;
      };
      desktopViewer?: {
        open(url: string, title: string, contextId: string): Promise<boolean>;
        /** Closes the live-desktop window, but only when it belongs to this bot. */
        close(contextId: string): Promise<boolean>;
        /** The current viewer state, for a panel to initialize from on mount. */
        currentState(): Promise<{ open: boolean; contextId: string | null }>;
        onState(cb: (state: { open: boolean; contextId: string | null }) => void): () => void;
      };
      /** Two Local VM viewers embedded in one app window. URLs are accepted
       * only by main-process validation and never return over this bridge. */
      /** The built-in browser surface; absent in a browser tab or an older shell. */
      browser?: {
        available(): Promise<boolean>;
        state(botId: string): Promise<BrowserSurfaceState>;
        layout(
          botId: string,
          bounds: DesktopWorkspaceBounds | null,
          profile?: string,
          mode?: "compact" | "expanded",
          layoutOwner?: string,
        ): Promise<BrowserSurfaceState>;
        navigate(botId: string, url: string, profile?: string): Promise<{ url: string; title: string }>;
        back(botId: string, profile?: string): Promise<{ url: string; title: string }>;
        forward?(botId: string, profile?: string): Promise<{ url: string; title: string }>;
        reload?(botId: string, profile?: string): Promise<{ url: string; title: string }>;
        /** Immediately gates native browser mutations while the durable
         * server-side human-control snapshot catches up. */
        setHumanControl?(botId: string, held: boolean, profile?: string): Promise<boolean>;
        /** Native page focus/input means the person has taken the wheel. */
        onUserInteraction?(cb: (event: { botId: string; profile: string }) => void): () => void;
        forgetProfile?(partitionId: string): Promise<{ dropped: number }>;
        close(botId: string): Promise<boolean>;
        onState(cb: (state: BrowserSurfaceState) => void): () => void;
      };
      desktopWorkspace?: {
        open(input: {
          contextId: string;
          url: string;
          title: string;
          bounds: DesktopWorkspaceBounds;
        }): Promise<DesktopWorkspaceState>;
        layout(items: Array<{
          contextId: string;
          bounds: DesktopWorkspaceBounds;
          visible: boolean;
        }>): Promise<boolean>;
        setInteractive(contextId: string | null): Promise<boolean>;
        close(contextId?: string): Promise<boolean>;
        onState(cb: (state: DesktopWorkspaceState) => void): () => void;
      };
      /** A yes-or-no question anchored to the Murage window; resolves true
       * only when the person picks the action button. */
      confirm?(message: string, confirmLabel?: string): Promise<boolean>;
      /** Native folder picker; resolves null when the user cancels. */
      pickFolder?(current?: string): Promise<string | null>;
      /** Writes the redacted diagnostics report to a user-chosen file;
       * resolves the path, or null when cancelled. */
      exportDiagnostics?(selection?: {threadId:string;messageId:string;diagnosticId:string}): Promise<string | null>;
      /** Asks where to save a bot-created file (inside ~/.murage), copies
       * it there and reveals it. Resolves the chosen path, or null if the
       * user cancelled the dialog. */
      saveFile?(filePath: string): Promise<string | null>;
      artifactAction?(id: string, action: "open" | "reveal"): Promise<void>;
      revealWorkspace?(botId: string, threadId: string): Promise<void>;
      /** Open or reveal one live workspace file (F4-T5). The renderer names
       * the conversation or project and a validated relative path; the main process
       * resolves, authorizes and revalidates the real path. Rejects with the
       * user-facing refusal; `open` resolves without acting when the owner
       * cancels the browser warning. */
      workspaceFileAction?(
        scope: import("../../shared/workspace-files").WorkspaceNativeScope,
        relativePath: string,
        action: "open" | "reveal",
      ): Promise<void>;
      /** Save a provider credential through Electron's OS-backed store. */
      mutateProviderConnection?(input: import("../../shared/provider-connections").ProviderConnectionMutation): Promise<{ connections: import("../../shared/provider-connections").PublicProviderConnection[]; storage: "encrypted" | "local-config" }>;
      mutateFluxConnection?(input: import("../../shared/flux-connection").FluxConnectionMutation): Promise<import("../../shared/flux-connection").FluxConnectionStatus>;
      /** Restart Murage so running engines use the saved Flux key. Refused where Murage cannot restart itself. */
      restartForFluxKey?(): Promise<void>;
      fluxSignin?: {
        start(input: { action: "connect" | "replace"; revision: string }): Promise<{ ok: true; status: import("../../shared/flux-connection").FluxConnectionStatus } | { ok: false; code: string; message: string }>;
        cancel(): Promise<void>;
      };
      /** Bot email: the email:owner desktop sign-in (owner act of turning email on). Never returns a token. */
      emailOwnerSignin?: {
        start(): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
        cancel(): Promise<void>;
      };
      /** Phone calls: the Settings key box. Save hands the Vapi key to main once; nothing ever reads it back. */
      phoneKey?: {
        save(key: string): Promise<{ ok: true } | { ok: false; code?: string; message?: string }>;
        remove(): Promise<{ ok: true } | { ok: false; code?: string; message?: string }>;
      };
      /** Plan sign-in (ChatGPT, Grok). Never returns a token. */
      modelSignIn?: {
        status(): Promise<{ providers: import("../../shared/model-signin").SignInProviderStatus[]; ready: boolean }>;
        start(provider: import("../../shared/provider-connections").SignInPreset): Promise<import("../../shared/model-signin").SignInResult>;
        startDevice(provider: import("../../shared/provider-connections").SignInPreset): Promise<import("../../shared/model-signin").SignInResult>;
        cancel(provider: import("../../shared/provider-connections").SignInPreset): Promise<boolean>;
        submitCode(provider: import("../../shared/provider-connections").SignInPreset, code: string): Promise<boolean>;
        signOut(provider: import("../../shared/provider-connections").SignInPreset): Promise<import("../../shared/model-signin").SignInResult>;
      };
      /** The owner's own MCP servers (MCP-LINK T11). Desktop only; every
       * result is value-free. See lanes/mcplink/API-T11.md for the sequencing. */
      mcpServers?: {
        /** "desktop": save values through this bridge. "local-config": a
         * development harness keeps values in config.json (send them in the body). */
        mode(): Promise<"desktop" | "local-config">;
        /** Call only after the entry exists (POST answered 201, or after a PUT). */
        saveSecrets(name: string, input: McpSecretsInput): Promise<McpBridgeResult>;
        signIn(name: string): Promise<McpBridgeResult>;
        /** B98: save the owner's own app (main only); resolves the redirect address to paste into it. */
        useOwnApp(name: string, input: { clientId: string; clientSecret?: string }): Promise<{ ok: true; redirectUri: string; tokenHost: string } | { ok: false; error: McpBridgeError; message: string }>;
        cancelSignIn(name: string): Promise<boolean>;
        signOut(name: string): Promise<McpSignOutResult>;
        /** Revokes first when signed in, drops every secret, then deletes the entry. */
        remove(name: string): Promise<McpRemoveResult>;
      };
      /** Run the legacy connected-apps claim once (user consent). */
      claimLegacyComposio?(): Promise<{ state: "none" | "offered" | "pending" | "claimed" | "conflict" | "abandoned"; code?: string; installationId?: string; at?: string; confirmPending?: boolean; outcome?: "held" | "completed" | "deferred" | "failed"; reason?: string; retryAt?: number; attempted?: boolean; status?: number }>;
      /** Reconnect connected apps here after another computer took over. */
      reconnectConnectedApps?(): Promise<{ reconnected: boolean; outcome?: "held" | "completed" | "deferred" | "failed"; reason?: string; retryAt?: number; attempted?: boolean; status?: number }>;
      setCredential?(
        name: "xaiApiKey" | "boxToken" | "opencodeGoApiKey" | "ttsKey" | "openaiImageApiKey" | "tavilySearchApiKey" | "exaSearchApiKey" | "firecrawlSearchApiKey" | "telegramBotToken" | "slackAppToken" | "slackBotToken" | "discordBotToken",
        value: string,
      ): Promise<ConfigStatus>;
      /** In-app auto-update (packaged app only; dormant in dev). onState
       * fires immediately with the current state, then on transitions. */
      updater?: {
        reportNotice?(value: { version: string; dismissed: boolean; title: string }): Promise<void>;
        onNotice?(cb: (version: string) => void): () => void;
        check(): Promise<void>;
        download(): Promise<void>;
        /** apply the download: quit-and-install, or copy the command and open a terminal */
        install(proceedWithoutBackup?: boolean): Promise<void>;
        retry(): Promise<void>;
        /** "Get updates early" (ring beta), stored only on this computer; absent on older builds */
        getUpdatesEarly?(): Promise<boolean>;
        setUpdatesEarly?(early: boolean): Promise<boolean>;
        /** start the step back to the previous version (a native confirm follows); absent on older builds */
        preparePreviousVersion?(): Promise<{ started: boolean }>;
        onState(cb: (s: UpdaterState) => void): () => void;
      };
    };
  }
}

/** A value the owner typed for one of their MCP servers. Never read back. */
export interface McpSecretsInput {
  /** Link servers: header name to full value ("Bearer abc" for Authorization). */
  headers?: Record<string, string>;
  /** Link servers: the full pasted link when it holds a key; same origin as the entry. */
  url?: string;
  /** Command servers: environment name to value. */
  env?: Record<string, string>;
  /** Item 118: the revision a credential card was made for; refused as stale, before anything is written, when the entry changed. */
  rev?: string;
}

export type McpBridgeError =
  | "desktop-only" | "storage" | "not-found" | "invalid" | "stale" | "busy" | "headless"
  | "not-sign-in" | "no-registration" | "no-sign-in-details" | "refused" | "cancelled" | "denied" | "timeout"
  | "port" | "port-busy" | "bad-client" | "own-app-changed" | "browser" | "network" | "token" | "unknown";

/** `message` is a plain sentence ready to show. */
export type McpBridgeResult = { ok: true } | { ok: false; error: McpBridgeError; message: string };
export type McpSignOutResult = { ok: true; revoked: boolean; message: string } | { ok: false; error: McpBridgeError; message: string };
/** `revoked` is null when there was no sign-in to revoke. */
export type McpRemoveResult = { ok: true; revoked: boolean | null; message: string } | { ok: false; error: McpBridgeError; message: string };

export interface LinuxLocalControlStatus {
  enabled: boolean;
  status: "disabled" | "checking" | "starting" | "ready" | "error" | "stopped" | "unavailable";
  reasonCode?: string;
  message?: string;
  driverPath?: string;
  driverVersion?: string;
  driverSource?: "bundled" | "environment" | "user-local" | "path";
  session?: "x11" | "wayland" | "headless" | "unknown";
  compositor?: "gnome-mutter";
  warnings?: Array<{ label: string; status: string; message: string; detail?: string }>;
}

export interface UpdaterState {
  status:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "downloaded"
    | "installing"
    | "deferred"
    /** the command is on the clipboard; the user finishes in a terminal */
    | "handed-off"
    | "error";
  version?: string;
  /** The update's release notes as plain text (tags removed, at most 8000 characters); never markup. */
  releaseNotesText?: string;
  /** The version of the app that is running now (app.getVersion()). */
  currentVersion?: string;
  percent?: number;
  message?: string;
  action?: "download-from-murage" | "download-installer" | "backup-failed" | "metered";
  downloadUrl?: string;
  /** ISO time of the first failed update check in a streak that has lasted a day or more; absent once a check works. */
  staleCheckSince?: string;
  /** Whether the last finished check got an answer; absent until one finished since Murage started. */
  lastCheckOk?: boolean;
  /**
   * How the download gets applied. "restart" quits and installs in place;
   * "handoff" copies the install command and opens a terminal so the user
   * can finish — Ubuntu .deb (and rpm/pacman) builds use this.
   */
  installMode?: "restart" | "handoff";
  /** hand-off only: the install command, already on the clipboard */
  command?: string;
  /** hand-off only: whether a terminal was opened to paste it into */
  terminalOpened?: boolean;
}

export type TrayOpenTarget =
  | { kind: "connector"; threadId: string; reconnectIncidentId: string }
  | { kind: "approval"; botId?: string; threadId: string; messageId: string }
  | { kind: "conversation"; botId: string; threadId: string }
  | { kind: "compose"; botId: string; voice?: "dictate" | "call" };

export interface StartupBackgroundState {
  loginNotice?:"enabled"|"offer"|"approval"|"failed";
  loginUndecided?:boolean;
  loginUnused?:boolean;
  platform:NodeJS.Platform;
  keepRunning:boolean; defaultInherited:boolean; configurable:boolean;
  trayAvailable:boolean; canKeepRunning:boolean; effectiveKeepRunning:boolean;
  windowClosing?:boolean;
  /** Absent from a desktop app older than 1.0.29. */
  awakeForWork?:boolean;
  windowVisible:boolean; suspended:boolean; quitting:boolean; automationsPaused:boolean|null;
  login:{supported:boolean;openAtLogin:boolean;wasOpenedAtLogin?:boolean;requiresApproval?:boolean;reason?:string};
}

export interface CompanionAccountState {
  available: boolean;
  status: "signed-out" | "connecting" | "ready" | "error";
  requiresSignIn?: boolean;
  email?: string;
  endpoint?: string;
  message?: string;
  /** SE06: the account has reached its computer limit (the card lists its other computers). */
  computerLimit?: boolean;
}
export interface CompanionAccountComputer { id: string; name: string; platform?: string }

export type AndroidUsbDevice = {
  serial: string;
  state: string;
  connection: "usb";
  model: string;
  product?: string;
  transportId?: string;
};

export type AndroidDeviceStatus = {
  available: boolean;
  reasonCode?: "adb-unavailable" | "adb-failed";
  message?: string;
  devices: AndroidUsbDevice[];
};

export type AndroidDeviceInput =
  | { type: "tap"; x: number; y: number; width: number; height: number }
  | {
      type: "swipe";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs: number;
      width: number;
      height: number;
    }
  | { type: "key"; key: string; width?: number; height?: number }
  | { type: "text"; text: string; width?: number; height?: number };
