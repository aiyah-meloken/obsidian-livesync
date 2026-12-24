import {
    DEFAULT_SETTINGS,
    deriveIdKey,
    ID_DERIVATION_VERSION,
    type EncryptionSettings,
} from "@vrtmrz/livesync-commonlib/settings";
import type { BucketSyncSetting } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { isDeepSpeakStorage } from "@/common/core/settings/deepSpeak";

const encode = (text: string) => new TextEncoder().encode(text);
export const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export function parseAddress(input: string) {
    const address = input.trim();
    const port = Number(/^127\.0\.0\.1:([1-9]\d{3,4})$/.exec(address)?.[1]);
    return port >= 1024 && port <= 65535 ? address : undefined;
}

export type Connection = { role: "A" | "B"; relay: boolean; ready: boolean; storage: BucketSyncSetting };

export async function readConnection(
    address: string,
    nonce: string,
    data: Uint8Array<ArrayBuffer>,
    account: Uint8Array<ArrayBuffer>
): Promise<Connection> {
    if (!parseAddress(address) || !/^[a-f0-9]{48}$/.test(nonce) || data.length > 512 || account.length !== 32)
        throw new Error("Invalid local connection");
    const key = await crypto.subtle.importKey("raw", account, "AES-GCM", false, ["decrypt"]);
    const clear = await crypto.subtle.decrypt(
        {
            name: "AES-GCM",
            iv: data.subarray(0, 12),
            additionalData: encode("DeepSpeak/1 " + address + " " + nonce),
        },
        key,
        data.subarray(12)
    );
    const info = JSON.parse(new TextDecoder().decode(clear)) as Pick<Connection, "role" | "ready" | "relay"> & {
        key: string;
    };
    const storage: BucketSyncSetting = {
        endpoint: "http://" + address,
        accessKey: "deepspeak",
        secretKey: info.key,
        bucket: "deepspeak",
        region: "us-east-1",
        bucketPrefix: "",
        bucketCustomHeaders: "",
        useCustomRequestHandler: true,
        forcePathStyle: true,
    };
    const { role, ready, relay } = info;
    if (
        !isDeepSpeakStorage(storage) ||
        typeof info.key !== "string" ||
        (role !== "A" && role !== "B") ||
        typeof relay !== "boolean" ||
        typeof ready !== "boolean" ||
        (ready && !relay)
    )
        throw new Error("Invalid local service");
    return { role, ready, relay, storage };
}

export async function nativeEncryption(passphrase: string): Promise<EncryptionSettings> {
    if (!passphrase.trim()) throw new Error("Missing passphrase");
    return {
        encrypt: true,
        passphrase,
        E2EEAlgorithm: DEFAULT_SETTINGS.E2EEAlgorithm,
        usePathObfuscation: true,
        encryptInternalMetadata: true,
        acceptUnencryptedContent: false,
        idDerivationVersion: ID_DERIVATION_VERSION,
        idDerivationKey: await deriveIdKey(passphrase),
    };
}
