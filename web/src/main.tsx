import { createRoot } from 'react-dom/client'
import { App } from './App'
import { applySidebarWidth, applyTextSize, applyTheme, applyWidth, useStore } from './store'
import { start as startShell } from './offline/shell'
import { initTabs } from './tabs'
import './index.css'

const { theme, lang, fullWidth, textSize, sidebarWidth } = useStore.getState()
applySidebarWidth(sidebarWidth)
applyTheme(theme)
applyTextSize(textSize)
applyWidth(fullWidth)
document.documentElement.lang = lang

initTabs() // the tabs this device had open

startShell() // the service worker, if this device keeps the vault offline

createRoot(document.getElementById('root')!).render(<App />)
