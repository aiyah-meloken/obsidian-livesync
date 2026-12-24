import { expect, it } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import type { EntryDoc } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { fingerprint, summariseFiles } from "@/common/core/replication/localRelay/manifest";
import { verifyBaseline } from "./verifyBaseline";
PouchDB.plugin(MemoryAdapter);
const clock = { ctime: 5, mtime: 7 };
const file = (text = "AB") => fingerprint("a.md", "plain", new TextEncoder().encode(text), clock);
async function proof(
    children = ["h:1", "h:2"],
    data = ["A", "B"],
    time = 7,
    path = "a.md",
    extra = false,
    source = "AB"
) {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const files = await summariseFiles([await file(source)]);
        const docs: unknown[] = [
            {
                _id: "a.md",
                path,
                type: "plain",
                ctime: 5,
                mtime: time,
                children,
                eden: {},
                size: new TextEncoder().encode(source).length,
            },
            ...data.map((s, i) => ({ _id: "h:" + (i + 1), type: "leaf", data: s })),
        ];
        if (extra) docs.push({ _id: "other", type: "something" });
        await db.bulkDocs(docs as { _id: string }[]);
        return await verifyBaseline(files, db as PouchDB.Database<EntryDoc>, (p) => Promise.resolve(p));
    } finally {
        await db.destroy();
    }
}
it("reads the stored contents and includes the actual revision and timestamps in the proof", async () => {
    expect(await proof()).toEqual(await proof());
    expect(await proof()).not.toEqual(await proof(undefined, undefined, 8));
});
it("detects absent, reordered, substituted and unreferenced chunks, wrong paths and unknown records", async () => {
    await expect(proof(["h:1", "h:3"])).rejects.toThrow();
    await expect(proof(["h:2", "h:1"])).rejects.toThrow();
    await expect(proof(undefined, ["A", "C"])).rejects.toThrow();
    await expect(proof(["h:1"], ["AB", "more"])).rejects.toThrow();
    await expect(proof(undefined, undefined, 7, "b.md")).rejects.toThrow();
    await expect(proof(undefined, undefined, 7, "a.md", true)).rejects.toThrow();
});

it("rejects a non-roundtripping Journal leaf before READY and allows escaped multiline text", async () => {
    const literal = "\\frac{1}{2}";
    const check = (text: string) => proof(["h:1"], [text], 7, "a.md", false, text);
    await expect(check(literal)).rejects.toThrow(/Journal.*a\.md/);
    await expect(check(literal + "\n")).resolves.toBeTypeOf("string");
    await expect(check("a\\frac{1}{2}")).resolves.toBeTypeOf("string");
});

it("binds the native NFC declaration to the proof and rejects unknown features", async () => {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const empty = await summariseFiles([]);
        const verify = () => verifyBaseline(empty, db as PouchDB.Database<EntryDoc>, (p) => Promise.resolve(p));
        const before = await verify();
        const declaration = {
            _id: "obsydian_livesync_version",
            type: "versioninfo",
            version: 13,
            used_features: ["nfc-path-identity-v1"],
        };
        await db.put(declaration);
        expect(await verify()).not.toBe(before);
        const other = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
        try {
            await other.put({ ...declaration, used_features: ["unknown"] });
            await expect(
                verifyBaseline(empty, other as PouchDB.Database<EntryDoc>, (p) => Promise.resolve(p))
            ).rejects.toThrow();
        } finally {
            await other.destroy();
        }
    } finally {
        await db.destroy();
    }
});
