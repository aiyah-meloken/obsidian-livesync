import { LOG_LEVEL_NOTICE } from "octagonal-wheels/common/logger";
import { encodeIdentity, readPouchIdentity } from "@vrtmrz/livesync-commonlib/compat/pouchdb/localDatabaseIdentity";
import type { NecessaryServices } from "@vrtmrz/livesync-commonlib/compat/interfaces/ServiceModule";
import { OBSIDIAN_LAYOUT_PRIORITY } from "@/serviceFeatures/obsidianLayoutPriority";
import { isDeepSpeakStorage } from "@/common/core/settings/deepSpeak";
import DeepSpeakProgress from "@/modules/features/SetupWizard/dialogs/DeepSpeakProgress.svelte";
import type {
    DeepSpeakProgressData,
    DeepSpeakProgressResult,
} from "@/modules/features/SetupWizard/dialogs/setupDialogTypes";
import { checkScheduledRecovery, profileBinding, PENDING_PAIR } from "./setup";
import type { PairingHost } from "./localArchive";
import { cancelBeforeCommit, resumePairing } from "./pairing";

type Host = PairingHost & NecessaryServices<"control", never>;
/** Keep a pending setup unconfigured until its own local archive is verified. */
export function registerDeepSpeakPairing(host: Host) {
    const { appLifecycle, setting, control, API, database, UI, keyValueDB } = host.services;
    let reservation = "";
    appLifecycle.onLayoutReady.addHandler(async () => {
        const saved = (await keyValueDB.kvDB.get<string>(PENDING_PAIR)) ?? "";
        const settings = setting.currentSettings();
        if (
            saved.startsWith("setup-") &&
            !settings.isConfigured &&
            !settings.localDatabaseIdentity &&
            !settings.suspendFileWatching &&
            !settings.suspendParseReplicationResult
        ) {
            // The wizard never finished its settings save. No backend call
            // could have been made before the first run replaces this intent.
            await keyValueDB.kvDB.del(PENDING_PAIR);
            return true;
        }
        reservation = saved.startsWith("setup-") ? saved.slice(6) : saved;
        return true;
    }, OBSIDIAN_LAYOUT_PRIORITY.readPairing);
    appLifecycle.onLayoutReady.addHandler(async () => {
        if (!reservation) return true;
        if (control.hasUnloaded()) return false;
        try {
            await checkScheduledRecovery(host);
            const settings = setting.currentSettings();
            const binding = await profileBinding(settings);
            const activating = reservation === "activate-" + binding;
            if (
                !isDeepSpeakStorage(settings) ||
                (!activating && reservation !== binding && reservation !== "cancel-" + binding)
            )
                throw new Error("The pending DeepSpeak profile changed. Reopen the original local connection.");
            if (!(await database.openDatabase()) || control.hasUnloaded()) return false;
            if (activating) {
                // Finish may have stayed open for hours. Reconcile again in
                // the generation that admits ordinary scanning and reflection.
                const state = await resumePairing(host, {
                    reconcileCompleted: true,
                    handoffOnly: true,
                    log: () => {},
                });
                if (control.hasUnloaded() || state.phase !== "active") return false;
                await checkScheduledRecovery(host);
                if ((await profileBinding(setting.currentSettings())) !== binding)
                    throw new Error("The selected profile changed during pairing.");
                const identity = await readPouchIdentity(database.localDatabase.localDatabase);
                if (!identity) throw new Error("Cannot identify the paired database.");
                await setting.savePartialSettings({
                    isConfigured: true,
                    localDatabaseIdentity: encodeIdentity(identity.name, identity.pouchId),
                    suspendParseReplicationResult: false,
                    suspendFileWatching: false,
                });
                await keyValueDB.kvDB.del(PENDING_PAIR);
                return !control.hasUnloaded();
            }
            let completed: DeepSpeakProgressResult | undefined;
            const run: DeepSpeakProgressData["run"] = async (cancel, signal, log) => {
                if (control.hasUnloaded() || (await profileBinding(setting.currentSettings())) !== binding)
                    throw new Error("The DeepSpeak profile changed. Restart the plug-in.");
                await checkScheduledRecovery(host);
                await keyValueDB.kvDB.set(PENDING_PAIR, (cancel ? "cancel-" : "") + binding);
                const s = await (cancel ? cancelBeforeCommit : resumePairing)(host, { signal, log });
                if (cancel && s.phase === "empty") return (completed = "released");
                if (!cancel && s.phase === "active") return (completed = "paired");
                return "waiting";
            };
            const choice = await UI.dialogManager.openWithExplicitCancel<
                DeepSpeakProgressResult,
                DeepSpeakProgressData
            >(DeepSpeakProgress, { run, cancelling: reservation === "cancel-" + binding });
            if (control.hasUnloaded() || !completed || choice !== completed) return false;
            await checkScheduledRecovery(host);
            if ((await profileBinding(setting.currentSettings())) !== binding)
                throw new Error("The selected profile changed during pairing.");
            if (choice === "paired") {
                await keyValueDB.kvDB.set(PENDING_PAIR, "activate-" + binding);
            } else {
                await setting.savePartialSettings({
                    isConfigured: false,
                    suspendParseReplicationResult: false,
                    suspendFileWatching: false,
                });
                await keyValueDB.kvDB.del(PENDING_PAIR);
            }
            appLifecycle.performRestart();
        } catch (error) {
            API.addLog(
                error instanceof Error ? error.message : "DeepSpeak pairing remains paused.",
                LOG_LEVEL_NOTICE,
                "deepspeak-pairing"
            );
        }
        // A wizard or an interrupted handoff must not start the normal scanner.
        return false;
    }, OBSIDIAN_LAYOUT_PRIORITY.pairing);
    return () => !!reservation || setting.currentSettings().isConfigured === true;
}
