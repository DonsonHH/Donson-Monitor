import { lazy, useState } from 'react'
import { Navigate, Routes, Route, useNavigate, useParams } from 'react-router-dom'
import { Activity, ScrollText, Shield, SlidersHorizontal, LayoutTemplate, RefreshCw } from 'lucide-react'
import { GlassTabs, GlassButton } from '@/components/liquid-glass'
import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuTrigger,
} from '@/components/liquid-glass/glass-dropdown-menu'
import { useResource } from '@/app/api'
import { useIsSmall } from '@/app/stream'
import { date, bytes, duration, pct, num, portion } from '@/app/format'
import { Empty, ErrorLine, Icon, Loading, Rows, Section, State, Stat, soft, Meter } from '@/app/ui'
import { NotFound } from '@/app/shell'
import type { Audit, SystemInfo } from '@/app/types'
import { SettingsForm } from './preferences'
import { Choice } from './fields'
const Security = lazy(() => import('./security'))
const nav = [
  { value: 'site', label: '站点', icon: <LayoutTemplate /> },
  { value: 'collection', label: '采样', icon: <SlidersHorizontal /> },
  { value: 'account', label: '安全', icon: <Shield /> },
  { value: 'audit', label: '审计', icon: <ScrollText /> },
  { value: 'system', label: '运行', icon: <Activity /> },
]
const logNames: Record<string, string> = {
  login: '登录',
  logout: '退出登录',
  login_failed: '登录未通过',
  verification_failed: '验证未通过',
  mfa_enabled: '启用双重验证',
  mfa_disabled: '关闭双重验证',
  recovery_renewed: '更新恢复码',
  sessions_revoked: '撤销登录',
  settings_changed: '编辑设置',
  notification_test: '测试通知',
  notification_failed: '通知发送失败',
  node_history_clear: '清除节点历史',
  ip_change: '地址变更',
  offline_notify: '节点离线',
  online_notify: '节点恢复',
  expiry_notify: '即将到期',
  load_notify: '负载过高',
  website_down: '网站故障',
  website_recovery: '网站恢复',
  account_changed: '修改账号',
  settings_edit: '保存设置',
  login_success: '登录成功',
  logout_success: '退出登录',
  auth_verified: '身份复核',
  password_update: '修改密码',
  account_update: '更新账号',
  website_edit: '修改监测',
  website_add: '新增监测',
  website_check: '手动直检',
  website_delete: '移除监测',
  website_reorder: '调整网站顺序',
  ping_create: '新增连通性任务',
  ping_edit: '修改连通性任务',
  ping_delete: '移除连通性任务',
  ping_reorder: '调整线路顺序',
  client_add: '添加节点',
  client_edit: '修改节点',
  client_delete: '移除节点',
  node_create: '添加节点',
  node_edit: '修改节点',
  node_delete: '移除节点',
  node_rotate: '轮换密钥',
  node_visibility: '更改可见性',
  node_reorder: '调整节点顺序',
  offline_edit: '修改离线规则',
  expiry_edit: '修改到期规则',
  load_edit: '修改负载规则',
  load_add: '添加负载规则',
  load_delete: '移除负载规则',
  account_edit: '修改账号',
}
function Journal() {
  const [pages, set] = useState<string[]>(['']),
    [filter, select] = useState('')
  const cursor = pages.at(-1)
  const { value, error, refresh } = useResource<Audit>(
    '/api/admin/audit?limit=40' +
      (cursor ? '&before=' + encodeURIComponent(cursor) : '') +
      (filter ? '&action=' + encodeURIComponent(filter) : ''),
  )
  return (
    <section className="sheet">
      <div className="section-title">
        <h1>审计记录</h1>
        <Icon icon={<RefreshCw />} name="刷新记录" onClick={refresh} />
      </div>
      <div className="choice-compact">
        <Choice
          label="事件类型"
          value={filter || 'all'}
          options={[['all', '全部事件'], ...Object.entries(logNames)]}
          search="查找事件"
          onPick={(v) => {
            select(v === 'all' ? '' : v)
            set([''])
          }}
        />
      </div>
      <ErrorLine message={error} retry={refresh} />
      {value ? (
        <>
          <div className="journal">
            {value.entries.length ? (
              value.entries.map((e) => (
                <article key={e.id}>
                  <time>{date(e.time)}</time>
                  <div>
                    <strong data-level={e.level}>{logNames[e.action] || e.action}</strong>
                    {e.detail && <small>{e.detail}</small>}
                  </div>
                  <span>{e.user || '系统'}</span>
                </article>
              ))
            ) : (
              <Empty title="没有匹配的操作记录" />
            )}
          </div>
          <div className="inline-actions">
            {pages.length > 1 && (
              <GlassButton material="tinted" className={soft} onClick={() => set((v) => v.slice(0, -1))}>
                上一页
              </GlassButton>
            )}
            {value.next && (
              <GlassButton material="tinted" className={soft} onClick={() => set((v) => [...v, value.next!])}>
                下一页
              </GlassButton>
            )}
          </div>
        </>
      ) : (
        !error && <Loading />
      )}
    </section>
  )
}
function System() {
  const { value: s, error, refresh } = useResource<SystemInfo>('/api/admin/system', 30000)
  if (!s) return error ? <Empty title={error} retry={refresh} error /> : <Loading />
  const history = s.fleet?.history
  const active = history?.enabled && !history.blocked && !history.stale
  return (
    <div className="stack">
      <section className="sheet">
        <div className="section-title">
          <h1>运行状态</h1>
          <Icon name="刷新状态" icon={<RefreshCw />} onClick={refresh} />
        </div>
        <ErrorLine message={error} retry={refresh} />
        <dl className="reading-grid">
          <Stat label="服务已运行">{duration(s.uptime)}</Stat>
          <Stat label="进程内存">{bytes(s.memory.rss)}</Stat>
          <Stat label="数据库">{bytes(s.database.bytes)}</Stat>
          <Stat label="实时查看">{num(s.fleet?.viewers)}</Stat>
        </dl>
      </section>
      <div className="columns balance">
        <Section
          title="历史容量"
          extra={
            <State
              tone={active ? 'good' : 'warn'}
              label={
                history?.stale
                  ? '测量过期'
                  : !history?.enabled
                    ? '已关闭'
                    : history?.blocked
                      ? '已达上限'
                      : '写入正常'
              }
            />
          }
        >
          {history && (
            <div className="stack">
              <div>
                <div className="measure">
                  <span>
                    {bytes(history.estimatedBytes)} / {bytes(history.byteLimit)}
                  </span>
                  <span>{pct(portion(history.estimatedBytes, history.byteLimit))}</span>
                </div>
                <Meter value={portion(history.estimatedBytes, history.byteLimit)} />
              </div>
              <div>
                <div className="measure">
                  <span>
                    {num(history.rows)} / {num(history.rowLimit)} 行
                  </span>
                  <span>{pct(portion(history.rows, history.rowLimit))}</span>
                </div>
                <Meter value={portion(history.rows, history.rowLimit)} />
              </div>
            </div>
          )}
          <Rows
            rows={[
              ['历史表已分配', bytes(s.database.historyBytes)],
              ['探针连接', num(s.fleet?.agents)],
              ['在线节点', num(s.fleet?.online)],
              ['进程 CPU 累计', num(s.cpuSeconds, 2) + ' 秒'],
              ['Node.js', s.node],
              ['PostgreSQL', s.database.version],
            ]}
          />
        </Section>
        <Section
          title="调度"
          extra={
            <State
              tone={s.schedule ? (s.checks?.last_error ? 'bad' : 'good') : 'mute'}
              label={
                !s.schedule
                  ? '关闭'
                  : s.checks?.last_error
                    ? '执行异常'
                    : s.checks?.running
                      ? '执行中'
                      : '已启用'
              }
            />
          }
        >
          <Rows
            rows={[
              ['最近扫描开始', date(s.checks?.last_started_at)],
              ['最近扫描结束', date(s.checks?.last_finished_at)],
              ['本次直检', num(s.checks?.checked)],
              ['最近一轮告警', num(s.checks?.alerts)],
              ['最近清理时间', date(s.checks?.last_pruned_at)],
              ['清理条数', s.checks?.last_pruned_at ? num(s.checks.pruned) : '—'],
              ['服务版本', s.version || '—'],
            ]}
          />
          {s.checks?.last_error && <ErrorLine message={s.checks.last_error} />}
        </Section>
      </div>
    </div>
  )
}
export default function Preferences() {
  const go = useNavigate(),
    section = useParams()['*'] || 'site',
    small = useIsSmall()
  const choose = (v: string) => go('/admin/settings/' + v)
  return (
    <div className="stack edit-width">
      <div>
        {small ? (
          <GlassDropdownMenu>
            <GlassDropdownMenuTrigger>
              {nav.find((n) => n.value === section)?.label || '设置'}
            </GlassDropdownMenuTrigger>
            <GlassDropdownMenuContent>
              {nav.map((n) => (
                <GlassDropdownMenuItem key={n.value} onSelect={() => choose(n.value)}>
                  {n.label}
                </GlassDropdownMenuItem>
              ))}
            </GlassDropdownMenuContent>
          </GlassDropdownMenu>
        ) : (
          <GlassTabs
            value={section}
            options={nav}
            onValueChange={choose}
            aria-label="设置分类"
            className="bg-white dark:bg-slate-800"
          />
        )}
      </div>
      <Routes key={section}>
        <Route index element={<SettingsForm page="site" />} />
        <Route path="site" element={<SettingsForm page="site" />} />
        <Route path="collection" element={<SettingsForm page="collection" />} />
        <Route path="general" element={<Navigate replace to="/admin/settings/collection" />} />
        <Route path="account" element={<Security />} />
        <Route path="audit" element={<Journal />} />
        <Route path="system" element={<System />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </div>
  )
}
