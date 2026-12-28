<script>
  let { open = $bindable(false), title, confirmLabel = 'Delete', onConfirm, children } = $props();
  let dialog;

  $effect(() => {
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  });

  function confirm() {
    open = false;
    onConfirm();
  }
</script>

<dialog
  id="confirm-dialog"
  class="confirm-dialog"
  aria-labelledby="confirm-title"
  bind:this={dialog}
  oncancel={() => (open = false)}
  onclose={() => (open = dialog.open)}
  onclick={(event) => event.target === dialog && (open = false)}
>
  <div class="dialog-panel">
    <h2 id="confirm-title">{title}</h2>
    <div class="dialog-body">{@render children?.()}</div>
    <div class="dialog-actions">
      <button type="button" class="cancel" onclick={() => (open = false)}>Cancel</button>
      <button type="button" class="danger" onclick={confirm}>{confirmLabel}</button>
    </div>
  </div>
</dialog>

<style>
  .confirm-dialog {
    width: 100%;
    height: 100%;
    max-width: none;
    max-height: none;
    margin: 0;
    padding: 16px;
    border: 0;
    background: transparent;
    color: var(--text);
  }
  .confirm-dialog[open] {
    display: grid;
    place-items: center;
  }
  .confirm-dialog::backdrop {
    background: var(--overlay);
  }
  .dialog-panel {
    width: min(410px, 100%);
    max-height: 100%;
    overflow: auto;
    padding: 0 22px 20px;
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    background: var(--surface-raised);
    box-shadow: 0 25px 90px var(--shadow);
  }
  h2 {
    font-size: 18px;
    letter-spacing: -0.3px;
  }
  .dialog-body {
    color: var(--text-secondary);
    font-size: 13px;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 18px;
  }
  .dialog-actions button {
    padding: 6px 14px;
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    background: var(--surface-control);
    color: var(--text-secondary);
    font-size: 13px;
    font-weight: 600;
  }
  .dialog-actions button:hover {
    background: var(--surface-hover);
    color: var(--text);
  }
  .dialog-actions button:focus-visible {
    outline: none;
    box-shadow: inset 0 0 0 2px var(--accent-hover);
  }
  .dialog-actions .danger {
    border-color: var(--del);
    background: var(--del-bg);
    color: var(--del);
  }
  .dialog-actions .danger:hover {
    background: var(--del);
    color: var(--text);
  }
</style>
