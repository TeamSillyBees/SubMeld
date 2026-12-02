import dns from 'node:dns/promises'
import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { BlockList, connect, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { QualityNode } from '../shared/quality.ts'
import { entryFamilies, type EntryFamily, type skippedEntries } from '../shared/availability.ts'

const privateAddresses = new BlockList()
for (const [ip, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) privateAddresses.addSubnet(ip, prefix)
for (const [ip, prefix] of [['::', 96], ['fc00::', 7], ['fe80::', 10]] as const) privateAddresses.addSubnet(ip, prefix, 'ipv6')
const fakeIpAddresses = new BlockList()
fakeIpAddresses.addSubnet('198.18.0.0', 15)
fakeIpAddresses.addSubnet('fdfe:dcba:9876::', 48, 'ipv6')
const isPrivateIp = (address: string) => privateAddresses.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')
const isFakeIp = (address: string) => fakeIpAddresses.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')
const udpOnly = new Set(['hysteria', 'hysteria2', 'tuic', 'wireguard'])

async function sampleDns(host: string, signal: AbortSignal) {
  const answers = await Promise.all(['223.5.5.5', '119.29.29.29', '1.1.1.1', '8.8.8.8'].map(async server => {
    const resolver = new dns.Resolver({ timeout: 1200, tries: 1 })
    resolver.setServers([server])
    const cancel = () => resolver.cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      return (await Promise.all([resolver.resolve4(host).catch(() => []), resolver.resolve6(host).catch(() => [])])).flat()
    } finally { signal.removeEventListener('abort', cancel) }
  }))
  return answers.flat()
}

async function reachable(addresses: string[], ports: Set<number>, signal: AbortSignal) {
  const finish = new AbortController()
  const probe = AbortSignal.any([signal, finish.signal, AbortSignal.timeout(2000)])
  const iface = process.env.SUBMELD_PROBE_INTERFACE
  const local = iface ? networkInterfaces()[iface] ?? [] : []
  try {
    return await Promise.any([...new Set(addresses)].slice(0, 8).map(async ip => {
      const localAddress = local.find(i => i.family === (isIP(ip) === 6 ? 'IPv6' : 'IPv4'))?.address
      if (iface && !localAddress) throw new Error('interface')
      for (const port of ports) await new Promise<void>((resolve, reject) => {
        probe.throwIfAborted()
        const socket = connect({ host: ip, port, localAddress, signal: probe })
        socket.once('error', reject).once('connect', () => { socket.destroy(); resolve() })
      })
      return ip
    }))
  } catch { signal.throwIfAborted(); return null }
  finally { finish.abort() }
}

type EntryTarget = { ip: string } | { state: typeof skippedEntries[number] }
export type EntryTargets = Record<EntryFamily, EntryTarget>

// TUIC can override its server address. A WireGuard peer list replaces the top-level endpoint.
export function entryHost(c: QualityNode['connection']) {
  if (c.type === 'tuic' && typeof c.ip === 'string' && isIP(c.ip)) return c.ip
  if (c.type === 'wireguard' && Array.isArray(c.peers) && c.peers.length) {
    const hosts = new Set(c.peers.map(p => typeof p?.server === 'string' ? p.server.toLowerCase() as string : undefined))
    return hosts.size === 1 ? [...hosts][0] : undefined
  }
  return String(c.server).toLowerCase()
}

// A UDP connect asks the kernel for a route without transmitting a probe packet.
async function hasLocalRoute(ip: string, localAddress?: string) {
  const socket = createSocket(isIP(ip) === 6 ? 'udp6' : 'udp4')
  try {
    if (localAddress) {
      socket.bind(0, localAddress)
      await once(socket, 'listening')
    }
    socket.connect(9, ip)
    await once(socket, 'connect')
    return true
  } catch (error) {
    return !['ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes((error as NodeJS.ErrnoException).code ?? '')
  } finally { socket.close() }
}

export async function resolveEntries(nodes: QualityNode[], signal: AbortSignal) {
  const endpoints = new Map<string, Partial<Record<EntryFamily, Set<number>>>>()
  for (const { connection: c } of nodes) {
    const host = entryHost(c)
    if (!host) continue
    const families = endpoints.get(host) ?? {}
    const forced = c['ip-version']
    for (const family of entryFamilies) {
      if ((forced === 'ipv4' || forced === 'ipv6') && family !== forced) continue
      const ports = families[family] ??= new Set<number>()
      if (!udpOnly.has(String(c.type)) && c.network !== 'quic' && !c.ports) ports.add(Number(c.port))
    }
    endpoints.set(host, families)
  }
  const answers = new Map<string, EntryTargets>()
  const iface = process.env.SUBMELD_PROBE_INTERFACE
  const interfaces = networkInterfaces()
  const addresses = iface ? interfaces[iface] ?? [] : Object.values(interfaces).flat()
  const loopback = (ip: string) => ip === '::1' || ip.startsWith('127.')
  function canDial(ip: string) {
    return addresses.some(a => a && a.family === (isIP(ip) === 6 ? 'IPv6' : 'IPv4')
      && (loopback(ip) || !a.internal && !a.scopeid && !a.address.startsWith('169.254.')))
  }
  const groups = [...endpoints]
  let next = 0
  async function worker() {
    while (next < groups.length) {
      signal.throwIfAborted()
      const [host, families] = groups[next++]
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(2000)])
      const literal = isIP(host)
      const system = literal ? [host] : await new Promise<string[] | null>(resolve => {
        const stop = () => resolve(null)
        timeout.addEventListener('abort', stop, { once: true })
        dns.lookup(host, { all: true }).then(result => resolve(result.map(r => r.address)),
          (error: NodeJS.ErrnoException) => resolve(error.code === 'ENOTFOUND' ? [] : null))
          .finally(() => timeout.removeEventListener('abort', stop))
      })
      signal.throwIfAborted()
      const usableSystem = (system ?? []).filter(a => !isFakeIp(a) || literal)
      const local = literal || !host.includes('.') || /\.(?:localhost|local|lan|internal|invalid|test|example|onion|home\.arpa)$/.test(host) ||
        usableSystem.some(isPrivateIp)
      let publicAnswers: Promise<string[]> | undefined
      async function select(family: EntryFamily): Promise<EntryTarget> {
        const ports = families[family]
        if (!ports) return { state: 'forced_other' }
        const version = family === 'ipv4' ? 4 : 6
        if (literal && literal !== version) return { state: 'no_address' }
        const candidates = usableSystem.filter(ip => isIP(ip) === version)
        if (candidates.length && !candidates.some(canDial)) return { state: 'no_network' }
        if (!candidates.length && !addresses.some(a => a?.family === (version === 4 ? 'IPv4' : 'IPv6') && !a.internal && !a.scopeid)) {
          return { state: 'no_network' }
        }
        const choose = (ips: string[]) => literal || !ports.size ? ips[0] : reachable(ips.filter(canDial), ports, signal)
        let ip = await choose(candidates)
        if (!ip && !local) {
          publicAnswers ??= sampleDns(host, signal)
          const extra = (await publicAnswers).filter(a => isIP(a) === version && !isPrivateIp(a) && !isFakeIp(a))
          ip = await choose(extra)
          candidates.push(...extra)
        }
        // Even if TCP preflight timed out, make real requests against a known address.
        ip ??= candidates.find(canDial) ?? null
        if (ip) {
          const localAddress = iface ? addresses.find(a => a?.family === (version === 4 ? 'IPv4' : 'IPv6') && !a.scopeid)?.address : undefined
          return await hasLocalRoute(ip, localAddress) ? { ip } : { state: 'no_network' }
        }
        return { state: system === null || (!usableSystem.length && system.length > 0) ? 'unresolved' : 'no_address' }
      }
      const [ipv4, ipv6] = await Promise.all(entryFamilies.map(select))
      answers.set(host, { ipv4, ipv6 })
    }
  }
  await Promise.all(Array.from({ length: Math.min(groups.length, 6) }, worker))
  return answers
}
