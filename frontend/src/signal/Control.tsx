import { toast } from '@/components/liquid-glass/glass-toast'
import { GlassSearch } from '@/components/liquid-glass/glass-search'
import { useEffect, useRef, useSyncExternalStore, Suspense } from 'react'
import { Navigate, Link, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { ArrowLeft, LogOut, UserRound, Menu, PanelsTopLeft, Settings2 } from 'lucide-react'
import { GlassBadge, GlassButton } from '@/components/liquid-glass'
import {
  GlassDropdownMenu,
  GlassDropdownMenuTrigger,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuSeparator,
} from '@/components/liquid-glass/glass-dropdown-menu'
import { adminMenuItems, isAdminMenuPathActive } from '../pages/admin/adminMenu'
import { Logo, usePreview, Appearance } from './Shell'
import { useAuth } from '../contexts/AuthContext'
import {
  GlassMenu,
  GlassMenuContent,
  GlassMenuItem,
  GlassMenuSeparator,
  GlassMenuTrigger,
} from '@/components/liquid-glass/glass-menu'
import { primary, secondary } from './Forms'
const narrow = matchMedia('(max-width:780px)')
function watchScreen(fn: () => void) {
  narrow.addEventListener('change', fn)
  return () => narrow.removeEventListener('change', fn)
}
const navigation = [
  {
    value: 'pages',
    label: '管理页面',
    icon: <PanelsTopLeft />,
    items: adminMenuItems.map((item) => ({ value: item.path, label: item.label, icon: item.icon })),
  },
  {
    value: 'options',
    label: '设置',
    icon: <Settings2 />,
    items: adminMenuItems.flatMap((item) =>
      (item.children || []).map((child) => ({
        value: child.path,
        label: child.label,
        icon: child.icon,
        description: item.label,
      })),
    ),
  },
]
export default function Control() {
  const navigate = useNavigate()
  const { authLoading, isAuthenticated, logout } = useAuth(),
    location = useLocation(),
    preview = usePreview()
  const phone = useSyncExternalStore(watchScreen, () => narrow.matches)
  const content = useRef<HTMLElement>(null)
  useEffect(() => {
    content.current?.scrollTo({ top: 0, left: 0 })
  }, [location.pathname])
  if (authLoading) return <div className="sig-empty">正在验证登录状态…</div>
  if (!isAuthenticated)
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />
  return (
    <div className="sig sig-control">
      <header className="sig-header">
        <div>
          {phone && (
            <GlassMenu>
              <GlassMenuTrigger asChild>
                <GlassButton
                  size="lg"
                  aria-label="管理菜单"
                  className={`w-12 !px-0 ${secondary}`}
                  material="tinted"
                  icon={<Menu />}
                />
              </GlassMenuTrigger>
              <GlassMenuContent align="start">
                <GlassMenuItem onSelect={() => navigate('/')}>
                  <ArrowLeft />
                  返回概览
                </GlassMenuItem>
                <GlassMenuSeparator />
                {adminMenuItems.map((item) => (
                  <GlassMenuItem key={item.path} onSelect={() => navigate(item.path)}>
                    {item.icon}
                    {item.label}
                  </GlassMenuItem>
                ))}
              </GlassMenuContent>
            </GlassMenu>
          )}
          <Logo />
          {!phone && (
            <div className="sig-admin-find">
              <GlassSearch
                label="查找管理功能"
                placeholder="查找管理功能"
                material="tinted"
                className="w-full text-slate-900 dark:text-slate-100 [&>div]:bg-blue-50 dark:[&>div]:bg-slate-800"
                limit={3}
                layers={navigation}
                empty="未找到对应功能"
                onAction={(item) => navigate(item.value)}
              />
            </div>
          )}
          <div className="sig-right">
            {preview && (
              <span className="sig-demo">
                <GlassBadge className="bg-teal-700 text-white">演示</GlassBadge>
              </span>
            )}
            <Appearance />
            <GlassDropdownMenu>
              <GlassDropdownMenuTrigger asChild>
                <GlassButton
                  icon={<UserRound />}
                  aria-label="账户菜单"
                  size="lg"
                  material="tinted"
                  className="w-12 !px-0 bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100"
                />
              </GlassDropdownMenuTrigger>
              <GlassDropdownMenuContent align="end">
                <GlassDropdownMenuItem onSelect={() => navigate('/admin/account')}>
                  <UserRound />
                  账户设置
                </GlassDropdownMenuItem>
                <GlassDropdownMenuSeparator />
                <GlassDropdownMenuItem
                  onSelect={async () => {
                    if (!(await logout())) toast.error('退出未完成，请检查网络后重试')
                  }}
                >
                  <LogOut />
                  退出登录
                </GlassDropdownMenuItem>
              </GlassDropdownMenuContent>
            </GlassDropdownMenu>
          </div>
        </div>
      </header>
      <div className="sig-console">
        {!phone && (
          <aside aria-label="管理导航" className="mn-rail">
            <GlassButton
              asChild
              material="tinted"
              className={`w-full !justify-start !px-4 ${secondary}`}
              icon={<ArrowLeft />}
              iconPosition="start"
            >
              <Link to="/">返回概览</Link>
            </GlassButton>
            {['监测', '配置', '系统'].map((section) => (
              <nav aria-label={section} key={section}>
                {adminMenuItems
                  .filter((item) => item.section === section)
                  .map((item) => {
                    const active = isAdminMenuPathActive(item.path, location.pathname)
                    return (
                      <GlassButton
                        asChild
                        key={item.path}
                        icon={item.icon}
                        iconPosition="start"
                        material="tinted"
                        className={`w-full !justify-start !px-4 ${active ? primary : 'bg-blue-50 text-slate-700 dark:bg-slate-800 dark:text-slate-200'}`}
                      >
                        <Link to={item.path} aria-current={active ? 'page' : undefined}>
                          {item.label}
                        </Link>
                      </GlassButton>
                    )
                  })}
              </nav>
            ))}
          </aside>
        )}
        <main ref={content} className="sig-work" aria-label="管理内容">
          <Suspense
            fallback={
              <div className="sig-empty" role="status">
                正在加载…
              </div>
            }
          >
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
  )
}
