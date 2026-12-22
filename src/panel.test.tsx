import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { WecomMessageEntry, WecomStatus } from './protocol'

function baseStatus(overrides: Partial<WecomStatus> = {}): WecomStatus {
  return {
    connected: true,
    botId: 'bot-1',
    lastError: '',
    since: Date.now(),
    handled: 3,
    target: 'bot:example-bot',
    targetLabel: 'example-bot',
    dispatcher: 'term_test',
    workspaceId: 'ws-1',
    mediaFailures: 1,
    dispatchFailures: 0,
    failedCount: 1,
    lastFailureAt: Date.now(),
    lastFailureMsgId: 'msg-1',
    lastMediaError: 'download failed',
    configError: '',
    ...overrides,
  }
}

function failedMessage(overrides: Partial<WecomMessageEntry> = {}): WecomMessageEntry {
  return {
    id: 'm1',
    msgId: 'msg-1',
    at: Date.now(),
    updatedAt: Date.now(),
    chatId: 'chat-1',
    where: '单聊',
    who: '张三',
    msgtype: 'mixed',
    summary: '看下这个问题 [image]',
    parts: 'text×1 image×1',
    state: 'failed',
    note: '媒体下载失败: download failed',
    target: 'example-bot',
    mediaErrors: ['image#1: download failed'],
    ...overrides,
  }
}

test('renders status, health line, message ledger and failed queue retry', async () => {
  let retried = 0
  const host = mockHost({
    requests: {
      'wecom.status': () => baseStatus(),
      'wecom.dispatched': () => ({ dispatched: [] }),
      'wecom.messages': () => ({ messages: [failedMessage()] }),
      'wecom.retryFailed': () => {
        retried += 1
        return { ok: true, total: 1, succeeded: 1, failed: 0, remaining: 0 }
      },
      'wecom.clear': () => ({ ok: true }),
      'wecom.reconnect': () => ({ ok: true }),
    },
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  assert.match(view.find({ text: /health · failed queue 1/ })?.text ?? '', /failed queue 1/)
  assert.match(view.find({ text: /看下这个问题/ })?.text ?? '', /看下这个问题/)
  await view.press({ label: 'Retry failed messages' })
  assert.equal(retried, 1)
  assert.match(view.find({ text: /Retry done: 1\/1 succeeded, 0 remaining/ })?.text ?? '', /Retry done/)
  await view.unmount()
})

test('applies status-only wecom.changed without dropping message rows', async () => {
  const host = mockHost({
    requests: {
      'wecom.status': () => baseStatus(),
      'wecom.dispatched': () => ({ dispatched: [] }),
      'wecom.messages': () => ({ messages: [failedMessage()] }),
    },
  })
  const view = await mount(panel, { host })
  assert.match(view.find({ text: /看下这个问题/ })?.text ?? '', /看下这个问题/)
  await view.post('wecom.changed', {
    status: baseStatus({ connected: false, lastError: 'boom', queued: 2, retrying: true }),
    dispatched: [],
  })
  assert.match(view.find({ text: /boom/ })?.text ?? '', /boom/)
  assert.match(view.find({ text: /queued 2 · retrying/ })?.text ?? '', /queued 2 · retrying/)
  assert.match(view.find({ text: /看下这个问题/ })?.text ?? '', /看下这个问题/)
  await view.unmount()
})

test('surfaces reconnect, retry and clear failures and clears the visible log', async () => {
  let cleared = 0
  const host = mockHost({
    requests: {
      'wecom.status': () => baseStatus(),
      'wecom.dispatched': () => ({ dispatched: [] }),
      'wecom.messages': () => ({ messages: [failedMessage()] }),
      'wecom.reconnect': () => {
        throw new Error('boom')
      },
      'wecom.retryFailed': () => ({
        ok: false,
        error: 'retry already in progress',
        total: 0,
        succeeded: 0,
        failed: 0,
        remaining: 1,
      }),
      'wecom.clear': () => {
        cleared += 1
        return { ok: true }
      },
    },
  })
  const view = await mount(panel, { host })
  await view.press({ label: 'Reconnect WeCom long connection' })
  assert.match(view.find({ text: /Reconnect failed: boom/ })?.text ?? '', /Reconnect failed: boom/)
  await view.press({ label: 'Retry failed messages' })
  assert.match(view.find({ text: /Retry failed: retry already in progress/ })?.text ?? '', /Retry failed/)
  await view.press({ label: 'Clear message log' })
  assert.equal(cleared, 1)
  assert.equal(view.find({ text: /No messages yet/ }) !== null, true)
  await view.unmount()
})
