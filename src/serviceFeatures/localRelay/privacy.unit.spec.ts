import { it, expect } from "vitest";
import { ConnectionStringParser } from "@vrtmrz/livesync-commonlib/compat/common/ConnectionString";
import { DEFAULT_SETTINGS, REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { isLocalRelayStorage, privateProfile } from "@/common/core/settings/localRelay";
import { upgradeProfiles, checkpointKey } from "./upgradeProfiles";
import { privateMilestone } from "@/common/core/replication/privateJournal";

const legacy = {
    ...DEFAULT_SETTINGS,
    remoteType: REMOTE_MINIO,
    endpoint: "http://127.0.0.1:18766",
    accessKey: "deepspeak",
    bucket: "deepspeak",
    region: "us-east-1",
    secretKey: "x".repeat(48),
    bucketPrefix: "",
    bucketCustomHeaders: "",
    useCustomRequestHandler: true,
    forcePathStyle: true,
};
it("changes only local profiles, carries the exact checkpoint over and retries a failed save", async () => {
    const current = {
        ...legacy,
        isConfigured: true,
        activeConfigurationId: "working",
        remoteConfigurations: {
            working: {
                name: "Legacy",
                id: "working",
                uri: ConnectionStringParser.serialize({ type: "s3", settings: legacy }),
                isEncrypted: false,
            },
        },
    };
    const cp = { lastLocalSeq: 710, knownIDs: new Set(["z"]), receivedFiles: new Set(["a"]) };
    const source = checkpointKey(current);
    const next = { ...legacy, ...(await privateProfile(legacy.secretKey)) };
    expect(isLocalRelayStorage(next)).toBe(true);
    expect(next.bucket).not.toBe((await privateProfile("y".repeat(48))).bucket);
    const db = new Map<string, unknown>([[source, cp]]);
    const store = {
        get: async (k: string) => db.get(k),
        set: async (k: string, v: unknown) => {
            db.set(k, v);
        },
    };
    await expect(
        upgradeProfiles(current, store, async () => {
            throw new Error("failed save");
        })
    ).rejects.toThrow("failed save");
    expect(db.get(source)).toEqual(cp);
    const save = async (p: object) => {
        Object.assign(current, p);
    };
    const advanced = { ...cp, lastLocalSeq: 711 };
    db.set(checkpointKey(next), advanced);
    await upgradeProfiles(current, store, save);
    expect(current.bucket).toBe(next.bucket);
    expect(db.get(checkpointKey(current))).toEqual(advanced);
    expect(current.remoteConfigurations.working.uri).not.toMatch(/deepspeak|us-east-1/i);
    expect(current.remoteConfigurations.working.name).not.toMatch(/deepspeak/i);
    await upgradeProfiles(current, store, async () => {
        throw new Error("already moved");
    });
});
it("redacts both nodes and preserves compatibility fields, progress and identity", async () => {
    const record = {
        platform: "macos",
        device_name: "alice",
        vault_name: "vault123",
        app_version: "version!",
        plugin_version: "deepspeak.4",
        progress: "last",
        last_connected: 123,
    };
    const value = { node_info: { a: record, b: { ...record, platform: "Windows" } }, accepted_nodes: ["a", "b"] };
    const redacted = await privateMilestone(value);
    expect(JSON.stringify(redacted)).not.toMatch(/macos|alice|vault123|windows|deepspeak|version!/i);
    expect(redacted).toMatchObject({
        node_info: { a: { progress: "last", last_connected: 123 } },
        accepted_nodes: ["a", "b"],
    });
    expect(redacted.node_info.a.platform).not.toBe(redacted.node_info.b.platform);
    expect(await privateMilestone(redacted)).toEqual(redacted);
    expect(value.node_info.a.platform).toBe("macos");
});
