import { expect, it } from "vitest";
import type { FilePath } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { scan, readVerified, scopeKey } from "./scan";
import { createNewVaultSettings } from "@/common/core/settings/newVaultSettings";

const makeHost = () => {
    const files = new Map([
        ["new.md", "A"],
        ["excluded.md", "B"],
        ["redflag.md", "X"],
    ]);
    const storage = {
        getFiles: () =>
            Promise.resolve(
                [...files.keys()].map((path) => ({
                    name: path,
                    path: path as FilePath,
                    stat: { type: "file" as const, ctime: 7, mtime: 9, size: 1 },
                }))
            ),
        readHiddenFileBinary: (path: string) => Promise.resolve(new TextEncoder().encode(files.get(path)!).buffer),
    };
    return {
        storage,
        files,
        accepts: (path: string) => Promise.resolve(path !== "excluded.md"),
        validPath: (_path: string) => true,
        tooLarge: () => false,
    };
};

it("refuses paths that the native receiver cannot write", async () => {
    const host = makeHost();
    host.files.set("topic#1.md", "T");
    host.validPath = (path) => !path.includes("#");
    await expect(scan(host)).rejects.toThrow(/topic#1\.md/);
});
it("binds all native required tweaks and refuses unrepresented selection rules", async () => {
    const opts = createNewVaultSettings();
    const key = await scopeKey(opts);
    for (const extra of [
        { longLineThreshold: opts.longLineThreshold + 1 },
        { enableCompression: !opts.enableCompression },
        { usePluginSyncV2: !opts.usePluginSyncV2 },
    ])
        expect(await scopeKey({ ...opts, ...extra })).not.toBe(key);
    await expect(scopeKey({ ...opts, pathNormalizationVersion: 0 })).rejects.toThrow();
    await expect(scopeKey({ ...opts, useIgnoreFiles: true })).rejects.toThrow();
});
it("applies normal target filtering and revalidates file bytes before materialising", async () => {
    const host = makeHost();
    const m = await scan(host);
    expect(m.files.map((f) => f.path)).toEqual(["new.md"]);
    const note = await readVerified(host.storage, m.files[0]);
    expect(await note.body.text()).toBe("A");
    host.files.set("new.md", "Z");
    await expect(readVerified(host.storage, m.files[0])).rejects.toThrow();
    expect((await scan(host)).root).not.toBe(m.root);
    await expect(scan({ ...host, tooLarge: () => true })).rejects.toThrow();
});
it("distinguishes filters and chunking policy but allows different local ports and profile secrets", async () => {
    const opts = createNewVaultSettings();
    const key = await scopeKey(opts);
    expect(await scopeKey({ ...opts, endpoint: "different", secretKey: "private" })).toBe(key);
    expect(await scopeKey({ ...opts, syncOnlyRegEx: "notes" as typeof opts.syncOnlyRegEx })).not.toBe(key);
    expect(await scopeKey({ ...opts, minimumChunkSize: 55 })).not.toBe(key);
    await expect(scopeKey({ ...opts, syncInternalFiles: true })).rejects.toThrow();
});
