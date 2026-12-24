<script lang="ts">
    import { onMount } from "svelte";
    import DialogHeader from "@/modules/services/LiveSyncUI/components/DialogHeader.svelte";
    import Guidance from "@/modules/services/LiveSyncUI/components/Guidance.svelte";
    import Decision from "@/modules/services/LiveSyncUI/components/Decision.svelte";
    import UserDecisions from "@/modules/services/LiveSyncUI/components/UserDecisions.svelte";
    import { $msg as msg } from "@/common/translation";
    import type { LocalRelayProgressData, LocalRelayProgressResult } from "./setupDialogTypes";

    type Props = {
        setResult: (result: LocalRelayProgressResult) => void;
        getInitialData?: () => LocalRelayProgressData | undefined;
    };
    const { setResult, getInitialData }: Props = $props();
    let summary = $state("");
    let progress = $state("");
    let busy = $state(false);
    let confirming = $state(false);
    let answer = $state<"paired" | "released" | "waiting">();
    let controller: AbortController | undefined;

    async function run(cancel = false) {
        const data = getInitialData?.();
        if (!data || busy) return;
        busy = true;
        confirming = false;
        answer = undefined;
        progress = "";
        controller = new AbortController();
        try {
            answer = await data.run(cancel, controller.signal, (status, isSummary) => {
                if (isSummary) summary = status;
                else progress = status;
            });
            if (answer === "paired") setResult("paired");
            if (answer === "released") setResult("released");
            if (answer === "waiting") progress = msg("LocalRelay.Again");
        } catch (error) {
            progress = error instanceof Error ? error.message : msg("LocalRelay.Waiting");
        } finally {
            busy = false;
        }
    }

    onMount(() => {
        void run(getInitialData?.()?.cancelling);
        return () => controller?.abort();
    });
</script>

<DialogHeader title={msg("LocalRelay.Title")} />
<Guidance>
    {#if summary}<p>{summary}</p>{/if}
    <div class="relay-status" role="status" aria-live="polite">{progress}</div>
    {#if busy}<progress class="relay-progress"></progress>{/if}
    {#if confirming}
        <p>{msg("LocalRelay.Confirm")}</p>
    {:else if !answer}
        <p>{msg("LocalRelay.Waiting")}</p>
    {/if}
</Guidance>
<UserDecisions>
    {#if busy}
        <Decision title={msg("LocalRelay.Pause")} commit={() => controller?.abort()} />
    {:else}
        <Decision title={msg("LocalRelay.Resume")} important={true} commit={() => run()} />
        {#if confirming || answer === "waiting"}
            <Decision title={msg("LocalRelay.Release")} destructive={true} commit={() => run(true)} />
        {:else}
            <Decision title={msg("LocalRelay.Cancel")} commit={() => { confirming = true; }} />
        {/if}
        <Decision title={msg("Close")} commit={() => setResult("cancelled")} />
    {/if}
</UserDecisions>

<style>
    .relay-status {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        max-height: 38vh;
        overflow-y: auto;
    }
    .relay-progress {
        width: 100%;
        margin-block-start: var(--size-4-3);
    }
</style>
