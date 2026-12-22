<template>
  <!-- The "Investor privacy" panel on Investor Portals: each switch loads and saves on its own. -->
  <section class="ip-panel" :aria-labelledby="titleId">
    <h3 :id="titleId" class="ip-title">{{ PANEL_TITLE }}</h3>
    <InvestorSwitchRow v-for="s in SWITCHES" :key="s.url" :setting="s" />
  </section>
</template>

<script setup>
import { useId } from 'vue'
import InvestorSwitchRow from './InvestorSwitchRow.vue'
import { PANEL_TITLE, SWITCHES } from '../../lib/investorPrivacy.js'

const titleId = useId()
</script>

<style scoped>
.ip-panel { margin-bottom: 1.25rem; padding: 0.9rem 1rem; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; }
.ip-title { margin: 0 0 0.25rem; font-size: 0.95rem; font-weight: 700; }
</style>
