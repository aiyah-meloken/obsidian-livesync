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

function endpoint({ port, token }: Pair, request: RequestJson) {
    if (
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535 ||
        typeof token !== "string" ||
        !/^[a-zA-Z0-9_-]{32,100}$/.test(token)
    )
        throw Error("Invalid loopback pairing");
    const url = "http://127.0.0.1:" + port + "/api/livesync/exchange";
    return (payload: object) =>
        request({
            url,
            method: "POST",
            headers: { "Content-Type": "application/json", "X-DeepSpeak-Sync": token },
            body: JSON.stringify(payload),
        });
}

/** The pairing belongs to the running channel, never to the offline checkpoint. */
export function pollChannel(readPair: () => Promise<string>, request: RequestJson, clock = () => performance.now()) {
    let next = 0;
    let delay = 1000;
    let previous: Pair | undefined;
    function defer() {
        previous = undefined;
        next = clock() + delay;
        delay = Math.min(60000, delay * 2);
    }
    return async (flush: (exchange: Exchange, resumed: boolean) => Promise<void>) => {
        if (clock() < next) return;
        let pair: Pair;
        try {
            pair = JSON.parse(await readPair()) as Pair;
            const result = await endpoint(pair, request)({ probe: true });
            if (!result || typeof result !== "object" || !("ready" in result) || result.ready !== true) return defer();
        } catch {
            // The service may be absent, restarting or replacing its ephemeral pairing.
            return defer();
        }
        try {
            await flush(connect(pair, request), previous?.port !== pair.port || previous?.token !== pair.token);
            previous = pair;
            next = 0;
            delay = 1000;
        } catch (error) {
            defer();
            throw error;
        }
    };
}

export function connect(pair: Pair, request: RequestJson): Exchange {
    const post = endpoint(pair, request);
    return async (submission) => {
        const response = await post({ ...submission, batch: true });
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
