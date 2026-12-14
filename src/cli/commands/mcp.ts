import { Command } from 'commander'
import { createRequire } from 'module'
import { randomBytes } from 'crypto'
import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { McpServer } from '../../mcp/server.js'
import { AllowList, FailureLimiter, type ParsedCidr, parseCidr, RotatingLog } from '../../mcp/guard.js'
import { CursorStore } from '../../mcp/batches.js'

const require = createRequire(import.meta.url)
const { version } = require('../../../package.json') as { version: string }

const CONFIG_DIR = join(homedir(), '.whatsapp-monitor')
const DEFAULT_KEY_FILE = join(CONFIG_DIR, 'mcp-key')
const MIN_KEY_LENGTH = 32
const DEFAULT_CONFIG_FILE = join(CONFIG_DIR, 'config.json')
const DEFAULT_NOTIFY_LOG = join(CONFIG_DIR, 'notifications.jsonl')
const DEFAULT_CURSOR_FILE = join(CONFIG_DIR, 'mcp-cursor.json')
const LAUNCHD_LABEL = 'com.whatsapp-monitor.mcp'

interface McpOptions {
  port: string
  host: string
  keyFile: string
  configFile: string
  logDir: string
  logFile: string
  cursorFile: string
}

/**
 * `mcp.allowCidrs` from config.json. Missing file or block = no allow-list.
 * A config that is present but unreadable, or a bad entry, is an error: an
 * address filter must not silently fall back to "everyone".
 */
function readAllowCidrs(configFile: string): ParsedCidr[] {
  if (!existsSync(configFile)) return []
  const parsed = JSON.parse(readFileSync(configFile, 'utf-8')) as { mcp?: { allowCidrs?: unknown } }
  const raw = parsed?.mcp?.allowCidrs
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('mcp.allowCidrs must be a list of address ranges')
  return raw.map((entry) => {
    const cidr = typeof entry === 'string' ? parseCidr(entry) : null
    if (!cidr) throw new Error(`mcp.allowCidrs: not an address range: ${JSON.stringify(entry)}`)
    return cidr
  })
}

/**
 * `whatsapp-monitor mcp` — read-only MCP endpoint for a Claude custom
 * connector. Runs as its own process beside `run`: it never connects to
 * WhatsApp, never takes the run lock, and only reads local state files.
 */
export const mcpCommand = new Command('mcp')
  .description('Serve a read-only MCP endpoint (status, new message batches, look-back at logged messages) on loopback, for use behind an HTTPS tunnel.')
  .option('--port <port>', 'TCP port to listen on', '8767')
  .option('--host <host>', 'Bind address (loopback only)', '127.0.0.1')
  .option('--key-file <path>', 'File holding the API key (mode 0600)', DEFAULT_KEY_FILE)
  .option('--config-file <path>', 'Config file to read the optional mcp.allowCidrs list from', DEFAULT_CONFIG_FILE)
  .option('--log-dir <dir>', 'Where mcp-access.log and mcp-refused.log are written', CONFIG_DIR)
  .option('--log-file <path>', 'The monitor\'s notification log (JSONL) that get_new_batches reads', DEFAULT_NOTIFY_LOG)
  .option('--cursor-file <path>', 'Where the saved read position is kept', DEFAULT_CURSOR_FILE)
  .action(async (options: McpOptions) => {
    const log = (msg: string) => console.error(`[mcp ${new Date().toISOString()}] ${msg}`)

    const port = Number.parseInt(options.port, 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error(`Invalid --port: ${options.port}`)
      process.exit(1)
    }
    if (!['127.0.0.1', '::1', 'localhost'].includes(options.host)) {
      console.error('Refusing to bind a non-loopback address. This server must sit behind an HTTPS tunnel.')
      process.exit(1)
    }

    // No key, no server. The key never comes from a flag (it would show in `ps`).
    let key: string
    try {
      const st = statSync(options.keyFile)
      if ((st.mode & 0o077) !== 0) {
        console.error(`Key file ${options.keyFile} is readable by others. Fix with: chmod 600 ${options.keyFile}`)
        process.exit(1)
      }
      key = readFileSync(options.keyFile, 'utf-8').trim()
    } catch {
      console.error(`No API key: cannot read ${options.keyFile}. Refusing to start.`)
      process.exit(1)
    }
    if (key.length < MIN_KEY_LENGTH) {
      console.error(`API key in ${options.keyFile} is shorter than ${MIN_KEY_LENGTH} characters. Refusing to start.`)
      process.exit(1)
    }

    let allowCidrs: ParsedCidr[]
    try {
      allowCidrs = readAllowCidrs(options.configFile)
    } catch (err) {
      console.error(`Cannot read the allow-list from ${options.configFile}: ${err instanceof Error ? err.message : String(err)}. Refusing to start.`)
      process.exit(1)
    }

    // The read position for get_new_batches. First start: created at the end of
    // the log as it is now, so the pull starts with what is logged from now on.
    // (The look-back tools read the whole log file regardless of this.)
    let cursor: CursorStore
    try {
      const opened = CursorStore.open(options.cursorFile, options.logFile)
      cursor = opened.store
      log(`cursor ${opened.created ? 'created at the end of the current log' : 'loaded'}: position ${cursor.current} (${options.cursorFile})`)
    } catch (err) {
      console.error(`Cannot use the cursor file ${options.cursorFile}: ${err instanceof Error ? err.message : String(err)}. Refusing to start.`)
      process.exit(1)
    }

    const accessLog = new RotatingLog(join(options.logDir, 'mcp-access.log'))
    const refusedLog = new RotatingLog(join(options.logDir, 'mcp-refused.log'))

    const server = new McpServer({
      host: options.host,
      port,
      key,
      log,
      accessLog: (msg) => accessLog.write(msg),
      refusedLog: (msg) => refusedLog.write(msg),
      allowList: new AllowList(allowCidrs),
      limiter: new FailureLimiter(),
      cursor,
      sources: {
        version,
        serverStartedAt: Date.now(),
        runtimeStatePath: join(CONFIG_DIR, 'runtime-state.json'),
        logFile: options.logFile,
        mediaDir: join(CONFIG_DIR, 'media'),
      },
    })

    try {
      const addr = await server.start()
      log(
        `listening on ${addr} (path /mcp, tools: get_status get_new_batches commit_cursor list_chats get_messages search_messages, key file: ${options.keyFile}, ` +
          `allow-list: ${allowCidrs.length > 0 ? `${allowCidrs.length} range(s)` : 'off'}, logs: ${options.logDir}/mcp-{access,refused}.log)`,
      )
    } catch (err) {
      console.error(`Failed to listen on ${options.host}:${port}: ${err instanceof Error ? err.message : String(err)}`)
      process.exit(1)
    }

    const shutdown = (signal: string) => {
      log(`received ${signal}, shutting down`)
      void server.close().then(() => process.exit(0))
    }
    process.on('SIGINT', () => shutdown('SIGINT'))
    process.on('SIGTERM', () => shutdown('SIGTERM'))
  })

/**
 * `whatsapp-monitor mcp rotate-key` — replace the API key. The new key is
 * written to the key file and never printed. A running server keeps the old
 * key until it is restarted.
 */
mcpCommand
  .command('rotate-key')
  .description('Replace the API key in the key file (never printed). Restart the server afterwards.')
  .action(() => {
    // `--key-file` is declared on the parent, which also picks it up after the subcommand name.
    const keyFile = (mcpCommand.opts() as McpOptions).keyFile
    const tmp = join(dirname(keyFile), `.mcp-key.${process.pid}.tmp`)
    try {
      // 32 random bytes (256 bits), base64url: 43 characters.
      writeFileSync(tmp, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' })
      chmodSync(tmp, 0o600)
      renameSync(tmp, keyFile)
    } catch (err) {
      console.error(`Could not replace the key in ${keyFile}: ${err instanceof Error ? err.message : String(err)}`)
      process.exit(1)
    }
    console.log(`New key written to ${keyFile} (not shown). The old key is gone from the file.`)
    console.log('The running server still accepts the OLD key until it restarts. Next:')
    console.log(`  1. Restart the server:  launchctl kickstart -k gui/$(id -u)/${LAUNCHD_LABEL}`)
    console.log(`  2. Copy the new key:    tr -d '\\n' < ${keyFile} | pbcopy`)
    console.log('  3. Paste it into the connector\'s API key field in Claude. Until then the connector is refused.')
  })
