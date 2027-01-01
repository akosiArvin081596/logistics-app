import { createRouter, createWebHistory } from 'vue-router'
import { useAuthStore, onSessionResolved, isLeavingPage } from '../stores/auth'
import { failedPage, isChunkLoadError, recoverPage } from '../lib/chunkLoadRecovery'

import LoginView from '../views/LoginView.vue'

const routes = [
  {
    path: '/login',
    name: 'login',
    component: LoginView,
    meta: { public: true, noSidebar: true },
  },
  {
    path: '/apply',
    name: 'apply',
    component: () => import('../views/ApplyView.vue'),
    meta: { public: true, noSidebar: true },
  },
  {
    path: '/invest',
    name: 'invest',
    component: () => import('../views/InvestorApplyView.vue'),
    meta: { public: true, noSidebar: true },
  },
  {
    path: '/track',
    name: 'track-search',
    component: () => import('../views/TrackLoadView.vue'),
    meta: { public: true, noSidebar: true, alwaysPublic: true },
  },
  {
    path: '/track/:loadId',
    name: 'track-load',
    component: () => import('../views/TrackLoadView.vue'),
    meta: { public: true, noSidebar: true, alwaysPublic: true },
  },
  {
    // C.H. Robinson's fleet page: the secret token rides after the #, never in the path.
    path: '/track-fleet',
    name: 'track-fleet',
    component: () => import('../views/FleetTrackView.vue'),
    meta: { public: true, noSidebar: true, alwaysPublic: true },
  },
  {
    path: '/dashboard',
    name: 'dashboard',
    component: () => import('../views/DashboardView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/jobs/new',
    name: 'new-job',
    component: () => import('../views/NewJobView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/tracking',
    name: 'tracking',
    component: () => import('../views/TrackingView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/expenses',
    name: 'expenses',
    component: () => import('../views/ExpensesView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/invoices',
    name: 'invoices',
    component: () => import('../views/InvoicesView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    // GET /api/admin/payroll-check, read only, behind PAYROLL_CHECK_ENABLED. Linked from Invoices.
    path: '/invoices/payroll-check',
    name: 'invoices-payroll-check',
    component: () => import('../views/PayrollCheckView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/messages',
    name: 'messages',
    component: () => import('../views/MessagesView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/notifications',
    name: 'notifications',
    component: () => import('../views/NotificationsView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/data',
    name: 'data-manager',
    component: () => import('../views/DataManagerView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/driver',
    name: 'driver',
    component: () => import('../views/DriverView.vue'),
    meta: { roles: ['Driver', 'Super Admin'], noSidebar: true },
  },
  {
    path: '/investor',
    name: 'investor',
    component: () => import('../views/InvestorView.vue'),
    meta: { roles: ['Super Admin', 'Investor'] },
  },
  {
    path: '/my-payouts',
    name: 'my-payouts',
    component: () => import('../views/MyPayoutsView.vue'),
    meta: { roles: ['Super Admin', 'Investor'] },
  },
  {
    path: '/users',
    name: 'users',
    component: () => import('../views/UsersView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/trucks',
    name: 'trucks',
    component: () => import('../views/TrucksView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher', 'Investor'] },
  },
  {
    path: '/investors',
    name: 'investors',
    component: () => import('../views/InvestorsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/investor-portals',
    name: 'investor-portals',
    component: () => import('../views/InvestorPortalsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/investor-portals/:userId',
    name: 'investor-portal-preview',
    component: () => import('../views/InvestorPortalPreviewView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/payouts',
    name: 'payouts',
    component: () => import('../views/PayoutsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/drivers',
    name: 'drivers-db',
    component: () => import('../views/DriversDbView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/trailers',
    name: 'trailers',
    component: () => import('../views/TrailersView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/applications',
    name: 'applications',
    component: () => import('../views/ApplicationsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/investor-applications',
    name: 'investor-applications',
    component: () => import('../views/InvestorApplicationsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/admin/tools',
    name: 'admin-tools',
    component: () => import('../views/AdminToolsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/admin/fleet-health',
    name: 'admin-fleet-health',
    component: () => import('../views/FleetHealthView.vue'),
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/analytics',
    name: 'analytics',
    component: () => import('../views/AnalyticsView.vue'),
    // Dispatcher too, unlike Financials: miles driven carry no money and
    // dispatch is who plans against them.
    meta: { roles: ['Super Admin', 'Dispatcher'] },
  },
  {
    path: '/admin/financials',
    name: 'admin-financials',
    component: () => import('../views/FinancialsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/admin/driver-pay-overrides',
    name: 'admin-driver-pay-overrides',
    component: () => import('../views/DriverPayOverridesView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    // GET /api/admin/deleted-loads, a list only (no restore). Linked from Active Loads.
    path: '/admin/deleted-loads',
    name: 'admin-deleted-loads',
    component: () => import('../views/DeletedLoadsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    // GET /api/admin/cancelled-loads, a list only. Linked from Active Loads.
    path: '/admin/cancelled-loads',
    name: 'admin-cancelled-loads',
    component: () => import('../views/CancelledLoadsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/archive',
    name: 'archive',
    component: () => import('../views/ArchiveView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/account/change-password',
    name: 'change-password',
    component: () => import('../views/ChangePasswordView.vue'),
    meta: { noSidebar: true, forcedPasswordChange: true },
  },
  {
    path: '/admin/data-issues',
    name: 'admin-data-issues',
    component: () => import('../views/DataIssuesView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    // Countersigning is the company's act: Super Admin only, as on the server.
    path: '/admin/passenger-authorizations',
    name: 'admin-passenger-authorizations',
    component: () => import('../views/PassengerAuthorizationsView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/admin/kpis',
    name: 'kpis',
    component: () => import('../views/KpisView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/admin/integrations/chr',
    name: 'chr-integration',
    component: () => import('../views/ChrIntegrationView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    // Create, regenerate and revoke a customer's tracking link; Super Admin only, as on the server.
    path: '/admin/customer-tracking-links',
    name: 'admin-customer-tracking-links',
    component: () => import('../views/CustomerTrackLinksView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    // What the customer's active link shows, signed in; Super Admin only, as on the server. No
    // sidebar, so it looks as the customer's own page does.
    path: '/admin/customer-tracking-links/preview',
    name: 'admin-customer-tracking-link-preview',
    component: () => import('../views/FleetTrackView.vue'),
    props: { preview: true },
    meta: { roles: ['Super Admin'], noSidebar: true },
  },
  {
    // The assistant: its switch and tokens; Super Admin only, as on the server.
    path: '/admin/assistant-access',
    name: 'admin-assistant-access',
    component: () => import('../views/AssistantAccessView.vue'),
    meta: { roles: ['Super Admin'] },
  },
  {
    path: '/',
    redirect: '/login',
  },
  {
    path: '/:pathMatch(.*)*',
    redirect: '/',
  },
]

const router = createRouter({
  history: createWebHistory(),
  routes,
})

router.beforeEach(async (to) => {
  const auth = useAuthStore()

  // Sign-out, and a sign-in as a different person, load a fresh page
  // (stores/auth.js). This page opens no signed-in screen again: LoginView's own
  // navigation to the new user's home waits for the fresh page, and a page signed
  // out with no fresh page on the way (no signal, or another tab's sign-out it
  // could not confirm) goes to the app's own login screen. Public pages stay
  // reachable.
  if (isLeavingPage() && !to.meta.public) return auth.isAuthenticated ? false : { name: 'login' }

  if (auth.isLoading) {
    await auth.checkSession()
  }

  // Public pages. `alwaysPublic` routes (like /track) stay reachable even
  // for logged-in admins — handy when a dispatcher wants to preview what a
  // customer sees.
  if (to.meta.public) {
    if (auth.isAuthenticated && !to.meta.alwaysPublic) return { path: auth.roleHome }
    return true
  }

  // Not authenticated
  if (!auth.isAuthenticated) {
    return { name: 'login' }
  }

  // Forced password change — drivers provisioned via /applications acceptance
  // land here on first login. Everything else is blocked until they rotate
  // the temp credential they got by email.
  if (auth.user?.mustChangePassword && !to.meta.forcedPasswordChange) {
    return { name: 'change-password' }
  }
  if (!auth.user?.mustChangePassword && to.meta.forcedPasswordChange) {
    return { path: auth.roleHome }
  }

  // Role check
  if (to.meta.roles && !to.meta.roles.includes(auth.user.role)) {
    return { path: auth.roleHome }
  }

  return true
})

// Runs after the guard above, so it holds the page the user is really being taken to.
let latest = null
router.beforeEach((to) => {
  latest = to
})

// Registering a handler turns off the router's own console.error, so log here. A file that fails after the
// user has moved on, or while stores/auth.js is loading a fresh page, must not move them again.
router.onError((error, to) => {
  console.error(error)
  if (!isChunkLoadError(error) || to !== latest || isLeavingPage()) return
  recoverPage(to)
})

router.afterEach((to, from, failure) => {
  if (!failure) failedPage.value = ''
})

// When the first navigation could not reach the server, the session goes on being
// checked in the background (stores/auth.js, rules in lib/sessionCheck.js). An
// answer that changes what the guard above decides (signed out, a different user
// or role, a forced password change) re-runs that guard on the page the user is
// on, instead of waiting for a navigation that may never come in the single-page
// driver app. `force` is what makes a same-location replace run the guards at all;
// isReady() keeps it from cancelling a first navigation still loading its chunk.
//
// Public pages have nothing to re-decide, except /login, whose whole purpose is
// getting in: a cookie that was valid all along takes the user to their home
// screen without another password entry. A tab that another tab signed out gets
// here too, and the guard's first rule sends it to /login.
onSessionResolved(() => {
  router
    .isReady()
    .then(() => {
      const current = router.currentRoute.value
      if (current.meta.public && current.name !== 'login') return
      return router.replace({ path: current.path, query: current.query, hash: current.hash, force: true })
    })
    .catch(() => {
      /* superseded by another navigation: nothing to do */
    })
})

export default router
