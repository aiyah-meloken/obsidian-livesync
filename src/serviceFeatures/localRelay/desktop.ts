import { Platform, requestUrl, type Plugin } from "@/deps";
import type { EventRef } from "obsidian";
import { LOG_LEVEL_NOTICE } from "octagonal-wheels/common/logger";
import type { NecessaryServices } from "@vrtmrz/livesync-commonlib/compat/interfaces/ServiceModule";
import { $msg } from "@/common/translation";
import { OBSIDIAN_LAYOUT_PRIORITY } from "@/serviceFeatures/obsidianLayoutPriority";
import { isLocalRelayStorage, permitsJournal } from "@/common/core/settings/localRelay";
import type { PairingHost } from "./localArchive";
import { EnableSync, FirstRun } from "./enable";
import { FirstSetup } from "./firstSetup";
import { hex, parseAddress, readConnection } from "./client";
import { upgradeProfiles } from "./upgradeProfiles";
import { PENDING_PAIR } from "./setup";
import LocalRelaySetup from "./LocalRelaySetup.svelte";

// The account key contains no server settings or Vault secrets. Only the
// native desktop host reads it. The server cannot supply a filesystem path.
async function accountKey() {
    const native = (window as Window & { require: NodeJS.Require }).require;
    const os = native("node:os") as typeof import("node:os");
    const path = native("node:path") as typeof import("node:path");
    const fs = native("node:fs/promises") as typeof import("node:fs/promises");
    const base =
        process.platform === "win32"
            ? (process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"))
            : process.platform === "darwin"
              ? path.join(os.homedir(), "Library", "Application Support")
              : (process.env.XDG_DATA_HOME ?? path.join(os.homedir(), ".local", "share"));
    const key = await fs.readFile(path.join(base, "2ecf8f", "19f460", "aba099"));
    return new Uint8Array(key);
}

export async function connectLocal(input: string) {
    const address = parseAddress(input);
    if (!address) throw new Error("Invalid loopback address.");
    const nonce = hex(crypto.getRandomValues(new Uint8Array(24)));
    const response = await requestUrl({
        method: "POST",
        url: "http://" + address + "/v1/connect",
        headers: { "x-751826": nonce, "user-agent": "2ecf8f" },
        throw: false,
    });
    if (response.status !== 200) throw new Error("Local endpoint unavailable.");
    return readConnection(address, nonce, new Uint8Array(response.arrayBuffer), await accountKey());
}

type Host = PairingHost & NecessaryServices<"replication" | "control", never>;

export function installDesktopSetup(host: Host, plugin: Plugin, invite: () => void) {
    if (!Platform.isDesktopApp) return;
    const { appLifecycle, API, UI, setting, keyValueDB, replication } = host.services;
    const toggle = new EnableSync(host.services);
    const setup = new FirstSetup(host, connectLocal);
    const vault = plugin.app.vault;
    const watchers: EventRef[] = [];
    const firstRun = new FirstRun(invite, () => {
        for (const ref of watchers.splice(0)) vault.offref(ref);
        setup.release();
    });
    replication.onCheckReplicationReady.addHandler(() => Promise.resolve(toggle.permits()), 1);
    replication.onBeforeReplicate.addHandler(() => {
        if (!permitsJournal(setting.currentSettings()))
            API.addLog($msg("LocalRelay.NeedsEncryption"), LOG_LEVEL_NOTICE, "797705");
        return Promise.resolve(toggle.permits());
    }, 1);

    let showing = false;
    const open = async (): Promise<"other" | "cancelled"> => {
        if (showing || firstRun.mode === "stopped" || firstRun.mode === "busy") return "cancelled";
        showing = true;
        try {
            if (firstRun.mode === "resume" || (await keyValueDB.kvDB.get(PENDING_PAIR))) {
                firstRun.resume();
                return "cancelled";
            }
            const current = setting.currentSettings();
            if (current.isConfigured) {
                if (!isLocalRelayStorage(current)) return "other";
                setup.address = current.endpoint.slice("http://".length);
            }
            const data = { setup, readOnly: !!current.isConfigured, toggle };
            const action = await UI.dialogManager.openWithExplicitCancel<"other" | "cancelled" | "enable", typeof data>(
                LocalRelaySetup,
                data
            );
            if (action === "enable") {
                firstRun.resume();
                return "cancelled";
            }
            return action;
        } finally {
            showing = false;
        }
    };
    appLifecycle.onLayoutReady.addHandler(async () => {
        if (!(await keyValueDB.kvDB.get(PENDING_PAIR))) {
            await upgradeProfiles(setting.currentSettings(), keyValueDB.simpleStore, (patch) =>
                setting.savePartialSettings(patch)
            );
        }
        const current = setting.currentSettings();
        if (current.isConfigured && !isLocalRelayStorage(current)) return true;
        if (current.isConfigured) {
            firstRun.activate();
        } else {
            await setup.load();
            if (host.services.control.hasUnloaded() || firstRun.mode === "stopped") return false;
            const change = (file: { path: string }) => setup.note(file.path);
            watchers.push(
                vault.on("modify", change),
                vault.on("create", change),
                vault.on("delete", change),
                vault.on("rename", (file, old) => {
                    setup.note(old);
                    change(file);
                })
            );
            if (setup.pending && !setup.count && !(await keyValueDB.kvDB.get(PENDING_PAIR)))
                void setup
                    .initialise("")
                    .catch(() => API.addLog($msg("LocalRelay.RetryInit"), LOG_LEVEL_NOTICE, "797705"));
        }
        return true;
    }, OBSIDIAN_LAYOUT_PRIORITY.readPairing - 1);
    plugin.register(() => {
        firstRun.stop();
        setup.stop();
    });
    return { open, firstRun };
}
