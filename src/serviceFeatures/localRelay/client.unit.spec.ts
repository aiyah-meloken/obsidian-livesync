import { expect, it } from "vitest";
import { createCipheriv } from "node:crypto";
import { deriveIdKey } from "@vrtmrz/livesync-commonlib/settings";
import { isLocalRelayStorage, permitsJournal } from "@/common/core/settings/localRelay";
import { parseAddress, readConnection, nativeEncryption } from "./client";
import { createNewVaultSettings } from "@/common/core/settings/newVaultSettings";
import { REMOTE_MINIO } from "@vrtmrz/livesync-commonlib/compat/common/types";

const address = "127.0.0.1:18766";
const nonce = "41".repeat(24);
const key = new Uint8Array(32).fill(111);
const secret = "S".repeat(48);

function reply(relay = false, ready = false) {
    const iv = new Uint8Array(12).fill(1);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(new TextEncoder().encode("2ecf8f/1 " + address + " " + nonce));
    const encrypted = cipher.update(JSON.stringify({ role: "B", key: secret, relay, ready }));
    return new Uint8Array([...iv, ...encrypted, ...cipher.final(), ...cipher.getAuthTag()]);
}
it("allows only the exact local IP and an unprivileged port", () => {
    expect(parseAddress(" 127.0.0.1:18766 ")).toBe(address);
    for (const invalid of [
        "127.0.0.1",
        "127.0.0.1:08080",
        "127.0.0.1:0",
        "127.0.0.1:65536",
        "127.0.0.1:80",
        "127.0.0.1:1234@outside",
        "127.0.0.1:1234/path",
        "192.168.1.22:18765",
        "http://localhost:8765",
    ]) {
        expect(parseAddress(invalid)).toBeUndefined();
    }
});
it("authenticates local storage independently of relay and peer status", async () => {
    for (const [relay, ready] of [
        [false, false],
        [true, false],
        [true, true],
    ]) {
        const view = await readConnection(address, nonce, reply(relay, ready), key);
        expect(view).toMatchObject({ role: "B", relay, ready });
        expect(isLocalRelayStorage(view.storage)).toBe(true);
        expect(view.storage.endpoint).toBe("http://" + address);
        expect(view.storage.secretKey).toBe(secret);
    }
    await expect(readConnection("127.0.0.1:18765", nonce, reply(), key)).rejects.toThrow();
    await expect(readConnection(address, nonce, reply(), new Uint8Array(32))).rejects.toThrow();
    await expect(readConnection(address, "21".repeat(24), reply(), key)).rejects.toThrow();
    await expect(readConnection(address, nonce, reply(false, true), key)).rejects.toThrow();
});
it("keeps native E2EE and derives the same independent ID key on both computers", async () => {
    const password = "  isolated test 库  ";
    const encryption = await nativeEncryption(password);
    expect(encryption).toMatchObject({
        encrypt: true,
        passphrase: password,
        idDerivationKey: await deriveIdKey(password),
        usePathObfuscation: true,
        encryptInternalMetadata: true,
        acceptUnencryptedContent: false,
    });
    expect(encryption.idDerivationKey).not.toBe((await nativeEncryption("other")).idDerivationKey);
    await expect(nativeEncryption("  ")).rejects.toThrow();
});
it("does not release an unencrypted Journal through LocalRelay or change ordinary Object Storage", async () => {
    const { storage } = await readConnection(address, nonce, reply(), key);
    const s = {
        ...createNewVaultSettings(),
        ...storage,
        remoteType: REMOTE_MINIO,
        ...(await nativeEncryption("native password")),
    };
    expect(permitsJournal(s)).toBe(true);
    expect(permitsJournal({ ...s, encrypt: false })).toBe(false);
    expect(permitsJournal({ ...s, passphrase: "" })).toBe(false);
    expect(permitsJournal({ ...s, acceptUnencryptedContent: true })).toBe(false);
    expect(permitsJournal({ ...s, endpoint: "https://storage.example", encrypt: false })).toBe(true);
});
