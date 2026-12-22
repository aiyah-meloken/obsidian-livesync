import { splitPiecesRabinKarp } from "@vrtmrz/livesync-commonlib/compat/string_and_binary/chunks";

/** Paths are relative to one selected root. A null body denotes a directory.
 * File-system identities are local rename hints and never leave the device. */
export type Entry = { path: string; data: string | null; identity: string };
type Edit = [offset: number, removed: number, addedBase64: string];
export type Delta = {
    kind: "write" | "mkdir" | "move" | "remove";
    path: string;
    base: string | null;
    to?: string;
    after?: string;
    edits?: Edit[];
};

const maxFile = 8 * 1024 * 1024;

export function guardPath(path: string) {
    if (
        typeof path !== "string" ||
        path.length > 1024 ||
        path
            .split("/")
            .some(
                (part) =>
                    !part ||
                    part.startsWith(".") ||
                    /[.: ]$|[\\:*?"<>|]/.test(part) ||
                    Array.from(part).some((c) => c.charCodeAt(0) < 32)
            )
    )
        throw Error("Unsafe relative path");
}
export const inside = (root: string, path: string) => path === root || path.startsWith(root + "/");
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const order = (a: Entry, b: Entry) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const hasParent = (tree: Entry[], path: string) =>
    !parent(path) || tree.some((e) => e.path === parent(path) && e.data === null);

async function digest(text: string) {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

/** A relative subtree digest protects *all* children but costs one hash on the link. */
async function revision(tree: Entry[], root: string) {
    const items = tree.filter((e) => inside(root, e.path)).sort(order);
    if (!items.length) return null;
    return digest(JSON.stringify(items.map((e) => [e.path.slice(root.length), e.data])));
}

// Run the upstream splitter in byte-preserving mode, including for Markdown with a BOM.
async function pieces(raw: string) {
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    const split = await splitPiecesRabinKarp(new Blob([bytes]), 32768, true, 128);
    const parts: { value: string; start: number; end: number }[] = [];
    let start = 0;
    for await (const value of split()) {
        const end = start + atob(value).length;
        parts.push({ value, start, end });
        start = end;
    }
    if (start !== raw.length) throw Error("Incomplete split");
    return parts;
}

async function edits(before: string, after: string): Promise<Edit[]> {
    const a = atob(before),
        b = atob(after);
    if (Math.max(a.length, b.length) > maxFile) throw Error("File exceeds prototype limit");
    const output: Edit[] = [];
    let i = 0,
        j = 0;
    // Matching chunks are anchors. Trim common bytes within gaps to keep single keystrokes small.
    function gap(oldEnd: number, newEnd: number) {
        while (i < oldEnd && j < newEnd && a[i] === b[j]) {
            i++;
            j++;
        }
        while (i < oldEnd && j < newEnd && a[oldEnd - 1] === b[newEnd - 1]) {
            oldEnd--;
            newEnd--;
        }
        if (oldEnd !== i || newEnd !== j) output.push([i, oldEnd - i, btoa(b.slice(j, newEnd))]);
    }
    if (a && b) {
        const index = new Map<string, { start: number; end: number }[]>();
        for (const block of await pieces(a)) {
            const queue = index.get(block.value) ?? [];
            queue.push(block);
            index.set(block.value, queue);
        }
        for (const block of await pieces(b)) {
            const queue = index.get(block.value);
            while (queue?.length && queue[0].start < i) queue.shift();
            const match = queue?.shift();
            if (!match) continue;
            gap(match.start, block.start);
            i = match.end;
            j = block.end;
        }
    }
    gap(a.length, b.length);
    return output;
}

function patch(before: string, changes: Edit[]) {
    const raw = atob(before);
    const parts: string[] = [];
    let cursor = 0,
        size = raw.length;
    if (!Array.isArray(changes) || changes.length > 65536) throw Error("Invalid edit list");
    for (const [offset, remove, base64] of changes) {
        if (
            !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(remove) ||
            remove < 0 ||
            offset < cursor ||
            offset + remove > raw.length ||
            typeof base64 !== "string"
        )
            throw Error("Invalid edit");
        const bytes = atob(base64);
        size += bytes.length - remove;
        if (size > maxFile) throw Error("File exceeds prototype limit");
        parts.push(raw.slice(cursor, offset), bytes);
        cursor = offset + remove;
    }
    parts.push(raw.slice(cursor));
    return btoa(parts.join(""));
}

/** Plan the next operation against the tree after previously staged operations. */
export async function change(base: Entry[], current: Entry[], locked: string[] = []): Promise<Delta | undefined> {
    if (locked.length) {
        // Freeze a disputed path. If a parent disappears, protect the entire missing subtree.
        const frozen = [...locked];
        const names = new Set(current.map((e) => e.path));
        for (const e of base) if (!names.has(e.path) && locked.some((p) => inside(e.path, p))) frozen.push(e.path);
        const allowed = (e: Entry) => !frozen.some((p) => inside(p, e.path));
        base = base.filter(allowed);
        current = current.filter(allowed);
    }
    const old = new Map(base.map((e) => [e.path, e]));
    const next = new Map(current.map((e) => [e.path, e]));
    const missing = base.filter((e) => !next.has(e.path)).sort(order);
    const added = current.filter((e) => !old.has(e.path)).sort(order);
    for (const from of missing) {
        const same = added.find(
            (e) => (from.data === null) === (e.data === null) && e.identity && e.identity === from.identity
        );
        const dest = same ?? added.find((e) => from.data !== null && e.data === from.data);
        if (dest && hasParent(base, dest.path) && !inside(from.path, dest.path)) {
            return { kind: "move", path: from.path, to: dest.path, base: await revision(base, from.path) };
        }
    }
    for (const e of added) {
        if (e.data === null && hasParent(base, e.path)) return { kind: "mkdir", path: e.path, base: null };
    }
    for (const e of [...base].sort(order)) {
        const now = next.get(e.path);
        if (!now || (now.data === null) !== (e.data === null)) {
            return { kind: "remove", path: e.path, base: await revision(base, e.path) };
        }
    }
    for (const e of [...current].sort(order)) {
        const prior = old.get(e.path);
        if (e.data === null || prior?.data === e.data) continue;
        return {
            kind: "write",
            path: e.path,
            base: await revision(base, e.path),
            after: await digest(e.data),
            edits: await edits(prior?.data ?? "", e.data),
        };
    }
}

export async function project(tree: Entry[], d: Delta): Promise<Entry[]> {
    guardPath(d.path);
    const source = tree.find((e) => e.path === d.path);
    if (!hasParent(tree, d.path) || d.base !== (await revision(tree, d.path))) throw Error("Base changed");
    const rest = tree.filter((e) => !inside(d.path, e.path));
    if (d.kind === "remove" && source) return rest;
    if (d.kind === "mkdir" && !source) return [...rest, { path: d.path, data: null, identity: "" }];
    if (d.kind === "move" && source && d.to) {
        const to = d.to;
        guardPath(to);
        if (inside(d.path, to) || !hasParent(tree, to) || tree.some((e) => inside(to, e.path)))
            throw Error("Occupied destination");
        return tree.map((e) => (inside(d.path, e.path) ? { ...e, path: to + e.path.slice(d.path.length) } : e));
    }
    if (d.kind === "write" && source?.data !== null && d.edits) {
        const data = patch(source?.data ?? "", d.edits);
        if ((await digest(data)) !== d.after) throw Error("Content mismatch");
        return [...rest, { path: d.path, data, identity: source?.identity ?? "" }];
    }
    throw Error("Invalid change");
}
