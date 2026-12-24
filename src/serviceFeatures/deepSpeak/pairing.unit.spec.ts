import { describe, expect, it, vi } from "vitest";
import { nextDecision, verifySummary, sessionScope, type Summary } from "./pairing";
import { createNewVaultSettings } from "@/common/core/settings/newVaultSettings";
import { JournalTransport, boundPayload, openPayload, checkedState, type PairingState } from "./journalTransport";

it("compares actual ID sources before chunking and scopes the digest to both devices", async () => {
    const settings = { ...createNewVaultSettings(), idDerivationVersion: 1 as const, idDerivationKey: "1".repeat(64) };
    const first = state("A", "building", []);
    const second = { ...first, role: "B" as const, local: first.peer, peer: first.local };
    const match = await sessionScope(first, owner, settings);
    expect(await sessionScope(second, owner, settings)).toEqual(match);
    expect(await sessionScope(second, owner, { ...settings, idDerivationKey: "2".repeat(64) })).not.toEqual(match);
    expect(await sessionScope({ ...first, peer: "d".repeat(32) }, owner, settings)).not.toEqual(match);
    expect(match).not.toContain(settings.idDerivationKey);
});

const session = "c".repeat(32);
const peer = "e".repeat(32);
const owner = "b".repeat(64);
const proof = "1".repeat(64);
function state(role: "A" | "B", phase: string, received: string[] = []) {
    return checkedState({
        role,
        phase,
        version: 1,
        owner,
        local: session,
        peer,
        sent: ["ready"],
        received,
        count: 2,
        pending: 0,
        builder: session,
        digest: proof,
    });
}
it("lets an authenticated retry supersede a pre-summary error", async () => {
    const wire = Object.create(JournalTransport.prototype) as JournalTransport;
    Object.assign(wire, { options: { log: vi.fn() } });
    const getState = vi.spyOn(wire, "state");
    getState.mockResolvedValue(state("A", "building", ["error"]));
    const wait = () => wire.waitFor("waiting", (s) => s.received.includes("summary"));
    await expect(wait()).rejects.toThrow();
    getState.mockResolvedValue(state("A", "building", ["error", "summary"]));
    await expect(wait()).resolves.toMatchObject({ phase: "building" });
});
describe("handshake recovery uses the durable decision", () => {
    it("rejects old or unsupported services and swapped identities", () => {
        const current = state("A", "prepared");
        for (const change of [
            { version: 0 },
            { peer: session },
            { role: "C" },
            { local: "bad" },
            { count: -1 },
            { phase: "typo" },
        ])
            expect(() => checkedState({ ...current, ...change })).toThrow();
        const s: Summary = { scope: owner, node: "n1", database: proof, root: owner, count: 1, bytes: 55 };
        const other = { ...s, node: "n2", database: owner };
        expect(verifySummary(s, other)).toBe(true);
        expect(verifySummary(s, { ...other, root: proof })).toBe(false);
        for (const change of [{ node: s.node }, { database: s.database }, { scope: proof }, { count: -1 }])
            expect(() => verifySummary(s, { ...other, ...change })).toThrow();
    });
    it("does not accept a proof for another phase or session even with the same encryption key", () => {
        const bytes = new Uint8Array([0, 255, 4]);
        expect(openPayload("commit", boundPayload("commit", bytes))).toEqual(bytes);
        expect(() => openPayload("go", boundPayload("commit", bytes))).toThrow();
        expect(() => openPayload(peer, boundPayload(session, bytes))).toThrow();
    });
    it("retries after losing any acknowledgement without rolling a committed pair back", async () => {
        const decision = (s: PairingState, value = proof) => nextDecision(s, proof, () => Promise.resolve(value));
        expect(await decision(state("A", "prepared"))).toBe("wait");
        expect(await decision(state("A", "prepared", ["ready"]))).toBe("commit");
        expect(await decision(state("B", "prepared", ["ready"]))).toBe("wait");
        expect(await decision(state("B", "prepared", ["ready", "commit"]))).toBe("ack");
        expect(await decision(state("A", "committed", ["ready", "cancel"]))).toBe("wait");
        expect(await decision(state("A", "committed", ["ready", "ack"]))).toBe("go");
        expect(await decision(state("B", "committed", ["ready", "commit"]))).toBe("wait");
        expect(await decision(state("B", "committed", ["ready", "commit", "go"]))).toBe("enable");
        expect(await decision(state("B", "active", ["ready", "commit", "go"]))).toBe("adopt");
        expect(await decision(state("A", "prepared", ["ready", "cancel"]))).toBe("abort");
        await expect(decision(state("A", "prepared", ["ready"]), owner)).rejects.toThrow();
        await expect(decision(state("B", "committed", ["go"]))).rejects.toThrow();
    });
});
