import { createHash } from 'crypto'
import { chmodSync, closeSync, existsSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'fs'
import { open, stat } from 'fs/promises'
import { dirname, join } from 'path'

/**
 * Pull side of the notification log for the MCP connector.
 *
 * A cursor is a byte offset into the JSONL log, always on a line boundary.
 * The saved cursor lives in a file of its own and only ever moves forward;
 * `get_new_batches` never serves anything behind it. (The look-back tools in
 * history.ts read the whole log file and do not use the cursor at all.)
 *
 * Beside the offset the cursor file keeps an "anchor": a hash of the log bytes
 * just before the offset. If the log is ever replaced or rewritten, the anchor
 * no longer matches and the tools refuse with a fixed error, instead of
 * resuming at a position that means something else in the new file.
 */

const NEWLINE = 0x0a
/** How much of the log one call may read. Far above what the caps below can return. */
const READ_WINDOW_BYTES = 4 * 1024 * 1024
/** A single log line up to this size is still read (alone) and served shortened; a longer one is passed over and counted. */
const MAX_LINE_BYTES = 32 * 1024 * 1024
/** How many bytes before the offset the anchor hash covers. */
const ANCHOR_BYTES = 256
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
  | 'log-replaced'
  | 'log-unreadable'
  | 'cursor-file-unwritable'
  | 'bad-time'
  | 'bad-range'
  | 'bad-page'
  | 'bad-query'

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
  'log-smaller-than-cursor': 'The message log is smaller than the saved cursor (it was replaced or trimmed). Tell the owner: the cursor file on the monitor machine must be reset.',
  'log-replaced': 'The message log is not the one the saved cursor was made for (it was replaced or rewritten). Tell the owner: the cursor file on the monitor machine must be reset.',
  'log-unreadable': 'The message log could not be read.',
  'cursor-file-unwritable': 'The cursor could not be saved.',
  'bad-time': 'since/until must be ISO 8601 with an offset (2026-12-14T09:00:00+02:00, or ...Z) or a bare date (2026-12-14, read as a UTC day).',
  'bad-range': 'since is later than until.',
  'bad-page': 'before is not a nextBefore value returned by an earlier call.',
  'bad-query': 'query must contain at least one word (at most 200 characters).',
}

/** The saved cursor. One process owns the file; writes are atomic and mode 0600. */
export class CursorStore {
  private offset: number
  private anchorHash: string | null

  private constructor(
    readonly file: string,
    offset: number,
    anchor: string | null,
  ) {
    this.offset = offset
    this.anchorHash = anchor
  }

  /**
   * Load the cursor, or create it at the END of the current log when the file
   * does not exist yet (so only batches logged from now on are served). "End"
   * is the start of the last unfinished line, if the monitor is in the middle
   * of writing one. A cursor file that exists but cannot be understood is an
   * error: guessing would either replay history or skip messages.
   *
   * A file written before anchors existed has only an offset; it is used as
   * it is and gets its anchor at the next commit.
   */
  static open(file: string, logFile: string): { store: CursorStore; created: boolean } {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { offset?: unknown; anchor?: unknown }
      if (!isOffset(parsed?.offset)) throw new Error('no valid "offset" in it')
      const anchor = typeof parsed.anchor === 'string' && /^[0-9a-f]{64}$/.test(parsed.anchor) ? parsed.anchor : null
      return { store: new CursorStore(file, parsed.offset, anchor), created: false }
    }
    let offset = 0
    try {
      offset = lastLineBoundary(logFile, statSync(logFile).size)
    } catch {
      offset = 0
    }
    let anchor: string | null = null
    try {
      anchor = anchorAt(logFile, offset)
    } catch {
      anchor = null
    }
    const store = new CursorStore(file, offset, anchor)
    store.persist()
    return { store, created: true }
  }

  get current(): number {
    return this.offset
  }

  /** Hash of the log bytes just before the saved offset; null at offset 0 or for a file from before anchors. */
  get anchor(): string | null {
    return this.anchorHash
  }

  /** Move forward to `offset`. A value at or behind the saved one changes nothing. */
  advance(offset: number, anchor: string | null): boolean {
    if (offset <= this.offset) return false
    const previous = { offset: this.offset, anchor: this.anchorHash }
    this.offset = offset
    this.anchorHash = anchor
    try {
      this.persist()
    } catch {
      this.offset = previous.offset
      this.anchorHash = previous.anchor
      throw new BatchError('cursor-file-unwritable')
    }
    return true
  }

  private persist(): void {
    const tmp = join(dirname(this.file), `.mcp-cursor.${process.pid}.tmp`)
    const body: Record<string, unknown> = { offset: this.offset, updatedAt: new Date().toISOString() }
    if (this.anchorHash) body.anchor = this.anchorHash
    writeFileSync(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.file)
  }
}

/** The byte after the last newline at or before `size`: where the last unfinished line starts (0 if there is no newline). */
function lastLineBoundary(logFile: string, size: number): number {
  if (size === 0) return 0
  const fd = openSync(logFile, 'r')
  try {
    const chunk = Buffer.alloc(64 * 1024)
    let end = size
    while (end > 0) {
      const start = Math.max(0, end - chunk.length)
      const got = readSync(fd, chunk, 0, end - start, start)
      const nl = chunk.subarray(0, got).lastIndexOf(NEWLINE)
      if (nl !== -1) return start + nl + 1
      end = start
    }
    return 0
  } finally {
    closeSync(fd)
  }
}

/** sha256 of the (up to) ANCHOR_BYTES log bytes that end at `offset`; null at offset 0. */
function anchorAt(logFile: string, offset: number): string | null {
  if (offset === 0) return null
  const start = Math.max(0, offset - ANCHOR_BYTES)
  const buf = Buffer.alloc(offset - start)
  const fd = openSync(logFile, 'r')
  try {
    const got = readSync(fd, buf, 0, buf.length, start)
    return createHash('sha256').update(buf.subarray(0, got)).digest('hex')
  } finally {
    closeSync(fd)
  }
}

/**
 * The saved cursor must still describe this log: inside it, at the start of
 * a line, and (when it has an anchor) preceded by the same bytes as when it
 * was saved. Returns the log size.
 */
async function checkSavedCursor(logFile: string, store: CursorStore): Promise<number> {
  let size: number
  try {
    size = await checkPosition(logFile, store.current)
  } catch (err) {
    if (err instanceof BatchError && err.code === 'cursor-past-end') throw new BatchError('log-smaller-than-cursor')
    if (err instanceof BatchError && err.code === 'cursor-not-on-line-boundary') throw new BatchError('log-replaced')
    throw err
  }
  if (store.current > 0 && store.anchor) {
    let now: string | null
    try {
      now = anchorAt(logFile, store.current)
    } catch {
      throw new BatchError('log-unreadable')
    }
    if (now !== store.anchor) throw new BatchError('log-replaced')
  }
  return size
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

  let size = await checkSavedCursor(logFile, store)
  if (from !== saved) size = await checkPosition(logFile, from)

  const batches: unknown[] = []
  let next = from
  let chars = 0
  let skippedLines = 0
  let hasMore = false

  /** Handle one complete log line. 'full' = it does not fit this result any more and was not taken. */
  const take = (line: string): 'blank' | 'invalid' | 'added' | 'full' => {
    if (line.trim() === '') return 'blank'
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // Deliberately no error detail: JSON errors quote the input, which is message text.
      return 'invalid'
    }
    let batch = sanitizeBatch(parsed)
    let json = JSON.stringify(batch)
    if (chars + json.length > maxChars) {
      if (batches.length > 0) return 'full'
      // One batch alone is over the budget: shorten it rather than block the cursor forever.
      batch = shrinkBatch(batch, maxChars)
      json = JSON.stringify(batch)
    }
    batches.push(batch)
    chars += json.length
    return 'added'
  }

  if (size > from) {
    const len = Math.min(size - from, READ_WINDOW_BYTES)
    const buf = Buffer.allocUnsafe(len)
    const got = await readAt(logFile, buf, from)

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
      const outcome = take(buf.toString('utf-8', pos, nl))
      if (outcome === 'full') {
        hasMore = true
        break
      }
      if (outcome === 'invalid') skippedLines++
      pos = nl + 1
      next = from + nl + 1
    }

    if (!hasMore && from + got < size && next < size) {
      if (next === from) {
        // Not one complete line in the whole window: a single line bigger
        // than the window. Never an error (that would block the cursor for
        // good): find where it ends, then serve it alone, or pass over it.
        const end = await findNewline(logFile, from + got, size)
        if (end !== -1) {
          const lineBytes = end - from
          if (lineBytes > MAX_LINE_BYTES) {
            skippedLines++
          } else {
            const whole = Buffer.allocUnsafe(lineBytes)
            const n = await readAt(logFile, whole, from)
            if (take(whole.toString('utf-8', 0, n)) === 'invalid') skippedLines++
          }
          next = end + 1
          hasMore = next < size
        }
        // No newline yet: the monitor is still writing that line. Nothing to serve for now.
      } else {
        hasMore = true
      }
    }
  }

  return { batches, count: batches.length, hasMore, nextCursor: String(next), skippedLines }
}

/** Read into `buf` from `position`; returns the bytes read. */
async function readAt(logFile: string, buf: Buffer, position: number): Promise<number> {
  let fh
  try {
    fh = await open(logFile, 'r')
    let total = 0
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, position + total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    return total
  } catch {
    throw new BatchError('log-unreadable')
  } finally {
    await fh?.close()
  }
}

/** Absolute position of the first newline in [start, size), or -1. */
async function findNewline(logFile: string, start: number, size: number): Promise<number> {
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  let at = start
  while (at < size) {
    const got = await readAt(logFile, chunk.subarray(0, Math.min(chunk.length, size - at)), at)
    if (got === 0) break
    const nl = chunk.subarray(0, got).indexOf(NEWLINE)
    if (nl !== -1) return at + nl
    at += got
  }
  return -1
}

/** Save `cursor` as the position the caller has finished reading. Never moves backwards. */
export async function commitCursor(
  logFile: string,
  store: CursorStore,
  cursor: unknown,
): Promise<{ cursor: string; moved: boolean }> {
  const offset = parseCursor(cursor)
  if (offset <= store.current) return { cursor: String(store.current), moved: false }
  // A position from before the log was replaced must not be saved against the new file.
  await checkSavedCursor(logFile, store)
  await checkPosition(logFile, offset)
  let anchor: string | null
  try {
    anchor = anchorAt(logFile, offset)
  } catch {
    throw new BatchError('log-unreadable')
  }
  const moved = store.advance(offset, anchor)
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

export function sanitizeBatch(raw: unknown): Obj {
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
