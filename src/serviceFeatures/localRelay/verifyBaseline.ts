import { VERSIONING_DOCID } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { assessRemoteFeatureDocument, NFC_PATH_IDENTITY_FEATURE } from "@vrtmrz/livesync-commonlib/replication";
import type { EntryDoc } from "@vrtmrz/livesync-commonlib/compat/common/types";
import {
    readContent,
    escapeNewLineFromString,
    unescapeNewLineFromString,
} from "@vrtmrz/livesync-commonlib/compat/common/utils";
import { commitment, sha256, type Manifest } from "@/common/core/replication/localRelay/manifest";

const leafEncoder = new TextEncoder();
const leafDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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
            // The compact native Journal uses a leading literal "\f" to
            // signal escaped newlines. Some single-line strings share that
            // prefix. Refuse a lossy archive before either side sends READY.
            if (!known.has(chunk._id)) {
                const encoded = leafEncoder.encode(escapeNewLineFromString(chunk.data));
                if (unescapeNewLineFromString(leafDecoder.decode(encoded)) !== chunk.data)
                    throw new Error("Journal cannot round-trip a chunk in: " + file.path);
            }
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
    if (before.doc_count !== known.size) {
        // The native writer declares NFC path identity on the first write.
        // This is a real replicated revision, not private device state.
        const version = await db.get<{ type: string; version: number; used_features: string[] }>(VERSIONING_DOCID, {
            conflicts: true,
            revs: true,
        });
        const features = assessRemoteFeatureDocument(version);
        if (
            features.status !== "supported" ||
            features.usedFeatures.length !== 1 ||
            features.usedFeatures[0] !== NFC_PATH_IDENTITY_FEATURE ||
            version._conflicts?.length ||
            !version._rev.startsWith("1-")
        )
            throw new Error("Unexpected database feature declaration.");
        records.push(
            await commitment([
                version._id,
                version._rev,
                version._revisions?.ids,
                version.version,
                version.used_features,
            ])
        );
        known.add(VERSIONING_DOCID);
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
