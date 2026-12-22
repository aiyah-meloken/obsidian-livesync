import { describe, expect, it } from "vitest";
import { change, project, type Entry, guardPath } from "./delta";

const file = (path: string, text: string | null, identity = path): Entry => ({
    path,
    data: text === null ? null : Buffer.from(text).toString("base64"),
    identity,
});

describe("DeepSpeak incremental projection", () => {
    it("reuses unchanged LiveSync chunks between distant edits, including UTF-8", async () => {
        const text = Array.from({ length: 5000 }, (_, i) => "笔记 " + i + " 逐段测试\n").join("");
        const next = text.replace(" 42 ", " 📝42 ").replace(" 4801 ", " 4802 ");
        const base = [file("a.md", text)];
        const target = [file("a.md", next)];
        const delta = (await change(base, target))!;
        expect(delta.kind).toBe("write");
        expect(delta.edits!.length).toBe(2);
        expect(JSON.stringify(delta).length).toBeLessThan(500);
        expect(await project(base, delta)).toEqual(target);
        await expect(project(base, { ...delta, after: "corrupt" })).rejects.toThrow();
        await expect(project([file("a.md", "local")], delta)).rejects.toThrow();
    });

    it("moves a whole folder in one operation and protects offline additions on delete", async () => {
        const tree = [file("a", null), file("a/child", null), file("a/child/1.md", "a"), file("a/2.md", "b")];
        const moved = tree.map((e) => ({ ...e, path: "b" + e.path.slice(1) }));
        const mv = (await change(tree, moved))!;
        expect(mv.kind).toBe("move");
        expect(JSON.stringify(mv)).not.toContain("child");
        expect((await project(tree, mv)).map((e) => e.path).sort()).toEqual(moved.map((e) => e.path).sort());
        const del = (await change(moved, []))!;
        expect(del.kind).toBe("remove");
        expect(await project(moved, del)).toEqual([]);
        await expect(project([...moved, file("b/new.md", "different")], del)).rejects.toThrow();
        await expect(project([...tree, file("b", null)], mv)).rejects.toThrow();
    });

    it("supports create, empty files, binary content and missing parents", async () => {
        const tree = [file("folder", null), file("folder/笔记.md", ""), { ...file("data.bin", ""), data: "AP8AAQ==" }];
        let state: Entry[] = [];
        for (let i = 0; i < 3; i++) state = await project(state, (await change(state, tree))!);
        expect(await change(state, tree)).toBeUndefined();
        await expect(project([], (await change([tree[0]], tree.slice(0, 2)))!)).rejects.toThrow();
    });

    it.each(["", "/", "../x", "ok/../../out", "x\\x", ".obsidian/x", "a/./b", "a//b", "c:/x", "a/.git", "a/b."])(
        "rejects %s",
        (path) => {
            expect(() => guardPath(path)).toThrow();
        }
    );
});
