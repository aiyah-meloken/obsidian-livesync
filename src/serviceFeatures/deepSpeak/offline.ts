import { readContent } from "@vrtmrz/livesync-commonlib/compat/common/utils";
import type { FilePath } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { commitment, type FileRecord, type Manifest } from "@/common/core/replication/deepSpeak/manifest";
import { storeInitialFile, type InitialTimes } from "./initialEntries";
import { openIsolated } from "./isolated";
import type { PairingHost } from "./localArchive";
import { readVerified, scan, scopeKey } from "./scan";
import { verifyBaseline } from "./verifyBaseline";

export const LOCAL_COPY = "deepspeak-local-copy-v1";
export type LocalCopy = { id: string; owner: string; manifest?: Manifest; proof?: string };

async function binding(host: PairingHost, id: string, s = host.services.setting.currentSettings()) {
    if (!s.encrypt || !s.passphrase || !s.idDerivationKey || !/^offline-[0-9a-f]{32}$/.test(id))
        throw new Error("Invalid local copy settings.");
    return commitment([id, host.services.vault.vaultName(), await scopeKey(s), s.idDerivationKey]);
}

export async function checkCopy(
    host: PairingHost,
    copy: LocalCopy,
    settings = host.services.setting.currentSettings()
) {
    if (copy.owner !== (await binding(host, copy.id, settings)))
        throw new Error("The Vault or local settings changed.");
}

async function open(host: PairingHost, copy: LocalCopy) {
    await checkCopy(host, copy);
    return openIsolated(host, host.services.setting.currentSettings(), copy.id, copy.owner, true);
}

// Use the native chunk writer and path rules, independently of the remote.
// Keep this first revision immutable so edits while waiting are real descendants.
export async function initialiseCopy(
    host: PairingHost,
    previous: LocalCopy | undefined,
    save: (value: LocalCopy) => Promise<void>,
    progress: (done: number, total: number) => void
) {
    if (previous?.manifest) return previous;
    const id = previous?.id ?? "offline-" + crypto.randomUUID().replace(/-/g, "");
    const copy = previous ?? { id, owner: await binding(host, id) };
    if (!previous) await save(copy);
    let stage = await open(host, copy);
    if (stage.occupied) {
        await stage.scratch.localDatabase.destroy();
        stage = await open(host, copy);
    }
    const { scratch, access } = stage;
    try {
        const storage = host.serviceModules.storageAccess;
        const vault = host.services.vault;
        const manifest = await scan({
            storage,
            accepts: (path) => Promise.resolve(scratch.isTargetFile(path)),
            validPath: (p) => vault.isValidPath(p),
            tooLarge: (n) => vault.isFileSizeTooLarge(n),
        });
        if (!manifest.files.length || manifest.files.length > 60000) throw new Error("Empty Vault or too many files.");
        for (const [i, file] of manifest.files.entries()) {
            progress(i, manifest.files.length);
            await storeInitialFile(access, await readVerified(storage, file), file);
        }
        const proof = await verifyBaseline(manifest, scratch.localDatabase, (p) =>
            host.services.path.path2id(p as FilePath)
        );
        const completed = { ...copy, manifest, proof };
        await save(completed);
        return completed;
    } finally {
        await scratch.close();
    }
}

export async function openCopy(host: PairingHost, copy: LocalCopy) {
    if (!copy.manifest || !copy.proof) throw new Error("Local initialisation is incomplete.");
    const stage = await open(host, copy);
    if (!stage.occupied) {
        await stage.scratch.close();
        throw new Error("The original local copy is unavailable.");
    }
    const read = async (file: FileRecord) => {
        const entry = await stage.access.readEntry(file.path as FilePath, undefined, false, true, true);
        if (!entry) throw new Error("Missing local revision: " + file.path);
        const raw = readContent(entry);
        const bytes = typeof raw === "string" ? new TextEncoder().encode(raw).buffer : raw;
        return readVerified({ readHiddenFileBinary: () => Promise.resolve(bytes) }, file);
    };
    return { ...stage, read };
}

export async function discardCopy(host: PairingHost, copy: LocalCopy) {
    const { scratch } = await open(host, copy);
    await scratch.localDatabase.destroy();
}

/** Reuse the local Pouch when the two clocks match. Otherwise materialise A's
 * timestamps from local chunks. Live edits must never enter the initial revision. */
export async function prepareSeed(
    host: PairingHost,
    local: string,
    owner: string,
    manifest: Manifest,
    times: InitialTimes[],
    progress: (i: number) => void,
    copy?: LocalCopy
) {
    const settings = host.services.setting.currentSettings();
    const frozen = copy && (await openCopy(host, copy));
    if (frozen && manifest.files.every((f, i) => f.ctime === times[i].ctime && f.mtime === times[i].mtime))
        return { ...frozen, release: () => frozen.scratch.close() };
    try {
        let stage = await openIsolated(host, settings, local, owner);
        if (stage.occupied) {
            await stage.scratch.localDatabase.destroy();
            stage = await openIsolated(host, settings, local, owner);
        }
        const release = () => stage.scratch.localDatabase.destroy();
        try {
            for (const [i, file] of manifest.files.entries()) {
                progress(i);
                const raw = frozen
                    ? await frozen.read(file)
                    : await readVerified(host.serviceModules.storageAccess, file);
                await storeInitialFile(stage.access, raw, times[i]);
            }
            return { ...stage, release };
        } catch (error) {
            await release();
            throw error;
        }
    } finally {
        await frozen?.scratch.close();
    }
}
