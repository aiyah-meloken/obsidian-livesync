import { type Plugin, Notice, Platform, requestUrl } from "@/deps";
import { pollChannel } from "./http";

/** The desktop harness opts in explicitly. Every other vault follows normal LiveSync startup. */
export function startLab(plugin: Plugin): boolean {
    const run = typeof process === "undefined" ? undefined : process.env.DEEPSPEAK_LAB_RUN;
    if (!run || !Platform.isDesktop) return false;
    const adapter = plugin.app.vault.adapter;
    if (!("getBasePath" in adapter) || typeof adapter.getBasePath !== "function") return false;
    const vault = (adapter as { getBasePath(): string }).getBasePath();
    if (vault !== run + "/vault-a" && vault !== run + "/vault-b") return false;
    let stopped = false;
    let capturing = false;
    let transferring = false;
    let dirty = true;
    let lastScan = 0;
    let captureError = false;
    let linkError = false;
    let conflicts = 0;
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
        const peer = await Peer.open(disk);
        const pump = pollChannel(
            () => fs.readFile(path.join(disk.state, "pair.json"), "utf8"),
            async (params) => (await requestUrl(params)).json as unknown
        );
        if (stopped) return;
        const capture = async () => {
            if (stopped || capturing || (!dirty && performance.now() - lastScan < 300000)) return;
            capturing = true;
            dirty = false;
            lastScan = performance.now();
            try {
                await peer.capture();
                captureError = false;
            } catch {
                dirty = true;
                if (!captureError) new Notice("DeepSpeak lab could not queue local changes.");
                captureError = true;
            } finally {
                capturing = false;
            }
        };
        const flush = async () => {
            if (stopped || transferring) return;
            transferring = true;
            try {
                await pump(async (channel, resumed) => {
                    if (stopped) return;
                    if (resumed) await peer.capture();
                    if (!stopped) await peer.flush(channel);
                    linkError = false;
                });
                const paths = peer.counts.conflictPaths;
                if (paths.length > conflicts)
                    new Notice("DeepSpeak lab has conflicting paths. Other files can still synchronise.");
                conflicts = paths.length;
            } catch {
                if (!linkError) new Notice("DeepSpeak lab unavailable. The local queue is retained.");
                linkError = true;
            } finally {
                transferring = false;
            }
        };
        plugin.registerInterval(
            window.setInterval(() => {
                void capture();
                void flush();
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
