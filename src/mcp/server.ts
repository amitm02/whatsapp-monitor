import { createHash, timingSafeEqual } from 'crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { collectStatus, type StatusSources } from './status.js'

/**
 * Minimal read-only MCP server (Streamable HTTP, stateless, JSON responses)
 * for use as a Claude custom connector.
 *
 *   POST /mcp   JSON-RPC: initialize, ping, tools/list, tools/call
 *   anything else on /mcp → 405; any other path → 404
 *
 * Every request must carry `Authorization: Bearer <key>`; the check runs
 * before any routing. The server binds loopback only: it is meant to sit
 * behind a tunnel that terminates HTTPS (e.g. Tailscale Funnel).
 *
 * This first version exposes a single tool, `get_status`, which returns
 * counts and times only — no message content, names, ids or paths.
 */
export interface McpServerOptions {
  host: string
  port: number
  key: string
  sources: StatusSources
  log: (msg: string) => void
}

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MAX_BODY_BYTES = 1024 * 1024

const TOOLS = [
  {
    name: 'get_status',
    title: 'WhatsApp monitor status',
    description:
      'Health of the WhatsApp monitor on the owner\'s Mac: whether the monitor process is running and connected, when it was last active, and the size and last-entry time of its local message log. Returns counts and times only; it never returns message content, chat names or contact details.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
]

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: string | number | null; result: unknown }
  | { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string } }

export class McpServer {
  private readonly opts: McpServerOptions
  private readonly keyDigest: Buffer
  private server: Server | null = null

  constructor(opts: McpServerOptions) {
    this.opts = opts
    this.keyDigest = sha256(opts.key)
  }

  async start(): Promise<string> {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        this.opts.log(`request failed: ${formatError(err)}`)
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' })
        else res.end()
      })
    })
    server.keepAliveTimeout = 5000
    server.requestTimeout = 30_000
    server.headersTimeout = 10_000
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.opts.port, this.opts.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    server.on('error', (err) => this.opts.log(`server error: ${formatError(err)}`))
    const a = server.address() as AddressInfo
    return `${a.address}:${a.port}`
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

  /** null when the key is right; otherwise why not (for the log only — the client just sees 401). */
  private authFailure(req: IncomingMessage): string | null {
    const auth = req.headers.authorization
    if (typeof auth !== 'string') return 'no Authorization header'
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (!m) return 'Authorization is not a Bearer token'
    // Compare fixed-length digests so the check is constant-time regardless of input length.
    return timingSafeEqual(sha256(m[1].trim()), this.keyDigest) ? null : 'wrong key'
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') || '/'

    // Key check first, before any routing, so nothing about the server is
    // visible without it.
    const authFailure = this.authFailure(req)
    if (authFailure) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      sendJson(res, 401, { error: 'unauthorized' })
      this.opts.log(`${req.method} ${safePath(path)} -> 401 (${authFailure})`)
      return
    }
    if (path !== '/mcp') {
      sendJson(res, 404, { error: 'not found' })
      this.opts.log(`${req.method} ${safePath(path)} -> 404`)
      return
    }
    if (req.method !== 'POST') {
      // Stateless server: no SSE stream to open (GET) and no session to end (DELETE).
      res.setHeader('Allow', 'POST')
      sendJson(res, 405, { error: 'method not allowed' })
      this.opts.log(`${req.method} /mcp -> 405`)
      return
    }

    let body: unknown
    try {
      body = JSON.parse(await readBody(req))
    } catch (err) {
      const tooLarge = err instanceof Error && err.message === 'body too large'
      sendJson(res, tooLarge ? 413 : 400, rpcError(null, -32700, tooLarge ? 'Request too large' : 'Parse error'))
      this.opts.log(`POST /mcp -> ${tooLarge ? 413 : 400}`)
      return
    }

    const isBatch = Array.isArray(body)
    const requests = (isBatch ? (body as unknown[]) : [body]) as JsonRpcRequest[]
    if (requests.length === 0 || requests.length > 20) {
      sendJson(res, 400, rpcError(null, -32600, 'Invalid Request'))
      this.opts.log('POST /mcp -> 400')
      return
    }

    const responses: JsonRpcResponse[] = []
    const methods: string[] = []
    for (const r of requests) {
      methods.push(typeof r?.method === 'string' ? r.method.slice(0, 40) : '?')
      const out = await this.dispatch(r)
      if (out) responses.push(out)
    }

    if (responses.length === 0) {
      // Only notifications/responses: nothing to return.
      res.statusCode = 202
      res.end()
    } else {
      sendJson(res, 200, isBatch ? responses : responses[0])
    }
    this.opts.log(`POST /mcp [${methods.join(',')}] -> ${res.statusCode}`)
  }

  private async dispatch(r: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (!r || typeof r !== 'object' || r.jsonrpc !== '2.0' || typeof r.method !== 'string') {
      return rpcError(null, -32600, 'Invalid Request')
    }
    const isNotification = r.id === undefined
    const id = typeof r.id === 'string' || typeof r.id === 'number' ? r.id : null
    if (isNotification) return null

    switch (r.method) {
      case 'initialize': {
        const requested = (r.params as { protocolVersion?: unknown } | undefined)?.protocolVersion
        const protocolVersion =
          typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0]
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'whatsapp-monitor', title: 'WhatsApp monitor', version: this.opts.sources.version },
            instructions:
              'Read-only status of a personal WhatsApp monitor. This version reports health only and returns no message content.',
          },
        }
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} }
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      case 'tools/call': {
        const name = (r.params as { name?: unknown } | undefined)?.name
        if (name !== 'get_status') return rpcError(id, -32602, 'Unknown tool')
        try {
          const status = await collectStatus(this.opts.sources)
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }], isError: false },
          }
        } catch (err) {
          this.opts.log(`get_status failed: ${formatError(err)}`)
          return {
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: 'Could not read the monitor status.' }], isError: true },
          }
        }
      }
      default:
        return rpcError(id, -32601, 'Method not found')
    }
  }
}

function sha256(s: string): Buffer {
  return createHash('sha256').update(s, 'utf-8').digest()
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', String(Buffer.byteLength(json)))
  res.setHeader('Cache-Control', 'no-store')
  res.end(json)
}

/** Paths are attacker-controlled on a public address: keep log lines short and printable. */
function safePath(path: string): string {
  return path.replace(/[^\x21-\x7e]/g, '?').slice(0, 60)
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
