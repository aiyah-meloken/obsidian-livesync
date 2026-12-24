import { expect, it } from "vitest";
import PouchDB from "pouchdb-core";
import MemoryAdapter from "pouchdb-adapter-memory";
import type { EntryDoc } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { fingerprint, summariseFiles } from "@/common/core/replication/deepSpeak/manifest";
import { verifyBaseline } from "./verifyBaseline";
PouchDB.plugin(MemoryAdapter);
const clock = { ctime: 5, mtime: 7 };
const file = (text = "AB") => fingerprint("a.md", "plain", new TextEncoder().encode(text), clock);
async function proof(children = ["h:1", "h:2"], data = ["A", "B"], time = 7, path = "a.md", extra = false) {
    const db = new PouchDB(crypto.randomUUID(), { adapter: "memory" });
    try {
        const files = await summariseFiles([await file()]);
        const docs: unknown[] = [
            { _id: "a.md", path, type: "plain", ctime: 5, mtime: time, children, eden: {}, size: 2 },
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
