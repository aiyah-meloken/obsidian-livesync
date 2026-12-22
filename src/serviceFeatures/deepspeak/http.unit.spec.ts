import { expect, it } from "vitest";
import { connect } from "./http";

it("only posts to the paired sync endpoint, including after a failed handoff", async () => {
    const token = "z".repeat(40);
    const requests: string[] = [];
    const exchange = connect({ port: 4444, token }, async (req) => {
        requests.push(req.url);
        expect(req.method).toBe("POST");
        expect(req.headers).toEqual({ "Content-Type": "application/json", "X-DeepSpeak-Sync": token });
        expect(JSON.parse(req.body ?? "{}")).toMatchObject({ batch: true });
        if (requests.length === 1) throw Error("offline");
        return { incoming: [], delivered: [] };
    });
    await expect(exchange({})).rejects.toThrow("offline");
    await exchange({});
    await exchange({});
    expect(requests).toEqual(Array(3).fill("http://127.0.0.1:4444/api/livesync/exchange"));
    expect(() => connect({ port: 0, token }, async () => ({}))).toThrow();
});

it("only gives the peer sync packets and receipts", async () => {
    const pair = { port: 4444, token: "x".repeat(40) };
    const exchange = connect(pair, async () => ({
        incoming: [{ id: "one", body: "opaque", unrelated: 3 }],
        delivered: ["two"],
        metadata: { unrelated: true },
    }));
    expect(await exchange({})).toEqual({ incoming: [{ id: "one", body: "opaque" }], delivered: ["two"] });
    await expect(connect(pair, async () => ({}))({})).rejects.toThrow();
    await expect(connect(pair, async () => ({ incoming: [], delivered: [{}] }))({})).rejects.toThrow();
});
