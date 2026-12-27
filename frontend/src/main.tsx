import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { getLocalStorageItem } from './utils/browserStorage'
import { normalizeThemeMode, applyThemeClass } from './utils/themeAppearance'
import './signal/material.css'
import App from './App'
applyThemeClass(
  document.documentElement,
  normalizeThemeMode(getLocalStorageItem('cf-monitor-theme') || 'system'),
  window.matchMedia('(prefers-color-scheme: dark)').matches,
)
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
)
