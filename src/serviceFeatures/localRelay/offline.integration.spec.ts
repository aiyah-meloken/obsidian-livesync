import { expect, it, vi } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import { type EntryDoc, type FilePath } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { PathService } from "@vrtmrz/livesync-commonlib/compat/services/base/PathService";
import { createNewVaultSettings } from "@/common/core/settings/newVaultSettings";
import { nativeEncryption } from "./client";
import type { PairingHost } from "./localArchive";
import { initialiseCopy, openCopy, discardCopy, prepareSeed, type LocalCopy } from "./offline";
import { verifyBaseline } from "./verifyBaseline";
import { FirstSetup } from "./firstSetup";
import type { Connection } from "./client";

PouchDB.plugin(MemoryAdapter);

export async function localDevice() {
    const files = new Map([
        ["note.md", "原文"],
        ["示例.md", "second\n"],
        [".obsidian/config", "ignore"],
    ]);
    const settings = { ...createNewVaultSettings(), ...(await nativeEncryption("shared test password")) };
    const setting = { currentSettings: () => settings };
    class TestPath extends PathService {
        protected override normalizePath(value: string) {
            return value;
        }
        override markChangesAreSame() {
            return undefined;
        }
        override unmarkChanges() {}
        override compareFileFreshness(): never {
            throw new Error("Unexpected live comparison");
        }
        override isMarkedAsSameChanges() {
            return undefined;
        }
    }
    const path = new TestPath({} as never, { settingService: setting } as never);
    const services = {
        API: { addLog: () => {} },
        setting,
        path,
        database: { createPouchDBInstance: (name: string) => new PouchDB<EntryDoc>(name, { adapter: "memory" }) },
        vault: {
            vaultName: () => "test",
            isValidPath: () => true,
            isFileSizeTooLarge: () => false,
            isTargetFile: () => {
                throw new Error("The ordinary database has not opened");
            },
        },
    };
    const storageAccess = {
        getFiles: () =>
            Promise.resolve(
                Array.from(files, ([path, content]) => ({
                    path,
                    stat: { type: "file", size: new TextEncoder().encode(content).byteLength, ctime: 11, mtime: 22 },
                }))
            ),
        readHiddenFileBinary: (path: string) => Promise.resolve(new TextEncoder().encode(files.get(path)).buffer),
    };
    const host = { services, serviceModules: { storageAccess } } as unknown as PairingHost;
    return { files, settings, host, path };
}

it("prepares a native database without any address or network, then reopens the immutable original after offline changes", async () => {
    const { host, path, files, settings } = await localDevice();
    let saved: LocalCopy | undefined;
    const result = await initialiseCopy(
        host,
        undefined,
        (copy) => {
            saved = structuredClone(copy);
            return Promise.resolve();
        },
        () => {}
    );
    expect(result.manifest?.files).toHaveLength(2);
    expect(saved?.proof).toBeTruthy();
    files.set("note.md", "edited while disconnected");
    files.delete("示例.md");
    files.set("added.md", "new");
    const reopened = await openCopy(host, saved!);
    try {
        const id = await path.path2id("note.md" as FilePath);
        expect(id).not.toBe("note.md");
        const stored = await reopened.scratch.localDatabase.get(id);
        expect(stored._rev).toMatch(/^1-/);
        expect(await (await reopened.read(result.manifest!.files[0])).body.text()).toBe("原文");
        expect(await (await reopened.read(result.manifest!.files[1])).body.text()).toBe("second\n");
    } finally {
        await reopened.scratch.close();
    }
    const k = settings.idDerivationKey;
    settings.idDerivationKey = "1".repeat(64);
    await expect(openCopy(host, saved!)).rejects.toThrow();
    settings.idDerivationKey = k;
    await expect(openCopy(host, { ...saved!, owner: "e".repeat(64) })).rejects.toThrow();
    await discardCopy(host, saved!);
    expect(files.get("note.md")).toBe("edited while disconnected");
});
it("recovers an interrupted build and refuses an empty or ambiguously named Vault", async () => {
    const { host, files } = await localDevice();
    let saved: LocalCopy | undefined;
    const save = (c: LocalCopy) => {
        saved = structuredClone(c);
        return Promise.resolve();
    };
    files.set("NOTE.md", "collision");
    await expect(initialiseCopy(host, undefined, save, () => {})).rejects.toThrow(/collision/i);
    expect(saved?.manifest).toBeUndefined();
    files.clear();
    await expect(initialiseCopy(host, saved, save, () => {})).rejects.toThrow(/empty/i);
    files.set("recovered.md", "ok");
    const complete = await initialiseCopy(host, saved, save, () => {});
    expect(complete.manifest?.files.map((f) => f.path)).toEqual(["recovered.md"]);
    await discardCopy(host, complete);
});

it("reuses the original revisions or changes only the initial timestamps, without rereading the Vault", async () => {
    const { host, files, path } = await localDevice();
    const copy = await initialiseCopy(
        host,
        undefined,
        () => Promise.resolve(),
        () => {}
    );
    const manifest = copy.manifest!;
    files.clear();
    const local = "a".repeat(32),
        owner = "c".repeat(64);
    const first = await prepareSeed(host, local, owner, manifest, manifest.files, () => {}, copy);
    expect(await verifyBaseline(manifest, first.scratch.localDatabase, (p) => path.path2id(p as FilePath))).toBe(
        copy.proof
    );
    expect(first.scratch.localDatabase.name).toContain(copy.id);
    await first.release();
    const live = new PouchDB<EntryDoc>(crypto.randomUUID(), { adapter: "memory" });
    Object.assign(host.services.database, { localDatabase: { localDatabase: live } });
    Object.assign(host.services.vault, { isTargetFile: () => Promise.resolve(true) });
    const adjusted = await prepareSeed(
        host,
        local,
        owner,
        manifest,
        manifest.files.map(() => ({ ctime: 110, mtime: 220 })),
        () => {},
        copy
    );
    expect(await verifyBaseline(manifest, adjusted.scratch.localDatabase, (p) => path.path2id(p as FilePath))).not.toBe(
        copy.proof
    );
    expect(await adjusted.scratch.localDatabase.get(await path.path2id("note.md" as FilePath))).toMatchObject({
        ctime: 110,
        mtime: 220,
    });
    await adjusted.release();
    expect((await live.info()).doc_count).toBe(0);
    await live.destroy();
    await discardCopy(host, copy);
});

async function session() {
    const device = await localDevice();
    Object.assign(device.settings, createNewVaultSettings(), { isConfigured: false });
    const records = new Map<string, unknown>();
    Object.assign(device.host.services, {
        control: { hasUnloaded: () => false },
        keyValueDB: {
            kvDB: {
                get: (key: string) => Promise.resolve(structuredClone(records.get(key))),
                set: (key: string, value: unknown) => Promise.resolve(records.set(key, structuredClone(value))),
                del: (key: string) => Promise.resolve(records.delete(key)),
            },
        },
    });
    Object.assign(device.host.services.setting, {
        savePartialSettings: (values: object) => {
            Object.assign(device.settings, values);
            return Promise.resolve();
        },
        adjustSettings: (s: object) => Promise.resolve(s),
    });
    Object.assign(device.host.serviceModules.storageAccess, {
        normalisePath: (s: string) => s,
        isExists: () => Promise.resolve(false),
    });
    const connected: Connection = {
        role: "B",
        relay: false,
        ready: false,
        storage: {
            accessKey: "deepspeak",
            secretKey: "t".repeat(48),
            bucket: "deepspeak",
            region: "us-east-1",
            bucketPrefix: "",
            bucketCustomHeaders: "",
            useCustomRequestHandler: true,
            forcePathStyle: true,
            endpoint: "http://127.0.0.1:18766",
        },
    };
    let online = false;
    const create = () =>
        new FirstSetup(device.host, () => {
            if (!online) throw new Error("offline");
            return Promise.resolve(structuredClone(connected));
        });
    return {
        ...device,
        create,
        records,
        connected,
        start: () => {
            online = true;
        },
    };
}

it("keeps local preparation available when the local service is stopped and restores both settings after restart", async () => {
    const s = await session();
    const first = s.create();
    await first.load();
    await first.connect("127.0.0.1:18766");
    expect(first.connection).toBeUndefined();
    await first.initialise("user password");
    expect(first.count).toBe(2);
    expect(first.ready).toBe(false);
    expect(JSON.stringify([...s.records])).not.toContain("user password");
    const second = s.create();
    s.start();
    await second.load();
    expect(second.address).toBe("127.0.0.1:18766");
    expect(second.count).toBe(2);
    await second.refresh();
    expect(second.connection?.role).toBe("B");
    expect(second.ready).toBe(false);
    await expect(second.begin()).rejects.toThrow();
    await second.reset();
    expect(s.files.size).toBe(3);
    expect(second.count).toBe(0);
});

it("can reach the relay and peer before starting the local build, and only then admit a paired, encrypted profile", async () => {
    const s = await session(),
        panel = s.create();
    await panel.load();
    s.start();
    s.connected.relay = true;
    await panel.connect("127.0.0.1:18766");
    expect(panel.connection?.relay).toBe(true);
    expect(panel.connection?.ready).toBe(false);
    s.connected.ready = true;
    await panel.refresh();
    expect(panel.ready).toBe(false);
    await panel.initialise("test");
    expect(panel.ready).toBe(true);
    const { preview } = await panel.profile();
    expect(preview).toMatchObject({
        encrypt: true,
        passphrase: "test",
        endpoint: "http://127.0.0.1:18766",
        remoteType: "MINIO",
        usePathObfuscation: true,
        encryptInternalMetadata: true,
        acceptUnencryptedContent: false,
    });
    expect(preview.activeConfigurationId).toBeTruthy();
    expect(preview.idDerivationKey).toBe(s.settings.idDerivationKey);
    s.connected.ready = false;
    await panel.refresh();
    expect(panel.ready).toBe(false);
    expect(panel.count).toBe(2);
    await panel.reset();
});

it("never reinitialises a working Vault", async () => {
    const s = await session(),
        panel = s.create();
    s.settings.isConfigured = true;
    await expect(panel.initialise("forbidden")).rejects.toThrow();
    expect(s.records.size).toBe(0);
    expect(s.settings.passphrase).not.toBe("forbidden");
});

it("keeps the selected endpoint when another probe completes late and does not interrupt readiness during polling", async () => {
    const s = await session();
    const replies: ((value: Connection) => void)[] = [];
    const panel = new FirstSetup(s.host, () => new Promise((resolve) => replies.push(resolve)));
    const older = panel.connect("127.0.0.1:18765");
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    await panel.initialise("standalone");
    const newer = panel.connect("127.0.0.1:18766");
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    const online = { ...s.connected, relay: true, ready: true };
    replies[1](online);
    await newer;
    replies[0](s.connected);
    await older;
    expect(panel.connection).toBe(online);
    const next = panel.refresh();
    expect(panel.ready).toBe(true);
    const start = panel.begin();
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    replies[2](s.connected);
    await next;
    await expect(start).rejects.toThrow(/connection/i);
    expect(panel.ready).toBe(false);
    await panel.reset();
});

it("rejects changed filters before contacting storage or reserving a new session", async () => {
    const s = await session(),
        panel = s.create();
    await panel.initialise("private");
    s.start();
    s.connected.relay = s.connected.ready = true;
    await panel.connect("127.0.0.1:18766");
    const limit = s.settings.syncMaxSizeInMB;
    s.settings.syncMaxSizeInMB = limit + 1;
    await expect(panel.begin()).rejects.toThrow(/local settings changed/);
    s.settings.syncMaxSizeInMB = limit;
    await panel.reset();
});
