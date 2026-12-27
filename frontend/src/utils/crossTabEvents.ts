/**
 * 跨标签页事件广播。
 *
 * 此前 publicDataEvents / websiteMonitorEvents / themeEvents 三个模块各自复制了同一段逻辑：
 * 发送时**同时**写 localStorage 和 BroadcastChannel，接收时两条都监听。二者本意是互为
 * 降级备份，但现代浏览器两条都支持，于是同一条通知被投递两次、订阅回调被执行两遍。
 *
 * 实测（两个标签页，一发一收）：`{ local: 0, storage: 1, bc: 1 }` —— 收到 2 次。
 * 由于 Layout 的订阅回调每次都会重新拉 `/api/public` 与主题样式表，一次管理员写操作
 * 会让每个在线观众发出 8 个请求（两个端点 × 4 次回调），且随在线人数线性放大。
 *
 * 这里统一为：**发送只走一条跨标签页通道**（优先 BroadcastChannel），
 * 接收仍监听两条以防某条被浏览器扩展拦截，并按消息 id 去重兜底。
 */

type CrossTabEnvelope = { type: string; id: string; at: number; detail?: unknown }

const SEEN_TTL_MS = 15_000
const sentIds = new Map<string, number>()
const invalidations = new Set(['cf-monitor:public-data-updated', 'cf-monitor:website-monitors-updated'])

// Older tabs could have left an entire admin response in the storage fallback.
if (typeof window !== 'undefined') {
  for (const key of invalidations) {
    try {
      if (localStorage.getItem(key)) localStorage.removeItem(key)
    } catch {
      /* restricted storage */
    }
  }
}

function hasBroadcastChannel(): boolean {
  return typeof BroadcastChannel !== 'undefined'
}

function newId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    /* 某些环境下 randomUUID 不可用 */
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function alreadyHandled(seenIds: Map<string, number>, id: unknown): boolean {
  if (typeof id !== 'string' || !id) return false
  const now = Date.now()
  for (const [key, at] of seenIds) {
    if (now - at > SEEN_TTL_MS) seenIds.delete(key)
  }
  if (seenIds.has(id)) return true
  seenIds.set(id, now)
  return false
}

/** 同标签页派发 CustomEvent，并向其他标签页广播一次（且仅一次）。 */
export function broadcastCrossTab(eventName: string, detail?: unknown): void {
  if (typeof window === 'undefined') return
  const envelope: CrossTabEnvelope = { type: eventName, id: newId(), at: Date.now() }
  // Only the initiating document may use an optimistic patch. Other documents re-read under their own session.
  if (!invalidations.has(eventName)) envelope.detail = detail
  alreadyHandled(sentIds, envelope.id)

  window.dispatchEvent(new CustomEvent(eventName, { detail }))

  if (hasBroadcastChannel()) {
    try {
      const channel = new BroadcastChannel(eventName)
      channel.postMessage(envelope)
      channel.close()
      return
    } catch {
      /* 落到 localStorage 兜底 */
    }
  }
  try {
    localStorage.setItem(eventName, JSON.stringify(envelope))
  } catch {
    /* 隐私模式下可能不可写；此时仅同标签页生效 */
  }
}

/**
 * 订阅事件。回调在以下三种来源上触发，跨标签页来源按 id 去重：
 * 同标签页 CustomEvent、BroadcastChannel、localStorage storage 事件。
 */
export function subscribeCrossTab(eventName: string, callback: (detail?: unknown) => void): () => void {
  if (typeof window === 'undefined') return () => {}

  const seen = new Map<string, number>()
  function receive(message: Partial<CrossTabEnvelope>) {
    if (
      message?.type !== eventName ||
      (message.id && sentIds.has(message.id)) ||
      alreadyHandled(seen, message.id)
    )
      return
    callback(invalidations.has(eventName) ? undefined : message.detail)
  }
  const onLocalEvent = (event: Event) => {
    callback(event instanceof CustomEvent ? event.detail : undefined)
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key !== eventName) return
    if (!event.newValue) return
    try {
      const parsed = JSON.parse(event.newValue) as Partial<CrossTabEnvelope>
      receive(parsed)
    } catch {
      callback(undefined)
    }
  }

  let channel: BroadcastChannel | null = null
  if (hasBroadcastChannel()) {
    try {
      channel = new BroadcastChannel(eventName)
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as Partial<CrossTabEnvelope> | undefined
        if (data?.type !== eventName) return
        receive(data)
      }
    } catch {
      /* 不可用时仅靠 storage 事件 */
    }
  }

  window.addEventListener(eventName, onLocalEvent)
  window.addEventListener('storage', onStorage)

  return () => {
    window.removeEventListener(eventName, onLocalEvent)
    window.removeEventListener('storage', onStorage)
    channel?.close()
  }
}
