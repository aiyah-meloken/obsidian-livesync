<script lang="ts">
    import { onMount } from "svelte";
    import DialogHeader from "@/modules/services/LiveSyncUI/components/DialogHeader.svelte";
    import Guidance from "@/modules/services/LiveSyncUI/components/Guidance.svelte";
    import Decision from "@/modules/services/LiveSyncUI/components/Decision.svelte";
    import UserDecisions from "@/modules/services/LiveSyncUI/components/UserDecisions.svelte";
    import { $msg as msg } from "@/common/translation";
    import type { DeepSpeakProgressData, DeepSpeakProgressResult } from "./setupDialogTypes";

    type Props = {
        setResult: (result: DeepSpeakProgressResult) => void;
        getInitialData?: () => DeepSpeakProgressData | undefined;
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
            if (answer === "paired") progress = msg("DeepSpeak.Success");
            if (answer === "released") progress = msg("DeepSpeak.Released");
            if (answer === "waiting") progress = msg("DeepSpeak.Again");
        } catch (error) {
            progress = error instanceof Error ? error.message : msg("DeepSpeak.Waiting");
        } finally {
            busy = false;
        }
    }

    onMount(() => {
        void run(getInitialData?.()?.cancelling);
        return () => controller?.abort();
    });
</script>

<DialogHeader title={msg("DeepSpeak.Title")} />
<Guidance>
    {#if summary}<p>{summary}</p>{/if}
    <div class="deepspeak-status" role="status" aria-live="polite">{progress}</div>
    {#if busy}<progress class="deepspeak-progress"></progress>{/if}
    {#if confirming}
        <p>{msg("DeepSpeak.Confirm")}</p>
    {:else if answer === "paired"}
        <p>{msg("DeepSpeak.After")}</p>
    {:else if !answer}
        <p>{msg("DeepSpeak.Waiting")}</p>
    {/if}
</Guidance>
<UserDecisions>
    {#if answer === "paired"}
        <Decision title={msg("DeepSpeak.Finish")} important={true} commit={() => setResult("paired")} />
    {:else if answer === "released"}
        <Decision title={msg("DeepSpeak.Restart")} important={true} commit={() => setResult("released")} />
    {:else if busy}
        <Decision title={msg("DeepSpeak.Pause")} commit={() => controller?.abort()} />
    {:else}
        <Decision title={msg("DeepSpeak.Resume")} important={true} commit={() => run()} />
        {#if confirming || answer === "waiting"}
            <Decision title={msg("DeepSpeak.Release")} destructive={true} commit={() => run(true)} />
        {:else}
            <Decision title={msg("DeepSpeak.Cancel")} commit={() => { confirming = true; }} />
        {/if}
        <Decision title={msg("Close")} commit={() => setResult("cancelled")} />
    {/if}
</UserDecisions>

<style>
    .deepspeak-status {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        max-height: 38vh;
        overflow-y: auto;
    }
    .deepspeak-progress {
        width: 100%;
        margin-block-start: var(--size-4-3);
    }
</style>
