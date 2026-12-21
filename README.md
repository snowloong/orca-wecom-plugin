# WeCom Bridge for Orca

A `trusted-worker` Orca plugin that holds the WeCom (企业微信) API-mode long connection (WebSocket) and hands every inbound message to an Orca Bot via `orca orchestration send --type handoff`; the bot replies in the original WeCom chat with `wecom-cli` / the plugin's `wecom.reply` panel channel.

## Features

- **Inbound parsing**: text / image / mixed (ordered text+image+file+video) / file / video / voice transcript.
- **Media pipeline**: decrypt + save to `~/.wecom-bridge/inbox/<msgId>/` (SDK `downloadFile` via `url + aeskey`, 3 attempts with backoff; no ambiguous cache fallback), 200 MB cap, filename sanitization (including traversal names), signature-based extension sniffing, 0600 files in 0700 dirs; inbox/reply files older than 7 days are pruned on startup.
- **Durability & dedupe**: persistent `msgid` dedupe marked after processing (24h, `seen.v1`, in-flight guard); failed-message queue (`failed.v1`, last 50 raw frame snapshots, spills to `~/.wecom-bridge/failed/` when >200KB) with normalized restore on restart; per-key serialized storage writes; restored `processing` ledger rows are closed as interrupted failures.
- **Recovery**: `wecom.failed` / `wecom.retryFailed` re-fetch media and re-dispatch failed messages (`[重试补发]` when a partial message was already delivered); retry result includes `skipped`; `wecom.reply` accepts optional `msgId` and finishes that message's stream (without `msgId`, the oldest active stream in that chat), falling back to `wecom-cli`.
- **Ordering & streaming**: per-chat FIFO serialization, up to 3 chats concurrently; each inbound message owns its own reply stream keyed by `msgId` (no cross-message overwrite on `updateStream` / `finishStream`); stream acknowledgement starts immediately on receipt (before queue wait); global per-stream timeout safety; start failures clear timers.
- **Security**: SDK logging is switched to a redacting logger that drops debug payloads (raw frames, media URLs and `aeskey` never reach plugin logs); handoff reply commands pass `chatId` / `msgId` / paths as hex-encoded arguments and shell-quote the fallback command; each message uses its own reply file under `~/.wecom-bridge/replies/<msgId>.md` (no shared `/tmp/reply.md`); `.zshenv` parsing ignores comments and handles quoted values.
- **Health & diagnostics**: `wecom.status` / `wecom.changed` report complete connection + route status incl. `queued` / `active` / `retrying` and `mediaFailures` / `dispatchFailures` / `failedCount` / `lastFailureAt` / `lastFailureMsgId` / `lastMediaError` / `configError`; status bar switches to warning tone when failed queue > 0 and is refreshed after retry; `wecom.diagnostics` returns a redacted support snapshot with the current plugin version; retry and reconnect are mutex-guarded.
- **Panel**: incoming message ledger (per-message state: processing / delivered / failed, parts, note; controlled All / Delivered / Failed tabs + search over msgId/sender/bot/state/content), connection state, live health line, last media error, failed-queue retry button, reconnect/clear error feedback, tab-aware empty states.
- **Clear semantics**: `wecom.clear` clears the visible message ledger and dispatched history (persisted), while keeping the failed retry queue for retries.

## Files

- `orca-plugin.json` — manifest (`trusted-worker`, panel `wecom-bridge`, status bar `wecom`).
- `src/worker.ts` — long connection, message parsing/rendering, queue, failed queue, Orca host handlers.
- `src/panel.tsx` — sidebar panel UI.
- `src/protocol.ts` — shared request/event typings.
- `src/worker.test.ts` / `src/panel.test.tsx` — `orca plugin test .` tests.
- `src/panel.check.ts` — panel render check scenarios for `orca plugin check .`.

## Runtime config

`~/.wecom-bridge/config.json`:

```json
{
  "orcaBot": "wecom-bot",
  "orcaWorktree": "id:<workspace-id>::<workspace-path>",
  "orcaPluginDir": "optional absolute path to the loaded plugin copy for wecom.reply (default ~/Documents/orca-wecom)",
  "orcaRoutes": [
    { "chatId": "<group chatid>", "bot": "some-bot" },
    { "userId": "<userid>", "bot": "some-bot" }
  ]
}
```

Bot credentials are read from `WECOM_BOT_ID` / `WECOM_BOT_SECRET` env vars or `~/.zshenv`.

## Develop

```sh
orca plugin validate .
orca plugin dev load .
orca plugin dev reload .
orca plugin test .
orca plugin check .
orca plugin logs local.wecom-bridge
```
