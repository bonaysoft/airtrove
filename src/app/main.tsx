import '@/styles/globals.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './i18n'
import { inJellyfinDesktop } from '@/shared/lib/jellyfin-desktop'
import { applyTheme, watchTheme } from '@/shared/lib/theme'

applyTheme()
watchTheme()
if (inJellyfinDesktop()) document.documentElement.classList.add('jellyfin-desktop')

const root = document.getElementById('root')

if (!root) {
  throw new Error('Root element #root was not found.')
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
