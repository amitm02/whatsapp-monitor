import { createHash } from 'crypto'
import { createWriteStream } from 'fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises'
import { join } from 'path'
import { pipeline } from 'stream/promises'
import { Transform, type Readable } from 'stream'
import type { proto } from '@whiskeysockets/baileys'
import type { MediaInfo, MediaKind, MediaStatus, MonitorMessage, ResolvedMedia } from './types.js'

/**
 * On-disk record next to each downloaded file (`<mediaId>.json`). It is the
 * source of truth for the HTTP server and for `media list`, so both survive
 * a restart without any in-memory state.
 */
export interface MediaRecord {
  mediaId: string
  mediaType: MediaKind
  filename: string
  mime?: string
  size?: number
  sha256?: string
  /** SHA-256 WhatsApp declared, when it differs from the bytes we got. */
  declaredSha256?: string
  pageCount?: number
  width?: number
  height?: number
  durationSec?: number
  chatId: string
  chatName?: string
  messageId: string
  sender: string
  senderName?: string
  fromMe: boolean
  timestamp: number
  storedAt: number
  expiresAt?: number
  /** File name inside the media dir (absent for failed downloads). */
  file?: string
  mediaStatus: Extract<MediaStatus, 'ready' | 'failed' | 'expired'>
  mediaError?: string
}

export interface MediaStoreOptions {
  media: ResolvedMedia
  download: (raw: proto.IWebMessageInfo) => Promise<Transform>
  onInfo?: (msg: string) => void
  onWarning?: (msg: string) => void
}

export interface MediaStoreStats {
  files: number
  bytes: number
  pending: number
}

const SWEEP_INTERVAL_MS = 10 * 60 * 1000
/** Failed/expired sidecars are kept this long past expiry so a late fetch gets a precise answer. */
const SIDECAR_GRACE_MS = 30 * 24 * 60 * 60 * 1000
const ID_RE = /^[a-f0-9]{16,64}$/

/**
 * Downloads attachments as messages arrive and keeps them under
 * `media.dir` for `retentionHours`. Mutates each message's `media` block in
 * place as the download progresses, so a batch that is flushed later
 * already carries the final `mediaUrl` / `mediaStatus`.
 */
export class MediaStore {
  private readonly opts: MediaStoreOptions
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly inflight = new Set<Readable>()
  private readonly queue: Array<() => void> = []
  private running = 0
  private ready: Promise<void>
  private sweepTimer: NodeJS.Timeout | null = null
  private closed = false

  constructor(opts: MediaStoreOptions) {
    this.opts = opts
    this.ready = mkdir(opts.media.dir, { recursive: true, mode: 0o700 }).then(() => undefined)
  }

  get dir(): string {
    return this.opts.media.dir
  }

  urlFor(mediaId: string): string {
    return `${this.opts.media.baseUrl}/media/${mediaId}`
  }

  start(): void {
    void this.sweep()
    this.sweepTimer = setInterval(() => void this.sweep(), SWEEP_INTERVAL_MS)
    this.sweepTimer.unref?.()
  }

  /**
   * Decide what to do with a message's attachment and kick off the download.
   * Returns synchronously; `waitFor` can later bound how long a flush waits.
   */
  enqueue(msg: MonitorMessage): void {
    const info = msg.media
    if (!info || this.closed) return
    const { media } = this.opts
    if (!media.enabled) {
      info.mediaStatus = 'disabled'
      return
    }
    if (!media.types.includes(info.mediaType)) {
      info.mediaStatus = 'skipped'
      info.mediaError = `media.types does not include ${info.mediaType}`
      return
    }
    if (media.maxFileBytes > 0 && info.size !== undefined && info.size > media.maxFileBytes) {
      info.mediaStatus = 'skipped'
      info.mediaError = `declared size ${info.size} exceeds media.maxFileBytes ${media.maxFileBytes}`
      return
    }
    // History sync can replay days of old attachments on connect; anything
    // already past the retention window would be swept right after download.
    if (media.retentionHours > 0 && msg.timestamp > 0 && Date.now() - msg.timestamp > media.retentionHours * 3600_000) {
      info.mediaStatus = 'skipped'
      info.mediaError = `message is older than media.retentionHours (${media.retentionHours}h)`
      return
    }
    const raw = msg.rawMessage as proto.IWebMessageInfo | undefined
    if (!raw?.message) {
      info.mediaStatus = 'failed'
      info.mediaError = 'raw message unavailable for download'
      return
    }

    info.mediaStatus = 'pending'
    info.mediaUrl = this.urlFor(info.mediaId)
    if (media.retentionHours > 0) info.expiresAt = Math.round(Date.now() + media.retentionHours * 3600_000)

    const existing = this.jobs.get(info.mediaId)
    if (existing) {
      // Same attachment seen twice (redelivery, history sync): share the job.
      void existing.then(() => this.applyExisting(info))
      return
    }
    const job = this.withSlot(() => this.download(msg, raw)).finally(() => this.jobs.delete(info.mediaId))
    this.jobs.set(info.mediaId, job)
  }

  /** Wait (bounded) for this batch's still-running downloads. */
  async waitFor(messages: MonitorMessage[], maxMs: number): Promise<void> {
    const pending = messages
      .map((m) => m.media && this.jobs.get(m.media.mediaId))
      .filter((p): p is Promise<void> => Boolean(p))
    if (pending.length === 0 || maxMs <= 0) return
    let timer: NodeJS.Timeout | null = null
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxMs)
      }),
    ])
    if (timer) clearTimeout(timer)
  }

  /** Sidecar for an id, or null when unknown. */
  async lookup(mediaId: string): Promise<MediaRecord | null> {
    if (!ID_RE.test(mediaId)) return null
    try {
      const raw = await readFile(this.sidecarPath(mediaId), 'utf-8')
      const rec = JSON.parse(raw) as MediaRecord
      if (rec.mediaId !== mediaId) return null
      return rec
    } catch {
      return null
    }
  }

  filePath(rec: MediaRecord): string | null {
    if (!rec.file || rec.file.includes('/') || rec.file.includes('..')) return null
    return join(this.opts.media.dir, rec.file)
  }

  async list(limit = 100): Promise<MediaRecord[]> {
    const recs = await this.readAllRecords()
    recs.sort((a, b) => b.storedAt - a.storedAt)
    return recs.slice(0, Math.max(0, limit))
  }

  async stats(): Promise<MediaStoreStats> {
    let files = 0
    let bytes = 0
    for (const rec of await this.readAllRecords()) {
      if (rec.mediaStatus !== 'ready') continue
      files++
      bytes += rec.size ?? 0
    }
    return { files, bytes, pending: this.jobs.size }
  }

  /** Delete files past their `expiresAt`; keep the sidecar marked `expired` for a while. */
  async sweep(): Promise<{ expired: number; removed: number }> {
    await this.ready
    const now = Date.now()
    let expired = 0
    let removed = 0
    for (const rec of await this.readAllRecords()) {
      try {
        if (rec.mediaStatus === 'ready' && rec.expiresAt !== undefined && rec.expiresAt <= now) {
          const path = this.filePath(rec)
          if (path) await rm(path, { force: true })
          const updated: MediaRecord = { ...rec, mediaStatus: 'expired' }
          delete updated.file
          await writeFile(this.sidecarPath(rec.mediaId), JSON.stringify(updated), { mode: 0o600 })
          expired++
        } else if (rec.mediaStatus !== 'ready') {
          const anchor = rec.expiresAt ?? rec.storedAt
          if (anchor + SIDECAR_GRACE_MS <= now) {
            await rm(this.sidecarPath(rec.mediaId), { force: true })
            removed++
          }
        }
      } catch (err) {
        this.opts.onWarning?.(`media sweep: ${rec.mediaId}: ${formatError(err)}`)
      }
    }
    if (expired > 0 || removed > 0) this.opts.onInfo?.(`media sweep: expired ${expired} file(s), removed ${removed} stale record(s)`)
    return { expired, removed }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    for (const s of this.inflight) s.destroy(new Error('shutting down'))
    await Promise.allSettled(Array.from(this.jobs.values()))
  }

  // ---- internals -------------------------------------------------------

  private sidecarPath(mediaId: string): string {
    return join(this.opts.media.dir, `${mediaId}.json`)
  }

  private async readAllRecords(): Promise<MediaRecord[]> {
    await this.ready
    let names: string[]
    try {
      names = await readdir(this.opts.media.dir)
    } catch {
      return []
    }
    const out: MediaRecord[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -5)
      const rec = await this.lookup(id)
      if (rec) out.push(rec)
    }
    return out
  }

  private withSlot(task: () => Promise<void>): Promise<void> {
    return new Promise<void>((resolve) => {
      const run = () => {
        this.running++
        task()
          .catch(() => undefined)
          .finally(() => {
            this.running--
            resolve()
            const next = this.queue.shift()
            if (next) next()
          })
      }
      if (this.running < Math.max(1, this.opts.media.concurrency)) run()
      else this.queue.push(run)
    })
  }

  private async applyExisting(info: MediaInfo): Promise<void> {
    const rec = await this.lookup(info.mediaId)
    if (rec) applyRecord(info, rec, this.opts.media, this.filePath(rec))
  }

  private async download(msg: MonitorMessage, raw: proto.IWebMessageInfo): Promise<void> {
    const info = msg.media!
    const { media } = this.opts
    await this.ready

    // Already on disk (restart, redelivery): reuse.
    const prior = await this.lookup(info.mediaId)
    if (prior?.mediaStatus === 'ready') {
      const path = this.filePath(prior)
      if (path && (await exists(path))) {
        applyRecord(info, prior, media, path)
        await this.maybeInline(info, path)
        return
      }
    }

    const ext = safeExt(info.filename)
    const fileName = `${info.mediaId}.${ext}`
    const finalPath = join(media.dir, fileName)
    const tmpPath = join(media.dir, `.${info.mediaId}.${process.pid}.part`)
    const started = Date.now()
    const hash = createHash('sha256')
    let bytes = 0
    let timer: NodeJS.Timeout | null = null
    let stream: Transform | null = null

    try {
      stream = await this.opts.download(raw)
      this.inflight.add(stream)
      if (media.downloadTimeoutSec > 0) {
        timer = setTimeout(
          () => stream?.destroy(new Error(`download timed out after ${media.downloadTimeoutSec}s`)),
          media.downloadTimeoutSec * 1000
        )
      }
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length
          hash.update(chunk)
          if (media.maxFileBytes > 0 && bytes > media.maxFileBytes) {
            cb(new Error(`exceeded media.maxFileBytes ${media.maxFileBytes} while downloading`))
            return
          }
          cb(null, chunk)
        },
      })
      await pipeline(stream, counter, createWriteStream(tmpPath, { mode: 0o600 }))
      await rename(tmpPath, finalPath)

      const actualSha = hash.digest('hex')
      const rec: MediaRecord = {
        mediaId: info.mediaId,
        mediaType: info.mediaType,
        filename: info.filename,
        mime: info.mime,
        size: bytes,
        sha256: actualSha,
        declaredSha256: info.sha256 && info.sha256 !== actualSha ? info.sha256 : undefined,
        pageCount: info.pageCount,
        width: info.width,
        height: info.height,
        durationSec: info.durationSec,
        chatId: msg.chatId,
        chatName: msg.chatName,
        messageId: msg.id,
        sender: msg.sender,
        senderName: msg.senderName,
        fromMe: msg.fromMe,
        timestamp: msg.timestamp,
        storedAt: Date.now(),
        expiresAt: media.retentionHours > 0 ? Math.round(Date.now() + media.retentionHours * 3600_000) : undefined,
        file: fileName,
        mediaStatus: 'ready',
      }
      await writeFile(this.sidecarPath(info.mediaId), JSON.stringify(rec), { mode: 0o600 })
      applyRecord(info, rec, media, finalPath)
      await this.maybeInline(info, finalPath)
      this.opts.onInfo?.(
        `media stored ${info.mediaType} "${info.filename}" ${bytes} bytes in ${Date.now() - started}ms id=${info.mediaId.slice(0, 12)}` +
          (rec.declaredSha256 ? ' (sha256 differs from declared)' : '')
      )
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined)
      const message = formatError(err)
      info.mediaStatus = 'failed'
      info.mediaError = message
      delete info.localPath
      const rec: MediaRecord = {
        mediaId: info.mediaId,
        mediaType: info.mediaType,
        filename: info.filename,
        mime: info.mime,
        size: info.size,
        sha256: info.sha256,
        chatId: msg.chatId,
        chatName: msg.chatName,
        messageId: msg.id,
        sender: msg.sender,
        senderName: msg.senderName,
        fromMe: msg.fromMe,
        timestamp: msg.timestamp,
        storedAt: Date.now(),
        mediaStatus: 'failed',
        mediaError: message,
      }
      await writeFile(this.sidecarPath(info.mediaId), JSON.stringify(rec), { mode: 0o600 }).catch(() => undefined)
      this.opts.onWarning?.(`media download failed ${info.mediaType} "${info.filename}" id=${info.mediaId.slice(0, 12)}: ${message}`)
    } finally {
      if (timer) clearTimeout(timer)
      if (stream) this.inflight.delete(stream)
    }
  }

  private async maybeInline(info: MediaInfo, path: string): Promise<void> {
    const cap = this.opts.media.inlineMaxBytes
    if (cap <= 0 || info.size === undefined || info.size > cap) return
    try {
      info.inlineData = (await readFile(path)).toString('base64')
    } catch {
      // not fatal; the URL still works
    }
  }
}

function applyRecord(info: MediaInfo, rec: MediaRecord, media: ResolvedMedia, path: string | null): void {
  info.mediaStatus = rec.mediaStatus
  info.filename = rec.filename
  if (rec.mime) info.mime = rec.mime
  if (rec.size !== undefined) info.size = rec.size
  if (rec.sha256) info.sha256 = rec.sha256
  info.mediaUrl = `${media.baseUrl}/media/${rec.mediaId}`
  if (rec.expiresAt !== undefined) info.expiresAt = rec.expiresAt
  if (rec.mediaStatus === 'ready' && path) info.localPath = path
  else delete info.localPath
  if (rec.mediaError) info.mediaError = rec.mediaError
  else delete info.mediaError
}

function safeExt(filename: string): string {
  const idx = filename.lastIndexOf('.')
  const ext = idx >= 0 ? filename.slice(idx + 1) : ''
  return /^[A-Za-z0-9]{1,8}$/.test(ext) ? ext.toLowerCase() : 'bin'
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
