<template>
  <a
    v-if="shown"
    :href="PREVIEW_PAGE"
    target="_blank"
    rel="noopener"
    class="customer-link-shortcut"
    :title="WORDS.shortcutTitle"
    data-testid="customer-link-shortcut"
  >{{ WORDS.shortcut }}</a>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useApi } from '../../composables/useApi'
import { useAuthStore } from '../../stores/auth'
import { useSocketRefresh } from '../../composables/useSocketRefresh'
import { LINKS_URL, PREVIEW_PAGE, WORDS, shortcutShown } from '../../lib/customerTrackLinks'

// The dashboard's way to what C.H. Robinson's link shows: a Super Admin's, only while the customer
// has an active link. Any other role renders nothing and asks nothing; the preview route's gate is
// the real one.
const auth = useAuthStore()
const api = useApi()
const answer = ref(null)
const shown = computed(() => shortcutShown(auth.user?.role, answer.value))

async function load() {
  if (auth.user?.role !== 'Super Admin') return
  try {
    answer.value = await api.get(LINKS_URL)
  } catch {
    answer.value = null
  }
}

// A link made, regenerated or revoked on another screen shows here without a reload.
useSocketRefresh('customer-track-links:changed', load)
load()
</script>

<style scoped>
/* Beside the dashboard's "Updated" stamp, as an outline button. */
.customer-link-shortcut {
  display: inline-flex;
  align-items: center;
  height: 2rem;
  padding: 0 0.85rem;
  border: 1px solid #e2e4ea;
  border-radius: 9999px;
  background: #fff;
  color: #111827;
  font-size: 12px;
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
}
.customer-link-shortcut:hover,
.customer-link-shortcut:focus-visible {
  background: #f9fafb;
  border-color: #cbd5e1;
}
/* A finger needs a taller target than a mouse. */
@media (max-width: 767px) {
  .customer-link-shortcut { height: 2.75rem; }
}
</style>
