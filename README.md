# WeCom Bridge for Orca

A `trusted-worker` Orca plugin that holds the WeCom (企业微信) API-mode long connection (WebSocket) and hands every inbound message to an Orca Bot via `orca orchestration send --type handoff`; the bot replies in the original WeCom chat with `wecom-cli` / the plugin's `wecom.reply` panel channel.

## Features

- **Inbound parsing**: text / image / mixed (ordered text+image+file+video) / file / video / voice transcript.
- **Media pipeline**: decrypt + save to `~/.wecom-bridge/inbox/<msgId>/` (SDK `downloadFile` via `url + aeskey`, 3 attempts with backoff; no ambiguous cache fallback), 200 MB cap, filename sanitization, signature-based extension sniffing, 0600 files in 0700 dirs.
- **Durability & dedupe**: persistent `msgid` dedupe marked after processing (24h, `seen.v1`, in-flight guard); failed-message queue (`failed.v1`, last 50 raw frame snapshots, spills to `~/.wecom-bridge/failed/` when >200KB) with restore on restart; per-key serialized storage writes.
- **Recovery**: `wecom.failed` / `wecom.retryFailed` re-fetch media and re-dispatch failed messages (`[重试补发]` when a partial message was already delivered); `wecom.reply` finishes active streams or falls back to `wecom-cli`.
- **Ordering**: per-chat FIFO serialization, up to 3 chats concurrently; stream acknowledgement starts immediately on receipt (before queue wait); global stream timeout safety.
- **Health & diagnostics**: `wecom.status` reports connection + `mediaFailures` / `dispatchFailures` / `failedCount` / `lastFailureAt` / `lastFailureMsgId` / `lastMediaError` / `configError`; status bar switches to warning tone when failed queue > 0; `wecom.diagnostics` returns a redacted support snapshot; retry is mutex-guarded.
- **Panel**: incoming message ledger (per-message state: processing / delivered / failed, parts, note; All / Delivered / Failed + search), connection state, health line, last media error, failed-queue retry button.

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
