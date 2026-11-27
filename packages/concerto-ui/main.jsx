import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'

const THEME_KEY = 'concerto.theme'
const rootEl = document.getElementById('root')

try {
  const saved = localStorage.getItem(THEME_KEY)
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved
} catch { /* 隐私模式下忽略 */ }

createRoot(rootEl).render(React.createElement(App, { themeKey: THEME_KEY }))
