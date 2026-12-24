import {
    commitment,
    fingerprint,
    sha256,
    summariseFiles,
    type FileRecord,
} from "@/common/core/replication/deepSpeak/manifest";
import type { FilePath, ObsidianLiveSyncSettings, UXFileInfo } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { createTextBlob, createBinaryBlob } from "@vrtmrz/livesync-commonlib/compat/common/utils";
import type { StorageAccess } from "@vrtmrz/livesync-commonlib/compat/interfaces/StorageAccess";
import { shouldBeIgnored, isPlainText } from "@vrtmrz/livesync-commonlib/compat/string_and_binary/path";

export interface ScanHost {
    storage: Pick<StorageAccess, "getFiles" | "readHiddenFileBinary">;
    accepts: (path: string) => Promise<boolean>;
    tooLarge: (size: number) => boolean;
}

export async function scopeKey(s: ObsidianLiveSyncSettings) {
    if (s.syncInternalFiles || s.usePluginSync || s.useEden || s.maxMTimeForReflectEvents > 0) {
        throw new Error(
            "Pairing supports ordinary files only. Check hidden files, customisation sync, Eden and remediation settings."
        );
    }
    return commitment([
        "deepspeak-pair/1",
        s.pathNormalizationVersion,
        s.handleFilenameCaseSensitive,
        s.syncIgnoreRegEx,
        s.syncOnlyRegEx,
        s.syncMaxSizeInMB,
        s.useIgnoreFiles,
        s.useIgnoreFiles ? s.ignoreFiles : "",
        s.minimumChunkSize,
        s.customChunkSize,
        s.hashAlg,
        s.chunkSplitterVersion,
        s.useSegmenter,
        s.usePathObfuscation,
        s.encrypt,
        s.E2EEAlgorithm,
        s.encryptInternalMetadata,
        s.idDerivationVersion,
        s.useDynamicIterationCount,
        s.doNotUseFixedRevisionForChunks,
    ]);
}

export function scan(host: ScanHost) {
    async function* records() {
        const { storage } = host;
        for (const stub of await storage.getFiles()) {
            const path = stub.path;
            if (stub.isInternal || shouldBeIgnored(path) || !(await host.accepts(path))) continue;
            if (host.tooLarge(stub.stat.size)) throw new Error("File exceeds the pairing size limit: " + path);
            // The raw adapter read preserves line endings, BOMs and attachment bytes.
            const bytes = new Uint8Array(await storage.readHiddenFileBinary(path));
            if (bytes.byteLength !== stub.stat.size) throw new Error("File changed during scan: " + path);
            yield await fingerprint(path, isPlainText(path) ? "plain" : "newnote", bytes, stub.stat);
        }
    }
    return summariseFiles(records());
}

export async function readVerified(storage: ScanHost["storage"], record: FileRecord): Promise<UXFileInfo> {
    const bytes = new Uint8Array(await storage.readHiddenFileBinary(record.source));
    if (bytes.length !== record.size || (await sha256(bytes)) !== record.digest)
        throw new Error("File changed during pairing: " + record.source);
    const path = record.path as FilePath;
    const body =
        record.type === "plain"
            ? createTextBlob(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
            : createBinaryBlob(bytes);
    return {
        name: path.split("/").pop()!,
        path,
        body,
        stat: { type: "file", size: record.size, ctime: record.ctime, mtime: record.mtime },
    };
}
