import { expect, it } from "vitest";
import { connect } from "./http";

it("sends credentials only to the paired loopback backend and retains CSRF checks", async () => {
    const token = "z".repeat(40);
    const requests: string[] = [];
    const exchange = connect({ port: 4444, token }, async (req) => {
        requests.push(req.url);
        if (req.method === "GET") return { csrf_token: "demo" };
        expect(req.headers?.["X-DeepSpeak-Sync"]).toBe(token);
        expect(req.headers?.["X-M5-CSRF"]).toBe("demo");
        expect(JSON.parse(req.body ?? "{}")).toMatchObject({ batch: true });
        return { incoming: [], delivered: [] };
    });
    await exchange({});
    await exchange({});
    expect(requests).toEqual([
        "http://127.0.0.1:4444/api/state",
        ...Array(2).fill("http://127.0.0.1:4444/api/livesync/exchange"),
    ]);
    expect(() => connect({ port: 0, token }, async () => ({}))).toThrow();
});
