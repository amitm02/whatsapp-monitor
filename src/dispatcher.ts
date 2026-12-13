import { spawn, type ChildProcess } from 'child_process'
import { appendFile, mkdir, open, readFile } from 'fs/promises'
import { dirname } from 'path'
import type { NotificationPayload, ResolvedNotify } from './types.js'

export interface DispatcherOptions {
  notify: ResolvedNotify
  verbose?: boolean
  onWarning?: (msg: string) => void
  onInfo?: (msg: string) => void
}

interface ChatQueue {
  promise: Promise<void>
  depth: number
}

export interface DispatchResult {
  mode: ResolvedNotify['mode']
  ranChild: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
  elapsedMs: number
  bytesWritten: number
  stdoutPreview: string
  stderrPreview: string
  timedOut: boolean
  spawnError: string | null
  /** webhook mode only: HTTP status of the last response, or null if no response arrived. */
  httpStatus: number | null
  /** Number of delivery attempts made (1 unless retries kicked in). */
  attempts: number
  logAppended: boolean
  logError: string | null
}

const QUEUE_DEPTH_WARNING = 5
const SIGKILL_GRACE_MS = 2000
/** Waits before the 2nd and 3rd attempt to append a line to the notification log. */
const LOG_APPEND_RETRY_DELAYS_MS = [200, 1000]

/** True when the file exists, is not empty and its last byte is not a newline (a write was cut short). */
async function endsWithoutNewline(file: string): Promise<boolean> {
  let fh
  try {
    fh = await open(file, 'r')
    const { size } = await fh.stat()
    if (size === 0) return false
    const b = Buffer.alloc(1)
    await fh.read(b, 0, 1, size - 1)
    return b[0] !== 0x0a
  } catch {
    return false
  } finally {
    await fh?.close()
  }
}

export class Dispatcher {
  private readonly opts: DispatcherOptions
  private readonly queues = new Map<string, ChatQueue>()
  private readonly children = new Set<ChildProcess>()
  private logReady: Promise<void> | null = null
  private logChain: Promise<void> = Promise.resolve()
  private logTailTorn = false
  private failedAppends = 0
  private lastAppendFailedAt: number | null = null
  private lastAppendOkAt: number | null = null
  private closed = false

  constructor(opts: DispatcherOptions) {
    this.opts = opts
  }

  async dispatch(payload: NotificationPayload): Promise<DispatchResult | null> {
    if (this.closed) return null
    const existing = this.queues.get(payload.chatId)
    const previous = existing?.promise ?? Promise.resolve()
    const depth = (existing?.depth ?? 0) + 1
    if (depth === QUEUE_DEPTH_WARNING && this.opts.onWarning) {
      this.opts.onWarning(
        `Notify queue for ${payload.chatId} has ${depth} pending dispatches; notify command may be too slow`
      )
    }
    let captured: DispatchResult | null = null
    const next = previous
      .then(async () => {
        captured = await this.runOne(payload)
      })
      .finally(() => {
        const current = this.queues.get(payload.chatId)
        if (current && current.promise === next) {
          this.queues.delete(payload.chatId)
        }
      })
    this.queues.set(payload.chatId, { promise: next, depth })
    await next
    return captured
  }

  async drain(): Promise<void> {
    const pending = Array.from(this.queues.values()).map((q) => q.promise)
    await Promise.allSettled(pending)
  }

  async shutdown(opts: { drainTimeoutMs?: number } = {}): Promise<void> {
    this.closed = true
    const drainTimeoutMs = opts.drainTimeoutMs ?? 5000
    for (const child of this.children) {
      try {
        child.kill('SIGTERM')
      } catch {
        // process may already be gone
      }
    }
    await Promise.race([this.drain(), new Promise<void>((resolve) => setTimeout(resolve, drainTimeoutMs))])
    for (const child of this.children) {
      try {
        child.kill('SIGKILL')
      } catch {
        // nothing to do
      }
    }
    await this.drain()
  }

  private async runOne(payload: NotificationPayload): Promise<DispatchResult> {
    const outbound = this.opts.notify.includeRaw ? payload : stripRawMessages(payload)
    // The log keeps the full payload; the consumer gets one shrunk to budget.
    const logResult = await this.appendLog(JSON.stringify(outbound))
    const fitted = fitToBudget(outbound, this.opts.notify.maxBodyBytes)
    const json = fitted.json
    if (fitted.payload.truncated && this.opts.onInfo) {
      this.opts.onInfo(
        `payload for ${payload.chatId} shrunk to ${Buffer.byteLength(json)} bytes (limit ${this.opts.notify.maxBodyBytes}); dropped ${fitted.payload.droppedMessageCount ?? 0} message(s)`
      )
    }
    const result: DispatchResult = {
      mode: this.opts.notify.mode,
      ranChild: false,
      exitCode: null,
      signal: null,
      elapsedMs: 0,
      bytesWritten: 0,
      stdoutPreview: '',
      stderrPreview: '',
      timedOut: false,
      spawnError: null,
      httpStatus: null,
      attempts: 0,
      logAppended: logResult.ok,
      logError: logResult.error,
    }

    if (this.opts.notify.mode === 'disabled') return result

    if (this.opts.notify.mode === 'webhook') {
      return this.execWebhook({ json, result })
    }

    if (this.opts.notify.mode === 'openclaw-agent') {
      const argv = await this.buildOpenClawArgv(payload, json)
      if (!argv) {
        result.spawnError = 'failed to build openclaw argv'
        return result
      }
      return this.execChild({ file: 'openclaw', args: argv.args, stdinPayload: argv.stdin, result, payload })
    }

    return this.execChild({
      file: 'sh',
      args: ['-c', this.opts.notify.command],
      stdinPayload: json,
      result,
      payload,
    })
  }

  private async buildOpenClawArgv(
    payload: NotificationPayload,
    json: string
  ): Promise<{ args: string[]; stdin: string } | null> {
    if (this.opts.notify.mode !== 'openclaw-agent') return null
    const { agent, sessionIdTemplate, behaviorFile } = this.opts.notify
    const sessionId = renderTemplate(sessionIdTemplate, payload)
    let brief = ''
    try {
      brief = (await readFile(behaviorFile, 'utf-8')).trim()
    } catch (err) {
      if (this.opts.onWarning) {
        this.opts.onWarning(`Could not read behaviorFile ${behaviorFile}: ${formatError(err)}`)
      }
      brief = `(no behavior brief found at ${behaviorFile})`
    }
    const message = brief ? `${brief}\n\n---\n\n${json}` : json
    return {
      args: ['agent', '--agent', agent, '--session-id', sessionId, '--message', message],
      stdin: '',
    }
  }

  /**
   * Webhook mode: POST the JSON payload with `fetch`. No shell involved.
   * `${VAR}` in the URL and header values is expanded from the environment
   * at dispatch time so secrets can live in the service manager's env
   * rather than in config.json. Maps onto the same DispatchResult shape as
   * the child-process modes: exitCode 0 on 2xx, 1 otherwise, so the
   * dispatch-failure error alert works unchanged.
   */
  private async execWebhook(params: { json: string; result: DispatchResult }): Promise<DispatchResult> {
    const { json, result } = params
    if (this.opts.notify.mode !== 'webhook') return result
    const maxAttempts = 1 + Math.max(0, this.opts.notify.retries)
    const start = Date.now()
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      result.attempts = attempt
      result.spawnError = null
      result.timedOut = false
      result.httpStatus = null
      result.exitCode = null
      result.stdoutPreview = ''
      result.stderrPreview = ''
      await this.execWebhookOnce(json, result)
      if (!isRetryableWebhookFailure(result) || attempt === maxAttempts || this.closed) break
      const delayMs = retryDelayMs(this.opts.notify.retryBackoffSec, attempt)
      if (this.opts.onInfo) {
        const why = result.spawnError ?? (result.timedOut ? 'timeout' : `HTTP ${result.httpStatus}`)
        this.opts.onInfo(`notify webhook attempt ${attempt}/${maxAttempts} failed (${why}); retrying in ${delayMs}ms`)
      }
      await new Promise((r) => setTimeout(r, delayMs))
    }
    result.elapsedMs = Date.now() - start
    return result
  }

  private async execWebhookOnce(json: string, result: DispatchResult): Promise<void> {
    if (this.opts.notify.mode !== 'webhook') return
    const timeoutSec = this.opts.notify.timeoutSec
    const start = Date.now()

    let url: string
    const headers: Record<string, string> = {}
    try {
      url = expandEnv(this.opts.notify.url)
      for (const [k, v] of Object.entries(this.opts.notify.headers)) {
        headers[k] = expandEnv(v)
      }
    } catch (err) {
      result.spawnError = formatError(err)
      result.elapsedMs = Date.now() - start
      return
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json'
    }

    const body = Buffer.from(json, 'utf-8')
    result.bytesWritten = body.length
    const controller = new AbortController()
    const timer = timeoutSec > 0 ? setTimeout(() => controller.abort(), timeoutSec * 1000) : null

    try {
      const res = await fetch(url, { method: 'POST', headers, body, signal: controller.signal })
      const text = await res.text().catch(() => '')
      result.httpStatus = res.status
      result.exitCode = res.ok ? 0 : 1
      result.stdoutPreview = previewText(text)
      if (!res.ok) {
        result.stderrPreview = previewText(`HTTP ${res.status} ${res.statusText}: ${text}`)
      }
    } catch (err) {
      if (controller.signal.aborted) {
        result.timedOut = true
      } else {
        result.spawnError = formatError(err)
      }
    } finally {
      if (timer) clearTimeout(timer)
      result.elapsedMs = Date.now() - start
    }
  }

  /** Log-write health since start, for the runtime state (`get_status` / `get_new_batches` report it). */
  logHealth(): { failedAppends: number; lastFailedAt: number | null; lastOkAt: number | null } {
    return { failedAppends: this.failedAppends, lastFailedAt: this.lastAppendFailedAt, lastOkAt: this.lastAppendOkAt }
  }

  /**
   * Append one line to the notification log. The log is the delivery path
   * for pull consumers (the MCP connector), so a failed write is retried, and
   * counted when it still fails. Appends run one at a time: after a failed or
   * partial write the next line starts with a newline, so it can never be
   * glued onto a torn one.
   */
  private appendLog(line: string): Promise<{ ok: boolean; error: string | null }> {
    const run = this.logChain.then(() => this.appendLogNow(line))
    this.logChain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async appendLogNow(line: string): Promise<{ ok: boolean; error: string | null }> {
    const file = this.opts.notify.logFile
    let lastError = 'unknown error'
    for (let attempt = 0; attempt <= LOG_APPEND_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, LOG_APPEND_RETRY_DELAYS_MS[attempt - 1]))
      try {
        if (!this.logReady) {
          // First write (or first after a failure): make the directory, and
          // see whether an earlier process left a line cut short.
          this.logReady = mkdir(dirname(file), { recursive: true })
            .then(() => endsWithoutNewline(file))
            .then((torn) => {
              if (torn) this.logTailTorn = true
            })
        }
        await this.logReady
        await appendFile(file, (this.logTailTorn ? '\n' : '') + line + '\n', 'utf-8')
        this.logTailTorn = false
        this.lastAppendOkAt = Date.now()
        return { ok: true, error: null }
      } catch (err) {
        lastError = formatError(err)
        // Part of the line may be on disk (the next attempt re-checks the tail),
        // and a failed mkdir must be tried again, not remembered.
        this.logReady = null
      }
    }
    this.failedAppends++
    this.lastAppendFailedAt = Date.now()
    if (this.opts.onWarning) {
      this.opts.onWarning(`Failed to append to notify log after ${LOG_APPEND_RETRY_DELAYS_MS.length + 1} attempts: ${lastError}`)
    }
    return { ok: false, error: lastError }
  }

  private execChild(params: {
    file: string
    args: string[]
    stdinPayload: string
    result: DispatchResult
    payload: NotificationPayload
  }): Promise<DispatchResult> {
    const { file, args, stdinPayload, result, payload } = params
    const timeoutSec = this.opts.notify.timeoutSec
    const start = Date.now()

    return new Promise<DispatchResult>((resolve) => {
      const child = spawn(file, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          WAM_CHAT_ID: payload.chatId,
          WAM_CHAT_NAME: payload.chatName ?? '',
          WAM_IS_GROUP: payload.isGroup ? 'true' : 'false',
          WAM_MESSAGE_COUNT: String(payload.messageCount),
          WAM_FIRST_TS: String(payload.firstTimestamp),
          WAM_LAST_TS: String(payload.lastTimestamp),
        },
      })
      this.children.add(child)
      result.ranChild = true

      let settled = false
      let termTimer: NodeJS.Timeout | null = null
      let killTimer: NodeJS.Timeout | null = null

      if (timeoutSec > 0) {
        termTimer = setTimeout(() => {
          if (settled) return
          result.timedOut = true
          try {
            child.kill('SIGTERM')
          } catch {
            // ignore
          }
          killTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL')
            } catch {
              // ignore
            }
          }, SIGKILL_GRACE_MS)
        }, timeoutSec * 1000)
      }

      const stderrChunks: Buffer[] = []
      const stdoutChunks: Buffer[] = []
      child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
      child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))

      const finish = () => {
        if (settled) return
        settled = true
        if (termTimer) clearTimeout(termTimer)
        if (killTimer) clearTimeout(killTimer)
        this.children.delete(child)
        result.elapsedMs = Date.now() - start
        result.stdoutPreview = previewBuffer(stdoutChunks)
        result.stderrPreview = previewBuffer(stderrChunks)
        resolve(result)
      }

      child.on('error', (err) => {
        result.spawnError = formatError(err)
        finish()
      })

      child.on('close', (code, signal) => {
        result.exitCode = code
        result.signal = signal
        finish()
      })

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE when the command doesn't read stdin.
        })
        try {
          const buf = Buffer.from(stdinPayload, 'utf-8')
          result.bytesWritten = buf.length
          child.stdin.end(buf)
        } catch {
          // If writing fails we'll still let the child finish naturally.
        }
      }
    })
  }
}

function previewBuffer(chunks: Buffer[], max = 200): string {
  return previewText(Buffer.concat(chunks).toString('utf-8'), max)
}

function previewText(raw: string, max = 200): string {
  const text = raw.trim()
  if (text.length <= max) return text
  return text.slice(0, max) + '…'
}

/** Drop the bulky Baileys proto from each message before it leaves the process. */
function stripRawMessages(payload: NotificationPayload): NotificationPayload {
  return {
    ...payload,
    messages: payload.messages.map((m) => {
      const copy = { ...m }
      delete copy.rawMessage
      return copy
    }),
  }
}

/** Network errors, timeouts, 429 and 5xx are worth retrying; other 4xx are not. */
function isRetryableWebhookFailure(r: DispatchResult): boolean {
  if (r.timedOut) return true
  if (r.spawnError) return !/environment variable .* is not set/.test(r.spawnError)
  if (r.httpStatus === null) return false
  return r.httpStatus === 429 || r.httpStatus >= 500
}

function retryDelayMs(baseSec: number, attempt: number): number {
  const base = Math.max(0, baseSec) * 1000 * 2 ** (attempt - 1)
  const jitter = 0.8 + Math.random() * 0.4
  return Math.round(Math.min(base * jitter, 5 * 60 * 1000))
}

const TEXT_CAPS = [1500, 800, 400, 200, 100, 50]

/**
 * Shrink a payload to `maxBytes` of JSON without breaking it: first drop
 * secondary fields, then shorten message text in steps, then drop the
 * oldest messages. Marks what it did (`truncated`, `textTruncated`,
 * `droppedMessageCount`). `maxBytes <= 0` disables.
 */
export function fitToBudget(
  payload: NotificationPayload,
  maxBytes: number
): { json: string; payload: NotificationPayload } {
  let json = JSON.stringify(payload)
  if (maxBytes <= 0 || Buffer.byteLength(json, 'utf-8') <= maxBytes) return { json, payload }

  const p: NotificationPayload = { ...payload, truncated: true, messages: payload.messages.map((m) => ({ ...m })) }
  const fits = (): boolean => {
    json = JSON.stringify(p)
    return Buffer.byteLength(json, 'utf-8') <= maxBytes
  }

  for (const m of p.messages) {
    delete m.chatIdAlt
    delete m.senderAlt
    delete m.rawMessage
    if (m.quotedMessage?.text) m.quotedMessage = { ...m.quotedMessage, text: undefined }
    if (m.media) {
      // Keep what a consumer needs to fetch the file; drop the bulky/optional bits.
      const { inlineData: _inline, localPath: _path, width: _w, height: _h, durationSec: _d, pageCount: _p, ...rest } = m.media
      void _inline
      void _path
      void _w
      void _h
      void _d
      void _p
      m.media = rest
    }
  }
  if (fits()) return { json, payload: p }

  for (const cap of TEXT_CAPS) {
    for (const m of p.messages) {
      if (m.text && m.text.length > cap) {
        m.text = m.text.slice(0, cap) + '…'
        m.textTruncated = true
      }
    }
    if (fits()) return { json, payload: p }
  }

  let dropped = 0
  while (p.messages.length > 1) {
    p.messages.shift()
    dropped++
    p.droppedMessageCount = dropped
    p.firstTimestamp = p.messages[0].timestamp
    if (fits()) return { json, payload: p }
  }
  return { json, payload: p }
}

/** Expand `${VAR}` references from process.env. Throws on an unset variable. */
function expandEnv(input: string): string {
  return input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const value = process.env[name]
    if (value === undefined) {
      throw new Error(`environment variable ${name} is not set (referenced in notify webhook config)`)
    }
    return value
  })
}

function renderTemplate(template: string, payload: NotificationPayload): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  const date = `${y}-${m}-${d}`
  const week = `${y}-W${String(isoWeek(now)).padStart(2, '0')}`
  const chatIdSlug = payload.chatId.replace(/[^A-Za-z0-9]/g, '_')
  return template
    .replaceAll('{date}', date)
    .replaceAll('{week}', week)
    .replaceAll('{chatId}', payload.chatId)
    .replaceAll('{chatIdSlug}', chatIdSlug)
}

function isoWeek(d: Date): number {
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()))
  const dayNum = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1))
  return Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

export { renderTemplate, stripRawMessages, expandEnv }
