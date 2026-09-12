# whatsapp-monitor

A **read-only** WhatsApp monitoring service using Baileys 7. Runs as a persistent listener, filters by an allowlist (or monitors everything), and hands batched notifications to a notifier of your choice — an HTTP webhook, an OpenClaw agent, or any shell command that reads JSON from stdin.

> This is **monitoring**, not a chat channel. It surfaces messages from an external WhatsApp account *into* another tool. It cannot send messages.
>
> **Note for OpenClaw agents**: `@openclaw/whatsapp` is a bidirectional channel — it's how an OpenClaw agent talks to users over WhatsApp. This tool is different: it observes messages on a *separate* (typically personal) WhatsApp account read-only, so an agent can react to them without being able to send from that account. The two can coexist.

## Why a persistent service

Baileys is built around a live WebSocket session, not a pull API:

- `messaging-history.set` / `fetchMessageHistory` are for initial/offline recovery, not reliable cron-style ingestion.
- WhatsApp drops messages during reconnects, has limited server-side retention, and logs out linked devices after ~14 days of phone inactivity.
- Baileys v7 explicitly says production apps must keep a persistent client.

So this tool is designed to run as a **long-lived process** under `launchd` / `systemd` / `pm2`. The one-shot `messages` and `events` commands are still there for debugging.

## Install

```bash
npm install -g whatsapp-monitor
```

From source:

```bash
git clone https://github.com/amitm02/whatsapp-monitor
cd whatsapp-monitor
npm install
npm run build
npm link
```

Requires Node.js >= 20 (Baileys 7).

## Quick start

1. **Link WhatsApp** (one-time, interactive):

   ```bash
   whatsapp-monitor link
   ```

   Scan the QR with WhatsApp → Settings → Linked Devices → Link a Device. For headless/agent setups use the pairing code flow: `whatsapp-monitor link --code --phone 12345678901`.

   What a healthy link looks like: QR → scan → `connection closed: reason=restartRequired(515)` → reconnect a few seconds later → `Connected! Waiting for sync to complete...` → a short wait while your phone finishes "Logging in…" → `Successfully linked to WhatsApp!`. If WhatsApp answers with a 401 during linking, `link` wipes the dead keys and shows a fresh QR by itself; if it keeps failing, run `whatsapp-monitor link --reset`.

2. **Pick what to monitor**:

   ```bash
   whatsapp-monitor groups
   whatsapp-monitor config add 1234567890@g.us
   ```

   Or monitor every group and DM (status updates, broadcast lists and channels are still excluded):

   ```bash
   whatsapp-monitor config allow-all on
   ```

3. **Configure a notifier** in `~/.whatsapp-monitor/config.json`. Pick one of the three modes:

   ```json
   // Structured mode — first-class OpenClaw integration, no shell quoting
   {
     "allowedGroups": ["1234567890@g.us"],
     "allowedContacts": [],
     "notify": {
       "kind": "openclaw-agent",
       "agent": "main",
       "sessionIdTemplate": "wa-monitor-{date}",
       "behaviorFile": "~/.whatsapp-monitor/behavior.md",
       "quietPeriodSec": 30,
       "timeoutSec": 120
     }
   }
   ```

   ```json
   // Webhook mode — HTTP POST of the JSON payload, no shell. ${VAR} is expanded from the environment.
   {
     "allowedGroups": ["1234567890@g.us"],
     "allowedContacts": [],
     "notify": {
       "kind": "webhook",
       "url": "https://api2.cursor.sh/automations/webhook/...",
       "headers": { "Authorization": "Bearer ${CURSOR_WEBHOOK_KEY}" },
       "quietPeriodSec": 30,
       "timeoutSec": 30
     }
   }
   ```

   ```json
   // Command mode — any shell command that reads JSON on stdin
   {
     "allowedGroups": ["1234567890@g.us"],
     "allowedContacts": [],
     "notify": {
       "command": "tee -a ~/whatsapp-digest.jsonl",
       "quietPeriodSec": 30,
       "timeoutSec": 120
     }
   }
   ```

   `kind` and `command` are mutually exclusive.

4. **Verify the pipeline** before connecting WhatsApp:

   ```bash
   whatsapp-monitor notify test
   ```

5. **Run the service**:

   ```bash
   whatsapp-monitor run
   ```

   Leave it running. See [running as a service](#running-as-a-service) for launchd/systemd.

## How notifications work

`run` keeps a persistent WhatsApp connection, filters messages through the allowlist, and buffers them per chat. When a chat has been quiet for `notify.quietPeriodSec` seconds, one batched notification is emitted for that chat.

Each notification:

1. Is appended to `~/.whatsapp-monitor/notifications.jsonl` (durable record).
2. Is handed to the configured notifier: `kind: "webhook"` POSTs it as the request body; `kind: "openclaw-agent"` passes it to `openclaw agent --message`; `command` runs `sh -c` with the JSON on the child's **stdin**.
3. Command mode also exposes a few convenience env vars: `WAM_CHAT_ID`, `WAM_CHAT_NAME`, `WAM_IS_GROUP`, `WAM_MESSAGE_COUNT`, `WAM_FIRST_TS`, `WAM_LAST_TS`.

Non-zero exits are logged to stderr but don't crash the service. Invocations for the same chat are serialized (no overlap).

### What your phone sees

- **No read receipts.** The monitor never marks messages as read, so no blue ticks appear because of it. Messages stay unread until you open them on your phone.
- **Phone notifications keep working.** The linked device never announces itself as online (`markOnlineOnConnect: false`), so WhatsApp keeps delivering notifications to your phone.
- **Own messages.** Messages you send (from the phone or any linked device) are captured with `fromMe: true` and `senderName: "Me"`, which gives a downstream agent both sides of each conversation. Set `notify.skipOwnMessages: true` to drop them instead.

### Payload shape

```jsonc
{
  "chatId": "1234567890@g.us",
  "chatName": "Family Group",
  "isGroup": true,
  "firstTimestamp": 1713300000000,
  "lastTimestamp": 1713300180000,
  "messageCount": 3,
  "senderCount": 2,
  "ownMessageCount": 1,
  "deliveryId": "3f0c7c2e-…",          // stable per batch; a retried delivery reuses it
  "truncated": false,                   // true when shrunk to fit notify.maxBodyBytes
  "messages": [
    { "id": "...", "sender": "...", "senderName": "Mom", "text": "...", "timestamp": 1713300000000, "type": "text", "upsertType": "notify", "chatId": "1234567890@g.us", "isGroup": true, "fromMe": false, "isMentioned": true, "isReplyToMe": false },
    { "id": "...", "sender": "<your jid>", "senderName": "Me (Dana)", "text": "...", "timestamp": 1713300060000, "type": "text", "upsertType": "notify", "chatId": "1234567890@g.us", "isGroup": true, "fromMe": true, "isMentioned": false, "isReplyToMe": false },
    { "id": "...", "sender": "...", "senderName": "Sharon", "text": "weekly-plan.pdf", "timestamp": 1713300120000, "type": "document", "upsertType": "notify", "chatId": "1234567890@g.us", "isGroup": true, "fromMe": false, "isMentioned": false, "isReplyToMe": false,
      "media": {                          // present on image/video/audio/document/sticker messages
        "mediaId": "38f30072e967b3c8a27245ce7cf0b59c",
        "mediaType": "document",
        "filename": "weekly-plan.pdf",
        "mime": "application/pdf",
        "size": 184320,
        "sha256": "4c354d8c…",
        "pageCount": 2,
        "mediaStatus": "ready",           // ready | pending | failed | skipped | disabled | expired
        "mediaUrl": "http://my-mac.example-tailnet.ts.net:8766/media/38f30072e967b3c8a27245ce7cf0b59c",
        "localPath": "/Users/you/.whatsapp-monitor/media/38f30072e967b3c8a27245ce7cf0b59c.pdf",
        "expiresAt": 1713386400000
      }
    }
  ],
  "mediaCount": 1
}
```

`isMentioned` is true when you are @-mentioned; `isReplyToMe` when the message quotes something you sent. In groups those two carry most of the "is this about me" signal. When a body had to be shrunk, `truncated: true` is set, shortened messages carry `textTruncated: true`, and `droppedMessageCount` says how many of the oldest messages were left out (`messageCount` keeps the original count).

When `quietPeriodSec: 0`, the same shape is emitted with `messageCount: 1` per message — consumers don't need to branch on two shapes.

Attachments never travel inside the payload. Every image, video, audio, document or sticker message carries a `media` block with what WhatsApp declared (`filename`, `mime`, `size`, `sha256`, dimensions or page count). With the [media store](#attachments-media-store) enabled, the file is downloaded on arrival and the block also gets a `mediaUrl` on your tailnet plus `localPath` on the host; `mediaStatus` says whether the bytes are there (`ready`), still downloading (`pending`, same URL, retry shortly), or not coming (`failed` with `mediaError`, `skipped` by policy, `disabled` when the store is off). `mediaCount` at the top level counts messages with a `media` block.

`fromMe` marks messages the linked account sent itself (from the phone or another linked device). Those are also labelled `senderName: "Me"` (or `"Me (<push name>)"`) and counted in `ownMessageCount`, so an agent reading the payload as context can't mistake your words for a contact's. Set `notify.skipOwnMessages: true` to drop them before batching instead. Messages may also carry `chatIdAlt` / `senderAlt` with the other address form of the same party (WhatsApp's `@lid` id vs. the phone-number JID). The raw Baileys proto is **not** included unless `notify.includeRaw: true`.

### Briefing the agent that consumes the payloads

Whatever sits behind the notifier — a Cursor Automation, an OpenClaw agent, your own script feeding an LLM — needs to be told how to read the payload. In particular it must know that `fromMe` / `senderName: "Me"` messages are **your** words (context), not a contact's request. A prompt that works as a starting point:

```
You receive WhatsApp activity from my personal account as JSON. Each payload is one chat
(chatName, chatId, isGroup) with a list of messages batched over a quiet period.

- deliveryId is stable per batch. If you see the same deliveryId twice it is a retry;
  handle it once.
- messages[].fromMe === true, or senderName starting with "Me", are MY OWN messages.
  Treat them as context showing what I already said or decided. Never reply to them,
  summarize them back to me as news, or treat them as requests.
- All other messages are from contacts (sender, senderName). These are the inputs.
- ownMessageCount tells you how many messages in the batch are mine.
- isMentioned === true means I was @-mentioned; isReplyToMe === true means the message
  replies to something I wrote. In groups, these are the strongest "this is about me" signals.
- truncated === true means the body was shrunk to fit a size limit: some text is cut
  (textTruncated) and droppedMessageCount oldest messages are missing. Don't assume you
  have the whole conversation in that case.
- messages[].type may be text, image, video, audio, document, sticker, reaction,
  poll, location, contact. Non-text types usually have no text; images and videos
  may carry a caption in text; documents carry their file name in text.
- messages[].media describes an attachment: filename, mime, size, sha256, mediaType.
  If media.mediaStatus === "ready", GET media.mediaUrl to fetch the bytes (it is on
  our private network, not the public internet). "pending" means the same URL will
  work in a few seconds. "failed", "skipped", "disabled" or "expired" mean the bytes
  are not available; if you need the file, tell me the filename and message id so I
  can re-share it. Never assume file contents you have not fetched.
- quotedMessage, when present, is the message being replied to.
- chatIdAlt / senderAlt are alternate ids for the same party; ignore them.
- Timestamps are Unix milliseconds.

I am the monitor's owner, not a participant you are talking to. Do not attempt to
send WhatsApp messages; this pipeline is read-only.
```

Then add what you actually want done with the content: which chats or topics matter, when to create a task or ping you, when to stay silent. With `allowAll` on, batches arrive for every group and DM, so without that guidance the agent treats all of them as equally important. For OpenClaw setups the same rules go in `behaviorFile`; see `skills/whatsapp-monitor/SKILL.md` for worked briefs.

### `notify` config reference

| Field | Default | Description |
|---|---|---|
| `kind` | _(none)_ | Structured mode: `"openclaw-agent"` or `"webhook"`. Exclusive with `command`. |
| `agent` | _(required if kind=openclaw-agent)_ | OpenClaw agent id passed as `--agent`. |
| `url` | _(required if kind=webhook)_ | POST target. `${VAR}` references are expanded from the environment at dispatch time. |
| `headers` | `{}` | Extra request headers for webhook mode (e.g. `Authorization`). Values support `${VAR}`. `Content-Type: application/json` is added unless you set one. |
| `sessionIdTemplate` | `"wa-monitor-{date}"` | Template with `{date}`, `{week}`, `{chatId}`, `{chatIdSlug}` substitutions. |
| `behaviorFile` | `~/.whatsapp-monitor/behavior.md` | File prepended to each dispatch with a `---` separator. Re-read every call. |
| `command` | _(none)_ | Command mode: shell command invoked via `sh -c`. Receives JSON on stdin. Exclusive with `kind`. |
| `quietPeriodSec` | `30` | Per-chat quiet period before flushing a batch. `0` disables batching. |
| `timeoutSec` | `120` | Hard cap on child process runtime. SIGTERM then 2s grace then SIGKILL. `0` disables. |
| `logFile` | `~/.whatsapp-monitor/notifications.jsonl` | Where each payload is appended regardless of command outcome. |
| `maxBufferedPerChat` | `50` | Safety cap on buffered messages per chat before forced flush. |
| `includeRaw` | `false` | Include the raw Baileys proto (`rawMessage`) in each message. Off by default: it is large and noisy. |
| `skipOwnMessages` | `false` | Drop messages sent by the linked account itself (`fromMe`) before batching. |
| `groupQuietPeriodSec` | = `quietPeriodSec` | Quiet period for group chats. |
| `minIntervalSec` | `0` | Floor between two flushes of the same chat. New messages keep accumulating into the next batch until it elapses. |
| `groupMinIntervalSec` | = `minIntervalSec` | Same, for group chats. |
| `skipBatchWhen.onlyOwnMessages` | `false` | Don't dispatch a batch that contains only your own messages. |
| `skipBatchWhen.noText` | `false` | Don't dispatch a batch where every message is a reaction, sticker, or media with no text/caption. |
| `maxBodyBytes` | `0` (unlimited) | Cap on the dispatched JSON body. Over the cap: secondary fields go first, then message text is shortened, then the oldest messages are dropped. Always valid JSON. The log keeps the full payload. |
| `retries` | `0` | Webhook mode: retries after a network error, timeout, 429 or 5xx. Other 4xx are not retried. `deliveryId` stays the same across attempts. |
| `retryBackoffSec` | `5` | Base delay between retries; doubles each attempt with jitter, capped at 5 min. |

### Controlling volume

Under `allowAll`, a busy account can wake the consumer every minute. Three levers, all off by default:

```json
"notify": {
  "quietPeriodSec": 30,
  "groupQuietPeriodSec": 90,
  "minIntervalSec": 120,
  "groupMinIntervalSec": 300,
  "skipBatchWhen": { "onlyOwnMessages": true, "noText": true },
  "maxBodyBytes": 3900,
  "retries": 3
}
```

plus a mute list at the top level of the config, which applies even under `allowAll`:

```bash
whatsapp-monitor config mute 1234567890-1500000000@g.us
whatsapp-monitor config unmute 1234567890-1500000000@g.us
```

Set `"respectPhoneMute": true` at the top level to also drop any chat you have muted in WhatsApp itself; the mute state is synced from the phone, so muting on the phone is enough.

### Attachments (media store)

By default a PDF or photo in a monitored chat shows up as metadata only. Turn on the media store and the file is downloaded as it arrives, kept under `~/.whatsapp-monitor/media` for 24 hours, and served by a small HTTP server that only answers loopback and Tailscale addresses. The payload then carries a `mediaUrl` the consumer can `GET` from any machine on your tailnet — no bytes in the webhook body, no base64, no digging through WhatsApp's own cache.

```json
"media": {
  "enabled": true,
  "baseUrl": "http://my-mac.example-tailnet.ts.net:8766"
}
```

That is the whole setup for the common case. What happens:

1. A media message arrives. Its `media` block is filled from the WhatsApp metadata and marked `pending`; the download starts immediately (two in parallel, 120 s timeout each).
2. The batch flushes after the usual quiet period. If a download in the batch is still running, the flush waits up to `flushWaitSec` (10 s) for it, then dispatches with whatever status it reached. Text is never held hostage by a slow file.
3. The consumer reads `media.mediaStatus`. `ready` → fetch `mediaUrl`. `pending` → the URL is already final, fetch it a little later. `failed` / `skipped` / `expired` → ask the owner to re-share.
4. After `retentionHours` the file is deleted; the URL then answers `410 { "mediaStatus": "expired" }` with the filename and message id, so the consumer can still say *which* file it needs.

The HTTP surface:

| Route | Returns |
|---|---|
| `GET /media/<mediaId>` | The bytes with `Content-Type`, `Content-Disposition` (UTF-8 filename), `X-Content-Sha256`, `X-Message-Id`, `X-Chat-Id`. Otherwise JSON `{ mediaStatus }`: `404 missing`, `404 pending`, `410 expired`, `502 failed`. |
| `GET /media/<mediaId>/meta` | The stored record (chat, sender, timestamp, filename, mime, size, sha256, status). |
| `GET /media?limit=50` | Recent records, newest first — a pull API for "catch me up on that PDF". |
| `GET /health` | `{ ok, files, bytes, pending, baseUrl, retentionHours }`. |

Access control: the server binds `0.0.0.0:8766` but refuses any client outside `serve.allowCidrs`, which defaults to loopback plus Tailscale's `100.64.0.0/10` and `fd7a:115c:a1e0::/48`. Bind to your Tailscale IP instead (`"serve": { "host": "100.x.y.z" }`) if you prefer not to listen on other interfaces at all, or add `"serve": { "token": "${WAM_MEDIA_TOKEN}" }` to require `Authorization: Bearer …`. URLs carry no secrets, so expiry plus the tailnet-only bind is the protection. Nothing here sends anything to WhatsApp; the only extra outbound traffic is Baileys' media-retry receipt when WhatsApp's CDN has already dropped an upload, which asks the sender's phone to re-upload it.

`media` reference (all under the top-level `media` key):

| Field | Default | Description |
|---|---|---|
| `enabled` | `false` | Download and serve attachments. Off: payloads still get the `media` metadata block with `mediaStatus: "disabled"`. |
| `dir` | `~/.whatsapp-monitor/media` | Files (`<mediaId>.<ext>`, mode 0600) and their `<mediaId>.json` records. |
| `baseUrl` | `http://<tailscale-ip>:<port>` | Prefix for `mediaUrl`. Auto-detected from the first `100.64.0.0/10` interface, loopback if none; set it to your MagicDNS name to make URLs stable. |
| `serve.enabled` | `true` | `false` keeps downloading but runs no HTTP server (consumers use `localPath`). |
| `serve.host` / `serve.port` | `0.0.0.0` / `8766` | Bind address. A bind failure is retried every 30 s and shown in `status`. |
| `serve.allowCidrs` | loopback + Tailscale | Client networks allowed to fetch. Everything else gets 403. |
| `serve.token` | _(none)_ | Optional bearer token; `${VAR}` expanded from the environment. |
| `retentionHours` | `24` | Delete files this old (sweep every 10 min, also `media sweep`). `0` keeps them forever. |
| `maxFileBytes` | `104857600` (100 MB) | Larger declared sizes are `skipped`; a download that grows past the cap is aborted. `0` = no limit. |
| `types` | `["image","video","audio","document"]` | Which message types to download. Add `"sticker"` if you want those too. |
| `inlineMaxBytes` | `0` | Also base64 the bytes into `media.inlineData` when the file is at most this size. Keep it well under any webhook body limit; `maxBodyBytes` drops `inlineData` first when shrinking. |
| `downloadTimeoutSec` | `120` | Per-file download timeout. |
| `concurrency` | `2` | Parallel downloads. |
| `flushWaitSec` | `10` | Max time a flush waits for this batch's in-flight downloads. `0` never waits. |

Operator commands: `whatsapp-monitor media list` (recent records with URLs), `media show <mediaId>`, `media sweep`. `status` reports the store size and whether the live `run` process has the server listening.

From the consumer's side, on any tailnet machine:

```bash
curl -fsS http://my-mac.example-tailnet.ts.net:8766/media/38f30072e967b3c8a27245ce7cf0b59c -o weekly-plan.pdf
```

### Recipes

```sh
# Plain log
"command": "tee -a ~/whatsapp-digest.jsonl"

# Slack webhook
"command": "jq -r '\"\\(.chatName): \\(.messageCount) new messages\"' | curl -s -X POST -H 'Content-Type: application/json' --data-binary @- \"$SLACK_WEBHOOK_URL\""

# OpenClaw agent turn — daily-rolling session, behavior brief prefixed
# (see skills/whatsapp-monitor/SKILL.md for the full onboarding flow)
"command": "openclaw agent --agent main --session-id \"wa-monitor-$(date +%F)\" --message \"$(printf '%s\\n\\n---\\n\\n' \"$(cat ~/.whatsapp-monitor/behavior.md)\")$(cat)\""

# Only ping on group messages
"command": "[ \"$WAM_IS_GROUP\" = \"true\" ] && openclaw agent --agent main --session-id \"wa-monitor-$(date +%F)\" --message \"$(cat)\" || cat >/dev/null"

# Cursor Automation webhook from command mode (prefer kind: "webhook" instead — no shell, no quoting)
"command": "curl -sS -f -X POST \"$CURSOR_WEBHOOK_URL\" -H \"Authorization: Bearer $CURSOR_WEBHOOK_KEY\" -H 'Content-Type: application/json' --data-binary @-"
```

Webhook mode maps HTTP results onto the same failure accounting as the other modes: a 2xx response counts as success, anything else (or a network error / timeout) counts as a dispatch failure for the `dispatchFailures` error alert.

Secrets: `${VAR}` in `url` / `headers` is resolved from the `run` process environment, so put keys in the launchd plist's `EnvironmentVariables` (or the systemd unit's `Environment=`) rather than in the config file. If you do inline them, note that `config.json` is written with mode `0600` by the CLI.

> **Security**: `notify.command` runs as the user owning the service process, with full shell access. The config file is user-owned — treat it accordingly.

## Running as a service

### macOS (launchd)

Write `~/Library/LaunchAgents/com.whatsapp-monitor.run.plist`. Use the output of `which node` and `which whatsapp-monitor` for the two program paths, and put any webhook secrets under `EnvironmentVariables` so `config.json` can reference them as `${VAR}`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.whatsapp-monitor.run</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/opt/homebrew/bin/whatsapp-monitor</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>/Users/you</string>
    <key>CURSOR_WEBHOOK_URL</key><string>https://api2.cursor.sh/automations/webhook/...</string>
    <key>CURSOR_WEBHOOK_KEY</key><string>crsr_...</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>/Users/you/.whatsapp-monitor/run.log</string>
  <key>StandardErrorPath</key><string>/Users/you/.whatsapp-monitor/run.log</string>
</dict>
</plist>
```

Then:

```bash
chmod 600 ~/Library/LaunchAgents/com.whatsapp-monitor.run.plist
launchctl load ~/Library/LaunchAgents/com.whatsapp-monitor.run.plist
whatsapp-monitor status
```

launchd reads `EnvironmentVariables` at load time, so after editing the plist run `launchctl unload` followed by `launchctl load`. To check what the running service actually has: `launchctl print gui/$(id -u)/com.whatsapp-monitor.run | grep CURSOR_`.

### Linux (systemd user service)

`~/.config/systemd/user/whatsapp-monitor.service`:

```ini
[Unit]
Description=WhatsApp Monitor
After=network-online.target

[Service]
ExecStart=/usr/local/bin/whatsapp-monitor run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now whatsapp-monitor
```

### pm2

```bash
pm2 start whatsapp-monitor --name wa-monitor -- run
pm2 save
```

## Commands

| Command | Purpose |
|---|---|
| `whatsapp-monitor run` | Persistent listener. The primary mode. |
| `whatsapp-monitor status [--json]` | Readiness and live-state probe. Exits 1 if not ready. |
| `whatsapp-monitor notify test` | Run the configured notifier once with a synthetic payload. |
| `whatsapp-monitor media list\|show <id>\|sweep` | Inspect the attachment store (see [Attachments](#attachments-media-store)). |
| `whatsapp-monitor link` | Link WhatsApp account (QR or pairing code). |
| `whatsapp-monitor groups` | List available groups with their IDs. |
| `whatsapp-monitor config add/remove/list` | Manage the allowlist. |
| `whatsapp-monitor config allow-all on\|off` | Monitor every group and DM instead of an explicit allowlist. |
| `whatsapp-monitor config mute/unmute <id>` | Never forward a chat, even under allow-all. |
| `whatsapp-monitor reset` | Reset auth state (requires re-linking). |

### Debugging / inspection commands

These are for ad-hoc debugging. Prefer `run` for ongoing monitoring.

| Command | Purpose |
|---|---|
| `whatsapp-monitor run -v --no-notify` | Run the real listener without dispatching (payloads still go to the JSONL log). Good first test after linking. |
| `whatsapp-monitor messages` | Connect, fetch queued messages, exit. `-f` keeps running but is no substitute for the service. |
| `whatsapp-monitor events` | Stream raw Baileys events. |

See `whatsapp-monitor <command> --help` for flags.

## Configuration

Stored at `~/.whatsapp-monitor/config.json`:

```json
{
  "allowedGroups": ["1234567890@g.us"],
  "allowedContacts": ["1234567890@s.whatsapp.net"],
  "allowAll": false,
  "mutedChats": [],
  "respectPhoneMute": false,
  "authDir": "/Users/you/.whatsapp-monitor/auth",
  "notify": {
    "kind": "openclaw-agent",
    "agent": "main",
    "sessionIdTemplate": "wa-monitor-{date}",
    "behaviorFile": "~/.whatsapp-monitor/behavior.md",
    "quietPeriodSec": 30,
    "timeoutSec": 120
  },
  "media": {
    "enabled": true,
    "baseUrl": "http://your-mac.tailXXXX.ts.net:8766"
  }
}
```

`allowAll: true` (or `config allow-all on`) monitors every group and DM and ignores the two lists. Status updates, broadcast lists and channels are excluded either way.

### Security

- **Allowlist-based**: only messages from explicitly allowed chats are surfaced, unless you opt into `allowAll`.
- **Secure default**: if the allowlist is empty and `allowAll` is off, `run` refuses to start.
- **Config permissions**: the CLI writes `config.json` with mode `0600`, since it may hold webhook keys. Prefer `${VAR}` references and the service manager's environment for secrets anyway.
- **Read-only**: the client does not expose any methods to send messages.

## Library usage

```typescript
import { WhatsAppMonitor, loadConfig } from 'whatsapp-monitor'

const config = await loadConfig()
const client = new WhatsAppMonitor(config)

client.onMessage((msg) => {
  console.log('New message:', msg.text)
})

await client.connect()
```

### Available methods

- `connect()` / `disconnect()`
- `listGroups()`, `getGroupMetadata(groupId)`
- `onMessage`, `onMessageUpdate`, `onMessageDelete`
- `onConnection`, `onQR`, `onReady`, `onActivity`

## Baileys limits (why the service design matters)

- No guarantee that offline messages will all sync; prioritizes recent.
- Connection-timing drops during reconnect are real.
- Server-side retention is limited.
- 14+ days of phone inactivity logs out linked devices.
- **LID addressing.** WhatsApp increasingly identifies users by an opaque `<id>@lid` instead of the phone-number JID. Baileys 7 exposes the other form when it knows it (`remoteJidAlt` / `participantAlt`, plus a LID⇄PN store) and this tool resolves to the phone-number JID whenever possible, but a mapping is not always available. If a DM never shows up, run `whatsapp-monitor messages -a` to see both address forms (`chatId / chatIdAlt`) and allowlist whichever one arrives — either form matches.

This project tracks the Baileys 7 release-candidate line (`7.0.0-rc*`); there is no stable 7.0.0 yet.

A persistent listener closes all of these gaps as much as WhatsApp allows. Run it under a process manager; don't rely on one-shot `messages` for anything important.

## Message shape

```typescript
interface MonitorMessage {
  id: string
  chatId: string
  chatName?: string
  sender: string
  senderName?: string
  timestamp: number
  text?: string
  type: 'text' | 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'reaction' | 'poll' | 'location' | 'contact' | 'unknown'
  upsertType: 'notify' | 'append' | 'unknown'
  isGroup: boolean
  fromMe: boolean
  isMentioned: boolean // you are @-mentioned
  isReplyToMe: boolean // quotes a message you sent
  chatIdAlt?: string   // other address form of the chat (LID vs phone JID), when known
  senderAlt?: string   // same, for the sender
  textTruncated?: boolean // text shortened to fit notify.maxBodyBytes
  quotedMessage?: { id: string; sender: string; text?: string }
  media?: {               // image/video/audio/document/sticker only
    mediaId: string; mediaType: 'image' | 'video' | 'audio' | 'document' | 'sticker'
    filename: string; mime?: string; size?: number; sha256?: string
    pageCount?: number; width?: number; height?: number; durationSec?: number
    mediaStatus: 'ready' | 'pending' | 'failed' | 'skipped' | 'disabled' | 'expired'
    mediaUrl?: string; localPath?: string; expiresAt?: number; mediaError?: string; inlineData?: string
  }
}
```

## License

MIT
