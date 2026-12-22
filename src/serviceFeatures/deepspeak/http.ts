import type { Exchange, Packet } from "./peer";

type LocalRequest = { url: string; method: "POST" | "GET"; headers?: Record<string, string>; body?: string };
export type Pair = { port: number; token: string };
export type RequestJson = (
    request: LocalRequest
) => Promise<{ csrf_token?: string; incoming?: Packet[]; delivered?: string[] }>;

export function connect({ port, token }: Pair, request: RequestJson): Exchange {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-zA-Z0-9_-]{32,100}$/.test(token))
        throw Error("Invalid loopback pairing");
    const url = "http://127.0.0.1:" + port;
    let csrf: string | undefined;
    return async (submission) => {
        try {
            csrf ??= (await request({ url: url + "/api/state", method: "GET" })).csrf_token;
            if (!csrf) throw Error("Missing CSRF token");
            const response = await request({
                url: url + "/api/livesync/exchange",
                method: "POST",
                headers: { "Content-Type": "application/json", "X-M5-CSRF": csrf, "X-DeepSpeak-Sync": token },
                body: JSON.stringify({ ...submission, batch: true }),
            });
            if (!Array.isArray(response.incoming) || !Array.isArray(response.delivered))
                throw Error("Invalid response");
            return { incoming: response.incoming, delivered: response.delivered };
        } catch (error) {
            csrf = undefined;
            throw error;
        }
    };
}
