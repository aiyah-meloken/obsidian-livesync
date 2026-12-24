import { describe, expect, it } from "vitest";
import { ConnectionStringParser } from "@vrtmrz/livesync-commonlib/compat/common/ConnectionString";
import { localRelayConnection } from "./localRelay";

const profile = `sls+s3://deepspeak:${"x".repeat(48)}@127.0.0.1:18765/?endpoint=http%3A%2F%2F127.0.0.1%3A18765&bucket=deepspeak&region=us-east-1&pathStyle=true&useProxy=true`;

describe("LocalRelay Journal connection", () => {
    it("round-trips through the existing saved Object Storage configuration", () => {
        const settings = localRelayConnection(profile + "\n");
        expect(settings?.endpoint).toEqual("http://127.0.0.1:18765");
        expect(settings).toEqual(ConnectionStringParser.parse(profile).settings);
        expect(localRelayConnection(ConnectionStringParser.serialize(ConnectionStringParser.parse(profile)))).toEqual(
            settings
        );
    });

    it.each([
        "",
        "sls+https://vault.example/",
        profile.replace(/127\.0\.0\.1/g, "example.com"),
        profile.replace(/18765/g, "80"),
        profile.replace("bucket=deepspeak", "bucket=other"),
        profile.replace("useProxy=true", "useProxy=false"),
        profile + "&headers=x",
        profile + "&prefix=x",
    ])("rejects unexpected input %# without disclosing it", (input) => {
        expect(localRelayConnection(input)).toBeUndefined();
    });
});
