// Installed probes only timestamp their host sample. An explicit, invalid
// check timestamp must never fall back to the newer delivery time.
export function probeTime(item, sampleTime, received, maxAge) {
  const at = item.measured_at === undefined ? sampleTime : item.measured_at
  return Number.isSafeInteger(at) && at >= received - maxAge && at <= received + 5000 ? at : null
}
