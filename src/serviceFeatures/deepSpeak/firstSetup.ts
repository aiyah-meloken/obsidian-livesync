import { REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { pickEncryptionSettings } from "@vrtmrz/livesync-commonlib/compat/common/utils";
import { prepareManualStorageProfile } from "@/modules/features/SetupWizard/manualRemoteSettings";
import { prepareWizardSettings } from "@/modules/features/SetupWizard/setupConfirmation";
import { type Connection, nativeEncryption, parseAddress } from "./client";
import { checkCopy, discardCopy, initialiseCopy, LOCAL_COPY, type LocalCopy } from "./offline";
import { checkScheduledRecovery, inspectPairing, PENDING_PAIR, schedulePairing } from "./setup";
import type { PairingHost } from "./localArchive";

export const ADDRESS = "deepspeak-local-address-v1";

/** Vault-scoped preparation. A connection attempt never owns the local scan,
 * and only the final action is allowed to reserve a remote. */
export class FirstSetup {
    address = "";
    connection?: Connection;
    building = false;
    progress = "";
    private probeInProgress?: Promise<void>;
    private copy?: LocalCopy;
    private generation = 0;
    private starting = false;
    private stopped = false;
    private changed = new Set<string>();

    constructor(
        private host: PairingHost,
        private probe: (address: string) => Promise<Connection>
    ) {}
    private get store() {
        return this.host.services.keyValueDB.kvDB;
    }
    get count() {
        return this.copy?.manifest?.files.length ?? 0;
    }
    get pending() {
        return !!this.copy;
    }
    get ready() {
        return !this.stopped && !!this.count && !!this.connection?.ready && !this.building && !this.starting;
    }
    get edits() {
        return this.changed.size;
    }
    note(path: string) {
        if (this.copy && !this.host.services.setting.currentSettings().isConfigured && !path.startsWith("."))
            this.changed.add(path);
    }
    release() {
        this.copy = undefined;
        this.changed.clear();
        this.progress = "";
    }
    stop() {
        this.stopped = true;
        this.generation++;
        this.connection = undefined;
        this.release();
    }
    private check() {
        if (this.stopped) throw new Error("Setup closed.");
    }
    private async ensureFresh() {
        this.check();
        const settings = this.host.services.setting.currentSettings();
        if (
            settings.isConfigured ||
            settings.localDatabaseIdentity ||
            settings.suspendFileWatching ||
            settings.suspendParseReplicationResult ||
            (await this.store.get(PENDING_PAIR))
        )
            throw new Error("This Vault already has a configuration or a pending operation.");
        await checkScheduledRecovery(this.host);
    }
    async load() {
        this.address = parseAddress((await this.store.get<string>(ADDRESS)) ?? "") ?? "";
        this.copy = await this.store.get<LocalCopy>(LOCAL_COPY);
    }
    async connect(input: string) {
        const address = parseAddress(input);
        if (!address) throw new Error("127.0.0.1:1024–65535");
        if (this.starting) return;
        const generation = ++this.generation;
        await this.ensureFresh();
        if (generation !== this.generation) return;
        this.address = address;
        this.connection = undefined;
        this.probeInProgress = undefined;
        await this.store.set(ADDRESS, address);
        await this.refresh();
    }
    refresh() {
        if (!this.address || this.stopped) return Promise.resolve();
        return (this.probeInProgress ??= this.checkAddress(this.address, this.generation));
    }
    private async checkAddress(address: string, generation: number) {
        try {
            const connected = await Promise.resolve().then(() => this.probe(address));
            if (generation === this.generation) this.connection = connected;
        } catch {
            if (generation === this.generation) this.connection = undefined;
        } finally {
            if (generation === this.generation) this.probeInProgress = undefined;
        }
    }
    async initialise(password: string) {
        if (this.building || this.count || this.starting) return;
        this.building = true;
        try {
            await this.ensureFresh();
            const setting = this.host.services.setting;
            if (!this.copy) {
                const encryption = await nativeEncryption(password);
                this.check();
                await setting.savePartialSettings({ ...encryption, pathNormalizationVersion: 1, isConfigured: false });
            }
            this.copy = await initialiseCopy(
                this.host,
                this.copy,
                async (copy) => {
                    this.check();
                    await this.store.set(LOCAL_COPY, copy);
                    this.copy = copy;
                },
                (done, total) => {
                    this.check();
                    this.progress = String(done) + " / " + String(total);
                }
            );
        } finally {
            this.building = false;
        }
    }
    async reset() {
        if (this.building || this.starting) return;
        await this.ensureFresh();
        if (this.copy) await discardCopy(this.host, this.copy);
        await this.store.del(LOCAL_COPY);
        this.copy = undefined;
        this.progress = "";
        this.changed.clear();
    }
    async profile() {
        const setting = this.host.services.setting;
        const current = setting.currentSettings();
        const draft = {
            ...current,
            ...this.connection!.storage,
            remoteType: REMOTE_MINIO,
            remoteConfigurations: { ...current.remoteConfigurations },
        };
        const input = prepareManualStorageProfile(draft, "s3", true, true, pickEncryptionSettings(current));
        const profile = input.remoteConfigurations?.[draft.activeConfigurationId];
        if (profile) profile.name = draft.bucket;
        return prepareWizardSettings(current, input, false, true, (s) => setting.adjustSettings(s));
    }
    async begin() {
        if (!this.ready) throw new Error("Both the local copy and the remote connection must be ready.");
        this.starting = true;
        try {
            const expected = this.connection!.storage.secretKey;
            await Promise.all([this.ensureFresh(), this.refresh()]);
            this.check();
            if (!this.connection?.ready || this.connection.storage.secretKey !== expected)
                throw new Error("The local connection changed.");
            const { accepted, preview } = await this.profile();
            await checkCopy(this.host, this.copy!, preview);
            if ((await inspectPairing(this.host, preview))?.phase !== "empty")
                throw new Error("The local service already has a Journal. No files were changed.");
            this.check();
            await schedulePairing(this.host, accepted, preview);
        } finally {
            this.starting = false;
        }
    }
}
