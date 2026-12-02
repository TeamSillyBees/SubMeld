import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { appendRound, preferredEntry, requestRound, sampleSucceeded, windowSummary } from '../shared/availability.ts'
import { qualityDefaults, type AvailabilityStats, type LatestNodeQuality, type QualityReport } from '../shared/quality.ts'
import { qualitySnapshot } from '../shared/quality-snapshot.ts'
import { qualityReason } from '../shared/group-filter.ts'
import { cleanupLegacyQualityData } from '../server/cleanup.ts'
import { qualitySpaces } from '../server/quality.ts'
import { openStore } from '../server/store.ts'

test('request-weighted windows evict every count from the oldest round, including both families', () => {
  const at = new Date().toISOString()
  const ipv4 = { state: 'tested' as const, ip: '192.0.2.1', total: 3, success: 1, failures: ['timeout', 'connection'] as ('timeout' | 'connection')[] }
  const ipv6 = { state: 'tested' as const, ip: '2001:db8::1', total: 3, success: 3, failures: [] }
  let stats = appendRound(null, { success: 4, total: 6, entries: { ipv4, ipv6 } }, at)
  for (let i = 0; i < 19; i++) stats = appendRound(stats, { success: 1, total: 2 }, at)
  assert.deepEqual([stats.rounds, stats.success, stats.total, stats.rate], [20, 23, 44, 23 / 44])
  stats = appendRound(stats, { success: 0, total: 8 }, at)
  assert.deepEqual([stats.rounds, stats.success, stats.total, stats.rate], [20, 19, 46, 19 / 46])
  assert.deepEqual(stats.families.ipv4, { state: 'unknown', success: 0, total: 0 })
  assert.deepEqual(stats.families.ipv6, stats.families.ipv4)
  assert.equal(sampleSucceeded({ tlsMs: 5, httpsMs: 12, httpStatus: 302 }), false)
  assert.equal(sampleSucceeded({ tlsMs: null, httpsMs: null, failure: 'tls' }), false)
  assert.equal(sampleSucceeded({ tlsMs: 0, httpsMs: 0 }), true)
  assert.equal(requestRound({ error: 'invalid_node', samples: [] }), null)
})

test('entry preference and thresholds distinguish single-stack, unknown, zero success, ties and forced settings', () => {
  const tested = (ip: string) => ({ state: 'tested' as const, ip, success: 2, total: 2, failures: [] })
  const ipv4 = tested('192.0.2.5'), ipv6 = tested('2001:db8::5')
  const single = windowSummary([{ success: 2, total: 2, entries: { ipv4: { state: 'no_address' }, ipv6 } }])
  const tied = windowSummary([{ success: 4, total: 4, entries: { ipv4, ipv6 } }])
  const none = windowSummary([{ success: 2, total: 3 }])
  assert.equal(preferredEntry(undefined, single), 'ipv6-prefer')
  assert.equal(preferredEntry('ipv4', single), 'ipv4')
  assert.equal(preferredEntry('ipv6', tied), 'ipv6')
  assert.equal(preferredEntry('ipv6-prefer', tied), 'ipv6-prefer')
  const fake204 = windowSummary([{ success: 4, total: 4, entries: { ipv4, ipv6: { ...ipv6, verificationError: 'site_blocked' } } }])
  assert.equal(fake204.rate, 1)
  assert.equal(preferredEntry('ipv6-prefer', fake204), 'ipv4-prefer')
  assert.equal(preferredEntry(undefined, tied), 'ipv4-prefer')
  assert.equal(preferredEntry('dual', none), 'ipv4-prefer')
  assert.equal(preferredEntry('ipv6-prefer', none), 'ipv6-prefer')
  const failed = { ...ipv4, success: 0, failures: ['timeout' as const, 'tls' as const] }
  const failedOnly = windowSummary([{ success: 0, total: 2, entries: { ipv4: failed, ipv6: { state: 'unresolved' } } }])
  assert.equal(preferredEntry('ipv6-prefer', failedOnly), 'ipv6-prefer')
  const row = { available: true, httpsMs: 30, tlsMs: 10, lossRate: 0, speedMbps: null, speedFailed: false, reachable: null }
  assert.equal(qualityReason({ minIpv4Availability: 0.9 }, { ...row, availability: single }), 'ipv4')
  assert.equal(qualityReason({ minIpv6Availability: 0.9 }, { ...row, availability: single }), null)
  assert.equal(qualityReason({ minIpv4Availability: 0.9 }, { ...row, availability: failedOnly }), 'ipv4')
  assert.equal(qualityReason({ minIpv6Availability: 0.9 }, { ...row, availability: none }), 'untested')
})

test('upgrade replays 12 raw reports chronologically as 29/36 requests, without inferring entries from exits or booleans', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'submeld-request-migration-'))
  const db = openStore(dir)
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })
  const spaces = qualitySpaces(randomUUID()), device = randomUUID(), other = randomUUID(), key = 'source001/node0001'
  const oldWindow = { window: [true, true, false], total: 3, success: 2, rate: 2 / 3, updatedAt: new Date().toISOString() }
  const latest = (deviceId: string): LatestNodeQuality => ({ nodeKey: key, deviceId, basic: null, speed: null, ai: null, availability: oldWindow as unknown as AvailabilityStats })
  db.set(spaces.latest, device + '/' + key, latest(device))
  db.set(spaces.latest, other + '/' + key, latest(other))
  const ids = Array.from({ length: 12 }, () => randomUUID())
  for (let i = 11; i >= 0; i--) {
    const success = i < 9 ? 3 : i < 11 ? 1 : 0
    const at = new Date(Date.UTC(2026, 0, 1, i)).toISOString()
    const row: QualityReport['results'][number] = { key, name: '香港', sourceName: 'S', available: success > 0, error: success ? null : 'no_response',
      samples: Array.from({ length: 3 }, (_, n) => n < success ? { tlsMs: 10, httpsMs: 40 } : { tlsMs: null, httpsMs: null }),
      tlsMedianMs: null, httpsMedianMs: null, lossRate: 1 - success / 3, jitterMs: null,
      exit: { ip: '2001:db8::9', region: 'HK' }, speed: null, ai: null }
    db.set(spaces.reports, ids[i], { schemaVersion: 1, jobId: ids[i], targetDeviceId: device, config: qualityDefaults,
      createdAt: at, startedAt: at, finishedAt: at, results: [row] })
  }
  cleanupLegacyQualityData(db)
  const stats = db.get(spaces.latest, device + '/' + key)!.availability!
  assert.deepEqual([stats.success, stats.total, stats.rounds], [29, 36, 12])
  assert.equal((stats.rate * 100).toFixed(1), '80.6')
  assert.equal(stats.families.ipv6.state, 'unknown')
  assert.equal(db.get(spaces.latest, other + '/' + key)!.availability, null)
  const earliest = qualitySnapshot(db.get(spaces.reports, ids[0])!).rows[key]
  assert.equal(earliest.availability?.rounds, 1)
  assert.equal(earliest.availability?.total, 3)
  assert.equal(earliest.ipStack, null)
  assert.equal(qualitySnapshot(db.get(spaces.reports, ids[11])!).rows[key].availabilityRate, 29 / 36)
  assert.deepEqual(cleanupLegacyQualityData(db), { updated: 0, removed: 0 })
})
