import { Command } from 'commander'
import {
  loadConfig,
  addToAllowlist,
  removeFromAllowlist,
  setAllowAll,
  addToMuteList,
  removeFromMuteList,
  getConfigPath,
} from '../../config.js'

export const configCommand = new Command('config')
  .description('Manage allowlist configuration')

configCommand
  .command('list')
  .description('Show current configuration')
  .action(async () => {
    const config = await loadConfig()

    console.log('\nWhatsApp Monitor Configuration')
    console.log('─'.repeat(50))
    console.log(`\nConfig file: ${getConfigPath()}`)
    console.log(`Auth directory: ${config.authDir}`)
    if (config.allowAll) {
      console.log('\nAllow all: ON — every group and DM is monitored; the lists below are ignored')
      console.log('  (status updates, broadcast lists and newsletters are still excluded)')
    }
    console.log('\nAllowed Groups:')
    if (config.allowedGroups.length === 0) {
      console.log('  (none)')
    } else {
      for (const id of config.allowedGroups) {
        console.log(`  - ${id}`)
      }
    }
    console.log('\nAllowed Contacts:')
    if (config.allowedContacts.length === 0) {
      console.log('  (none)')
    } else {
      for (const id of config.allowedContacts) {
        console.log(`  - ${id}`)
      }
    }
    console.log('\nMuted chats (never forwarded, even with allow-all):')
    if (config.mutedChats.length === 0) {
      console.log('  (none)')
    } else {
      for (const id of config.mutedChats) {
        console.log(`  - ${id}`)
      }
    }
    if (config.respectPhoneMute) console.log('  + chats muted in WhatsApp on the phone (respectPhoneMute)')
    console.log('')
  })

configCommand
  .command('mute <id>')
  .description('Never forward this chat, even with allow-all on (group, contact or @lid id)')
  .action(async (id: string) => {
    try {
      await addToMuteList(id)
      console.log(`Muted ${id}. Restart \`whatsapp-monitor run\` to apply.`)
    } catch (error) {
      console.error(`Error: ${(error as Error).message}`)
      process.exit(1)
    }
  })

configCommand
  .command('unmute <id>')
  .description('Remove a chat from the mute list')
  .action(async (id: string) => {
    await removeFromMuteList(id)
    console.log(`Unmuted ${id}. Restart \`whatsapp-monitor run\` to apply.`)
  })

configCommand
  .command('add <id>')
  .description('Add a group or contact to the allowlist')
  .action(async (id: string) => {
    try {
      await addToAllowlist(id)
      console.log(`Added ${id} to allowlist`)
    } catch (error) {
      console.error(`Error: ${(error as Error).message}`)
      process.exit(1)
    }
  })

configCommand
  .command('allow-all <on|off>')
  .description('Monitor every group and DM instead of an explicit allowlist (on/off)')
  .action(async (value: string) => {
    const v = value.trim().toLowerCase()
    if (v !== 'on' && v !== 'off') {
      console.error(`Error: expected "on" or "off" (got ${JSON.stringify(value)})`)
      process.exit(1)
    }
    try {
      await setAllowAll(v === 'on')
    } catch (error) {
      console.error(`Error: ${(error as Error).message}`)
      process.exit(1)
    }
    console.log(
      v === 'on'
        ? 'Allow-all enabled: every group and DM will be monitored. Restart `whatsapp-monitor run` to apply.'
        : 'Allow-all disabled: back to the explicit allowlist. Restart `whatsapp-monitor run` to apply.'
    )
  })

configCommand
  .command('remove <id>')
  .description('Remove a group or contact from the allowlist')
  .action(async (id: string) => {
    await removeFromAllowlist(id)
    console.log(`Removed ${id} from allowlist`)
  })
