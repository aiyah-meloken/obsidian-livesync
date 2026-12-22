import { type Plugin, Notice, Platform, requestUrl } from "@/deps";
import { connect, type Pair } from "./http";

/** The desktop harness opts in explicitly. Every other vault follows normal LiveSync startup. */
export function startLab(plugin: Plugin): boolean {
    const run = typeof process === "undefined" ? undefined : process.env.DEEPSPEAK_LAB_RUN;
    if (!run || !Platform.isDesktop) return false;
    const adapter = plugin.app.vault.adapter;
    if (!("getBasePath" in adapter) || typeof adapter.getBasePath !== "function") return false;
    const vault = (adapter as { getBasePath(): string }).getBasePath();
    if (vault !== run + "/vault-a" && vault !== run + "/vault-b") return false;
    let stopped = false;
    let busy = false;
    let dirty = true;
    let lastScan = 0;
    let warned = false;
    plugin.register(() => {
        stopped = true;
    });
    const changed = () => {
        dirty = true;
    };
    const source = plugin.app.vault;
    plugin.registerEvent(source.on("modify", changed));
    plugin.registerEvent(source.on("create", changed));
    plugin.registerEvent(source.on("rename", changed));
    plugin.registerEvent(source.on("delete", changed));

    const open = async () => {
        if (!Platform.isDesktop) return;
        const { Peer } = await import("./peer");
        const { labDiskClass } = await import("./lab");
        const fs = await import("node:fs/promises");
        const path = await import("node:path");
        const disk = await labDiskClass(fs, path, plugin.app.vault.configDir).open(run, vault);
        const pair = JSON.parse(await fs.readFile(disk.state + "/pair.json", "utf8")) as Pair;
        const exchange = connect(
            pair,
            async (params) => (await requestUrl(params)).json as Awaited<ReturnType<import("./http").RequestJson>>
        );
        const peer = await Peer.open(disk, exchange);
        if (stopped) return;
        const tick = async () => {
            if (busy || stopped) return;
            busy = true;
            try {
                const scan = !peer.pending && (dirty || Date.now() - lastScan > 15000);
                if (scan) {
                    dirty = false;
                    lastScan = Date.now();
                }
                await peer.step(scan);
                if (peer.blocked && !warned) new Notice("DeepSpeak lab synchronisation paused due to a conflict.");
                warned = peer.blocked;
            } catch {
                dirty = true;
                if (!warned) new Notice("DeepSpeak lab unavailable. Changes remain local.");
                warned = true;
            } finally {
                busy = false;
            }
        };
        plugin.registerInterval(
            window.setInterval(() => {
                void tick();
            }, 700)
        );
    };
    plugin.app.workspace.onLayoutReady(() => {
        if (!stopped)
            void open().catch(() => {
                new Notice("DeepSpeak lab could not open the paired test vault.");
            });
    });
    return true;
}
