import { open, readdir, readFile, stat } from 'fs/promises'
import { join } from 'path'
import { readLiveRuntimeState, type RuntimeState } from '../runtime-state.js'

/**
 * What `get_status` returns. Deliberately counts and times only: no chat
 * names, ids, file names, paths or message text ever leave through here.
 */
export interface McpStatus {
  now: string
  server: { version: string; startedAt: string }
  monitor: MonitorHealth & { startedAt: string | null }
  log: {
    exists: boolean
    sizeBytes: number
    batchCount: number
    lastEntryAt: string | null
    modifiedAt: string | null
  }
  attachments: { readyFiles: number; readyBytes: number }
}

/**
 * Is the monitor able to deliver new messages right now? Sent with every
 * `get_new_batches` result too, so "no new batches" can be told apart from
 * "the monitor is down". Fixed codes, counts and times only.
 */
export interface MonitorHealth {
  /** False when `problem` is set: new messages may be missing. */
  ok: boolean
  problem: MonitorProblem | null
  running: boolean
  connectionState: string | null
  lastActivityAt: string | null
  /** Batches the monitor failed to write to its log since it started (they are lost to this connector). */
  failedLogWrites: number
  lastFailedLogWriteAt: string | null
}

export type MonitorProblem =
  /** No live `run` process. */
  | 'not-running'
  /** The process exists but has not reported for a long time (hung). */
  | 'not-reporting'
  /** WhatsApp logged the linked device out: the owner must link again. */
  | 'logged-out'
  /** Another device took over the WhatsApp session. */
  | 'session-conflict'
  /** Not connected to WhatsApp at this moment (may be a short reconnect). */
  | 'not-connected'
  /** The latest attempt to write a batch to the log failed. */
  | 'log-write-failing'

/** `run` rewrites its state at least every 5 minutes (heartbeat). */
const STATE_STALE_MS = 15 * 60_000

export function monitorHealth(live: RuntimeState | null, now = Date.now()): MonitorHealth {
  const failedLogWrites = live?.log?.failedAppends ?? 0
  const lastFailed = live?.log?.lastFailedAt ?? null
  const lastOk = live?.log?.lastOkAt ?? null
  let problem: MonitorProblem | null = null
  if (!live) problem = 'not-running'
  else if (typeof live.updatedAt !== 'number' || now - live.updatedAt > STATE_STALE_MS) problem = 'not-reporting'
  else if (live.connectionState === 'logged_out') problem = 'logged-out'
  else if (live.connectionState === 'conflict') problem = 'session-conflict'
  else if (live.connectionState !== 'connected') problem = 'not-connected'
  else if (lastFailed !== null && lastFailed >= (lastOk ?? 0)) problem = 'log-write-failing'
  return {
    ok: problem === null,
    problem,
    running: live !== null,
    connectionState: live?.connectionState ?? null,
    lastActivityAt: iso(live?.lastActivityAt),
    failedLogWrites,
    lastFailedLogWriteAt: iso(lastFailed),
  }
}

export function readMonitorHealth(runtimeStatePath: string): MonitorHealth {
  return monitorHealth(readLiveRuntimeState(runtimeStatePath))
}

export interface StatusSources {
  version: string
  serverStartedAt: number
  runtimeStatePath: string
  logFile: string
  mediaDir: string
}

const TAIL_BYTES = 512 * 1024
const NEWLINE = 0x0a

interface LogCache {
  size: number
  mtimeMs: number
  batchCount: number
  lastEntryAt: number | null
}

let logCache: LogCache | null = null
let mediaCache: { at: number; readyFiles: number; readyBytes: number } | null = null
const MEDIA_CACHE_MS = 60_000

export async function collectStatus(src: StatusSources): Promise<McpStatus> {
  const live = readLiveRuntimeState(src.runtimeStatePath)
  const log = await readLogStats(src.logFile)
  const media = await readMediaStats(src.mediaDir)
  return {
    now: new Date().toISOString(),
    server: { version: src.version, startedAt: new Date(src.serverStartedAt).toISOString() },
    monitor: { ...monitorHealth(live), startedAt: iso(live?.startedAt) },
    log,
    attachments: media,
  }
}

function iso(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  return new Date(ms).toISOString()
}

async function readLogStats(logFile: string): Promise<McpStatus['log']> {
  let st
  try {
    st = await stat(logFile)
  } catch {
    return { exists: false, sizeBytes: 0, batchCount: 0, lastEntryAt: null, modifiedAt: null }
  }
  if (!logCache || logCache.size !== st.size || logCache.mtimeMs !== st.mtimeMs) {
    logCache = {
      size: st.size,
      mtimeMs: st.mtimeMs,
      batchCount: await countLines(logFile),
      lastEntryAt: await lastEntryTimestamp(logFile, st.size),
    }
  }
  return {
    exists: true,
    sizeBytes: st.size,
    batchCount: logCache.batchCount,
    lastEntryAt: iso(logCache.lastEntryAt),
    modifiedAt: new Date(st.mtimeMs).toISOString(),
  }
}

async function countLines(file: string): Promise<number> {
  const fh = await open(file, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let lines = 0
    let lastByte = NEWLINE
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      for (let i = 0; i < bytesRead; i++) if (buf[i] === NEWLINE) lines++
      lastByte = buf[bytesRead - 1]
    }
    // A final line without a trailing newline still counts.
    return lastByte === NEWLINE ? lines : lines + 1
  } finally {
    await fh.close()
  }
}

/** `lastTimestamp` of the last complete JSON line; only that one number is extracted. */
async function lastEntryTimestamp(file: string, size: number): Promise<number | null> {
  if (size === 0) return null
  const fh = await open(file, 'r')
  try {
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.allocUnsafe(len)
    await fh.read(buf, 0, len, size - len)
    const lines = buf.toString('utf-8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const ts = (JSON.parse(line) as { lastTimestamp?: unknown }).lastTimestamp
        if (typeof ts === 'number' && Number.isFinite(ts)) return ts
      } catch {
        // first line of the tail window may be cut mid-way; keep looking backwards
      }
    }
    return null
  } finally {
    await fh.close()
  }
}

async function readMediaStats(mediaDir: string): Promise<McpStatus['attachments']> {
  if (mediaCache && Date.now() - mediaCache.at < MEDIA_CACHE_MS) {
    return { readyFiles: mediaCache.readyFiles, readyBytes: mediaCache.readyBytes }
  }
  let readyFiles = 0
  let readyBytes = 0
  try {
    const names = (await readdir(mediaDir)).filter((n) => n.endsWith('.json'))
    for (const name of names) {
      try {
        const rec = JSON.parse(await readFile(join(mediaDir, name), 'utf-8')) as { mediaStatus?: unknown; size?: unknown }
        if (rec.mediaStatus !== 'ready') continue
        readyFiles++
        if (typeof rec.size === 'number') readyBytes += rec.size
      } catch {
        // unreadable sidecar: skip
      }
    }
  } catch {
    // no media dir: zeros
  }
  mediaCache = { at: Date.now(), readyFiles, readyBytes }
  return { readyFiles, readyBytes }
}
