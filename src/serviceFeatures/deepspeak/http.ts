import type { Exchange, Packet } from "./peer";

type LocalRequest = { url: string; method: "POST"; headers: Record<string, string>; body: string };
export type Pair = { port: number; token: string };
export type RequestJson = (request: LocalRequest) => Promise<unknown>;

function packet(value: unknown): Packet {
    if (
        !value ||
        typeof value !== "object" ||
        !("id" in value) ||
        typeof value.id !== "string" ||
        !("body" in value) ||
        typeof value.body !== "string"
    )
        throw Error("Invalid sync packet");
    return { id: value.id, body: value.body };
}

export function connect({ port, token }: Pair, request: RequestJson): Exchange {
    if (
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535 ||
        typeof token !== "string" ||
        !/^[a-zA-Z0-9_-]{32,100}$/.test(token)
    )
        throw Error("Invalid loopback pairing");
    const url = "http://127.0.0.1:" + port + "/api/livesync/exchange";
    return async (submission) => {
        const response = await request({
            url,
            method: "POST",
            headers: { "Content-Type": "application/json", "X-DeepSpeak-Sync": token },
            body: JSON.stringify({ ...submission, batch: true }),
        });
        if (
            !response ||
            typeof response !== "object" ||
            !("incoming" in response) ||
            !Array.isArray(response.incoming) ||
            !("delivered" in response) ||
            !Array.isArray(response.delivered) ||
            !response.delivered.every((id: unknown) => typeof id === "string")
        )
            throw Error("Invalid sync response");
        return { incoming: response.incoming.map(packet), delivered: response.delivered };
    };
}
