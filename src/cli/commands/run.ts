import { Command } from 'commander'
import { join } from 'path'
import { createClient } from '../utils.js'
import { Notifier } from '../../notifier.js'
import { Dispatcher, type DispatchResult } from '../../dispatcher.js'
import type { NotificationPayload } from '../../types.js'
import {
  resolveNotify,
  resolveErrorAlerts,
  resolveMedia,
  getConfigDir,
  hasExistingAuth,
  hasAllowlist,
  disabledNotify,
} from '../../config.js'
import { MediaStore } from '../../media-store.js'
import { MediaServer } from '../../media-server.js'
import type { RuntimeState } from '../../runtime-state.js'
import { acquireLock } from '../../lockfile.js'
import { writeRuntimeState, clearRuntimeState } from '../../runtime-state.js'
import { ErrorAlerter, defaultErrorAlertStatePath } from '../../error-alerts.js'

export const runCommand = new Command('run')
  .description('Run as a persistent listener. Streams messages from allowed chats and invokes notify.command (if configured).')
  .option('-v, --verbose', 'Enable verbose debug output')
  .option('--no-notify', 'Skip notify command; still append to the JSONL log')
  .action(async (options) => {
    const verbose = Boolean(options.verbose)
    const logInfo = (msg: string) => console.error(`[${new Date().toISOString()}] ${msg}`)
    const logDebug = (msg: string) => {
      if (verbose) console.error(`[DEBUG ${new Date().toISOString()}] ${msg}`)
    }

    // Process-level crash guards: keep the service alive through unexpected
    // errors that would otherwise terminate the Node process. We log loudly
    // so the cause is visible in stderr/logs, but we don't exit — the
    // persistent service should attempt to keep monitoring.
    process.on('uncaughtException', (err) => {
      logInfo(`uncaughtException: ${formatError(err)}${err instanceof Error && err.stack ? '\n' + err.stack : ''}`)
    })
    process.on('unhandledRejection', (reason) => {
      logInfo(`unhandledRejection: ${formatError(reason)}`)
    })

    const { client, config } = await createClient({ verbose })

    if (!hasAllowlist(config)) {
      console.error(
        'No chats in allowlist. Add chats using: whatsapp-monitor config add <id>\n' +
          'Or monitor every group and DM with: whatsapp-monitor config allow-all on'
      )
      process.exit(1)
    }

    const configDir = getConfigDir()

    // Auth check. Without a linked session, the service starts but sits
    // waiting for a QR scan nobody will see (run.ts doesn't print QRs —
    // that's the `link` command's job). Fire a notLinked error alert so
    // the operator is told to run `link`, then exit. Fire-before-lock so
    // repeated restart attempts by the service manager don't need to
    // contend over the lock.
    if (!hasExistingAuth(config.authDir)) {
      const earlyAlerts = resolveErrorAlerts(config.errorAlerts)
      if (earlyAlerts.enabled && earlyAlerts.triggers.notLinked) {
        const alerter = new ErrorAlerter({
          errorAlerts: earlyAlerts,
          stateFile: defaultErrorAlertStatePath(configDir),
          onWarning: (msg) => console.error(`[warn] ${msg}`),
        })
        await alerter
          .fire(
            'notLinked',
            'WhatsApp monitor tried to start but the auth directory is empty — the account has never been linked, or the auth state was reset. Run `whatsapp-monitor link` on the host to scan a QR code.',
            { authDir: config.authDir }
          )
          .catch((err) => console.error(`[warn] error-alert fire threw: ${formatError(err)}`))
      }
      console.error(
        `WhatsApp is not linked (auth dir is empty: ${config.authDir}).\n` +
          `Run \`whatsapp-monitor link\` on this host to scan a QR code, then restart the service.`
      )
      process.exit(1)
    }

    // Exclusive PID-file lock. Two concurrent `run` processes sharing the
    // same auth dir would fight over the same WhatsApp Web slot and produce
    // a status 440 loop, so we refuse to start if another live instance is
    // already running. Stale locks (crashed process, file never cleaned up)
    // are detected and cleared automatically.
    const lockPath = join(configDir, 'run.lock')
    const runtimeStatePath = join(configDir, 'runtime-state.json')
    const lock = acquireLock(lockPath)
    if (!lock.ok) {
      console.error(
        `Another \`whatsapp-monitor run\` is already running (pid ${lock.existingPid}).\n` +
          `If you believe it's stuck, kill it first:  kill ${lock.existingPid}\n` +
          `Lock file: ${lockPath}`
      )
      process.exit(1)
    }

    const baseResolved = resolveNotify(config.notify)
    const notifyResolved: ReturnType<typeof resolveNotify> =
      options.notify === false && baseResolved.mode !== 'disabled' ? disabledNotify(baseResolved) : baseResolved

    logInfo(
      config.allowAll
        ? 'allowlist: ALL groups and DMs (allowAll=true; status/broadcast/newsletter traffic excluded)'
        : `allowlist: ${config.allowedGroups.length} group(s), ${config.allowedContacts.length} contact(s)`
    )

    if (notifyResolved.mode === 'disabled') {
      logInfo(
        options.notify === false
          ? 'notify disabled via --no-notify; notifications will only be written to the JSONL log.'
          : 'no notify configured; notifications will only be written to the JSONL log.'
      )
    } else if (notifyResolved.mode === 'openclaw-agent') {
      logInfo(`notify mode: openclaw-agent (agent=${notifyResolved.agent}, sessionIdTemplate=${notifyResolved.sessionIdTemplate})`)
      logInfo(`behaviorFile: ${notifyResolved.behaviorFile}`)
    } else if (notifyResolved.mode === 'webhook') {
      logInfo(`notify mode: webhook (POST ${notifyResolved.url}, ${Object.keys(notifyResolved.headers).length} header(s))`)
    } else {
      logInfo(`notify mode: command (${notifyResolved.command})`)
    }
    logInfo(`notify log: ${notifyResolved.logFile}`)
    logInfo(
      `payload: rawMessage ${notifyResolved.includeRaw ? 'included' : 'stripped'}; own messages ${notifyResolved.skipOwnMessages ? 'skipped' : 'included'}`
    )
    logInfo(
      `quiet period: ${notifyResolved.quietPeriodSec}s DM / ${notifyResolved.groupQuietPeriodSec}s group; min interval per chat: ${notifyResolved.minIntervalSec}s DM / ${notifyResolved.groupMinIntervalSec}s group`
    )
    logInfo(
      `muted chats: ${config.mutedChats.length}${config.respectPhoneMute ? ' + chats muted on the phone' : ''}`
    )
    const sb = notifyResolved.skipBatchWhen
    const skipRules = [sb.onlyOwnMessages ? 'onlyOwnMessages' : '', sb.noText ? 'noText' : ''].filter(Boolean)
    logInfo(`skip batches when: ${skipRules.length ? skipRules.join(', ') : '(never)'}`)
    logInfo(
      `body limit: ${notifyResolved.maxBodyBytes > 0 ? notifyResolved.maxBodyBytes + ' bytes' : 'none'}; webhook retries: ${notifyResolved.retries}`
    )
    logInfo(`notify timeout: ${notifyResolved.timeoutSec === 0 ? 'disabled' : notifyResolved.timeoutSec + 's'}`)

    // Media store: downloads attachments as they arrive and serves them over
    // HTTP (tailnet-only by default) so consumers get a `mediaUrl` instead of
    // bytes in the webhook body. Off unless `media.enabled` is set.
    const mediaResolved = resolveMedia(config.media)
    let mediaStore: MediaStore | null = null
    let mediaServer: MediaServer | null = null
    let mediaServerError: string | undefined
    if (mediaResolved.enabled) {
      mediaStore = new MediaStore({
        media: mediaResolved,
        download: (raw) => client.downloadMedia(raw),
        onInfo: logInfo,
        onWarning: (msg) => console.error(`[warn] ${msg}`),
      })
      logInfo(
        `media: enabled dir=${mediaResolved.dir} types=[${mediaResolved.types.join(', ')}] retention=${mediaResolved.retentionHours > 0 ? mediaResolved.retentionHours + 'h' : 'forever'} maxFile=${mediaResolved.maxFileBytes > 0 ? mediaResolved.maxFileBytes + ' bytes' : 'unlimited'} inline<=${mediaResolved.inlineMaxBytes} flushWait=${mediaResolved.flushWaitSec}s`
      )
      logInfo(`media: baseUrl=${mediaResolved.baseUrl}${config.media?.baseUrl ? '' : ' (auto-detected; set media.baseUrl to pin it)'}`)
      if (mediaResolved.serve.enabled) {
        logInfo(
          `media: serving on ${mediaResolved.serve.host}:${mediaResolved.serve.port} allow=[${mediaResolved.serve.allowCidrs.join(', ')}]${mediaResolved.serve.token ? ' token=required' : ''}`
        )
        mediaServer = new MediaServer({
          media: mediaResolved,
          store: mediaStore,
          onInfo: logInfo,
          onWarning: (msg) => console.error(`[warn] ${msg}`),
        })
      } else {
        logInfo('media: HTTP server disabled (media.serve.enabled=false); files are only available via localPath')
      }
    } else {
      logInfo('media: disabled (set media.enabled=true to download attachments and serve them over HTTP)')
    }

    const errorAlertsResolved = resolveErrorAlerts(config.errorAlerts)
    const errorAlerter = new ErrorAlerter({
      errorAlerts: errorAlertsResolved,
      stateFile: defaultErrorAlertStatePath(configDir),
      onWarning: (msg) => console.error(`[warn] ${msg}`),
    })
    if (errorAlertsResolved.enabled) {
      const t = errorAlertsResolved.triggers
      const triggersList: string[] = []
      if (t.conflict) triggersList.push('conflict')
      if (t.loggedOut) triggersList.push('loggedOut')
      if (t.extendedDisconnectAfterSec !== null)
        triggersList.push(`extendedDisconnect(${t.extendedDisconnectAfterSec}s)`)
      if (t.dispatchFailuresAfter !== null)
        triggersList.push(`dispatchFailures(${t.dispatchFailuresAfter} consecutive)`)
      if (t.notLinked) triggersList.push('notLinked')
      logInfo(`error-alerts: enabled throttle=${errorAlertsResolved.throttleSec}s triggers=[${triggersList.join(', ')}]`)
      logInfo(`error-alerts log: ${errorAlertsResolved.logFile}`)
    } else {
      logInfo('error-alerts: disabled (no errorAlerts.command configured) — nothing will notify the operator on service issues')
    }

    const dispatcher = new Dispatcher({
      notify: notifyResolved,
      verbose,
      onWarning: (msg) => console.error(`[warn] ${msg}`),
      onInfo: logInfo,
    })

    let consecutiveDispatchFailures = 0
    const notifier = new Notifier({
      quietPeriodSec: notifyResolved.quietPeriodSec,
      groupQuietPeriodSec: notifyResolved.groupQuietPeriodSec,
      minIntervalSec: notifyResolved.minIntervalSec,
      groupMinIntervalSec: notifyResolved.groupMinIntervalSec,
      maxBufferedPerChat: notifyResolved.maxBufferedPerChat,
      dispatch: async (payload) => {
        // Give this batch's attachments a bounded chance to finish so the
        // payload carries `ready` instead of `pending`; never block on them.
        if (mediaStore && payload.mediaCount > 0) {
          await mediaStore.waitFor(payload.messages, mediaResolved.flushWaitSec * 1000)
        }
        const bytes = Buffer.byteLength(JSON.stringify(stripRawForSize(payload)), 'utf-8')
        const label = payload.chatName ? `"${payload.chatName}" (${payload.chatId})` : payload.chatId
        const skipReason = batchSkipReason(payload, notifyResolved.skipBatchWhen)
        if (skipReason) {
          logInfo(`skipped batch chat=${label} msgs=${payload.messageCount} reason=${skipReason}`)
          return
        }
        logInfo(
          `flushed batch chat=${label} msgs=${payload.messageCount} senders=${payload.senderCount} own=${payload.ownMessageCount} media=${payload.mediaCount} bytes=${bytes} id=${payload.deliveryId.slice(0, 8)}`
        )
        const result = await dispatcher.dispatch(payload)
        if (result) {
          logFlushResult(logInfo, result)
        }
        // The log is the delivery path for pull consumers: a batch that did
        // not reach it is lost to them. Publish it in the runtime state at
        // once (the connector reports it) and alert the operator.
        if (result && !result.logAppended) {
          syncRuntimeState()
          if (errorAlertsResolved.enabled) {
            void errorAlerter
              .fire(
                'logWriteFailed',
                `A message batch could not be written to the notification log (${notifyResolved.logFile}): ${result.logError ?? 'unknown error'}. Pull consumers will never see it. Check disk space and permissions.`,
                { failedAppends: dispatcher.logHealth().failedAppends }
              )
              .catch((err) => logInfo(`error-alert fire threw: ${formatError(err)}`))
          }
        }
        // Update dispatch-failure counter. 'disabled' mode never "fails" —
        // we only track real dispatches (spawnError, timeout, non-zero exit).
        const threshold = errorAlertsResolved.triggers.dispatchFailuresAfter
        if (result && result.mode !== 'disabled' && threshold !== null) {
          const failed = Boolean(
            result.spawnError || result.timedOut || (result.exitCode != null && result.exitCode !== 0)
          )
          if (failed) {
            consecutiveDispatchFailures++
            if (consecutiveDispatchFailures === threshold) {
              const detail = result.spawnError
                ? `spawn error: ${result.spawnError}`
                : result.timedOut
                  ? `timed out after ${result.elapsedMs}ms`
                  : `exit=${result.exitCode}`
              void errorAlerter
                .fire(
                  'dispatchFailures',
                  `${threshold} consecutive notify dispatches failed. Latest: ${detail}. Notifications are not reaching the agent.`,
                  {
                    consecutiveFailures: consecutiveDispatchFailures,
                    lastResult: {
                      mode: result.mode,
                      exitCode: result.exitCode,
                      signal: result.signal,
                      timedOut: result.timedOut,
                      spawnError: result.spawnError,
                      stderrPreview: result.stderrPreview,
                    },
                  }
                )
                .catch((err) => logInfo(`error-alert fire threw: ${formatError(err)}`))
            }
          } else {
            if (consecutiveDispatchFailures >= threshold) {
              logInfo(`dispatch recovered after ${consecutiveDispatchFailures} failure(s)`)
            }
            consecutiveDispatchFailures = 0
          }
        }
      },
      onError: (err, ctx) => console.error(`[warn] notifier error in ${ctx}: ${formatError(err)}`),
    })

    const startedAt = Date.now()
    const syncRuntimeState = () => {
      const media: RuntimeState['media'] = mediaResolved.enabled
        ? {
            enabled: true,
            dir: mediaResolved.dir,
            baseUrl: mediaResolved.baseUrl,
            serving: Boolean(mediaServer?.listening),
            address: mediaServer?.address() ?? null,
            error: mediaServerError,
          }
        : { enabled: false, dir: mediaResolved.dir, baseUrl: mediaResolved.baseUrl, serving: false, address: null }
      writeRuntimeState(runtimeStatePath, {
        pid: process.pid,
        startedAt,
        updatedAt: Date.now(),
        connectionState: client.getConnectionState(),
        lastActivityAt: client.getLastActivityAt(),
        reconnectAttempts: client.getReconnectAttempts(),
        media,
        log: dispatcher.logHealth(),
      })
    }
    syncRuntimeState()

    // Bring the media server up. A bind failure (port taken, address not
    // yet assigned) is retried every 30s rather than taking the monitor down.
    let mediaServerRetry: NodeJS.Timeout | null = null
    const startMediaServer = async () => {
      if (!mediaServer || mediaServer.listening) return
      try {
        const addr = await mediaServer.start()
        mediaServerError = undefined
        logInfo(`media: HTTP server listening on ${addr}; try: curl ${mediaResolved.baseUrl}/health`)
      } catch (err) {
        mediaServerError = formatError(err)
        console.error(`[warn] media: HTTP server failed to bind ${mediaResolved.serve.host}:${mediaResolved.serve.port}: ${mediaServerError} — retrying in 30s`)
        mediaServerRetry = setTimeout(() => void startMediaServer(), 30_000)
        mediaServerRetry.unref?.()
      }
      syncRuntimeState()
    }
    if (mediaStore) mediaStore.start()
    await startMediaServer()

    // Track time in non-connected state for the extendedDisconnect error alert.
    // We start "connected" optimistically because a freshly-started service
    // hasn't had a real opportunity to fail yet — the extended-disconnect
    // clock should start from the first time we're NOT connected.
    let lastConnectedAt = Date.now()
    let extendedDisconnectAlerted = false

    client.onConnection((state) => {
      logInfo(`connection: ${state}`)
      syncRuntimeState()

      if (state === 'connected') {
        lastConnectedAt = Date.now()
        extendedDisconnectAlerted = false
      }
      if (state === 'conflict' && errorAlertsResolved.triggers.conflict) {
        void errorAlerter
          .fire(
            'conflict',
            'WhatsApp Web stream conflict (status 440): another linked device has taken over this session slot. The monitor has stopped reconnecting until the competing session is closed. Please investigate and restart the service.',
            { reconnectAttempts: client.getReconnectAttempts() }
          )
          .catch((err) => logInfo(`error-alert fire threw: ${formatError(err)}`))
      }
      if (state === 'logged_out' && errorAlertsResolved.triggers.loggedOut) {
        void errorAlerter
          .fire(
            'loggedOut',
            'WhatsApp session logged out. The monitor cannot reconnect until the device is re-linked. Run `whatsapp-monitor link` on the host.',
            {}
          )
          .catch((err) => logInfo(`error-alert fire threw: ${formatError(err)}`))
      }
    })

    client.onReady(() => {
      logInfo('initial sync complete')
    })

    client.onMessage((msg) => {
      if (msg.fromMe && notifyResolved.skipOwnMessages) {
        logDebug(`skipping own message ${msg.id} in ${msg.chatId} (skipOwnMessages)`)
        return
      }
      logDebug(`message ${msg.id} in ${msg.chatId}${msg.fromMe ? ' (fromMe)' : ''}${msg.media ? ` media=${msg.media.mediaType}` : ''}`)
      if (msg.media) mediaStore?.enqueue(msg)
      notifier.push(msg)
    })

    // Liveness heartbeat: periodically log connection state + idle time so
    // the next silent-stop incident has a timeline in stderr/journal.
    const HEARTBEAT_MS = 5 * 60 * 1000
    const heartbeat = setInterval(() => {
      const state = client.getConnectionState()
      const idleMs = client.getIdleMs()
      const idleSec = Math.round(idleMs / 1000)
      logInfo(`heartbeat: state=${state} idleSince=${idleSec}s lastActivity=${new Date(client.getLastActivityAt()).toISOString()}`)
      syncRuntimeState()

      // Extended-disconnect check. Fires once per disconnect episode
      // (extendedDisconnectAlerted guard) + still throttled by the
      // ErrorAlerter layer — so a flapping connection can't machine-gun
      // alerts. Terminal states (conflict/logged_out) have their own error
      // alerts and are excluded here to avoid double-alerting.
      const extendedThresholdSec = errorAlertsResolved.triggers.extendedDisconnectAfterSec
      if (
        extendedThresholdSec !== null &&
        !extendedDisconnectAlerted &&
        state !== 'connected' &&
        state !== 'conflict' &&
        state !== 'logged_out'
      ) {
        const disconnectedForSec = Math.round((Date.now() - lastConnectedAt) / 1000)
        if (disconnectedForSec >= extendedThresholdSec) {
          extendedDisconnectAlerted = true
          void errorAlerter
            .fire(
              'extendedDisconnect',
              `WhatsApp monitor has been disconnected for ${disconnectedForSec}s (threshold: ${extendedThresholdSec}s). Current state: ${state}. Reconnect attempts: ${client.getReconnectAttempts()}. The service is still trying but has not succeeded.`,
              {
                disconnectedForSec,
                thresholdSec: extendedThresholdSec,
                state,
                reconnectAttempts: client.getReconnectAttempts(),
              }
            )
            .catch((err) => logInfo(`error-alert fire threw: ${formatError(err)}`))
        }
      }
    }, HEARTBEAT_MS)
    if (heartbeat.unref) heartbeat.unref()

    let shuttingDown = false
    const shutdown = async (signal: string) => {
      if (shuttingDown) {
        logInfo(`received second ${signal}; exiting immediately`)
        process.exit(1)
      }
      shuttingDown = true
      logInfo(`received ${signal}, shutting down`)
      clearInterval(heartbeat)
      if (mediaServerRetry) clearTimeout(mediaServerRetry)
      try {
        await notifier.close()
        await dispatcher.shutdown({ drainTimeoutMs: 5000 })
      } catch (err) {
        console.error(`[warn] error during flush: ${formatError(err)}`)
      }
      try {
        await mediaServer?.close()
        await mediaStore?.close()
      } catch (err) {
        console.error(`[warn] error during media shutdown: ${formatError(err)}`)
      }
      try {
        await client.disconnect()
      } catch (err) {
        console.error(`[warn] error during disconnect: ${formatError(err)}`)
      }
      clearRuntimeState(runtimeStatePath)
      lock.release()
      process.exit(0)
    }

    // Best-effort cleanup on unexpected exit paths (uncaught throws, etc.).
    // The signal handlers above are the primary path; these are safety nets.
    process.on('exit', () => {
      clearRuntimeState(runtimeStatePath)
      lock.release()
    })

    process.on('SIGINT', () => {
      void shutdown('SIGINT')
    })
    process.on('SIGTERM', () => {
      void shutdown('SIGTERM')
    })

    logInfo('connecting to WhatsApp...')
    try {
      await client.connect()
    } catch (err) {
      // Initial connect failed (e.g. transient network error). The client's
      // reconnect machinery only fires off `connection.update: close`, which
      // won't happen if we never got that far — retry here until we succeed,
      // so the service stays persistent instead of exiting.
      logInfo(`initial connect failed: ${formatError(err)} — will retry`)
      const attemptReconnect = async () => {
        if (shuttingDown) return
        try {
          await client.connect()
          logInfo('connected after initial-connect retry')
        } catch (e) {
          logInfo(`initial-connect retry failed: ${formatError(e)} — retrying in 10s`)
          setTimeout(() => void attemptReconnect(), 10_000).unref?.()
        }
      }
      setTimeout(() => void attemptReconnect(), 5_000).unref?.()
    }
  })

function logFlushResult(log: (msg: string) => void, result: DispatchResult): void {
  if (result.mode === 'disabled') {
    log(`notify logged only (mode=disabled) elapsed=${result.elapsedMs}ms`)
    return
  }
  if (result.spawnError) {
    log(`notify spawn failed: ${result.spawnError}`)
    return
  }
  if (result.timedOut) {
    log(`notify timed out elapsed=${result.elapsedMs}ms`)
    return
  }
  if (result.mode === 'webhook') {
    log(
      `notify webhook http=${result.httpStatus ?? '?'} elapsed=${result.elapsedMs}ms bytes=${result.bytesWritten}${result.attempts > 1 ? ` attempts=${result.attempts}` : ''}`
    )
    return
  }
  const exitLabel = result.signal ? `signal=${result.signal}` : `exit=${result.exitCode ?? '?'}`
  log(`notify ${exitLabel} elapsed=${result.elapsedMs}ms`)
}

/** Why a batch carries no signal worth a consumer wake-up, or null to dispatch it. */
function batchSkipReason(
  payload: NotificationPayload,
  rules: { onlyOwnMessages: boolean; noText: boolean }
): string | null {
  if (rules.onlyOwnMessages && payload.messageCount > 0 && payload.ownMessageCount === payload.messageCount) {
    return 'onlyOwnMessages'
  }
  if (rules.noText) {
    const noSignal = payload.messages.every((m) => {
      if (m.type === 'reaction') return true
      // A stored (or in-flight) attachment is signal even without a caption:
      // the consumer can fetch it via mediaUrl.
      if (m.media && (m.media.mediaStatus === 'ready' || m.media.mediaStatus === 'pending')) return false
      return m.type === 'sticker' || !m.text || m.text.trim() === ''
    })
    if (noSignal) return 'noText'
  }
  return null
}

/** Size estimate for the log line without the Baileys proto inflating it. */
function stripRawForSize(payload: NotificationPayload): NotificationPayload {
  return { ...payload, messages: payload.messages.map(({ rawMessage: _raw, ...rest }) => rest as NotificationPayload['messages'][number]) }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}
