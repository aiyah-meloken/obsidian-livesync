import { LiveSyncJournalReplicator } from "@vrtmrz/livesync-commonlib/compat/replication/journal/LiveSyncJournalReplicator";
import { REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/models/setting.const";
import { readPouchIdentity } from "@vrtmrz/livesync-commonlib/compat/pouchdb/localDatabaseIdentity";
import {
    commitment,
    compareLeaves,
    decodeTimes,
    describeRange,
    encodeTimes,
    type Manifest,
    type RangeDescriptor,
} from "@/common/core/replication/deepSpeak/manifest";
import { isDeepSpeakStorage } from "@/common/core/settings/deepSpeak";
import { checkedState, JournalTransport, digest, type PairingOptions, type PairingState } from "./journalTransport";
import { LocalArchive, type PairingHost, scanner } from "./localArchive";
import { scan, scopeKey } from "./scan";

export type Summary = { scope: string; node: string; database: string; root: string; count: number; bytes: number };

export function verifySummary(local: Summary, peer: Summary) {
    if (
        !peer ||
        !digest(peer.database) ||
        !digest(peer.root) ||
        typeof peer.node !== "string" ||
        !peer.node ||
        !Number.isSafeInteger(peer.count) ||
        peer.count < 0 ||
        !Number.isSafeInteger(peer.bytes) ||
        peer.bytes < 0
    )
        throw new Error("Invalid file summary.");
    if (peer.node === local.node || peer.database === local.database)
        throw new Error("Each device needs its own new local database.");
    if (peer.scope !== local.scope)
        throw new Error("Check the file filters, path rules, chunking, and encryption settings on both devices.");
    return local.root === peer.root && local.count === peer.count && local.bytes === peer.bytes;
}

export async function nextDecision(s: PairingState, proof: string, read: (kind: string) => Promise<string>) {
    const a = s.role === "A";
    const has = (kind: string) => s.received.includes(kind);
    const verify = async (kind: string) => {
        if (!has(kind) || (await read(kind)) !== proof) throw new Error("The Journal revision proofs do not match.");
    };
    if (s.phase === "prepared" && a && has("cancel")) return "abort";
    if (s.phase === "prepared" && !has("ready")) return "wait";
    await verify("ready");
    if (s.phase === "prepared" && a) return "commit";
    if (!a) {
        if (s.phase === "prepared" && !has("commit")) return "wait";
        await verify("commit");
        if (s.phase === "prepared") return "ack";
    }
    const reply = a ? "ack" : "go";
    if (s.phase === "committed" && !has(reply)) return "wait";
    await verify(reply);
    if (s.phase === "committed") return a ? "go" : "enable";
    if (s.phase === "active") return "adopt";
    throw new Error("The pairing decision is unavailable.");
}

async function differences(wire: JournalTransport, manifest: Manifest): Promise<never> {
    const queue = [{ prefix: "", force: false }];
    const problems: string[] = [];
    let budget = 48000;
    for (let i = 0; queue.length && budget > 0 && i < 64; i++) {
        const { prefix, force } = queue.shift()!;
        const local = await describeRange(manifest.files, prefix, force);
        const kind = "diff-" + i;
        if (new TextEncoder().encode(JSON.stringify(local)).length > 24000)
            throw new Error("The differing paths exceed the comparison limit.");
        await wire.send(kind, { prefix, range: local });
        await wire.waitFor("Locating differing paths.", (s) => s.received.includes(kind));
        const remote = await wire.get<{ prefix: string; range: RangeDescriptor }>(kind);
        if (remote.prefix !== prefix || !remote.range) throw new Error("Invalid comparison range.");
        const peer = remote.range;
        budget -= new TextEncoder().encode(JSON.stringify([local, peer])).length;
        if (local.kind !== peer.kind) {
            if (force) throw new Error("Inconsistent file comparison.");
            queue.unshift({ prefix, force: true });
        } else if (local.kind === "branches" && peer.kind === "branches") {
            for (const [idx, h] of local.hashes.entries())
                if (h !== peer.hashes[idx]) queue.push({ prefix: prefix + idx.toString(16), force: false });
        } else {
            const diff = compareLeaves(local, peer);
            for (const [reason, paths] of Object.entries(diff))
                for (const path of paths) problems.push(reason + " · " + JSON.stringify(path));
        }
    }
    throw new Error(
        "The copies differ. No files have been replaced.\n" +
            problems.slice(0, 40).join("\n") +
            (queue.length || problems.length > 40 ? "\nComparison limit reached." : "")
    );
}

async function timeTable(wire: JournalTransport, state: PairingState, manifest: Manifest) {
    const a = state.role === "A";
    if (manifest.files.length > 60000) throw new Error("This copy exceeds the pairing limit of 60,000 files.");
    if (a && !state.sent.includes("times")) {
        const bytes = encodeTimes(manifest.files);
        const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
        const data = new Uint8Array(await new Response(compressed).arrayBuffer());
        await wire.sendBytes("times", data);
    }
    if (!a) await wire.waitFor("Waiting for the initial file times.", (s) => s.received.includes("times"));
    const bytes = await wire.getBytes("times", !a);
    const result = new Uint8Array(manifest.files.length * 16);
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
    let offset = 0;
    for (;;) {
        const r = await reader.read();
        if (r.done) break;
        if (offset + r.value.length > result.length) {
            await reader.cancel();
            throw new Error("Invalid initial file times.");
        }
        result.set(r.value, offset);
        offset += r.value.length;
    }
    return decodeTimes(result.subarray(0, offset), manifest.files.length);
}

async function negotiate(
    host: PairingHost,
    replica: LiveSyncJournalReplicator,
    wire: JournalTransport,
    state: PairingState,
    database: string,
    scope: string,
    archive: LocalArchive
) {
    const settings = host.services.setting.currentSettings();
    const a = state.role === "A";
    if (state.phase === "building") {
        wire.log("Checking local notes and attachments.");
        const manifest = await scan(scanner(host));
        const own = {
            scope,
            node: replica.nodeid,
            database,
            root: manifest.root,
            count: manifest.files.length,
            bytes: manifest.bytes,
        };
        wire.log("Checked " + own.count + " files (" + own.bytes + " bytes).");
        if (!a)
            await wire.waitFor("Waiting for A to initialise the encrypted Journal.", (s) =>
                s.received.includes("summary")
            );
        if (!state.sent.includes("summary")) {
            if (a) {
                await wire.client.getReplicationPBKDF2Salt(false);
                await replica.markRemoteLocked(settings, true, false);
            } else {
                // Never create a second salt on B. First prove that A's message is readable.
                try {
                    const summary = await wire.get<Summary>("summary");
                    verifySummary(own, summary);
                    await replica.markRemoteResolved(settings);
                } catch (error) {
                    await wire.notice("error");
                    throw error;
                }
            }
        }
        await wire.send("summary", own);
        await wire.waitFor("Waiting for the other file summary.", (s) => s.received.includes("summary"));
        const match = verifySummary(own, await wire.get<Summary>("summary"));
        if (!match) return differences(wire, manifest);
        if (!manifest.files.length) throw new Error("The copies are empty. Use ordinary initialisation.");
        const times = await timeTable(wire, state, manifest);
        await archive.build(state, manifest, times);
        state = await wire.state();
    }
    const saved = await archive.load(state);
    const own = await wire.get<Summary>("summary", false);
    const peer = await wire.get<Summary>("summary");
    if (
        !verifySummary(own, peer) ||
        own.node !== replica.nodeid ||
        own.scope !== scope ||
        own.database !== database ||
        own.root !== saved.manifest.root
    )
        throw new Error("The saved snapshot does not belong to this pair.");
    const proof = await commitment(["deepspeak-ready/1", a ? own : peer, a ? peer : own, saved.proof]);
    if (state.phase === "sealed") {
        if ((await scan(scanner(host))).root !== own.root)
            throw new Error("Local files changed during preparation. Cancel and compare the copies again.");
        await wire.send("ready", proof);
    } else if ((await wire.get<string>("ready", false)) !== proof) {
        throw new Error("The saved revision proof changed.");
    }
    return proof;
}

async function finish(
    wire: JournalTransport,
    proof: string,
    replica: LiveSyncJournalReplicator,
    archive: LocalArchive
) {
    for (;;) {
        const s = await wire.state();
        const decision = await nextDecision(s, proof, (kind) => wire.get<string>(kind));
        switch (decision) {
            case "wait":
                await wire.waitFor(
                    "Waiting for the other device (" + s.phase + ").",
                    (next) => next.phase !== s.phase || next.received.length !== s.received.length
                );
                break;
            case "abort":
                await wire.notice("abort");
                throw new Error("The other device cancelled pairing.");
            case "enable":
                await wire.put("_ds1-enable-" + s.local, "1");
                break;
            case "adopt":
                wire.log("Restoring the local Journal and checking for edits made during pairing.");
                await archive.adopt(s, replica.simpleStore);
                wire.log("Pairing complete. Ordinary synchronisation can resume.");
                return s;
            default:
                await wire.send(decision, proof);
        }
    }
}

async function operate(host: PairingHost, options: PairingOptions, cancel: boolean) {
    const settings = host.services.setting.currentSettings();
    if (settings.remoteType !== REMOTE_MINIO || !isDeepSpeakStorage(settings))
        throw new Error("Select a local DeepSpeak connection.");
    if (!settings.encrypt || !settings.passphrase)
        throw new Error("Enable end-to-end encryption with the same passphrase on both devices.");
    const scope = await scopeKey(settings);
    const replica = new LiveSyncJournalReplicator(host);
    const client = replica.setupJournalSyncClient(settings);
    const wire = new JournalTransport(client, settings, options);
    const archive = new LocalArchive(host, wire, settings);
    try {
        let state = await wire.state();
        if (state.phase === "busy")
            throw new Error("DeepSpeak already has synchronisation history. Choose an unused data directory.");
        const db = host.services.database.localDatabase.localDatabase;
        if (cancel && state.phase === "empty") return state;
        if (state.phase === "empty" && (await db.info()).update_seq !== 0)
            throw new Error("Pairing needs a new local database.");
        const identity = await readPouchIdentity(db);
        if (!identity || !(await replica.initializeDatabaseForReplication()))
            throw new Error("Cannot identify the local database.");
        const database = await commitment(identity.pouchId);
        const owner = await commitment([database, replica.nodeid, scope, client.hash, settings.secretKey]);
        if (state.local && state.owner !== owner)
            throw new Error("This session belongs to another database, profile, or file selection.");
        if (cancel) {
            if (state.phase === "active" || state.phase === "committed" || state.received.includes("commit"))
                throw new Error("This decision is committed. Resume the original pairing.");
            if (state.phase !== "aborted") {
                if (!state.peer) await wire.put("_ds1-withdraw-" + state.local, "1");
                else await wire.notice(state.role === "A" ? "abort" : "cancel");
                wire.log("Cancellation requested. Finish cancellation on both devices.");
                return wire.state();
            }
            if (state.pending) {
                wire.log("Waiting for the other device to receive the cancellation. Keep DeepSpeak connected.");
                return state;
            }
            await archive.forget(state);
            await wire.put("_ds1-reset-" + state.local, "1");
            wire.log("Uncommitted pairing released. The files have been kept.");
            return checkedState(JSON.parse(new TextDecoder().decode(await wire.read("_ds1-state"))));
        }
        if (state.phase === "aborted") throw new Error("Pairing was cancelled. Finish cancellation on both devices.");
        if (state.phase !== "active") {
            const info = await db.info();
            const checkpoint = await client.getCheckpointInfo();
            if (
                info.doc_count ||
                info.update_seq !== 0 ||
                checkpoint.lastLocalSeq ||
                checkpoint.knownIDs.size ||
                checkpoint.sentIDs.size ||
                checkpoint.sentFiles.size ||
                checkpoint.receivedFiles.size ||
                checkpoint.lastListingStartedAt !== undefined ||
                checkpoint.journalEpoch
            )
                throw new Error("Pairing needs a new local database and unused Journal history.");
        }
        if (state.phase === "empty") {
            if (await archive.snapshot()) throw new Error("An earlier local pairing exists.");
            await options.beforeBegin?.();
            await wire.put("_ds1-begin", owner);
        }
        state = await wire.waitFor(
            "Waiting for both devices to choose existing copies.",
            (s) => !!s.peer && s.owner === owner
        );
        const proof = await negotiate(host, replica, wire, state, database, scope, archive);
        return await finish(wire, proof, replica, archive);
    } finally {
        client.storage.dispose?.();
    }
}

export function startPairing(host: PairingHost, options: PairingOptions) {
    return operate(host, options, false);
}
export const resumePairing = startPairing;
export function cancelBeforeCommit(host: PairingHost, options: PairingOptions) {
    return operate(host, options, true);
}
