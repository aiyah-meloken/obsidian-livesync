import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { type LabDisk, labDiskClass } from "./lab";
import { Peer, type Exchange, type Packet } from "./peer";

const Disk = labDiskClass(fs, path, ".obsidian");

describe("isolated DeepSpeak pair", () => {
    let root: string;
    let dirs: string[];
    let peers: Peer[];
    let disks: LabDisk[];
    let mail: Packet[][];
    let routes: Exchange[];

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "run-"));
        dirs = ["vault-a", "vault-b"].map((v) => path.join(root, v));
        peers = [];
        disks = [];
        routes = [];
        mail = [[], []];
        for (const [index, dir] of dirs.entries()) {
            await fs.mkdir(path.join(dir, ".obsidian"), { recursive: true });
            await fs.mkdir(path.join(dir, "Shared"));
            await fs.mkdir(path.join(root, "state-" + index));
            await fs.writeFile(path.join(dir, "Shared/a.md"), "before");
            await fs.writeFile(path.join(dir, "private.md"), "private-" + index);
            const disk = await Disk.open(root, dir);
            disks.push(disk);
            const seen = new Set<string>();
            const exchange: Exchange = async ({ enqueue = [], consume = [], track = [] }) => {
                for (const p of enqueue) {
                    if (!seen.has(p.id)) mail[1 - index].push(p);
                    seen.add(p.id);
                }
                mail[index] = mail[index].filter((p) => !consume.includes(p.id));
                return { incoming: mail[index].slice(0, 128), delivered: track.filter((id) => seen.has(id)) };
            };
            routes.push(exchange);
            await disk.seed();
            peers.push(await Peer.open(disk, exchange));
        }
    });
    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it("requires explicit baseline, survives restart before ACK and does not send other folders", async () => {
        await expect(disks[0].seed()).rejects.toThrow();
        await fs.writeFile(path.join(dirs[0], "private.md"), "different");
        await peers[0].step();
        expect(mail[1]).toHaveLength(0);
        await fs.writeFile(path.join(dirs[0], "Shared/a.md"), "after");
        await peers[0].step();
        expect(peers[0].pending).toBe(true);
        peers[0] = await Peer.open(disks[0], routes[0]);
        for (let n = 0; n < 5; n++) for (const peer of peers) await peer.step();
        expect(peers.map((p) => p.pending)).toEqual([false, false]);
        expect(await fs.readFile(path.join(dirs[1], "Shared/a.md"), "utf8")).toBe("after");
        expect(await fs.readFile(path.join(dirs[1], "private.md"), "utf8")).toBe("private-1");
        expect(mail).toEqual([[], []]);
    });
    it("refuses other vaults, a missing scope and symlinks", async () => {
        await expect(Disk.open(root, path.join(root, "other"))).rejects.toThrow();
        await fs.symlink("../private.md", path.join(dirs[0], "Shared/link.md"));
        await expect(disks[0].scan()).rejects.toThrow();
        await fs.rename(path.join(dirs[1], "Shared"), path.join(dirs[1], "moved"));
        await expect(peers[1].step()).rejects.toThrow();
        expect(mail).toEqual([[], []]);
    });
    it("does not overwrite simultaneous changes and keeps the rejected operation", async () => {
        for (const [i, dir] of dirs.entries()) await fs.writeFile(path.join(dir, "Shared/a.md"), "version" + i);
        for (let n = 0; n < 6; n++) for (const peer of peers) await peer.step();
        for (const [i, dir] of dirs.entries()) {
            expect(await fs.readFile(path.join(dir, "Shared/a.md"), "utf8")).toBe("version" + i);
            expect(peers[i].blocked).toBe(true);
            expect((await Peer.open(disks[i], routes[i])).blocked).toBe(true);
        }
    });

    it("keeps the sequence intact after an oversize change", async () => {
        const name = path.join(dirs[0], "Shared", "large.md");
        await fs.writeFile(name, "x".repeat(1600000));
        await expect(peers[0].step()).rejects.toThrow("mailbox limit");
        expect(mail[1]).toHaveLength(0);
        await fs.writeFile(name, "fits");
        for (let n = 0; n < 5; n++) for (const peer of peers) await peer.step();
        expect(peers.map((p) => p.blocked)).toEqual([false, false]);
        expect(await fs.readFile(path.join(dirs[1], "Shared/large.md"), "utf8")).toBe("fits");
    });

    it("keeps changes on different paths made before either side has received a receipt", async () => {
        await fs.writeFile(path.join(dirs[0], "Shared/new.md"), "from a");
        await fs.writeFile(path.join(dirs[1], "Shared/a.md"), "from b");
        for (let n = 0; n < 7; n++) for (const peer of peers) await peer.step();
        expect(peers.map((p) => p.blocked || p.pending)).toEqual([false, false]);
        expect(await fs.readFile(path.join(dirs[1], "Shared/new.md"), "utf8")).toBe("from a");
        expect(await fs.readFile(path.join(dirs[0], "Shared/a.md"), "utf8")).toBe("from b");
    });

    const name = (side: number, relative: string) => path.join(dirs[side], "Shared", relative);
    async function drain() {
        for (let i = 0; i < 8; i++) for (const peer of peers) await peer.step();
        expect(peers.every((p) => !p.pending)).toBe(true);
        expect(mail).toEqual([[], []]);
    }

    it("opens without a service and compacts only the unsent history across restarts", async () => {
        let peer = await Peer.open(disks[0]);
        for (let n = 0; n < 100; n++) {
            if (n % 10 === 0) peer = await Peer.open(disks[0]);
            await fs.writeFile(name(0, "a.md"), "revision " + n);
            await peer.capture();
            expect(peer.counts.local).toBe(1);
        }
        await fs.writeFile(name(0, "temporary.md"), "temporary");
        await peer.capture();
        await fs.unlink(name(0, "temporary.md"));
        await fs.rename(name(0, "a.md"), name(0, "middle.md"));
        await peer.capture();
        await fs.rename(name(0, "middle.md"), name(0, "last.md"));
        await peer.capture();
        expect(peer.counts.local).toBe(2);
        const queued = await disks[0].load();
        expect(queued.queue.map((q) => JSON.parse(q.packet.body).seq)).toEqual([1, 2]);
        expect(JSON.stringify(queued.queue)).not.toContain("temporary.md");
        expect(JSON.stringify(queued.queue)).not.toContain("middle.md");
        await peer.flush(routes[0]);
        peers[0] = await Peer.open(disks[0], routes[0]);
        await drain();
        expect(await fs.readFile(name(1, "last.md"), "utf8")).toBe("revision 99");
    }, 30000);

    it("forgets reverted drafts without leaving a gap in sequence numbers", async () => {
        await fs.writeFile(name(0, "a.md"), "draft");
        await peers[0].capture();
        await fs.writeFile(name(0, "a.md"), "before");
        await peers[0].capture();
        expect(peers[0].pending).toBe(false);
        await fs.writeFile(name(0, "new.md"), "only this");
        await drain();
        expect(peers[0].counts.applied).toBe(1);
        expect(await fs.readFile(name(1, "new.md"), "utf8")).toBe("only this");
    });

    it("retries an uncertain handoff byte for byte while later offline saves coalesce", async () => {
        const lost: Exchange = async (submission) => {
            await routes[0](submission);
            throw Error("lost response");
        };
        const peer = await Peer.open(disks[0], lost);
        await fs.writeFile(name(0, "a.md"), "sent");
        await expect(peer.step()).rejects.toThrow("lost response");
        const sent = { ...mail[1][0] };
        for (let i = 1; i <= 6; i++) {
            const reopened = await Peer.open(disks[0], lost);
            await fs.writeFile(name(0, "a.md"), "latest " + i);
            await expect(reopened.step()).rejects.toThrow("lost response");
            const queued = (await disks[0].load()).queue;
            expect(queued).toHaveLength(2);
            expect(queued[0].packet).toEqual(sent);
            expect(mail[1]).toEqual([sent]);
        }
        peers[0] = await Peer.open(disks[0], routes[0]);
        await drain();
        expect(peers[0].counts.applied).toBe(2);
        expect(await fs.readFile(name(1, "a.md"), "utf8")).toBe("latest 6");
    });

    it("queues 100 edits without HTTP, survives restart, hands off without a single remote ACK", async () => {
        const offline = await Peer.open(disks[0], async () => {
            throw Error("offline");
        });
        for (let n = 0; n < 100; n++) await fs.writeFile(name(0, "n" + n + ".md"), "body" + n);
        await expect(offline.step()).rejects.toThrow("offline");
        expect(offline.counts.local).toBe(100);
        peers[0] = await Peer.open(disks[0], routes[0]);
        await peers[0].step(false);
        expect(mail[1].length).toBe(100);
        expect(peers[0].counts.applied).toBe(0);
        await peers[0].step(false);
        expect(peers[0].counts.delivered).toBe(100);
        await drain();
        expect(peers[0].counts.applied).toBe(100);
        expect(await fs.readFile(name(1, "n99.md"), "utf8")).toBe("body99");
    }, 30000);

    it("captures later changes while HTTP is pending, including a rename then another edit", async () => {
        let release = () => {};
        const slow = new Promise<void>((r) => {
            release = r;
        });
        const peer = await Peer.open(disks[0], async (submission) => {
            await slow;
            return routes[0](submission);
        });
        await fs.writeFile(name(0, "a.md"), "one");
        await peer.capture();
        const handingOff = peer.flush();
        await fs.rename(name(0, "a.md"), name(0, "b.md"));
        await peer.capture();
        await fs.appendFile(name(0, "b.md"), " two");
        await peer.capture();
        expect(peer.counts.local).toBe(3);
        release();
        await handingOff;
        peers[0] = await Peer.open(disks[0], routes[0]);
        await drain();
        expect(await fs.readFile(name(1, "b.md"), "utf8")).toBe("one two");
        expect(peers[0].counts.applied).toBe(3);
    });

    it("replays a lost handoff response with stable IDs and does not echo an already applied item", async () => {
        let lost = true;
        const flaky: Exchange = async (sub) => {
            const reply = await routes[0](sub);
            if (lost) {
                lost = false;
                throw Error("lost response");
            }
            return reply;
        };
        peers[0] = await Peer.open(disks[0], flaky);
        await fs.writeFile(name(0, "a.md"), "only once");
        await expect(peers[0].step()).rejects.toThrow("lost response");
        const request = mail[1][0];
        await peers[1].step();
        const before = await fs.stat(name(1, "a.md"));
        for (const i of [0, 1]) peers[i] = await Peer.open(disks[i], routes[i]);
        await drain();
        mail[1].push(request);
        await drain();
        expect((await fs.stat(name(1, "a.md"))).ino).toBe(before.ino);
        expect(peers[0].counts.applied).toBe(1);
        expect(peers[1].counts.applied).toBe(0);
        expect(peers.some((p) => p.blocked)).toBe(false);
    });

    it("isolates delete versus edit and advances unrelated paths through the conflict after restart", async () => {
        await fs.unlink(name(0, "a.md"));
        await fs.writeFile(name(1, "a.md"), "keep this offline version");
        await fs.writeFile(name(0, "z.md"), "separate");
        for (const peer of peers) await peer.capture();
        await drain();
        for (const i of [0, 1]) peers[i] = await Peer.open(disks[i], routes[i]);
        await fs.writeFile(name(1, "z.md"), "still works");
        await drain();
        expect(peers.every((p) => p.blocked)).toBe(true);
        await expect(fs.stat(name(0, "a.md"))).rejects.toThrow();
        expect(await fs.readFile(name(1, "a.md"), "utf8")).toBe("keep this offline version");
        expect(await fs.readFile(name(0, "z.md"), "utf8")).toBe("still works");
    });

    it("treats identical offline saves as equivalent without a second write", async () => {
        for (const i of [0, 1]) {
            await fs.writeFile(name(i, "a.md"), "identical");
            await peers[i].capture();
        }
        await drain();
        expect(peers.every((p) => !p.blocked && p.counts.applied === 1)).toBe(true);
    });

    it("recovers when a process stops after the file rename but before the application checkpoint", async () => {
        await fs.writeFile(name(0, "a.md"), "saved once");
        await peers[0].step();
        const apply = disks[1].apply.bind(disks[1]);
        disks[1].apply = async (d) => {
            await apply(d);
            throw Object.assign(new Error("restart after rename"), { code: "EIO" });
        };
        await expect(peers[1].flush()).rejects.toThrow("restart after rename");
        const inode = (await fs.stat(name(1, "a.md"))).ino;
        const disk = await Disk.open(root, dirs[1]);
        peers[1] = await Peer.open(disk, routes[1]);
        await peers[1].flush();
        await drain();
        expect(peers.some((p) => p.blocked)).toBe(false);
        expect(peers[0].counts.applied).toBe(1);
        expect((await fs.stat(name(1, "a.md"))).ino).toBe(inode);
    });

    it("queues across HTTP batch boundaries and reopens with missing earlier receipts", async () => {
        for (let i = 0; i < 135; i++) await fs.writeFile(name(0, "batch-" + i + ".md"), "data" + i);
        await peers[0].step();
        expect(peers[0].counts.local).toBe(7);
        expect(mail[1]).toHaveLength(128);
        await peers[0].flush();
        expect(mail[1]).toHaveLength(135);
        await peers[1].flush();
        await peers[1].flush();
        const first = mail[0].shift()!;
        await peers[0].flush();
        expect(peers[0].counts.applied).toBe(0);
        peers[0] = await Peer.open(disks[0], routes[0]);
        mail[0].push(first);
        await drain();
        expect(peers[0].counts.applied).toBe(135);
        expect(peers.some((p) => p.blocked)).toBe(false);
    }, 30000);

    it("combines matching offline folder creations with distinct new children", async () => {
        for (const i of [0, 1]) {
            await fs.mkdir(name(i, "共同/资料"), { recursive: true });
            await fs.writeFile(name(i, "共同/资料/" + i + ".md"), "body" + i);
            await peers[i].capture();
        }
        await peers[0].flush();
        await peers[1].flush();
        peers[1] = await Peer.open(disks[1], routes[1]);
        await drain();
        expect(peers.some((p) => p.blocked)).toBe(false);
        for (const i of [0, 1])
            expect(await fs.readFile(name(i, "共同/资料/" + (1 - i) + ".md"), "utf8")).toBe("body" + (1 - i));
    });

    it("keeps both sides when they independently choose the same destination for different sources", async () => {
        for (const i of [0, 1]) await fs.writeFile(name(i, "second.md"), "other");
        for (const peer of peers) await peer.capture();
        await drain();
        await fs.rename(name(0, "a.md"), name(0, "dest.md"));
        await fs.rename(name(1, "second.md"), name(1, "dest.md"));
        for (const peer of peers) await peer.capture();
        await drain();
        expect(peers.every((p) => p.blocked)).toBe(true);
        expect(await fs.readFile(name(0, "dest.md"), "utf8")).toBe("before");
        expect(await fs.readFile(name(1, "dest.md"), "utf8")).toBe("other");
    });
});
