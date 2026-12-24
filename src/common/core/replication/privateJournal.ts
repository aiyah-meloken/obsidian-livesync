import type { RemoteDBSettings } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { LiveSyncJournalReplicator } from "@vrtmrz/livesync-commonlib/compat/replication/journal/LiveSyncJournalReplicator";
import { isLocalRelayStorage } from "@/common/core/settings/localRelay";

// Never base a public label on an OS, a human-readable name, or a password.
// The Journal node ID already has random per-database scope.
export async function labels(id: string) {
    const value = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("0f7b/" + id));
    const h = Array.from(new Uint8Array(value), (b) => b.toString(16).padStart(2, "0")).join("");
    return {
        device_name: h.slice(0, 8),
        vault_name: h.slice(8, 16),
        platform: h.slice(16, 24),
        app_version: h.slice(24, 32),
        plugin_version: h.slice(32, 40),
    };
}

export async function privateMilestone<T>(doc: T): Promise<T> {
    if (!doc || typeof doc !== "object" || !("node_info" in doc) || !doc.node_info || typeof doc.node_info !== "object")
        return doc;
    const entries = await Promise.all(
        Object.entries(doc.node_info).map(async ([id, info]) => [id, { ...info, ...(await labels(id)) }] as const)
    );
    return { ...doc, node_info: Object.fromEntries(entries) };
}

type Check = Parameters<LiveSyncJournalReplicator["ensureBucketIsCompatible"]>;

type Storage = ReturnType<LiveSyncJournalReplicator["setupJournalSyncClient"]>["storage"];
const controls = new Map([
    ["_obsidian_livesync_journal_sync_parameters.json", "_f9b051"],
    ["_00000000-milestone.json", "_07c4e1"],
]);
const original = new Map(Array.from(controls, ([key, alias]) => [alias, key]));
const toLocal = (key: string) => controls.get(key) ?? key;
const toNative = (key: string) => original.get(key) ?? key;
const adapters = new WeakMap<Storage, Storage>();

// Translate at the storage boundary, before the SDK signs its request. Native
// filenames in the checkpoint, paging and conditional writes must be preserved.
export function privateStorage(storage: Storage): Storage {
    const adapter: Storage = {
        applyNewConfig: storage.applyNewConfig.bind(storage),
        dispose: storage.dispose?.bind(storage),
        deleteFiles: (keys) => storage.deleteFiles(keys.map(toLocal)),
        isAvailable: storage.isAvailable.bind(storage),
        getUsage: storage.getUsage.bind(storage),
        download: (key, ...args) => storage.download(toLocal(key), ...args),
        downloadWithResult: (key, ...args) => storage.downloadWithResult(toLocal(key), ...args),
        upload: (key, ...args) => storage.upload(toLocal(key), ...args),
        listFiles: async (from, limit) => (await storage.listFiles(toLocal(from), limit)).map(toNative),
    };
    const pages = storage.listFilePages?.bind(storage);
    if (pages) {
        adapter.listFilePages = async function* (from) {
            for await (const page of pages(toLocal(from))) yield page.map(toNative);
        };
    }
    const put = storage.uploadIfUnchanged?.bind(storage);
    if (put) adapter.uploadIfUnchanged = (key, ...args) => put(toLocal(key), ...args);
    adapters.set(adapter, storage);
    return adapter;
}

// Scope the public identity to this one compatibility check. The host and
// database services keep their actual Vault identity for local operations.
export class PrivateJournal extends LiveSyncJournalReplicator {
    override setupJournalSyncClient(settings: RemoteDBSettings = this.currentSettings) {
        const client = super.setupJournalSyncClient(settings);
        const raw = adapters.get(client.storage);
        if (isLocalRelayStorage(settings)) {
            if (!raw) client.storage = privateStorage(client.storage);
        } else if (raw) client.storage = raw;
        return client;
    }

    override async ensureBucketIsCompatible(...args: Check) {
        const [id, range, settings = this.currentSettings, client = this.setupJournalSyncClient(settings), record] =
            args;
        if (!isLocalRelayStorage(settings)) return super.ensureBucketIsCompatible(...args);
        const code = await labels(id);
        const services = this.env.services;
        const view = Object.create(services, {
            vault: { value: { vaultName: () => code.vault_name, getVaultName: () => code.device_name } },
            API: {
                value: {
                    getPlatform: () => code.platform,
                    getAppVersion: () => code.app_version,
                    getPluginVersion: () => code.plugin_version,
                },
            },
        }) as typeof services;
        const scope = new LiveSyncJournalReplicator({ services: view });
        return scope.ensureBucketIsCompatible(
            id,
            range,
            settings,
            {
                getCheckpointInfo: client.getCheckpointInfo.bind(client),
                hasRemoteJournals: client.hasRemoteJournals.bind(client),
                downloadJsonWithResult: client.downloadJsonWithResult.bind(client),
                uploadJson: async (key, data) => client.uploadJson(key, await privateMilestone(data)),
            },
            record
        );
    }
}
