// Locked dispatch contract owner: win-sac-sign; dependency upgrades/review and Windows CI consumer owner: MAIN.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
export const WINDOWS_BUILDER_DISPATCH = Object.freeze({
  "./out/winPackager.js": "ac4ae48193db71cc50be3eeb6017d4e35f934637eac0ae7ef4e0c62fbd9db552",
  "./out/codeSign/windowsSignToolManager.js": "737f4e5215362672a75cdf63b9fb4e8f92aa02e09badf7b9245afd8604f8ccbd",
  "./out/codeSign/windowsCodeSign.js": "60419b85e746d783273557d750048b65cfbc6c6266aec358de354a608af34e5f",
  "./out/targets/nsis/NsisTarget.js": "f91b31d96cae53852f263ed89d2bc406ae2be7ff40ce3539b46e1cafe34a41b9",
  "./out/util/resEdit.js": "02ddb3dee119c3f8aaf6a427e7fea8b2765a61778e5db6f5e02df1cbb5b16cde",
  "./out/vm/WineVm.js": "dce471a598e059f2d1289e5363cb7cbb9049da990ef9a9bf3c9ff0823edf6e24",
  "builder-util": "0726437469821eba53311cefca162835617ddc03d6762074a5c5fa19a48d609f",
  "./out/toolsets/windows.js": "a6e3009ca9680aec48646793289224a8df26cfb9c8dafba1e3b08323f09a331b",
  "./out/targets/nsis/nsisUtil.js": "a7871927187ecae39eb233d14c8341d854a2962de3664d55c2df5021b8aeead0",
});
export function verifyWindowsBuilderDispatch(fromLibrary) {
  if (fromLibrary("./package.json").version !== "26.18.0") throw Error("WINDOWS_BUILDER_VERSION_UNREVIEWED");
  for (const [file, expected] of Object.entries(WINDOWS_BUILDER_DISPATCH)) {
    if (createHash("sha256").update(readFileSync(fromLibrary.resolve(file))).digest("hex") !== expected) throw Error("WINDOWS_BUILDER_DISPATCH_UNREVIEWED");
  }
}
