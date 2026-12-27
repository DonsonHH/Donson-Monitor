// Only the local candidate server injects this timestamp into its HTML response.
const marker = document.querySelector<HTMLMetaElement>('meta[name="monitor-snapshot"]')?.content
export const candidateSnapshot = marker && Number.isFinite(Date.parse(marker)) ? marker : undefined
