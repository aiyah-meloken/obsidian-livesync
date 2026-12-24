import { $msg } from "@/common/translation";
import { delay } from "octagonal-wheels/promises";
import type { JournalSyncCore } from "@vrtmrz/livesync-commonlib/compat/replication/journal/JournalSyncCore";
import type { ObsidianLiveSyncSettings } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { isDeepSpeakStorage } from "@/common/core/settings/deepSpeak";
import type { LocalCopy } from "./offline";

const phases = ["empty", "busy", "building", "sealed", "prepared", "committed", "active", "aborted"] as const;
export type PairingState = {
    version: 1;
    role: "A" | "B";
    phase: (typeof phases)[number];
    local: string | null;
    peer: string | null;
    owner: string | null;
    builder: string | null;
    count: number;
    pending: number;
    waitingForWithdrawal?: boolean;
    digest: string | null;
    sent: string[];
    received: string[];
};
const nonce = (s: unknown) => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);
export const digest = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", { fatal: true });
export function checkedState(raw: unknown): PairingState {
    const s = raw as PairingState;
    const idle = s?.phase === "empty" || s?.phase === "busy";
    if (
        !s ||
        s.version !== 1 ||
        !phases.includes(s.phase) ||
        !["A", "B"].includes(s.role) ||
        (idle ? s.local !== null || s.owner !== null : !nonce(s.local) || !digest(s.owner)) ||
        (s.peer !== null && (!nonce(s.peer) || s.local === s.peer)) ||
        (s.builder !== null && !nonce(s.builder)) ||
        !Number.isSafeInteger(s.count) ||
        s.count < 0 ||
        (s.waitingForWithdrawal !== undefined && typeof s.waitingForWithdrawal !== "boolean") ||
        !Number.isSafeInteger(s.pending) ||
        s.pending < 0 ||
        !Array.isArray(s.sent) ||
        !Array.isArray(s.received) ||
        (["sealed", "prepared", "committed", "active"].includes(s.phase) &&
            (!s.peer || !s.builder || !s.count || !digest(s.digest)))
    )
        throw new Error("This DeepSpeak endpoint cannot confirm pairing protocol version 1.");
    return s;
}

// The encrypted bytes include the entire routing key. A valid proof cannot be
// moved to a later session, another direction, or another handshake step.
export function boundPayload(key: string, data: Uint8Array) {
    const header = utf8.encode(key + "\n");
    const bytes = new Uint8Array(header.length + data.length);
    bytes.set(header);
    bytes.set(data, header.length);
    return bytes;
}
export function openPayload(key: string, bytes: Uint8Array) {
    const header = utf8.encode(key + "\n");
    if (!header.every((b, i) => bytes[i] === b)) throw new Error("Incorrect DeepSpeak session or encryption settings.");
    return bytes.slice(header.length);
}

export type PairingOptions = {
    localCopy?: LocalCopy;
    log: (message: string, summary?: boolean) => void;
    signal?: AbortSignal;
    waitMs?: number;
    localBinding?: string;
    reconcileCompleted?: boolean;
    handoffOnly?: boolean;
    reserve?: (owner: string, local: string | null, released?: boolean) => void;
};
export class MessageVerificationError extends Error {}
export class JournalTransport {
    private session?: PairingState;
    private lastMessage = "";
    private readonly settings: ObsidianLiveSyncSettings;
    constructor(
        readonly client: JournalSyncCore,
        settings: ObsidianLiveSyncSettings,
        private options: PairingOptions
    ) {
        if (!isDeepSpeakStorage(settings)) throw new Error("Select a local DeepSpeak connection first.");
        this.settings = settings;
    }
    log(message: string, summary = false) {
        if (this.lastMessage !== message) this.options.log(message, summary);
        this.lastMessage = message;
    }
    check() {
        if (this.options.signal?.aborted) throw new Error($msg("DeepSpeak.Paused"));
    }
    async read(key: string) {
        const result = await this.client.storage.downloadWithResult(key, true);
        if (result.status !== "available")
            throw new Error("Cannot read the pairing record. Check the local DeepSpeak service and version.");
        return new Uint8Array(result.value);
    }
    async put(key: string, data: string | Uint8Array) {
        this.check();
        if (
            !(await this.client.storage.upload(
                key,
                typeof data === "string" ? utf8.encode(data) : data,
                "application/octet-stream"
            ))
        )
            throw new Error(
                "DeepSpeak did not accept the pairing record. Resume with the original database and connection."
            );
    }
    async state() {
        const s = checkedState(JSON.parse(text.decode(await this.read("_ds1-state"))));
        const old = this.session;
        if (
            old &&
            (s.local !== old.local ||
                s.role !== old.role ||
                s.owner !== old.owner ||
                (old.peer && old.peer !== s.peer) ||
                (old.digest && (old.digest !== s.digest || old.count !== s.count)))
        )
            throw new Error("DeepSpeak pairing changed while waiting. Ordinary synchronisation remains paused.");
        if (s.local) this.session = s;
        return s;
    }
    async waitFor(what: string, ready: (s: PairingState) => boolean) {
        const end = Date.now() + (this.options.waitMs ?? 600000);
        for (;;) {
            this.check();
            const s = await this.state();
            if (s.phase === "aborted") throw new Error($msg("DeepSpeak.Cancelled"));
            if (s.received.includes("cancel") && s.role === "A" && s.phase !== "committed" && s.phase !== "active") {
                await this.notice("abort");
                throw new Error($msg("DeepSpeak.RemoteCancelled"));
            }
            // An error only describes a failed attempt to verify the first
            // summary. A later summary is independently authenticated by get().
            if (
                s.received.includes("error") &&
                !s.received.includes("summary") &&
                !["committed", "active"].includes(s.phase)
            )
                throw new Error($msg("DeepSpeak.PeerError"));
            if (ready(s)) return s;
            this.log(what);
            if (Date.now() >= end) throw new Error($msg("DeepSpeak.Timeout"));
            await delay(350);
        }
    }
    private key(kind: string, remote: boolean) {
        const s = this.session;
        if (!s?.peer || !s.local) throw new Error("Both devices must join this session.");
        return "_ds1-msg-" + (remote ? s.peer + "-" + s.local : s.local + "-" + s.peer) + "-" + kind;
    }
    notice(kind: "cancel" | "abort" | "error") {
        return this.put(this.key(kind, false), "1");
    }
    async getBytes(kind: string, remote = true) {
        const key = this.key(kind, remote);
        const data = await this.read(key);
        try {
            return openPayload(key, await this.client.decryptDownloaded(key, data, this.settings));
        } catch {
            throw new MessageVerificationError($msg("DeepSpeak.KeyError"));
        }
    }
    async get<T>(kind: string, remote = true): Promise<T> {
        return JSON.parse(text.decode(await this.getBytes(kind, remote))) as T;
    }
    async sendBytes(kind: string, data: Uint8Array) {
        const s = await this.state();
        if (s.sent.includes(kind)) {
            const old = await this.getBytes(kind, false);
            if (old.length !== data.length || !old.every((v, i) => v === data[i]))
                throw new Error("The local pairing snapshot changed. Cancel this session before retrying.");
            return;
        }
        const key = this.key(kind, false);
        const bytes = await this.client.encryptForUpload(key, boundPayload(key, data), this.settings);
        await this.put(key, bytes);
    }
    send(kind: string, data: unknown) {
        return this.sendBytes(kind, utf8.encode(JSON.stringify(data)));
    }
}
