<script lang="ts">
    import { onMount, untrack } from "svelte";
    import DialogHeader from "@/modules/services/LiveSyncUI/components/DialogHeader.svelte";
    import Guidance from "@/modules/services/LiveSyncUI/components/Guidance.svelte";
    import InputRow from "@/modules/services/LiveSyncUI/components/InputRow.svelte";
    import Password from "@/modules/services/LiveSyncUI/components/Password.svelte";
    import Decision from "@/modules/services/LiveSyncUI/components/Decision.svelte";
    import UserDecisions from "@/modules/services/LiveSyncUI/components/UserDecisions.svelte";
    import { $msg as msg } from "@/common/translation";
    import { parseAddress } from "./client";
    import type { EnableSync } from "./enable";
    import type { FirstSetup } from "./firstSetup";
    type Props = {
        setResult: (value: "cancelled" | "other" | "enable") => void;
        getInitialData?: () => { setup: FirstSetup; readOnly: boolean; toggle: EnableSync } | undefined;
    };
    const { setResult, getInitialData }: Props = $props();
    const data = untrack(() => getInitialData?.());
    if (!data) throw new Error("Missing DeepSpeak settings");
    const { setup, readOnly, toggle } = data;
    let password = $state("");
    let address = $state(setup.address || (process.platform === "darwin" ? "127.0.0.1:18766" : "127.0.0.1:18765"));
    let error = $state("");
    let confirming = $state(false);
    let starting = $state(false);
    const snapshot = () => ({
        count: setup.count,
        building: setup.building,
        pending: setup.pending,
        edits: setup.edits,
        progress: setup.progress,
        address: setup.address,
        online: !!setup.connection,
        relay: setup.connection?.relay,
        ready: setup.connection?.ready,
        canStart: setup.ready,
        enabled: toggle.enabled,
        changing: toggle.changing,
    });
    let view = $state(snapshot());
    let same = $derived(view.address === address.trim());
    async function run(fn: () => Promise<void>) {
        error = "";
        try {
            await fn();
        } catch (e) {
            error = e instanceof Error ? e.message : msg("DeepSpeak.Paused");
        } finally {
            view = snapshot();
        }
    }
    onMount(() => {
        const refresh = () =>
            void setup.refresh().then(() => {
                view = snapshot();
            });
        refresh();
        const timer = window.setInterval(refresh, 3000);
        const progress = window.setInterval(() => {
            view = snapshot();
        }, 400);
        return () => {
            window.clearInterval(timer);
            window.clearInterval(progress);
        };
    });
</script>

<DialogHeader title="DeepSpeak" />
<Guidance title={msg("DeepSpeak.Local")}>
    {#if readOnly}
        <strong>{msg(view.enabled ? "DeepSpeak.Enabled" : "DeepSpeak.Disabled")}</strong>
        <p>{msg("DeepSpeak.LocalChanges")}</p>
    {:else if view.count}
        <div role="status">{msg("DeepSpeak.Prepared", { COUNT: String(view.count) })}</div>
        {#if view.edits}<small>{msg("DeepSpeak.Changes", { COUNT: String(view.edits) })}</small>{/if}
    {:else if view.building}
        <div role="status">{msg("DeepSpeak.Check")} {view.progress}</div>
        <progress></progress>
    {:else}
        <p>{msg("DeepSpeak.LocalHelp")}</p>
        {#if !view.pending}
            <InputRow label={msg("DeepSpeak.Password")}>
                <Password
                    bind:value={password}
                    name="deepspeak-passphrase"
                    placeholder={msg("DeepSpeak.PasswordHint")}
                    required={true}
                />
            </InputRow>
        {/if}
        <Decision
            title={view.pending ? msg("DeepSpeak.RetryInit") : msg("DeepSpeak.Init")}
            disabled={!view.pending && !password.trim()}
            commit={() =>
                run(async () => {
                    const value = password;
                    password = "";
                    await setup.initialise(value);
                })}
        />
    {/if}
    {#if !readOnly && view.pending && !view.building}
        {#if confirming}
            <p>{msg("DeepSpeak.ResetHelp")}</p>
            <Decision
                title={msg("DeepSpeak.Reset")}
                destructive={true}
                commit={() =>
                    run(async () => {
                        await setup.reset();
                        confirming = false;
                    })}
            />
            <Decision
                title={msg("Cancel")}
                commit={() => {
                    confirming = false;
                }}
            />
        {:else}
            <button
                class="reset"
                onclick={() => {
                    confirming = true;
                }}>{msg("DeepSpeak.Reset")}</button
            >
        {/if}
    {/if}
</Guidance>
<Guidance title={msg("DeepSpeak.Service")}>
    <div class="endpoint">
        <input
            aria-label="DeepSpeak IP:port"
            type="text"
            placeholder="127.0.0.1:18765"
            spellcheck={false}
            disabled={readOnly || starting}
            bind:value={address}
        />
        {#if !readOnly}
            <Decision
                title={msg("DeepSpeak.Connect")}
                disabled={!parseAddress(address) || starting}
                commit={() => run(() => setup.connect(address))}
            />
        {/if}
    </div>
    <dl>
        <dt>DeepSpeak</dt>
        <dd class:ok={same && view.online}>
            {!same ? msg("DeepSpeak.Pending") : view.online ? msg("DeepSpeak.Connected") : msg("DeepSpeak.Offline")}
        </dd>
        <dt>M5</dt>
        <dd class:ok={same && view.relay}>{same && view.relay ? msg("DeepSpeak.Connected") : msg("DeepSpeak.Wait")}</dd>
        <dt>{msg("DeepSpeak.Peer")}</dt>
        <dd class:ok={same && view.ready}>{same && view.ready ? msg("DeepSpeak.Ready") : msg("DeepSpeak.Wait")}</dd>
    </dl>
</Guidance>
{#if error}<p role="alert">{error}</p>{/if}
{#if !readOnly}<p>{msg("DeepSpeak.Begin")}</p>{/if}
<UserDecisions>
    {#if !readOnly}
        <Decision
            title={msg("DeepSpeak.Start")}
            important={true}
            disabled={!same || !view.canStart || confirming || starting}
            commit={() =>
                run(async () => {
                    starting = true;
                    try {
                        await setup.begin();
                        setResult("enable");
                    } finally {
                        starting = false;
                    }
                })}
        />
    {:else}
        <Decision
            title={msg(view.enabled ? "DeepSpeak.Disable" : "DeepSpeak.Start")}
            important={!view.enabled}
            disabled={view.changing}
            commit={() => run(() => toggle.set(!view.enabled))}
        />
    {/if}
    {#if readOnly || (!view.pending && !view.building)}
        <Decision title={msg("DeepSpeak.Other")} commit={() => setResult("other")} />
    {/if}
    <Decision title={msg("Close")} commit={() => setResult("cancelled")} />
</UserDecisions>

<style>
    .endpoint {
        display: flex;
        flex-wrap: wrap;
        gap: var(--size-4-2);
    }
    .endpoint input {
        flex: 1 1 12em;
        min-width: 0;
    }
    dl {
        display: grid;
        grid-template-columns: auto 1fr;
        gap: var(--size-4-2);
        margin-bottom: 0;
    }
    dd {
        margin: 0;
        text-align: end;
        color: var(--text-muted);
    }
    .ok {
        color: var(--text-success);
    }
    .reset {
        border: 0;
        box-shadow: none;
        padding: 0;
        margin-top: var(--size-4-2);
        background: transparent;
        font-size: var(--font-ui-smaller);
        color: var(--text-muted);
    }
    progress {
        width: 100%;
    }
    [role="alert"] {
        color: var(--text-error);
        overflow-wrap: anywhere;
    }
</style>
