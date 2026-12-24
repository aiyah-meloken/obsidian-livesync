import { expect, it } from "vitest";
import { getVaultSyncMode, scansVaultOnStartup } from "./vaultSyncModes";

it("never scans or reflects the user's files during existing-copy pairing or cancellation", () => {
    const command = "pair-existing";
    expect(getVaultSyncMode(command)).toMatchObject({
        scanOnStartup: false,
        watchFiles: false,
        reflectReplicationResults: false,
    });
    expect(scansVaultOnStartup(command)).toBe(false);
});
