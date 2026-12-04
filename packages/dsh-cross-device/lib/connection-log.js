import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function connectionId(leaseId) {
  return createHash('sha256').update('bridge-log/1:' + leaseId).digest('hex').slice(0, 24)
}

const reasons = new Set(['timeout', 'refused', 'dns', 'unreachable', 'authentication', 'unavailable', 'cooldown', 'frp_slow', 'vpn_unavailable', 'closed'])
export function failureReason(error) {
  if (['relay_bad_certificate', 'device_not_paired', 'invalid_endpoint_proof', 'pair_handshake_failed'].includes(error?.message)) return 'authentication'
  if (error?.code === 'ETIMEDOUT' || ['frp_timeout', 'relay_timeout', 'relay_tls_timeout'].includes(error?.message)) return 'timeout'
  if (error?.code === 'ECONNREFUSED') return 'refused'
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(error?.code)) return 'dns'
  if (['ENETUNREACH', 'EHOSTUNREACH'].includes(error?.code)) return 'unreachable'
  return 'unavailable'
}

// This sink accepts only protocol metadata. In particular, never serialize caller errors or frames.
export function connectionLog(directory, maxBytes = 1024 * 1024) {
  const file = join(directory, 'connections.jsonl')
  return (event, { leaseId, route, reason, elapsed, failures, feed, seq, changed } = {}) => {
    const row = { ts: new Date().toISOString(), level: reasons.has(reason) ? 'warn' : 'info', component: 'plugin', event }
    if (feed === 'presence' || feed === 'sidebar') row.feed = feed
    if (Number.isSafeInteger(seq) && seq >= 0) row.cursor_seq = seq
    if (Number.isSafeInteger(changed) && changed >= 0) row.changed_rows = changed
    if (leaseId) row.connection_id = connectionId(leaseId)
    if (route === 'vpn' || route === 'frp' || route === 'hub') row.route = route
    if (reasons.has(reason)) row.reason = reason
    if (Number.isFinite(elapsed)) row.elapsed_ms = Math.max(0, Math.round(elapsed))
    if (Number.isSafeInteger(failures)) row.consecutive_failures = failures
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const line = JSON.stringify(row) + '\n'
      if ((statSync(file, { throwIfNoEntry: false })?.size || 0) + Buffer.byteLength(line) > maxBytes) {
        renameSync(file, file + '.1')
      }
      appendFileSync(file, line, { mode: 0o600 })
    } catch { /* Diagnostics must not break a device connection. */ }
  }
}
