import { applyWebFonts } from './lib/fonts'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { Locale } from 'vant'
import enUS from 'vant/es/locale/lang/en-US'
import App from './App.vue'
import router from './router'
import { noteChunkLoadError } from './lib/chunkLoadRecovery'
import './assets/shared.css'

// Applies the webfont stylesheet index.html preloaded. First statement so the
// swap is queued ahead of app boot — see lib/fonts.js for why it is not simply
// a <link rel="stylesheet"> in the HTML.
applyWebFonts()

Locale.use('en-US', enUS)

const app = createApp(App)

app.config.errorHandler = (err) => {
  const msg = err?.message || ''
  if (msg.includes('insertBefore') || msg.includes('nextSibling') || msg.includes('subTree') || msg.includes('emitsOptions')) {
    return
  }
  console.error(err)
}

// Only marks the error; the router reloads (router/index.js). A reload here would also fire for the PDF viewer
// and photo converter, which have their own fallbacks, and lose what the user was typing.
window.addEventListener('vite:preloadError', (event) => noteChunkLoadError(event.payload))

app.use(createPinia())
app.use(router)
app.mount('#app')
