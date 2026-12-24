<script lang="ts">
    import DialogHeader from "@/modules/services/LiveSyncUI/components/DialogHeader.svelte";
    import Guidance from "@/modules/services/LiveSyncUI/components/Guidance.svelte";
    import Decision from "@/modules/services/LiveSyncUI/components/Decision.svelte";
    import UserDecisions from "@/modules/services/LiveSyncUI/components/UserDecisions.svelte";
    import { $msg as msg } from "@/common/translation";
    import PlaintextReceiptWarning from "./PlaintextReceiptWarning.svelte";
    import type { DeepSpeakCopiesChoice, DeepSpeakCopiesData } from "./setupDialogTypes";

    type Props = {
        setResult: (result: DeepSpeakCopiesChoice) => void;
        getInitialData?: () => DeepSpeakCopiesData | undefined;
    };
    const { setResult, getInitialData }: Props = $props();
    const data = $derived(getInitialData?.());
</script>

<DialogHeader title={"DeepSpeak " + (data?.role ?? "") + " · " + msg("DeepSpeak.Copies")} />
<Guidance>
    <p>{msg("DeepSpeak.CopiesHelp")}</p>
    <p>{msg("DeepSpeak.CopiesScope")}</p>
    {#if !data?.encrypted}
        <strong>{msg("DeepSpeak.NeedsEncryption")}</strong>
    {:else}
        <p>{msg("DeepSpeak.Prompt")}</p>
    {/if}
    {#if data?.enableUnencryptedContent}
        <PlaintextReceiptWarning />
    {/if}
</Guidance>
<UserDecisions>
    <Decision title={msg("DeepSpeak.Start")} important={true} disabled={!data?.encrypted} commit={() => setResult("pair-existing")} />
    <Decision title={msg("DeepSpeak.Full")} commit={() => setResult("ordinary")} />
    <Decision title={msg("Cancel")} commit={() => setResult("cancelled")} />
</UserDecisions>
