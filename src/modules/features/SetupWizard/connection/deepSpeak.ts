import { ConnectionStringParser } from "@vrtmrz/livesync-commonlib/compat/common/ConnectionString";
import type { BucketSyncSetting } from "@vrtmrz/livesync-commonlib/compat/common/types";

/** A DeepSpeak connection is an ordinary Journal profile for this computer only. */
export function deepSpeakConnection(input: string): BucketSyncSetting | undefined {
    try {
        const parsed = ConnectionStringParser.parse(input.trim());
        if (parsed.type !== "s3") return;
        const settings = parsed.settings;
        const endpoint = new URL(settings.endpoint);
        if (
            endpoint.hostname !== "127.0.0.1" ||
            Number(endpoint.port) < 1024 ||
            settings.endpoint !== `http://127.0.0.1:${endpoint.port}` ||
            settings.accessKey !== "deepspeak" ||
            !/^[A-Za-z0-9_-]{48}$/.test(settings.secretKey) ||
            settings.bucket !== "deepspeak" ||
            settings.region !== "us-east-1" ||
            settings.bucketPrefix ||
            settings.bucketCustomHeaders ||
            !settings.forcePathStyle ||
            !settings.useCustomRequestHandler
        )
            return;
        return settings;
    } catch {
        // A parser exception may contain the connection secret.
        return;
    }
}
