import { useEffect, useState } from 'react'
import { useApi } from '../contexts/AuthContext'
import { formatBytes } from '../utils/format'
import { GlassButton } from '@/components/liquid-glass'
import { RefreshCw } from 'lucide-react'
type Storage = {
  database_bytes: number
  history_bytes: number
  last_snapshot: string | null
  active: boolean
  version: string
}
export default function System() {
  const api = useApi()
  const [data, setData] = useState<Storage | null>(null),
    [retry, setRetry] = useState(0),
    [error, setError] = useState(false)
  useEffect(() => {
    let current = true
    setError(false)
    api('/admin/local-storage')
      .then((value) => {
        if (current) setData(value)
      })
      .catch(() => {
        if (current) setError(true)
      })
    return () => {
      current = false
    }
  }, [api, retry])
  return (
    <section>
      <div className="sig-title">
        <h1>本地服务</h1>
        <GlassButton icon={<RefreshCw />} onClick={() => setRetry((n) => n + 1)}>
          刷新
        </GlassButton>
      </div>
      {error ? (
        <p role="alert">无法读取本地存储状态</p>
      ) : data ? (
        <div className="sig-list sig-facts">
          <div>
            <small>数据库</small>
            <b>PostgreSQL {data.version}</b>
          </div>
          <div>
            <small>数据库占用</small>
            <b>{formatBytes(data.database_bytes)}</b>
          </div>
          <div>
            <small>历史表与索引</small>
            <b>{formatBytes(data.history_bytes)}</b>
          </div>
          <div>
            <small>服务运行时</small>
            <b>workerd</b>
          </div>
          <div>
            <small>数据库状态</small>
            <b>{data.active ? '已启用' : '隔离环境'}</b>
          </div>
          <div>
            <small>最近恢复的快照</small>
            <b>{data.last_snapshot ? new Date(data.last_snapshot).toLocaleString() : '无'}</b>
          </div>
        </div>
      ) : (
        <p>正在读取存储信息…</p>
      )}
    </section>
  )
}
