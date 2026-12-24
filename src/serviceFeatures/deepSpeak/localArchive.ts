import { $msg } from "@/common/translation";
import { readPouchIdentity } from "@vrtmrz/livesync-commonlib/compat/pouchdb/localDatabaseIdentity";
import type { NecessaryServices } from "@vrtmrz/livesync-commonlib/compat/interfaces/ServiceModule";
import type { FilePath, ObsidianLiveSyncSettings } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { VERSIONING_DOCID } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { readContent } from "@vrtmrz/livesync-commonlib/compat/common/utils";
import { createLiveSyncEventHub } from "@vrtmrz/livesync-commonlib/context";
import { LiveSyncLocalDB, type LiveSyncLocalDBEnv } from "@vrtmrz/livesync-commonlib/compat/pouchdb/LiveSyncLocalDB";
import {
    ServiceDatabaseFileAccessBase,
    type ServiceDatabaseFileAccessDependencies,
} from "@vrtmrz/livesync-commonlib/compat/serviceModules/ServiceDatabaseFileAccessBase";
import { JournalSyncCore } from "@vrtmrz/livesync-commonlib/compat/replication/journal/JournalSyncCore";
import { type Manifest, sha256 } from "@/common/core/replication/deepSpeak/manifest";
import type { PairingState, JournalTransport } from "./journalTransport";
import { scan, readVerified, type ScanHost } from "./scan";
import { storeInitialFile, type InitialTimes } from "./initialEntries";
import { verifyBaseline } from "./verifyBaseline";

type Environment = ConstructorParameters<typeof JournalSyncCore>[2];
export type PairingHost = Environment & NecessaryServices<"path", "storageAccess" | "databaseFileAccess">;
type Checkpoints = ConstructorParameters<typeof JournalSyncCore>[1];
type Storage = ConstructorParameters<typeof JournalSyncCore>[3];
type Checkpoint = Awaited<ReturnType<JournalSyncCore["getCheckpointInfo"]>>;
type Snapshot = {
    _id: string;
    _rev?: string;
    local: string;
    peer: string;
    owner: string;
    proof: string;
    digest: string;
    manifest: Manifest;
    adopted?: boolean;
    complete?: boolean;
};
const recordId = "_local/deepspeak-pair-v1";
const utf8 = new TextEncoder();

function scratchCheckpoints(): Checkpoints {
    const data = new Map<string, Checkpoint>();
    return {
        db: Promise.resolve(data),
        get: (key) => Promise.resolve(structuredClone(data.get(key))),
        set: (key, value) => {
            data.set(key, structuredClone(value));
            return Promise.resolve();
        },
        delete: (key) => {
            data.delete(key);
            return Promise.resolve();
        },
        keys: () => Promise.resolve(Array.from(data.keys())),
    };
}

// Bind the native Journal to a restricted capability. Reads of native salt and
// metadata go through the original signed storage. It cannot emit ordinary PUTs.
function archiveStorage(storage: Storage, upload: Storage["upload"], listFiles: Storage["listFiles"]): Storage {
    return {
        upload,
        listFiles,
        download: (...args) => storage.download(...args),
        downloadWithResult: (...args) => storage.downloadWithResult(...args),
        isAvailable: () => storage.isAvailable(),
        deleteFiles: () => Promise.resolve(false),
        getUsage: () => Promise.resolve(false as const),
        applyNewConfig: () => {},
    };
}

export function scanner(host: PairingHost): ScanHost {
    return {
        storage: host.serviceModules.storageAccess,
        accepts: (path) => host.services.vault.isTargetFile(path, { skipCaseCollisionCheck: true }),
        tooLarge: (size) => host.services.vault.isFileSizeTooLarge(size),
    };
}

export class LocalArchive {
    constructor(
        private host: PairingHost,
        private wire: JournalTransport,
        private settings: ObsidianLiveSyncSettings
    ) {}
    private get db() {
        return this.host.services.database.localDatabase.localDatabase;
    }
    private get records() {
        return this.db as unknown as PouchDB.Database<Snapshot>;
    }
    private idFor = (path: string) => this.host.services.path.path2id(path as FilePath);
    async snapshot() {
        try {
            return await this.records.get(recordId);
        } catch (e) {
            if ((e as { status: number }).status !== 404) throw e;
        }
    }
    async forget(s: PairingState) {
        const old = await this.snapshot();
        if (old && old.local === s.local && !old.adopted) await this.records.remove(old);
    }
    async load(s: PairingState) {
        const stored = await this.snapshot();
        if (
            !stored ||
            stored.local !== s.local ||
            stored.peer !== s.peer ||
            stored.owner !== s.owner ||
            stored.digest !== s.digest
        )
            throw new Error("The pairing record and the local archive do not match.");
        return stored;
    }

    async build(s: PairingState, manifest: Manifest, times: InitialTimes[]) {
        const { local, peer, owner } = s;
        if (!local || !peer || !owner || s.phase !== "building") throw new Error("No session is reserved.");
        const attempt = crypto.randomUUID().replace(/-/g, "");
        const previous = await this.snapshot();
        if (previous && previous.local !== local) throw new Error("A previous pairing record exists.");
        await this.wire.put("_ds1-build-" + local, attempt);
        const services = this.host.services;
        const events = createLiveSyncEventHub();
        const ok = () => Promise.resolve(true);
        const database = { createPouchDBInstance: services.database.createPouchDBInstance.bind(services.database) };
        const isolated = {
            API: services.API,
            context: { events },
            events,
            path: services.path,
            vault: services.vault,
            database,
            setting: { currentSettings: () => this.settings },
            databaseEvents: {
                onDatabaseInitialisation: ok,
                onDatabaseHasReady: ok,
                onCloseDatabase: ok,
                onUnloadDatabase: ok,
            },
            replicator: { onCloseActiveReplication: ok, replicationStatics: { value: {} } },
        };
        const env = { services: isolated };
        // Reopen only this random, session-specific scratch Pouch after interruption.
        const create = async () => {
            const db = new LiveSyncLocalDB("ds-bootstrap-" + local, env as unknown as LiveSyncLocalDBEnv);
            Object.assign(database, { localDatabase: db });
            if (
                !(await db.initializeDatabase()) ||
                db.localDatabase.name === this.db.name ||
                (await readPouchIdentity(db.localDatabase))?.pouchId === (await readPouchIdentity(this.db))?.pouchId
            )
                throw new Error("An isolated staging database is required.");
            return db;
        };
        let scratch = await create();
        if ((await scratch.localDatabase.info()).update_seq !== 0) {
            // A previous attempt can be discarded only with its own private marker.
            const marker = await scratch.localDatabase.get<{ owner: string }>(recordId);
            if (marker.owner !== owner) throw new Error("Unknown staging database.");
            await scratch.localDatabase.destroy();
            scratch = await create();
        }
        const db = scratch.localDatabase;
        const markers = db as unknown as PouchDB.Database<{ owner: string }>;
        const marker = await markers.get(recordId).catch((e: unknown) => {
            if ((e as { status: number }).status !== 404) throw e;
        });
        if (!marker) await markers.put({ _id: recordId, owner });
        else if (marker.owner !== owner) throw new Error("Staging owner mismatch.");
        let digest: string;
        try {
            const access = new ServiceDatabaseFileAccessBase(
                isolated as unknown as ServiceDatabaseFileAccessDependencies
            );
            for (const [i, f] of manifest.files.entries()) {
                this.wire.check();
                if (i % 250 === 0)
                    this.wire.log($msg("DeepSpeak.Build", { COUNT: String(i), TOTAL: String(times.length) }));
                await storeInitialFile(access, await readVerified(this.host.serviceModules.storageAccess, f), times[i]);
            }
            const proof = await verifyBaseline(manifest, db, this.idFor);
            const hashes: string[] = [];
            const storage = archiveStorage(
                this.wire.client.storage,
                async (key, bytes) => {
                    if (!/^\d{13}-docs\.jsonl\.gz$/.test(key)) throw new Error("Unexpected seed object.");
                    const hash = await sha256(new Uint8Array(bytes));
                    await this.wire.put("_ds1-seed-" + local + "-" + attempt + "-" + hashes.length, bytes);
                    hashes.push(hash);
                    return true;
                },
                () => Promise.resolve([])
            );
            const writer = new JournalSyncCore(
                this.settings,
                scratchCheckpoints(),
                env as unknown as Environment,
                storage
            );
            if (!(await writer.sendLocalJournal()) || !hashes.length)
                throw new Error("Could not archive the initial Journal.");
            digest = await sha256(utf8.encode(hashes.join("")));
            // Persist the snapshot before seal. A lost response is recoverable on either side.
            await this.records.put({
                _id: recordId,
                ...(previous ? { _rev: previous._rev } : {}),
                owner,
                local,
                peer,
                digest,
                proof,
                manifest,
            });
        } finally {
            await scratch.localDatabase.destroy();
        }
        await this.wire.put("_ds1-seal-" + local + "-" + attempt, digest);
    }

    async adopt(s: PairingState, store: Checkpoints) {
        if (s.phase !== "active") throw new Error("Pairing is not committed.");
        let record = await this.load(s);
        if (record.complete) return;
        const fresh = !record.adopted;
        if (fresh) {
            const seeds = Array.from(
                { length: s.count },
                (_, i) => "0000000000001-s-" + String(i).padStart(8, "0") + "-docs.jsonl.gz"
            );
            const storage = archiveStorage(
                this.wire.client.storage,
                () => Promise.resolve(false),
                (from, limit = 1000) => Promise.resolve(seeds.filter((k) => k > from).slice(0, limit))
            );
            // Use the real checkpoint store with the final endpoint and bucket.
            // Only our own sealed seeds are visible here, even if A has sent edits.
            const settings = { ...this.settings, suspendParseReplicationResult: true };
            const env = {
                services: {
                    ...this.host.services,
                    database: this.host.services.database,
                    replicator: this.host.services.replicator,
                    context: this.host.services.context,
                    setting: { currentSettings: () => settings },
                },
            } as unknown as Environment;
            const receiver = new JournalSyncCore(settings, store, env, storage);
            await receiver.ensureCheckpointCachesAreFresh();
            if (
                !(await receiver.receiveRemoteJournal()) ||
                (await verifyBaseline(record.manifest, this.db, this.idFor)) !== record.proof
            )
                throw new Error("The local Journal could not restore the verified baseline.");
            const cp = await receiver.getCheckpointInfo();
            if (!seeds.every((key) => cp.receivedFiles.has(key))) throw new Error("Incomplete local Journal receipt.");
            // Native deduplication should leave zero outgoing records. Even on
            // failure the restricted storage cannot send an initial content pack.
            if (!(await receiver.sendLocalJournal()))
                throw new Error("The initial Journal still has unrecognised changes.");
            await this.records.put({ ...record, adopted: true });
            record = await this.load(s);
        }
        await this.captureLocalChanges(fresh ? record.manifest.root : undefined);
        await this.records.put({ ...record, complete: true, manifest: { ...record.manifest, files: [] } });
    }

    private async captureLocalChanges(verifiedRoot?: string) {
        const files = scanner(this.host);
        const access = this.host.serviceModules.databaseFileAccess;
        const current = await scan(files);
        if (current.root === verifiedRoot) return;
        const byId = new Map<string, (typeof current.files)[number]>();
        for (const f of current.files) byId.set(await this.idFor(f.path), f);
        // A range-free LevelDB allDocs() can omit keys starting with non-Latin
        // characters. Changes covers the full key space without loading all chunks.
        const docs = await this.db.changes({ since: 0, return_docs: true });
        if (docs.results.filter((row) => !row.deleted).length !== (await this.db.info()).doc_count)
            throw new Error("The database changed during pairing. Resume to retry.");
        let deleted = 0;
        for (const row of docs.results) {
            if (row.deleted || row.id.startsWith("h:") || row.id === VERSIONING_DOCID) continue;
            const doc = await this.db.get(row.id, { conflicts: true });
            if ((doc.type !== "plain" && doc.type !== "newnote") || doc._conflicts?.length)
                throw new Error("Unexpected history while capturing local changes.");
            const f = byId.get(row.id);
            if (doc.deleted) continue;
            const path = doc.path as FilePath;
            if (!f) {
                if (
                    (await this.host.serviceModules.storageAccess.isExistsIncludeHidden(path)) ||
                    !(await access.deleteIfCurrent(path, doc._rev))
                )
                    throw new Error("Cannot confirm a local deletion during pairing: " + path);
                deleted++;
                continue;
            }
            if (path !== f.path) throw new Error("Ambiguous rename during pairing: " + path);
            const stored = await access.readEntry(path, undefined, false, true, true);
            if (!stored) throw new Error("Missing local content during pairing: " + path);
            const content = readContent(stored);
            const data = typeof content === "string" ? utf8.encode(content) : new Uint8Array(content);
            if ((await sha256(data)) === f.digest) byId.delete(row.id);
        }
        for (const f of byId.values()) {
            if (!(await access.store(await readVerified(files.storage, f), true, true)))
                throw new Error("Could not retain a change made during pairing: " + f.path);
        }
        if ((await scan(files)).root !== current.root)
            throw new Error("Files are still changing. Resume pairing when editing has stopped.");
        this.wire.log(
            "Recorded " +
                byId.size +
                " changed or added files and " +
                deleted +
                " deletions before receiving remote edits."
        );
    }
}
