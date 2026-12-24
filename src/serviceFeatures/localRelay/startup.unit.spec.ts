import { expect, it, vi } from "vitest";
import { OBSIDIAN_LAYOUT_PRIORITY } from "@/serviceFeatures/obsidianLayoutPriority";
import { registerLocalRelayPairing, upgradeLocalKeys } from "./startup";
import { FirstRun } from "./enable";
import { commitment } from "@/common/core/replication/localRelay/manifest";
import { scopeKey } from "./scan";
import { PENDING_PAIR, profileBinding } from "./setup";
import { LOCAL_COPY } from "./offline";
import { DEFAULT_SETTINGS, REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { localRelayConnection } from "@/common/core/settings/localRelay";
import { resumePairing } from "./pairing";
import type {
    LocalRelayProgressData,
    LocalRelayProgressResult,
} from "@/modules/features/SetupWizard/dialogs/setupDialogTypes";
vi.mock("@/modules/features/SetupWizard/dialogs/LocalRelayProgress.svelte", () => ({ default: {} }));
vi.mock("./pairing", () => ({
    resumePairing: vi.fn(async () => ({ phase: "active" })),
    cancelBeforeCommit: vi.fn(async () => ({ phase: "empty" })),
}));

async function create(flag = "", pending = true, draft = false, saved = true, activating = false, gate?: FirstRun) {
    vi.mocked(resumePairing).mockClear();
    const settings = {
        ...DEFAULT_SETTINGS,
        ...localRelayConnection(
            "sls+s3://deepspeak:" +
                "x".repeat(48) +
                "@127.0.0.1:18765/?endpoint=http%3A%2F%2F127.0.0.1%3A18765&bucket=deepspeak&region=us-east-1&pathStyle=true&useProxy=true"
        )!,
        remoteType: REMOTE_MINIO,
        pathNormalizationVersion: 1 as const,
        idDerivationKey: "test-id-key",
        encrypt: true,
        passphrase: "test",
        acceptUnencryptedContent: false,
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
        isDatabaseReady: vi.fn(() => false),
        openDatabase: vi.fn(async () => true),
        closeDatabase: vi.fn(),
        localDatabase: { localDatabase: { name: "test", id: () => Promise.resolve("pouch") } },
    };
    const services = {
        keyValueDB: {
            kvDB: {
                get: vi.fn(async (key: string): Promise<unknown> => (key === PENDING_PAIR ? value : undefined)),
                set: vi.fn(),
                del: vi.fn(),
            },
        },
        setting,
        vault: { vaultName: () => "test" },
        database,
        control: { hasUnloaded: () => false },
        API: { addLog: vi.fn() },
        appLifecycle: {
            onLayoutReady: { addHandler: (f: () => Promise<boolean>, key: number) => handlers.set(key, f) },
            performRestart: vi.fn(),
        },
        UI: {
            dialogManager: {
                openWithExplicitCancel: vi.fn(
                    async (_dialog: unknown, { run }: LocalRelayProgressData): Promise<LocalRelayProgressResult> => {
                        const result = await run(false, new AbortController().signal, () => {});
                        return result === "waiting" ? "cancelled" : result;
                    }
                ),
            },
        },
    };
    const serviceModules = {
        storageAccess: { normalisePath: (p: string) => p, isExists: async (p: string) => flag === p },
    };
    const configured = registerLocalRelayPairing({ services, serviceModules } as never, gate);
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

it("uses the offline baseline during pairing and enables periodic and save triggers only at handoff", async () => {
    const h = await create();
    const id = "offline-" + "a".repeat(32);
    const settings = h.services.setting.currentSettings();
    const copy = {
        id,
        owner: await commitment([id, "test", await scopeKey(settings), settings.idDerivationKey]),
        proof: "1".repeat(64),
        manifest: { files: [{ path: "note.md" }], root: "base" },
    };
    h.services.keyValueDB.kvDB.get.mockImplementation(async (key: string) => (key === LOCAL_COPY ? copy : undefined));
    await h.start();
    expect(resumePairing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ localCopy: copy }));
    expect(h.services.appLifecycle.performRestart).not.toHaveBeenCalled();
    expect(h.services.setting.savePartialSettings).toHaveBeenCalledWith(
        expect.objectContaining({
            isConfigured: true,
            periodicReplication: true,
            syncOnSave: true,
            liveSync: false,
        })
    );
});
it("continues from the local KV transaction after a hard restart without Web Storage", async () => {
    const h = await create("", true, true);
    expect(h.configured()).toBe(true);
    expect(await h.start()).toBe(true);
    expect(h.services.keyValueDB.kvDB.set).toHaveBeenCalledWith(PENDING_PAIR, expect.stringMatching(/^[0-9a-f]{64}$/));
    expect(h.services.appLifecycle.performRestart).not.toHaveBeenCalled();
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
it("continues ordinary startup once, on the same plugin, only after a successful pairing", async () => {
    const h = await create();
    expect(h.configured()).toBe(true);
    expect(await h.start()).toBe(true);
    expect(h.services.database.openDatabase).toHaveBeenCalledOnce();
    expect(h.services.database.openDatabase).toHaveBeenCalledBefore(vi.mocked(resumePairing));
    expect(h.services.keyValueDB.kvDB.set).toHaveBeenLastCalledWith(PENDING_PAIR, expect.stringMatching(/^activate-/));
    expect(h.services.setting.savePartialSettings).toHaveBeenCalledOnce();
    expect(h.services.keyValueDB.kvDB.del).toHaveBeenCalledWith(PENDING_PAIR);
    expect(resumePairing).toHaveBeenCalledTimes(2);
    expect(resumePairing).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ handoffOnly: true, reconcileCompleted: true })
    );
    expect(h.services.appLifecycle.performRestart).not.toHaveBeenCalled();
});
it("reopens a paused pairing and continues the same startup without reopening the database", async () => {
    const gate = new FirstRun();
    const { services, start } = await create("", true, false, true, false, gate);
    services.database.isDatabaseReady.mockReturnValueOnce(false).mockReturnValue(true);
    services.UI.dialogManager.openWithExplicitCancel.mockResolvedValueOnce("cancelled");
    const running = start();
    await vi.waitFor(() => expect(gate.mode).toBe("resume"));
    expect(services.setting.savePartialSettings).not.toHaveBeenCalled();
    gate.resume();
    expect(await running).toBe(true);
    expect(gate.mode).toBe("active");
    expect(services.database.openDatabase).toHaveBeenCalledOnce();
    expect(services.setting.savePartialSettings).toHaveBeenCalledOnce();
    expect(services.appLifecycle.performRestart).not.toHaveBeenCalled();
});

it("stops before contacting the peer when the local preparation record is incomplete", async () => {
    const { services, start } = await create();
    services.keyValueDB.kvDB.get.mockImplementation(async (key) =>
        key === LOCAL_COPY ? { id: "offline" } : undefined
    );
    expect(await start()).toBe(false);
    expect(services.database.openDatabase).not.toHaveBeenCalled();
    expect(resumePairing).not.toHaveBeenCalled();
    expect(services.keyValueDB.kvDB.del).not.toHaveBeenCalled();
});

it("rechecks local changes made before handoff when recovering a committed pairing", async () => {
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

it("retains a pending setup if a local key upgrade is interrupted", async () => {
    const previous = "deepspeak-pairing-v1";
    const records = new Map([[previous, "draft"]]);
    const store = {
        get: async (key: string) => records.get(key),
        set: async (key: string, value: string) => records.set(key, value),
        del: vi.fn(async (key: string) => records.delete(key)).mockRejectedValueOnce(new Error("stop")),
    } as unknown as Parameters<typeof upgradeLocalKeys>[0];
    await expect(upgradeLocalKeys(store)).rejects.toThrow("stop");
    expect(records.get(previous)).toBe("draft");
    expect(records.get(PENDING_PAIR)).toBe("draft");
    await upgradeLocalKeys(store);
    expect([...records]).toEqual([[PENDING_PAIR, "draft"]]);
    records.set(previous, "other");
    await expect(upgradeLocalKeys(store)).rejects.toThrow("Conflicting");
    expect(records.get(previous)).toBe("other");
    expect(records.get(PENDING_PAIR)).toBe("draft");
});
