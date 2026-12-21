// WeCom Bridge panel — connection + the WeCom-side message log.
// Orca's own UI shows the bot's work; only this pane shows what arrived from WeCom,
// whether it reached the bot, and why it failed.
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

function metaOf(item: WecomMessageEntry): string {
  return `${item.where} · ${item.who} · ${item.state} · ${ago(item.updatedAt || item.at)} · ${item.parts || item.msgtype} · ${item.note}`
}

function inTab(item: WecomMessageEntry, tab: string): boolean {
  if (tab === TAB_OK) return item.state === 'delivered'
  if (tab === TAB_BAD) return item.state === 'failed'
  return true
}

function matched(item: WecomMessageEntry, text: string): boolean {
  if (!text) return true
  return `${item.who} ${item.where} ${item.summary} ${item.note} ${item.parts}`
    .toLowerCase()
    .includes(text.toLowerCase())
}

function refresh(): void {
  void plugin.request('wecom.status').then((s) => set(status, s))
  void plugin.request('wecom.messages').then((r) => {
    set(messages, r.messages)
    set(refreshedAt, Date.now())
  })
}

function clearLog(): void {
  set(hint, 'Clearing…')
  void plugin
    .request('wecom.clear')
    .then(() => {
      set(messages, [])
      set(hint, 'Log cleared')
    })
    .catch((e: unknown) => set(hint, `Clear failed: ${e instanceof Error ? e.message : String(e)}`))
}

function retryFailed(): void {
  set(busy, true)
  set(hint, 'Retrying failed messages…')
  void plugin
    .request('wecom.retryFailed')
    .then((r) => {
      refresh()
      set(hint, `Retry done: ${r.succeeded}/${r.total} succeeded, ${r.remaining} remaining`)
    })
    .catch((e: unknown) => set(hint, `Retry failed: ${e instanceof Error ? e.message : String(e)}`))
    .finally(() => set(busy, false))
}

function reconnect(): void {
  set(busy, true)
  set(hint, 'Reconnecting…')
  void plugin
    .request('wecom.reconnect')
    .then(() => {
      refresh()
      set(hint, 'Reconnected')
    })
    .finally(() => set(busy, false))
}

export function setup(ctx: PanelContext): void {
  refresh()
  const timer = setInterval(refresh, 15000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
  ctx.subscriptions.push(
    plugin.on('wecom.changed', (payload) => {
      set(status, payload.status)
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
            tooltip={working ? 'Reconnecting…' : 'Reconnect'}
            variant="ghost"
            disabled={working}
            onPress={reconnect}
          />
          <IconButton
            icon="refresh"
            label="Retry failed messages"
            tooltip={s?.failedCount ? `Retry ${s.failedCount} failed message(s)` : 'No failed messages'}
            variant="ghost"
            disabled={working || !s?.failedCount}
            onPress={retryFailed}
          />
          <IconButton icon="refresh" label="Refresh message log" tooltip="Refresh" variant="ghost" onPress={refresh} />
          <IconButton icon="delete" label="Clear message log" tooltip="Clear log" variant="ghost" onPress={clearLog} />
        </Row>
      </Row>

      <Text muted size="xs">
        {s ? `dispatcher → ${s.bot} · ${s.handled} handed off` : 'Loading…'}
      </Text>
      <Text muted size="xs">
        {s?.dispatcher
          ? `sender terminal · ${s.dispatcher.replace(/^term_/, '').slice(0, 8)}…`
          : 'sender terminal · not ready'}
      </Text>
      <Text muted size="xs">
        {s
          ? `health · failed queue ${s.failedCount} · media failures ${s.mediaFailures} · dispatch failures ${s.dispatchFailures}`
          : 'health · loading…'}
      </Text>
      {s?.lastMediaError ? (
        <Text size="xs" tone="danger">
          last media error · {s.lastMediaError}
        </Text>
      ) : null}

      {s?.configError ? (
        <Text size="xs" tone="warning">
          config error · {s.configError}
        </Text>
      ) : null}
      {s?.lastError ? (
        <Text size="xs" tone="danger">
          {s.lastError}
        </Text>
      ) : null}

      <Tabs label="Message filter" defaultValue={TAB_ALL} onChange={(value) => set(filter, value)}>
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
          title={q ? 'No matches' : 'No messages yet'}
          description={q ? 'Try another keyword.' : 'Mention the bot in WeCom and the message appears here.'}
          icon="bot"
        />
      ) : (
        <List>
          {shown.map((item) => (
            <ListItem
              key={item.id}
              icon={item.state === 'delivered' ? 'check' : item.state === 'failed' ? 'warning' : 'refresh'}
              title={item.summary || '(empty message)'}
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
          {note || `Work happens in ${s?.bot || 'the bot'} chat`}
        </Text>
      </Row>
    </Stack>
  )
}
