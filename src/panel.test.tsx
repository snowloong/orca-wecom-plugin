import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

test('renders status, health line and failed queue retry', async () => {
  let retried = 0
  const host = mockHost({
    requests: {
      'wecom.status': () => ({
        connected: true,
        botId: 'bot-1',
        lastError: '',
        since: Date.now(),
        handled: 3,
        bot: 'wecom-bot',
        dispatcher: 'term_test',
        workspaceId: 'ws-1',
        mediaFailures: 1,
        dispatchFailures: 0,
        failedCount: 1,
        lastFailureAt: Date.now(),
        lastFailureMsgId: 'msg-1',
        lastMediaError: 'download failed',
      }),
      'wecom.dispatched': () => ({ dispatched: [] }),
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
  await view.press({ label: 'Retry failed messages' })
  assert.equal(retried, 1)
  await view.unmount()
})
