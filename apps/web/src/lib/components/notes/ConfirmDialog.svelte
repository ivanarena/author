<script lang="ts">
  import type { ConfirmDialogModel } from './controller/page-controller.svelte.js';
  import { modalFocus } from './modal-focus';

  let { model }: { model: ConfirmDialogModel } = $props();
</script>

{#if model.confirmRequest}
  {@const request = model.confirmRequest}
  <div class="conflict-backdrop confirm-backdrop" role="presentation">
    <div
      class="conflict-dialog confirm-dialog"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      aria-describedby="confirm-dialog-message"
      tabindex="-1"
      use:modalFocus
      onkeydown={(event) => {
        if (event.key !== 'Escape') return;
        // Only this dialog closes, not whatever is open underneath.
        event.stopPropagation();
        model.answerConfirm(false);
      }}
    >
      <h1 id="confirm-dialog-title">{request.title}</h1>
      <p id="confirm-dialog-message">{request.message}</p>
      <div class="conflict-actions confirm-actions">
        <!-- Cancel first, so it takes the initial focus. -->
        <button type="button" onclick={() => model.answerConfirm(false)}
          >Cancel</button
        >
        <button
          type="button"
          class="danger"
          onclick={() => model.answerConfirm(true)}
          >{request.confirmLabel}</button
        >
      </div>
    </div>
  </div>
{/if}
