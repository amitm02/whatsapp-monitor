import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { open, stat } from 'fs/promises'
import { dirname, join } from 'path'

/**
 * Pull side of the notification log for the MCP connector.
 *
 * A cursor is a byte offset into the JSONL log, always on a line boundary.
 * The saved cursor lives in a file of its own and only ever moves forward;
 * nothing behind it is ever served, so the log's history before the cursor
 * was created stays private to this machine.
 */

const NEWLINE = 0x0a
/** How much of the log one call may read. Far above what the caps below can return. */
const READ_WINDOW_BYTES = 4 * 1024 * 1024
export const DEFAULT_BATCH_LIMIT = 20
export const MAX_BATCH_LIMIT = 50
/** Budget for the batches' JSON in one result (Claude's tool-result limit is about 150,000 characters). */
export const MAX_RESULT_CHARS = 90_000

/** Fixed, text-free reasons. These go to the caller and the access log; never put log content in them. */
export type BatchErrorCode =
  | 'bad-cursor'
  | 'cursor-behind-saved'
  | 'cursor-past-end'
  | 'cursor-not-on-line-boundary'
  | 'log-smaller-than-cursor'
  | 'log-line-too-large'
  | 'log-unreadable'
  | 'cursor-file-unwritable'

export class BatchError extends Error {
  constructor(readonly code: BatchErrorCode) {
    super(code)
  }
}

export const BATCH_ERROR_TEXT: Record<BatchErrorCode, string> = {
  'bad-cursor': 'The cursor is not a valid value. Use a nextCursor returned by get_new_batches.',
  'cursor-behind-saved': 'That cursor is behind the saved one. Nothing before the saved cursor is served.',
  'cursor-past-end': 'That cursor is past the end of the log.',
  'cursor-not-on-line-boundary': 'That cursor is not a position returned by get_new_batches.',
  'log-smaller-than-cursor': 'The message log is smaller than the saved cursor (it was replaced or trimmed). The owner must reset the cursor file on the Mac.',
  'log-line-too-large': 'A log entry is too large to serve.',
  'log-unreadable': 'The message log could not be read.',
  'cursor-file-unwritable': 'The cursor could not be saved.',
}

/** The saved cursor. One process owns the file; writes are atomic and mode 0600. */
export class CursorStore {
  private offset: number

  private constructor(
    readonly file: string,
    offset: number,
  ) {
    this.offset = offset
  }

  /**
   * Load the cursor, or create it at the END of the current log when the file
   * does not exist yet (so only batches logged from now on are served). A
   * cursor file that exists but cannot be understood is an error: guessing
   * would either replay history or skip messages.
   */
  static open(file: string, logFile: string): { store: CursorStore; created: boolean } {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { offset?: unknown }
      if (!isOffset(parsed?.offset)) throw new Error('no valid "offset" in it')
      return { store: new CursorStore(file, parsed.offset), created: false }
    }
    let size = 0
    try {
      size = statSync(logFile).size
    } catch {
      size = 0
    }
    const store = new CursorStore(file, size)
    store.persist()
    return { store, created: true }
  }

  get current(): number {
    return this.offset
  }

  /** Move forward to `offset`. A value at or behind the saved one changes nothing. */
  advance(offset: number): boolean {
    if (offset <= this.offset) return false
    const previous = this.offset
    this.offset = offset
    try {
      this.persist()
    } catch {
      this.offset = previous
      throw new BatchError('cursor-file-unwritable')
    }
    return true
  }

  private persist(): void {
    const tmp = join(dirname(this.file), `.mcp-cursor.${process.pid}.tmp`)
    writeFileSync(tmp, `${JSON.stringify({ offset: this.offset, updatedAt: new Date().toISOString() })}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.file)
  }
}

function isOffset(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

/** Cursors travel as decimal strings; a number is accepted too. */
export function parseCursor(v: unknown): number {
  if (isOffset(v)) return v
  if (typeof v === 'string' && /^\d{1,15}$/.test(v)) return Number.parseInt(v, 10)
  throw new BatchError('bad-cursor')
}

/** `offset` must be inside the log and at the start of a line. Returns the log size. */
async function checkPosition(logFile: string, offset: number): Promise<number> {
  let size = 0
  try {
    size = (await stat(logFile)).size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw new BatchError('log-unreadable')
  }
  if (offset > size) throw new BatchError('cursor-past-end')
  if (offset > 0) {
    let fh
    try {
      fh = await open(logFile, 'r')
      const b = Buffer.alloc(1)
      await fh.read(b, 0, 1, offset - 1)
      if (b[0] !== NEWLINE) throw new BatchError('cursor-not-on-line-boundary')
    } catch (err) {
      if (err instanceof BatchError) throw err
      throw new BatchError('log-unreadable')
    } finally {
      await fh?.close()
    }
  }
  return size
}

export interface NewBatches {
  batches: unknown[]
  count: number
  hasMore: boolean
  /** Position after the last batch returned; pass it to commit_cursor once the batches are handled. */
  nextCursor: string
  /** Log lines that were not valid JSON and were passed over. */
  skippedLines: number
}

/**
 * Batches after `from` (default: the saved cursor), oldest first, up to
 * `limit` batches and `maxChars` of JSON. Does not move the saved cursor.
 */
export async function readNewBatches(
  logFile: string,
  store: CursorStore,
  opts: { from?: number; limit?: number; maxChars?: number } = {},
): Promise<NewBatches> {
  const saved = store.current
  const from = opts.from ?? saved
  if (from < saved) throw new BatchError('cursor-behind-saved')
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_BATCH_LIMIT)), MAX_BATCH_LIMIT)
  const maxChars = opts.maxChars ?? MAX_RESULT_CHARS

  let size: number
  try {
    size = await checkPosition(logFile, from)
  } catch (err) {
    // The saved cursor itself no longer fits the log: say that, not "your cursor is wrong".
    if (err instanceof BatchError && err.code === 'cursor-past-end' && from === saved) {
      throw new BatchError('log-smaller-than-cursor')
    }
    throw err
  }

  const batches: unknown[] = []
  let next = from
  let chars = 0
  let skippedLines = 0
  let hasMore = false

  if (size > from) {
    const len = Math.min(size - from, READ_WINDOW_BYTES)
    const buf = Buffer.allocUnsafe(len)
    let got = 0
    let fh
    try {
      fh = await open(logFile, 'r')
      got = (await fh.read(buf, 0, len, from)).bytesRead
    } catch {
      throw new BatchError('log-unreadable')
    } finally {
      await fh?.close()
    }

    let pos = 0
    for (;;) {
      // Split on the newline BYTE: text is multibyte, and a last line without
      // a newline is still being written by the monitor.
      const nl = buf.indexOf(NEWLINE, pos)
      if (nl === -1 || nl >= got) break
      if (batches.length >= limit) {
        hasMore = true
        break
      }
      const line = buf.toString('utf-8', pos, nl)
      const lineEnd = from + nl + 1
      if (line.trim() === '') {
        pos = nl + 1
        next = lineEnd
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        // Deliberately no error detail: JSON errors quote the input, which is message text.
        skippedLines++
        pos = nl + 1
        next = lineEnd
        continue
      }
      let batch = sanitizeBatch(parsed)
      let json = JSON.stringify(batch)
      if (chars + json.length > maxChars) {
        if (batches.length > 0) {
          hasMore = true
          break
        }
        // One batch alone is over the budget: shorten it rather than block the cursor forever.
        batch = shrinkBatch(batch, maxChars)
        json = JSON.stringify(batch)
      }
      batches.push(batch)
      chars += json.length
      pos = nl + 1
      next = lineEnd
    }
    if (!hasMore && from + got < size && next < size) {
      if (next === from && batches.length === 0 && skippedLines === 0) throw new BatchError('log-line-too-large')
      hasMore = true
    }
  }

  return { batches, count: batches.length, hasMore, nextCursor: String(next), skippedLines }
}

/** Save `cursor` as the position the caller has finished reading. Never moves backwards. */
export async function commitCursor(
  logFile: string,
  store: CursorStore,
  cursor: unknown,
): Promise<{ cursor: string; moved: boolean }> {
  const offset = parseCursor(cursor)
  if (offset <= store.current) return { cursor: String(store.current), moved: false }
  await checkPosition(logFile, offset)
  const moved = store.advance(offset)
  return { cursor: String(store.current), moved }
}

// ---- what leaves the machine ------------------------------------------------
// Whitelists, not blacklists: a field added to the log later is not served
// until it is added here. No file paths, no local URLs, no attachment bytes,
// no raw protocol messages.

const BATCH_FIELDS = [
  'deliveryId',
  'chatId',
  'chatName',
  'isGroup',
  'firstTimestamp',
  'lastTimestamp',
  'messageCount',
  'ownMessageCount',
  'senderCount',
  'mediaCount',
] as const
const MESSAGE_FIELDS = ['id', 'timestamp', 'sender', 'senderName', 'fromMe', 'type', 'text', 'isMentioned', 'isReplyToMe'] as const
const QUOTED_FIELDS = ['id', 'sender', 'text'] as const
const MEDIA_FIELDS = ['mediaId', 'mediaType', 'mediaStatus', 'filename', 'mime', 'size', 'pageCount', 'width', 'height', 'durationSec'] as const

type Obj = Record<string, unknown>

function pick(src: unknown, fields: readonly string[]): Obj {
  const out: Obj = {}
  if (!src || typeof src !== 'object') return out
  for (const f of fields) {
    const v = (src as Obj)[f]
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[f] = v
  }
  return out
}

function sanitizeBatch(raw: unknown): Obj {
  const out = pick(raw, BATCH_FIELDS)
  const messages = (raw as Obj | null)?.messages
  out.messages = Array.isArray(messages)
    ? messages.map((m) => {
        const msg = pick(m, MESSAGE_FIELDS)
        const q = (m as Obj | null)?.quotedMessage
        if (q && typeof q === 'object') msg.quotedMessage = pick(q, QUOTED_FIELDS)
        const media = (m as Obj | null)?.media
        if (media && typeof media === 'object') msg.media = pick(media, MEDIA_FIELDS)
        return msg
      })
    : []
  return out
}

/** Shorten texts step by step, then drop the oldest messages, until the batch fits. */
function shrinkBatch(batch: Obj, maxChars: number): Obj {
  const out: Obj = { ...batch, truncated: true }
  let messages = (batch.messages as Obj[]).map((m) => ({ ...m }))
  for (const cap of [4000, 1500, 500, 150, 50]) {
    messages = messages.map((m) => {
      const next = { ...m }
      if (typeof next.text === 'string' && next.text.length > cap) {
        next.text = `${next.text.slice(0, cap)}…`
        next.textTruncated = true
      }
      const q = next.quotedMessage as Obj | undefined
      if (q && typeof q.text === 'string' && q.text.length > cap) next.quotedMessage = { ...q, text: `${q.text.slice(0, cap)}…` }
      return next
    })
    out.messages = messages
    if (JSON.stringify(out).length <= maxChars) return out
  }
  let dropped = 0
  while (messages.length > 1 && JSON.stringify(out).length > maxChars) {
    messages = messages.slice(1)
    dropped++
    out.messages = messages
    out.droppedMessageCount = dropped
  }
  return out
}
