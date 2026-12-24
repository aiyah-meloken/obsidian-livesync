import { LOG_LEVEL_NOTICE } from "octagonal-wheels/common/logger";
import { encodeIdentity, readPouchIdentity } from "@vrtmrz/livesync-commonlib/compat/pouchdb/localDatabaseIdentity";
import type { NecessaryServices } from "@vrtmrz/livesync-commonlib/compat/interfaces/ServiceModule";
import { OBSIDIAN_LAYOUT_PRIORITY } from "@/serviceFeatures/obsidianLayoutPriority";
import { isLocalRelayStorage, permitsJournal } from "@/common/core/settings/localRelay";
import LocalRelayProgress from "@/modules/features/SetupWizard/dialogs/LocalRelayProgress.svelte";
import type {
    LocalRelayProgressData,
    LocalRelayProgressResult,
} from "@/modules/features/SetupWizard/dialogs/setupDialogTypes";
import { checkScheduledRecovery, profileBinding, PENDING_PAIR } from "./setup";
import type { PairingHost } from "./localArchive";
import { cancelBeforeCommit, resumePairing } from "./pairing";
import { checkCopy, discardCopy, LOCAL_COPY, type LocalCopy } from "./offline";

import { ADDRESS } from "./firstSetup";
import type { FirstRun } from "./enable";
import { $msg } from "@/common/translation";
type Host = PairingHost & NecessaryServices<"control", never>;

// These keys are scoped to the current Vault. Persist first so an interrupted
// upgrade cannot lose an offline copy or a pending reservation.
export async function upgradeLocalKeys(store: Host["services"]["keyValueDB"]["kvDB"]) {
    for (const [oldKey, key] of [
        ["deepspeak-local-address-v1", ADDRESS],
        ["deepspeak-local-copy-v1", LOCAL_COPY],
        ["deepspeak-pairing-v1", PENDING_PAIR],
    ] as const) {
        const value = await store.get(oldKey);
        if (value == null) continue;
        const current = await store.get(key);
        if (current == null) await store.set(key, value);
        else if (JSON.stringify(current) !== JSON.stringify(value)) throw new Error("Conflicting local setup records.");
        await store.del(oldKey);
    }
}

/** Keep the configured-only services idle while the user connects and prepares the Vault. */
export function registerLocalRelayPairing(host: Host, firstRun?: FirstRun) {
    const { appLifecycle, setting, keyValueDB, control, API } = host.services;
    let reservation = "";
    const readIntent = async () => {
        const saved = (await keyValueDB.kvDB.get<string>(PENDING_PAIR)) ?? "";
        const current = setting.currentSettings();
        if (
            saved.startsWith("setup-") &&
            !current.isConfigured &&
            !current.localDatabaseIdentity &&
            !current.suspendFileWatching &&
            !current.suspendParseReplicationResult
        ) {
            // The settings write never completed. No pairing record was sent.
            await keyValueDB.kvDB.del(PENDING_PAIR);
            return "";
        }
        return saved.startsWith("setup-") ? saved.slice(6) : saved;
    };
    appLifecycle.onLayoutReady.addHandler(async () => {
        await upgradeLocalKeys(keyValueDB.kvDB);
        reservation = await readIntent();
        if (!reservation && !setting.currentSettings().isConfigured && firstRun) {
            if (!(await firstRun.wait(false)) || control.hasUnloaded()) return false;
            reservation = await readIntent();
            if (!reservation) return false;
        }
        return true;
    }, OBSIDIAN_LAYOUT_PRIORITY.readPairing);

    appLifecycle.onLayoutReady.addHandler(async () => {
        while (reservation && !control.hasUnloaded()) {
            let retry = true;
            try {
                const result = await runPairing(host, reservation);
                if (result === "enabled") {
                    firstRun?.activate();
                    return !control.hasUnloaded();
                }
                retry = result !== "released";
            } catch (error) {
                API.addLog(
                    error instanceof Error ? error.message : $msg("LocalRelay.Paused"),
                    LOG_LEVEL_NOTICE,
                    "797705"
                );
            }
            // Closing a dialogue pauses the current attempt. Reopening 2ecf8f
            // resumes the same startup rather than running the layout handlers twice.
            if (!firstRun || control.hasUnloaded() || !(await firstRun.wait(retry))) return false;
            reservation = await readIntent();
            if (!reservation) return false;
        }
        return !control.hasUnloaded();
    }, OBSIDIAN_LAYOUT_PRIORITY.pairing);
    return () => !!reservation || setting.currentSettings().isConfigured === true;
}

async function runPairing(host: Host, reservation: string) {
    const { setting, control, database, UI, keyValueDB } = host.services;
    await checkScheduledRecovery(host);
    const settings = setting.currentSettings();
    const binding = await profileBinding(settings);
    const activating = reservation === "activate-" + binding;
    if (
        !isLocalRelayStorage(settings) ||
        !permitsJournal(settings) ||
        (!activating && reservation !== binding && reservation !== "cancel-" + binding)
    )
        throw new Error("The pending 2ecf8f profile changed. Reopen the original local connection.");
    const savedCopy = await keyValueDB.kvDB.get<LocalCopy>(LOCAL_COPY);
    const localCopy = savedCopy?.manifest?.files?.length && savedCopy.proof ? savedCopy : undefined;
    if (savedCopy && !activating && reservation === binding) {
        if (!localCopy) throw new Error("The original local copy is incomplete. Pairing is paused.");
        await checkCopy(host, localCopy);
    }
    if (
        control.hasUnloaded() ||
        (!database.isDatabaseReady() && !(await database.openDatabase())) ||
        control.hasUnloaded()
    )
        return "paused";
    const check = async () => {
        if (control.hasUnloaded() || (await profileBinding(setting.currentSettings())) !== binding)
            throw new Error("The 2ecf8f profile changed.");
        await checkScheduledRecovery(host);
    };
    if (!activating) {
        let completed: LocalRelayProgressResult | undefined;
        const run: LocalRelayProgressData["run"] = async (cancel, signal, log) => {
            await check();
            await keyValueDB.kvDB.set(PENDING_PAIR, (cancel ? "cancel-" : "") + binding);
            const s = await (cancel ? cancelBeforeCommit : resumePairing)(host, { signal, log, localCopy });
            if (cancel && s.phase === "empty") return (completed = "released");
            if (!cancel && s.phase === "active") return (completed = "paired");
            return "waiting";
        };
        const choice = await UI.dialogManager.openWithExplicitCancel<LocalRelayProgressResult, LocalRelayProgressData>(
            LocalRelayProgress,
            { run, cancelling: reservation === "cancel-" + binding }
        );
        if (control.hasUnloaded() || !completed || choice !== completed) return "paused";
        await check();
        if (choice === "released") {
            await database.closeDatabase();
            await setting.savePartialSettings({
                isConfigured: false,
                suspendParseReplicationResult: false,
                suspendFileWatching: false,
            });
            await keyValueDB.kvDB.del(PENDING_PAIR);
            return "released";
        }
        await keyValueDB.kvDB.set(PENDING_PAIR, "activate-" + binding);
    }
    // A crash after commitment re-enters here. Check the current files once
    // more, without rebuilding the baseline or opening the database twice.
    const state = await resumePairing(host, { reconcileCompleted: true, handoffOnly: true, log: () => {} });
    if (control.hasUnloaded() || state.phase !== "active") return "paused";
    await check();
    const identity = await readPouchIdentity(database.localDatabase.localDatabase);
    if (!identity || control.hasUnloaded()) throw new Error("Cannot identify the paired database.");
    await setting.savePartialSettings({
        isConfigured: true,
        periodicReplication: true,
        syncOnSave: true,
        liveSync: false,
        localDatabaseIdentity: encodeIdentity(identity.name, identity.pouchId),
        suspendParseReplicationResult: false,
        suspendFileWatching: false,
    });
    await keyValueDB.kvDB.del(PENDING_PAIR);
    if (localCopy) {
        try {
            await discardCopy(host, localCopy);
            await keyValueDB.kvDB.del(LOCAL_COPY);
        } catch {
            host.services.API.addLog(
                "The initial local copy was retained after activation.",
                LOG_LEVEL_NOTICE,
                "797705"
            );
        }
    }
    return "enabled";
}
