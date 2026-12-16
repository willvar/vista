import './compat-abort-signal'
import './android-host-state'
import './reset-browser'
import './ui/appearance'
import { createApp, defineComponent, h, nextTick } from 'vue'
import { createRouter, createWebHistory, RouterView, useRoute, type RouteRecordRaw } from 'vue-router'
import App from './App.vue'
import AppProvider from './AppProvider.vue'
import DesktopTitlebar from './DesktopTitlebar.vue'
import { workspaceHome, workspaceIdPattern, routeWorkspaceId } from './client/workspaceScope'
import { installConversationLinks } from './client/conversationLinks'
import MessageFilePreview from './MessageFilePreview.vue'
import ConversationPage from './pages/ConversationPage.vue'
import { i18n, initializeLanguage } from './i18n'
import { installAssetRecovery, showBootFailure } from './asset-recovery'
import { installMobilePageMotion } from './ui/mobilePageMotion'
import { androidBackEvent, consumeMobileBack } from './ui/mobileBack'
import { mobileBackHistory } from './composables/mobileHistory'
import './style.css'
const SettingsPage = () => import('./pages/SettingsPage.vue')
const SessionManagerPage = () => import('./pages/SessionManagerPage.vue')
// The document, router and locale stay alive. Only the data-owning workspace
// is recreated, so streams, editors and revision cursors remain workspace-local.
const ScopedWorkspace = defineComponent({
  setup() {
    const route = useRoute()
    return () => {
      const workspaceId = routeWorkspaceId(route.params)
      return h(App, { key: workspaceId, workspaceId })
    }
  },
})
const routes: RouteRecordRaw[] = [
  { path: '', name: 'home', component: ConversationPage },
  { path: 'settings', name: 'settings-index', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/general', name: 'settings-general', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/personalization', name: 'settings-personalization', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/models', name: 'settings', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/network', name: 'settings-network', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/about', name: 'settings-about', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/storage', name: 'settings-storage', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/statistics', name: 'settings-statistics', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/search', name: 'settings-search', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/mcp', name: 'settings-mcp', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/skills', name: 'settings-skills', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'settings/schedules', name: 'settings-schedules', components: { default: ConversationPage, overlay: SettingsPage }, meta: { workspaceOverlay: 'settings' } },
  { path: 'sessions', name: 'session-manager', components: { default: ConversationPage, overlay: SessionManagerPage }, meta: { workspaceOverlay: 'sessions' } },
  { path: 'schedules', redirect: to => ({ name: 'settings-schedules', params: to.params, query: to.query, hash: to.hash }) },
  { path: 'sessions/:id', name: 'session', component: ConversationPage },
  { path: ':pathMatch(.*)*', redirect: to => workspaceHome(routeWorkspaceId(to.params)) },
]
const mobileHistory = mobileBackHistory(createWebHistory(), consumeMobileBack)
const router = createRouter({ history: mobileHistory.history, routes: [{
  path: `/:workspacePrefix(workspaces)?/:workspaceId(${workspaceIdPattern})?`,
  component: ScopedWorkspace,
  children: routes,
}] })
// Optional parent parameters let named navigation inherit the current workspace.
// Reject a partially matched or noncanonical prefix.
mobileHistory.bind(router)
router.beforeEach(to => !(to.params.workspacePrefix || to.params.workspaceId) || routeWorkspaceId(to.params) !== 'default' || '/')
installAssetRecovery(router)
installMobilePageMotion(router)
const Root = { render: () => h(AppProvider, null, { default: () => [h(DesktopTitlebar), h(RouterView), h(MessageFilePreview)] }) }
initializeLanguage().then(async () => {
  const root = document.getElementById('app')!
  const app = createApp(Root).use(router).use(i18n)
  app.onUnmount(installConversationLinks(router, root))
  const onAndroidBack = (event: Event) => {
    if (mobileHistory.restoring() || consumeMobileBack()) event.preventDefault()
  }
  window.addEventListener(androidBackEvent, onAndroidBack)
  app.onUnmount(() => window.removeEventListener(androidBackEvent, onAndroidBack))
  app.mount(root)
  await router.isReady()
  await nextTick()
  // Signal that the workspace shell can draw. Background data can still be loading.
  document.documentElement.dataset.vistaPageReady = ''
}).catch(showBootFailure)
