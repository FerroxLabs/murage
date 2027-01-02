# Off-site copies

Automatic uploads cover backups checked after you turn the setting on. Keep Murage open for uploads and checks. A transfer can run longer than a minute. If a minute passes without progress or you quit Murage, the transfer stops. Murage checks for an existing copy before trying again.

If Murage cannot confirm a copy, it lets you know once. It waits 5 minutes, then 30 minutes, then 3 hours, then 12 hours between attempts, even if you restart. To try sooner, open Backups, select the upload checkbox and choose **Try now**. **Check existing off-site copy** only checks the copy already there. If automatic uploads were paused for review in a previous version, they stay paused until you disable and enable them again.

Murage checks the connection before copying your backup. It needs room for a temporary copy and a download to check it, plus 256 MiB of free space. A newer backup can replace a waiting temporary copy. Your original local backup stays in place. Murage compares the downloaded copy with the recorded backup before marking it verified.

## Cleaning up shared storage

Preview removals before you approve them. Murage always keeps the latest verified copy. Only verified copies marked by this installation count toward your keep settings. If a newer backup replaces an upload before Murage can check it, the unchecked copy stays in storage. Cleanup can proceed once enough newer copies are verified.

Copies from 1.0.27 and earlier stay listed, even after a restore. The preview includes them in the number of copies kept. You can still download them or remove them through your storage provider. A restored installation starts its own set of copies. Changing the destination or its password can also start a new set.

An interrupted removal needs review. Murage never retries a removal automatically.
