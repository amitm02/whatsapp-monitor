import type { proto } from '@whiskeysockets/baileys'

export interface NotifyConfig {
  command?: string
  kind?: 'openclaw-agent' | 'webhook'
  agent?: string
  /** webhook mode: POST target. `${VAR}` references are expanded from the environment at dispatch time. */
  url?: string
  /** webhook mode: extra request headers. Values support `${VAR}` expansion. */
  headers?: Record<string, string>
  /** Include the raw Baileys proto (`rawMessage`) in dispatched payloads and the log. Default false. */
  includeRaw?: boolean
  /** Drop messages sent by the linked account itself before batching. Default false. */
  skipOwnMessages?: boolean
  /** Quiet period for group chats (seconds). Defaults to quietPeriodSec. */
  groupQuietPeriodSec?: number
  /** Minimum seconds between two flushes of the same chat. Default 0 (no floor). */
  minIntervalSec?: number
  /** Same, for group chats. Defaults to minIntervalSec. */
  groupMinIntervalSec?: number
  /** Skip whole batches that carry no signal. All default false. */
  skipBatchWhen?: { onlyOwnMessages?: boolean; noText?: boolean }
  /** Max serialized payload size in bytes for the dispatched body. 0 = unlimited. Text is shortened, then oldest messages dropped. */
  maxBodyBytes?: number
  /** Webhook mode: retries after a network error, timeout, 429 or 5xx. Default 0. */
  retries?: number
  /** Webhook mode: base backoff between retries (seconds, doubles each attempt). Default 5. */
  retryBackoffSec?: number
  sessionIdTemplate?: string
  behaviorFile?: string
  quietPeriodSec?: number
  timeoutSec?: number
  logFile?: string
  maxBufferedPerChat?: number
}

export type ErrorAlertKind =
  | 'conflict'
  | 'loggedOut'
  | 'extendedDisconnect'
  | 'dispatchFailures'
  | 'notLinked'
  | 'test'

export interface ErrorAlertsConfig {
  command?: string
  throttleSec?: number
  timeoutSec?: number
  logFile?: string
  on?: {
    conflict?: boolean
    loggedOut?: boolean
    extendedDisconnect?: { afterSec?: number } | boolean
    dispatchFailures?: { afterConsecutive?: number } | boolean
    notLinked?: boolean
  }
}

export interface ResolvedErrorAlerts {
  enabled: boolean
  command: string
  throttleSec: number
  timeoutSec: number
  logFile: string
  triggers: {
    conflict: boolean
    loggedOut: boolean
    extendedDisconnectAfterSec: number | null
    dispatchFailuresAfter: number | null
    notLinked: boolean
  }
}

export interface ErrorAlertPayload {
  kind: ErrorAlertKind
  message: string
  timestamp: number
  details?: Record<string, unknown>
}

export interface ResolvedNotifyBase {
  quietPeriodSec: number
  timeoutSec: number
  logFile: string
  maxBufferedPerChat: number
  includeRaw: boolean
  skipOwnMessages: boolean
  groupQuietPeriodSec: number
  minIntervalSec: number
  groupMinIntervalSec: number
  skipBatchWhen: { onlyOwnMessages: boolean; noText: boolean }
  maxBodyBytes: number
  retries: number
  retryBackoffSec: number
}

export interface ResolvedNotifyCommand extends ResolvedNotifyBase {
  mode: 'command'
  command: string
}

export interface ResolvedNotifyOpenClaw extends ResolvedNotifyBase {
  mode: 'openclaw-agent'
  agent: string
  sessionIdTemplate: string
  behaviorFile: string
}

export interface ResolvedNotifyWebhook extends ResolvedNotifyBase {
  mode: 'webhook'
  url: string
  headers: Record<string, string>
}

export interface ResolvedNotifyDisabled extends ResolvedNotifyBase {
  mode: 'disabled'
}

export type ResolvedNotify =
  | ResolvedNotifyCommand
  | ResolvedNotifyOpenClaw
  | ResolvedNotifyWebhook
  | ResolvedNotifyDisabled

export interface MonitorConfig {
  allowedGroups: string[]
  allowedContacts: string[]
  /**
   * Monitor every group and DM instead of an explicit allowlist. Status
   * updates, broadcast lists and newsletters are still excluded. Opt-in;
   * the allowlist is ignored while this is true.
   */
  allowAll?: boolean
  /** Chats never forwarded, even under allowAll. Either address form (phone JID or @lid) matches. */
  mutedChats: string[]
  /** Also drop chats the user muted in WhatsApp itself (mute state is synced from the phone). Default false. */
  respectPhoneMute?: boolean
  authDir: string
  notify?: NotifyConfig
  errorAlerts?: ErrorAlertsConfig
}

export interface NotificationPayload {
  /** Stable per-batch id. A retried delivery reuses it, so consumers can dedupe. */
  deliveryId: string
  chatId: string
  chatName?: string
  isGroup: boolean
  firstTimestamp: number
  lastTimestamp: number
  messageCount: number
  senderCount: number
  /** How many of `messages` were sent by the linked account itself (`fromMe: true`). */
  ownMessageCount: number
  /** Set when the body was shrunk to fit `notify.maxBodyBytes` (text shortened and/or oldest messages dropped). */
  truncated?: boolean
  /** Oldest messages removed to fit `maxBodyBytes`. `messageCount` still reports the original count. */
  droppedMessageCount?: number
  messages: MonitorMessage[]
}

export interface GroupInfo {
  id: string
  name: string
  participantCount: number
}

export interface ContactInfo {
  id: string
  name?: string
  pushName?: string
  lastMessageTimestamp?: number
}

export interface GroupMetadata {
  id: string
  subject: string
  owner?: string
  creation?: number
  participants: Participant[]
  description?: string
}

export interface Participant {
  id: string
  admin?: 'admin' | 'superadmin' | null
}

export interface MonitorMessage {
  id: string
  chatId: string
  chatName?: string
  sender: string
  senderName?: string
  timestamp: number
  text?: string
  type: MessageType
  upsertType: 'notify' | 'append' | 'unknown'
  isGroup: boolean
  /**
   * true when the linked account itself sent this message (from any device).
   * Such messages also get `senderName` of the form "Me" / "Me (<push name>)"
   * so a consumer reading the payload as text can't miss them.
   */
  fromMe: boolean
  /**
   * Alternate address for the same chat, when WhatsApp exposed one: the
   * `<id>@lid` form when `chatId` is a phone-number JID, or vice versa when
   * the LID could not be resolved to a phone number.
   */
  chatIdAlt?: string
  /** Alternate address for the sender (same convention as `chatIdAlt`). */
  senderAlt?: string
  /** The linked account is @-mentioned in this message. */
  isMentioned: boolean
  /** This message quotes/replies to a message the linked account sent. */
  isReplyToMe: boolean
  /** `text` was shortened to fit `notify.maxBodyBytes`. */
  textTruncated?: boolean
  quotedMessage?: QuotedMessage
  rawMessage?: unknown
}

export interface QuotedMessage {
  id: string
  sender: string
  text?: string
}

export type MessageType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'reaction'
  | 'poll'
  | 'location'
  | 'contact'
  | 'unknown'

export type MessageCallback = (message: MonitorMessage) => void

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'logged_out'
  // Terminal non-retryable state: another WhatsApp Web linked device is
  // actively taking over the session (status 440). Reconnecting would just
  // rotate who holds the slot, so we stop and surface the conflict.
  | 'conflict'

export type ConnectionCallback = (state: ConnectionState) => void

export type QRCallback = (qr: string) => void

export interface HistorySyncData {
  syncType: number
  chats: Array<{ id: string; lastMessageTimestamp?: number }>
  contacts: Array<{ id: string; name?: string; pushName?: string }>
}

export type HistorySyncCallback = (data: HistorySyncData) => void

// Raw history sync data directly from Baileys
export interface RawHistorySyncData {
  chats: unknown[]
  contacts: unknown[]
  messages: unknown[]
  syncType?: number
  progress?: number | null
  isLatest?: boolean
}

export type RawHistorySyncCallback = (data: RawHistorySyncData) => void

export type RawEventCallback = (event: string, data: unknown) => void

// Message update event data
export interface MessageUpdateData {
  messageId: string
  chatId: string
  status?: number // WAMessageStatus enum value
  statusLabel?: string // Human-readable status
  editedText?: string // New text if message was edited
  editTimestamp?: number
}

export type MessageUpdateCallback = (data: MessageUpdateData) => void

// Message delete event data
export interface MessageDeleteData {
  chatId: string
  messageIds: string[]
  isRevoke?: boolean // true if deleted for everyone
}

export type MessageDeleteCallback = (data: MessageDeleteData) => void

// Contact change event data
export interface ContactChangeData {
  contactId: string
  name?: string
  pushName?: string
  changeType: 'upsert' | 'update'
}

export type ContactChangeCallback = (data: ContactChangeData) => void

export type ReadyCallback = () => void

export type ActivityCallback = () => void

export interface WAMessage extends proto.IWebMessageInfo {}
