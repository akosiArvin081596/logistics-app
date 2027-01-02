<template>
  <Dialog :open="open" @update:open="(v) => { if (!v) emit('close') }">
    <DialogContent class="max-w-[700px] max-h-[88vh] flex flex-col overflow-hidden" style="padding:0;">
      <DialogHeader class="border-b border-gray-100 bg-muted/50" style="padding:1.25rem 1.5rem;">
        <DialogTitle>{{ loadId }}</DialogTitle>
        <DialogDescription>The rate confirmation on file for this cancelled load.</DialogDescription>
      </DialogHeader>
      <div style="padding:1.25rem;overflow-y:auto;flex:1;">
        <RateConPdfSection :load-id="loadId" :open="open" />
      </div>
    </DialogContent>
  </Dialog>
</template>

<script setup>
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import RateConPdfSection from './RateConPdfSection.vue'

// A cancelled load's rate con, from the Cancelled loads page. The load-detail
// tile as it is: its own file route and that route's viewer gate decide what
// shows, and nothing is fetched while the dialog is closed.
defineProps({
  loadId: { type: String, default: '' },
  open: { type: Boolean, default: false },
})
const emit = defineEmits(['close'])
</script>
