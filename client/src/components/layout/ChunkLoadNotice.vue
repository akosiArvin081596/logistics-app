<template>
  <!-- The toast's own place on screen, which already clears the driver app's bottom bar. -->
  <div v-if="failedPage" class="toast-container">
    <div class="chunk-load-notice" role="alert" data-testid="chunk-load-notice">
      <span :class="{ 'text-hidden': textHidden }">Couldn't load this page.</span>
      <button type="button" @click="reload">Reload</button>
    </div>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { failedPage, loadPage } from '../../lib/chunkLoadRecovery'

const textHidden = ref(false)

// Still offline: the text goes and comes back, which shows the press was taken and makes a screen reader
// say the alert again. The button stays as it is, so the keyboard focus does too.
function reload() {
  if (loadPage(failedPage.value)) return
  textHidden.value = true
  setTimeout(() => { textHidden.value = false }, 300)
}
</script>

<style scoped>
.chunk-load-notice {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.5rem 0.5rem 0.5rem 1rem;
  border: 1px solid #d97706;
  border-radius: 10px;
  background: #fef3c7;
  color: #78350f;
  font-size: 0.9rem;
  font-weight: 600;
  white-space: nowrap;
  box-shadow: var(--shadow-elevated);
  pointer-events: auto;
}
/* visibility, not display: the notice keeps its width while the text is gone. */
.chunk-load-notice .text-hidden {
  visibility: hidden;
}
.chunk-load-notice button {
  min-height: 44px;
  padding: 0 1rem;
  border: 0;
  border-radius: 8px;
  background: #78350f;
  color: #fff;
  font: inherit;
  cursor: pointer;
}
.chunk-load-notice button:focus-visible {
  outline: 2px solid #78350f;
  outline-offset: 2px;
}
</style>
