import { expect, it } from "vitest";
import { summariseFiles, fingerprint, decodeTimes, encodeTimes, compareLeaves, describeRange } from "./manifest";

const plain = (name: string, s = "sample") =>
    fingerprint(name, "plain", new TextEncoder().encode(s), { ctime: 10.5, mtime: 32 });
it("orders UTF-8 identities, preserves the raw source path, and excludes times", async () => {
    const files = await Promise.all([plain("阅读.md"), plain("a/e\u0301.md"), plain("z.md", "")]);
    const a = await summariseFiles(files);
    const b = await summariseFiles(
        files
            .slice()
            .reverse()
            .map((f) => ({ ...f, mtime: 80 }))
    );
    expect(a.root).toBe(b.root);
    expect(a.files.map((f) => f.path)).toEqual(["a/é.md", "z.md", "阅读.md"]);
    expect(a.files[0].source).toBe("a/e\u0301.md");
    expect(a.bytes).toBe(12);
    const time = encodeTimes(a.files);
    expect(time.byteLength).toBe(48);
    expect(decodeTimes(time, 3)).toEqual(Array(3).fill({ ctime: 10.5, mtime: 32 }));
    expect(() => decodeTimes(time, 4)).toThrow();
    new DataView(time.buffer).setFloat64(0, NaN, true);
    expect(() => decodeTimes(time, 3)).toThrow();
});

it("uses exact bytes for same size edits, BOM, newlines and empty content", async () => {
    const variants = ["", "AB", "AC", "A\nB", "A\r\nB", "\ufeffAB"];
    const roots = await Promise.all(
        variants.map(async (text) => (await summariseFiles([await plain("a.md", text)])).root)
    );
    expect(new Set(roots).size).toBe(variants.length);
    expect((await summariseFiles([])).root).not.toBe(roots[0]);
});
it("fails closed on ambiguous or invalid paths", async () => {
    for (const [a, b] of [
        ["x.md", "X.md"],
        ["é.md", "e\u0301.md"],
        ["a", "a"],
        ["p/q", "../q"],
        ["p/q", "p\\q"],
        ["./t", "x"],
    ]) {
        await expect(Promise.all([plain(a), plain(b)]).then((files) => summariseFiles(files))).rejects.toThrow();
    }
});
it("can locate missing and differing files without disclosing bodies", async () => {
    const a = await summariseFiles(await Promise.all([plain("a.md", "secret contents"), plain("b.md"), plain("c.md")]));
    const b = await summariseFiles(await Promise.all([plain("a.md"), plain("b.md"), plain("d.md")]));
    const left = await describeRange(a.files, ""),
        right = await describeRange(b.files, "");
    expect(JSON.stringify(left)).not.toContain("secret contents");
    expect(compareLeaves(left, right)).toEqual({ changed: ["a.md"], local: ["c.md"], peer: ["d.md"] });
    const many = await summariseFiles(
        await Promise.all(Array.from({ length: 500 }, (_, i) => plain("note-" + i + ".md")))
    );
    const top = await describeRange(many.files, "");
    expect(top.kind).toBe("branches");
    expect(JSON.stringify(top)).not.toContain("note-");
    await expect(describeRange(many.files, "xx")).rejects.toThrow();
});
