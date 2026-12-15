import { installWindowCloseGuard } from './api'
import { toast } from './store/toastStore'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { ErrorBoundary } from './ErrorBoundary'
import './styles/global.css'


try {
  const cachedTheme = localStorage.getItem('patty-theme')
  if (cachedTheme) {
    document.documentElement.dataset.theme = cachedTheme
    const vars: unknown = JSON.parse(localStorage.getItem('patty-boot-ui') ?? 'null')
    if (vars && typeof vars === 'object') {
      for (const [key, value] of Object.entries(vars)) {
        if (key.startsWith('--') && typeof value === 'string') {
          document.documentElement.style.setProperty(key, value)
        }
      }
    }
  }
} catch {

}

void installWindowCloseGuard().catch(() => toast('Could not monitor Windows close requests. Use the title bar to save and close.'))

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
)

if (import.meta.env.MODE === 'benchmark') {
  void import('./benchmark/run').then(({ run }) => run())
}
if (import.meta.env.MODE === 'integration') {
  void import('./verification/native').then(({ run }) => run())
}
