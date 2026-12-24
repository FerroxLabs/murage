// Builds native/engine-exclusion/exclusion.c (+ exclusion-lsa.c on Windows) (N-API 9) for the platform it runs on, into dist-native/engine-exclusion/<platform>-<arch>/.
// macOS: both architectures with clang. Linux: pinned AlmaLinux 8 gcc, -Wall -Werror. Windows: cl.exe /MT, run inside the Visual Studio developer
// environment (the current one, or VsDevCmd found with vswhere, as scripts/build-fuigo-probe.mjs does); it links against an import
// library made here from the napi_* names the source uses, and the source resolves them in the host executable at load time.
// /MT matters: a /MD build imports VCRUNTIME140.dll, which a clean Windows machine lacks (no VC++ redistributable), so the addon would not
// load and every native feature would fail closed. The addon passes only N-API values across the boundary (every malloc it makes it frees
// itself), and Node/Electron on Windows link their own C runtime statically, so there never was a shared runtime to keep.
// scripts/windows-native-imports.mjs refuses a shipped Windows native file that imports anything but system DLLs.
// Headers: $NODE_HEADERS_DIR, else the include/node folder next to the running Node.
import {execFileSync} from "node:child_process";
import {existsSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import {createHash} from "node:crypto";
import path from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {LINUX_FLOOR_IMAGE,floorDockerArgs,verifyGlibcFloor,verifyNeededLibraries} from "./linux-floor.mjs";
export const ENGINE_EXCLUSION_BUILD_SCRIPT = String.raw`set -euo pipefail
case "$MURAGE_BUILD_UID" in ''|*[!0-9]*) exit 2 ;; esac
case "$MURAGE_BUILD_GID" in ''|*[!0-9]*) exit 2 ;; esac
trap 'chown -R "$MURAGE_BUILD_UID:$MURAGE_BUILD_GID" /work' EXIT
dnf -y --setopt=install_weak_deps=False --enablerepo=powertools install gcc-8.5.0-29.el8_10.alma.1
# x86-64 GNU TLS descriptors keep late-loaded meter TLS dynamic without the
# glibc 2.28 __tls_get_addr import from ld-linux. Initial-exec would instead
# consume the loader's limited static TLS reserve. AArch64 uses descriptors by default.
set --
case "$(gcc -dumpmachine)" in
  x86_64-*) set -- -mtls-dialect=gnu2 ;;
esac
gcc -std=c11 -D_GNU_SOURCE -O2 -Wall -Werror -fPIC -shared -DNAPI_VERSION=9 "$@" -I /headers /source/exclusion.c /source/meter.c -o /work/engine-exclusion.node
`;
const root=fileURLToPath(new URL("../",import.meta.url));
const HEADERS=["node_api.h","node_api_types.h","js_native_api.h","js_native_api_types.h"];
function developerEnvironment(env,hostArch="x64"){
 const vswhere=path.join(env["ProgramFiles(x86)"]||"C:\\Program Files (x86)","Microsoft Visual Studio","Installer","vswhere.exe");
 if(!existsSync(vswhere))throw Error("ENGINE_EXCLUSION_MSVC_REQUIRED: Visual Studio C++ tools are required; none was installed here");
 const installation=execFileSync(vswhere,["-latest","-products","*","-requires",hostArch==="arm64"?"Microsoft.VisualStudio.Component.VC.Tools.ARM64":"Microsoft.VisualStudio.Component.VC.Tools.x86.x64","-property","installationPath"]).toString().trim();
 const file=path.join(installation,"Common7","Tools","VsDevCmd.bat");
 if(!installation||!existsSync(file))throw Error("ENGINE_EXCLUSION_MSVC_REQUIRED: the Visual Studio developer environment is unavailable");
 return file;
}
/** The command to run an MSVC tool for `arch` (x64 or arm64): directly when the shell already is a developer prompt for that target, else
 * through cmd.exe and VsDevCmd (host architecture = the running Node's, so an x64 runner cross-compiles arm64 and an arm64 runner builds natively).
 * `setupMs` is the time VsDevCmd itself may take (0 when the shell already is a developer prompt): callers add it to the tool's own timeout, because
 * a cold VsDevCmd.bat on a hosted runner can take longer than lib.exe's whole 60 s (nightly run 46928814695, nightly-scale windows). */
export const MSVC_ENVIRONMENT_SETUP_MS=300000;
export function msvcCommand(tool,args,{env=process.env,environmentFile,arch="x64",hostArch=process.arch==="arm64"?"arm64":"x64"}={}){
 if(arch!=="x64"&&arch!=="arm64")throw Error("ENGINE_EXCLUSION_UNSUPPORTED_ARCH");
 if(env.VSCMD_ARG_TGT_ARCH===arch)return {command:tool,args,setupMs:0};
 const quote=value=>{if(!value||/[\r\n\x00"%!]/.test(value))throw Error("ENGINE_EXCLUSION_UNSAFE_ARGUMENT");return '"'+value+'"';};
 const file=environmentFile||developerEnvironment(env,hostArch);
 return {command:env.ComSpec||"C:\\Windows\\System32\\cmd.exe",args:["/d","/s","/c","call "+quote(file)+" -arch="+arch+" -host_arch="+hostArch+" && "+tool+" "+args.map(quote).join(" ")],verbatim:true,setupMs:MSVC_ENVIRONMENT_SETUP_MS};
}
/** The one flag set a shipped (non-test-hooks) build compiles with: release optimisation and the static release CRT. */
export const RELEASE_CL_FLAGS=Object.freeze(["/O2","/MT"]);
/** The test-hooks build's own flags: the debug CRT and debug heap (R25); only this build may configure its flags. */
export const TEST_HOOKS_CL_FLAGS=Object.freeze(["/MTd","/D_DEBUG","/Od","/Zi"]);
/** The CRT a validated flag set selects: the last /MT, /MTd, /MD or /MDd token wins, as cl.exe resolves them. */
function crtOf(flags){let crt="other";for(const flag of flags){const match=/^[/-](MTd|MDd|MT|MD)$/.exec(flag);if(match)crt=match[1];}return crt;}
/** R16/R25: outside testHooks the flags are EXACTLY RELEASE_CL_FLAGS (any order); any other override (debug spellings in either prefix, /D_DEBUG=1, /Z7,
 * extra or missing flags) is refused before anything compiles. Returns the validated flags. */
function validatedFlags(testHooks,clFlags){
 if(testHooks)return clFlags===undefined?[...TEST_HOOKS_CL_FLAGS]:[...clFlags];
 if(clFlags===undefined)return [...RELEASE_CL_FLAGS];
 if(!Array.isArray(clFlags)||clFlags.length!==RELEASE_CL_FLAGS.length||!RELEASE_CL_FLAGS.every(flag=>clFlags.includes(flag)))throw Error("ENGINE_EXCLUSION_DEBUG_CRT_REFUSED");
 return [...RELEASE_CL_FLAGS];
}
/** `allArch` builds win32 x64 and arm64 (the msvc check and the package); the default is the host architecture only. `testHooks` builds the
 * test-only variant (-DANCHOR_TEST_HOOKS: anchorTestStall/Release/Fail) into dist-native/engine-exclusion-test, which nothing packages. */
export function buildEngineExclusion({platform=process.platform,exec=execFileSync,env=process.env,environmentFile,allArch=false,testHooks=false,clFlags=undefined,headerDirectory=env.NODE_HEADERS_DIR||path.resolve(path.dirname(realpathSync(process.execPath)),"../include/node"),outputRoot=path.join(root,testHooks?"dist-native/engine-exclusion-test":"dist-native/engine-exclusion")}={}){
 if(testHooks&&platform!=="win32")throw Error("ENGINE_EXCLUSION_TEST_HOOKS_WINDOWS_ONLY");
 // R25: a debug CRT exists only in the test-hooks build; a shipped build compiles with exactly RELEASE_CL_FLAGS (the receipt records the CRT those flags select).
 clFlags=validatedFlags(testHooks,clFlags);
 for(const name of HEADERS)if(!existsSync(path.join(headerDirectory,name)))throw Error("ENGINE_EXCLUSION_HEADERS_REQUIRED: "+headerDirectory+" has no "+name+" (set NODE_HEADERS_DIR)");
 const source=path.join(root,"native/engine-exclusion/exclusion.c"),text=readFileSync(source);
 const lsaSource=path.join(root,"native/engine-exclusion/exclusion-lsa.c"),lsaHeader=path.join(root,"native/engine-exclusion/exclusion-lsa.h");
 // exclusion-lsa.c is its own translation unit (Windows only): <ntsecapi.h> and <winternl.h> clash in one MSVC file (C2371).
 // anchored-win.c/.h (the Claude Code import's anchored opens, CONTRACTS-B 1.3) are likewise their own Windows-only unit.
 const anchorSource=path.join(root,"native/engine-exclusion/anchored-win.c"),anchorHeader=path.join(root,"native/engine-exclusion/anchored-win.h");
 const meterSource=path.join(root,"native/engine-exclusion/meter.c");
 const hash=createHash("sha256").update(text).update(readFileSync(meterSource)).update(readFileSync(path.join(root,"native/engine-exclusion/sqlite/sqlite3.h"))).update(readFileSync(path.join(root,"native/engine-exclusion/sqlite/sqlite3ext.h")));
 if(platform==="win32")hash.update(readFileSync(lsaSource)).update(readFileSync(lsaHeader)).update(readFileSync(anchorSource)).update(readFileSync(anchorHeader));
 hash.update(readFileSync(path.join(root,"native/engine-exclusion/sentinel-io.h")));
 const sourceSha256=hash.digest("hex");
 const targets=platform==="darwin"?[["arm64","arm64"],["x64","x86_64"]]:platform==="win32"&&allArch?[["x64","x64"],["arm64","arm64"]]:[[process.arch,process.arch]];
 const outputs=[];
 for(const [arch,target] of targets){
  const directory=path.join(outputRoot,platform+"-"+arch);mkdirSync(directory,{recursive:true});
  const output=path.join(directory,"engine-exclusion.node");
  if(platform==="darwin"){
   exec("/usr/bin/xcrun",["clang","-std=gnu11","-O2","-Wall","-DNAPI_VERSION=9","-mmacosx-version-min=12.0","-arch",target,"-bundle","-undefined","dynamic_lookup","-I",headerDirectory,source,meterSource,"-o",output],{timeout:120000,stdio:"inherit"});
   exec("/usr/bin/lipo",[output,"-verify_arch",target],{timeout:60000,stdio:"inherit"});
  }else if(platform==="linux"){
   exec("docker",floorDockerArgs({arch,mounts:[
    {source:path.dirname(source),target:"/source",readOnly:true},
    {source,target:"/source/exclusion.c",readOnly:true},
    {source:path.resolve(headerDirectory),target:"/headers",readOnly:true},
    {source:path.resolve(directory),target:"/work"},
   ],command:["/bin/bash","-c",ENGINE_EXCLUSION_BUILD_SCRIPT]}),{timeout:40*60*1000,stdio:"inherit"});
   verifyGlibcFloor(String(exec("objdump",["-T",output],{encoding:"utf8",timeout:120000,maxBuffer:4*1024*1024})));
   verifyNeededLibraries(String(exec("readelf",["-d",output],{encoding:"utf8",timeout:120000})));
  }else if(platform==="win32"){
   const units=[text,readFileSync(path.join(root,"native/engine-exclusion/sentinel-io.h")),readFileSync(meterSource),readFileSync(lsaSource),readFileSync(anchorSource)].map(buffer=>buffer.toString("utf8"));
   const names=[...new Set(units.flatMap(unit=>unit.match(/\bnapi_[a-z0-9_]+(?=\()/g)||[]))].sort();
   const def=path.join(directory,"node.def"),lib=path.join(directory,"node.lib");
   writeFileSync(def,"LIBRARY node.exe\nEXPORTS\n"+names.map(name=>"  "+name).join("\n")+"\n");
   const run=(tool,args,timeout)=>{const c=msvcCommand(tool,args,{env,environmentFile,arch});exec(c.command,c.args,{timeout:timeout+c.setupMs,stdio:"inherit",...(c.verbatim?{windowsVerbatimArguments:true}:{})});};
   run("lib.exe",["/nologo","/def:"+def,"/machine:"+arch,"/out:"+lib],60000);
   run("cl.exe",["/nologo","/W3",...clFlags,...(testHooks?["/Fd"+directory.replace(/\\/g,"/")+"/anchor-test.pdb"]:[]),"/LD","/DNAPI_VERSION=9",...(testHooks?["/DANCHOR_TEST_HOOKS"]:[]),"/I"+headerDirectory,source,meterSource,lsaSource,anchorSource,"/Fo"+directory.replace(/\\/g,"/")+"/","/Fe"+output,"/link","/DELAYLOAD:node.exe","delayimp.lib","Advapi32.lib","Shell32.lib","Ole32.lib",lib],180000);
   // The test build also makes the oplock-holder fixture (CONTRACTS-B R8 ii): a child process that holds a real batch oplock and never acknowledges the break.
   if(testHooks)run("cl.exe",["/nologo","/O2","/W3","/MT",path.join(root,"native/engine-exclusion/test/oplock-holder.c"),"/Fo"+directory.replace(/\\/g,"/")+"/","/Fe"+path.join(directory,"oplock-holder.exe"),"/link","Kernel32.lib"],120000);
   // ... and the reparse-convert fixture (R18 restricted-token home junction, R22b mid-open mount-point swap).
   if(testHooks)run("cl.exe",["/nologo","/O2","/W3","/MT",path.join(root,"native/engine-exclusion/test/reparse-convert.c"),"/Fo"+directory.replace(/\\/g,"/")+"/","/Fe"+path.join(directory,"reparse-convert.exe"),"/link","Kernel32.lib","Advapi32.lib"],120000);
  }else throw Error("ENGINE_EXCLUSION_PLATFORM_UNSUPPORTED: "+platform);
  const receipt={version:1,target:platform+"-"+arch,napiVersion:9,sourceSha256,crt:crtOf(clFlags),sha256:createHash("sha256").update(readFileSync(output)).digest("hex")};
  if(platform==="linux")Object.assign(receipt,{glibcFloor:"2.28",containerImage:LINUX_FLOOR_IMAGE});
  writeFileSync(path.join(directory,"build.json"),JSON.stringify(receipt,null,2)+"\n");outputs.push(receipt);
 }
 return outputs;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const flags=process.argv.slice(2);
 if(flags.some(flag=>flag!=="--all-arch"&&flag!=="--test-hooks"))throw Error("ENGINE_EXCLUSION_USAGE: node scripts/build-engine-exclusion.mjs [--all-arch] [--test-hooks]");
 buildEngineExclusion({allArch:flags.includes("--all-arch"),testHooks:flags.includes("--test-hooks")});
}
