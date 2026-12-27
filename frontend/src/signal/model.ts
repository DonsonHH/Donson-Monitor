import type { ClientInfo, LiveRecord } from '../types'
import type { LiveDataResponse } from '../contexts/LiveDataContext'
import { resolveFlagCode } from '../components/Flag'
export const places: Record<string, number[]> = {
  US: [-114, 37],
  CA: [-82, 48],
  BR: [-48, -17],
  GB: [-5, 55],
  DE: [11, 48],
  NL: [5, 53],
  FR: [2, 46],
  AU: [149, -33],
  NZ: [173, -41],
  KR: [127, 38],
  JP: [140, 36],
  SG: [104, 1],
  CN: [106, 35],
  HK: [114, 22],
  TW: [121, 24],
  IN: [78, 22],
  ID: [113, -7],
  MY: [102, 5],
  VN: [108, 16],
  TH: [101, 14],
  RU: [69, 57],
  FI: [26, 63],
  SE: [17, 60],
  NO: [9, 61],
  CH: [8, 46],
  IT: [12, 42],
  PL: [20, 52],
  ES: [-4, 40],
  ZA: [25, -29],
  AE: [54, 24],
  TR: [35, 39],
  PH: [122, 14],
}
export const ratio = (v?: number | null, t?: number | null) => (v != null && t && t > 0 ? (100 * v) / t : null)
export const percent = (v: number | null) => (v == null || !Number.isFinite(v) ? '—' : Math.round(v) + '%')
export function nodeRows(
  clients: ClientInfo[],
  live: LiveDataResponse | null,
  samples?: Record<string, LiveRecord & { time: string }>,
) {
  const online = new Set(live?.online)
  return clients.map((c) => {
    const code = resolveFlagCode(c.region)
    const data: LiveRecord | undefined =
      samples?.[c.uuid] ?? (online.has(c.uuid) ? live?.data[c.uuid] : undefined)
    const meters = [data?.cpu ?? null, ratio(data?.ram, data?.ram_total), ratio(data?.disk, data?.disk_total)]
    const state = samples
      ? data
        ? '有采样'
        : '无记录'
      : !live
        ? '等待'
        : !online.has(c.uuid)
          ? '离线'
          : !data
            ? '等待'
            : meters.some((v) => v != null && v >= 85)
              ? '高负载'
              : '在线'
    return { c, code, data, meters, state, online: online.has(c.uuid) }
  })
}
export type NodeRow = ReturnType<typeof nodeRows>[number]
export function statusClass(s: string) {
  return s === '离线' || s === '故障'
    ? 'down'
    : s === '高负载' || s === '等待复核'
      ? 'warn'
      : s === '在线' || s === '正常' || s === '有采样'
        ? 'ok'
        : 'muted'
}
