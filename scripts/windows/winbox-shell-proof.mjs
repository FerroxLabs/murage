// Real cmd.exe launch inside the packaged MCP child, through the gate's native owner (native-launcher.mjs):
// the package's inherited preload must implement the customer's quiet behavior.
import {writeFileSync} from 'node:fs';
import {runWindowsShellProof,windowsHideHookInstalled} from './native-launcher.mjs';
const result=runWindowsShellProof();
writeFileSync(process.argv[4],JSON.stringify({status:result.status,stdout:result.stdout,stderr:result.stderr,error:result.error?.message,hookInstalled:windowsHideHookInstalled()}));
if(result.status!==0)throw new Error('Shell proof failed');
