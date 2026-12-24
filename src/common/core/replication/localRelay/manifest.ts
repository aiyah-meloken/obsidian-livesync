/** Pairing commitments. Only per-file metadata stays resident between passes. */
export interface FileRecord {
    source: string;
    path: string;
    type: "plain" | "newnote";
    size: number;
    digest: string;
    key: string;
    ctime: number;
    mtime: number;
}
export interface Manifest {
    files: FileRecord[];
    root: string;
    bytes: number;
}

const utf8 = new TextEncoder();
export async function sha256(data: Uint8Array<ArrayBuffer>): Promise<string> {
    const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    return Array.from(sum, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function commitment(fields: unknown) {
    return sha256(utf8.encode(JSON.stringify(fields)));
}

function checkTime(t: number) {
    if (!Number.isFinite(t) || Math.abs(t) > 8640000000000000) throw new Error("Invalid file timestamp.");
    return t;
}

export async function fingerprint(
    source: string,
    type: FileRecord["type"],
    data: Uint8Array<ArrayBuffer>,
    times: Pick<FileRecord, "ctime" | "mtime">
): Promise<FileRecord> {
    const path = source.normalize("NFC");
    if (
        /[\\:\0]/.test(path) ||
        path.split("/").some((part) => !part || part === "." || part === "..") ||
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(utf8.encode(path)) !== path
    ) {
        throw new Error("Cannot pair an invalid or ambiguous path: " + source);
    }
    return {
        path,
        source,
        type,
        size: data.byteLength,
        digest: await sha256(data),
        key: await sha256(utf8.encode(path)),
        ctime: checkTime(times.ctime),
        mtime: checkTime(times.mtime),
    };
}

function compareBytes(a: Uint8Array, b: Uint8Array) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
}

function identity(f: FileRecord) {
    return [f.path, f.type, f.size, f.digest] as const;
}

export async function summariseFiles(records: AsyncIterable<FileRecord> | Iterable<FileRecord>): Promise<Manifest> {
    const indexed = [];
    const seen = new Set<string>();
    let bytes = 0;
    for await (const f of records) {
        const key = f.path.toLowerCase().normalize("NFC");
        if (seen.has(key)) throw new Error("Case or Unicode collision: " + f.path);
        seen.add(key);
        bytes += f.size;
        indexed.push({ f, order: utf8.encode(f.path) });
    }
    const files = indexed.sort((a, b) => compareBytes(a.order, b.order)).map((r) => r.f);
    return { files, bytes, root: await commitment(files.map(identity)) };
}

// File times may contain fractional milliseconds on one of the hosts.
export function encodeTimes(files: FileRecord[]) {
    const buf = new Uint8Array(files.length * 16);
    const view = new DataView(buf.buffer);
    files.forEach((f, i) => {
        view.setFloat64(i * 16, checkTime(f.ctime), true);
        view.setFloat64(i * 16 + 8, checkTime(f.mtime), true);
    });
    return buf;
}

export function decodeTimes(data: Uint8Array, count: number) {
    if (!Number.isSafeInteger(count) || count < 0 || data.byteLength !== 16 * count)
        throw new Error("Invalid timestamp table length.");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return Array.from({ length: count }, (_, i) => ({
        ctime: checkTime(view.getFloat64(i * 16, true)),
        mtime: checkTime(view.getFloat64(i * 16 + 8, true)),
    }));
}

export type RangeDescriptor = { kind: "branches"; hashes: string[] } | { kind: "leaves"; entries: [string, string][] };

// Partition by path hash so one missing file never shifts the following ranges.
export async function describeRange(files: FileRecord[], prefix: string, branch = false): Promise<RangeDescriptor> {
    if (!/^[0-9a-f]{0,63}$/.test(prefix)) throw new Error("Invalid comparison range.");
    const subset = files.filter((f) => f.key.startsWith(prefix));
    if (!branch && subset.length <= 32)
        return {
            kind: "leaves",
            entries: await Promise.all(
                subset.map(async (f) => [f.path, await commitment(identity(f))] as [string, string])
            ),
        };
    const rows = Array.from({ length: 16 }, () => [] as ReturnType<typeof identity>[]);
    for (const f of subset) rows[parseInt(f.key[prefix.length], 16)].push(identity(f));
    return { kind: "branches", hashes: await Promise.all(rows.map(commitment)) };
}

export function compareLeaves(a: RangeDescriptor, b: RangeDescriptor) {
    if (a.kind !== "leaves" || b.kind !== "leaves") throw new Error("Expected comparison leaves.");
    const local = new Map(a.entries),
        peer = new Map(b.entries);
    return {
        changed: [...local.keys()].filter((p) => peer.has(p) && peer.get(p) !== local.get(p)),
        local: [...local.keys()].filter((p) => !peer.has(p)),
        peer: [...peer.keys()].filter((p) => !local.has(p)),
    };
}
