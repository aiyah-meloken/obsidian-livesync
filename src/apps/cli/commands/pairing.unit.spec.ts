import { fs, os, path } from "@vrtmrz/livesync-commonlib/node";
import { ExistingCopyState } from "@/apps/cli/runtimeState";
import { expect, it } from "vitest";
import { getVaultSyncMode, scansVaultOnStartup } from "./vaultSyncModes";

it("locks a pending pair to its database, Vault, settings, owner and session before any scan", () => {
    const db = fs.mkdtempSync(path.join(os.tmpdir(), "pair-"));
    try {
        const vault = path.join(db, "notes");
        const file = path.join(db, "settings.json");
        const pair = { command: "pair-existing" as const, vaultPath: vault, commandArgs: [] };
        const state = new ExistingCopyState(db, vault, file);
        expect(state.prepare(pair)).toBe(false);
        const owner = "a".repeat(64);
        const nonce = "b".repeat(32);
        state.reserve(owner, null);
        expect(new ExistingCopyState(db, vault, file).prepare(pair)).toBe(true);
        state.reserve(owner, nonce);
        expect(() => state.reserve(owner, nonce)).not.toThrow();
        expect(() => state.reserve(owner, "c".repeat(32))).toThrow();
        expect(() => state.reserve("c".repeat(64), nonce)).toThrow();
        expect(() => state.reserve("c".repeat(64), null, true)).toThrow();
        expect(() => state.reserve(owner, null)).toThrow();
        const wrong = new ExistingCopyState(db, path.join(db, "empty"), file);
        expect(() => wrong.prepare(pair)).toThrow();
        expect(() => wrong.prepare({ ...pair, command: "sync" })).toThrow();
        expect(() => wrong.prepare({ ...pair, command: "fetch", force: true })).toThrow();
        expect(() => new ExistingCopyState(db, vault, file + "2").prepare(pair)).toThrow();
        expect(() => state.prepare({ ...pair, vaultPath: undefined })).toThrow();
        expect(() => state.prepare({ ...pair, includeDbLikeDirs: true })).toThrow();
        state.clear();
        expect(state.prepare({ ...pair, command: "sync" })).toBe(false);
        expect(() => new ExistingCopyState(db, db, file).prepare(pair)).toThrow();
        fs.mkdirSync(path.join(vault, ".livesync"), { recursive: true });
        fs.writeFileSync(path.join(vault, ".livesync", "ignore"), "skip");
        expect(() => state.prepare(pair)).toThrow();
        expect(() => state.prepare({ ...pair, commandArgs: ["cancel"] })).not.toThrow();
    } finally {
        fs.rmSync(db, { recursive: true, force: true });
    }
});

it("never scans or reflects the user's files during existing-copy pairing or cancellation", () => {
    const command = "pair-existing";
    expect(getVaultSyncMode(command)).toMatchObject({
        scanOnStartup: false,
        watchFiles: false,
        reflectReplicationResults: false,
    });
    expect(scansVaultOnStartup(command)).toBe(false);
});
