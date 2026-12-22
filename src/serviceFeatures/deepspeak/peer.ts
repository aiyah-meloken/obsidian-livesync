import { type Entry, type Delta, change, project } from "./delta";
import type { LabDisk } from "./lab";

export type Packet = { id: string; body: string };
type Submission = { consumed?: string; outgoing?: Packet };
export type Exchange = (submission: Submission) => Promise<Packet | null>;
type Request = { seq: number; delta: Delta };
type Receipt = { reply: string; status: "ok" | "conflict" };
type Pending = { packet: Packet; delta: Delta; identity?: string };
export type Checkpoint = {
    baseline: Entry[];
    sequence: number;
    received: number;
    conflicts: Packet[];
    pending?: Pending;
    last?: { id: string; receipt: Packet };
    delivery?: Submission;
};
const pack = (message: Request | Receipt): Packet => ({ id: crypto.randomUUID(), body: JSON.stringify(message) });

function copyIdentity(entries: Entry[], delta: Delta, identity?: string) {
    if (!identity || (delta.kind !== "mkdir" && delta.kind !== "write")) return;
    const file = entries.find((e) => e.path === delta.path);
    if (file) file.identity = identity;
}

/** One outstanding delta per direction. Link receipts and successful application are distinct. */
export class Peer {
    private posted = false;
    private constructor(
        private disk: LabDisk,
        private exchange: Exchange,
        private state: Checkpoint
    ) {}
    static async open(disk: LabDisk, exchange: Exchange) {
        return new Peer(disk, exchange, await disk.load());
    }
    get pending() {
        return !!this.state.pending || !!this.state.delivery;
    }
    get blocked() {
        return this.state.conflicts.length > 0;
    }

    private async plan() {
        const tree = await this.disk.scan();
        const delta = await change(this.state.baseline, tree);
        if (!delta) return;
        const sequence = this.state.sequence + 1;
        const packet = pack({ seq: sequence, delta });
        if (new TextEncoder().encode(packet.body).length > 2097152) throw Error("Delta exceeds mailbox limit");
        const pending = { packet, delta, identity: tree.find((e) => e.path === delta.path)?.identity };
        await this.disk.save({ ...this.state, sequence, pending });
        Object.assign(this.state, { sequence, pending });
    }

    private async acknowledge(reply: Receipt) {
        const pending = this.state.pending;
        if (!pending || pending.packet.id !== reply.reply) return;
        if (reply.status === "ok") {
            const updated = await project(this.state.baseline, pending.delta);
            copyIdentity(updated, pending.delta, pending.identity);
            this.state.baseline = updated;
        } else {
            this.state.conflicts.push(pending.packet);
        }
        delete this.state.pending;
        this.posted = false;
    }

    private async receive(packet: Packet) {
        const state = this.state;
        if (packet.id === state.last?.id) return state.last.receipt;
        let message: Request | Receipt;
        try {
            message = JSON.parse(packet.body) as Request | Receipt;
            if (!message || typeof message !== "object") throw Error("Malformed packet");
        } catch {
            state.conflicts.push(packet);
            return;
        }
        if ("reply" in message) {
            await this.acknowledge(message);
            return;
        }
        let status: Receipt["status"] = "conflict";
        try {
            if (this.blocked || message.seq !== state.received + 1) throw Error("Out of sequence");
            const delta = message.delta;
            const updated = await project(state.baseline, delta);
            const actual = await this.disk.apply(delta);
            copyIdentity(updated, delta, actual.find((e) => e.path === delta.path)?.identity);
            state.baseline = updated;
            state.received = message.seq;
            status = "ok";
        } catch {
            // Never acknowledge a stale base or overwrite a different local revision.
            state.conflicts.push(packet);
        }
        const receipt = pack({ reply: packet.id, status });
        state.last = { id: packet.id, receipt };
        return receipt;
    }

    /** Calls must be serial. A failed HTTP exchange keeps its stable packet ID for retry. */
    async step(scan = true) {
        const state = this.state;
        if (scan && !this.blocked && !this.pending) await this.plan();
        const sending = !state.delivery && !this.posted ? state.pending?.packet : undefined;
        const incoming = await this.exchange(state.delivery ?? { outgoing: sending });
        if (sending) this.posted = true;
        const changed = !!state.delivery || !!incoming;
        delete state.delivery;
        if (incoming) {
            const outgoing = await this.receive(incoming);
            state.delivery = { consumed: incoming.id, outgoing };
        }
        if (changed) await this.disk.save(state);
    }
}
