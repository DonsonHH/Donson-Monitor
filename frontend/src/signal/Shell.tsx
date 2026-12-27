import { useState, useEffect, useSyncExternalStore } from 'react'
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { Sun, Moon, Settings2, Server, Globe2 } from 'lucide-react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { GlassTabBar, GlassTabBarPanel } from '@/components/liquid-glass/glass-tab-bar'
import {
  GlassMenu,
  GlassMenuTrigger,
  GlassMenuContent,
  GlassMenuRadioGroup,
  GlassMenuRadioItem,
} from '@/components/liquid-glass/glass-menu'
import { useTheme } from '../contexts/ThemeContext'
import { useAuth } from '../contexts/AuthContext'
import { useSite, allowedImage } from './useSite'
import { candidateSnapshot } from './snapshot'
import './signal.css'

const local = location.hostname === '127.0.0.1'
export function usePreview() {
  const [preview, setPreview] = useState(false)
  useEffect(() => {
    if (local && !candidateSnapshot)
      fetch('/api/preview')
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => setPreview(data?.preview === true))
        .catch(() => {})
  }, [])
  return preview
}
export function Logo({ title, image }: { title?: string; image?: string }) {
  return (
    <Link className="sig-logo" to="/">
      <img src={allowedImage(image) || '/favicon.svg'} alt="" />
      {title && title !== 'Donson Monitor' ? (
        <b>{title}</b>
      ) : (
        <>
          Donson <span>Monitor</span>
        </>
      )}
    </Link>
  )
}

export function Appearance() {
  const { theme, isDark, setTheme } = useTheme()
  return (
    <GlassMenu>
      <GlassMenuTrigger asChild>
        <GlassButton
          size="lg"
          material="tinted"
          className="w-12 !px-0 bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100"
          aria-label="页面外观"
          icon={isDark ? <Moon /> : <Sun />}
        />
      </GlassMenuTrigger>
      <GlassMenuContent align="end" side="bottom">
        <GlassMenuRadioGroup
          value={theme}
          onValueChange={(v) => {
            if (v === 'dark' || v === 'light' || v === 'system') setTheme(v)
          }}
        >
          <GlassMenuRadioItem closeOnSelect value="system">
            跟随系统
          </GlassMenuRadioItem>
          <GlassMenuRadioItem closeOnSelect value="light">
            浅色
          </GlassMenuRadioItem>
          <GlassMenuRadioItem closeOnSelect value="dark">
            深色
          </GlassMenuRadioItem>
        </GlassMenuRadioGroup>
      </GlassMenuContent>
    </GlassMenu>
  )
}
const sections = [
  { value: 'nodes', label: '服务器', icon: <Server /> },
  { value: 'sites', label: '网站', icon: <Globe2 /> },
] as const
const narrow = matchMedia('(max-width: 660px)')
function observeWidth(fn: () => void) {
  narrow.addEventListener('change', fn)
  return () => narrow.removeEventListener('change', fn)
}
export function Shell() {
  const { isAuthenticated } = useAuth(),
    loc = useLocation(),
    navigate = useNavigate(),
    preview = usePreview()
  const phone = useSyncExternalStore(observeWidth, () => narrow.matches)
  const site = useSite()
  const settings = site?.theme_settings
  const background = (v?: string) => (allowedImage(v) ? 'url(' + JSON.stringify(allowedImage(v)) + ')' : 'none')
  const look = {
    '--wide': background(settings?.backgroundImageUrlDesktop),
    '--narrow': background(settings?.backgroundImageUrlMobile || settings?.backgroundImageUrlDesktop),
    '--content': (settings?.mainContentWidth ?? 100) * 11.9 + 'px',
  } as React.CSSProperties
  const tab = new URLSearchParams(loc.search).get('view') === 'websites' ? 'sites' : 'nodes'
  const go = (value: string) => {
    navigate(value === 'sites' ? '/?view=websites' : '/')
    window.scrollTo({ top: 0, behavior: 'instant' })
  }
  const page = (
    <main className="sig-main">
      {candidateSnapshot && (
        <div className="sig-alert">
          只读快照 · {new Date(candidateSnapshot).toLocaleString('zh-CN')} · 尚未接入实时探针
        </div>
      )}
      {site?.site_subtitle && loc.pathname === '/' && <div className="sig-subtitle">{site.site_subtitle}</div>}
      <Outlet />
    </main>
  )
  return (
    <div className="sig sig-site" style={look}>
      <header className="sig-header">
        <div>
          <Logo title={site?.site_title} image={site?.site_logo_url} />
          {!phone && (
            <div className="sig-sections">
              <GlassTabs size="lg" aria-label="监测分类" value={tab} onValueChange={go} options={sections} />
            </div>
          )}
          <div className="sig-right">
            {preview && <span className="sig-demo">模拟数据</span>}
            <Appearance />
            {candidateSnapshot ? (
              <span className="sig-demo">只读候选版</span>
            ) : (
              <GlassButton
                asChild
                size="lg"
                material="tinted"
                className="bg-slate-900 text-white dark:bg-sky-200 dark:text-slate-950 max-[380px]:!px-4"
                icon={<Settings2 />}
              >
                <Link to={isAuthenticated ? '/admin' : '/login'}>管理</Link>
              </GlassButton>
            )}
          </div>
        </div>
      </header>
      {phone ? (
        <GlassTabBar
          items={sections}
          aria-label="监测分类"
          value={tab}
          onValueChange={go}
          className="fixed left-1/2 z-50 -translate-x-1/2 bottom-[max(16px,env(safe-area-inset-bottom))]"
        >
          {sections.map((section) => (
            <GlassTabBarPanel value={section.value} key={section.value} keepMounted={false}>
              {section.value === tab ? page : null}
            </GlassTabBarPanel>
          ))}
        </GlassTabBar>
      ) : (
        page
      )}
    </div>
  )
}
