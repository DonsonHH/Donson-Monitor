import { useEffect, useId, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { Moon, Sun, Monitor, GalleryVerticalEnd, Settings2, LayoutGrid, Server, Globe2 } from 'lucide-react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import {
  GlassMenu,
  GlassMenuContent,
  GlassMenuTrigger,
  GlassMenuSeparator,
  GlassMenuItem,
} from '@/components/liquid-glass/glass-menu'
import { GlassTabBar, GlassTabBarPanel } from '@/components/liquid-glass/glass-tab-bar'
import { useIsSmall, useStream } from './stream'
import { iconSize, mainButton } from './ui'
import { LiveStatus, Summary } from '@/monitor/overview'

const system = matchMedia('(prefers-color-scheme: dark)')
const modes = [
  { value: 'light', label: <Sun aria-hidden />, 'aria-label': '浅色' },
  { value: 'dark', label: <Moon aria-hidden />, 'aria-label': '深色' },
  { value: 'auto', label: <Monitor aria-hidden />, 'aria-label': '跟随系统' },
]
export const skyButton = 'bg-sky-100 text-sky-950'
export function readTheme() {
  try {
    const mode = localStorage.getItem('monitor.appearance')
    return mode === 'dark' || mode === 'light' ? mode : 'auto'
  } catch {
    return 'auto'
  }
}
export function applyTheme(value: string) {
  const dark = value === 'dark' || (value !== 'light' && system.matches)
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.documentElement.classList.toggle('dark', dark)
}
export function Appearance() {
  const [theme, choose] = useState<string>(readTheme)
  useEffect(() => {
    const sync = () => applyTheme(theme)
    const update = (e: StorageEvent) => {
      if (e.key === 'monitor.appearance' || e.key === null) choose(readTheme())
    }
    sync()
    system.addEventListener('change', sync)
    window.addEventListener('storage', update)
    return () => {
      system.removeEventListener('change', sync)
      window.removeEventListener('storage', update)
    }
  }, [theme])
  return (
    <GlassTabs
      aria-label="切换外观"
      className="sky-tabs appearance bg-sky-100/90"
      highlightClassName="bg-white"
      surface="liquid"
      value={theme}
      options={modes}
      onValueChange={(v) => {
        choose(v)
        try {
          localStorage.setItem('monitor.appearance', v)
        } catch {}
      }}
    />
  )
}
export function Brand({ title = 'Donson Monitor', to = '/' }: { title?: string; to?: string }) {
  return (
    <Link className="brand" to={to}>
      <svg viewBox="0 0 38 38" width="35" height="35" fill="none" aria-hidden>
        <path
          d="M8 6.5h10.5a12.5 12.5 0 1 1 0 25H8V27m0-14V6.5"
          stroke="currentColor"
          strokeWidth="3.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M3 20h7.5l3-5 4.5 10 3.4-7.5 1.6 2.5h4"
          stroke="currentColor"
          strokeWidth="2.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <span>{title}</span>
    </Link>
  )
}
export function Scene() {
  return (
    <div className="scene" aria-hidden>
      <img fetchPriority="high" alt="" src="/ridge.webp" />
      <div />
    </div>
  )
}
const entries = [
  { value: '/', label: '总览', icon: <LayoutGrid /> },
  { value: '/nodes', label: '节点', icon: <Server /> },
  { value: '/sites', label: '网站', icon: <Globe2 /> },
]
export function MobileNav({
  items,
  active,
  children,
}: {
  items: typeof entries
  active: string
  children: ReactNode
}) {
  const navigate = useNavigate()
  const small = useIsSmall()
  const content = useId()
  return (
    <>
      <div id={content} className="mobile-panel">
        {children}
      </div>
      {small && (
        <GlassTabBar
          className="mobile-dock min-[801px]:hidden !max-w-[calc(100vw-24px)] fixed left-1/2 -translate-x-1/2 z-40 bottom-[max(16px,env(safe-area-inset-bottom))]"
          tint={0.82}
          aria-label="主导航"
          items={items}
          value={active}
          onValueChange={(v) => navigate(v)}
        >
          {items.map((i) => (
            <GlassTabBarPanel
              value={i.value}
              key={i.value}
              keepMounted={false}
              className="contents"
              aria-owns={active === i.value ? content : undefined}
            />
          ))}
        </GlassTabBar>
      )}
    </>
  )
}
export function Nav({ items, active }: { items: typeof entries; active: string }) {
  const go = useNavigate()
  return (
    <GlassTabs
      surface="liquid"
      className="sky-tabs bg-sky-100/90"
      highlightClassName="bg-white"
      aria-label="主导航"
      options={items}
      value={active}
      onValueChange={(v) => go(v)}
    />
  )
}
function PublicHeader({ active }: { active: string }) {
  const title = useStream((s) => s.settings.site_title || 'Donson Monitor')
  const desc = useStream((s) => s.settings.site_description)
  const subtitle = useStream((s) => s.settings.site_subtitle)
  const snapshot = useStream((s) => s.frozen)
  const small = useIsSmall()
  useEffect(() => {
    document.title = title
    document.querySelector('meta[name="description"]')?.setAttribute('content', desc || title)
  }, [title, desc])
  return (
    <header className={active === '/' ? 'masthead expanded' : 'masthead'}>
      <div className="wrap toolbar">
        <div className="wordmark">
          <Brand title={title} />
          <small className="preview-label">模拟数据</small>
        </div>
        {!small && <Nav items={entries} active={active} />}
        <div className="actions">
          <Appearance />
          {!snapshot && (
            <GlassButton
              asChild
              icon={<Settings2 />}
              iconPosition="start"
              aria-label="管理"
              material="tinted"
              className={`${skyButton} ${small ? iconSize.md : ''}`}
            >
              <Link to="/admin">{!small && '管理'}</Link>
            </GlassButton>
          )}
        </div>
      </div>
      <div className="wrap headline">
        {active === '/' ? (
          <div>
            <h1 className="sr-only">监测总览</h1>
            {subtitle && <p className="byline">{subtitle}</p>}
            <Summary />
          </div>
        ) : (
          <div className="crumbs">
            <Link to="/">总览</Link>
            <span>/</span>
            {active === '/nodes' ? '节点' : '网站'}
          </div>
        )}
        <LiveStatus />
      </div>
    </header>
  )
}
export function PublicFrame({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const active = pathname.startsWith('/nodes') ? '/nodes' : pathname.startsWith('/sites') ? '/sites' : '/'
  return (
    <div className="public-layout">
      <Scene />
      <PublicHeader active={active} />
      <main className="wrap main" id="main">
        <MobileNav items={entries} active={active}>
          {children}
        </MobileNav>
      </main>
    </div>
  )
}
export function NotFound() {
  return (
    <section className="not-found">
      <GalleryVerticalEnd />
      <h1>这个页面不存在</h1>
      <GlassButton asChild material="tinted" className={mainButton}>
        <Link to="/">返回总览</Link>
      </GlassButton>
    </section>
  )
}
export { GlassMenu, GlassMenuContent, GlassMenuTrigger, GlassMenuItem, GlassMenuSeparator }
