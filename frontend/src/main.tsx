import React, { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { registerSW } from 'virtual:pwa-register'
import { activatePwaUpdate, configurePwaUpdate, consumeManualUpdateRequest } from './lib/pwaUpdate'
import { OFFLINE_READY_EVENT, UPDATE_READY_EVENT } from './lib/appEvents'
import { readShareToken } from './lib/share'

function registerServiceWorker() {
  const updateServiceWorker = registerSW({
    immediate: true,
    onNeedRefresh() {
      if (consumeManualUpdateRequest()) {
        void activatePwaUpdate()
        return
      }
      window.dispatchEvent(new CustomEvent(UPDATE_READY_EVENT, {
        detail: () => void activatePwaUpdate(),
      }))
    },
    onOfflineReady() {
      window.dispatchEvent(new CustomEvent(OFFLINE_READY_EVENT))
    },
    onRegisteredSW(_swScriptUrl, registration) {
      configurePwaUpdate({ registration })
    },
  })

  configurePwaUpdate({
    activateWaitingWorker: () => updateServiceWorker(true),
  })
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { hasError: boolean; error: any }> {
  constructor(props: { children: React.ReactNode }) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: any) {
    return { hasError: true, error }
  }

  componentDidCatch(error: any, errorInfo: any) {
    console.error("Uncaught Error in OrbitPane:", error, errorInfo)
    
    // Fallback for dynamic import failures if vite:preloadError doesn't catch it
    const errorMsg = error?.message || '';
    if (errorMsg.includes("Failed to fetch dynamically imported module") || errorMsg.includes("Importing a module script failed")) {
      const reloaded = sessionStorage.getItem('chunk-load-error-reloaded');
      if (!reloaded) {
        sessionStorage.setItem('chunk-load-error-reloaded', 'true');
        window.location.reload();
      }
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="app-recovery">
          <section role="alert">
            <h1>页面暂时无法显示</h1>
            <p>{this.state.error?.message || '请重新加载工作台。'}</p>
            <button type="button" className="ui-btn primary" onClick={() => window.location.reload()}>
              重新加载应用
            </button>
          </section>
        </main>
      )
    }
    return this.props.children
  }
}

// Handle dynamic import failures (e.g. after a new deployment)
window.addEventListener('vite:preloadError', (event) => {
  console.warn('vite:preloadError, reloading page...', event)
  window.location.reload()
})

const root = createRoot(document.getElementById('root')!)
const shareToken = readShareToken(window.location.pathname)

if (shareToken) {
  /* A share link is opened by someone who has no account here, so the private
     application is never loaded on this route: no service worker registered on
     their browser, no install prompt, no login screen behind a failed link —
     and the app bundle is not even fetched. */

  /* The app shell pins the document so each pane can scroll itself. A snapshot
     is a page rather than an app, so it takes normal document scrolling back;
     stamped here, before first paint, so the locked rules never apply to it. */
  document.documentElement.dataset.orbitpaneRoute = 'share'
  void import('./components/SharedConversation').then(({ SharedConversation }) => {
    root.render(
      <StrictMode>
        <ErrorBoundary>
          <SharedConversation token={shareToken} />
        </ErrorBoundary>
      </StrictMode>,
    )
  })
} else {
  registerServiceWorker()
  // Imported here rather than at the top of the file so the animation runtime
  // stays out of the entry chunk, which the share route also downloads.
  void Promise.all([import('framer-motion'), import('./App.tsx')]).then(
    ([{ MotionConfig }, { default: App }]) => {
      root.render(
        <StrictMode>
          <ErrorBoundary>
            {/* The CSS `prefers-reduced-motion` block only silences CSS animations.
                Drawers, sheets, dialogs and message entry are all framer-motion, so
                they need this to honour the same preference. */}
            <MotionConfig reducedMotion="user">
              <App />
            </MotionConfig>
          </ErrorBoundary>
        </StrictMode>,
      )
    },
  )
}
