import http, { type IncomingMessage } from 'node:http'
import http2 from 'node:http2'
import https from 'node:https'
import { connect } from 'node:tls'
import { isIP, type Socket } from 'node:net'
import { once } from 'node:events'
import type { LatencySample, QualityConfig, QualityRow, SpeedReading } from '../shared/quality.ts'
import type { Outlet } from './core.ts'
import { countryCode } from './regions.ts'

export interface SiteVerifyTarget {
  url: string
  minBytes: number
  match?: RegExp
}
export interface Targets {
  latency: string
  verify?: readonly SiteVerifyTarget[]
  videoMap?: string
  youtubeRegion?: string
  exit: string
  exitFallback?: string
  download: string
  downloadFallback?: string
}
export const targets: Targets = {
  latency: 'https://www.google.com/generate_204',
  verify: [
    { url: 'https://www.google.com/robots.txt', minBytes: 512, match: /^User-agent:/im },
    { url: 'https://www.youtube.com/robots.txt', minBytes: 256, match: /User-agent:/i },
  ],
  videoMap: 'https://redirector.googlevideo.com/report_mapping',
  youtubeRegion: 'https://www.youtube.com/premium?hl=en',
  exit: 'https://www.cloudflare.com/cdn-cgi/trace',
  exitFallback: 'https://ipinfo.io/json',
  download: 'https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg',
  downloadFallback: 'https://speed.cloudflare.com/__down',
}
const browserUserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
const youtubeHeaders = {
  'Accept-Language': 'en-US,en;q=0.9',
  Cookie: 'SOCS=CAISNQgDEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjMwODI5LjA3X3AxGgJlbiACGgYIgJnPpwY',
}
const round = (value: number) => Math.round(value * 10) / 10

interface OutletResponse {
  statusCode?: number
  headers: Record<string, string | string[] | undefined>
  body: AsyncIterable<Buffer>
  destroy(): void
}

function normalizeIp(ip: unknown): string | null {
  if (typeof ip !== 'string' || !isIP(ip)) return null
  return isIP(ip) === 6 ? new URL('http://[' + ip + ']').hostname.slice(1, -1) : ip
}

async function viaOutlet<T>(outlet: Outlet, target: string, signal: AbortSignal,
  consume: (res: OutletResponse) => Promise<T> | T, onHandshake?: (ms: number) => void, headers: Record<string, string> = {}): Promise<T> {
  signal.throwIfAborted()
  const url = new URL(target)
  const authority = url.hostname + ':' + (url.port || '443')
  const socket = await new Promise<Socket>((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: outlet.port, method: 'CONNECT', path: authority, agent: false, signal,
      headers: { Host: authority, 'Proxy-Authorization': 'Basic ' + Buffer.from('probe:' + outlet.password).toString('base64') } })
    request.once('error', reject)
    request.once('connect', (response, stream, head) => {
      if (response.statusCode !== 200 || head.length) { stream.destroy(); reject(new Error('代理隧道连接失败。')); return }
      resolve(stream)
    })
    request.end()
  })
  try {
    signal.throwIfAborted()
    const startTls = performance.now()
    const secure = connect({ socket, servername: url.hostname, rejectUnauthorized: true, ALPNProtocols: ['h2', 'http/1.1'] })
    try {
      await once(secure, 'secureConnect', { signal })
      onHandshake?.(round(performance.now() - startTls))
      if (secure.alpnProtocol === 'h2') {
        const session = http2.connect(url.origin, { createConnection: () => secure })
        session.on('error', () => {})
        const onAbort = () => { session.destroy() }
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          const h2Headers: http2.OutgoingHttpHeaders = {
            ':method': 'GET',
            ':path': url.pathname + url.search,
            ':authority': url.host,
            ':scheme': 'https',
            'accept-encoding': 'identity',
            'user-agent': browserUserAgent,
          }
          for (const [k, v] of Object.entries(headers)) h2Headers[k.toLowerCase()] = v
          const stream = session.request(h2Headers)
          const responseHeaders = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
            const fail = (err: unknown) => reject(err instanceof Error ? err : new Error('HTTP/2 请求失败。'))
            const abort = () => fail(signal.reason ?? new Error('请求已取消。'))
            const onClose = () => { clean(); fail(new Error('HTTP/2 连接已关闭。')) }
            const onError = (err: unknown) => { clean(); fail(err) }
            const clean = () => {
              signal.removeEventListener('abort', abort)
              stream.off('error', onError)
              stream.off('close', onClose)
              session.off('error', onError)
              session.off('close', onClose)
            }
            stream.once('response', h => { clean(); resolve(h) })
            stream.once('error', onError)
            stream.once('close', onClose)
            session.once('error', onError)
            session.once('close', onClose)
            signal.addEventListener('abort', abort, { once: true })
            if (signal.aborted) { clean(); abort() }
          })
          const statusRaw = responseHeaders[':status']
          const statusCode = typeof statusRaw === 'number' ? statusRaw : Number(statusRaw) || undefined
          const normalizedHeaders: Record<string, string | string[] | undefined> = {}
          for (const [k, v] of Object.entries(responseHeaders)) {
            if (k.startsWith(':')) continue
            normalizedHeaders[k.toLowerCase()] = typeof v === 'number' ? String(v) : v
          }
          const res: OutletResponse = {
            statusCode,
            headers: normalizedHeaders,
            body: stream as AsyncIterable<Buffer>,
            destroy: () => { stream.destroy() },
          }
          try { return await consume(res) }
          finally {
            stream.on('error', () => {})
            stream.destroy()
          }
        } finally {
          signal.removeEventListener('abort', onAbort)
          session.destroy()
        }
      }
      const agent = new https.Agent({ keepAlive: false })
      try {
        agent.createConnection = () => secure
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
          https.get(url, { agent, signal, headers: { 'Accept-Encoding': 'identity', 'User-Agent': browserUserAgent, Connection: 'close', ...headers } }, resolve).once('error', reject)
        })
        const res: OutletResponse = {
          statusCode: response.statusCode,
          headers: response.headers,
          body: response as AsyncIterable<Buffer>,
          destroy: () => { response.destroy() },
        }
        try { return await consume(res) } finally { response.destroy() }
      } finally { agent.destroy() }
    } finally { secure.destroy() }
  } finally { socket.destroy() }
}

async function sample(outlet: Outlet, signal: AbortSignal, target: string): Promise<LatencySample> {
  const start = performance.now()
  let tlsMs: number | null = null
  let httpStatus: number | undefined
  const budget = new AbortController()
  let deadline = setTimeout(() => budget.abort(), 6000)
  try {
    const httpsMs = await viaOutlet(outlet, target, AbortSignal.any([signal, budget.signal]),
      res => {
        httpStatus = res.statusCode
        return httpStatus === 204 ? round(performance.now() - start) : null
      }, value => {
        tlsMs = value
        clearTimeout(deadline)
        deadline = setTimeout(() => budget.abort(), 3000)
      })
    return { tlsMs, httpsMs, httpStatus, ...(httpsMs === null && { failure: 'unexpected_status' }) }
  } catch (error) {
    signal.throwIfAborted()
    const code = (error as NodeJS.ErrnoException)?.code ?? ''
    const failure = budget.signal.aborted || code === 'ETIMEDOUT' ? 'timeout'
      : /TLS|SSL|CERT|SELF_SIGNED|VERIFY_LEAF/.test(code) ? 'tls' : tlsMs !== null ? 'https' : 'connection'
    return { tlsMs, httpsMs: null, failure }
  }
  finally { clearTimeout(deadline) }
}
function median(values: number[]) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2)
}
export function summarize(samples: LatencySample[]) {
  const https = samples.flatMap(s => s.httpsMs ?? [])
  const tls = samples.flatMap(s => s.tlsMs ?? [])
  const differences = https.slice(1).map((value, i) => Math.abs(value - https[i]))
  return {
    available: https.length > 0, tlsMedianMs: median(tls), httpsMedianMs: median(https),
    jitterMs: differences.length ? round(differences.reduce((a, b) => a + b, 0) / differences.length) : null,
    lossRate: samples.length ? (samples.length - https.length) / samples.length : null,
  }
}
async function exitFromResponse(res: OutletResponse): Promise<QualityRow['exit']> {
  if (res.statusCode === 408 || (res.statusCode ?? 0) >= 500) throw new Error('出口查询暂时失败。')
  if (res.statusCode !== 200) return null
  const parts: Buffer[] = []
  let size = 0
  for await (const chunk of res.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > 16_384) return null
    parts.push(buf)
  }
  const trace = Buffer.concat(parts).toString()
  const data = trace.trimStart().startsWith('{') ? JSON.parse(trace) : null
  const ip = normalizeIp(data?.ip ?? /^ip=(\S+)\s*$/m.exec(trace)?.[1])
  const code = data?.country ?? /^loc=([A-Z]{2})\s*$/m.exec(trace)?.[1]
  const region = countryCode(code)
  if (!ip) throw new Error('出口查询未返回有效 IP。')
  return { ip, region }
}
async function readExit(outlet: Outlet, signal: AbortSignal, target: string, budgets: number[]) {
  for (const budget of budgets) {
    signal.throwIfAborted()
    try { return await viaOutlet(outlet, target, AbortSignal.any([signal, AbortSignal.timeout(budget)]), exitFromResponse) }
    catch { signal.throwIfAborted() }
  }
  return null
}

export async function measureExit(outlet: Outlet, signal: AbortSignal, endpoints = targets): Promise<QualityRow['exit']> {
  let exit = await readExit(outlet, signal, endpoints.exit, [5000, 3000])
  if (!exit && endpoints.exitFallback) exit = await readExit(outlet, signal, endpoints.exitFallback, [5000, 3000])
  return exit
}

async function checkSite(outlet: Outlet, signal: AbortSignal, target: SiteVerifyTarget): Promise<boolean> {
  const readLimit = Math.max(8192, target.minBytes)
  for (const budget of [5000, 3000]) {
    signal.throwIfAborted()
    try {
      return await viaOutlet(outlet, target.url, AbortSignal.any([signal, AbortSignal.timeout(budget)]), async res => {
        if (res.statusCode !== 200) return false
        const parts: Buffer[] = []
        let size = 0
        for await (const chunk of res.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const slice = buf.subarray(0, readLimit - size)
          parts.push(slice)
          size += slice.length
          if (size >= readLimit) break
        }
        if (size < target.minBytes) return false
        if (target.match && !target.match.test(Buffer.concat(parts).toString('utf8'))) return false
        return true
      })
    } catch { signal.throwIfAborted() }
  }
  return false
}

async function checkVideoMap(outlet: Outlet, signal: AbortSignal, target: string): Promise<{ ok: boolean; ip: string | null }> {
  for (const budget of [5000, 3000]) {
    signal.throwIfAborted()
    try {
      return await viaOutlet(outlet, target, AbortSignal.any([signal, AbortSignal.timeout(budget)]), async res => {
        if (res.statusCode !== 200) return { ok: false, ip: null }
        const parts: Buffer[] = []
        let size = 0
        for await (const chunk of res.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const slice = buf.subarray(0, 4096 - size)
          parts.push(slice)
          size += slice.length
          if (size >= 4096) break
        }
        const text = Buffer.concat(parts).toString('utf8').trim()
        if (text.length < 4) return { ok: false, ip: null }
        const matchedIp = /^([0-9a-fA-F:.]+)\s*=>/m.exec(text)?.[1]
        return { ok: true, ip: normalizeIp(matchedIp) }
      })
    } catch { signal.throwIfAborted() }
  }
  return { ok: false, ip: null }
}

async function verifyRealSites(outlet: Outlet, signal: AbortSignal, endpoints: Targets): Promise<{ ok: boolean; googleSeenIp: string | null }> {
  const siteChecks = endpoints.verify ?? []
  if (!siteChecks.length && !endpoints.videoMap) return { ok: true, googleSeenIp: null }
  const [sitesOk, mapResult] = await Promise.all([
    Promise.all(siteChecks.map(target => checkSite(outlet, signal, target))),
    endpoints.videoMap ? checkVideoMap(outlet, signal, endpoints.videoMap) : Promise.resolve({ ok: true, ip: null }),
  ])
  return { ok: sitesOk.every(Boolean) && mapResult.ok, googleSeenIp: mapResult.ip }
}

export function extractYoutubeRegion(status: number | undefined, location: string, body: string, base = 'https://www.youtube.com/premium?hl=en'): string | null {
  if (status && [301, 302, 303, 307, 308].includes(status) && location) {
    try {
      const host = new URL(location, base).hostname.toLowerCase()
      if (host === 'google.cn' || host.endsWith('.google.cn')) return 'CN'
    } catch { /* ignore invalid redirect */ }
    return null
  }
  if (status !== 200) return null
  const matched = countryCode(
    /"INNERTUBE_CONTEXT_GL"\s*:\s*"([A-Z]{2})"/i.exec(body)?.[1]
    ?? /"countryCode"\s*:\s*"([A-Z]{2})"/i.exec(body)?.[1],
  )
  if (matched) return matched
  if (/https?:\/\/(?:www\.)?google\.cn(?:\/|["'\s]|$)/i.test(body)) return 'CN'
  return null
}

export async function measureYoutubeRegion(outlet: Outlet, signal: AbortSignal, target = targets.youtubeRegion!): Promise<string | null> {
  const limit = 192 * 1024
  for (const budget of [6000, 3500]) {
    signal.throwIfAborted()
    try {
      return await viaOutlet(outlet, target, AbortSignal.any([signal, AbortSignal.timeout(budget)]), async res => {
        const rawLocation = res.headers.location
        const location = Array.isArray(rawLocation) ? rawLocation[0] ?? '' : rawLocation ?? ''
        if (res.statusCode && [301, 302, 303, 307, 308].includes(res.statusCode)) {
          return extractYoutubeRegion(res.statusCode, location, '', target)
        }
        if (res.statusCode !== 200) return null
        let size = 0
        let tail = ''
        for await (const chunk of res.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const slice = buf.subarray(0, limit - size)
          size += slice.length
          const window = tail + slice.toString('latin1')
          const found = extractYoutubeRegion(200, '', window, target)
          if (found) return found
          tail = window.slice(-256)
          if (size >= limit) break
        }
        return null
      }, undefined, youtubeHeaders)
    } catch { signal.throwIfAborted() }
  }
  return null
}

export function applyYoutubeRegion(row: QualityRow, ytRegion: string | null, googleSeenIp: string | null) {
  if (!ytRegion) return
  if (ytRegion === 'CN') {
    row.available = false
    row.error = 'cn_exit'
    return
  }
  if (!row.exit && googleSeenIp) row.exit = { ip: googleSeenIp, region: ytRegion }
  else if (row.exit && !row.exit.region) row.exit = { ...row.exit, region: ytRegion }
}

export async function measureBasicNode(key: string, outlet: Outlet, config: QualityConfig, signal: AbortSignal, endpoints = targets): Promise<{ row: QualityRow; googleSeenIp: string | null }> {
  await sample(outlet, signal, endpoints.latency)
  const samples: LatencySample[] = []
  for (let i = 0; i < config.rounds; i++) samples.push(await sample(outlet, signal, endpoints.latency))
  const metrics = summarize(samples)
  if (!metrics.available) {
    const error = samples.some(s => s.httpStatus != null) ? 'unexpected_status'
      : metrics.tlsMedianMs != null ? 'https_no_response' : 'no_response'
    return { row: { key, samples, ...metrics, error, exit: null, speed: null, ai: null }, googleSeenIp: null }
  }
  const [verified, exit] = await Promise.all([
    verifyRealSites(outlet, signal, endpoints),
    measureExit(outlet, signal, endpoints),
  ])
  if (!verified.ok) {
    return { row: { key, samples, ...metrics, available: false, error: 'site_blocked', exit, speed: null, ai: null }, googleSeenIp: verified.googleSeenIp }
  }
  if (exit?.region === 'CN') {
    return { row: { key, samples, ...metrics, available: false, error: 'cn_exit', exit, speed: null, ai: null }, googleSeenIp: verified.googleSeenIp }
  }
  return { row: { key, samples, ...metrics, error: null, exit, speed: null, ai: null }, googleSeenIp: verified.googleSeenIp }
}

export async function measureLatency(key: string, outlet: Outlet, config: QualityConfig, signal: AbortSignal, endpoints = targets): Promise<QualityRow> {
  const { row, googleSeenIp } = await measureBasicNode(key, outlet, config, signal, endpoints)
  if (row.available && endpoints.youtubeRegion) {
    const ytRegion = await measureYoutubeRegion(outlet, signal, endpoints.youtubeRegion)
    applyYoutubeRegion(row, ytRegion, googleSeenIp)
  }
  return row
}

function downloadRedirect(status: number | undefined, headers: Record<string, string | string[] | undefined>, base: string): string | null {
  if (!status || ![301, 302, 303, 307, 308].includes(status)) return null
  const raw = headers.location
  const location = Array.isArray(raw) ? raw[0] : raw
  if (!location) return null
  try {
    const next = new URL(location, base)
    return next.protocol === 'https:' && !next.username && !next.password && !next.port ? next.href : null
  } catch { return null }
}

export async function measureSpeed(
  outlet: Outlet,
  config: QualityConfig,
  signal: AbortSignal,
  target = targets.download,
  fallback = target === targets.download ? targets.downloadFallback : undefined,
): Promise<SpeedReading> {
  const limit = config.mebibytes * 1024 ** 2
  const duration = config.seconds * 1000
  const deadline = AbortSignal.timeout(duration)
  const active = AbortSignal.any([signal, deadline])
  const start = performance.now()
  const buckets: number[] = Array(config.seconds).fill(0)
  const startupTarget = Math.min(limit, 512 * 1024)
  let bytes = 0
  let ttfbMs: number | null = null
  let startupMs: number | null = null
  let stop: SpeedReading['stop'] = 'end'
  const attempt = async (href: string): Promise<SpeedReading['stop']> => {
    let current = new URL(href)
    const isCfSpeed = current.hostname === 'speed.cloudflare.com'
    const requestBytes = isCfSpeed ? Math.min(limit, 8 * 1024 ** 2) : limit
    current.searchParams.set('bytes', String(requestBytes))
    const reqHeaders: Record<string, string> = isCfSpeed ? {} : { Range: 'bytes=0-' + (limit - 1) }
    let result: SpeedReading['stop'] = 'end'
    try {
      for (let hop = 0; hop <= 2; hop++) {
        const nextRedirect = await viaOutlet(outlet, current.href, active, async res => {
          const redirect = hop < 2 ? downloadRedirect(res.statusCode, res.headers, current.href) : null
          if (redirect) return redirect
          if (![200, 206].includes(res.statusCode ?? 0)) { result = 'error'; return null }
          for await (const chunk of res.body) {
            const elapsed = performance.now() - start
            if (elapsed >= duration) { result = 'duration'; break }
            const count = Math.min(chunk.length, limit - bytes)
            if (count > 0 && ttfbMs === null) ttfbMs = round(elapsed)
            const bucket = Math.min(config.seconds - 1, Math.max(0, Math.floor(elapsed / 1000)))
            buckets[bucket] += count
            bytes += count
            if (startupMs === null && bytes >= startupTarget) startupMs = round(elapsed)
            if (bytes >= limit) { result = 'bytes'; break }
          }
          if (result === 'end' && deadline.aborted) result = 'duration'
          return null
        }, undefined, reqHeaders)
        if (!nextRedirect) break
        current = new URL(nextRedirect)
      }
    } catch {
      signal.throwIfAborted()
      result = deadline.aborted ? 'duration' : 'error'
    }
    return result
  }
  stop = await attempt(target)
  if (stop === 'error' && bytes === 0 && fallback && !active.aborted) {
    stop = await attempt(fallback)
  }
  const elapsedMs = Math.max(1, Math.min(duration, performance.now() - start))
  const perSecondBps = buckets.slice(0, Math.min(config.seconds, Math.ceil(elapsedMs / 1000))).map((count, i) =>
    Math.round(count * 1000 / Math.max(1, Math.min(1000, elapsedMs - 1000 * i))))
  const fullSeconds = Math.min(perSecondBps.length, Math.floor(elapsedMs / 1000))
  const firstActiveSecond = ttfbMs !== null ? Math.floor(ttfbMs / 1000) : 0
  let stalls = 0
  for (let i = firstActiveSecond; i < fullSeconds; i++) {
    if (perSecondBps[i] < 64 * 1024) stalls++
  }
  return {
    bytes, elapsedMs: round(elapsedMs), averageBps: Math.round(bytes * 1000 / elapsedMs),
    peakBps: Math.max(0, ...perSecondBps), perSecondBps, stop,
    ttfbMs, startupMs, stalls,
  }
}
