// Keep the administration form's validation and the runtime's fallback
// consistent for settings imported from older installations.
const limit = (field, fallback, min, max) => ({ field, fallback, min, max })
export const collectionLimits = {
  record_persist_interval_sec: limit('persistSec', 120, 3, 3600),
  ping_record_persist_interval_sec: limit('pingSec', 120, 60, 3600),
  live_poll_active_interval_sec: limit('activeSec', 3, 3, 300),
  live_poll_idle_interval_sec: limit('idleSec', 120, 60, 3600),
  live_poll_active_max_duration_sec: limit('viewerSec', 120, 60, 3600),
  record_high_watermark_bytes: limit('byteLimit', 419_430_400, 16_777_216, 549_755_813_888),
  record_high_watermark_rows: limit('rowLimit', 700_000, 1000, 10_000_000),
}
