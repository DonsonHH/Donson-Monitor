import { createContext, useContext, type ReactNode } from 'react'
import { useResource } from '@/app/api'
import type { Sites } from '@/app/types'
const SiteData = createContext<ReturnType<typeof useResource<Sites>> | null>(null)
export function SiteProvider({ children }: { children: ReactNode }) {
  const sites = useResource<Sites>('/api/public/websites', 60000)
  return <SiteData.Provider value={sites}>{children}</SiteData.Provider>
}
export function useSites() {
  return useContext(SiteData)!
}
