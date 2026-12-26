import { remoteControlDirectory, localAppDataDirectory } from "./backup-remote-runtime.mjs";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { expect, it } from "vitest";
import { packagedGepaManifestEnvironment } from "./harness-resources.mjs";
import { launchSecretVia, moveWorkspaceSecrets } from "./launch-secret.mjs";
import { closedControlDirectory } from "./backup-closed-controller.mjs";
import { desktopFluxEnvironment } from "./workspace-credentials.mjs";
import { phoneSecretsEnv } from "./phone-secrets.mjs";

// The app's own profile folder, as this OS spells one: off-site backup copies need a local drive on Windows.
const WINDOWS = process.platform === "win32", USER_DATA = WINDOWS ? "C:\\fixture\\user-data" : "/fixture/user-data";

it("the real main-process launch blocks share one fresh private token without mutating ambient env", async () => {
  const source = readFileSync(new URL("./main.mjs",import.meta.url),"utf8");
  const declaration = source.match(/^const companionToken = .*;$/m)?.[0];
  expect(declaration).toBeTruthy();
  const providerDeclaration = source.match(/^const modelProviderCommitToken = .*;$/m)?.[0];
  expect(providerDeclaration).toBeTruthy();
  // The link routes' own commit token is one more declaration the launch block reads.
  const mcpDeclaration = source.match(/^const mcpCommitToken = .*;$/m)?.[0];
  expect(mcpDeclaration).toBeTruthy();
  const optionsStart = source.indexOf("function companionLaunchOptions(");
  const optionsEnd = source.indexOf("function ensureManagedCompanionConnector",optionsStart);
  const serverStart = source.indexOf("async function startServerOn(port) {");
  const serverEnd = source.indexOf('  slog(`fork ${entry} port=${port}`)',serverStart);
  expect(Math.min(optionsStart,optionsEnd,serverStart,serverEnd)).toBeGreaterThan(0);
  // Execute the actual environment/option construction, replacing Electron
  // and credential storage. No GUI, utility process, or network is started.
  // startServerOn awaits the port check (electron/port-availability.mjs), so
  // the extracted body runs in an async function with the port reported free.
  const AsyncFunction = (async () => {}).constructor;
  const launch = new AsyncFunction("randomBytes","process","path","app","packagedGepaManifestEnvironment","launchSecretVia","moveWorkspaceSecrets","closedControlDirectory","desktopFluxEnvironment","phoneSecretsEnv","reasonForTest","remoteControlDirectory","localAppDataDirectory",`
    const portAvailable=async()=>true;
    const SERVER_PORT=8799;
    const remoteAccessLaunch=()=>null, slog=()=>{};
    const safeStorage={kind:"credential-store"}, safeStorageSeal=(store)=>({sealedBy:store});
    const secureCredentials={}, credentialStoreUnavailable=false;
    const restoredConnections=null,restoredHarnessEnvironment=env=>env;
    const desktopDataDir="/fixture/canonical-installation";
    const desktopDataOwner={utilityServerLeaseEnvironment:()=>({MURAGE_INTERNAL_DATA_DIR_LEASE:"private-lease-fixture"})};
    const assertDesktopStartupActive=()=>{}, desktopMark=()=>{}, compileCacheEnvironment=()=>({});
    const composioBrokerUrl=()=>null;
    // The app's own locale, passed to the server for channel replies (U25); none in this fixture.
    const systemLanguage=()=>undefined;
    // The FluxRouter-hosted broker and the Worker cut-off are release
    // constants read through app.isPackaged; off here, like the Worker URL.
    const fluxComposioBrokerUrlValue=()=>"", composioLegacyUntilValue=()=>0;
    const managedComposioChildEnvironment=(_url,_credentials,env)=>env;
    const harnessResourceEnvironment=()=>({}), workspaceCredentialEnv=()=>({});
    // LINUX-NOKEYRING-ENV-KEY: this launch found no unlocked keyring.
    const secretSaveRefusedReason=async()=>reasonForTest;
    // The child's mailbox storage line (main.mjs MURAGE_MAILBOX_STORAGE) asks the write policy; this launch's store can save keys.
    const secretWriteRefusal=async()=>null;
    ${declaration}
    ${providerDeclaration}
    ${mcpDeclaration}
    ${source.slice(optionsStart,optionsEnd)}
    const env=await (async (port)=>{${source.slice(source.indexOf("{",serverStart)+1,serverEnd)}return {env:childEnv,secrets:JSON.parse(workspaceSecrets)};})(8799);
    return {env:env.env,secrets:env.secrets,options:companionLaunchOptions()};
  `);
  const AMBIENT_PHONE = JSON.stringify({key:"ambient-vapi-key-FAKE",origin:"https://api.vapi.ai"});
  const ambient = {MURAGE_COMPANION_TOKEN:"untrusted-ambient-value",FLUX_API_KEY:"sk-flux-FAKE_SHELL",MURAGE_SECRET_SAVE_REFUSED:"inherited",MURAGE_PHONE_CALL_SECRETS:AMBIENT_PHONE};
  const process = {env:ambient,resourcesPath:"/fixture/resources"};
  // The real GEPA manifest pin helper: an unpackaged launch publishes an empty pin.
  const invoke = (reason = "keyring") => launch(randomBytes,process,{join:(...parts)=>parts.join("/")},{isPackaged:false,getPath:()=>USER_DATA,getAppPath:()=>"/fixture/app",getVersion:()=>"1.0.0-fixture"},packagedGepaManifestEnvironment,launchSecretVia,moveWorkspaceSecrets,closedControlDirectory,desktopFluxEnvironment,phoneSecretsEnv,reason,remoteControlDirectory,localAppDataDirectory);
  const first = await invoke();
  const second = await invoke();
  // The token reaches the harness over the private parent port, never the
  // environment, an argument or a file (audit P1, S1b R8).
  expect(first.env.MURAGE_COMPANION_TOKEN).toBeUndefined();
  expect(first.env.MURAGE_COMPANION_TOKEN_FILE).toBeUndefined();
  expect(first.env.MURAGE_COMPANION_TOKEN_VIA).toBe("parent");
  // The stale-sidecar record is sealed by the OS credential store, never written plain.
  expect(first.options.sidecarSeal).toEqual({sealedBy:{kind:"credential-store"}});
  const firstToken = first.options.companionToken;
  const secondToken = second.options.companionToken;
  expect(JSON.stringify(first.env)).not.toContain(firstToken);
  expect(firstToken).toMatch(/^[a-f0-9]{64}$/);
  // Saved secrets and the commit tokens ride the one parent-port message, never the environment (secrets over the parent port, H110 F1).
  expect(first.env.MURAGE_WORKSPACE_SECRETS_VIA).toBe("parent");
  expect(first.env.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN).toBeUndefined();
  expect(first.secrets.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN).toMatch(/^[a-f0-9]{64}$/);
  expect(second.secrets.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN).not.toBe(first.secrets.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN);
  expect(first.env.MURAGE_INTERNAL_DATA_DIR_LEASE).toBe("private-lease-fixture");
  expect(first.env.MURAGE_DATA_DIR).toBe("/fixture/canonical-installation");
  // The server is told where the closed-app backup controller keeps its state.
  expect(first.env.MURAGE_BACKUP_CONTROL_DIR).toBe(closedControlDirectory("/fixture/canonical-installation"));
  expect(first.env.MURAGE_CREDENTIAL_TUNNEL_ROOT).toBe(`${USER_DATA}/managed-companion-tunnel`);
  // Windows keeps that state in the short off-site folder (backup-remote-runtime.mjs remoteControlDirectory), Mac and Linux beside the controller's.
  const control = closedControlDirectory("/fixture/canonical-installation");
  expect(first.env.MURAGE_CREDENTIAL_BACKUP_ROOT).toBe((WINDOWS ? `${USER_DATA}\\offsite\\${basename(control).slice(0, 16)}` : control) + "/remote");
  expect(first.env.MURAGE_GEPA_MANIFEST_SHA256).toBe("");
  expect(first.options.MURAGE_INTERNAL_DATA_DIR_LEASE).toBeUndefined();
  expect(secondToken).not.toBe(firstToken);
  // No keyring: the child is told the reason (an inherited value is replaced) and the shell key is never its workspace key.
  expect(first.env.MURAGE_SECRET_SAVE_REFUSED).toBe("keyring");
  expect(first.env.FLUX_API_KEY).toBeUndefined();
  expect(first.env.MURAGE_FLUX_AMBIENT_KEY).toBeUndefined();
  expect(first.secrets.MURAGE_FLUX_AMBIENT_KEY).toBe("sk-flux-FAKE_SHELL");
  expect(first.secrets.FLUX_API_KEY).toBeUndefined();
  expect(JSON.stringify(first.env)).not.toMatch(/MURAGE_SECRET_SAVE_REFUSED":"[^"]*sk-flux/);
  // The phone-call key comes only from the desktop's credential store (none in this fixture): an inherited value never reaches the server.
  expect(first.env.MURAGE_PHONE_CALL_SECRETS).toBeUndefined();
  expect(first.secrets.MURAGE_PHONE_CALL_SECRETS).toBe("{}");
  expect(JSON.stringify(first.env)).not.toContain("ambient-vapi-key-FAKE");
  expect(JSON.stringify(first.secrets)).not.toContain("ambient-vapi-key-FAKE");
  // a launch whose store takes writes clears an inherited reason, and still never makes the shell key the workspace key
  const writable = await invoke("");
  expect(writable.env.MURAGE_SECRET_SAVE_REFUSED).toBe("");
  expect(writable.env.FLUX_API_KEY).toBeUndefined();
  expect(ambient).toEqual({MURAGE_COMPANION_TOKEN:"untrusted-ambient-value",FLUX_API_KEY:"sk-flux-FAKE_SHELL",MURAGE_SECRET_SAVE_REFUSED:"inherited",MURAGE_PHONE_CALL_SECRETS:AMBIENT_PHONE});
});

it("the real companion child environment overrides inherited device state for a restored profile", () => {
  const source = readFileSync(new URL("./companion.mjs", import.meta.url), "utf8");
  const start = source.indexOf("  const childEnvironment = { ...process.env };");
  const end = source.indexOf("  let child;", start);
  expect(start).toBeGreaterThan(0);
  const build = new Function("process", "connectionStorage", `
    const launchSecretVia=(name,transport)=>({[name+"_VIA"]:transport});
    const companionToken="fresh-private-token",hostedUrl=null,allocatedOrigin={socketPath:"/owned/private.sock"};
    ${source.slice(start,end)}; return childEnvironment;
  `);
  const ambient = { MURAGE_COMPANION_DIR: "/old/device-bindings", MURAGE_INTERNAL_DATA_DIR_LEASE: "private-parent", MURAGE_COMPANION_CONTROL_TOKEN: "ambient-control-token", MURAGE_COMPANION_RECOVERY_TOKEN: "ambient-recovery" };
  const built = build({env:ambient}, {stateDirectory:"/restored/new-bindings"});
  expect(built).toMatchObject({MURAGE_COMPANION_DIR:"/restored/new-bindings", MURAGE_COMPANION_CONTROL_TOKEN_VIA:"parent", MURAGE_COMPANION_RECOVERY_TOKEN_VIA:"parent"});
  expect(built.MURAGE_COMPANION_RECOVERY_TOKEN).toBeUndefined();
  // The control token never rides the environment, and an inherited one is dropped.
  expect(built.MURAGE_COMPANION_CONTROL_TOKEN).toBeUndefined();
  expect(ambient.MURAGE_COMPANION_DIR).toBe("/old/device-bindings");
});
