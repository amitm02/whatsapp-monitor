import { appendFileSync, renameSync, statSync } from 'fs'
import type { IncomingMessage } from 'http'
import { BlockList, isIPv4, isIPv6 } from 'net'

/**
 * Who is calling. The server binds loopback and sits behind a local HTTPS
 * tunnel, so the socket peer is always the tunnel itself. The tunnel
 * (Tailscale Funnel) puts the real remote address in `X-Forwarded-For`; we
 * read only the LAST entry, the one the nearest proxy wrote, so an entry a
 * client sent itself is never used (checked through Funnel: a forged header
 * did not show up as the caller).
 *
 * The header is trusted only when the socket peer is loopback. A process on
 * this machine can still forge it — the address is for limiting and logging
 * internet callers, not a defence against local software.
 */
export function callerAddress(req: IncomingMessage): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? '')
  if (peer && !isLoopback(peer)) return peer
  const xff = req.headers['x-forwarded-for']
  const raw = Array.isArray(xff) ? xff[xff.length - 1] : xff
  if (typeof raw === 'string' && raw.length <= 400) {
    const last = normalizeIp(raw.split(',').pop() ?? '')
    if (last) return last
  }
  return peer || 'unknown'
}

function normalizeIp(s: string): string {
  let ip = s.trim()
  if (ip.toLowerCase().startsWith('::ffff:') && isIPv4(ip.slice(7))) ip = ip.slice(7)
  return isIPv4(ip) || isIPv6(ip) ? ip.toLowerCase() : ''
}

function isLoopback(ip: string): boolean {
  return ip === '::1' || ip.startsWith('127.')
}

/** IPv4 callers are counted one by one; IPv6 callers by /64, since one host owns a whole /64. */
export function limiterKey(ip: string): string {
  if (!isIPv6(ip)) return ip
  const [head, tail = ''] = ip.split('::')
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const full = ip.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, '')).join(':') + '::/64'
}

export interface ParsedCidr {
  address: string
  prefix: number
  family: 'ipv4' | 'ipv6'
}

export function parseCidr(cidr: string): ParsedCidr | null {
  const parts = cidr.trim().split('/')
  if (parts.length > 2 || !parts[0]) return null
  const family = isIPv4(parts[0]) ? 'ipv4' : isIPv6(parts[0]) ? 'ipv6' : null
  if (!family) return null
  const max = family === 'ipv4' ? 32 : 128
  if (parts[1] !== undefined && !/^\d{1,3}$/.test(parts[1])) return null
  const prefix = parts[1] === undefined ? max : Number.parseInt(parts[1], 10)
  if (prefix < 0 || prefix > max) return null
  return { address: parts[0], prefix, family }
}

/** Optional caller allow-list. Empty list = off (every address may try the key). */
export class AllowList {
  private readonly list = new BlockList()
  readonly enabled: boolean

  constructor(cidrs: ParsedCidr[]) {
    this.enabled = cidrs.length > 0
    for (const c of cidrs) this.list.addSubnet(c.address, c.prefix, c.family)
  }

  allows(ip: string): boolean {
    if (!this.enabled) return true
    if (isIPv4(ip)) return this.list.check(ip, 'ipv4')
    if (isIPv6(ip)) return this.list.check(ip, 'ipv6')
    return false
  }
}

export interface FailureLimiterOptions {
  maxFailures: number
  windowMs: number
  blockMs: number
  maxEntries: number
}

export const DEFAULT_LIMITER: FailureLimiterOptions = {
  maxFailures: 10,
  windowMs: 10 * 60_000,
  blockMs: 15 * 60_000,
  maxEntries: 5000,
}

interface Entry {
  windowStart: number
  failures: number
  blockedUntil: number
}

/**
 * Counts refused (keyless or wrong-key) requests per caller. After
 * `maxFailures` in `windowMs` the caller's further refused requests get a
 * bare 429 for `blockMs`. The table is bounded: expired entries are pruned
 * and the oldest dropped once `maxEntries` is reached.
 */
export class FailureLimiter {
  private readonly entries = new Map<string, Entry>()

  constructor(private readonly opts: FailureLimiterOptions = DEFAULT_LIMITER) {}

  /** Seconds left on the block, or 0 when the caller is not blocked. */
  blockedFor(ip: string, now = Date.now()): number {
    const e = this.entries.get(limiterKey(ip))
    return e && e.blockedUntil > now ? Math.ceil((e.blockedUntil - now) / 1000) : 0
  }

  /** Record one refused request. True when this one starts a block. */
  recordFailure(ip: string, now = Date.now()): boolean {
    const key = limiterKey(ip)
    let e = this.entries.get(key)
    if (!e || (now - e.windowStart > this.opts.windowMs && e.blockedUntil <= now)) {
      if (!e && this.entries.size >= this.opts.maxEntries) this.prune(now)
      e = { windowStart: now, failures: 0, blockedUntil: 0 }
      // Re-insert so Map order stays oldest-first.
      this.entries.delete(key)
      this.entries.set(key, e)
    }
    e.failures++
    if (e.failures >= this.opts.maxFailures && e.blockedUntil <= now) {
      e.blockedUntil = now + this.opts.blockMs
      return true
    }
    return false
  }

  get size(): number {
    return this.entries.size
  }

  private prune(now: number): void {
    for (const [k, e] of this.entries) {
      if (e.blockedUntil <= now && now - e.windowStart > this.opts.windowMs) this.entries.delete(k)
    }
    while (this.entries.size >= this.opts.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}

/**
 * Append-only log file capped in size: when it would pass `maxBytes` it is
 * renamed to `<file>.1` (replacing the previous one) and started afresh, so
 * a log never takes more than about twice `maxBytes` on disk.
 */
export class RotatingLog {
  private size = 0
  private broken = false

  constructor(
    private readonly file: string,
    private readonly maxBytes = 1024 * 1024,
  ) {
    try {
      this.size = statSync(file).size
    } catch {
      this.size = 0
    }
  }

  write(line: string): void {
    const data = `${new Date().toISOString()} ${line}\n`
    const len = Buffer.byteLength(data)
    try {
      if (this.size > 0 && this.size + len > this.maxBytes) {
        renameSync(this.file, `${this.file}.1`)
        this.size = 0
      }
      appendFileSync(this.file, data, { mode: 0o600 })
      this.size += len
      this.broken = false
    } catch (err) {
      if (!this.broken) console.error(`[mcp] cannot write ${this.file}: ${err instanceof Error ? err.message : String(err)}`)
      this.broken = true
    }
  }
}

/** Anything attacker-controlled that goes into a log line: short and printable, no spaces or line breaks. */
export function safeToken(s: string, max = 60): string {
  return s.replace(/[^\x21-\x7e]/g, '?').slice(0, max)
}
