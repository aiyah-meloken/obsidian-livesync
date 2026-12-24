import { expect, it, vi } from "vitest";
import { OBSIDIAN_LAYOUT_PRIORITY } from "@/serviceFeatures/obsidianLayoutPriority";
import { registerDeepSpeakPairing } from "./startup";
import { PENDING_PAIR, profileBinding } from "./setup";
import { DEFAULT_SETTINGS, REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { deepSpeakConnection } from "@/common/core/settings/deepSpeak";
import { resumePairing } from "./pairing";
import type { DeepSpeakProgressData } from "@/modules/features/SetupWizard/dialogs/setupDialogTypes";
vi.mock("@/modules/features/SetupWizard/dialogs/DeepSpeakProgress.svelte", () => ({ default: {} }));
vi.mock("./pairing", () => ({
    resumePairing: vi.fn(async () => ({ phase: "active" })),
    cancelBeforeCommit: vi.fn(async () => ({ phase: "empty" })),
}));

async function create(flag = "", pending = true, draft = false, saved = true, activating = false) {
    vi.mocked(resumePairing).mockClear();
    const settings = {
        ...DEFAULT_SETTINGS,
        ...deepSpeakConnection(
            "sls+s3://deepspeak:" +
                "x".repeat(48) +
                "@127.0.0.1:18765/?endpoint=http%3A%2F%2F127.0.0.1%3A18765&bucket=deepspeak&region=us-east-1&pathStyle=true&useProxy=true"
        )!,
        remoteType: REMOTE_MINIO,
        activeConfigurationId: "local",
        suspendFileWatching: saved,
        suspendParseReplicationResult: saved,
        isConfigured: false,
    };
    const value = pending
        ? (activating ? "activate-" : draft ? "setup-" : "") + (await profileBinding(settings))
        : undefined;
    const handlers = new Map<number, () => Promise<boolean>>();
    const setting = {
        currentSettings: () => settings,
        config: { getValue: vi.fn(async () => ""), delete: vi.fn(), setValue: vi.fn() },
        savePartialSettings: vi.fn(),
    };
    const database = {
        openDatabase: vi.fn(async () => true),
        localDatabase: { localDatabase: { name: "test", id: () => Promise.resolve("pouch") } },
    };
    const services = {
        keyValueDB: { kvDB: { get: vi.fn(async () => value), set: vi.fn(), del: vi.fn() } },
        setting,
        database,
        control: { hasUnloaded: () => false },
        API: { addLog: vi.fn() },
        appLifecycle: {
            onLayoutReady: { addHandler: (f: () => Promise<boolean>, key: number) => handlers.set(key, f) },
            performRestart: vi.fn(),
        },
        UI: {
            dialogManager: {
                openWithExplicitCancel: vi.fn(async (_dialog: unknown, { run }: DeepSpeakProgressData) =>
                    run(false, new AbortController().signal, () => {})
                ),
            },
        },
    };
    const serviceModules = {
        storageAccess: { normalisePath: (p: string) => p, isExists: async (p: string) => flag === p },
    };
    const configured = registerDeepSpeakPairing({ services, serviceModules } as never);
    const priorities = Array.from(handlers.keys()).sort((a, b) => a - b);
    expect(priorities[0]).toBeLessThan(OBSIDIAN_LAYOUT_PRIORITY.admission);
    expect(priorities[1]).toBeGreaterThan(OBSIDIAN_LAYOUT_PRIORITY.scram);
    expect(priorities[1]).toBeLessThan(OBSIDIAN_LAYOUT_PRIORITY.fetch);
    expect(await handlers.get(priorities[0])!()).toBe(true);
    return { configured, services, start: handlers.get(priorities[1])! };
}
it("preserves ordinary unconfigured onboarding", async () => {
    const h = await create("", false);
    expect(h.configured()).toBe(false);
    expect(await h.start()).toBe(true);
    expect(h.services.database.openDatabase).not.toHaveBeenCalled();
});
it("continues from the local KV transaction after a hard restart without Web Storage", async () => {
    const h = await create("", true, true);
    expect(h.configured()).toBe(true);
    expect(await h.start()).toBe(false);
    expect(h.services.keyValueDB.kvDB.set).toHaveBeenCalledWith(PENDING_PAIR, expect.stringMatching(/^[0-9a-f]{64}$/));
    expect(h.services.appLifecycle.performRestart).toHaveBeenCalledOnce();
});
it("recovers a setup interrupted before the settings write without opening a database", async () => {
    const h = await create("", true, true, false);
    expect(h.configured()).toBe(false);
    expect(h.services.keyValueDB.kvDB.del).toHaveBeenCalledWith(PENDING_PAIR);
    expect(h.services.database.openDatabase).not.toHaveBeenCalled();
});
it.each(["redflag.md", "redflag2.md", "flag_fetch.md"])(
    "stays paused before opening a database with %s",
    async (flag) => {
        const h = await create(flag);
        expect(await h.start()).toBe(false);
        expect(h.services.database.openDatabase).not.toHaveBeenCalled();
    }
);
it("enables ordinary startup on a new generation only after a successful pairing", async () => {
    const h = await create();
    expect(h.configured()).toBe(true);
    expect(await h.start()).toBe(false);
    expect(h.services.database.openDatabase).toHaveBeenCalledBefore(vi.mocked(resumePairing));
    expect(h.services.keyValueDB.kvDB.set).toHaveBeenLastCalledWith(PENDING_PAIR, expect.stringMatching(/^activate-/));
    expect(h.services.setting.savePartialSettings).not.toHaveBeenCalled();
    expect(h.services.keyValueDB.kvDB.del).not.toHaveBeenCalled();
    expect(h.services.appLifecycle.performRestart).toHaveBeenCalledOnce();
});
it("rechecks local changes made while Finish was open before admitting normal startup", async () => {
    const h = await create("", true, false, true, true);
    expect(await h.start()).toBe(true);
    expect(h.services.UI.dialogManager.openWithExplicitCancel).not.toHaveBeenCalled();
    expect(resumePairing).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reconcileCompleted: true, handoffOnly: true })
    );
    expect(vi.mocked(resumePairing)).toHaveBeenCalledBefore(h.services.setting.savePartialSettings);
    expect(h.services.setting.savePartialSettings).toHaveBeenCalledWith(
        expect.objectContaining({
            isConfigured: true,
            suspendFileWatching: false,
            suspendParseReplicationResult: false,
            localDatabaseIdentity: expect.any(String),
        })
    );
    expect(h.services.keyValueDB.kvDB.del).toHaveBeenCalledWith(PENDING_PAIR);
    expect(h.services.appLifecycle.performRestart).not.toHaveBeenCalled();
});
it("keeps the startup marker when the final scan is ambiguous", async () => {
    const h = await create("", true, false, true, true);
    vi.mocked(resumePairing).mockRejectedValueOnce(new Error("Vault is empty"));
    expect(await h.start()).toBe(false);
    expect(resumePairing).toHaveBeenCalledOnce();
    expect(h.services.keyValueDB.kvDB.del).not.toHaveBeenCalled();
    expect(h.services.setting.savePartialSettings).not.toHaveBeenCalled();
});
