import { useEffect, useState } from 'react'
import { fetchPublicBootstrap } from '../utils/publicBootstrap'
import { subscribePublicDataUpdated } from '../utils/publicDataEvents'
import { subscribeThemeUpdated } from '../utils/themeEvents'
import { ensureActiveThemeStylesheet, refreshActiveThemeStylesheet } from '../utils/activeThemeStylesheet'
import type { PublicSettings } from '../utils/publicSettings'
import { candidateSnapshot } from './snapshot'
import { useAuth } from '../contexts/AuthContext'
export function allowedImage(input: string | undefined) {
  if (!input) return ''
  try {
    const url = new URL(input, window.location.origin)
    if (url.username || url.password || (candidateSnapshot && url.origin !== window.location.origin)) return ''
    return url.origin === window.location.origin || url.protocol === 'https:' ? url.href : ''
  } catch {
    return ''
  }
}
export function useSite() {
  const { isAuthenticated, authLoading } = useAuth()
  const [site, setSite] = useState<PublicSettings>()
  useEffect(() => {
    if (authLoading) return
    let cancelled = false
    async function update(fresh = false) {
      try {
        const { settings } = await fetchPublicBootstrap({
          cacheBust: fresh,
          includeHidden: isAuthenticated,
        })
        if (cancelled || !settings) return
        setSite(settings)
        document.title = settings.site_title || 'Donson Monitor'
        document.querySelector('meta[name=description]')?.setAttribute('content', settings.site_description)
        if (!['monitor', 'next'].includes(settings.active_theme)) {
          if (fresh) refreshActiveThemeStylesheet({ force: true })
          else ensureActiveThemeStylesheet()
        } else document.getElementById('cf-monitor-active-theme-css')?.remove()
      } catch {
        /* The board owns the connection error and retry action. */
      }
    }
    void update()
    const theme = subscribeThemeUpdated(() => void update(true))
    const data = subscribePublicDataUpdated((detail) => {
      if (!detail?.clients) void update(true)
    })
    return () => {
      cancelled = true
      theme()
      data()
      document.getElementById('cf-monitor-active-theme-css')?.remove()
    }
  }, [authLoading, isAuthenticated])
  return site
}
