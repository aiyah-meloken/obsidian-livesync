<script lang="ts">
    import DialogHeader from "@/modules/services/LiveSyncUI/components/DialogHeader.svelte";
    import Guidance from "@/modules/services/LiveSyncUI/components/Guidance.svelte";
    import Decision from "@/modules/services/LiveSyncUI/components/Decision.svelte";
    import UserDecisions from "@/modules/services/LiveSyncUI/components/UserDecisions.svelte";
    import { $msg as msg } from "@/common/translation";
    import PlaintextReceiptWarning from "./PlaintextReceiptWarning.svelte";
    import type { LocalRelayCopiesChoice, LocalRelayCopiesData } from "./setupDialogTypes";

    type Props = {
        setResult: (result: LocalRelayCopiesChoice) => void;
        getInitialData?: () => LocalRelayCopiesData | undefined;
    };
    const { setResult, getInitialData }: Props = $props();
    const data = $derived(getInitialData?.());
</script>

<DialogHeader title={"LocalRelay " + (data?.role ?? "") + " · " + msg("LocalRelay.Copies")} />
<Guidance>
    <p>{msg("LocalRelay.CopiesHelp")}</p>
    <p>{msg("LocalRelay.CopiesScope")}</p>
    {#if !data?.encrypted}
        <strong>{msg("LocalRelay.NeedsEncryption")}</strong>
    {:else}
        <p>{msg("LocalRelay.Prompt")}</p>
    {/if}
    {#if data?.enableUnencryptedContent}
        <PlaintextReceiptWarning />
    {/if}
</Guidance>
<UserDecisions>
    <Decision title={msg("LocalRelay.Start")} important={true} disabled={!data?.encrypted} commit={() => setResult("pair-existing")} />
    <Decision title={msg("LocalRelay.Full")} commit={() => setResult("ordinary")} />
    <Decision title={msg("Cancel")} commit={() => setResult("cancelled")} />
</UserDecisions>
