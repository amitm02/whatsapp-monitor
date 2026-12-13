import { readFile, writeFile, mkdir, chmod } from 'fs/promises'
import { existsSync } from 'fs'
import { homedir, networkInterfaces } from 'os'
import { join, dirname, isAbsolute } from 'path'
import type {
  ErrorAlertsConfig,
  MediaConfig,
  MediaKind,
  MonitorConfig,
  NotifyConfig,
  ResolvedErrorAlerts,
  ResolvedMedia,
  ResolvedNotify,
} from './types.js'

const CONFIG_DIR = join(homedir(), '.whatsapp-monitor')
const CONFIG_FILE = join(CONFIG_DIR, 'config.json')
const DEFAULT_AUTH_DIR = join(CONFIG_DIR, 'auth')
const DEFAULT_NOTIFY_LOG = join(CONFIG_DIR, 'notifications.jsonl')
const DEFAULT_ERROR_ALERTS_LOG = join(CONFIG_DIR, 'error-alerts.jsonl')
const DEFAULT_BEHAVIOR_FILE = join(CONFIG_DIR, 'behavior.md')
const DEFAULT_QUIET_PERIOD_SEC = 30
const DEFAULT_TIMEOUT_SEC = 120
const DEFAULT_MAX_BUFFERED_PER_CHAT = 50
const DEFAULT_SESSION_ID_TEMPLATE = 'wa-monitor-{date}'
const DEFAULT_ERROR_ALERTS_THROTTLE_SEC = 15 * 60
const DEFAULT_ERROR_ALERTS_TIMEOUT_SEC = 60
const DEFAULT_EXTENDED_DISCONNECT_SEC = 10 * 60
const DEFAULT_DISPATCH_FAILURES_AFTER = 5

const DEFAULT_CONFIG: MonitorConfig = {
  allowedGroups: [],
  allowedContacts: [],
  allowAll: false,
  mutedChats: [],
  respectPhoneMute: false,
  authDir: DEFAULT_AUTH_DIR,
}
const DEFAULT_RETRY_BACKOFF_SEC = 5
const DEFAULT_MEDIA_DIR = join(CONFIG_DIR, 'media')
const DEFAULT_MEDIA_PORT = 8766
const DEFAULT_MEDIA_RETENTION_HOURS = 24
const DEFAULT_MEDIA_MAX_FILE_BYTES = 100 * 1024 * 1024
const DEFAULT_MEDIA_TYPES: MediaKind[] = ['image', 'video', 'audio', 'document']
const DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_SEC = 120
const DEFAULT_MEDIA_CONCURRENCY = 2
const DEFAULT_MEDIA_FLUSH_WAIT_SEC = 10
/** Loopback plus Tailscale's CGNAT and ULA ranges — "tailnet-only" without depending on the interface being up at bind time. */
export const DEFAULT_MEDIA_ALLOW_CIDRS = ['127.0.0.0/8', '::1/128', '100.64.0.0/10', 'fd7a:115c:a1e0::/48']
const MEDIA_KINDS: MediaKind[] = ['image', 'video', 'audio', 'document', 'sticker']

// config.json may hold webhook keys; keep it owner-only.
const CONFIG_FILE_MODE = 0o600

export class NotifyConfigError extends Error {}

function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

function resolvePath(p: string, base: string): string {
  const expanded = expandHome(p)
  return isAbsolute(expanded) ? expanded : join(base, expanded)
}

function normalizeNotify(input: unknown): NotifyConfig | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const notify: NotifyConfig = {}

  if (typeof raw.command === 'string' && raw.command.trim() !== '') {
    notify.command = raw.command
  }
  if (raw.kind !== undefined) {
    if (raw.kind !== 'openclaw-agent' && raw.kind !== 'webhook') {
      throw new NotifyConfigError(
        `notify.kind must be "openclaw-agent" or "webhook" (got ${JSON.stringify(raw.kind)})`
      )
    }
    notify.kind = raw.kind
  }
  if (typeof raw.agent === 'string' && raw.agent.trim() !== '') notify.agent = raw.agent
  if (typeof raw.url === 'string' && raw.url.trim() !== '') notify.url = raw.url.trim()
  if (raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)) {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw.headers as Record<string, unknown>)) {
      if (k.trim() !== '' && typeof v === 'string') headers[k] = v
    }
    if (Object.keys(headers).length > 0) notify.headers = headers
  }
  if (typeof raw.includeRaw === 'boolean') notify.includeRaw = raw.includeRaw
  if (typeof raw.skipOwnMessages === 'boolean') notify.skipOwnMessages = raw.skipOwnMessages
  if (typeof raw.groupQuietPeriodSec === 'number' && raw.groupQuietPeriodSec >= 0) {
    notify.groupQuietPeriodSec = raw.groupQuietPeriodSec
  }
  if (typeof raw.minIntervalSec === 'number' && raw.minIntervalSec >= 0) notify.minIntervalSec = raw.minIntervalSec
  if (typeof raw.groupMinIntervalSec === 'number' && raw.groupMinIntervalSec >= 0) {
    notify.groupMinIntervalSec = raw.groupMinIntervalSec
  }
  if (raw.skipBatchWhen && typeof raw.skipBatchWhen === 'object') {
    const sb = raw.skipBatchWhen as Record<string, unknown>
    notify.skipBatchWhen = {}
    if (typeof sb.onlyOwnMessages === 'boolean') notify.skipBatchWhen.onlyOwnMessages = sb.onlyOwnMessages
    if (typeof sb.noText === 'boolean') notify.skipBatchWhen.noText = sb.noText
  }
  if (typeof raw.maxBodyBytes === 'number' && raw.maxBodyBytes >= 0) notify.maxBodyBytes = Math.floor(raw.maxBodyBytes)
  if (typeof raw.retries === 'number' && raw.retries >= 0) notify.retries = Math.floor(raw.retries)
  if (typeof raw.retryBackoffSec === 'number' && raw.retryBackoffSec >= 0) notify.retryBackoffSec = raw.retryBackoffSec
  if (typeof raw.sessionIdTemplate === 'string' && raw.sessionIdTemplate.trim() !== '') {
    notify.sessionIdTemplate = raw.sessionIdTemplate
  }
  if (typeof raw.behaviorFile === 'string' && raw.behaviorFile.trim() !== '') {
    notify.behaviorFile = raw.behaviorFile
  }
  if (typeof raw.quietPeriodSec === 'number' && raw.quietPeriodSec >= 0) {
    notify.quietPeriodSec = raw.quietPeriodSec
  }
  if (typeof raw.timeoutSec === 'number' && raw.timeoutSec >= 0) {
    notify.timeoutSec = raw.timeoutSec
  }
  if (typeof raw.logFile === 'string' && raw.logFile.trim() !== '') {
    notify.logFile = raw.logFile
  }
  if (typeof raw.maxBufferedPerChat === 'number' && raw.maxBufferedPerChat > 0) {
    notify.maxBufferedPerChat = raw.maxBufferedPerChat
  }

  if (notify.command && notify.kind) {
    throw new NotifyConfigError(
      'notify.command and notify.kind are mutually exclusive. Pick one: set "command" for a custom shell pipeline, or "kind" for a structured integration.'
    )
  }
  if (notify.kind === 'openclaw-agent' && !notify.agent) {
    throw new NotifyConfigError('notify.kind = "openclaw-agent" requires notify.agent (the OpenClaw agent id)')
  }
  if (notify.kind === 'webhook') {
    if (!notify.url) {
      throw new NotifyConfigError('notify.kind = "webhook" requires notify.url (the POST target)')
    }
    if (!/^(https?:\/\/|\$\{)/i.test(notify.url)) {
      throw new NotifyConfigError(`notify.url must start with http:// or https:// (got ${JSON.stringify(notify.url)})`)
    }
  }

  return Object.keys(notify).length > 0 ? notify : undefined
}

export function resolveNotify(notify: NotifyConfig | undefined): ResolvedNotify {
  const base = {
    quietPeriodSec: notify?.quietPeriodSec ?? DEFAULT_QUIET_PERIOD_SEC,
    timeoutSec: notify?.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
    logFile: resolvePath(notify?.logFile ?? DEFAULT_NOTIFY_LOG, CONFIG_DIR),
    maxBufferedPerChat: notify?.maxBufferedPerChat ?? DEFAULT_MAX_BUFFERED_PER_CHAT,
    includeRaw: notify?.includeRaw ?? false,
    skipOwnMessages: notify?.skipOwnMessages ?? false,
    groupQuietPeriodSec: notify?.groupQuietPeriodSec ?? notify?.quietPeriodSec ?? DEFAULT_QUIET_PERIOD_SEC,
    minIntervalSec: notify?.minIntervalSec ?? 0,
    groupMinIntervalSec: notify?.groupMinIntervalSec ?? notify?.minIntervalSec ?? 0,
    skipBatchWhen: {
      onlyOwnMessages: notify?.skipBatchWhen?.onlyOwnMessages ?? false,
      noText: notify?.skipBatchWhen?.noText ?? false,
    },
    maxBodyBytes: notify?.maxBodyBytes ?? 0,
    retries: notify?.retries ?? 0,
    retryBackoffSec: notify?.retryBackoffSec ?? DEFAULT_RETRY_BACKOFF_SEC,
  }

  if (notify?.kind === 'openclaw-agent') {
    return {
      ...base,
      mode: 'openclaw-agent',
      agent: notify.agent!,
      sessionIdTemplate: notify.sessionIdTemplate ?? DEFAULT_SESSION_ID_TEMPLATE,
      behaviorFile: resolvePath(notify.behaviorFile ?? DEFAULT_BEHAVIOR_FILE, CONFIG_DIR),
    }
  }

  if (notify?.kind === 'webhook') {
    return { ...base, mode: 'webhook', url: notify.url!, headers: notify.headers ?? {} }
  }

  if (notify?.command) {
    return { ...base, mode: 'command', command: notify.command }
  }

  return { ...base, mode: 'disabled' }
}

/** The same settings with the notifier turned off (used by `run --no-notify`). */
export function disabledNotify(resolved: ResolvedNotify): ResolvedNotify {
  const { mode: _mode, ...rest } = resolved as ResolvedNotify & Record<string, unknown>
  void _mode
  const base = rest as unknown as Omit<ResolvedNotify, 'mode'>
  return {
    mode: 'disabled',
    quietPeriodSec: base.quietPeriodSec,
    timeoutSec: base.timeoutSec,
    logFile: base.logFile,
    maxBufferedPerChat: base.maxBufferedPerChat,
    includeRaw: base.includeRaw,
    skipOwnMessages: base.skipOwnMessages,
    groupQuietPeriodSec: base.groupQuietPeriodSec,
    minIntervalSec: base.minIntervalSec,
    groupMinIntervalSec: base.groupMinIntervalSec,
    skipBatchWhen: base.skipBatchWhen,
    maxBodyBytes: base.maxBodyBytes,
    retries: base.retries,
    retryBackoffSec: base.retryBackoffSec,
  }
}

function normalizeErrorAlerts(input: unknown): ErrorAlertsConfig | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const errorAlerts: ErrorAlertsConfig = {}

  if (typeof raw.command === 'string' && raw.command.trim() !== '') {
    errorAlerts.command = raw.command
  }
  if (typeof raw.throttleSec === 'number' && raw.throttleSec >= 0) {
    errorAlerts.throttleSec = raw.throttleSec
  }
  if (typeof raw.timeoutSec === 'number' && raw.timeoutSec >= 0) {
    errorAlerts.timeoutSec = raw.timeoutSec
  }
  if (typeof raw.logFile === 'string' && raw.logFile.trim() !== '') {
    errorAlerts.logFile = raw.logFile
  }
  if (raw.on && typeof raw.on === 'object') {
    const on = raw.on as Record<string, unknown>
    errorAlerts.on = {}
    if (typeof on.conflict === 'boolean') errorAlerts.on.conflict = on.conflict
    if (typeof on.loggedOut === 'boolean') errorAlerts.on.loggedOut = on.loggedOut
    if (typeof on.notLinked === 'boolean') errorAlerts.on.notLinked = on.notLinked
    if (typeof on.extendedDisconnect === 'boolean') {
      errorAlerts.on.extendedDisconnect = on.extendedDisconnect
    } else if (on.extendedDisconnect && typeof on.extendedDisconnect === 'object') {
      const ext = on.extendedDisconnect as { afterSec?: unknown }
      if (typeof ext.afterSec === 'number' && ext.afterSec > 0) {
        errorAlerts.on.extendedDisconnect = { afterSec: ext.afterSec }
      }
    }
    if (typeof on.dispatchFailures === 'boolean') {
      errorAlerts.on.dispatchFailures = on.dispatchFailures
    } else if (on.dispatchFailures && typeof on.dispatchFailures === 'object') {
      const df = on.dispatchFailures as { afterConsecutive?: unknown }
      if (typeof df.afterConsecutive === 'number' && df.afterConsecutive > 0) {
        errorAlerts.on.dispatchFailures = { afterConsecutive: df.afterConsecutive }
      }
    }
  }

  return Object.keys(errorAlerts).length > 0 ? errorAlerts : undefined
}

export function resolveErrorAlerts(errorAlerts: ErrorAlertsConfig | undefined): ResolvedErrorAlerts {
  const command = errorAlerts?.command ?? ''
  const enabled = command.length > 0
  const on = errorAlerts?.on ?? {}
  const extractExtended = (): number | null => {
    const v = on.extendedDisconnect
    if (v === false) return null
    if (v === true || v === undefined) return enabled ? DEFAULT_EXTENDED_DISCONNECT_SEC : null
    return v.afterSec ?? DEFAULT_EXTENDED_DISCONNECT_SEC
  }
  const extractDispatchFailures = (): number | null => {
    const v = on.dispatchFailures
    if (v === false) return null
    if (v === true || v === undefined) return enabled ? DEFAULT_DISPATCH_FAILURES_AFTER : null
    return v.afterConsecutive ?? DEFAULT_DISPATCH_FAILURES_AFTER
  }
  return {
    enabled,
    command,
    throttleSec: errorAlerts?.throttleSec ?? DEFAULT_ERROR_ALERTS_THROTTLE_SEC,
    timeoutSec: errorAlerts?.timeoutSec ?? DEFAULT_ERROR_ALERTS_TIMEOUT_SEC,
    logFile: resolvePath(errorAlerts?.logFile ?? DEFAULT_ERROR_ALERTS_LOG, CONFIG_DIR),
    triggers: {
      // Default to on for conflict/loggedOut/notLinked when error alerts are
      // enabled; these are the high-value signals operators almost always want.
      conflict: enabled && on.conflict !== false,
      loggedOut: enabled && on.loggedOut !== false,
      extendedDisconnectAfterSec: enabled ? extractExtended() : null,
      dispatchFailuresAfter: enabled ? extractDispatchFailures() : null,
      notLinked: enabled && on.notLinked !== false,
    },
  }
}

function normalizeMedia(input: unknown): MediaConfig | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const media: MediaConfig = {}
  const num = (v: unknown, min = 0): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= min ? v : undefined

  if (typeof raw.enabled === 'boolean') media.enabled = raw.enabled
  if (typeof raw.dir === 'string' && raw.dir.trim() !== '') media.dir = raw.dir.trim()
  if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim() !== '') {
    const baseUrl = raw.baseUrl.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(baseUrl)) {
      throw new NotifyConfigError(`media.baseUrl must start with http:// or https:// (got ${JSON.stringify(raw.baseUrl)})`)
    }
    media.baseUrl = baseUrl
  }
  if (raw.serve && typeof raw.serve === 'object') {
    const sv = raw.serve as Record<string, unknown>
    media.serve = {}
    if (typeof sv.enabled === 'boolean') media.serve.enabled = sv.enabled
    if (typeof sv.host === 'string' && sv.host.trim() !== '') media.serve.host = sv.host.trim()
    const port = num(sv.port, 1)
    if (port !== undefined && port <= 65535) media.serve.port = Math.floor(port)
    if (Array.isArray(sv.allowCidrs)) {
      const cidrs = (sv.allowCidrs as unknown[]).filter((c): c is string => typeof c === 'string' && c.trim() !== '')
      media.serve.allowCidrs = cidrs.map((c) => c.trim())
    }
    if (typeof sv.token === 'string' && sv.token.trim() !== '') media.serve.token = sv.token.trim()
  }
  const retention = num(raw.retentionHours)
  if (retention !== undefined) media.retentionHours = retention
  const maxFile = num(raw.maxFileBytes)
  if (maxFile !== undefined) media.maxFileBytes = Math.floor(maxFile)
  if (Array.isArray(raw.types)) {
    const types = (raw.types as unknown[]).filter((t): t is MediaKind => MEDIA_KINDS.includes(t as MediaKind))
    media.types = Array.from(new Set(types))
  }
  const inline = num(raw.inlineMaxBytes)
  if (inline !== undefined) media.inlineMaxBytes = Math.floor(inline)
  const dlTimeout = num(raw.downloadTimeoutSec)
  if (dlTimeout !== undefined) media.downloadTimeoutSec = dlTimeout
  const conc = num(raw.concurrency, 1)
  if (conc !== undefined) media.concurrency = Math.floor(conc)
  const flushWait = num(raw.flushWaitSec)
  if (flushWait !== undefined) media.flushWaitSec = flushWait

  return Object.keys(media).length > 0 ? media : undefined
}

/**
 * First IPv4 address in Tailscale's CGNAT range (100.64.0.0/10) on any
 * interface, or null. Used as the default `media.baseUrl` host so a
 * tailnet peer can fetch without extra config.
 */
export function detectTailscaleIPv4(): string | null {
  try {
    for (const addrs of Object.values(networkInterfaces())) {
      for (const a of addrs ?? []) {
        if (a.family !== 'IPv4' && (a.family as unknown) !== 4) continue
        const parts = a.address.split('.').map(Number)
        if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return a.address
      }
    }
  } catch {
    // ignore
  }
  return null
}

export function resolveMedia(media: MediaConfig | undefined): ResolvedMedia {
  const port = media?.serve?.port ?? DEFAULT_MEDIA_PORT
  const tailscaleIp = detectTailscaleIPv4()
  const baseUrl = media?.baseUrl ?? `http://${tailscaleIp ?? '127.0.0.1'}:${port}`
  return {
    enabled: media?.enabled === true,
    dir: resolvePath(media?.dir ?? DEFAULT_MEDIA_DIR, CONFIG_DIR),
    baseUrl,
    serve: {
      enabled: media?.serve?.enabled ?? true,
      host: media?.serve?.host ?? '0.0.0.0',
      port,
      allowCidrs: media?.serve?.allowCidrs ?? DEFAULT_MEDIA_ALLOW_CIDRS,
      token: media?.serve?.token ?? null,
    },
    retentionHours: media?.retentionHours ?? DEFAULT_MEDIA_RETENTION_HOURS,
    maxFileBytes: media?.maxFileBytes ?? DEFAULT_MEDIA_MAX_FILE_BYTES,
    types: media?.types ?? DEFAULT_MEDIA_TYPES,
    inlineMaxBytes: media?.inlineMaxBytes ?? 0,
    downloadTimeoutSec: media?.downloadTimeoutSec ?? DEFAULT_MEDIA_DOWNLOAD_TIMEOUT_SEC,
    concurrency: media?.concurrency ?? DEFAULT_MEDIA_CONCURRENCY,
    flushWaitSec: media?.flushWaitSec ?? DEFAULT_MEDIA_FLUSH_WAIT_SEC,
  }
}

export async function loadConfig(): Promise<MonitorConfig> {
  if (!existsSync(CONFIG_FILE)) {
    return { ...DEFAULT_CONFIG }
  }
  let parsed: Partial<MonitorConfig>
  try {
    const content = await readFile(CONFIG_FILE, 'utf-8')
    parsed = JSON.parse(content) as Partial<MonitorConfig>
  } catch {
    return { ...DEFAULT_CONFIG }
  }
  return {
    allowedGroups: parsed.allowedGroups ?? [],
    allowedContacts: parsed.allowedContacts ?? [],
    allowAll: parsed.allowAll === true,
    mutedChats: Array.isArray(parsed.mutedChats)
      ? (parsed.mutedChats as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
      : [],
    respectPhoneMute: parsed.respectPhoneMute === true,
    authDir: parsed.authDir ?? DEFAULT_AUTH_DIR,
    notify: normalizeNotify(parsed.notify),
    errorAlerts: normalizeErrorAlerts(parsed.errorAlerts),
    media: normalizeMedia(parsed.media),
    // Read by the `mcp` command straight from the file; carried through here
    // only so `config …` commands that rewrite the file keep the block.
    ...(parsed.mcp && typeof parsed.mcp === 'object' ? { mcp: parsed.mcp } : {}),
  }
}

export async function saveConfig(config: MonitorConfig): Promise<void> {
  await mkdir(dirname(CONFIG_FILE), { recursive: true })
  await writeFile(CONFIG_FILE, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: CONFIG_FILE_MODE })
  // `mode` only applies on create; tighten pre-existing files too.
  await chmod(CONFIG_FILE, CONFIG_FILE_MODE).catch(() => {
    // best-effort on platforms without POSIX modes
  })
}

export async function setAllowAll(enabled: boolean): Promise<void> {
  const config = await loadConfig()
  config.allowAll = enabled
  await saveConfig(config)
}

export async function addToMuteList(id: string): Promise<void> {
  const config = await loadConfig()
  if (!/@(g\.us|s\.whatsapp\.net|lid)$/.test(id)) {
    throw new Error('Invalid ID format. Must end with @g.us (group), @s.whatsapp.net (contact) or @lid')
  }
  if (!config.mutedChats.includes(id)) config.mutedChats.push(id)
  await saveConfig(config)
}

export async function removeFromMuteList(id: string): Promise<void> {
  const config = await loadConfig()
  config.mutedChats = config.mutedChats.filter((c) => c !== id)
  await saveConfig(config)
}

/** True when the chat is on the explicit mute list. Applies regardless of allowAll. */
export function isMuted(chatId: string, config: MonitorConfig): boolean {
  return config.mutedChats.includes(chatId)
}

export async function addToAllowlist(id: string): Promise<void> {
  const config = await loadConfig()
  const isGroup = id.endsWith('@g.us')
  const isContact = id.endsWith('@s.whatsapp.net')

  if (!isGroup && !isContact) {
    throw new Error(
      'Invalid ID format. Must end with @g.us (group) or @s.whatsapp.net (contact)'
    )
  }

  if (isGroup) {
    if (!config.allowedGroups.includes(id)) {
      config.allowedGroups.push(id)
    }
  } else {
    if (!config.allowedContacts.includes(id)) {
      config.allowedContacts.push(id)
    }
  }

  await saveConfig(config)
}

export async function removeFromAllowlist(id: string): Promise<void> {
  const config = await loadConfig()

  config.allowedGroups = config.allowedGroups.filter((g) => g !== id)
  config.allowedContacts = config.allowedContacts.filter((c) => c !== id)

  await saveConfig(config)
}

/**
 * Non-conversation traffic that "monitor everything" should still skip:
 * status updates, broadcast lists, and channels/newsletters.
 */
function isNoiseJid(jid: string): boolean {
  return jid.endsWith('@broadcast') || jid.endsWith('@newsletter')
}

/** True when `run` has something to monitor: allow-all, or a non-empty allowlist. */
export function hasAllowlist(config: MonitorConfig): boolean {
  return config.allowAll === true || config.allowedGroups.length > 0 || config.allowedContacts.length > 0
}

export function isAllowed(chatId: string, config: MonitorConfig): boolean {
  if (config.allowAll === true) {
    return !isNoiseJid(chatId)
  }

  // If both allowlists are empty, nothing is allowed (secure default)
  if (config.allowedGroups.length === 0 && config.allowedContacts.length === 0) {
    return false
  }

  return (
    config.allowedGroups.includes(chatId) ||
    config.allowedContacts.includes(chatId)
  )
}

export function getConfigPath(): string {
  return CONFIG_FILE
}

export function getConfigDir(): string {
  return CONFIG_DIR
}

export function hasExistingAuth(authDir: string = DEFAULT_AUTH_DIR): boolean {
  return existsSync(join(authDir, 'creds.json'))
}

export { CONFIG_DIR, CONFIG_FILE, DEFAULT_AUTH_DIR, DEFAULT_NOTIFY_LOG }
