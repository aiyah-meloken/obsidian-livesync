import { it, expect, vi } from "vitest";
import { createNewVaultSettings } from "@/common/core/settings/newVaultSettings";
import { localRelayConnection } from "@/common/core/settings/localRelay";
import { REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { EnableSync, FirstRun } from "./enable";

it("waits without restarting, resumes only one pending request and retires on unload", async () => {
    const gate = new FirstRun();
    const wait = gate.wait(false);
    expect(gate.mode).toBe("setup");
    gate.resume();
    expect(await wait).toBe(true);
    expect(gate.mode).toBe("busy");
    gate.resume();
    const second = gate.wait(true);
    expect(gate.mode).toBe("resume");
    gate.stop();
    expect(await second).toBe(false);
    expect(await gate.wait(false)).toBe(false);
});

it("releases preparation resources exactly once on activation or unload", () => {
    const release = vi.fn();
    const gate = new FirstRun(undefined, release);
    gate.activate();
    expect(gate.mode).toBe("active");
    expect(release).toHaveBeenCalledOnce();
    gate.stop();
    expect(release).toHaveBeenCalledOnce();
    const abandoned = new FirstRun(undefined, release);
    abandoned.stop();
    abandoned.activate();
    expect(abandoned.mode).toBe("stopped");
    expect(release).toHaveBeenCalledTimes(2);
});

function session() {
    const settings = {
        ...createNewVaultSettings(),
        ...localRelayConnection(
            "sls+s3://deepspeak:" +
                "x".repeat(48) +
                "@127.0.0.1:18765/?endpoint=http%3A%2F%2F127.0.0.1%3A18765&bucket=deepspeak&region=us-east-1&pathStyle=true&useProxy=true"
        )!,
        isConfigured: true,
        remoteType: REMOTE_MINIO,
        encrypt: true,
        passphrase: "test-only",
        acceptUnencryptedContent: false,
        periodicReplication: true,
        syncOnSave: true,
        localDatabaseIdentity: "database-1",
    };
    const control = { applySettings: vi.fn(() => Promise.resolve()), hasUnloaded: () => false };
    const appLifecycle = { isReady: () => true, performRestart: vi.fn() };
    const replication = {
        replicate: vi.fn(() => Promise.resolve(true)),
        stopActiveTransfer: vi.fn(() => Promise.resolve({ status: "completed" })),
    };
    const setting = {
        currentSettings: () => settings,
        savePartialSettings: vi.fn((patch: object) => {
            Object.assign(settings, patch);
            return Promise.resolve();
        }),
    };
    const toggle = new EnableSync({ control, appLifecycle, replication, setting } as never);
    return { toggle, settings, control, appLifecycle, replication, setting };
}

it("stops remote work but keeps the local scanner, database, profile and service", async () => {
    const { toggle, settings, appLifecycle, control, replication, setting } = session();
    await toggle.set(false);
    expect(toggle.enabled).toBe(false);
    expect(toggle.permits()).toBe(false);
    expect(settings).toMatchObject({
        isConfigured: true,
        suspendFileWatching: false,
        syncOnSave: false,
        periodicReplication: false,
        localDatabaseIdentity: "database-1",
    });
    expect(replication.stopActiveTransfer).toHaveBeenCalledOnce();
    expect(replication.replicate).not.toHaveBeenCalled();
    await toggle.set(true);
    expect(toggle.permits()).toBe(true);
    expect(setting.savePartialSettings).toHaveBeenCalledTimes(2);
    expect(control.applySettings).toHaveBeenCalledTimes(2);
    expect(replication.replicate).toHaveBeenCalledOnce();
    expect(appLifecycle.performRestart).not.toHaveBeenCalled();
});
it("will not enable a disabled cipher or overwrite ordinary remote preferences", async () => {
    const { toggle, settings, setting } = session();
    settings.encrypt = false;
    expect(toggle.permits()).toBe(false);
    await expect(toggle.set(true)).rejects.toThrow();
    settings.endpoint = "https://s3.example.net";
    expect(toggle.permits()).toBe(true);
    await expect(toggle.set(false)).rejects.toThrow();
    expect(setting.savePartialSettings).not.toHaveBeenCalled();
});
