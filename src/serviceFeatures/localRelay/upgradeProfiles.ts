import { ConnectionStringParser } from "@vrtmrz/livesync-commonlib/compat/common/ConnectionString";
import type { ObsidianLiveSyncSettings, BucketSyncSetting } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { localRelayConnection, legacyProfile, privateProfile } from "@/common/core/settings/localRelay";

// JournalSyncCore 0.11.0 uses this exact key. Copy before publishing the new
// profile. A failed settings write leaves the source usable on the next launch.
export function checkpointKey(s: BucketSyncSetting) {
    return "bucketsync-checkpoint-" + btoa(encodeURI([s.endpoint, s.bucket + s.bucketPrefix, s.region].join()));
}

type Checkpoints = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<unknown> };
export async function upgradeProfiles(
    current: ObsidianLiveSyncSettings,
    store: Checkpoints,
    save: (patch: Partial<ObsidianLiveSyncSettings>) => Promise<unknown>
) {
    const remoteConfigurations = { ...current.remoteConfigurations };
    const change: Partial<ObsidianLiveSyncSettings> = {};
    const copy = async (before: BucketSyncSetting) => {
        const next = await privateProfile(before.secretKey);
        const from = await store.get(checkpointKey(before));
        if (from != null) {
            const target = checkpointKey({ ...before, ...next });
            // A previous launch may already have advanced this checkpoint.
            if ((await store.get(target)) == null) await store.set(target, from);
            if ((await store.get(target)) == null) throw new Error("Could not verify the local checkpoint.");
        }
        return next;
    };
    for (const [id, profile] of Object.entries(remoteConfigurations)) {
        const before = localRelayConnection(profile.uri);
        if (!before || !legacyProfile(before)) continue;
        const fields = await copy(before);
        remoteConfigurations[id] = {
            ...profile,
            name: fields.bucket,
            uri: ConnectionStringParser.serialize({ type: "s3", settings: { ...before, ...fields } }),
        };
        change.remoteConfigurations = remoteConfigurations;
    }
    if (current.remoteType === REMOTE_MINIO && legacyProfile(current)) {
        if (current.activeConfigurationId && !change.remoteConfigurations?.[current.activeConfigurationId])
            throw new Error("The selected profile could not be converted.");
        Object.assign(change, await copy(current));
    }
    if (Object.keys(change).length) await save(change);
}
