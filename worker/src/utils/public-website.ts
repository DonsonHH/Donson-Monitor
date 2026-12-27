// A public website may have historical checks from a probe that is hidden today.
export function publicWebsite(input: object) {
  const row = input as Record<string, unknown>;
  const { id, name, method, interval_sec, status, last_checked_at, last_status_code,
    last_raw_status_code, last_latency_ms, last_effective_reason, hide_url } = row;
  const checks = Array.isArray(row.checks) ? row.checks.map(check => {
    const { checked_at, ok, effective_status, effective_reason, status_code,
      raw_status_code, latency_ms, source_type } = check;
    return { checked_at, ok, effective_status, effective_reason, status_code,
      raw_status_code, latency_ms, source_type };
  }) : [];
  const backup = row.fallback_check as {checked_at?: string;ok?: boolean;latency_ms?: number} | null;
  const priority = row.probe_priority === true ? {
    probe_priority: true,
    probe_expires_at: row.probe_expires_at ?? null,
    fallback_check: backup ? {checked_at:backup.checked_at, ok:backup.ok===true, latency_ms:backup.latency_ms} : null,
  } : {};
  return { ...priority,id, name, method, interval_sec, status, last_checked_at, last_status_code,
    last_raw_status_code, last_latency_ms, last_effective_reason, hide_url,
    url: hide_url ? null : row.url, checks };
}
