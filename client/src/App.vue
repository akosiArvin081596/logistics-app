<template>
  <AppSidebar v-if="showSidebar" />
  <!-- Hamburger: only renders on mobile, for authenticated admin routes.
       Sits above .main content but below the open drawer (drawer z=60,
       backdrop z=40, this button z=50). -->
  <button
    v-if="showSidebar && isMobile"
    class="mobile-menu-btn"
    :class="{ hidden: appShell.sidebarOpen }"
    aria-label="Open menu"
    @click="appShell.toggleSidebar()"
  >
    <span></span><span></span><span></span>
  </button>
  <main :class="['main', { 'no-sidebar': !showSidebar, 'main--mobile': isMobile && showSidebar }]">
    <!-- Sticky "system updating" bar. Lives INSIDE <main> so it inherits the
         sidebar offset on desktop and spans full width on mobile, and so it
         scrolls within the content column rather than floating over the
         sidebar. Renders nothing unless the maintenance flag is on and the
         viewer is in the configured audience. -->
    <MaintenanceBanner />
    <RateConStallBanner />
    <router-view />
  </main>
  <AppToast />
  <ChunkLoadNotice />
  <!-- Teleports to <body>, so its position in this tree is cosmetic. Kept
       outside <main> to make it obvious it is not part of the page flow. -->
  <MaintenanceModal />
  <OffDutyConfirmHost />
</template>

<script setup>
import { computed, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import { useAuthStore } from './stores/auth'
import { useViewport } from './composables/useViewport'
import { useAppShellStore } from './stores/appShell'
import { useMaintenanceStore } from './stores/maintenance'
import AppSidebar from './components/layout/AppSidebar.vue'
import AppToast from './components/layout/AppToast.vue'
import ChunkLoadNotice from './components/layout/ChunkLoadNotice.vue'
import MaintenanceBanner from './components/shared/MaintenanceBanner.vue'
import RateConStallBanner from './components/shared/RateConStallBanner.vue'
import MaintenanceModal from './components/shared/MaintenanceModal.vue'
import OffDutyConfirmHost from './components/shared/OffDutyConfirmHost.vue'

const route = useRoute()
const auth = useAuthStore()
const { isMobile } = useViewport()
const appShell = useAppShellStore()
const maintenance = useMaintenanceStore()

// Fetched once for the whole app. Safe to fire before the session resolves:
// the store's `active` getter also depends on the auth store, so it stays
// false until a session lands and then flips reactively — including on an
// in-SPA login, which is why there is no refetch on route change.
onMounted(() => {
  maintenance.fetchConfig()
})

const showSidebar = computed(() => {
  if (!auth.isAuthenticated) return false
  if (route.meta.noSidebar) return false
  return true
})
</script>

<style>
.main.no-sidebar {
  margin-left: 0;
  width: 100%;
  /* Sidebar-less pages (driver, sign-in, apply, invest, tracking) are kept
     clear of the notch in landscape here; their own fixed headers and bars pad
     the top and bottom (index.html viewport-fit=cover). The insets are 0
     where the device reports none. */
  padding: 0 env(safe-area-inset-right, 0px) 0 env(safe-area-inset-left, 0px);
  height: 100vh;
}
/* Mobile: sidebar overlays instead of pushing, so main takes the full
   width. Desktop behaviour in shared.css is untouched. */
.main.main--mobile {
  margin-left: 0;
  width: 100%;
}

/* Hamburger button. Three bars, clean look, fixed top-left. Fades out
   when the drawer is open so users don't get a stacked-buttons feel —
   the drawer header has its own close X. */
.mobile-menu-btn {
  position: fixed;
  top: max(0.6rem, env(safe-area-inset-top, 0px));
  left: max(0.6rem, env(safe-area-inset-left, 0px));
  width: 44px;
  height: 44px;
  border-radius: 10px;
  border: 1px solid var(--border, #e5e7eb);
  background: var(--surface, #fff);
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.08);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  cursor: pointer;
  z-index: 50;
  padding: 0;
  transition: opacity 0.15s, transform 0.15s;
}
.mobile-menu-btn:hover {
  transform: translateY(-1px);
}
.mobile-menu-btn.hidden {
  opacity: 0;
  pointer-events: none;
}
.mobile-menu-btn span {
  display: block;
  width: 20px;
  height: 2px;
  background: var(--text, #0f172a);
  border-radius: 2px;
}
</style>
