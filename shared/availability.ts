import type { AvailabilityRound, AvailabilityStats, EntryReading, LatencySample, QualityRow } from './quality.ts'

export const entryFamilies = ['ipv4', 'ipv6'] as const
export type EntryFamily = typeof entryFamilies[number]
export const sampleFailures = ['connection', 'timeout', 'tls', 'https', 'unexpected_status'] as const
export const skippedEntries = ['no_network', 'no_address', 'forced_other', 'unresolved'] as const
export const windowSize = 20
export function unresolvedEntries(entries: Record<EntryFamily, EntryReading>) {
  return entryFamilies.every(f => entries[f].state !== 'tested') && entryFamilies.some(f => entries[f].state === 'unresolved')
}

// Earlier probes set httpsMs only for the expected response, and did not always send httpStatus.
export function sampleSucceeded(sample: LatencySample) {
  return typeof sample.httpsMs === 'number' && (sample.httpStatus === undefined || sample.httpStatus === 204) && !sample.failure
}
export function testedEntry(ip: string, samples: LatencySample[]) {
  const failures = samples.filter(s => !sampleSucceeded(s)).map(s => s.failure ?? (s.httpStatus !== undefined ? 'unexpected_status' : 'connection'))
  return { state: 'tested' as const, ip, success: samples.length - failures.length, total: samples.length, failures }
}
export function requestRound(row: Pick<QualityRow, 'samples' | 'entries' | 'error'>): AvailabilityRound | null {
  if (row.error === 'info_node' || row.error === 'invalid_node' || !Array.isArray(row.samples) || (!row.samples.length && !row.entries)) return null
  return { success: row.samples.filter(sampleSucceeded).length, total: row.samples.length, ...(row.entries && { entries: row.entries }) }
}

function familySummary(window: AvailabilityRound[], family: EntryFamily) {
  let success = 0, total = 0
  let state: EntryReading['state'] | 'unknown' = 'unknown'
  let verificationError: 'site_blocked' | 'cn_exit' | undefined
  for (const round of window) {
    const entry = round.entries?.[family]
    if (!entry) continue
    state = entry.state
    if (entry.state === 'tested') {
      success += entry.success
      total += entry.total
      if (entry.success) verificationError = entry.verificationError
    }
  }
  return { success, total, state, ...(verificationError && { verificationError }) }
}
export function windowSummary(window: AvailabilityRound[]) {
  const success = window.reduce((sum, r) => sum + r.success, 0)
  const total = window.reduce((sum, r) => sum + r.total, 0)
  return { success, total, rate: total ? success / total : 0, rounds: window.length,
    families: { ipv4: familySummary(window, 'ipv4'), ipv6: familySummary(window, 'ipv6') } }
}
export type AvailabilitySummary = ReturnType<typeof windowSummary>
export function availabilitySummary(stats?: AvailabilityStats | null): AvailabilitySummary | null {
  if (!stats) return null
  const { window, updatedAt, ...summary } = stats
  return summary
}
export function appendRound(previous: AvailabilityStats | null | undefined, round: AvailabilityRound, updatedAt: string): AvailabilityStats {
  const window = [...(previous?.window ?? []), round].slice(-windowSize)
  return { ...windowSummary(window), window, updatedAt }
}
export function reportAvailability(row: QualityRow & { availability?: AvailabilitySummary | null }) {
  if (row.availability !== undefined) return row.availability
  const round = requestRound(row)
  return round ? windowSummary([round]) : null
}
export function isUnsupported(state: EntryReading['state'] | 'unknown' | undefined) {
  return state === 'no_network' || state === 'no_address' || state === 'forced_other'
}
export function preferredEntry(existing: unknown, stats?: AvailabilitySummary | null) {
  if (existing === 'ipv4' || existing === 'ipv6') return existing
  const score = (family: EntryFamily) => {
    const entry = stats?.families[family]
    return entry && !isUnsupported(entry.state) && !entry.verificationError && entry.success ? entry.success / entry.total : 0
  }
  const v4 = score('ipv4'), v6 = score('ipv6')
  if (v4 !== v6) return v4 > v6 ? 'ipv4-prefer' : 'ipv6-prefer'
  const unsupported4 = isUnsupported(stats?.families.ipv4.state), unsupported6 = isUnsupported(stats?.families.ipv6.state)
  if (unsupported4 !== unsupported6) return unsupported4 ? 'ipv6-prefer' : 'ipv4-prefer'
  return existing === 'ipv6-prefer' ? existing : 'ipv4-prefer'
}
