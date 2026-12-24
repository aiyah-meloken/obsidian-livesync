import { ConnectionStringParser } from "@vrtmrz/livesync-commonlib/compat/common/ConnectionString";
import {
    REMOTE_MINIO,
    type ObsidianLiveSyncSettings,
    type BucketSyncSetting,
} from "@vrtmrz/livesync-commonlib/compat/common/types";

/** The same local profile is recognised on import and after LiveSync reloads its settings. */
export function isDeepSpeakStorage(settings: BucketSyncSetting): boolean {
    const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(settings.endpoint)?.[1];
    return (
        Number(port) >= 1024 &&
        Number(port) <= 65535 &&
        settings.accessKey === "deepspeak" &&
        /^[A-Za-z0-9_-]{48}$/.test(settings.secretKey) &&
        settings.bucket === "deepspeak" &&
        settings.region === "us-east-1" &&
        !settings.bucketPrefix &&
        !settings.bucketCustomHeaders &&
        settings.forcePathStyle &&
        settings.useCustomRequestHandler
    );
}

export function deepSpeakConnection(input: string): BucketSyncSetting | undefined {
    try {
        const parsed = ConnectionStringParser.parse(input.trim());
        if (parsed.type === "s3" && isDeepSpeakStorage(parsed.settings)) return parsed.settings;
    } catch {
        // A parser exception may contain the connection secret.
    }
}

export function permitsJournal(settings: ObsidianLiveSyncSettings) {
    if (settings.remoteType !== REMOTE_MINIO || !isDeepSpeakStorage(settings)) return true;
    return settings.encrypt && !!settings.passphrase?.trim() && !settings.acceptUnencryptedContent;
}
