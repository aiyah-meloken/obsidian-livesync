import { expect, it } from "vitest";
import { connect, pollChannel } from "./http";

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

it("waits quietly for a channel and rediscovers the pair after a service restart", async () => {
    let now = 0;
    let reads = 0;
    let online = false;
    let pair: string | undefined;
    const calls: string[] = [];
    const pump = pollChannel(
        async () => {
            reads++;
            if (!pair) throw Object.assign(Error("not running"), { code: "ENOENT" });
            return pair;
        },
        async (req) => {
            calls.push(req.url);
            if (JSON.parse(req.body).probe) return { ready: online };
            return { incoming: [], delivered: [] };
        },
        () => now
    );
    let flushed = 0;
    const tick = () =>
        pump(async (exchange) => {
            flushed++;
            await exchange({});
        });
    for (now = 0; now < 600000; now += 700) await tick();
    expect(reads).toBeLessThan(20);
    expect(calls).toHaveLength(0);
    pair = JSON.stringify({ port: 4444, token: "a".repeat(48) });
    now += 61000;
    await tick();
    expect(flushed).toBe(0);
    online = true;
    now += 61000;
    await tick();
    expect(flushed).toBe(1);
    pair = JSON.stringify({ port: 5555, token: "b".repeat(48) });
    now += 1000;
    await tick();
    expect(flushed).toBe(2);
    expect(calls[calls.length - 1]).toBe("http://127.0.0.1:5555/api/livesync/exchange");
});
