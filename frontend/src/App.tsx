import React, { Suspense, lazy } from 'react'
import { Navigate, Routes, Route, useLocation, useParams } from 'react-router-dom'
import { candidateSnapshot } from './signal/snapshot'
import { GlassSurfaceProvider } from '@/components/liquid-glass/glass-surface'
import { AuthProvider, useAuth } from './contexts/AuthContext'
import { ThemeProvider } from './contexts/ThemeContext'
import { DisplayThemeProvider } from './contexts/DisplayThemeContext'
import { LiveDataProvider } from './contexts/LiveDataContext'

import ErrorBoundary from './components/ErrorBoundary'
import { Shell as Layout } from './signal/Shell'

const Login = lazy(() => import('./signal/Login'))
const AdminLayout = lazy(() => import('./signal/Control'))
const Advanced = lazy(() => import('./signal/Advanced'))
const loadIndex = () => import('./signal/Board')
const loadInstance = () => import('./pages/Instance')

const loadDbInit = () => import('./pages/DbInit')
const loadNotFound = () => import('./pages/NotFound')
const loadAdminDashboard = () => import('./pages/admin/Dashboard')
const loadAdminClients = () => import('./pages/admin/Clients')
const loadSettingsLayout = () => import('./pages/admin/SettingsLayout')
const loadSettingsSite = () => import('./pages/admin/SettingsSite')
const loadSettingsGeneral = () => import('./pages/admin/SettingsGeneral')

const Index = lazy(loadIndex)
const Instance = lazy(loadInstance)

const DbInit = lazy(loadDbInit)
const NotFound = lazy(loadNotFound)

const AdminDashboard = lazy(loadAdminDashboard)
const AdminClients = lazy(loadAdminClients)
const AdminWebsites = lazy(() => import('./pages/admin/Websites'))
const SettingsLayout = lazy(loadSettingsLayout)
const SettingsSite = lazy(loadSettingsSite)
const SettingsGeneral = lazy(loadSettingsGeneral)
const AdminPingTasks = lazy(() => import('./pages/admin/PingTasks'))
const AdminNotifications = lazy(() => import('./pages/admin/Notifications'))
const AdminThemes = lazy(() => import('./pages/admin/Themes'))
const AdminLogs = lazy(() => import('./pages/admin/AuditLogs'))
const AdminAccount = lazy(() => import('./pages/admin/Account'))
const AdminAbout = lazy(() => import('./signal/System'))

function LiveDataRoute({ children, enabled = true }: { children: React.ReactNode; enabled?: boolean }) {
  const { isAuthenticated } = useAuth()
  return (
    <LiveDataProvider key={String(isAuthenticated)} enabled={enabled && !candidateSnapshot} viewer>
      {children}
    </LiveDataProvider>
  )
}

function PublicIndexRoute() {
  return <Index />
}

function LegacySettingsNotificationRedirect() {
  const { tab } = useParams<{ tab?: string }>()
  const allowedTabs = new Set(['settings', 'offline', 'expiry', 'load'])
  const targetTab = tab && allowedTabs.has(tab) ? tab : 'settings'
  return <Navigate to={`/admin/notifications/${targetTab}`} replace />
}

function LegacyAdminNotificationRedirect() {
  const { tab } = useParams<{ tab?: string }>()
  const allowedTabs = new Set(['settings', 'offline', 'expiry', 'load'])
  const targetTab = tab && allowedTabs.has(tab) ? tab : 'settings'
  return <Navigate to={`/admin/notifications/${targetTab}`} replace />
}

export default function App() {
  const { pathname } = useLocation()
  return (
    <GlassSurfaceProvider surface={pathname.startsWith('/admin') ? 'liquid' : 'hybrid'}>
      <ThemeProvider>
        <DisplayThemeProvider>
          <AuthProvider>
            <ErrorBoundary>
              <Suspense fallback={<div className="sig-pending">正在加载…</div>}>
                <Routes>
                  <Route path="/" element={<Layout />}>
                    <Route
                      index
                      element={
                        <LiveDataRoute>
                          <PublicIndexRoute />
                        </LiveDataRoute>
                      }
                    />
                    <Route
                      path="instance/:uuid"
                      element={
                        <LiveDataRoute>
                          <Index />
                        </LiveDataRoute>
                      }
                    />
                    <Route
                      path="telemetry/:uuid"
                      element={
                        <Advanced>
                          <LiveDataRoute>
                            <Instance />
                          </LiveDataRoute>
                        </Advanced>
                      }
                    />
                  </Route>

                  <Route path="/login" element={<Login />} />
                  <Route path="/admin/login" element={<Login />} />
                  <Route
                    path="/db-init"
                    element={
                      <Advanced>
                        <DbInit />
                      </Advanced>
                    }
                  />

                  <Route
                    path="/admin"
                    element={
                      <Advanced>
                        <AdminLayout />
                      </Advanced>
                    }
                  >
                    <Route
                      index
                      element={
                        <LiveDataRoute>
                          <AdminDashboard />
                        </LiveDataRoute>
                      }
                    />
                    <Route
                      path="clients"
                      element={
                        <LiveDataRoute>
                          <AdminClients />
                        </LiveDataRoute>
                      }
                    />
                    <Route path="websites" element={<AdminWebsites />} />
                    <Route path="settings" element={<SettingsLayout />}>
                      <Route index element={<SettingsSite />} />
                      <Route path="site" element={<SettingsSite />} />
                      <Route
                        path="notification"
                        element={<Navigate to="/admin/notifications/settings" replace />}
                      />
                      <Route path="notification/:tab" element={<LegacySettingsNotificationRedirect />} />
                      <Route path="general" element={<SettingsGeneral />} />
                    </Route>
                    <Route path="ping" element={<AdminPingTasks />} />
                    <Route path="notifications" element={<AdminNotifications />} />
                    <Route path="notifications/:tab" element={<AdminNotifications />} />
                    <Route
                      path="notification"
                      element={<Navigate to="/admin/notifications/settings" replace />}
                    />
                    <Route path="notification/:tab" element={<LegacyAdminNotificationRedirect />} />
                    <Route path="themes" element={<AdminThemes />} />
                    <Route path="logs" element={<AdminLogs />} />
                    <Route path="account" element={<AdminAccount />} />
                    <Route path="about" element={<AdminAbout />} />
                  </Route>

                  <Route
                    path="*"
                    element={
                      <Advanced>
                        <NotFound />
                      </Advanced>
                    }
                  />
                </Routes>
              </Suspense>
            </ErrorBoundary>
          </AuthProvider>
        </DisplayThemeProvider>
      </ThemeProvider>
    </GlassSurfaceProvider>
  )
}
