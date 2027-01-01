<template>
  <div v-if="outage" class="ai-outage" role="alert">
    <svg class="ao-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" /></svg>
    <div class="ao-text">
      <p class="ao-title">{{ outage.title }}</p>
      <p class="ao-body">{{ outage.body }}</p>
      <p v-if="sinceText" class="ao-since">Since {{ sinceText }}</p>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { fmtAppInstant } from '../../utils/datetime'

// Google refusing the app's Gemini key (aiOutageOf() in lib/aiOutageText.js). No dismiss:
// it goes away by itself once Google answers again.
const props = defineProps({ outage: { type: Object, default: null } })
const sinceText = computed(() => (props.outage && props.outage.since ? fmtAppInstant(props.outage.since) : ''))
</script>

<style scoped>
.ai-outage {
  display: flex;
  align-items: flex-start;
  gap: 0.6rem;
  margin-bottom: 1rem;
  padding: 0.75rem 0.9rem;
  border: 1px solid #fecaca;
  border-radius: 10px;
  background: #fef2f2;
  color: #991b1b;
}
.ao-icon { flex-shrink: 0; margin-top: 0.1rem; }
.ao-text { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.ao-title { margin: 0; font-size: 0.9rem; font-weight: 700; }
.ao-body { margin: 0.2rem 0 0; font-size: 0.85rem; line-height: 1.4; }
.ao-since { margin: 0.3rem 0 0; font-size: 0.75rem; opacity: 0.8; }
</style>
