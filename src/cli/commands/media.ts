import { Command } from 'commander'
import { loadConfig, resolveMedia } from '../../config.js'
import { MediaStore, type MediaRecord } from '../../media-store.js'
import { formatTimestamp } from '../utils.js'

const mediaCommand = new Command('media').description('Inspect the attachment store (see media.* in config.json)')

async function openStore(): Promise<MediaStore> {
  const config = await loadConfig()
  const media = resolveMedia(config.media)
  return new MediaStore({
    media,
    download: async () => {
      throw new Error('the media CLI does not download; downloads happen inside `run`')
    },
  })
}

mediaCommand
  .command('list')
  .description('List stored attachments, newest first')
  .option('-n, --limit <n>', 'Max entries to show', '50')
  .option('--json', 'Emit JSON')
  .action(async (options) => {
    const store = await openStore()
    const limit = Math.max(1, Number.parseInt(String(options.limit), 10) || 50)
    const recs = await store.list(limit)
    if (options.json) {
      console.log(JSON.stringify(recs.map((r) => ({ ...r, mediaUrl: store.urlFor(r.mediaId), localPath: r.file ? store.filePath(r) : undefined })), null, 2))
      return
    }
    const config = await loadConfig()
    const media = resolveMedia(config.media)
    console.log(`\nMedia store: ${media.dir}${media.enabled ? '' : '  (media.enabled is false — nothing new will be stored)'}`)
    console.log(`Base URL:    ${media.baseUrl}\n`)
    if (recs.length === 0) {
      console.log('  (empty)')
      return
    }
    for (const r of recs) console.log(describe(r, store))
    console.log('')
  })

mediaCommand
  .command('show <mediaId>')
  .description('Show one attachment record (metadata, local path, URL)')
  .option('--json', 'Emit JSON')
  .action(async (mediaId: string, options) => {
    const store = await openStore()
    const rec = await store.lookup(mediaId.toLowerCase())
    if (!rec) {
      console.error(`no record for media id ${mediaId} (mediaStatus=missing)`)
      process.exit(1)
    }
    const out = { ...rec, mediaUrl: store.urlFor(rec.mediaId), localPath: rec.file ? store.filePath(rec) : undefined }
    if (options.json) {
      console.log(JSON.stringify(out, null, 2))
      return
    }
    for (const [k, v] of Object.entries(out)) {
      if (v === undefined) continue
      const shown = k === 'timestamp' || k === 'storedAt' || k === 'expiresAt' ? `${v}  (${formatTimestamp(Number(v))})` : String(v)
      console.log(`${k.padEnd(14)} ${shown}`)
    }
  })

mediaCommand
  .command('sweep')
  .description('Delete files past their retention window now (run does this every 10 minutes)')
  .action(async () => {
    const store = await openStore()
    const { expired, removed } = await store.sweep()
    console.log(`expired ${expired} file(s), removed ${removed} stale record(s)`)
  })

function describe(r: MediaRecord, store: MediaStore): string {
  const when = formatTimestamp(r.timestamp)
  const who = r.chatName ? `${r.chatName}` : r.chatId
  const size = r.size !== undefined ? formatBytes(r.size) : '?'
  const status = r.mediaStatus === 'ready' ? 'ready  ' : r.mediaStatus.padEnd(7)
  return `  ${status} ${r.mediaId}  ${r.mediaType.padEnd(8)} ${size.padStart(9)}  ${when}  ${who} — ${r.filename}\n          ${store.urlFor(r.mediaId)}${r.mediaError ? `\n          error: ${r.mediaError}` : ''}`
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

export { mediaCommand }
