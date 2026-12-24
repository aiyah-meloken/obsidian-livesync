import type { UXFileInfo } from "@vrtmrz/livesync-commonlib/compat/common/types";
import type { DatabaseFileAccess } from "@vrtmrz/livesync-commonlib/compat/interfaces/DatabaseFileAccess";

export type InitialTimes = { ctime: number; mtime: number };

/**
 * Only for the empty, isolated pairing database. Commonlib includes both times
 * in the initial document. Use the initiator's times without touching storage.
 */
export async function storeInitialFile(
    access: Pick<DatabaseFileAccess, "store">,
    file: UXFileInfo,
    times: InitialTimes
) {
    const copy = { ...file, stat: { ...file.stat, ctime: times.ctime, mtime: times.mtime } };
    if (!(await access.store(copy, true))) throw new Error("Could not store a file in the pairing database.");
}
