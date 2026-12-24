import { readPouchIdentity } from "@vrtmrz/livesync-commonlib/compat/pouchdb/localDatabaseIdentity";
import { createLiveSyncEventHub } from "@vrtmrz/livesync-commonlib/context";
import { LiveSyncLocalDB, type LiveSyncLocalDBEnv } from "@vrtmrz/livesync-commonlib/compat/pouchdb/LiveSyncLocalDB";
import {
    ServiceDatabaseFileAccessBase,
    type ServiceDatabaseFileAccessDependencies,
} from "@vrtmrz/livesync-commonlib/compat/serviceModules/ServiceDatabaseFileAccessBase";
import type { ObsidianLiveSyncSettings } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { isDisallowedVaultPathScheme } from "@vrtmrz/livesync-commonlib/compat/string_and_binary/path";
import type { PairingHost } from "./localArchive";

export const recordId = "_local/271c59";
export const previousRecordId = "_local/deepspeak-pair-v1";

// Only an empty, randomly named database or an interrupted build
// carrying this session's marker may be used or discarded.
export async function openIsolated(
    host: PairingHost,
    selected: ObsidianLiveSyncSettings,
    local: string,
    owner: string,
    offline = false
) {
    const settings = { ...selected, suspendParseReplicationResult: true };
    const services = host.services;
    const events = createLiveSyncEventHub();
    const ok = () => Promise.resolve(true);
    const database = { createPouchDBInstance: services.database.createPouchDBInstance.bind(services.database) };
    const isolated = {
        API: services.API,
        context: { events },
        events,
        path: services.path,
        vault: offline
            ? {
                  isTargetFile: (path: string) =>
                      Promise.resolve(!isDisallowedVaultPathScheme(path) && scratch.isTargetFile(path)),
                  isFileSizeTooLarge: (size: number) => services.vault.isFileSizeTooLarge(size),
              }
            : services.vault,
        database,
        setting: { currentSettings: () => settings },
        databaseEvents: {
            onDatabaseInitialisation: ok,
            onDatabaseHasReady: ok,
            onCloseDatabase: ok,
            onUnloadDatabase: ok,
        },
        replicator: { onCloseActiveReplication: ok, replicationStatics: { value: {} } },
    };
    const env = { services: isolated };
    const previousCopy = offline && local.startsWith("offline-");
    const prefix = previousCopy ? "ds-bootstrap-" : "4a89bb";
    const scratch = new LiveSyncLocalDB(prefix + local, env as unknown as LiveSyncLocalDBEnv);
    Object.assign(database, { localDatabase: scratch });
    if (!(await scratch.initializeDatabase())) throw new Error("Cannot open the staging database.");
    const db = scratch.localDatabase;
    const live = offline ? undefined : await readPouchIdentity(services.database.localDatabase.localDatabase);
    const temp = await readPouchIdentity(db);
    if (!temp || (!offline && (!live || temp.name === live.name || temp.pouchId === live.pouchId)))
        throw new Error("An isolated staging database is required.");
    try {
        const occupied = (await db.info()).update_seq !== 0;
        const markers = db as unknown as PouchDB.Database<{ owner: string }>;
        const markerId = previousCopy ? previousRecordId : recordId;
        const marker = await markers.get(markerId).catch((e: unknown) => {
            if ((e as { status: number }).status !== 404) throw e;
        });
        if (marker ? marker.owner !== owner : occupied) throw new Error("Unknown staging database.");
        if (!marker) await markers.put({ _id: markerId, owner });
        const access = new ServiceDatabaseFileAccessBase(isolated as unknown as ServiceDatabaseFileAccessDependencies);
        return { scratch, env, access, occupied };
    } catch (error) {
        await db.close();
        throw error;
    }
}
