import { expect, it, vi } from "vitest";
import { LocalArchive } from "./localArchive";
import { createNewVaultSettings } from "@/common/core/settings/newVaultSettings";
import type { PairingState } from "./journalTransport";

const staging = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@vrtmrz/livesync-commonlib/compat/pouchdb/LiveSyncLocalDB", () => ({
    LiveSyncLocalDB: class {
        localDatabase: unknown;
        constructor(name: string) {
            this.localDatabase = staging.open(name);
        }
        initializeDatabase() {
            return Promise.resolve(true);
        }
    },
}));

const session = {
    local: "a".repeat(32),
    owner: "b".repeat(64),
    peer: "c".repeat(32),
    digest: "d".repeat(64),
    builder: "e".repeat(32),
};
const active = { ...session, phase: "active" } as PairingState;
const aborted = { ...session, phase: "aborted" } as PairingState;
function fixture(count: number, files: string[], complete = false) {
    const docs = Array.from({ length: count }, (_, i) => ({ id: i + ".md" }));
    const record = { ...session, adopted: count > 0, complete, manifest: { files: [], root: "old" } };
    const db = {
        name: "live",
        id: async () => "live-id",
        get: async (id: string) => (id.startsWith("_local/") ? record : { path: id, type: "plain", _rev: "1-test" }),
        changes: async () => ({ results: docs }),
        info: async () => ({ doc_count: count }),
        put: vi.fn(),
        remove: vi.fn(),
        destroy: vi.fn(),
    };
    const storageAccess = {
        getFiles: async () => files.map((path) => ({ path, stat: { size: 1, mtime: 2, ctime: 1 } })),
        readHiddenFileBinary: async () => new TextEncoder().encode("a").buffer,
        isExistsIncludeHidden: vi.fn(async (_path: string) => false),
    };
    const databaseFileAccess = {
        deleteIfCurrent: vi.fn(async () => true),
        store: vi.fn(async () => true),
        readEntry: async () => ({ type: "plain", datatype: "plain", data: ["a"] }),
    };
    const host = {
        services: {
            database: { localDatabase: { localDatabase: db }, createPouchDBInstance: vi.fn() },
            path: { path2id: async (p: string) => p },
            vault: { isTargetFile: async () => true, isFileSizeTooLarge: () => false, isValidPath: () => true },
        },
        serviceModules: { storageAccess, databaseFileAccess },
    };
    const archive = new LocalArchive(host as never, { log: vi.fn() } as never, createNewVaultSettings());
    return { archive, db, storageAccess, ...databaseFileAccess };
}

it("blocks an empty or unexpectedly incomplete Vault before the first deletion", async () => {
    for (const h of [fixture(2, []), fixture(12, ["0.md"])]) {
        await expect(h.archive.adopt(active, {} as never)).rejects.toThrow(/deletion|empty/i);
        expect(h.deleteIfCurrent).not.toHaveBeenCalled();
        expect(h.db.put).not.toHaveBeenCalled();
    }
    const h = fixture(3, ["0.md"]);
    h.storageAccess.isExistsIncludeHidden.mockImplementation(async (path) => path === "2.md");
    await expect(h.archive.adopt(active, {} as never)).rejects.toThrow(/deletion/);
    expect(h.deleteIfCurrent).not.toHaveBeenCalled();
});
it("recaptures a last-minute move only during the guarded startup handoff", async () => {
    const h = fixture(2, ["0.md", "new.md"], true);
    await h.archive.adopt(active, {} as never);
    expect(h.deleteIfCurrent).not.toHaveBeenCalled();
    await h.archive.adopt(active, {} as never, true);
    expect(h.deleteIfCurrent).toHaveBeenCalledExactlyOnceWith("1.md", "1-test");
    expect(h.store).toHaveBeenCalledOnce();
});
it("cancels a killed seed build by deleting only the marked session Pouch", async () => {
    const h = fixture(0, []);
    const scratch = {
        name: "scratch",
        id: async () => "scratch-id",
        info: async () => ({ update_seq: 1 }),
        get: vi.fn(async () => ({ owner: session.owner })),
        destroy: vi.fn(),
        close: vi.fn(),
    };
    staging.open.mockReturnValue(scratch);
    await h.archive.forget(aborted);
    expect(staging.open).toHaveBeenCalledWith("ds-bootstrap-" + session.local);
    expect(scratch.destroy).toHaveBeenCalledOnce();
    scratch.get.mockResolvedValue({ owner: "foreign" });
    await expect(h.archive.forget(aborted)).rejects.toThrow();
    expect(scratch.destroy).toHaveBeenCalledOnce();
    staging.open.mockReturnValue(h.db);
    await expect(h.archive.forget(aborted)).rejects.toThrow();
    expect(h.db.destroy).not.toHaveBeenCalled();
});
