import { Command } from 'commander'
import { rm } from 'fs/promises'
import { existsSync, readdirSync } from 'fs'
import { createClient, displayQR } from '../utils.js'
import { loadConfig, hasExistingAuth } from '../../config.js'

export const linkCommand = new Command('link')
  .description('Link WhatsApp account')
  .option('--qr', 'Link via QR code (default)')
  .option('--code', 'Link via pairing code (for agent use)')
  .option('--phone <number>', 'Phone number in E.164 format without + (required with --code)')
  .option('--name <name>', 'Device name shown in WhatsApp (default: whatsapp-monitor)')
  .option('--reset', 'Reset existing auth before linking')
  .option('-v, --verbose', 'Enable verbose debug output')
  .action(async (options: { qr?: boolean; code?: boolean; phone?: string; name?: string; reset?: boolean; verbose?: boolean }) => {
    // Validate mutually exclusive options
    if (options.qr && options.code) {
      console.error('Error: --qr and --code are mutually exclusive')
      process.exit(1)
    }

    // --code requires --phone
    if (options.code && !options.phone) {
      console.error('Error: --code requires --phone <number>')
      console.error('Example: whatsapp-monitor link --code --phone 12345678901')
      process.exit(1)
    }

    // Validate phone number format if provided
    if (options.phone && !/^\d{7,15}$/.test(options.phone)) {
      console.error('Error: Phone number must be 7-15 digits in E.164 format without the + sign')
      console.error('Example: 12345678901 (country code + number)')
      process.exit(1)
    }

    const config = await loadConfig()

    // Handle --reset: delete auth dir silently
    if (options.reset && existsSync(config.authDir)) {
      await rm(config.authDir, { recursive: true })
    }

    // Check for existing credentials (after potential reset).
    if (hasExistingAuth(config.authDir)) {
      if (isPairingIncomplete(config.authDir)) {
        console.error('Error: a previous linking attempt never completed (creds saved, but no session keys).')
        console.error('WhatsApp will not accept those keys again. Start over with:')
        console.error('  whatsapp-monitor link --reset')
        process.exit(1)
      }
      console.error('Error: Existing authentication found.')
      console.error('To link a new device, either:')
      console.error('  - Use --reset flag: whatsapp-monitor link --reset ...')
      console.error('  - Or reset manually: whatsapp-monitor reset')
      process.exit(1)
    }

    // Determine mode: --code for pairing code, otherwise QR (default)
    if (options.code) {
      await linkWithPairingCode(options.phone!, options.name, options.verbose)
    } else {
      await linkWithQR(config.authDir, options.name, options.verbose)
    }
  })

/**
 * A pairing that died between the QR scan and the post-scan restart leaves
 * creds.json behind with no session/app-state keys next to it. (Baileys'
 * `creds.registered` can't be used: the QR flow never sets it.)
 */
function isPairingIncomplete(authDir: string): boolean {
  try {
    const entries = readdirSync(authDir)
    return !entries.some((f) => f.startsWith('session-') || f.startsWith('app-state-sync-key-'))
  } catch {
    return false
  }
}

async function linkWithPairingCode(phoneNumber: string, deviceName?: string, verbose?: boolean): Promise<void> {
  console.log('Requesting pairing code...')
  console.log(`Phone number: ${phoneNumber}\n`)

  const { client } = await createClient({ browserName: deviceName, verbose })

  let pairingCodeRequested = false

  client.onQR(async () => {
    // QR event indicates we're ready to request a pairing code
    if (!pairingCodeRequested) {
      pairingCodeRequested = true
      try {
        const code = await client.requestPairingCode(phoneNumber)
        console.log('\n========================================')
        console.log('           PAIRING CODE')
        console.log('========================================')
        console.log(`\n           ${code}\n`)
        console.log('========================================\n')
        console.log('Enter this code in WhatsApp on your phone:')
        console.log('1. Open WhatsApp')
        console.log('2. Go to Settings > Linked Devices > Link a Device')
        console.log('3. Tap "Link with phone number instead"')
        console.log('4. Enter the pairing code above\n')
        console.log('Waiting for you to enter the code...')
      } catch (err) {
        console.error('Failed to request pairing code:', err instanceof Error ? err.message : err)
        process.exit(1)
      }
    }
  })

  client.onConnection((state) => {
    if (state === 'connected') {
      console.log('\nConnected! Waiting for sync to complete...')
    } else if (state === 'logged_out') {
      console.log('Session expired or invalid. Please try again.')
      process.exit(1)
    } else if (state === 'disconnected') {
      // Only show this if we already displayed the code
      if (pairingCodeRequested) {
        console.log('Disconnected. Reconnecting...')
      }
    }
  })

  // Wait for full sync completion, then for WhatsApp to confirm the device
  // registration (the phone shows "Logging in…" until then), before exiting.
  client.onReady(() => {
    void finishLinking(client)
  })

  await client.connect()

  process.on('SIGINT', async () => {
    console.log('\nDisconnecting...')
    await client.disconnect()
    process.exit(0)
  })
}

const MAX_AUTO_RESTARTS = 2
const HANDSHAKE_WAIT_MS = 90_000
// After the notification backlog is drained Baileys runs the app-state
// resync the phone is waiting on; give that time to finish before we drop.
const POST_HANDSHAKE_GRACE_MS = 10_000

let finishing = false

async function finishLinking(client: {
  isRegistered: () => boolean
  hasDrainedPendingNotifications: () => boolean
  disconnect: () => Promise<void>
}): Promise<void> {
  if (finishing) return
  finishing = true
  console.log('\nConnected and synced. Finishing the handshake with your phone...')
  console.log('(Your phone shows "Logging in…" until this completes — keep WhatsApp open.)')
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const done = () => client.isRegistered() || client.hasDrainedPendingNotifications()
  const deadline = Date.now() + HANDSHAKE_WAIT_MS
  while (!done() && Date.now() < deadline) {
    await sleep(500)
  }
  if (done()) {
    await sleep(POST_HANDSHAKE_GRACE_MS)
    console.log('\nSuccessfully linked to WhatsApp!')
    console.log('Your session has been saved. You can now use other commands.')
  } else {
    console.log('\nLinked, but the handshake did not complete within 90s.')
    console.log('The session is saved. If your phone is still on "Logging in…", start the service')
    console.log('(`whatsapp-monitor run`) — it usually completes on the next connection.')
  }
  await client.disconnect().catch(() => {})
  process.exit(0)
}

async function linkWithQR(authDir: string, deviceName?: string, verbose?: boolean): Promise<void> {
  console.log('Starting WhatsApp connection...')
  console.log('Scan the QR code with your WhatsApp app\n')

  const { client } = await createClient({ browserName: deviceName, verbose })
  let autoRestarts = 0

  client.onQR((qr) => {
    displayQR(qr)
  })

  client.onConnection((state) => {
    if (state === 'connected') {
      console.log('\nConnected! Waiting for sync to complete...')
      console.log('(Keep WhatsApp open on your phone until this finishes)')
    } else if (state === 'logged_out') {
      // During linking, a 401 means WhatsApp rejected the keys on disk —
      // typically a pairing that never finished its post-scan restart.
      // The client stops reconnecting on logged_out, so start over here
      // with a clean auth dir and a fresh QR rather than exiting.
      if (autoRestarts >= MAX_AUTO_RESTARTS) {
        console.error('\nWhatsApp rejected the pairing repeatedly. Try again: whatsapp-monitor link --reset')
        process.exit(1)
      }
      autoRestarts++
      console.log('\nWhatsApp rejected the saved pairing (401). Starting over with a fresh QR code...\n')
      void (async () => {
        try {
          await rm(authDir, { recursive: true, force: true })
          await client.connect()
        } catch (err) {
          console.error('Failed to restart linking:', err instanceof Error ? err.message : err)
          process.exit(1)
        }
      })()
    } else if (state === 'disconnected') {
      console.log('Disconnected. Reconnecting...')
    }
  })

  // Wait for full sync completion, then for WhatsApp to confirm the device
  // registration (the phone shows "Logging in…" until then), before exiting.
  client.onReady(() => {
    void finishLinking(client)
  })

  await client.connect()

  // Keep the process running
  process.on('SIGINT', async () => {
    console.log('\nDisconnecting...')
    await client.disconnect()
    process.exit(0)
  })
}
