import { assert, test } from 'orca/testing'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_STORED_MESSAGES, MessageStore, type StoredMessage } from './message-store'

function sample(overrides: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id: 'id-1',
    msgId: 'msg-1',
    at: 1000,
    updatedAt: 1000,
    chatId: 'chat-1',
    where: 'Direct chat',
    who: 'alice',
    msgtype: 'text',
    summary: 'hello',
    parts: 'text×1',
    state: 'delivered',
    note: '→ bot',
    target: 'bot',
    connection: 'Connection A',
    mediaErrors: ['image failed'],
    content: 'hello full text',
    reply: 'reply body',
    replyAt: 2000,
    attachments: [{ kind: 'image', name: 'shot.png', path: '/tmp/inbox/shot.png' }],
    botId: 'aibs…lbxb',
    connectionId: 'env',
    ...overrides,
  }
}

test('persists, updates, orders and clears message ledger rows in sqlite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wecom-message-store-'))
  try {
    const store = await MessageStore.open(join(dir, 'bridge.db'))
    if (!store) throw new Error('node:sqlite is unavailable in this test runtime')
    try {
      assert.equal(store.list(10).length, 0)
      store.upsert(sample({ state: 'processing', reply: undefined, replyAt: undefined }))
      store.upsert(sample({ state: 'delivered', reply: 'final reply', replyAt: 3000, updatedAt: 3000 }))
      const rows = store.list(10)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].state, 'delivered')
      assert.equal(rows[0].reply, 'final reply')
      assert.equal(rows[0].replyAt, 3000)
      assert.deepEqual(rows[0].mediaErrors, ['image failed'])
      assert.equal(rows[0].content, 'hello full text')
      assert.deepEqual(rows[0].attachments, [{ kind: 'image', name: 'shot.png', path: '/tmp/inbox/shot.png' }])
      assert.equal(rows[0].botId, 'aibs…lbxb')
      assert.equal(rows[0].connectionId, 'env')

      store.upsert(sample({ msgId: 'msg-2', id: 'id-2', at: 5000, summary: 'newer' }))
      assert.equal(store.count(), 2)
      assert.equal(store.list(1)[0].msgId, 'msg-2')

      store.replaceAll([sample({ msgId: 'msg-3', at: 7000, reply: undefined, replyAt: undefined })])
      const replaced = store.list(10)
      assert.equal(replaced.length, 1)
      assert.equal(replaced[0].msgId, 'msg-3')
      assert.equal(replaced[0].reply, undefined)

      store.clear()
      assert.equal(store.count(), 0)
      assert.ok(MAX_STORED_MESSAGES >= 100)
    } finally {
      store.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
