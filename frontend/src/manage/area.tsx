import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react'
import { Routes, Route, Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { ArrowUpRight, UserRound, Server, Globe2, RadioTower, Bell, Settings2 } from 'lucide-react'
import { GlassButtonGroup, GlassButtonGroupItem, GlassButtonGroupSeparator } from '@/components/liquid-glass'
import { GlassToaster } from '@/components/liquid-glass/glass-toast'
import { StreamProvider, useIsSmall, useStream } from '@/app/stream'
import {
  Brand,
  Scene,
  Appearance,
  Nav,
  MobileNav,
  GlassMenu,
  GlassMenuTrigger,
  GlassMenuContent,
  GlassMenuItem,
  GlassMenuSeparator,
  NotFound,
  skyButton,
} from '@/app/shell'
import { Loading, Connection } from '@/app/ui'
import { AuthGate, useAccess } from './auth'
import Machines from './machines'
import '../styles/manage.css'

// Warming a module alone still suspends on first visit because React.lazy
// does not know that the import has resolved. Use an already loaded page
// immediately, and keep the selected component stable for the entire visit.
function section(load: () => Promise<{ default: ComponentType }>) {
  let ready: ComponentType | undefined
  const warm = async () => {
    ready = (await load()).default
  }
  const LazyPage = lazy(load)
  function Page() {
    const [Screen] = useState(() => ready ?? LazyPage)
    return <Screen />
  }
  return Object.assign(Page, { warm })
}
const AlertArea = section(() => import('./alerts'))
const Preferences = section(() => import('./settings'))
const Websites = section(() => import('./websites'))
const Ping = section(() => import('./ping'))
const pages = [AlertArea, Preferences, Websites, Ping]
// Warm only the signed-in workspace. Slow connections and reduced-data users
// keep on-demand loading, and prefetch never issues a data request.
function usePrepareSections() {
  useEffect(() => {
    const network = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } })
      .connection
    if (network?.saveData || /2g|3g/.test(network?.effectiveType || '')) return
    const timer = window.setTimeout(() => {
      if (!document.hidden) void Promise.allSettled(pages.map((page) => page.warm()))
    }, 1800)
    return () => clearTimeout(timer)
  }, [])
}
const nav = [
  { value: '/admin/nodes', label: '节点', icon: <Server /> },
  { value: '/admin/sites', label: '网站', icon: <Globe2 /> },
  { value: '/admin/ping', label: '连通', icon: <RadioTower /> },
  { value: '/admin/alerts', label: '告警', icon: <Bell /> },
  { value: '/admin/settings', label: '设置', icon: <Settings2 /> },
]
function Head({ active }: { active: string }) {
  const small = useIsSmall(),
    go = useNavigate(),
    { logout, session } = useAccess()
  const name = useStream((s) => s.settings.site_title || 'Donson Monitor')
  useEffect(() => {
    document.title = `管理 · ${name}`
  }, [name])
  return (
    <header className="admin-head">
      <div className="wrap toolbar">
        <div className="wordmark">
          <Brand title="管理台" to="/admin/nodes" />
          <small className="preview-label">模拟数据</small>
        </div>
        {!small && <Nav items={nav} active={active} />}
        <div className="actions">
          <Appearance />
          <GlassMenu>
            <GlassButtonGroup aria-label="账号和公开页" material="tinted" className={skyButton}>
              <GlassMenuTrigger asChild>
                <GlassButtonGroupItem aria-label="账号菜单" title="账号菜单" className="!px-2">
                  <UserRound />
                </GlassButtonGroupItem>
              </GlassMenuTrigger>
              <GlassButtonGroupSeparator />
              <GlassButtonGroupItem asChild className="!px-2">
                <Link to="/" aria-label="公开页" title="公开页">
                  <ArrowUpRight />
                </Link>
              </GlassButtonGroupItem>
            </GlassButtonGroup>
            <GlassMenuContent align="end">
              <GlassMenuItem onSelect={() => go('/admin/settings/account')}>账号与安全</GlassMenuItem>
              <GlassMenuItem onSelect={() => go('/admin/settings/audit')}>审计记录</GlassMenuItem>
              <GlassMenuItem onSelect={() => go('/admin/settings/system')}>运行状态</GlassMenuItem>
              <GlassMenuSeparator />
              <GlassMenuItem onSelect={() => void logout()} destructive>
                退出 {session.username.slice(0, 16)}
              </GlassMenuItem>
            </GlassMenuContent>
          </GlassMenu>
        </div>
      </div>
    </header>
  )
}
function Workspace() {
  usePrepareSections()
  const { pathname } = useLocation()
  const active =
    nav.find((n) => pathname === n.value || pathname.startsWith(n.value + '/'))?.value || nav[0].value
  return (
    <div className="admin-layout">
      <Scene />
      <Head active={active} />
      <main id="main" className="admin-content">
        <div className="wrap work-area">
          <MobileNav active={active} items={nav}>
            <Suspense fallback={<Loading />}>
              <Routes>
                <Route index element={<Navigate to="nodes" replace />} />
                <Route path="login" element={<Navigate to="/admin/nodes" replace />} />
                <Route path="nodes/*" element={<Machines />} />
                <Route path="clients" element={<Navigate to="/admin/nodes" replace />} />
                <Route path="sites/*" element={<Websites />} />
                <Route path="websites" element={<Navigate replace to="/admin/sites" />} />
                <Route path="ping/*" element={<Ping />} />
                <Route path="ping-tasks" element={<Navigate replace to="/admin/ping" />} />
                <Route path="settings/*" element={<Preferences />} />
                <Route path="alerts/*" element={<AlertArea />} />
                <Route path="notifications/*" element={<Navigate replace to="/admin/alerts" />} />
                <Route path="account" element={<Navigate replace to="/admin/settings/account" />} />
                <Route path="logs" element={<Navigate replace to="/admin/settings/audit" />} />
                <Route path="about" element={<Navigate replace to="/admin/settings/system" />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </Suspense>
          </MobileNav>
          <footer className="work-foot">
            <Connection />
            <span>Donson Monitor</span>
          </footer>
        </div>
      </main>
    </div>
  )
}
function SignedIn() {
  const { streamEnded } = useAccess()
  return (
    <StreamProvider onRevoked={streamEnded}>
      <Workspace />
      <GlassToaster
        title="操作提示"
        side="bottom"
        align="start"
        className="max-[800px]:!bottom-[108px]"
        gather={false}
        maxVisible={2}
        labels={{ less: '收起', clear: '清空' }}
      />
    </StreamProvider>
  )
}
export default function Area() {
  return (
    <AuthGate>
      <SignedIn />
    </AuthGate>
  )
}
