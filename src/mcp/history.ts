import { open } from 'fs/promises'
import { BatchError, MAX_RESULT_CHARS, sanitizeBatch } from './batches.js'

/**
 * Look-back tools for the MCP connector: read messages that are already in
 * the notification log, whether or not `get_new_batches` has passed them.
 *
 * Nothing here knows about the saved cursor: these functions never read,
 * check or move it, so a look-back can neither replay batches into the
 * hourly pull nor be blocked by a cursor problem.
 *
 * Every call reads the whole log file once (complete lines only), in file
 * order. The log grows by a few MB a month, so this stays cheap for years; if
 * that ever changes, this is the place for an index.
 *
 * What leaves the machine goes through the same whitelist as
 * `get_new_batches` (`sanitizeBatch`).
 */

const NEWLINE = 0x0a
const CHUNK_BYTES = 1024 * 1024
/** A longer log line is passed over and counted, as in get_new_batches. */
const MAX_LINE_BYTES = 32 * 1024 * 1024
export const DEFAULT_MESSAGE_LIMIT = 50
export const MAX_MESSAGE_LIMIT = 200
export const DEFAULT_CHAT_LIMIT = 100
export const MAX_CHAT_LIMIT = 300
const MAX_QUERY_CHARS = 200
const MAX_QUERY_TERMS = 10

type Obj = Record<string, unknown>

/** Position of one message in the log: the byte offset of its line, and its index in that batch. */
export interface Position {
  line: number
  index: number
}

export interface HistoryFilter {
  /** Words that must all appear in the message (text, quoted text, attachment file name, sender name or chat name). */
  query?: string
  /** Part of the chat's name, or its full id. */
  chat?: string
  /** Part of the sender's name, or the sender's full id. */
  sender?: string
  /** Message time bounds, ms since the epoch, both inclusive. */
  since?: number
  until?: number
  limit?: number
  /** Only messages before this position (a `nextBefore` from an earlier call). */
  before?: Position
  maxChars?: number
}

export interface HistoryResult {
  /** Same shape as get_new_batches, holding only the messages that matched. Oldest first. */
  batches: Obj[]
  messageCount: number
  /** Older matching messages exist: call again with `before` set to `nextBefore`. */
  hasMore: boolean
  nextBefore: string | null
  skippedLines: number
}

export interface ChatSummary {
  chatId: string
  chatName: string | null
  isGroup: boolean | null
  messageCount: number
  firstMessageAt: string | null
  lastMessageAt: string | null
}

export interface ChatList {
  chats: ChatSummary[]
  count: number
  hasMore: boolean
  skippedLines: number
}

/**
 * `since` / `until` as given by the caller. A time must carry its offset
 * (the server's own time zone means nothing to the owner); a bare date is a
 * UTC day: its first millisecond for `since`, its last for `until`.
 */
export function parseTime(v: unknown, edge: 'since' | 'until'): number {
  if (typeof v !== 'string') throw new BatchError('bad-time')
  const s = v.trim()
  let ms: number
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    ms = Date.parse(`${s}T00:00:00.000Z`)
    if (edge === 'until') ms += 24 * 60 * 60 * 1000 - 1
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) {
    ms = Date.parse(s)
  } else {
    throw new BatchError('bad-time')
  }
  if (!Number.isFinite(ms)) throw new BatchError('bad-time')
  return ms
}

export function parseBefore(v: unknown): Position {
  const m = typeof v === 'string' ? /^(\d{1,15}):(\d{1,6})$/.exec(v) : null
  if (!m) throw new BatchError('bad-page')
  return { line: Number.parseInt(m[1], 10), index: Number.parseInt(m[2], 10) }
}

/**
 * For comparing names and text: case-insensitive, compatibility forms
 * folded, Hebrew vowel points and invisible direction marks removed (WhatsApp
 * names and forwarded text are full of the latter).
 */
function norm(v: unknown): string {
  if (typeof v !== 'string') return ''
  return v
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[֑-ׇ​-‏‪-‮⁦-⁩]/g, '')
}

function queryTerms(query: unknown): string[] {
  if (typeof query !== 'string' || query.length > MAX_QUERY_CHARS) throw new BatchError('bad-query')
  const terms = norm(query).split(/\s+/).filter(Boolean)
  if (terms.length === 0 || terms.length > MAX_QUERY_TERMS) throw new BatchError('bad-query')
  return terms
}

/**
 * Call `onBatch` for every complete, parseable line of the log, in order,
 * with the line's byte offset. Return false from it to stop early. Returns
 * how many lines were passed over (not JSON, or too long). No log file = no
 * lines.
 */
async function scanLog(logFile: string, onBatch: (raw: Obj, offset: number) => boolean | void): Promise<number> {
  let fh
  try {
    fh = await open(logFile, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw new BatchError('log-unreadable')
  }
  let skipped = 0
  const handle = (line: string, offset: number): boolean => {
    if (line.trim() === '') return true
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      // No error detail: JSON errors quote the input, which is message text.
      skipped++
      return true
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      skipped++
      return true
    }
    return onBatch(parsed as Obj, offset) !== false
  }
  try {
    // The size now is the end of this scan: what the monitor appends meanwhile waits for the next call.
    const size = (await fh.stat()).size
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    let carry: Buffer[] = []
    let carryLen = 0
    let tooLong = false
    let lineStart = 0
    let pos = 0
    while (pos < size) {
      const { bytesRead } = await fh.read(chunk, 0, Math.min(CHUNK_BYTES, size - pos), pos)
      if (bytesRead === 0) break
      const buf = chunk.subarray(0, bytesRead)
      let from = 0
      for (;;) {
        // Split on the newline BYTE: text is multibyte.
        const nl = buf.indexOf(NEWLINE, from)
        if (nl === -1) break
        if (tooLong) {
          skipped++
          tooLong = false
        } else {
          const piece = buf.subarray(from, nl)
          const line = carryLen > 0 ? Buffer.concat([...carry, piece]).toString('utf-8') : piece.toString('utf-8')
          if (!handle(line, lineStart)) return skipped
        }
        carry = []
        carryLen = 0
        from = nl + 1
        lineStart = pos + nl + 1
      }
      if (from < bytesRead && !tooLong) {
        carry.push(Buffer.from(buf.subarray(from)))
        carryLen += bytesRead - from
        if (carryLen > MAX_LINE_BYTES) {
          carry = []
          carryLen = 0
          tooLong = true
        }
      }
      pos += bytesRead
    }
    // Whatever is left has no newline yet: the monitor is still writing it.
    return skipped
  } catch (err) {
    if (err instanceof BatchError) throw err
    throw new BatchError('log-unreadable')
  } finally {
    await fh.close()
  }
}

function checkRange(f: { since?: number; until?: number }): void {
  if (f.since !== undefined && f.until !== undefined && f.since > f.until) throw new BatchError('bad-range')
}

/**
 * One-to-one chats are logged without a `chatName`: the only name the log has
 * for them is the other person's `senderName` on the messages that person
 * wrote. This collects it per chat (the latest one wins), so "the chat with
 * Dana" can be found by name, including the batches that hold only the
 * owner's own messages.
 */
async function contactNames(logFile: string): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  await scanLog(logFile, (raw) => {
    if (typeof raw.chatId !== 'string' || raw.isGroup === true) return
    if (typeof raw.chatName === 'string' && raw.chatName !== '') return
    for (const m of Array.isArray(raw.messages) ? (raw.messages as (Obj | null)[]) : []) {
      if (m && typeof m === 'object' && m.fromMe !== true && typeof m.senderName === 'string' && m.senderName !== '') {
        names.set(raw.chatId, m.senderName)
      }
    }
  })
  return names
}

/** The chat's own name, or for a one-to-one chat without one, the other person's name. */
function chatNameOf(raw: Obj, names: Map<string, string>): string | null {
  if (typeof raw.chatName === 'string' && raw.chatName !== '') return raw.chatName
  return (typeof raw.chatId === 'string' ? names.get(raw.chatId) : undefined) ?? null
}

function chatMatches(raw: Obj, wanted: string, names: Map<string, string>): boolean {
  if (norm(chatNameOf(raw, names)).includes(wanted)) return true
  if (norm(raw.chatId) === wanted) return true
  // The other address form of the same chat (phone JID vs @lid) is on the messages.
  const first = Array.isArray(raw.messages) ? (raw.messages[0] as Obj | null) : null
  return !!first && typeof first === 'object' && norm(first.chatIdAlt) === wanted
}

interface Kept {
  pos: Position
  /** Batch fields of the line this message came from. */
  meta: Obj
  msg: Obj
}

const META_FIELDS = ['deliveryId', 'chatId', 'chatName', 'isGroup'] as const
const TEXT_CAPS = [20_000, 4000, 1500, 500, 150]

/**
 * The newest messages that pass the filter (at most `limit`, and at most
 * `maxChars` of JSON), oldest first. Reads the log; changes nothing.
 */
export async function readHistory(logFile: string, filter: HistoryFilter = {}): Promise<HistoryResult> {
  checkRange(filter)
  const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? DEFAULT_MESSAGE_LIMIT)), MAX_MESSAGE_LIMIT)
  const maxChars = filter.maxChars ?? MAX_RESULT_CHARS
  const terms = filter.query === undefined ? [] : queryTerms(filter.query)
  const chat = norm(filter.chat).trim()
  const sender = norm(filter.sender).trim()
  const { since, until, before } = filter
  const names = await contactNames(logFile)

  // A window over the matches: only the newest `limit` are kept while scanning.
  let kept: Kept[] = []
  let hasMore = false

  const skippedLines = await scanLog(logFile, (raw, offset) => {
    if (before && offset > before.line) return false
    if (chat && !chatMatches(raw, chat, names)) return
    const chatName = chatNameOf(raw, names)
    const rawMessages = Array.isArray(raw.messages) ? (raw.messages as unknown[]) : []
    let clean: Obj | null = null
    for (let i = 0; i < rawMessages.length; i++) {
      if (before && offset === before.line && i >= before.index) break
      const m = rawMessages[i] as Obj | null
      if (!m || typeof m !== 'object') continue
      const ts = m.timestamp
      if (since !== undefined || until !== undefined) {
        if (typeof ts !== 'number') continue
        if (since !== undefined && ts < since) continue
        if (until !== undefined && ts > until) continue
      }
      if (sender && !(norm(m.senderName).includes(sender) || norm(m.sender) === sender || norm(m.senderAlt) === sender)) continue
      if (terms.length > 0) {
        const hay = norm(
          [m.text, (m.quotedMessage as Obj | undefined)?.text, (m.media as Obj | undefined)?.filename, m.senderName, chatName]
            .filter((x) => typeof x === 'string')
            .join('\n'),
        )
        if (!terms.every((t) => hay.includes(t))) continue
      }
      // Only what get_new_batches would serve, built once per line that has a match.
      clean ??= sanitizeBatch(raw)
      const msg = { ...((clean.messages as Obj[])[i] ?? {}) }
      if (typeof ts === 'number' && Number.isFinite(ts)) msg.time = isoOrNull(ts)
      const meta: Obj = {}
      for (const f of META_FIELDS) if (f in clean) meta[f] = clean[f]
      if (chatName !== null) meta.chatName = chatName
      kept.push({ pos: { line: offset, index: i }, meta, msg })
      if (kept.length > limit) {
        kept.shift()
        hasMore = true
      }
    }
  })

  // Size budget, counted from the newest message backwards.
  let chars = 0
  let firstKept = kept.length
  for (let i = kept.length - 1; i >= 0; i--) {
    const startsBatch = i === kept.length - 1 || kept[i + 1].pos.line !== kept[i].pos.line
    let cost = JSON.stringify(kept[i].msg).length + 1 + (startsBatch ? JSON.stringify(kept[i].meta).length + 120 : 0)
    if (chars + cost > maxChars && i === kept.length - 1) {
      // The newest message alone is over the budget: shorten it rather than return nothing.
      for (const cap of TEXT_CAPS) {
        kept[i].msg = shortenMessage(kept[i].msg, cap)
        cost = JSON.stringify(kept[i].msg).length + 1 + JSON.stringify(kept[i].meta).length + 120
        if (cost <= maxChars) break
      }
    } else if (chars + cost > maxChars) {
      break
    }
    chars += cost
    firstKept = i
  }
  if (firstKept > 0) {
    kept = kept.slice(firstKept)
    hasMore = true
  }

  const batches: Obj[] = []
  let currentLine = -1
  for (const k of kept) {
    if (k.pos.line !== currentLine) {
      batches.push({ ...k.meta, messages: [] })
      currentLine = k.pos.line
    }
    ;(batches[batches.length - 1].messages as Obj[]).push(k.msg)
  }
  for (const b of batches) {
    const msgs = b.messages as Obj[]
    const times = msgs.map((m) => m.timestamp).filter((t): t is number => typeof t === 'number')
    if (times.length > 0) {
      b.firstTimestamp = Math.min(...times)
      b.lastTimestamp = Math.max(...times)
    }
    b.messageCount = msgs.length
  }

  return {
    batches,
    messageCount: kept.length,
    hasMore,
    nextBefore: hasMore && kept.length > 0 ? `${kept[0].pos.line}:${kept[0].pos.index}` : null,
    skippedLines,
  }
}

function shortenMessage(msg: Obj, cap: number): Obj {
  const out = { ...msg }
  if (typeof out.text === 'string' && out.text.length > cap) {
    out.text = `${out.text.slice(0, cap)}…`
    out.textTruncated = true
  }
  const q = out.quotedMessage as Obj | undefined
  if (q && typeof q.text === 'string' && q.text.length > cap) out.quotedMessage = { ...q, text: `${q.text.slice(0, cap)}…` }
  return out
}

function isoOrNull(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null
  return new Date(ms).toISOString()
}

/**
 * The chats that have messages in the log (optionally: in a time range, or
 * whose name contains `query`), most recently active first. Names, ids,
 * counts and times only; no message text.
 */
export async function listChats(
  logFile: string,
  filter: { query?: string; since?: number; until?: number; limit?: number } = {},
): Promise<ChatList> {
  checkRange(filter)
  const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? DEFAULT_CHAT_LIMIT)), MAX_CHAT_LIMIT)
  const wanted = norm(filter.query).trim()
  const { since, until } = filter
  const names = await contactNames(logFile)
  const chats = new Map<string, { chatName: string | null; isGroup: boolean | null; count: number; first: number | null; last: number | null }>()

  const skippedLines = await scanLog(logFile, (raw) => {
    if (typeof raw.chatId !== 'string') return
    if (wanted && !chatMatches(raw, wanted, names)) return
    const messages = Array.isArray(raw.messages) ? (raw.messages as unknown[]) : []
    for (const m of messages) {
      const ts = (m as Obj | null)?.timestamp
      if (since !== undefined || until !== undefined) {
        if (typeof ts !== 'number') continue
        if (since !== undefined && ts < since) continue
        if (until !== undefined && ts > until) continue
      }
      let c = chats.get(raw.chatId)
      if (!c) {
        c = { chatName: null, isGroup: null, count: 0, first: null, last: null }
        chats.set(raw.chatId, c)
      }
      c.count++
      // The log is in time order, so the latest line's name wins (groups get renamed).
      c.chatName = chatNameOf(raw, names) ?? c.chatName
      if (typeof raw.isGroup === 'boolean') c.isGroup = raw.isGroup
      if (typeof ts === 'number' && Number.isFinite(ts)) {
        if (c.first === null || ts < c.first) c.first = ts
        if (c.last === null || ts > c.last) c.last = ts
      }
    }
  })

  const all = [...chats.entries()]
    .sort((a, b) => (b[1].last ?? 0) - (a[1].last ?? 0))
    .map(([chatId, c]) => ({
      chatId,
      chatName: c.chatName,
      isGroup: c.isGroup,
      messageCount: c.count,
      firstMessageAt: isoOrNull(c.first),
      lastMessageAt: isoOrNull(c.last),
    }))
  return { chats: all.slice(0, limit), count: Math.min(all.length, limit), hasMore: all.length > limit, skippedLines }
}
