import { ConnectionStringParser } from "@vrtmrz/livesync-commonlib/compat/common/ConnectionString";
import {
    REMOTE_MINIO,
    type ObsidianLiveSyncSettings,
    type BucketSyncSetting,
} from "@vrtmrz/livesync-commonlib/compat/common/types";

// Kept for pre-upgrade profile recognition and checkpoint migration only.
const priorAccount = "deepspeak";

/** The same local profile is recognised on import and after LiveSync reloads its settings. */
export function isLocalRelayStorage(settings: BucketSyncSetting): boolean {
    const port = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(settings.endpoint)?.[1];
    return (
        Number(port) >= 1024 &&
        Number(port) <= 65535 &&
        ((settings.accessKey === priorAccount && settings.bucket === priorAccount && settings.region === "us-east-1") ||
            (settings.accessKey === "f63efc" &&
                /^e[a-f0-9]{8}$/.test(settings.bucket) &&
                /^c[a-f0-9]{8}$/.test(settings.region))) &&
        /^[A-Za-z0-9_-]{48}$/.test(settings.secretKey) &&
        !settings.bucketPrefix &&
        !settings.bucketCustomHeaders &&
        settings.forcePathStyle &&
        settings.useCustomRequestHandler
    );
}

export function localRelayConnection(input: string): BucketSyncSetting | undefined {
    try {
        const parsed = ConnectionStringParser.parse(input.trim());
        if (parsed.type === "s3" && isLocalRelayStorage(parsed.settings)) return parsed.settings;
    } catch {
        // A parser exception may contain the connection secret.
    }
}

export function permitsJournal(settings: ObsidianLiveSyncSettings) {
    if (settings.remoteType !== REMOTE_MINIO || !isLocalRelayStorage(settings)) return true;
    return settings.encrypt && !!settings.passphrase?.trim() && !settings.acceptUnencryptedContent;
}

export function legacyProfile(settings: BucketSyncSetting) {
    return isLocalRelayStorage(settings) && settings.accessKey === priorAccount;
}

// A high-entropy, installation-specific local credential is already shared with
// the adapter. These identifiers reveal neither a user-chosen name nor an OS.
export async function privateProfile(secret: string) {
    const seed = new TextEncoder().encode("3b79/" + secret);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", seed));
    const token = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
    return { accessKey: "f63efc", bucket: "e" + token.slice(0, 8), region: "c" + token.slice(8, 16) };
}

export function localProfile(s?: ObsidianLiveSyncSettings) {
    return s?.remoteType === REMOTE_MINIO && isLocalRelayStorage(s);
}
export function randomLabel() {
    return Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("");
}
