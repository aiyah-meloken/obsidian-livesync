import type { NecessaryServices } from "@vrtmrz/livesync-commonlib/compat/interfaces/ServiceModule";
import { REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { isLocalRelayStorage, permitsJournal } from "@/common/core/settings/localRelay";

/** Hold only this plug-in's unconfigured startup. The ordinary lifecycle is entered once. */
export class FirstRun {
    mode: "setup" | "resume" | "busy" | "active" | "stopped" = "busy";
    private resolve?: (enabled: boolean) => void;
    constructor(
        private invite?: () => void,
        private release?: () => void
    ) {}
    private finish() {
        this.release?.();
        this.release = undefined;
    }
    activate() {
        if (this.mode === "stopped") return;
        this.mode = "active";
        this.finish();
    }
    wait(resume: boolean) {
        if (this.mode === "stopped") return Promise.resolve(false);
        this.mode = resume ? "resume" : "setup";
        const result = new Promise<boolean>((resolve) => {
            this.resolve = resolve;
        });
        if (!resume) this.invite?.();
        return result;
    }
    resume() {
        if (!this.resolve) return;
        this.mode = "busy";
        this.resolve(true);
        this.resolve = undefined;
    }
    stop() {
        this.mode = "stopped";
        this.resolve?.(false);
        this.resolve = undefined;
        this.finish();
    }
}

type Services = NecessaryServices<"setting" | "replication" | "appLifecycle" | "control", never>["services"];

/** Manage the existing save and periodic triggers. The local scanner always stays on. */
export class EnableSync {
    changing = false;
    constructor(private services: Services) {}
    private get settings() {
        return this.services.setting.currentSettings();
    }
    private get selected() {
        return this.settings.remoteType === REMOTE_MINIO && isLocalRelayStorage(this.settings);
    }
    get enabled() {
        return !!(this.settings.syncOnSave || this.settings.periodicReplication);
    }
    permits() {
        return (
            !this.selected ||
            (this.settings.isConfigured === true && !this.changing && this.enabled && permitsJournal(this.settings))
        );
    }
    async set(enabled: boolean) {
        const { appLifecycle, control, setting, replication } = this.services;
        if (!this.selected || !this.settings.isConfigured || !appLifecycle.isReady() || control.hasUnloaded())
            throw new Error("The selected LiveSync database is not ready.");
        if (enabled && !permitsJournal(this.settings)) throw new Error("Enable LiveSync end-to-end encryption first.");
        if (this.changing || this.enabled === enabled) return;
        this.changing = true;
        try {
            if (!enabled) await replication.stopActiveTransfer();
            await setting.savePartialSettings({ syncOnSave: enabled, periodicReplication: enabled, liveSync: false });
            if (!control.hasUnloaded()) await control.applySettings();
        } finally {
            this.changing = false;
        }
        if (enabled && !control.hasUnloaded() && this.permits()) await replication.replicate(false);
    }
}
