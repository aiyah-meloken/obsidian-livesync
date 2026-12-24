import { MinioStorageAdapter } from "@vrtmrz/livesync-commonlib/compat/replication/journal/objectstore/MinioStorageAdapter";
import {
    FlagFilesHumanReadable,
    FlagFilesOriginal,
} from "@vrtmrz/livesync-commonlib/compat/common/models/redflag.const";
import type { ObsidianLiveSyncSettings } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/models/setting.const";
import { isDeepSpeakStorage } from "@/common/core/settings/deepSpeak";
import { commitment } from "@/common/core/replication/deepSpeak/manifest";
import type { PairingHost } from "./localArchive";
import { checkedState } from "./journalTransport";
import { scopeKey } from "./scan";

export const PENDING_PAIR = "deepspeak-pairing-v1";

/** The state probe is read-only. In particular B cannot initialise a new security seed. */
export async function inspectPairing(host: PairingHost, settings: ObsidianLiveSyncSettings) {
    if (settings.remoteType !== REMOTE_MINIO || !isDeepSpeakStorage(settings)) return;
    const storage = new MinioStorageAdapter(settings, host);
    try {
        const result = await storage.downloadWithResult("_ds1-state", true);
        if (result.status === "not-found") return;
        if (result.status !== "available") throw new Error("Cannot check the local DeepSpeak service.");
        return checkedState(JSON.parse(new TextDecoder().decode(result.value)));
    } finally {
        storage.dispose();
    }
}

export async function checkScheduledRecovery(host: PairingHost) {
    const storage = host.serviceModules.storageAccess;
    for (const path of [...Object.values(FlagFilesOriginal), ...Object.values(FlagFilesHumanReadable)]) {
        if (await storage.isExists(storage.normalisePath(path)))
            throw new Error("A recovery or suspension flag is present. Pairing is paused.");
    }
}

export function profileBinding(s: ObsidianLiveSyncSettings) {
    return commitment([s.activeConfigurationId, s.endpoint, s.bucket, s.region, s.secretKey]);
}

export async function schedulePairing(
    host: PairingHost,
    accepted: Partial<ObsidianLiveSyncSettings>,
    preview: ObsidianLiveSyncSettings
) {
    const { setting, appLifecycle, keyValueDB } = host.services;
    const current = setting.currentSettings();
    if (
        current.isConfigured ||
        current.localDatabaseIdentity ||
        current.suspendFileWatching ||
        current.suspendParseReplicationResult ||
        !isDeepSpeakStorage(preview) ||
        !preview.activeConfigurationId ||
        !preview.encrypt ||
        !preview.passphrase ||
        (await keyValueDB.kvDB.get(PENDING_PAIR))
    )
        throw new Error("Use a new, unsuspended Vault and an encrypted DeepSpeak connection.");
    await scopeKey(preview);
    await checkScheduledRecovery(host);
    // Commit the intent to the device's Vault-specific IndexedDB before
    // suspending the scanner. Web Storage can lose recent writes on exit.
    // "setup-" distinguishes a crash before save from an in-progress pair.
    await keyValueDB.kvDB.set(PENDING_PAIR, "setup-" + (await profileBinding(preview)));
    try {
        await setting.saveAcceptedSetupSettings({
            ...accepted,
            isConfigured: false,
            suspendFileWatching: true,
            suspendParseReplicationResult: true,
        });
    } catch (e) {
        await keyValueDB.kvDB.del(PENDING_PAIR);
        throw e;
    }
    appLifecycle.performRestart();
}
