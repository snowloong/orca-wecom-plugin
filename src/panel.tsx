// WeCom Bridge panel — connection + the WeCom-side message log.
// Orca's own UI shows the agent's work; only this pane shows what arrived from WeCom,
// whether it reached the target, and why it failed.
import {
  atom,
  Badge,
  EmptyState,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext,
} from 'orca'
import type { WecomMessageEntry, WecomStatus } from './protocol'

const status = atom<WecomStatus | null>(null)
const messages = atom<WecomMessageEntry[]>([])
const filter = atom('all')
const query = atom('')
const busy = atom(false)
const hint = atom('')
const refreshedAt = atom(Date.now())

const TAB_ALL = 'all'
const TAB_OK = 'delivered'
const TAB_BAD = 'failed'

function ago(at: number): string {
  const secs = Math.max(1, Math.round((Date.now() - at) / 1000))
  if (secs < 60) return `${secs}s ago`
  const mins = Math.round(secs / 60)
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

function clip(value: unknown, max: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function errText(e: unknown): string {
  return clip(e instanceof Error ? e.message : String(e), 180) || 'unknown error'
}

function metaOf(item: WecomMessageEntry): string {
  const head = `${item.where} · ${item.who} · ${item.state} · ${ago(item.updatedAt || item.at)} · ${item.parts || item.msgtype}`
  const note = clip(item.note, 180)
  return note ? `${head} · ${note}` : head
}

function inTab(item: WecomMessageEntry, tab: string): boolean {
  if (tab === TAB_OK) return item.state === 'delivered'
  if (tab === TAB_BAD) return item.state === 'failed'
  return true
}

function matched(item: WecomMessageEntry, text: string): boolean {
  const needle = text.trim().toLowerCase()
  if (!needle) return true
  return `${item.msgId} ${item.who} ${item.where} ${item.state} ${item.target} ${item.summary} ${item.note} ${item.parts}`
    .toLowerCase()
    .includes(needle)
}

function refresh(): void {
  void plugin
    .request('wecom.status')
    .then((s) => set(status, s))
    .catch((e: unknown) => set(hint, `Refresh failed: ${errText(e)}`))
  void plugin
    .request('wecom.messages')
    .then((r) => {
      set(messages, Array.isArray(r.messages) ? r.messages : [])
      set(refreshedAt, Date.now())
    })
    .catch((e: unknown) => set(hint, `Refresh failed: ${errText(e)}`))
}

function clearLog(): void {
  set(hint, 'Clearing…')
  void plugin
    .request('wecom.clear')
    .then((r) => {
      if (!r.ok) {
        set(hint, 'Clear failed')
        return
      }
      set(messages, [])
      set(refreshedAt, Date.now())
      set(hint, 'Log cleared')
    })
    .catch((e: unknown) => set(hint, `Clear failed: ${errText(e)}`))
}

function retryFailed(): void {
  set(busy, true)
  set(hint, 'Retrying failed messages…')
  void plugin
    .request('wecom.retryFailed')
    .then((r) => {
      refresh()
      if (!r.ok) {
        set(hint, `Retry failed: ${r.error || 'already running'}`)
        return
      }
      const parts = [`${r.succeeded}/${r.total} succeeded`]
      if (r.failed) parts.push(`${r.failed} failed`)
      if (r.skipped) parts.push(`${r.skipped} skipped`)
      parts.push(`${r.remaining} remaining`)
      set(hint, `Retry done: ${parts.join(', ')}`)
    })
    .catch((e: unknown) => set(hint, `Retry failed: ${errText(e)}`))
    .finally(() => set(busy, false))
}

function reconnect(): void {
  set(busy, true)
  set(hint, 'Reconnecting…')
  void plugin
    .request('wecom.reconnect')
    .then((r) => {
      if (!r.ok) throw new Error(r.error || 'reconnect refused')
      refresh()
      set(hint, 'Reconnected')
    })
    .catch((e: unknown) => set(hint, `Reconnect failed: ${errText(e)}`))
    .finally(() => set(busy, false))
}

export function setup(ctx: PanelContext): void {
  refresh()
  const timer = setInterval(refresh, 15000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
  ctx.subscriptions.push(
    plugin.on('wecom.changed', (payload) => {
      if (payload.status) set(status, payload.status)
      if (Array.isArray(payload.messages)) set(messages, payload.messages)
      set(refreshedAt, Date.now())
    })
  )
}

export default function Panel() {
  const s = read(status)
  const all = read(messages)
  const tab = read(filter)
  const q = read(query)
  const working = read(busy)
  const note = read(hint)
  const at = read(refreshedAt)

  const delivered = all.filter((x) => x.state === 'delivered').length
  const failed = all.filter((x) => x.state === 'failed').length
  const shown = all.filter((x) => inTab(x, tab) && matched(x, q))

  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading>WeCom Bridge</Heading>
        <Row gap="xs" align="center">
          <Badge tone={s?.connected ? 'success' : 'danger'}>{s?.connected ? 'connected' : 'offline'}</Badge>
          <IconButton
            icon="plug"
            label="Reconnect WeCom long connection"
            tooltip={working ? 'Working…' : 'Reconnect'}
            variant="ghost"
            disabled={working}
            onPress={reconnect}
          />
          <IconButton
            icon="warning"
            label="Retry failed messages"
            tooltip={working ? 'Working…' : s?.failedCount ? `Retry ${s.failedCount} failed message(s)` : 'No failed messages'}
            variant="ghost"
            disabled={working || !s?.failedCount}
            onPress={retryFailed}
          />
          <IconButton icon="refresh" label="Refresh message log" tooltip="Refresh" variant="ghost" onPress={refresh} />
          <IconButton
            icon="delete"
            label="Clear message log"
            tooltip="Clear message log"
            variant="ghost"
            disabled={working}
            onPress={clearLog}
          />
        </Row>
      </Row>

      <Text muted size="xs">
        {s ? `dispatcher → ${s.targetLabel || s.target || '未配置'} · ${s.handled} handed off` : 'Loading…'}
      </Text>
      <Text muted size="xs">
        {s?.dispatcher
          ? `sender terminal · ${s.dispatcher.replace(/^term_/, '').slice(0, 8)}…`
          : 'sender terminal · not ready'}
      </Text>
      <Text muted size="xs">
        {s
          ? `health · failed queue ${s.failedCount} · media failures ${s.mediaFailures} · dispatch failures ${s.dispatchFailures} · queued ${s.queued ?? 0}${s.retrying ? ' · retrying' : ''}`
          : 'health · loading…'}
      </Text>
      {s?.lastMediaError ? (
        <Text size="xs" tone="danger">
          last media error · {clip(s.lastMediaError, 240)}
        </Text>
      ) : null}

      {s?.configError ? (
        <Text size="xs" tone="warning">
          config error · {clip(s.configError, 200)}
        </Text>
      ) : null}
      {s?.lastError ? (
        <Text size="xs" tone="danger">
          {clip(s.lastError, 220)}
        </Text>
      ) : null}

      <Tabs label="Message filter" value={tab} onChange={(value) => set(filter, value)}>
        <Tab value={TAB_ALL} label={`Messages (${all.length})`} />
        <Tab value={TAB_OK} label={`Delivered (${delivered})`} />
        <Tab value={TAB_BAD} label={`Failed (${failed})`} />
      </Tabs>

      <Input
        label="Search messages"
        labelHidden
        type="search"
        placeholder="Search messages"
        value={q}
        onChange={(value) => set(query, value)}
      />

      <Separator />

      {shown.length === 0 ? (
        <EmptyState
          title={
            q
              ? 'No matches'
              : tab === TAB_BAD
                ? 'No failed messages'
                : tab === TAB_OK
                  ? 'No delivered messages'
                  : 'No messages yet'
          }
          description={
            q
              ? 'Try another keyword.'
              : tab === TAB_BAD
                ? 'Messages that failed to reach the target appear here.'
                : tab === TAB_OK
                  ? 'Messages handed off to the target appear here.'
                  : 'Mention the bot in WeCom and the message appears here.'
          }
          icon="bot"
        />
      ) : (
        <List>
          {shown.map((item) => (
            <ListItem
              key={item.id}
              icon={item.state === 'delivered' ? 'check' : item.state === 'failed' ? 'warning' : 'refresh'}
              title={clip(item.summary, 120) || '(empty message)'}
              description={metaOf(item)}
            />
          ))}
        </List>
      )}

      <Separator />
      <Row justify="between" align="center">
        <Text muted size="xs">
          Updated <RelativeTime at={at} muted />
        </Text>
        <Text muted size="xs">
          {note || `Work happens via ${s?.targetLabel || s?.target || 'the target'}`}
        </Text>
      </Row>
    </Stack>
  )
}
