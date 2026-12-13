import { Command } from 'commander'
import { createRequire } from 'module'
import { readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { McpServer } from '../../mcp/server.js'

const require = createRequire(import.meta.url)
const { version } = require('../../../package.json') as { version: string }

const CONFIG_DIR = join(homedir(), '.whatsapp-monitor')
const DEFAULT_KEY_FILE = join(CONFIG_DIR, 'mcp-key')
const MIN_KEY_LENGTH = 32

/**
 * `whatsapp-monitor mcp` — read-only MCP endpoint for a Claude custom
 * connector. Runs as its own process beside `run`: it never connects to
 * WhatsApp, never takes the run lock, and only reads local state files.
 */
export const mcpCommand = new Command('mcp')
  .description('Serve a read-only MCP endpoint (status only) on loopback, for use behind an HTTPS tunnel.')
  .option('--port <port>', 'TCP port to listen on', '8767')
  .option('--host <host>', 'Bind address (loopback only)', '127.0.0.1')
  .option('--key-file <path>', 'File holding the API key (mode 0600)', DEFAULT_KEY_FILE)
  .action(async (options: { port: string; host: string; keyFile: string }) => {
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

    const server = new McpServer({
      host: options.host,
      port,
      key,
      log,
      sources: {
        version,
        serverStartedAt: Date.now(),
        runtimeStatePath: join(CONFIG_DIR, 'runtime-state.json'),
        logFile: join(CONFIG_DIR, 'notifications.jsonl'),
        mediaDir: join(CONFIG_DIR, 'media'),
      },
    })

    try {
      const addr = await server.start()
      log(`listening on ${addr} (path /mcp, tools: get_status, key file: ${options.keyFile})`)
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
