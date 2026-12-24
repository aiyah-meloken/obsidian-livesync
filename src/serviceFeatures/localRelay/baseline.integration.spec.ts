import { fingerprint, summariseFiles } from "@/common/core/replication/localRelay/manifest";
import { verifyBaseline } from "./verifyBaseline";
import { storeInitialFile } from "./initialEntries";
import { afterEach, expect, it } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import {
    DEFAULT_SETTINGS,
    type EntryDoc,
    type FilePathWithPrefix,
    type UXFileInfo,
} from "@vrtmrz/livesync-commonlib/compat/common/types";
import { createBinaryBlob, createTextBlob } from "@vrtmrz/livesync-commonlib/compat/common/utils";
import { createLiveSyncEventHub } from "@vrtmrz/livesync-commonlib/context";
import { LiveSyncLocalDB, type LiveSyncLocalDBEnv } from "@vrtmrz/livesync-commonlib/compat/pouchdb/LiveSyncLocalDB";
import {
    ServiceDatabaseFileAccessBase,
    type ServiceDatabaseFileAccessDependencies,
} from "@vrtmrz/livesync-commonlib/compat/serviceModules/ServiceDatabaseFileAccessBase";
import { LiveSyncJournalReplicator } from "@vrtmrz/livesync-commonlib/compat/replication/journal/LiveSyncJournalReplicator";
import { JournalSyncCore } from "@vrtmrz/livesync-commonlib/compat/replication/journal/JournalSyncCore";

PouchDB.plugin(MemoryAdapter);
const dbs: PouchDB.Database<EntryDoc>[] = [];
afterEach(async () => {
    for (const db of dbs.splice(0)) await db.destroy();
});

const times = { ctime: 1710019000456, mtime: 1745600000789 };
const samples = new Map([
    ["notes.md", createTextBlob("第一行\n\nLast line\n")],
    ["long.md", createTextBlob(Array.from({ length: 1200 }, (_, i) => "Paragraph " + i + "\n\n"))],
    ["empty.md", createTextBlob("")],
    ["image.png", createBinaryBlob(new Uint8Array([0, 1, 127, 254, 255]))],
    ["another.png", createBinaryBlob(new Uint8Array([0, 1, 127, 254, 255]))],
]);
function file(name: string, body: Blob, offset = 0): UXFileInfo {
    const path = name as FilePathWithPrefix;
    return {
        name: path,
        path,
        body,
        stat: { type: "file", size: body.size, ctime: times.ctime + offset, mtime: times.mtime - offset },
    };
}

type Archive = Map<string, Uint8Array>;
const ok = () => Promise.resolve(true);
async function device(archive: Archive = new Map()) {
    const name = crypto.randomUUID();
    const db = new PouchDB<EntryDoc>(name, { adapter: "memory", auto_compaction: false, deterministic_revs: true });
    dbs.push(db);
    const events = createLiveSyncEventHub();
    const settings = {
        ...DEFAULT_SETTINGS,
        encrypt: true,
        passphrase: "isolated test",
        usePathObfuscation: false,
        handleFilenameCaseSensitive: true,
        useOnlyLocalChunk: true,
        suspendParseReplicationResult: true,
    };
    const services = {
        API: { addLog: () => {} },
        context: { events },
        events,
        setting: { currentSettings: () => settings },
        vault: { isTargetFile: ok, isFileSizeTooLarge: () => false },
        path: {
            path2id: (v: string) => Promise.resolve(v),
            id2path: (id: string) => id,
            getPath: (e: { path: string }) => e.path,
        },
        database: { createPouchDBInstance: () => db },
        databaseEvents: {
            onDatabaseInitialisation: ok,
            onDatabaseHasReady: ok,
            onCloseDatabase: ok,
            onUnloadDatabase: ok,
        },
        replicator: { onCloseActiveReplication: ok, replicationStatics: { value: {} } },
    };
    const localDatabase = new LiveSyncLocalDB(name, { services } as unknown as LiveSyncLocalDBEnv);
    Object.assign(services.database, { localDatabase });
    expect(await localDatabase.initializeDatabase()).toBe(true);
    const access = new ServiceDatabaseFileAccessBase(services as unknown as ServiceDatabaseFileAccessDependencies);
    const env = { services } as unknown as ConstructorParameters<typeof JournalSyncCore>[2];
    const replicator = new LiveSyncJournalReplicator(env);
    expect(await replicator.initializeDatabaseForReplication()).toBe(true);
    const checkpoints = new Map<string, Awaited<ReturnType<JournalSyncCore["getCheckpointInfo"]>>>();
    const reopen = () =>
        new JournalSyncCore(
            settings,
            {
                db: Promise.resolve(checkpoints),
                get: (key) => Promise.resolve(structuredClone(checkpoints.get(key))),
                set: (key, value) => {
                    checkpoints.set(key, structuredClone(value));
                    return Promise.resolve();
                },
                delete: (key) => {
                    checkpoints.delete(key);
                    return Promise.resolve();
                },
                keys: () => Promise.resolve(Array.from(checkpoints.keys())),
            },
            env,
            {
                upload: (key, data) => {
                    archive.set(key, data.slice());
                    return Promise.resolve(true);
                },
                download: (key) => Promise.resolve(archive.get(key)?.slice() ?? false),
                downloadWithResult: (key) => {
                    const value = archive.get(key);
                    return Promise.resolve(
                        value ? { status: "available", value: value.slice() } : { status: "not-found" }
                    );
                },
                listFiles: (after, limit) =>
                    Promise.resolve(
                        [...archive.keys()]
                            .sort()
                            .filter((k) => k > after)
                            .slice(0, limit)
                    ),
                deleteFiles: () => Promise.resolve(false),
                isAvailable: ok,
                getUsage: () => Promise.resolve(false as const),
                applyNewConfig: () => {},
            }
        );
    const journal = reopen();
    const revisions = async () =>
        (await db.allDocs({ include_docs: true, conflicts: true })).rows.map((row) => row.doc);
    return { db, access, archive, replicator, journal, reopen, revisions };
}

it("different native creation times give byte-identical copies different root revisions", async () => {
    const a = await device(),
        b = await device();
    for (const [name, body] of samples) {
        expect(await a.access.store(file(name, body), true)).toBe(true);
        expect(await b.access.store(file(name, body, 43210), true)).toBe(true);
    }
    expect((await a.db.get("notes.md"))._rev).not.toBe((await b.db.get("notes.md"))._rev);
});

it("bootstraps distinct nodes with the same revision ancestry and only forwards subsequent Journals", async () => {
    const a = await device(),
        b = await device();
    expect(a.replicator.nodeid).not.toBe(b.replicator.nodeid);
    await a.journal.getReplicationPBKDF2Salt(false);
    for (const [k, v] of a.archive) if (k.startsWith("_")) b.archive.set(k, v);
    for (const [name, body] of samples) {
        const copy = file(name, body, 43210);
        expect(await a.access.store(file(name, body), true)).toBe(true);
        await storeInitialFile(b.access, copy, times);
        expect(copy.stat.ctime).toBe(times.ctime + 43210);
    }
    expect((await b.db.get("notes.md"))._rev).toBe((await a.db.get("notes.md"))._rev);
    expect(await a.revisions()).toEqual(await b.revisions());
    const manifest = await summariseFiles(
        await Promise.all(
            [...samples].map(async ([name, body]) =>
                fingerprint(
                    name,
                    body.type === "text/plain" ? "plain" : "newnote",
                    new Uint8Array(await body.arrayBuffer()),
                    times
                )
            )
        )
    );
    expect(await verifyBaseline(manifest, a.db, (p) => Promise.resolve(p))).toBe(
        await verifyBaseline(manifest, b.db, (p) => Promise.resolve(p))
    );
    for (const source of [a, b]) {
        expect(await source.journal.sendLocalJournal()).toBe(true);
        const size = source.archive.size;
        expect(size).toBeGreaterThan(1);
        expect(await source.reopen().sync()).toBe(true);
        expect(source.archive.size).toBe(size);
    }
    for (const [writer, peer, text] of [
        [a, b, "A changed one line"],
        [b, a, "B edited it again"],
    ] as const) {
        const before = new Set(writer.archive.keys());
        const parent = (await writer.db.get("notes.md"))._rev;
        expect(await writer.access.store(file("notes.md", createTextBlob(text)), true)).toBe(true);
        expect(await writer.reopen().sync()).toBe(true);
        const delta = [...writer.archive].filter(([k]) => !before.has(k));
        expect(delta).toHaveLength(1);
        const [[key, data]] = delta;
        peer.archive.set(key.replace("-docs", "-r-docs"), data);
        const size = peer.archive.size;
        expect(await peer.reopen().sync()).toBe(true);
        expect(peer.archive.size).toBe(size);
        const doc = await peer.db.get("notes.md", { revs: true, conflicts: true });
        expect(doc._conflicts).toBeUndefined();
        expect(doc._revisions?.ids[1]).toBe(parent.split("-")[1]);
        expect(doc._rev).toBe((await writer.db.get("notes.md"))._rev);
    }
    for (const source of [a, b]) {
        const restored = await device(new Map(source.archive));
        expect(await restored.journal.receiveRemoteJournal()).toBe(true);
        expect(await restored.revisions()).toEqual(await source.revisions());
    }
}, 20000);
