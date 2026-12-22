import { type Entry, type Delta, change, project, inside } from "./delta";
import type { LabDisk } from "./lab";

/** The only contract with the local mailbox. No physical frames or link state. */
export type Packet = { id: string; body: string };
type Submission = { enqueue?: Packet[]; consume?: string[]; track?: string[] };
export type Exchange = (submission: Submission) => Promise<{ incoming: Packet[]; delivered: string[] }>;
type Request = { seq: number; delta: Delta };
type Receipt = { reply: string; status: "ok" | "conflict" };
type Pending = {
    packet: Packet;
    identity?: string;
    stage: "local" | "queued" | "delivered";
    result?: Receipt["status"];
    sharedDirectory?: boolean;
};
export type Checkpoint = {
    baseline: Entry[];
    sequence: number;
    received: number;
    applied: number;
    conflicts: Packet[];
    locked: string[];
    queue: Pending[];
    recent: { id: string; receipt: Packet }[];
    applying?: Packet;
    delivery?: { consume: string[]; enqueue: Packet[] };
};

const COUNT = 128;
const LIMIT = 2097152;
const bytes = (p: Packet) => new TextEncoder().encode(p.body).length;
const pack = (message: Request | Receipt): Packet => ({ id: crypto.randomUUID(), body: JSON.stringify(message) });
const operation = (p: Pending) => (JSON.parse(p.packet.body) as Request).delta;
const paths = (d: Delta) => (d.kind === "move" && d.to ? [d.path, d.to] : [d.path]);
const overlaps = (d: Delta, protectedPaths: string[]) =>
    paths(d).some((p) => protectedPaths.some((q) => inside(p, q) || inside(q, p)));

async function advance(tree: Entry[], item: Pending) {
    const d = operation(item);
    const result = await project(tree, d);
    if (item.identity && (d.kind === "mkdir" || d.kind === "write")) {
        const file = result.find((e) => e.path === d.path);
        if (file) file.identity = item.identity;
    }
    return result;
}

/** Only local mutations are serial. Capturing edits can proceed while HTTP or the remote peer stalls. */
export class Peer {
    private tail = Promise.resolve();
    private sending?: Promise<void>;
    private unsaved = false;
    private constructor(
        private disk: LabDisk,
        private exchange: Exchange,
        private state: Checkpoint,
        private planned: Entry[]
    ) {}

    static async open(disk: LabDisk, exchange: Exchange) {
        const state = await disk.load();
        let planned = state.baseline;
        for (const item of state.queue) {
            if (!item.sharedDirectory && !overlaps(operation(item), state.locked))
                planned = await advance(planned, item);
        }
        const peer = new Peer(disk, exchange, state, planned);
        await peer.recover();
        return peer;
    }

    get pending() {
        return this.state.queue.length > 0 || !!this.state.delivery || !!this.state.applying;
    }
    get blocked() {
        return this.state.conflicts.length > 0;
    }
    get counts() {
        const state = this.state;
        const result = { local: 0, queued: 0, delivered: 0, applied: state.applied, conflictPaths: [...state.locked] };
        for (const p of state.queue) result[p.stage]++;
        return result;
    }

    private serial<T>(work: () => Promise<T> | T) {
        const task = this.tail.then(work);
        this.tail = task.then(
            (): void => undefined,
            (): void => undefined
        );
        return task;
    }

    /** Diff against the queued future tree. A repeated scan produces no duplicates. */
    capture() {
        return this.serial(async () => {
            await this.recover();
            const tree = await this.disk.scan();
            let planned = this.planned;
            const state = this.state;
            let sequence = state.sequence;
            const append: Pending[] = [];
            for (;;) {
                const delta = await change(planned, tree, state.locked);
                if (!delta) break;
                const packet = pack({ seq: ++sequence, delta });
                if (bytes(packet) > LIMIT) throw Error("Delta exceeds mailbox limit");
                const item: Pending = {
                    packet,
                    stage: "local",
                    identity: tree.find((e) => e.path === delta.path)?.identity,
                };
                planned = await advance(planned, item);
                append.push(item);
            }
            if (!append.length) return;
            const updated = { ...state, sequence, queue: [...state.queue, ...append] };
            await this.disk.save(updated);
            this.state = updated;
            this.planned = planned;
        });
    }

    private reject(packet: Packet, d: Delta) {
        this.state.conflicts.push(packet);
        this.state.locked = [...new Set([...this.state.locked, ...paths(d)])];
    }

    private async acknowledge(reply: Receipt) {
        const state = this.state;
        const pending = state.queue.find((p) => p.packet.id === reply.reply);
        if (!pending) return;
        pending.result = reply.status;
        // Replies can arrive out of order. Never advance a dependent base across a gap.
        while (state.queue[0]?.result) {
            const first = state.queue[0];
            if (first.result === "ok") {
                if (!first.sharedDirectory) state.baseline = await advance(state.baseline, first);
                state.applied++;
            } else this.reject(first.packet, operation(first));
            state.queue.shift();
        }
    }

    private async receive(packet: Packet) {
        const state = this.state;
        const old = state.recent.find((p) => p.id === packet.id);
        if (old) return old.receipt;
        const message = JSON.parse(packet.body) as Request | Receipt;
        if ("reply" in message) {
            await this.acknowledge(message);
            return;
        }
        if (message.seq !== state.received + 1) throw Error("Unexpected transaction sequence");
        const d = message.delta;
        let status: Receipt["status"] = "ok";
        try {
            if (overlaps(d, state.locked)) throw Error("Disputed path");
            const related = state.queue.filter((item) => !item.sharedDirectory && overlaps(operation(item), paths(d)));
            const same = related.find((item) => JSON.stringify(operation(item)) === JSON.stringify(d));
            // Both peers independently created the same parent. Record the common directory now
            // so that the two sets of children can be checked independently before receipts arrive.
            if (
                d.kind === "mkdir" &&
                same &&
                related.every(
                    (item) => item === same || paths(operation(item)).every((p) => p !== d.path && inside(d.path, p))
                )
            ) {
                state.baseline = await advance(state.baseline, same);
                same.sharedDirectory = true;
            } else if (related.length === 1 && same) {
                await project(state.baseline, d);
            } else {
                if (related.length) throw Error("Concurrent local change");
                const baseline = await project(state.baseline, d);
                const planned = await project(this.planned, d);
                const replay = state.applying?.id === packet.id;
                if (!replay) {
                    state.applying = packet;
                    await this.persist();
                }
                const actual = await this.disk.apply(d, replay ? baseline : undefined);
                if (d.kind === "mkdir" || d.kind === "write") {
                    const identity = actual.find((e) => e.path === d.path)?.identity;
                    for (const tree of [baseline, planned]) {
                        const file = tree.find((e) => e.path === d.path);
                        if (file && identity) file.identity = identity;
                    }
                }
                state.baseline = baseline;
                this.planned = planned;
            }
        } catch (error) {
            // I/O failures must be retried, never converted to an application receipt.
            if (this.unsaved || (error && typeof error === "object" && "code" in error)) throw error;
            this.reject(packet, d);
            status = "conflict";
        }
        delete state.applying;
        state.received = message.seq;
        const receipt = pack({ reply: packet.id, status });
        state.recent.push({ id: packet.id, receipt });
        if (state.recent.length > COUNT * 2) state.recent.shift();
        return receipt;
    }

    private async persist() {
        this.unsaved = true;
        await this.disk.save(this.state);
        this.unsaved = false;
    }

    private async accept(packet: Packet) {
        const receipt = await this.receive(packet);
        const delivery = (this.state.delivery ??= { enqueue: [], consume: [] });
        if (receipt) delivery.enqueue.push(receipt);
        delivery.consume.push(packet.id);
        await this.persist();
    }

    private async recover() {
        if (this.unsaved) await this.persist();
        if (this.state.applying) await this.accept(this.state.applying);
    }

    private submission() {
        const state = this.state;
        const enqueue = [...(state.delivery?.enqueue ?? [])];
        const track: string[] = [];
        let total = enqueue.reduce((n, p) => n + bytes(p), 0);
        for (const item of state.queue) {
            if (item.stage === "local") {
                total += bytes(item.packet);
                if (enqueue.length === COUNT || total > LIMIT) break;
                enqueue.push(item.packet);
            }
            if (item.stage !== "delivered" && track.length < COUNT) track.push(item.packet.id);
        }
        return { enqueue, consume: state.delivery?.consume ?? [], track };
    }

    private async transfer() {
        const submission = await this.serial(async () => {
            await this.recover();
            return this.submission();
        });
        const reply = await this.exchange(submission);
        await this.serial(async () => {
            const state = this.state;
            const submitted = new Set(submission.enqueue.map((p) => p.id));
            const delivered = new Set(reply.delivered);
            let changed = !!state.delivery;
            for (const item of state.queue) {
                if (delivered.has(item.packet.id)) {
                    item.stage = "delivered";
                    changed = true;
                } else if (submitted.has(item.packet.id)) {
                    item.stage = "queued";
                    changed = true;
                }
            }
            delete state.delivery;
            if (changed) await this.persist();
        });
        // Persist each application before asking the mailbox to retire it. A restart can resume a prefix.
        for (const packet of reply.incoming) await this.serial(() => this.accept(packet));
    }

    flush() {
        this.sending ??= this.transfer().finally(() => {
            this.sending = undefined;
        });
        return this.sending;
    }

    async step(scan = true) {
        if (scan) await this.capture();
        await this.flush();
    }
}
