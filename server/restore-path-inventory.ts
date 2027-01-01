import type {MoveClass} from "./test-support/restore-path-scan.ts";

/** Every enumerated move is classified. Generic helpers require caller classifications too. */
export const RESTORE_PATH_INVENTORY: Record<string,MoveClass> = {
  "server/index.ts::<module>::rename::0": { "kind": "not-live-db", "reason": "Recursive in-memory helper that renames task titles inside a kept SSE replay payload after a Forget; moves no file" },
  "server/index.ts::rename::rename::0": { "kind": "not-live-db", "reason": "Recursive in-memory helper that renames task titles inside a kept SSE replay payload after a Forget; moves no file" },
  "server/index.ts::rename::rename::1": { "kind": "not-live-db", "reason": "Recursive in-memory helper that renames task titles inside a kept SSE replay payload after a Forget; moves no file" },
  "server/drivers/acp/fuigo-agent-id.ts::keepId::renameSync::0": {
    "kind": "not-live-db", "reason": "Moves an agent_id file that holds no id aside inside its own Fuigo home before a new one is published; never a Murage database.",
  },
  "server/drivers/acp/fuigo-agent-id.ts::publish::publishNoReplace::0": {
    "kind": "not-live-db", "reason": "Publishes the one-line agent_id file of a Fuigo home under its name when none is there; never a Murage database.",
  },
  "server/folder-trust-seed.ts::fillForgottenTrustHome::copyFileSync::0": {
    "kind": "not-live-db", "reason": "Copies Fuigo configuration into an isolated launch home after Folder Trust is forgotten. The copy is never installed as a Murage database.",
  },
  "server/drivers/scoped-cli-home.ts::mergeSharedDirectory::copyFileSync::0": { "kind": "generic" },
  "server/drivers/scoped-cli-home.ts::mergeSharedDirectory::mergeSharedDirectory::0": { "kind": "generic" },
  "server/drivers/scoped-cli-home.ts::scopeSession::mergeSharedDirectory::0": {
    "kind": "not-live-db", "reason": "Copies only explicitly shared engine-history directories from committed CLI-home generations into that engine's real home, retaining conflicts; never installs Murage messages.db.",
  },
  "server/channels/signal/private-writer.ts::rename::renameSync::0": {
    "kind": "not-live-db", "reason": "Atomically publishes only protected Signal channel and ingress files after verifying the temporary inode identity",
  },
  "server/channels/signal/private-writer.ts::rename::renameWithRetry::0": {
    "kind": "not-live-db", "reason": "Retries publication of a checked private Signal file; never installs a messages database",
  },
  "server/channels/signal/private-writer.ts::write::renameSync::0": {
    "kind": "not-live-db", "reason": "Consumes an empty protected Signal reserve with identity checks on each bounded rename attempt",
  },
  "server/channels/signal/private-writer.ts::write::renameWithRetry::0": {
    "kind": "not-live-db", "reason": "Consumes an empty protected Signal temporary inode before an atomic channel JSON write; never installs a database",
  },
  "server/channels/signal/park-fs.ts::move::renameWithRetry::0": {
    "kind": "generic"
  },
  "server/channels/signal/park-fs.ts::rename::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Atomically publishes Signal park journal metadata; this callback does not install a messages database."
  },
  "server/channels/signal/park-fs.ts::rename::renameWithRetry::0": {
    "kind": "not-live-db", "reason": "Retries publication of checked Signal park journal metadata; never installs a messages database",
  },
  "server/channels/signal/park-fs.ts::write::renameSync::0": {
    "kind": "not-live-db", "reason": "Consumes an empty protected Signal metadata reserve with identity checks before each rename attempt",
  },
  "server/channels/signal/park-fs.ts::write::renameWithRetry::0": {
    "kind": "not-live-db", "reason": "Retries consumption of an empty protected Signal metadata reserve; never installs a database",
  },
  "server/channels/signal/park-replacement.ts::setAsideLive::move::0": {
    "kind": "not-live-db",
    "reason": "Moves only the Signal channel and authentication components into a checked quarantine bundle."
  },
  "server/channels/signal/park.ts::reconcile::move::0": {
    "kind": "not-live-db",
    "reason": "Parks or restores only the Signal channel and authentication components, without replacing messages.db."
  },
  "server/connector-set-aside.ts::resume::move::0": {
    "kind": "not-live-db",
    "reason": "Moves only schema-validated connector health, journal and notice receipt files into their set-aside directory."
  },
  "server/email/send-service.ts::askInstead::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::decideWith::move::5": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::dispatch::move::2": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::dispatch::move::3": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::leavesToday::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/installation-memory-downgrade.ts::assertPreservableDatabase::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Copies messages.db and its -wal/-journal into a private backup-work folder to probe them before a step back; the copy is removed and never installed as the live database."
  },
  "server/project-export-folder.ts::exportProject::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Renames the export pending record in the data folder (project-exports) onto its final name; never a database."
  },
  "server/project-export-folder.ts::exportProject::renameSync::1": {
    "kind": "not-live-db",
    "reason": "Windows: renames the finished hidden export folder onto its final name in the owner's project folder; never a database."
  },
  "server/project-export-folder.ts::exportProject::renameSync::2": {
    "kind": "not-live-db",
    "reason": "Renames the finished hidden export folder onto the empty folder it claimed in the owner's project folder; never a database."
  },
  "server/email/send-service.ts::acceptApproval::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::decideWith::move::6": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::retry::move::7": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::restoreHeld::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite, without moving the database file."
  },
  "server/email/send-service.ts::acceptApproval::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::decide::move::2": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/installation-decision-downgrade.ts::copy::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Preserves queue payloads and local archive bytes in a private sibling directory; never installs them as the live database."
  },
  "deploy/cloud-home/install-launchers.py::install::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Installs checked launcher executables into the image launcher directory."
  },
  "deploy/cloud-home/murage-browser-namespace.py::write::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the write record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-commands::after::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Returns the database from the home-user sign-in carry to the candidate before swap_in."
  },
  "deploy/cloud-home/murage-commands::before::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Moves the candidate database to the private home-user folder for sign-in carry before swap_in."
  },
  "deploy/cloud-home/murage-commands::place_staged::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Places a snapshot database in the candidate tree before swap_in and boot marker consumption."
  },
  "deploy/cloud-home/murage-commands::quarantine_record::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Moves the rejected command JSON into the command quarantine directory."
  },
  "deploy/cloud-home/murage-commands::carry_credentials::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Moves credentials and restore archives into the incoming candidate."
  },
  "deploy/cloud-home/murage-commands::carry_credentials::os.rename::1": {
    "kind": "not-live-db",
    "reason": "Moves credentials and restore archives into the incoming candidate."
  },
  "deploy/cloud-home/murage-commands::extract_validated::shutil.copyfileobj::0": {
    "kind": "not-live-db",
    "reason": "Extracts archive members into a private staging directory before the classified live installation swap."
  },
  "deploy/cloud-home/murage-commands::flip_current::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the application release symlink under the releases directory."
  },
  "deploy/cloud-home/murage-commands::rollback_swap::os.rename::0": {
    "kind": "restores-outgoing",
    "reason": "Runs only before the swap is committed; the interrupted reset returns the outgoing installation."
  },
  "deploy/cloud-home/murage-commands::rollback_swap::os.rename::1": {
    "kind": "restores-outgoing",
    "reason": "Runs only before the swap is committed; the interrupted reset returns the outgoing installation."
  },
  "deploy/cloud-home/murage-commands::rollback_swap::os.rename::2": {
    "kind": "restores-outgoing",
    "reason": "Runs only before the swap is committed; the interrupted reset returns the outgoing installation."
  },
  "deploy/cloud-home/murage-commands::swap_in::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Moves the outgoing installation aside before the incoming installation is installed."
  },
  "deploy/cloud-home/murage-commands::swap_in::os.rename::1": {
    "kind": "installs-live-db",
    "drop": "server/email/restore-marker.ts::consumeRestoreMarker",
    "test": "P1"
  },
  "deploy/cloud-home/murage-commands::write_bytes_private::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Writes the release manifest and its signature before the application update."
  },
  "deploy/cloud-home/murage-commands::write_private::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the write private record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-control::atomic_private::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the pending Flux key acknowledgement in the private control state directory."
  },
  "deploy/cloud-home/murage-control::atomic_public::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the atomic public record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-control::compact::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Compacts the control event journal with pending, sent and floor records."
  },
  "deploy/cloud-home/murage-control::save_spool_state::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes control event spool state for heartbeat retry and acknowledgement."
  },
  "deploy/cloud-home/murage-control::write_flux_subkey::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the sealed Flux subkey handoff file for the supervisor."
  },
  "deploy/cloud-home/murage-control::write_state::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the write state record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-enroll::publish::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the publish record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-enroll::write_tunnel_token::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the write tunnel token record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-miner-watch.py::write_event::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the write event record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-turn-launch.py::agy_ledger_write::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the Antigravity credential ledger within its checked directory descriptor."
  },
  "deploy/cloud-home/murage-turn-launch.py::cleanup_browser::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the cleanup browser record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-turn-launch.py::publish_generation::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the publish generation record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-turn-launch.py::publish_generation::os.rename::1": {
    "kind": "not-live-db",
    "reason": "Publishes the publish generation record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-turn-launch.py::store_digest::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the store digest record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-turn-launch.py::write_fuigo_seed::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the write fuigo seed record or tool output outside the live messages database."
  },
  "deploy/cloud-home/murage-turn-launch.py::write_state_file::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the write state file record or tool output outside the live messages database."
  },
  "deploy/cloud-home/qualify/engine-start-check.py::fetch::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the fetch record or tool output outside the live messages database."
  },
  "deploy/cloud-home/qualify/engine-start-check.py::fetch::shutil.copyfileobj::0": {
    "kind": "not-live-db",
    "reason": "Publishes the fetch record or tool output outside the live messages database."
  },
  "deploy/cloud-home/qualify/engine-start-check.py::fetch::shutil.copyfileobj::1": {
    "kind": "not-live-db",
    "reason": "Publishes the fetch record or tool output outside the live messages database."
  },
  "deploy/cloud-home/qualify/j5b-journal-edit::<module>::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Rewrites the stopped control journal in the local J5b qualification fixture."
  },
  "deploy/cloud-home/testdata/murage-control-20f95f742a.py::atomic_private::os.replace::0": {
    "kind": "not-live-db",
    "reason": "The released-control test fixture publishes only its private control state."
  },
  "deploy/cloud-home/testdata/murage-control-20f95f742a.py::atomic_public::os.replace::0": {
    "kind": "not-live-db",
    "reason": "The released-control test fixture publishes only its public control response."
  },
  "deploy/cloud-home/testdata/murage-control-20f95f742a.py::write_flux_subkey::os.replace::0": {
    "kind": "not-live-db",
    "reason": "The released-control test fixture publishes only its sealed Flux subkey handoff."
  },
  "deploy/cloud-home/testdata/murage-control-20f95f742a.py::write_state::os.replace::0": {
    "kind": "not-live-db",
    "reason": "The released-control test fixture publishes only its control state record."
  },
  "server/artifacts.ts::registerArtifact::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes an artifact under the artifact content store."
  },
  "server/atomic.ts::renameWithRetry::rename::0": {
    "kind": "generic"
  },
  "server/atomic.ts::renameAndSyncParent::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the per-turn folder trust seed record on Windows when the native write-through move is absent."
  },
  "server/atomic.ts::renameAndSyncParent::renameSync::1": {
    "kind": "not-live-db",
    "reason": "Publishes the per-turn folder trust seed record, then syncs its directory."
  },
  "server/atomic.ts::writeFileAtomicInner::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Publishes bytes written to a new inode, not an installation directory."
  },
  "server/atomic.ts::writeFileAtomicInner::rename::0": {
    "kind": "not-live-db", "reason": "Publishes bytes written to a new inode through a checked callback that owns its retry schedule",
  },
  "server/browser-mode-storage.ts::load::renameSync::0": {
    "kind": "not-live-db", "reason": "Preserves damaged browser-modes.json as a .bad record before rebuilding saved browser selections",
  },
  "server/drivers/no-limits-state.ts::linkNoLimitsState::renameSync::0": {
    "kind": "not-live-db", "reason": "Preserves a scoped provider session, log or configuration entry before sharing provider state homes",
  },
  "server/drivers/no-limits-state.ts::linkNoLimitsState::cpSync::0": {
    "kind": "not-live-db", "reason": "Merges preserved provider session, log or configuration entries between provider homes outside the installation database",
  },
  "server/drivers/no-limits-state.ts::linkNoLimitsState::copyFileSync::0": {
    "kind": "not-live-db", "reason": "Preserves a provider home's own state file under .before-state-share before it takes the owner's copy (ledger C01)",
  },
  "server/drivers/no-limits-state.ts::linkNoLimitsState::copyFileSync::1": {
    "kind": "not-live-db", "reason": "Gives a provider home its own copy of an owner state file (a file is never linked: ledger C01)",
  },
  "server/drivers/no-limits-state.ts::linkNoLimitsState::renameSync::1": {
    "kind": "not-live-db", "reason": "Rolls back the scoped provider state entry if linking its shared provider home fails",
  },
  "server/attachments.ts::writeImage::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes an image attachment in the attachments store."
  },
  "server/attachments.ts::writeImage::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes an image attachment in the attachments store."
  },
  "server/backup-coordinator.ts::recordFirstRun::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Writes the first-run backup receipt, a JSON record."
  },
  "server/backup-restic.ts::clearRetentionReview::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves the retention review JSON record."
  },
  "server/bot-package-archive.ts::writeBotPackageArchive::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the bot package archive outside the live database."
  },
  "server/browser-engine.ts::installAgentBrowserBinary::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Installs the browser executable into its tools directory."
  },
  "server/browser-restore-store.ts::keepAside::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Sets a saved browser sign-in store nobody can read aside in its own folder."
  },
  "server/browser-restore-store.ts::putBackPrevious::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Gives the browser engine's last good session file its own name back in the sessions folder."
  },
  "server/browser-extension-activity.ts::compact::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Rotates a browser activity log before compaction."
  },
  "server/browser-extension-approvals.ts::save::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Persists browser extension permissions and service records."
  },
  "server/browser-extension-service.ts::createBrowserExtensionService::rename::0": {
    "kind": "not-live-db",
    "reason": "Persists browser extension permissions and service records."
  },
  "server/browser-extension-service.ts::persist::rename::0": {
    "kind": "not-live-db",
    "reason": "Persists browser extension permissions and service records."
  },
  "server/browser-extension-sites.ts::save::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Persists browser extension permissions and service records."
  },
  "server/browser-window-chrome.ts::downloadOnce::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the verified Chrome download under the browser-window executable store."
  },
  "server/browser-window-chrome.ts::verifyLinux::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the Linux Chrome package verification record in the browser evidence directory."
  },
  "server/channels/signal/process-host.ts::prepareFiles::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Rotates the Signal CLI process log under the signal log directory."
  },
  "server/channels/whatsapp/bridge.ts::compact::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Persists WhatsApp authentication and bridge event records."
  },
  "server/channels/whatsapp/bridge.ts::save::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Persists WhatsApp authentication and bridge event records."
  },
  "server/channels/whatsapp/core/auth-store.ts::writeFileAtomic::rename::0": {
    "kind": "not-live-db",
    "reason": "Persists WhatsApp authentication and bridge event records."
  },
  "server/cloud-computer-turns.ts::startUnknown::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Copies the turn credential record into the turn workspace."
  },
  "server/cloud-home/engine-signins.ts::useEngineAfterSignIn::move::0": {
    "kind": "not-live-db",
    "reason": "Calls the engine-selection callback with an engine name after a completed sign-in; this is no filesystem move."
  },
  "server/cloud-home/flux-subkey-delivery.ts::completeFluxSubkey::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the Flux subkey receipt in the sealed delivery directory."
  },
  "server/cloud-home/own-server.ts::writeAtomic::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Writes only own-server SSH shims, configuration, host keys and connection records."
  },
  "server/cloud-home/server-instance.ts::writeServerInstance::rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the server instance JSON record."
  },
  "server/cloud-home/signin-offers.ts::write::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the JSON record of engine sign-in offers."
  },
  "server/connector-cache.ts::bumpGeneration::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes connector cache data and its generation record."
  },
  "server/connector-cache.ts::writeCacheEntry::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes connector cache data and its generation record."
  },
  "server/coordination-budget.ts::<module>::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Persists the coordination budget JSON record."
  },
  "server/data-roots.ts::loadAndRotateRecord::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Rotates and publishes the data roots registry record."
  },
  "server/data-roots.ts::writeRecord::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Rotates and publishes the data roots registry record."
  },
  "server/decision-log.ts::writeDecision::rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes a decision log record."
  },
  "server/drivers/acp/droid.ts::applyDroidHostComputerGrant::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/antigravity-scope.ts::adopt::moveInto::0": {
    "kind": "not-live-db",
    "reason": "Reconciles engine scoped home files and retained engine entries."
  },
  "server/drivers/antigravity-scope.ts::copyFile::copyFileSync::0": {
    "kind": "generic"
  },
  "server/drivers/antigravity-scope.ts::keep::moveInto::0": {
    "kind": "not-live-db",
    "reason": "Reconciles engine scoped home files and retained engine entries."
  },
  "server/drivers/antigravity-scope.ts::keepCopy::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/antigravity-scope.ts::link::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/antigravity-scope.ts::mirrorDirectory::copyFile::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/antigravity-scope.ts::moveInto::cpSync::0": {
    "kind": "generic"
  },
  "server/drivers/antigravity-scope.ts::moveInto::renameSync::0": {
    "kind": "generic"
  },
  "server/drivers/antigravity-scope.ts::recoverScopedHome::moveInto::0": {
    "kind": "not-live-db",
    "reason": "Reconciles engine scoped home files and retained engine entries."
  },
  "server/drivers/antigravity-scope.ts::writeManifest::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/antigravity-scope.ts::writeThrough::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/claude-private.ts::writePrivateFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/claude-signin-answers.ts::save::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/claude.ts::isolationSettingsFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/murage-exec.ts::writeExecEnvFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/native.ts::writeRecord::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::carryEntry::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::carryEntry::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::carryGeneration::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::migrateAsideLogins::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::quarantine::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::refreshAsideStamp::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::replaceGenerated::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::startGeneration::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::writeMarker::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/scoped-cli-home.ts::writeMarkerFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/shared-login-link.ts::linkSharedEntry::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/shared-login-link.ts::linkSync::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/shared-login-link.ts::renameSync::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/shared-login-link.ts::renameSync::renameSync::1": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/drivers/turn-credentials.ts::put::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves engine configuration, credentials or scoped engine workspace entries."
  },
  "server/earlier-engines.ts::save::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the list of running engines from its temporary sibling. A small JSON file; never a messages database."
  },
  "server/email/caps-file.ts::writeCapsFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the email capability JSON record."
  },
  "server/email/restore-job-effects.ts::install::renameSync::0": {
    "kind": "installs-live-db",
    "drop": "server/email/restore-job-effects.ts::stage",
    "test": "P2"
  },
  "server/email/restore-job-effects.ts::stage::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Copies the archive into a private stage before the final installation rename."
  },
  "server/email/restore-job-effects.ts::stage::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Copies the archive into a private stage before the final installation rename."
  },
  "server/email/restore-job.ts::writeRecordAtomic::rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes a newly written operations JSON record with a new inode."
  },
  "server/email/send-service.ts::afterEventGap::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::afterEventGap::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::applyEvent::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::applyEvent::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::approve::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::approve::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::approve::move::2": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::decide::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::decide::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::dispatch::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::dontSend::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::fromEvents::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::landSend::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::landSend::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::ownerSend::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::ownerSend::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::reconcile::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::reconcile::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::reconcile::move::2": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::reconcile::move::3": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::rereadHold::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::rereadHold::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::retry::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::retry::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::retry::move::2": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::retry::move::3": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::retry::move::4": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::settle::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::uncertain::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::withdraw::move::0": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/email/send-service.ts::withdraw::move::1": {
    "kind": "not-live-db",
    "reason": "Transitions an email send state in SQLite; this move method does not move a file."
  },
  "server/fuigo-turn-logs.ts::copyRegular::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Copies a turn log into the diagnostic collection."
  },
  "server/harness/event-log.ts::replaceFile::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Replaces the harness event stream during compaction."
  },
  "server/harness/event-log.ts::rewriteStreamed::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Rewrites the harness event log stream."
  },
  "server/health/publisher.ts::append::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Publishes health JSON manifests and rotates health event segments."
  },
  "server/health/publisher.ts::replaceManifest::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Publishes health JSON manifests and rotates health event segments."
  },
  "server/health/stats-publisher.ts::publish::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Publishes the separate diagnostic statistics database."
  },





  "server/home-events.ts::compact::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Compacts the app event outbox with live entries, tombstones and floors."
  },
  "server/home-events.ts::firstStuckAt::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the legacy timestamp marker for a stuck restore incident."
  },
  "server/home-events.ts::noteRestoreStuck::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the timestamp and nonce marker for one durable restore alert incident."
  },
  "server/home-events.ts::spoolHomeEvent::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes an operations event spool record."
  },
  "server/hook-canon.ts::moveAside::rename::0": {
    "kind": "not-live-db",
    "reason": "Moves aside a checked engine hook file within its validated configuration root."
  },
  "server/hook-canon.ts::rename::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Renames checked engine hook files with path revalidation on each attempt."
  },
  "server/hook-canon.ts::repairFile::rename::0": {
    "kind": "not-live-db",
    "reason": "Publishes the repaired hook file within its validated engine configuration root."
  },
  "server/hook-canon.ts::repairFile::rename::1": {
    "kind": "not-live-db",
    "reason": "Retries publication of the repaired hook after moving aside the checked previous file."
  },
  "server/hook-canon.ts::restoreOne::copyFile::0": {
    "kind": "not-live-db",
    "reason": "Clones a hook declaration object before applying its checked repair plan; this call copies no filesystem bytes."
  },
  "server/image-library.ts::storePackImage::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes a reference pack image."
  },
  "server/imported-team.ts::tidyImportedTeams::rename::0": {
    "kind": "not-live-db",
    "reason": "Moves imported team directories during normalization."
  },
  "server/installation-app-schema-downgrade.ts::readJsonFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves a malformed application JSON record into quarantine."
  },
  "server/installation-archive.ts::writeInstallationStageArchive::publishNoReplace::0": {
    "kind": "not-live-db",
    "reason": "Publishes a ZIP archive outside the installation directory."
  },
  "server/installation-damaged-export.ts::writeInstallationDamagedExport::publishNoReplace::0": {
    "kind": "not-live-db",
    "reason": "Publishes a diagnostic archive outside the installation directory."
  },
  "server/installation-database-snapshot.ts::snapshotSqliteWhileOwned::publishNoReplace::0": {
    "kind": "installs-live-db",
    "drop": "server/installation-database-snapshot.ts::sanitizeStagedRestoreMarks",
    "test": "S5"
  },
  "server/installation-encrypted-backup.ts::execute::publishNoReplace::0": {
    "kind": "not-live-db",
    "reason": "Publishes encrypted backup ciphertext outside the installation directory."
  },
  "server/installation-encrypted-backup.ts::writeEncryptedInstallationBackup::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Moves encrypted archive or intermediate recovery staging files before installation preparation."
  },
  "server/installation-memory-downgrade.ts::preservePhoneCallsForDowngrade::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Preserves phone-calls.db beside the installation before schema removal."
  },
  "server/installation-restore-preparation.ts::materializeOwnerEntries::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Materializes owner documents or moves quarantine and review-marker files in the prepared candidate."
  },
  "server/installation-restore-preparation.ts::materializeOwnerEntries::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Materializes owner documents or moves quarantine and review-marker files in the prepared candidate."
  },
  "server/installation-restore-preparation.ts::prepareInstallationRestore::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Materializes owner documents or moves quarantine and review-marker files in the prepared candidate."
  },
  "server/installation-restore-preparation.ts::quarantine::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Materializes owner documents or moves quarantine and review-marker files in the prepared candidate."
  },
  "server/index.ts::handleRequest::move::0": { "kind": "not-live-db", "reason": "Changes engine selection for a sign-in resend." },
  "server/index.ts::handleRequest::move::1": { "kind": "not-live-db", "reason": "Changes engine selection without resending." },
  "server/installation-restore.ts::moveRestoreDirectory::renameSync::0": { "kind": "generic" },
  "server/installation-restore.ts::moveRestoreDirectory::renameWithRetry::0": {
    "kind": "generic"
  },
  "server/installation-restore.ts::publishJournal::linkSync::0": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/installation-restore.ts::removeSetAsideOriginal::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Retires a completed restore's receipt before the original it set aside is removed (MC63 notes round 2 task 4); installs no database."
  },
  "server/installation-restore.ts::restoreInstallation::moveRestoreDirectory::0": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/installation-restore.ts::restoreInstallation::moveRestoreDirectory::1": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/installation-restore.ts::restoreInstallation::moveRestoreDirectory::2": {
    "kind": "installs-live-db",
    "drop": "server/restore-prep-core.ts::prepareRestoredDatabase",
    "test": "S5p"
  },
  "server/installation-restore.ts::restoreInstallation::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/installation-restore.ts::rollbackInstallationRestore::moveRestoreDirectory::0": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/installation-restore.ts::rollbackInstallationRestore::moveRestoreDirectory::1": {
    "kind": "installs-live-db",
    "drop": "server/installation-restore.ts::dropUndoNotice",
    "test": "P5a"
  },
  "server/installation-restore.ts::rollbackInstallationRestore::moveRestoreDirectory::2": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/installation-restore.ts::rollbackInstallationRestore::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/installation-restore.ts::rollbackInstallationRestore::renameWithRetry::1": {
    "kind": "not-live-db",
    "reason": "Moves a transaction receipt or candidate aside; this call does not install the live database."
  },
  "server/link-removal.ts::relink::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves link target entries while relinking owner paths."
  },
  "server/link-removal.ts::relink::renameSync::1": {
    "kind": "not-live-db",
    "reason": "Moves link target entries while relinking owner paths."
  },
  "server/link-removal.ts::rename::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves link target entries while relinking owner paths."
  },
  "server/mcp-grants.ts::save::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the MCP permission grants JSON record."
  },
  "server/mcp-listed.ts::writeCatalogDocument::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the MCP catalogue JSON document beside its checked temporary file."
  },
  "server/memory/index-quarantine.ts::quarantineIndex::rename::0": {
    "kind": "not-live-db",
    "reason": "Moves the derived memory index into quarantine."
  },
  "server/memory/index-quarantine.ts::quarantineIndex::rename::1": {
    "kind": "not-live-db",
    "reason": "Moves the derived memory index into quarantine."
  },
  "server/memory/keepall-unwedge.ts::markUnwedged::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the memory repair receipt."
  },
  "server/memory/lessons-local.ts::createLearningLocalLessonSink::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes a local lesson record."
  },
  "server/memory/model-adoption.ts::writeMarker::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the model adoption marker."
  },
  "server/memory/pip-transport.ts::bindReflectionRoute::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Copies reflection transport configuration."
  },
  "server/memory/schema.ts::snapshotBeforeMigration::renameWithRetry::1": {
    "kind": "not-live-db",
    "reason": "Publishes the verified migration snapshot beside the live database."
  },
  "server/memory/schema.ts::renameWithRetry::renameSync::0": {
    "kind": "generic"
  },
  "server/memory/schema.ts::snapshotBeforeMigration::renameWithRetry::0": {
    "kind": "not-live-db",
    "reason": "Preserves a migration snapshot outside the live database."
  },
  "server/memory/selfheal-1021.ts::writeState::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the 1.0.21 memory self-heal receipt."
  },
  "server/memory/settings.ts::downloadModel::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes a downloaded memory model file."
  },
  "server/memory/upgrade-overall.ts::overallWriter::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the memory upgrade progress record."
  },
  "server/memory/upgrade-status.ts::blocking::move::0": {
    "kind": "not-live-db",
    "reason": "Publishes the memory upgrade progress record."
  },
  "server/memory/upgrade-status.ts::step::move::0": {
    "kind": "not-live-db",
    "reason": "Publishes the memory upgrade progress record."
  },
  "server/memory/upgrade-status.ts::writeNote::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the memory upgrade progress record."
  },
  "server/message-db.ts::importLegacy::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Renames the imported legacy message JSON file after import."
  },
  "server/output-publication.ts::retainImageOutput::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes a retained image output file."
  },
  "server/package-import-transaction.ts::replace::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves bot package staging and imported owner documents."
  },
  "server/pending-delegations-schema.ts::importLegacyDelegations::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Renames the legacy delegation JSON after import."
  },
  "server/procedure-bundles.ts::createProcedurePin::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes a procedure revision pin file."
  },
  "server/project-migration.ts::snapshotProjectRows::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the project rows JSON snapshot."
  },
  "server/publish-file.ts::publishNoReplace::linkSync::0": {
    "kind": "generic"
  },
  "server/publish-file.ts::publishNoReplace::renameSync::0": {
    "kind": "generic"
  },
  "server/sentinel/paths.ts::writeDescriptor::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes diagnostic descriptors, scan records or test fixture statistics."
  },
  "server/sentinel/publication.ts::publishView::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes diagnostic descriptors, scan records or test fixture statistics."
  },
  "server/sentinel/scan-fixtures.ts::rotate::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes diagnostic descriptors, scan records or test fixture statistics."
  },
  "server/sentinel/scan-fixtures.ts::writeBackup::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes diagnostic descriptors, scan records or test fixture statistics."
  },
  "server/sentinel/scan-fixtures.ts::writeStats::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes diagnostic descriptors, scan records or test fixture statistics."
  },
  "server/sentinel/scan.ts::recordScanFailure::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes diagnostic descriptors, scan records or test fixture statistics."
  },
  "server/settle-copy.ts::settleFtsCopy::renameSync::0": {
    "kind": "installs-live-db",
    "drop": "server/installation-database-snapshot.ts::sanitizeStagedRestoreMarks",
    "test": "S5"
  },
  "server/skill-collection.ts::importCollectionSkill::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/skill-collection.ts::importCollectionSkill::renameSync::1": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/skill-collection.ts::writeRecords::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/skill-search.ts::buildIndexFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/skills.ts::commitNewSkillFiles::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/skills.ts::publishReviewedRevision::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/skills.ts::publishReviewedRevision::renameSync::1": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/skills.ts::publishReviewedRevision::renameSync::2": {
    "kind": "not-live-db",
    "reason": "Moves reviewed skill revisions, collection records or the derived skill search index."
  },
  "server/stop-line-state.ts::rememberRecipients::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the notification recipient record."
  },
  "server/team-library.ts::writeCachedCatalog::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the cached team catalog."
  },
  "server/voice/voice-notes.ts::createVoiceNote::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes a voice note audio file."
  },
  "server/workspace-files.ts::commitWorkspaceFile::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes or renames an owner workspace document."
  },
  "server/workspace.ts::checkedRename::renameSync::0": {
    "kind": "generic"
  },
  "server/workspace.ts::checkedRename::renameWithRetry::0": {
    "kind": "generic"
  },
  "deploy/cloud-home/murage-commands::publish_backup_runs::os.replace::0": {"kind": "not-live-db", "reason": "Publishes the backup run status JSON. The restored database has a separate swap_in path."},
  "deploy/cloud-home/murage-turn-launch.py::write_refusal::os.rename::0": {"kind": "not-live-db", "reason": "Publishes the provider refusal notice JSON for this launch."},
  "server/backup-coordinator.ts::setAsideState::copyFileSync::0": {"kind": "not-live-db", "reason": "Sets aside or returns the backup coordinator state JSON, not the database archived by a run."},
  "server/backup-coordinator.ts::setAsideState::renameSync::0": {"kind": "not-live-db", "reason": "Sets aside or returns the backup coordinator state JSON, not the database archived by a run."},
  "server/backup-coordinator.ts::setAsideState::renameSync::1": {"kind": "not-live-db", "reason": "Sets aside or returns the backup coordinator state JSON, not the database archived by a run."},
  "server/backup-coordinator.ts::setAsideWait::renameSync::0": {"kind": "not-live-db", "reason": "Sets aside the unreadable backup wait status JSON."},
  "server/backup-run-child.ts::moveOff::rename::0": {"kind": "not-live-db", "reason": "Renames the generated backup archive or its partial in the backup destination folder."},
  "server/backup-run-child.ts::publish::rename::0": {"kind": "not-live-db", "reason": "Renames the generated backup archive or its partial in the backup destination folder."},
  "server/counted-fs-promises.ts::copyFile::copyFile::0": {"kind": "generic"},
  "server/counted-fs.ts::copyFileSync::copyFileSync::0": {"kind": "generic"},
  "server/counted-fs.ts::cpSync::cpSync::0": {"kind": "generic"},
  "server/drivers/claude-session-images.ts::shrinkSessionImages::copyFileSync::0": {"kind": "not-live-db", "reason": "Backs up and rewrites the engine's session JSONL after shrinking attached images."},
  "server/drivers/claude-session-images.ts::shrinkSessionImages::renameSync::0": {"kind": "not-live-db", "reason": "Backs up and rewrites the engine's session JSONL after shrinking attached images."},
  "server/drivers/murage-exec.ts::installWipeGuardShim::copyFileSync::0": {"kind": "not-live-db", "reason": "Copies the shipped wipe-guard shim or its resources into the launcher directory."},
  "server/drivers/murage-exec.ts::installWipeGuardShim::cpSync::0": {"kind": "not-live-db", "reason": "Copies the shipped wipe-guard shim or its resources into the launcher directory."},
  "server/drivers/murage-exec.ts::writeOnce::renameSync::0": {"kind": "not-live-db", "reason": "Publishes a staged executable or launcher file from its temporary sibling."},
  "server/drivers/scoped-cli-home.ts::acquireLease::linkSync::0": {"kind": "not-live-db", "reason": "Atomically publishes the scoped CLI home's lease marker."},
  "server/email/send-service.ts::decideWith::move::0": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::decideWith::move::1": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::decideWith::move::2": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::decideWith::move::3": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::decideWith::move::4": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::dispatch::move::1": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::landRefused::move::0": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::landRefused::move::1": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::landRefused::move::2": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::reconcile::move::4": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::rereadFrozen::move::0": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::rereadFrozen::move::1": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::rereadFrozen::move::2": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::rereadFrozen::move::3": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::retry::move::5": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::retry::move::6": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::threadGone::move::0": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/email/send-service.ts::tick::move::0": {"kind": "not-live-db", "reason": "Moves between email send states in SQL. It never replaces a database file."},
  "server/host/custody.ts::reapCustody::renameSync::0": {"kind": "not-live-db", "reason": "Updates the custody marker after attempting to close the orphan child."},
  "server/io-meter.ts::installCopyMeter::copyFileSync::0": {"kind": "generic"},
  "server/io-meter.ts::installCopyMeter::cpSync::0": {"kind": "generic"},
  "server/memcore/index.ts::<module>::copyFileSync::0": {"kind": "not-live-db", "reason": "Rebuilds or preserves the separate memcore index. It does not open or swap messages.db."},
  "server/memcore/index.ts::<module>::renameSync::0": {"kind": "not-live-db", "reason": "Rebuilds or preserves the separate memcore index. It does not open or swap messages.db."},
  "server/memcore/step-back.ts::refuseUnexportableStepBackNotes::copyFileSync::0": {"kind": "not-live-db", "reason": "Copies memcore.db and its journal into a private temporary directory for the preflight probe, then removes the copy without installing it."},
  "server/memory/field-replay/harness.ts::tool::renameSync::0": {"kind": "not-live-db", "reason": "Publishes a replay harness request in the fixture process directory."},
  "server/memory/index-quarantine.ts::quarantineIndexAny::rename::0": {"kind": "not-live-db", "reason": "Quarantines the disposable memory index and its sidecars away from their active paths."},
  "server/memory/index-quarantine.ts::quarantineIndexAny::rename::1": {"kind": "not-live-db", "reason": "Quarantines the disposable memory index and its sidecars away from their active paths."},
  "server/memory/open-set-aside.ts::keepEarlier::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Moves a previously set-aside file into a rescue directory outside the live database."
  },
  "server/memory/open-set-aside.ts::cloneFile::copyFileSync::0": {"kind": "not-live-db", "reason": "Makes a rescue copy in the separate rescue directory."},
  "server/memory/open-set-aside.ts::cloneFile::copyFileSync::1": {"kind": "not-live-db", "reason": "Clones the JSON rescue marker into the rescue stage to learn whether the volume clones; removed at once."},
  "server/memory/open-set-aside.ts::putBackAside::renameSync::0": {"kind": "not-live-db", "reason": "Rolls back a partial rescue copy inside the rescue directory. The active database stays in the data directory."},
  "server/memory/open-set-aside.ts::rescueCopyOnce::renameSync::0": {"kind": "not-live-db", "reason": "Replaces the staged files or journal of the separate rescue directory. The active database is only a source."},
  "server/memory/open-set-aside.ts::rescueCopyOnce::renameSync::1": {"kind": "not-live-db", "reason": "Replaces the staged files or journal of the separate rescue directory. The active database is only a source."},
  "server/memory/open-set-aside.ts::rescueCopyOnce::renameSync::2": {"kind": "not-live-db", "reason": "Replaces the staged files or journal of the separate rescue directory. The active database is only a source."},
  "server/memory/open-set-aside.ts::writeRescueMarker::renameSync::0": {"kind": "not-live-db", "reason": "Publishes the JSON rescue marker, or resets it to copying if the directory flush fails."},
  "server/memory/open-set-aside.ts::writeRescueMarker::renameSync::1": {"kind": "not-live-db", "reason": "Publishes the JSON rescue marker, or resets it to copying if the directory flush fails."},
  "server/no-limits-review.ts::registerNoLimitsReviewRoutes::move::0": {"kind": "not-live-db", "reason": "Gets the permission review plan source. No filesystem operation occurs here."},
  "server/pay-card.ts::<module>::renameSync::0": {"kind": "not-live-db", "reason": "Publishes the persisted payment guard JSON from its separate staging file."},
  "server/pay-card.ts::commit::move::0": {"kind": "not-live-db", "reason": "Moves a payment to its committed state through the JSON journal writer."},
  "server/pay-card.ts::confirm::move::0": {"kind": "not-live-db", "reason": "Moves a payment to its approved or spent state through the JSON journal writer."},
  "server/pay-card.ts::end::move::0": {"kind": "not-live-db", "reason": "Moves a payment to its terminal state through the JSON journal writer."},
  "server/pay-card.ts::persist::renameSync::0": {"kind": "not-live-db", "reason": "Publishes the payment card journal JSON atomically."},
  "server/pay-card.ts::startup::move::0": {"kind": "not-live-db", "reason": "Reconciles pending payment states in the JSON journal after restart."},
  "server/pay-card.ts::startup::move::1": {"kind": "not-live-db", "reason": "Reconciles pending payment states in the JSON journal after restart."},
  "server/remote-control.ts::save::renameSync::0": {"kind": "not-live-db", "reason": "Publishes remote control settings JSON atomically."},
  "server/restore-prep-core.ts::writeRestoreJsonAtomic::renameSync::0": {"kind": "not-live-db", "reason": "Atomically publishes the restore journal JSON. Database swap is classified separately."},
  "server/routine-runs-journal.ts::compactFile::renameWithRetry::0": {"kind": "not-live-db", "reason": "Publishes the compacted routine runs journal, a JSONL file."},
  "server/skills-taught.ts::handleTaughtSkills::renameSync::0": {"kind": "not-live-db", "reason": "Publishes a staged written skill into the bot's skills directory."},
  "server/stop-line-state.ts::forgetRecipient::renameSync::0": {"kind": "not-live-db", "reason": "Publishes the owner's updated recipient list JSON."},
  "server/store.ts::migrateRetiredSelections::move::0": {"kind": "not-live-db", "reason": "Migrates the saved model selection object to a current route in memory."},
  "server/store.ts::migrateRetiredSelections::move::1": {"kind": "not-live-db", "reason": "Migrates the saved model selection object to a current route in memory."},
  "server/store.ts::migrateRetiredSelections::move::2": {"kind": "not-live-db", "reason": "Migrates the saved model selection object to a current route in memory."},
  "server/store.ts::migrateRetiredSelections::move::3": {"kind": "not-live-db", "reason": "Migrates the saved model selection object to a current route in memory."},
  "server/store.ts::migrateRetiredSelections::move::4": {"kind": "not-live-db", "reason": "Migrates the saved model selection object to a current route in memory."},
  "server/telegram-service.ts::channelForPairing::renameSync::0": {"kind": "not-live-db", "reason": "Quarantines the invalid Telegram pairing state JSON before issuing a challenge."},
  "server/windows-private-directory.ts::persist::renameSync::0": {"kind": "not-live-db", "reason": "Publishes the private directory's ACL verification marker JSON."},
  "server/wipe-guard/guard-file.ts::arm::linkSync::0": {"kind": "not-live-db", "reason": "Places the current turn's private file in its engine process's own temporary folder."},
  "server/wipe-guard/guard-file.ts::arm::renameSync::0": {"kind": "not-live-db", "reason": "Places the current turn's private file in its engine process's own temporary folder."},
  "server/wipe-guard/shim/tests/profile_variants.py::<module>::shutil.copytree::0": {"kind": "not-live-db", "reason": "Copies a shim into a test temporary folder to run the profile matrix."},
  "server/wipe-guard/shim/tests/test_shim.py::setUp::shutil.copyfile::0": {"kind": "not-live-db", "reason": "Copies a shim or fixture executable into a test temporary folder."},
  "server/wipe-guard/shim/tests/test_shim.py::test_19_missing_libraries_fail_open::shutil.copytree::0": {"kind": "not-live-db", "reason": "Copies a shim or fixture executable into a test temporary folder."},
  "server/wipe-guard/shim/tests/test_shim.py::test_22_compact_reader_boundaries::shutil.copyfile::0": {"kind": "not-live-db", "reason": "Copies a shim or fixture executable into a test temporary folder."},
  "server/workspace-files-add.ts::addWorkspaceFile::renameSync::0": {"kind": "not-live-db", "reason": "Names an empty private upload stage by file identity before writing."},
  "server/workspace-files-add.ts::addWorkspaceFile::publishNoReplace::0": {"kind": "not-live-db", "reason": "Uploads use a hard link or an exclusive move within the checked folder. Only other callers may reserve then rename."},
  "server/workspace-files.ts::commitWorkspaceFile::publishNoReplace::0": {"kind": "not-live-db", "reason": "Publishes or restores a workspace document below the checked destination."},
  "server/workspace-files.ts::commitWorkspaceFile::renameWithRetry::0": {"kind": "not-live-db", "reason": "Publishes or restores a workspace document below the checked destination."},
  "server/workspace.ts::saveNotebookFile::checkedRename::0": {"kind": "not-live-db", "reason": "Writes or replaces the bot's Notebook Markdown within the checked workspace."},
  "server/workspace.ts::saveNotebookFile::checkedRename::1": {"kind": "not-live-db", "reason": "Writes or replaces the bot's Notebook Markdown within the checked workspace."},
  "server/counted-fs-promises.ts::copyFile::installCopyMeter::0": { "kind": "not-live-db", "reason": "Installs the filesystem copy meter. No source or destination is opened by this call." },
  "server/counted-fs-promises.ts::cp::installCopyMeter::0": { "kind": "not-live-db", "reason": "Installs the filesystem copy meter. No source or destination is opened by this call." },
  "server/counted-fs.ts::<module>::installCopyMeter::0": { "kind": "not-live-db", "reason": "Installs the filesystem copy meter. No source or destination is opened by this call." },
  "server/counted-fs.ts::copyFileSync::installCopyMeter::0": { "kind": "not-live-db", "reason": "Installs the filesystem copy meter. No source or destination is opened by this call." },
  "server/counted-fs.ts::cpSync::installCopyMeter::0": { "kind": "not-live-db", "reason": "Installs the filesystem copy meter. No source or destination is opened by this call." },
  "server/io-child-bootstrap.ts::<module>::installCopyMeter::0": { "kind": "not-live-db", "reason": "Installs the filesystem copy meter. No source or destination is opened by this call." },
  "server/io-copy-bootstrap.ts::<module>::installCopyMeter::0": { "kind": "not-live-db", "reason": "Installs the filesystem copy meter. No source or destination is opened by this call." },
  "deploy/cloud-home/murage-backup::after::shutil.copyfileobj::0": {
    "kind": "not-live-db",
    "reason": "Copies the checked home-user SQLite backup out to a new scratch file."
  },
  "deploy/cloud-home/murage-backup::move_aside::os.rename::0": {
    "kind": "not-live-db",
    "reason": "Parks an old backup stage or a failed restore work directory under the private reset folder."
  },
  "deploy/cloud-home/murage-backup::put_staged::shutil.copyfileobj::0": {
    "kind": "not-live-db",
    "reason": "Copies a verified scratch database into the backup stage by directory descriptor."
  },
  "deploy/cloud-home/murage-backup::write_manifest::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the manifest listing the staged databases inside the backup stage."
  },
  "deploy/cloud-home/murage-backup::write_stage_record::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes the inode and token of the backup stage in a separate receipt."
  },
  "deploy/cloud-home/murage-backup::write_text::os.replace::0": {
    "kind": "not-live-db",
    "reason": "Publishes a backup timestamp or JSON status record, holding no SQLite data."
  },
  "server/memory/index-quarantine.ts::writeResetAside::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Publishes the small JSON record that names a search index set aside by a reset (<index>-resetaside); moves no database."
  },
  "server/project-update-copy.ts::removeProjectUpdateCopy::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Renames the pre-1.0.26 project copy folder (backups/projects-before-1.0.26) aside just before deleting it on a Forget or a delete; nothing is installed."
  },
  "server/project-updates.ts::backupProjects::copyFileSync::0": {
    "kind": "not-live-db",
    "reason": "Copies the project update record (JSON) into the unfinished pre-1.0.26 project copy; never a database."
  },
  "server/project-updates.ts::backupProjects::renameSync::0": {
    "kind": "not-live-db",
    "reason": "Renames the finished copy folder onto backups/projects-before-1.0.26. Its projects.db is a new file of project rows that no code reads back or installs as messages.db."
  },
  "server/project-drops.ts::put::publishNoReplace::0": {
    "kind": "not-live-db",
    "reason": "Gives a file the owner dropped its own name in the owner's folder; an existing file is never replaced. Never a database."
  },
};
