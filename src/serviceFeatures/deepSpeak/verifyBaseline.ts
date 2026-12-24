import type { EntryDoc } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { readContent } from "@vrtmrz/livesync-commonlib/compat/common/utils";
import { commitment, sha256, type Manifest } from "@/common/core/replication/deepSpeak/manifest";

/**
 * Read the actual Pouch rather than the chunk cache. A fresh seed must contain
 * precisely one root per file and all (and only) the chunks referenced by them.
 * _local documents never participate in a Journal.
 */
export async function verifyBaseline(
    manifest: Manifest,
    db: PouchDB.Database<EntryDoc>,
    idFor: (path: string) => Promise<string>
) {
    const before = await db.info();
    const known = new Set<string>();
    const records: string[] = [];
    for (const file of manifest.files) {
        const id = await idFor(file.path);
        const doc = await db.get(id, { conflicts: true, revs: true });
        if (
            doc.type !== file.type ||
            !("children" in doc) ||
            doc.path !== file.path ||
            doc.size !== file.size ||
            !doc._rev.startsWith("1-") ||
            doc._conflicts?.length ||
            doc._deleted ||
            doc.deleted ||
            Object.keys(doc.eden ?? {}).length ||
            known.has(id)
        )
            throw new Error("Unexpected file revision: " + file.path);
        known.add(id);
        const rows = (await db.allDocs({ keys: doc.children, include_docs: true, conflicts: true })).rows;
        const data = rows.map((row, i) => {
            const chunk = "doc" in row ? row.doc : undefined;
            if (
                !chunk ||
                chunk.type !== "leaf" ||
                chunk._id !== doc.children[i] ||
                !chunk._id.startsWith("h:") ||
                chunk._conflicts?.length ||
                typeof chunk.data !== "string"
            )
                throw new Error("Bad chunk: " + file.path);
            known.add(chunk._id);
            return chunk.data;
        });
        const raw = readContent({ ...doc, data, datatype: doc.type });
        const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : new Uint8Array(raw);
        if ((await sha256(bytes)) !== file.digest) throw new Error("Content failed verification: " + file.path);
        records.push(
            await commitment([
                id,
                doc._rev,
                doc._revisions?.ids,
                doc.path,
                doc.type,
                doc.size,
                doc.ctime,
                doc.mtime,
                doc.children,
            ])
        );
    }
    const after = await db.info();
    if (
        before.update_seq !== after.update_seq ||
        known.size !== after.doc_count ||
        after.update_seq !== after.doc_count
    )
        throw new Error("Unexpected history or additional documents in the local database.");
    return commitment(records);
}
