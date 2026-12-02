import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import http2 from 'node:http2'
import dns from 'node:dns/promises'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import tls from 'node:tls'
import { classify, inspectPlatforms } from '../agent/ai.ts'
import { withCore } from '../agent/core.ts'
import { resolveEntries } from '../agent/preflight.ts'
import { measureLatency, measureSpeed } from '../agent/measure.ts'
import { run } from '../agent/run.ts'
import { qualityDefaults, reportSchema, surfaces, type AiResults, type Assignment, type Progress } from '../shared/quality.ts'

const binary = process.env.SUBMELD_MIHOMO_BIN ?? resolve('bin', process.platform === 'win32' ? 'mihomo.exe' : 'mihomo')
const openssl = process.env.SUBMELD_TEST_OPENSSL ?? (process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl')
const skip = !existsSync(binary) ? '需要 Mihomo 核心' : !tls.setDefaultCACertificates || process.platform === 'win32' && !existsSync(openssl) ? '需要测试证书工具' : false
async function listen(server: net.Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}
function cleanupServer(server: net.Server) {
  const sockets = new Set<net.Socket>()
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  return () => {
    for (const socket of sockets) socket.destroy()
    return new Promise<void>(done => server.close(() => done()))
  }
}

test('real Mihomo isolates 205 nodes, discards invalid configurations and enforces stream budgets', { skip, timeout: 180_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'submeld-probe-fixture-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = join(dir, 'openssl.cnf')
  await writeFile(config, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=fixture.invalid\n[ext]\nbasicConstraints=critical,CA:true\nsubjectAltName=DNS:fixture.invalid\n')
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config,
    '-keyout', join(dir, 'key'), '-out', join(dir, 'cert')], { windowsHide: true, stdio: 'ignore' })
  const cert = await readFile(join(dir, 'cert'))
  const key = await readFile(join(dir, 'key'))
  const previousTrust = tls.getCACertificates()
  tls.setDefaultCACertificates([...previousTrust, cert])
  t.after(() => tls.setDefaultCACertificates(previousTrust))
  const counts = { sample: 0, downloads: 0, retryExit: 0 }
  async function origin(ip: string, weak = false) {
    let rounds = 0
    const origin = https.createServer({ cert, key }, (req, res) => {
      const url = new URL(req.url!, 'https://fixture.invalid')
      if (url.pathname === '/latency') { counts.sample++; res.writeHead(weak && ++rounds % 2 === 0 ? 503 : 204).end() }
      else if (url.pathname === '/landing') res.writeHead(302, { location: '/login' }).end()
      else if (url.pathname === '/closed') res.destroy()
      else if (url.pathname === '/exit') res.end('ip=' + ip + '\nloc=JP\n')
      else if (url.pathname === '/retry-exit') {
        if (++counts.retryExit === 1) res.destroy()
        else res.end('ip=' + ip + '\nloc=JP\n')
      }
      else if (url.pathname === '/empty-exit') res.writeHead(503).end()
      else if (url.pathname === '/fallback-exit') res.end(JSON.stringify({ ip, country: 'JP' }))
      else if (url.pathname === '/download') { counts.downloads++; res.end(Buffer.alloc(Number(url.searchParams.get('bytes')))) }
      else {
        const timer = setInterval(() => { res.write(Buffer.alloc(256)) }, 100)
        res.on('close', () => clearInterval(timer))
      }
    })
    const port = await listen(origin)
    t.after(cleanupServer(origin))
    return port
  }
  const ports = [await origin('192.0.2.10'), await origin('192.0.2.11'), await origin('192.0.2.10', true)]
  // Observe the AI client's protocol offer locally. Its normal certificate validation rejects this fixture.
  const offered = new Set<string>()
  const aiEndpoint = tls.createServer({ cert, key, ALPNCallback({ protocols }) {
    for (const protocol of protocols) offered.add(protocol)
    return protocols.includes('h2') ? 'h2' : undefined
  } }, socket => socket.end())
  const aiPort = await listen(aiEndpoint)
  t.after(cleanupServer(aiEndpoint))
  const outbound = http.createServer()
  const auths = new Set<string>()
  const aiHosts = new Set<string>()
  outbound.on('connect', (req, client) => {
    const auth = Buffer.from((req.headers['proxy-authorization'] ?? '').slice(6), 'base64').toString()
    auths.add(auth)
    if (auth.startsWith('down:')) {
      client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return
    }
    const aiRequest = req.url !== 'fixture.invalid:443'
    if (aiRequest) aiHosts.add(req.url!)
    const originPort = ports[auth.startsWith('weak:') ? 2 : auth.startsWith('b:') ? 1 : 0]
    const upstream = net.connect(aiRequest ? aiPort : originPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n')
      client.pipe(upstream).pipe(client)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
    client.on('close', () => upstream.destroy())
  })
  const port = await listen(outbound)
  t.after(cleanupServer(outbound))
  const configBase = { ...qualityDefaults, rounds: 2, concurrency: 6, seconds: 2, mebibytes: 1 }
  const nodes = Array.from({ length: 205 }, (_, i) => ({
    key: 'quality-src/' + String(i).padStart(8, '0'), name: '节点 ' + i, sourceName: '本机',
    connection: { type: 'http', server: '127.0.0.1', port, username: i === 204 ? 'b' : 'a', password: String(i) },
  }))
  const job: Assignment = { schemaVersion: 1, jobId: randomUUID(), createdAt: new Date().toISOString(), config: configBase, nodes }
  const endpoints = { latency: 'https://fixture.invalid/latency', exit: 'https://fixture.invalid/exit', download: 'https://fixture.invalid/download' }
  let aiChecks = 0
  const inspect = async () => {
    aiChecks++
    const ai = Object.fromEntries(surfaces.map(k => [k, classify(k, null)])) as AiResults
    if (aiChecks % 2 === 0) ai.chatgptWeb = classify('chatgptWeb', { status: 200, location: '', challenge: false, body: '{"cookie_consent_required":false}' })
    return ai
  }
  const stages: Progress[] = []
  const report = await run(job, binary, AbortSignal.timeout(90_000), p => stages.push(p), endpoints, inspect)
  assert.ok(reportSchema.safeParse(report).success)
  assert.equal(counts.sample, 3 * 205)
  assert.equal(auths.size, 205)
  assert.equal(report.results.filter(row => row.available).length, 205)
  assert.ok(report.results.slice(0, -1).every(row => row.exit?.ip === '192.0.2.10'))
  assert.equal(report.results.at(-1)!.exit!.ip, '192.0.2.11')
  assert.equal(aiChecks, 205)
  assert.deepEqual(new Set(report.results.slice(0, -1).map(row => row.ai!.chatgptWeb.state)), new Set(['network_error', 'reachable']))
  assert.equal(counts.downloads, 0)
  assert.ok(stages.some(p => p.stage === 'ai' && p.done === 205 && p.total === 205))
  const down = { ...nodes[1], connection: { ...nodes[1].connection, username: 'down' } }
  const invalid = { ...nodes[2], connection: { type: 'ss', server: '127.0.0.1', port, cipher: 'invalid-cipher', password: 'fixture' } }
  // Only the preflight resolver knows this name. The child must use its temporary hosts entry.
  const ddns = { ...nodes[0], connection: { ...nodes[0].connection, server: 'entry-probe.invalid' } }
  t.mock.method(dns, 'lookup', async (host: string) => host === 'dual-entry.invalid'
    ? [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]
    : [{ address: '127.0.0.2', family: 4 }, { address: '127.0.0.1', family: 4 }])
  const small = await run({ ...job, nodes: [ddns, down, invalid], config: { ...configBase, ai: false, bandwidth: true } },
    binary, AbortSignal.timeout(60_000), () => {}, { ...endpoints, exit: 'https://fixture.invalid/empty-exit', exitFallback: 'https://fixture.invalid/fallback-exit' })
  assert.deepEqual(small.results[0].exit, { ip: '192.0.2.10', region: 'JP' })
  assert.equal(small.results[0].speed!.stop, 'bytes')
  assert.equal(small.results[0].speed!.bytes, 1024 ** 2)
  assert.equal(small.results[0].speed!.perSecondBps.length, 1)
  assert.equal(small.results[1].error, 'no_response')
  assert.equal(small.results[1].speed, null)
  assert.equal(small.results[2].error, 'invalid_node')
  assert.equal(counts.downloads, 1)
  const unknownExits = await run({ ...job, nodes: nodes.slice(0, 2) }, binary, AbortSignal.timeout(60_000), () => {},
    { ...endpoints, exit: 'https://fixture.invalid/empty-exit', exitFallback: 'https://fixture.invalid/empty-exit' }, inspect)
  assert.ok(unknownExits.results.every(row => row.available && row.exit === null && row.ai && !row.aiSkipped))
  assert.equal(aiChecks, 207)
  const weak = { ...nodes[1], connection: { ...nodes[1].connection, username: 'weak' } }
  const shared = await run({ ...job, nodes: [nodes[0], weak] }, binary, AbortSignal.timeout(60_000), () => {}, endpoints, inspect)
  assert.deepEqual(shared.results[0].exit, shared.results[1].exit)
  assert.ok(shared.results[0].ai)
  assert.equal(shared.results[1].lossRate, .5)
  assert.equal(shared.results[1].aiSkipped, 'weak_connection')
  assert.equal(shared.results[1].ai, null)
  assert.equal(aiChecks, 208)

  const basicOnlyStages: Progress[] = []
  const basicOnly = await run({ ...job, nodes: [nodes[0]], config: { ...configBase, basic: true, bandwidth: false, ai: false } },
    binary, AbortSignal.timeout(60_000), p => basicOnlyStages.push(p), endpoints, inspect)
  assert.equal(basicOnly.results[0].available, true)
  assert.equal(basicOnly.results[0].samples.length, configBase.rounds)
  assert.equal(basicOnly.results[0].speed, null)
  assert.equal(basicOnly.results[0].ai, null)
  assert.equal(aiChecks, 208)
  assert.equal(counts.downloads, 1)
  assert.ok(basicOnlyStages.some(p => p.stage === 'latency'))
  assert.ok(!basicOnlyStages.some(p => p.stage === 'bandwidth' || p.stage === 'ai'))

  const info = { ...nodes[3], name: '剩余流量：100 GB' }
  const sampleBeforeAiOnly = counts.sample
  const downloadsBeforeAiOnly = counts.downloads
  const aiOnlyStages: Progress[] = []
  const reachableAi = async () => {
    const ai = Object.fromEntries(surfaces.map(k => [k, classify(k, null)])) as AiResults
    ai.chatgptWeb = classify('chatgptWeb', { status: 200, location: '', challenge: false, body: '{"cookie_consent_required":false}' })
    return ai
  }
  const aiOnly = await run(
    { ...job, nodes: [nodes[0], down, invalid, info], config: { ...configBase, basic: false, bandwidth: true, ai: true } },
    binary,
    AbortSignal.timeout(60_000),
    p => aiOnlyStages.push(p),
    endpoints,
    reachableAi,
  )
  assert.equal(counts.sample, sampleBeforeAiOnly)
  assert.equal(counts.downloads, downloadsBeforeAiOnly)
  assert.ok(!aiOnlyStages.some(p => p.stage === 'latency' || p.stage === 'bandwidth'))
  assert.ok(aiOnlyStages.some(p => p.stage === 'starting'))
  assert.ok(aiOnlyStages.some(p => p.stage === 'ai'))
  assert.equal(aiOnly.results.length, 4)
  assert.deepEqual(aiOnly.results.map(r => r.key), [nodes[0].key, down.key, invalid.key, info.key])
  assert.ok(reportSchema.safeParse(aiOnly).success)
  assert.equal(aiOnly.results[0].available, true)
  assert.equal(aiOnly.results[0].error, null)
  assert.deepEqual(aiOnly.results[0].samples, [])
  assert.equal(aiOnly.results[0].tlsMedianMs, null)
  assert.equal(aiOnly.results[0].httpsMedianMs, null)
  assert.equal(aiOnly.results[0].jitterMs, null)
  assert.equal(aiOnly.results[0].lossRate, null)
  assert.equal(aiOnly.results[0].speed, null)
  assert.deepEqual(aiOnly.results[0].exit, { ip: '192.0.2.10', region: 'JP' })
  assert.ok(aiOnly.results[0].ai)
  assert.equal(aiOnly.results[1].error, null)
  assert.deepEqual(aiOnly.results[1].samples, [])
  assert.equal(aiOnly.results[1].speed, null)
  assert.equal(aiOnly.results[1].exit, null)
  assert.ok(aiOnly.results[1].ai)
  assert.equal(aiOnly.results[2].error, 'invalid_node')
  assert.equal(aiOnly.results[2].available, false)
  assert.equal(aiOnly.results[2].exit, null)
  assert.equal(aiOnly.results[2].speed, null)
  assert.equal(aiOnly.results[2].ai, null)
  assert.equal(aiOnly.results[3].error, 'info_node')
  assert.equal(aiOnly.results[3].available, false)
  assert.equal(aiOnly.results[3].exit, null)
  assert.equal(aiOnly.results[3].speed, null)
  assert.equal(aiOnly.results[3].ai, null)

  const aiOnlyDownReal = await run(
    { ...job, nodes: [down], config: { ...configBase, basic: false, bandwidth: true, ai: true } },
    binary,
    AbortSignal.timeout(60_000),
    () => {},
    { ...endpoints, exit: 'https://fixture.invalid/empty-exit', exitFallback: 'https://fixture.invalid/empty-exit' },
    async () => Object.fromEntries(surfaces.map(k => [k, classify(k, null)])) as AiResults,
  )
  assert.equal(aiOnlyDownReal.results[0].available, false)
  assert.equal(aiOnlyDownReal.results[0].exit, null)
  assert.ok(surfaces.every(s => aiOnlyDownReal.results[0].ai![s].state === 'network_error'))

  const aiOnlyUnknownExit = await run(
    { ...job, nodes: [nodes[0]], config: { ...configBase, basic: false, ai: true } },
    binary,
    AbortSignal.timeout(60_000),
    () => {},
    { ...endpoints, exit: 'https://fixture.invalid/empty-exit', exitFallback: 'https://fixture.invalid/empty-exit' },
    reachableAi,
  )
  assert.equal(aiOnlyUnknownExit.results[0].exit, null)
  assert.equal(aiOnlyUnknownExit.results[0].aiSkipped, undefined)
  assert.ok(aiOnlyUnknownExit.results[0].ai)
  assert.equal(aiOnlyUnknownExit.results[0].available, true)

  await assert.rejects(
    run({ ...job, nodes: [nodes[0]], config: { ...configBase, basic: false, ai: false } }, binary, AbortSignal.timeout(10_000), () => {}, endpoints, inspect),
    /基础检测和 AI 检测至少启用一项/,
  )
  let usedPort = 0
  await withCore(binary, [nodes[0]], AbortSignal.timeout(75_000), async ([route], _, signal) => {
    usedPort = route.outlet.port
    const measure = (latency: string, exit = endpoints.exit) => measureLatency(nodes[0].key, route.outlet, configBase, signal, { ...endpoints, latency, exit })
    const retried = await measure(endpoints.latency, 'https://fixture.invalid/retry-exit')
    assert.deepEqual(retried.exit, { ip: '192.0.2.10', region: 'JP' })
    assert.equal(counts.retryExit, 2)
    const landing = await measure('https://fixture.invalid/landing')
    assert.equal(landing.error, 'unexpected_status')
    assert.ok(landing.samples.every(s => s.httpStatus === 302 && s.tlsMs !== null && s.httpsMs === null))
    const closed = await measure('https://fixture.invalid/closed')
    assert.equal(closed.error, 'https_no_response')
    assert.ok(closed.samples.every(s => s.httpStatus === undefined && s.tlsMs !== null))
    const slow = await measureSpeed(route.outlet, { ...configBase, seconds: 4 }, signal, 'https://fixture.invalid/slow')
    assert.equal(slow.stop, 'duration')
    assert.ok(slow.bytes > 0 && slow.bytes < 1024 ** 2)
    assert.equal(slow.perSecondBps.length, 4)
    assert.ok(slow.elapsedMs <= 4000)
    assert.ok((slow.stalls ?? 0) >= 2)
    const ai = await inspectPlatforms(route.outlet, 'JP', signal)
    assert.ok(surfaces.every(s => ai[s].state === 'network_error' && !ai[s].needsReview))
  })
  assert.deepEqual([...aiHosts].sort(), ['android.chat.openai.com', 'antigravity.google', 'api.openai.com', 'chatgpt.com', 'daily-cloudcode-pa.googleapis.com', 'gemini.google.com'].map(h => h + ':443').sort())
  assert.ok(offered.has('h2'))
  await t.test('pins both real entry sockets while the HTTPS origin and reported exit stay IPv4', async t => {
    const v6 = http.createServer()
    let v6Requests = 0
    v6.on('connect', (_, client) => {
      v6Requests++
      const upstream = net.connect(ports[0], '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n')
        client.pipe(upstream).pipe(client)
      })
      upstream.on('error', () => client.destroy())
      client.on('error', () => upstream.destroy())
      client.on('close', () => upstream.destroy())
    })
    v6.listen({ host: '::1', port, ipv6Only: true })
    await once(v6, 'listening')
    t.after(cleanupServer(v6))
    const dual = { ...down, connection: { ...down.connection, server: 'dual-entry.invalid' } }
    const report = await run({ ...job, nodes: [dual], config: { ...configBase, ai: false } },
      binary, AbortSignal.timeout(30_000), () => {}, endpoints)
    const row = report.results[0]
    assert.ok(reportSchema.safeParse(report).success)
    assert.equal(row.exit?.ip, '192.0.2.10')
    assert.equal(v6Requests, 4) // warmup, two formal samples, exit
    assert.equal(row.samples.length, 4)
    assert.deepEqual(row.entries?.ipv6, { state: 'tested', ip: '::1', success: 2, total: 2, failures: [] })
    const ipv4 = row.entries?.ipv4
    assert.ok(ipv4?.state === 'tested')
    assert.equal(ipv4.ip, '127.0.0.1')
    assert.equal(ipv4.success, 0)
    assert.equal(ipv4.total, 2)
    assert.equal(ipv4.failures.length, 2)
    assert.equal(row.lossRate, 0.5)
    const forced = { ...dual, connection: { ...dual.connection, 'ip-version': 'ipv6' } }
    const single = await run({ ...job, nodes: [forced], config: { ...configBase, ai: false } },
      binary, AbortSignal.timeout(30_000), () => {}, endpoints)
    assert.deepEqual(single.results[0].entries?.ipv4, { state: 'forced_other' })
    assert.equal(single.results[0].samples.length, 2)
    assert.ok(single.results[0].samples.every(s => s.entryFamily === 'ipv6' && s.httpStatus === 204))
  })
  const reused = net.createServer()
  reused.listen(usedPort, '127.0.0.1')
  await once(reused, 'listening')
  await new Promise<void>(done => reused.close(() => done()))
})

test('a failed TCP preconnect still leads to formal requests, a missing probe interface does not', { skip }, async t => {
  const reserved = net.createServer()
  const port = await listen(reserved)
  await new Promise<void>(done => reserved.close(() => done()))
  t.mock.method(dns, 'lookup', async () => [{ address: '127.0.0.1', family: 4 }])
  const node = { key: 'quality-src/closed01', name: 'closed', sourceName: 'fixture', connection: { type: 'http', server: 'closed.invalid', port } }
  const job: Assignment = { schemaVersion: 1, jobId: randomUUID(), createdAt: new Date().toISOString(), nodes: [node],
    config: { ...qualityDefaults, rounds: 2, ai: false } }
  const report = await run(job, binary, AbortSignal.timeout(30_000), () => {})
  const row = report.results[0]
  const entry = row.entries?.ipv4
  assert.ok(entry?.state === 'tested')
  assert.deepEqual([entry.ip, entry.success, entry.total, entry.failures.length], ['127.0.0.1', 0, 2, 2])
  assert.deepEqual(row.samples.map(s => s.entryFamily), ['ipv4', 'ipv4'])
  const previous = process.env.SUBMELD_PROBE_INTERFACE
  try {
    process.env.SUBMELD_PROBE_INTERFACE = 'submeld-test-missing-interface'
    const targets = await resolveEntries([node], AbortSignal.timeout(3000))
    assert.deepEqual(targets.get('closed.invalid')?.ipv4, { state: 'no_network' })
  } finally {
    if (previous === undefined) delete process.env.SUBMELD_PROBE_INTERFACE
    else process.env.SUBMELD_PROBE_INTERFACE = previous
  }
})

test('cancelling a full-size assignment releases every group of isolated listeners', { skip: !existsSync(binary), timeout: 75_000 }, async () => {
  const cancel = new AbortController()
  const nodes = Array.from({ length: 1024 }, (_, i) => ({
    key: 'batch-src/' + String(i).padStart(8, '0'), name: 'test', sourceName: 'fixture',
    connection: { type: 'http', server: '127.0.0.1', port: 9 },
  }))
  let ports: number[] = []
  await assert.rejects(withCore(binary, nodes, cancel.signal, async (routes, invalid, active) => {
    ports = routes.map(r => r.outlet.port)
    assert.equal(new Set(ports).size, nodes.length)
    assert.equal(invalid.length, 0)
    cancel.abort(new Error('cancel fixture'))
    active.throwIfAborted()
  }), /cancel fixture/)
  for (const index of [0, 240, 480, 720, 1023]) {
    const socket = net.createServer()
    socket.listen(ports[index], '127.0.0.1')
    await once(socket, 'listening')
    await new Promise<void>(done => socket.close(() => done()))
  }
})

test('real Mihomo negotiates HTTP/2, rejects fake-204 & CN/YouTube-CN nodes with exit-IP deduplication, and captures streaming QoE', { skip, timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'submeld-probe-realconn-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = join(dir, 'openssl.cnf')
  await writeFile(config, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=fixture.invalid\n[ext]\nbasicConstraints=critical,CA:true\nsubjectAltName=DNS:fixture.invalid\n')
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', config,
    '-keyout', join(dir, 'key'), '-out', join(dir, 'cert')], { windowsHide: true, stdio: 'ignore' })
  const cert = await readFile(join(dir, 'cert'))
  const key = await readFile(join(dir, 'key'))
  const previousTrust = tls.getCACertificates()
  tls.setDefaultCACertificates([...previousTrust, cert])
  t.after(() => tls.setDefaultCACertificates(previousTrust))

  const stats = { h2Requests: 0, ytChecksByMode: new Map<string, number>(), downloads: 0 }
  async function origin(mode: 'good' | 'fake204' | 'cnExit' | 'ytCn') {
    const server = http2.createSecureServer({ cert, key, allowHTTP1: true }, (req, res) => {
      if (req.httpVersionMajor === 2) stats.h2Requests++
      const url = new URL(req.url!, 'https://fixture.invalid')
      if (url.pathname === '/latency') {
        res.writeHead(204).end()
      } else if (url.pathname === '/google-robots') {
        if (mode === 'fake204') { res.writeHead(200).end('tiny'); return }
        res.writeHead(200).end('User-agent: *\nDisallow: /search\n' + 'x'.repeat(600))
      } else if (url.pathname === '/yt-robots') {
        res.writeHead(200).end('# robots.txt file for YouTube\nUser-agent: *\n' + 'y'.repeat(300))
      } else if (url.pathname === '/video-map') {
        const ip = mode === 'ytCn' ? '198.51.100.9' : mode === 'cnExit' ? '198.51.100.8' : '198.51.100.7'
        res.writeHead(200).end(`${ip} => nrt12s28`)
      } else if (url.pathname === '/yt-region') {
        stats.ytChecksByMode.set(mode, (stats.ytChecksByMode.get(mode) ?? 0) + 1)
        if (mode === 'ytCn') res.writeHead(200).end('<html>{"INNERTUBE_CONTEXT_GL":"CN"}</html>')
        else res.writeHead(200).end('<html>{"INNERTUBE_CONTEXT_GL":"JP"}</html>')
      } else if (url.pathname === '/exit') {
        const loc = mode === 'cnExit' ? 'CN' : mode === 'ytCn' ? 'HK' : 'JP'
        const ip = mode === 'ytCn' ? '192.0.2.90' : mode === 'cnExit' ? '192.0.2.80' : '192.0.2.70'
        res.writeHead(200).end(`ip=${ip}\nloc=${loc}\n`)
      } else if (url.pathname === '/download-redirect') {
        res.writeHead(302, { location: 'https://fixture.invalid/download?bytes=' + url.searchParams.get('bytes') }).end()
      } else if (url.pathname === '/download') {
        stats.downloads++
        res.writeHead(206).end(Buffer.alloc(Number(url.searchParams.get('bytes'))))
      } else if (url.pathname === '/slow-h2') {
        res.writeHead(206)
        const timer = setInterval(() => { if (!res.destroyed) res.write(Buffer.alloc(512)) }, 120)
        res.on('close', () => clearInterval(timer))
      } else {
        res.writeHead(404).end()
      }
    })
    const port = await listen(server)
    t.after(cleanupServer(server))
    return port
  }
  const ports = {
    good: await origin('good'),
    fake204: await origin('fake204'),
    cnExit: await origin('cnExit'),
    ytCn: await origin('ytCn'),
  }
  const outbound = http.createServer()
  outbound.on('connect', (req, client) => {
    const mode = Buffer.from((req.headers['proxy-authorization'] ?? '').slice(6), 'base64').toString().split(':')[0] as keyof typeof ports
    const upstream = net.connect(ports[mode], '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n')
      client.pipe(upstream).pipe(client)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
    client.on('close', () => upstream.destroy())
  })
  const port = await listen(outbound)
  t.after(cleanupServer(outbound))

  const mkNode = (id: string, mode: keyof typeof ports) => ({
    key: 'realconn/' + id.padEnd(8, '0'),
    name: id,
    sourceName: '测试',
    connection: { type: 'http', server: '127.0.0.1', port, username: mode, password: id },
  })
  const nodes = [
    mkNode('good1', 'good'),
    mkNode('fake1', 'fake204'),
    mkNode('cn1', 'cnExit'),
    mkNode('ytcn1', 'ytCn'),
    mkNode('ytcn2', 'ytCn'),
  ]
  const endpoints = {
    latency: 'https://fixture.invalid/latency',
    verify: [
      { url: 'https://fixture.invalid/google-robots', minBytes: 512, match: /^User-agent:/im },
      { url: 'https://fixture.invalid/yt-robots', minBytes: 256, match: /User-agent:/i },
    ],
    videoMap: 'https://fixture.invalid/video-map',
    youtubeRegion: 'https://fixture.invalid/yt-region',
    exit: 'https://fixture.invalid/exit',
    download: 'https://fixture.invalid/download-redirect',
  }
  const job: Assignment = {
    schemaVersion: 1,
    jobId: randomUUID(),
    createdAt: new Date().toISOString(),
    config: { ...qualityDefaults, rounds: 2, concurrency: 4, bandwidth: true, seconds: 2, mebibytes: 1, ai: false },
    nodes,
  }
  const report = await run(job, binary, AbortSignal.timeout(60_000), () => {}, endpoints)
  assert.ok(reportSchema.safeParse(report).success)
  assert.ok(stats.h2Requests > 0, 'viaOutlet must negotiate HTTP/2 when supported by target')
  const byKey = new Map(report.results.map(r => [r.key, r]))

  const good = byKey.get(nodes[0].key)!
  assert.equal(good.available, true)
  assert.equal(good.error, null)
  assert.equal(good.speed?.bytes, 1024 ** 2)
  assert.equal(typeof good.speed?.ttfbMs, 'number')
  assert.equal(typeof good.speed?.startupMs, 'number')
  assert.equal(good.speed?.stalls, 0)

  const fake = byKey.get(nodes[1].key)!
  assert.equal(fake.available, false)
  assert.equal(fake.error, 'site_blocked')
  assert.equal(fake.speed, null)

  const cn = byKey.get(nodes[2].key)!
  assert.equal(cn.available, false)
  assert.equal(cn.error, 'cn_exit')
  assert.equal(cn.speed, null)

  // Both ytCn nodes share googleSeenIp 198.51.100.9 => youtubeRegion must only be queried once and both marked cn_exit
  assert.equal(stats.ytChecksByMode.get('ytCn'), 1)
  assert.equal(stats.ytChecksByMode.get('good'), 1)
  assert.equal(stats.downloads, 1)
  for (const k of [nodes[3].key, nodes[4].key]) {
    const r = byKey.get(k)!
    assert.equal(r.available, false)
    assert.equal(r.error, 'cn_exit')
    assert.equal(r.exit?.region, 'HK')
    assert.equal(r.speed, null)
  }

  // Verify HTTP/2 slow stream reports stop === 'duration' when hitting the deadline
  await withCore(binary, [nodes[0]], AbortSignal.timeout(30_000), async ([route], _, active) => {
    const slowH2 = await measureSpeed(
      route.outlet,
      { ...qualityDefaults, rounds: 2, concurrency: 1, bandwidth: true, speedConcurrency: 1, seconds: 2, mebibytes: 4, ai: false },
      active,
      'https://fixture.invalid/slow-h2',
    )
    assert.equal(slowH2.stop, 'duration')
    assert.ok(slowH2.bytes > 0 && slowH2.bytes < 4 * 1024 ** 2)
    assert.ok((slowH2.stalls ?? 0) >= 1)
  })
})
