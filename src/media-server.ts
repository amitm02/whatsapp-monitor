import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { BlockList, isIPv4, isIPv6 } from 'net'
import { createReadStream } from 'fs'
import { stat } from 'fs/promises'
import type { AddressInfo } from 'net'
import type { ResolvedMedia } from './types.js'
import type { MediaStore, MediaRecord } from './media-store.js'
import { expandEnv } from './dispatcher.js'

export interface MediaServerOptions {
  media: ResolvedMedia
  store: MediaStore
  onInfo?: (msg: string) => void
  onWarning?: (msg: string) => void
}

/**
 * Tiny read-only HTTP server for the media store.
 *
 *   GET /health            → { ok, files, bytes, pending, baseUrl }
 *   GET /media?limit=N     → recent records, newest first
 *   GET /media/<id>        → the bytes (200), or JSON { mediaStatus } with
 *                            404 missing · 404 pending · 410 expired · 502 failed
 *   GET /media/<id>/meta   → the record as JSON
 *
 * Access is limited to `allowCidrs` (loopback + Tailscale by default) and,
 * when `token` is set, to requests carrying it as a bearer token.
 */
export class MediaServer {
  private readonly opts: MediaServerOptions
  private server: Server | null = null
  private readonly allow = new BlockList()
  private token: string | null = null

  constructor(opts: MediaServerOptions) {
    this.opts = opts
    for (const cidr of opts.media.serve.allowCidrs) {
      const parsed = parseCidr(cidr)
      if (!parsed) {
        opts.onWarning?.(`media.serve.allowCidrs: ignoring unparseable entry ${JSON.stringify(cidr)}`)
        continue
      }
      this.allow.addSubnet(parsed.address, parsed.prefix, parsed.family)
    }
  }

  get listening(): boolean {
    return Boolean(this.server?.listening)
  }

  address(): string | null {
    const a = this.server?.address() as AddressInfo | string | null | undefined
    if (!a) return null
    if (typeof a === 'string') return a
    return `${a.address}:${a.port}`
  }

  async start(): Promise<string> {
    if (this.opts.media.serve.token) this.token = expandEnv(this.opts.media.serve.token)
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.opts.onWarning?.(`media server: ${formatError(err)}`)
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' })
        else res.end()
      })
    })
    server.keepAliveTimeout = 5000
    this.server = server
    const { host, port } = this.opts.media.serve
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
    server.on('error', (err) => this.opts.onWarning?.(`media server error: ${formatError(err)}`))
    return this.address() ?? `${host}:${port}`
  }

  async close(): Promise<void> {
    const server = this.server
    if (!server) return
    this.server = null
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private clientAllowed(req: IncomingMessage): boolean {
    const raw = req.socket.remoteAddress ?? ''
    const addr = raw.startsWith('::ffff:') && isIPv4(raw.slice(7)) ? raw.slice(7) : raw
    if (isIPv4(addr)) return this.allow.check(addr, 'ipv4')
    if (isIPv6(addr)) return this.allow.check(addr, 'ipv6')
    return false
  }

  private tokenOk(req: IncomingMessage): boolean {
    if (!this.token) return true
    const auth = req.headers.authorization
    if (typeof auth === 'string' && auth.startsWith('Bearer ') && auth.slice(7).trim() === this.token) return true
    const header = req.headers['x-media-token']
    return typeof header === 'string' && header === this.token
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.clientAllowed(req)) {
      this.opts.onWarning?.(`media server: refused ${req.socket.remoteAddress} (not in allowCidrs)`)
      sendJson(res, 403, { error: 'forbidden' })
      return
    }
    if (!this.tokenOk(req)) {
      sendJson(res, 401, { error: 'unauthorized' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendJson(res, 405, { error: 'method not allowed' })
      return
    }
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'

    if (path === '/health') {
      const s = await this.opts.store.stats()
      sendJson(res, 200, { ok: true, ...s, baseUrl: this.opts.media.baseUrl, retentionHours: this.opts.media.retentionHours })
      return
    }
    if (path === '/media') {
      const limit = clampInt(url.searchParams.get('limit'), 1, 1000, 50)
      const recs = await this.opts.store.list(limit)
      sendJson(res, 200, { items: recs.map((r) => publicRecord(r, this.opts.media.baseUrl)) })
      return
    }
    const m = path.match(/^\/media\/([A-Za-z0-9]+)(?:\/(meta))?$/)
    if (!m) {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    const id = m[1].toLowerCase()
    const rec = await this.opts.store.lookup(id)
    if (!rec) {
      sendJson(res, 404, { mediaId: id, mediaStatus: 'missing' })
      return
    }
    if (m[2] === 'meta') {
      sendJson(res, 200, publicRecord(rec, this.opts.media.baseUrl))
      return
    }
    if (rec.mediaStatus === 'expired') {
      sendJson(res, 410, { mediaId: id, mediaStatus: 'expired', filename: rec.filename, messageId: rec.messageId, chatId: rec.chatId })
      return
    }
    if (rec.mediaStatus === 'failed') {
      sendJson(res, 502, { mediaId: id, mediaStatus: 'failed', mediaError: rec.mediaError, filename: rec.filename, messageId: rec.messageId, chatId: rec.chatId })
      return
    }
    const filePath = this.opts.store.filePath(rec)
    let size: number
    try {
      if (!filePath) throw new Error('no file')
      size = (await stat(filePath)).size
    } catch {
      sendJson(res, 404, { mediaId: id, mediaStatus: 'missing', filename: rec.filename, messageId: rec.messageId, chatId: rec.chatId })
      return
    }
    res.statusCode = 200
    res.setHeader('Content-Type', rec.mime || 'application/octet-stream')
    res.setHeader('Content-Length', String(size))
    res.setHeader('Content-Disposition', contentDisposition(rec.filename))
    res.setHeader('Cache-Control', 'private, max-age=3600')
    res.setHeader('X-Media-Id', rec.mediaId)
    res.setHeader('X-Message-Id', rec.messageId)
    res.setHeader('X-Chat-Id', rec.chatId)
    if (rec.sha256) res.setHeader('X-Content-Sha256', rec.sha256)
    if (rec.expiresAt !== undefined) res.setHeader('Expires', new Date(rec.expiresAt).toUTCString())
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    await new Promise<void>((resolve) => {
      const stream = createReadStream(filePath!)
      stream.on('error', () => {
        res.destroy()
        resolve()
      })
      res.on('close', resolve)
      stream.pipe(res)
    })
  }
}

function publicRecord(rec: MediaRecord, baseUrl: string): MediaRecord & { mediaUrl: string } {
  return { ...rec, mediaUrl: `${baseUrl}/media/${rec.mediaId}` }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(Buffer.byteLength(json)))
  res.end(json)
}

function clampInt(raw: string | null, min: number, max: number, dflt: number): number {
  const n = raw === null ? NaN : Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, n))
}

/** RFC 6266 / 5987: ASCII fallback plus UTF-8 form so non-Latin names (e.g. Hebrew) survive. */
export function contentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `inline; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export function parseCidr(cidr: string): { address: string; prefix: number; family: 'ipv4' | 'ipv6' } | null {
  const [addr, prefixRaw] = cidr.split('/')
  if (!addr) return null
  const family = isIPv4(addr) ? 'ipv4' : isIPv6(addr) ? 'ipv6' : null
  if (!family) return null
  const maxPrefix = family === 'ipv4' ? 32 : 128
  const prefix = prefixRaw === undefined ? maxPrefix : Number.parseInt(prefixRaw, 10)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return null
  return { address: addr, prefix, family }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
