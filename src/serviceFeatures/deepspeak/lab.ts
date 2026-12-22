/** Desktop-only test adapter. It cannot initialise a baseline from the plug-in. */
import { type Entry, type Delta, guardPath, project, inside } from "./delta";
import type { Checkpoint } from "./peer";

export type LabDisk = Awaited<ReturnType<ReturnType<typeof labDiskClass>["open"]>>;
export function labDiskClass(
    fs: typeof import("node:fs/promises"),
    path: typeof import("node:path"),
    configDir: string
) {
    async function exactDir(dir: string) {
        if ((await fs.realpath(dir)) !== dir || !(await fs.lstat(dir)).isDirectory())
            throw Error("Unsafe lab directory");
    }

    async function exists(file: string) {
        try {
            await fs.lstat(file);
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }

    class LabDisk {
        private readonly checkpoint: string;

        private constructor(
            private readonly scope: string,
            readonly state: string
        ) {
            this.checkpoint = path.join(state, "checkpoint.json");
        }

        static async open(run: string, vault: string) {
            if (!path.isAbsolute(run) || !/^run-[a-zA-Z0-9_-]+$/.test(path.basename(run))) throw Error("Not a lab run");
            const side = ["vault-a", "vault-b"].findIndex((name) => path.join(run, name) === vault);
            if (side < 0) throw Error("Unpaired vault");
            const state = path.join(run, "state-" + side);
            const scope = path.join(vault, "Shared");
            for (const dir of [run, vault, path.join(vault, configDir), scope, state]) await exactDir(dir);
            return new LabDisk(scope, state);
        }

        async scan() {
            await exactDir(this.scope);
            const entries: Entry[] = [];
            const seen = new Set<string>();
            const walk = async (prefix: string) => {
                for (const name of await fs.readdir(path.join(this.scope, prefix))) {
                    const relative = prefix + name;
                    guardPath(relative);
                    const key = relative.normalize("NFC").toLowerCase();
                    if (seen.has(key)) throw Error("Ambiguous path");
                    seen.add(key);
                    const absolute = path.join(this.scope, relative);
                    const stat = await fs.lstat(absolute, { bigint: true });
                    if (
                        stat.isSymbolicLink() ||
                        !(stat.isDirectory() || stat.isFile()) ||
                        (stat.isFile() && stat.nlink !== BigInt(1))
                    )
                        throw Error("Links and special files are out of scope");
                    if (stat.size > BigInt(8388608)) throw Error("File exceeds prototype limit");
                    const data = stat.isDirectory() ? null : await fs.readFile(absolute, "base64");
                    entries.push({ path: relative, data, identity: [stat.dev, stat.ino, stat.birthtimeNs].join("-") });
                    if (stat.isDirectory()) await walk(relative + "/");
                }
            };
            await walk("");
            return entries;
        }

        async seed() {
            const baseline = await this.scan();
            await fs.writeFile(
                this.checkpoint,
                JSON.stringify({
                    baseline,
                    sequence: 0,
                    received: 0,
                    applied: 0,
                    conflicts: [],
                    locked: [],
                    queue: [],
                    recent: [],
                }),
                {
                    flag: "wx",
                    mode: 0o600,
                }
            );
        }

        async load(): Promise<Checkpoint> {
            await exactDir(this.state);
            if (!(await fs.lstat(this.checkpoint)).isFile()) throw Error("Missing baseline");
            return JSON.parse(await fs.readFile(this.checkpoint, "utf8")) as Checkpoint;
        }

        async save(state: Checkpoint) {
            await exactDir(this.state);
            const temp = this.checkpoint + "." + crypto.randomUUID();
            await fs.writeFile(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
            await fs.rename(temp, this.checkpoint);
        }

        async apply(delta: Delta, replayTarget?: Entry[]) {
            // Validate both the local tree and the proposed projection before mutating the selected root.
            await exactDir(this.state);
            const snapshot = await this.scan();
            if (replayTarget) {
                // A previous process may have renamed the file just before it stopped.
                const affected = (entries: Entry[]) =>
                    new Map(
                        entries
                            .filter((e) => inside(delta.path, e.path) || (delta.to && inside(delta.to, e.path)))
                            .map((e) => [e.path, e.data])
                    );
                const desired = affected(replayTarget);
                const current = affected(snapshot);
                if (current.size === desired.size && [...desired].every(([p, body]) => current.get(p) === body))
                    return snapshot;
            }
            const result = await project(snapshot, delta);
            const target = path.join(this.scope, delta.path);
            const backup = path.join(this.state, "previous-" + crypto.randomUUID());
            const dest = delta.kind === "move" && delta.to ? path.join(this.scope, delta.to) : target;
            if ((delta.kind === "move" || delta.base === null) && (await exists(dest)))
                throw Error("Destination exists");
            if (delta.kind === "move") {
                await fs.rename(target, dest);
            } else if (delta.kind === "remove") {
                await fs.rename(target, backup);
            } else if (delta.kind === "mkdir") {
                await fs.mkdir(target);
            } else {
                const body = result.find((e) => e.path === delta.path)?.data;
                if (typeof body !== "string") throw Error("Missing body");
                const temp = path.join(this.state, "incoming-" + crypto.randomUUID());
                await fs.writeFile(temp, body, { encoding: "base64", flag: "wx", mode: 0o600 });
                if (delta.base !== null) {
                    await fs.copyFile(target, backup, fs.constants.COPYFILE_EXCL);
                    if ((await fs.readFile(backup, "base64")) !== snapshot.find((e) => e.path === delta.path)?.data)
                        throw Error("Concurrent edit");
                    await fs.rename(temp, target);
                } else {
                    await fs.link(temp, target);
                    await fs.unlink(temp);
                }
            }
            return this.scan();
        }
    }

    return LabDisk;
}
