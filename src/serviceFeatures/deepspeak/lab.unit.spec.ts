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
            const exchange: Exchange = async ({ outgoing, consumed }) => {
                if (outgoing && !mail[1 - index].some((p) => p.id === outgoing.id)) mail[1 - index].push(outgoing);
                if (consumed === mail[index][0]?.id) mail[index].shift();
                return mail[index][0] ?? null;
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
});
