// Tests for the pull path: the notification log writer and the MCP cursor.
// Run with `npm test` (builds first; the tests import from dist/).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CursorStore, readNewBatches, commitCursor } from '../dist/mcp/batches.js'
import { monitorHealth } from '../dist/mcp/status.js'
import { Dispatcher } from '../dist/dispatcher.js'

const dir = () => mkdtempSync(join(tmpdir(), 'wam-pull-'))
const line = (i, text = `hello ${i}`) =>
  `${JSON.stringify({ deliveryId: `d${i}`, chatId: 'c', messageCount: 1, messages: [{ id: `m${i}`, text, fromMe: false, rawMessage: { secret: 1 } }], localPath: '/x' })}\n`
const ids = (r) => r.batches.map((b) => b.deliveryId)
const fresh = (initial = '') => {
  const d = dir()
  const log = join(d, 'n.jsonl')
  const cur = join(d, 'c.json')
  if (initial !== null) writeFileSync(log, initial)
  return { log, cur, store: CursorStore.open(cur, log).store }
}
const code = (c) => (err) => err.code === c

test('history before the cursor is never served; new batches are', async () => {
  const { log, store } = fresh(line(1) + line(2))
  assert.deepEqual(ids(await readNewBatches(log, store)), [])
  appendFileSync(log, line(3))
  const r = await readNewBatches(log, store)
  assert.deepEqual(ids(r), ['d3'])
  assert.equal(r.batches[0].messages[0].rawMessage, undefined)
  assert.equal(r.batches[0].localPath, undefined)
})

test('paging, commit, and commit never moving backwards', async () => {
  const { log, cur, store } = fresh()
  for (let i = 0; i < 5; i++) appendFileSync(log, line(i))
  const p1 = await readNewBatches(log, store, { limit: 2 })
  assert.deepEqual([ids(p1), p1.hasMore], [['d0', 'd1'], true])
  const p2 = await readNewBatches(log, store, { from: Number(p1.nextCursor), limit: 10 })
  assert.deepEqual([ids(p2), p2.hasMore], [['d2', 'd3', 'd4'], false])
  assert.deepEqual(ids(await readNewBatches(log, store, { limit: 2 })), ['d0', 'd1'], 'uncommitted call repeats')
  assert.equal((await commitCursor(log, store, p2.nextCursor)).moved, true)
  assert.equal((await commitCursor(log, store, p1.nextCursor)).moved, false)
  assert.deepEqual(ids(await readNewBatches(log, store)), [])
  await assert.rejects(readNewBatches(log, store, { from: Number(p1.nextCursor) }), code('cursor-behind-saved'))
  // a restart loads the same position
  assert.equal(CursorStore.open(cur, log).store.current, Number(p2.nextCursor))
})

test('a half-written last line is not served until it is complete', async () => {
  const { log, store } = fresh()
  appendFileSync(log, line(1) + line(2).slice(0, 20))
  const r = await readNewBatches(log, store)
  assert.deepEqual([ids(r), r.hasMore], [['d1'], false])
  appendFileSync(log, line(2).slice(20))
  assert.deepEqual(ids(await readNewBatches(log, store, { from: Number(r.nextCursor) })), ['d2'])
})

test('cursor created while a line is being written starts at that line', async () => {
  const { log, store } = fresh(line(1) + line(2).slice(0, 30))
  appendFileSync(log, line(2).slice(30) + line(3))
  assert.deepEqual(ids(await readNewBatches(log, store)), ['d2', 'd3'])
})

test('commit rejects positions that are not line starts or past the end', async () => {
  const { log, store } = fresh()
  appendFileSync(log, line(1))
  await assert.rejects(commitCursor(log, store, '5'), code('cursor-not-on-line-boundary'))
  await assert.rejects(commitCursor(log, store, '99999'), code('cursor-past-end'))
  await assert.rejects(commitCursor(log, store, 'abc'), code('bad-cursor'))
})

test('invalid lines are passed over and counted', async () => {
  const { log, store } = fresh()
  appendFileSync(log, `${line(1)}not json\n\n${line(2)}`)
  const r = await readNewBatches(log, store)
  assert.deepEqual([ids(r), r.skippedLines], [['d1', 'd2'], 1])
})

test('a line bigger than the read window is served alone, shortened, and does not block', async () => {
  const { log, store } = fresh()
  appendFileSync(log, line(1, 'y'.repeat(5 * 1024 * 1024)) + line(2))
  const r = await readNewBatches(log, store)
  assert.deepEqual([ids(r), r.hasMore], [['d1'], true])
  assert.equal(r.batches[0].truncated, true)
  assert.ok(JSON.stringify(r.batches[0]).length <= 90_000)
  assert.deepEqual(ids(await readNewBatches(log, store, { from: Number(r.nextCursor) })), ['d2'])
})

test('a big line that is still being written gives an empty result, not an error', async () => {
  const { log, store } = fresh()
  appendFileSync(log, line(1, 'y'.repeat(5 * 1024 * 1024)).slice(0, -1))
  const r = await readNewBatches(log, store)
  assert.deepEqual([r.count, r.hasMore, r.nextCursor], [0, false, '0'])
})

test('a replaced log is refused, whether it is smaller, longer, or lands on a line start', async () => {
  // smaller
  let t = fresh(line(1) + line(2))
  writeFileSync(t.log, line(9))
  await assert.rejects(readNewBatches(t.log, t.store), code('log-smaller-than-cursor'))
  // longer, offset inside a line
  t = fresh(line(1) + line(2))
  writeFileSync(t.log, line(10, 'a much longer text than before') + line(11) + line(12))
  await assert.rejects(readNewBatches(t.log, t.store), code('log-replaced'))
  // longer, and the old offset happens to be a line start: only the anchor can tell
  t = fresh(line(1) + line(2))
  writeFileSync(t.log, line(7) + line(8) + line(9))
  await assert.rejects(readNewBatches(t.log, t.store), code('log-replaced'))
  await assert.rejects(commitCursor(t.log, t.store, String(statSync(t.log).size)), code('log-replaced'))
})

test('a cursor file from before anchors still loads, and gets an anchor at the next commit', async () => {
  const d = dir()
  const log = join(d, 'n.jsonl')
  const cur = join(d, 'c.json')
  writeFileSync(log, line(1))
  writeFileSync(cur, JSON.stringify({ offset: statSync(log).size, updatedAt: 'x' }))
  const { store, created } = CursorStore.open(cur, log)
  assert.equal(created, false)
  assert.equal(store.anchor, null)
  appendFileSync(log, line(2))
  const r = await readNewBatches(log, store)
  assert.deepEqual(ids(r), ['d2'])
  await commitCursor(log, store, r.nextCursor)
  assert.match(JSON.parse(readFileSync(cur, 'utf-8')).anchor, /^[0-9a-f]{64}$/)
})

test('no log file yet: cursor starts at 0 and the first batch is served', async () => {
  const { log, store } = fresh(null)
  assert.equal(store.current, 0)
  assert.equal((await readNewBatches(log, store)).count, 0)
  writeFileSync(log, line(1))
  assert.deepEqual(ids(await readNewBatches(log, store)), ['d1'])
})

const notify = (logFile) => ({ mode: 'disabled', logFile, includeRaw: false, maxBodyBytes: 0, timeoutSec: 5, retries: 0, retryBackoffSec: 0 })
const payload = (i) => ({ deliveryId: `d${i}`, chatId: `chat${i}`, messageCount: 1, messages: [{ id: `m${i}`, text: 'hi' }] })

test('writer: a torn last line never swallows the next batch', async () => {
  const d = dir()
  const log = join(d, 'n.jsonl')
  writeFileSync(log, line(1) + line(2).slice(0, 25))
  const disp = new Dispatcher({ notify: notify(log) })
  const results = await Promise.all([disp.dispatch(payload(3)), disp.dispatch(payload(4))])
  assert.ok(results.every((r) => r.logAppended))
  const store = CursorStore.open(join(d, 'c.json'), log).store
  // cursor is created at the end; read the whole file through a second store at 0
  writeFileSync(join(d, 'c0.json'), JSON.stringify({ offset: 0 }))
  const r = await readNewBatches(log, CursorStore.open(join(d, 'c0.json'), log).store)
  assert.deepEqual([ids(r).sort(), r.skippedLines], [['d1', 'd3', 'd4'], 1])
  assert.equal(store.current, statSync(log).size)
})

test('writer: a failed write is retried, then counted', async () => {
  const d = dir()
  writeFileSync(join(d, 'blocker'), 'x')
  const warnings = []
  const disp = new Dispatcher({ notify: notify(join(d, 'blocker', 'n.jsonl')), onWarning: (m) => warnings.push(m) })
  const r = await disp.dispatch(payload(1))
  assert.equal(r.logAppended, false)
  assert.equal(disp.logHealth().failedAppends, 1)
  assert.equal(warnings.length, 1)
})

test('monitor health: each problem is told apart from a quiet monitor', () => {
  const now = 1_000_000_000
  const live = (over = {}) => ({ pid: 1, startedAt: now, updatedAt: now, connectionState: 'connected', lastActivityAt: now, reconnectAttempts: 0, ...over })
  assert.deepEqual([monitorHealth(live(), now).ok, monitorHealth(live(), now).problem], [true, null])
  assert.equal(monitorHealth(null, now).problem, 'not-running')
  assert.equal(monitorHealth(live({ updatedAt: now - 16 * 60_000 }), now).problem, 'not-reporting')
  assert.equal(monitorHealth(live({ connectionState: 'logged_out' }), now).problem, 'logged-out')
  assert.equal(monitorHealth(live({ connectionState: 'conflict' }), now).problem, 'session-conflict')
  assert.equal(monitorHealth(live({ connectionState: 'connecting' }), now).problem, 'not-connected')
  assert.equal(monitorHealth(live({ log: { failedAppends: 2, lastFailedAt: now, lastOkAt: now - 5 } }), now).problem, 'log-write-failing')
  const recovered = monitorHealth(live({ log: { failedAppends: 2, lastFailedAt: now - 5, lastOkAt: now } }), now)
  assert.deepEqual([recovered.ok, recovered.failedLogWrites], [true, 2])
})

// ---- look-back tools (history.ts) -------------------------------------------
const T0 = Date.parse('2026-12-14T08:00:00Z')
const hline = (i, chatName, msgs, extra = {}) =>
  `${JSON.stringify({
    deliveryId: `h${i}`,
    chatId: `${chatName.toLowerCase().replace(/\W/g, '')}@x`,
    chatName,
    isGroup: false,
    messages: msgs.map((m, j) => ({ id: `h${i}-${j}`, timestamp: T0 + i * 60_000 + j * 1000, senderName: chatName, fromMe: false, type: 'text', rawMessage: { secret: 1 }, senderAlt: 'alt@lid', ...m })),
    localPath: '/x',
    ...extra,
  })}\n`
const texts = (r) => r.batches.flatMap((b) => b.messages.map((m) => m.text))
const historyLog = () =>
  hline(0, 'Shiran', [{ text: 'בוקר טוב' }, { text: 'הצעת מחיר לביטוח נסיעות: 480 ש"ח' }]) +
  hline(1, 'Family Group', [{ text: 'Dinner at 8?', senderName: 'Dana' }, { text: 'ok', senderName: 'Me', fromMe: true }], { isGroup: true }) +
  'not json\n' +
  hline(2, 'Shiran', [{ text: '', type: 'document', media: { mediaId: 'abc', mediaType: 'document', filename: 'Quote-Harel.pdf', localPath: '/secret', mediaUrl: 'http://x' } }]) +
  hline(3, 'Family Group', [{ text: 'Running late', senderName: 'Dana' }], { isGroup: true })

test('look-back: reads behind the cursor, never changes the cursor file, serves whitelisted fields only', async () => {
  const { readHistory, listChats } = await import('../dist/mcp/history.js')
  const { log, cur, store } = fresh(historyLog())
  const cursorBefore = readFileSync(cur)
  assert.equal((await readNewBatches(log, store)).count, 0, 'everything is behind the cursor')

  const all = await readHistory(log)
  assert.deepEqual([all.messageCount, all.hasMore, all.nextBefore, all.skippedLines], [6, false, null, 1])
  const doc = all.batches[2].messages[0]
  assert.deepEqual([doc.media.filename, doc.media.localPath, doc.media.mediaUrl, doc.rawMessage, doc.senderAlt], ['Quote-Harel.pdf', undefined, undefined, undefined, undefined])
  assert.equal(all.batches[0].localPath, undefined)
  assert.equal(all.batches[0].messages[0].time, '2026-12-14T08:00:00.000Z')

  const chats = await listChats(log)
  assert.deepEqual(chats.chats.map((c) => [c.chatName, c.messageCount]), [['Family Group', 3], ['Shiran', 3]])
  assert.deepEqual(readFileSync(cur), cursorBefore)
  assert.equal(store.current, statSync(log).size)
})

test('look-back: chat, sender, time range and word search', async () => {
  const { readHistory, listChats, parseTime } = await import('../dist/mcp/history.js')
  const { log } = fresh(historyLog())
  assert.deepEqual(texts(await readHistory(log, { chat: 'shir' })), ['בוקר טוב', 'הצעת מחיר לביטוח נסיעות: 480 ש"ח', ''])
  assert.deepEqual(texts(await readHistory(log, { chat: 'familygroup@x' })).length, 3)
  assert.deepEqual(texts(await readHistory(log, { sender: 'dana' })), ['Dinner at 8?', 'Running late'])
  // Hebrew words in any order; the chat name counts as searchable text
  assert.deepEqual(texts(await readHistory(log, { query: 'ביטוח הצעת' })), ['הצעת מחיר לביטוח נסיעות: 480 ש"ח'])
  assert.deepEqual(texts(await readHistory(log, { query: 'shiran 480' })).length, 1)
  // an attachment is found by its file name
  assert.equal((await readHistory(log, { query: 'harel' })).batches[0].messages[0].media.filename, 'Quote-Harel.pdf')
  assert.equal((await readHistory(log, { query: 'nothing-like-this' })).messageCount, 0)
  // per-message time bounds, inclusive, with an offset
  const r = await readHistory(log, { since: parseTime('2026-12-14T10:00:01+02:00', 'since'), until: parseTime('2026-12-14T10:01:00+02:00', 'until') })
  assert.deepEqual(texts(r), ['הצעת מחיר לביטוח נסיעות: 480 ש"ח', 'Dinner at 8?'])
  assert.equal((await readHistory(log, { since: parseTime('2026-12-15', 'since') })).messageCount, 0)
  assert.equal((await readHistory(log, { until: parseTime('2026-12-14', 'until') })).messageCount, 6)
  assert.equal((await listChats(log, { query: 'fam' })).count, 1)
  assert.equal((await listChats(log, { since: T0 + 3 * 60_000 })).chats[0].messageCount, 1)
})

test('look-back: newest first, paging back with nextBefore, size cap, bad input', async () => {
  const { readHistory, parseTime, parseBefore } = await import('../dist/mcp/history.js')
  const { log } = fresh(historyLog())
  const p1 = await readHistory(log, { limit: 4 })
  assert.deepEqual([texts(p1), p1.hasMore], [['Dinner at 8?', 'ok', '', 'Running late'], true])
  const p2 = await readHistory(log, { limit: 4, before: parseBefore(p1.nextBefore) })
  assert.deepEqual([texts(p2), p2.hasMore, p2.nextBefore], [['בוקר טוב', 'הצעת מחיר לביטוח נסיעות: 480 ש"ח'], false, null])
  // the size cap drops the oldest and says so; one oversized message is shortened, not lost
  const small = await readHistory(log, { maxChars: 700 })
  assert.ok(small.hasMore && small.messageCount < 6 && texts(small).at(-1) === 'Running late')
  const big = fresh(hline(0, 'Shiran', [{ text: 'x'.repeat(300_000) }]))
  const one = await readHistory(big.log)
  assert.deepEqual([one.messageCount, one.batches[0].messages[0].textTruncated], [1, true])
  assert.ok(JSON.stringify(one).length <= 90_000)
  // a line still being written is not served; a missing log is an empty result
  appendFileSync(log, hline(4, 'Shiran', [{ text: 'half' }]).slice(0, -1))
  assert.equal((await readHistory(log, { query: 'half' })).messageCount, 0)
  assert.equal((await readHistory(join(dir(), 'none.jsonl'))).messageCount, 0)
  assert.throws(() => parseTime('2026-12-14T10:00:00', 'since'), code('bad-time'))
  assert.throws(() => parseTime('yesterday', 'since'), code('bad-time'))
  assert.throws(() => parseBefore('12'), code('bad-page'))
  await assert.rejects(readHistory(log, { query: '   ' }), code('bad-query'))
  await assert.rejects(readHistory(log, { since: 2, until: 1 }), code('bad-range'))
})

test('look-back: a one-to-one chat has no chatName in the log and is found by the other person\'s name', async () => {
  const { readHistory, listChats } = await import('../dist/mcp/history.js')
  const dm = (i, msgs) => hline(i, 'x', msgs, { chatId: '111@s.whatsapp.net', chatName: undefined })
  const { log } = fresh(
    dm(0, [{ text: 'my question', senderName: 'Me', fromMe: true }]) +
      dm(1, [{ text: 'the quote is 480', senderName: 'Shiran Levi' }]) +
      dm(2, [{ text: 'thanks', senderName: 'Me (Amit)', fromMe: true }]) +
      hline(3, 'Family Group', [{ text: 'hi', senderName: 'Shiran Levi' }], { isGroup: true }),
  )
  const r = await readHistory(log, { chat: 'shiran' })
  assert.deepEqual(texts(r), ['my question', 'the quote is 480', 'thanks'], 'both sides, own-only batches included, the group left out')
  assert.ok(r.batches.every((b) => b.chatName === 'Shiran Levi'))
  assert.deepEqual(texts(await readHistory(log, { sender: 'shiran' })), ['the quote is 480', 'hi'])
  assert.deepEqual(texts(await readHistory(log, { query: 'shiran thanks' })), ['thanks'])
  assert.deepEqual((await listChats(log, { query: 'levi' })).chats.map((c) => [c.chatName, c.messageCount]), [['Shiran Levi', 3]])
})
