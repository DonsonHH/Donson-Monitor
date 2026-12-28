import { Component, lazy, Suspense, useLayoutEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom'
import { GlassSurfaceProvider, GlassButton, setGlassTempo } from '@/components/liquid-glass'
import { GlassToaster } from '@/components/liquid-glass/glass-toast'
import { PublicFrame, applyTheme, readTheme, NotFound } from './app/shell'
import { Loading, mainButton } from './app/ui'
import { StreamProvider } from './app/stream'
import Overview from './monitor/overview'
import { Nodes, Sites } from './monitor/lists'
import { SiteProvider } from './monitor/sites'
import './styles/core.css'
import './styles/monitor.css'

const NodeDetail = lazy(() => import('./monitor/node'))
const SiteDetail = lazy(() => import('./monitor/website'))
const AccountArea = lazy(() => import('./manage/area'))
function RedirectNode() {
  const { id } = useParams()
  return <Navigate replace to={'/nodes/' + encodeURIComponent(id || '')} />
}
function Public() {
  const { search, pathname } = useLocation()
  if (pathname === '/' && new URLSearchParams(search).get('view') === 'websites')
    return <Navigate replace to="/sites" />
  return (
    <StreamProvider>
      <SiteProvider>
        <PublicFrame>
          <Suspense fallback={<Loading />}>
            <Routes>
              <Route index element={<Overview />} />
              <Route path="nodes" element={<Nodes />} />
              <Route path="nodes/:id" element={<NodeDetail />} />
              <Route path="sites" element={<Sites />} />
              <Route path="sites/:id" element={<SiteDetail />} />
              <Route path="instance/:id" element={<RedirectNode />} />
              <Route path="telemetry/:id" element={<RedirectNode />} />
              <Route path="websites" element={<Navigate replace to="/sites" />} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </Suspense>
        </PublicFrame>
      </SiteProvider>
    </StreamProvider>
  )
}
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <main className="not-found">
        <h1>页面未能载入</h1>
        <GlassButton className={mainButton} material="tinted" onClick={() => location.reload()}>
          重新加载
        </GlassButton>
      </main>
    ) : (
      this.props.children
    )
  }
}
function App() {
  const location = useLocation()
  useLayoutEffect(() => {
    document.getElementById('viewport')?.scrollTo(0, 0)
    document.getElementById('main')?.scrollTo(0, 0)
  }, [location.pathname])
  return (
    <GlassSurfaceProvider surface="liquid">
      <Boundary>
        <div id="viewport">
          <Suspense fallback={<Loading />}>
            <Routes>
              <Route path="/admin/*" element={<AccountArea />} />
              <Route path="/login" element={<Navigate replace to="/admin/login" />} />
              <Route path="/*" element={<Public />} />
            </Routes>
          </Suspense>
        </div>
        <GlassToaster
          title="操作提示"
          side="bottom"
          align="start"
          className="max-[800px]:!bottom-[108px]"
          gather={false}
          maxVisible={2}
          labels={{ less: '收起', clear: '清空' }}
        />
      </Boundary>
    </GlassSurfaceProvider>
  )
}
applyTheme(readTheme())
setGlassTempo('quick')
createRoot(document.getElementById('root')!).render(
  <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <App />
  </BrowserRouter>,
)
