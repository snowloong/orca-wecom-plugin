import { assert, test } from 'orca/testing'
import { createCipheriv } from 'node:crypto'
import {
  decryptWecomMedia,
  filenameFromContentDisposition,
  generateReqId,
  WecomWsClient,
  type WecomSocket,
  type WecomSocketHandlers,
} from './wecom-client'

function encryptMedia(plain: Buffer, key: Buffer): Buffer {
  const padLen = 32 - (plain.length % 32) || 32
  const padded = Buffer.concat([plain, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(padded), cipher.final()])
}

test('decrypts WeCom media with aes-256-cbc PKCS#7 and parses filenames', () => {
  const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1))
  const plain = Buffer.from('hello wecom media')
  const encrypted = encryptMedia(plain, key)
  const decrypted = decryptWecomMedia(encrypted, key.toString('base64'))
  assert.equal(decrypted.toString('utf8'), 'hello wecom media')
  assert.throws(() => decryptWecomMedia(encrypted, Buffer.alloc(8).toString('base64')), /invalid aesKey length/)
  assert.throws(() => decryptWecomMedia(Buffer.alloc(0), key.toString('base64')), /empty buffer/)
  assert.equal(filenameFromContentDisposition("attachment; filename*=UTF-8''%E6%96%87%E4%BB%B6.pdf"), '文件.pdf')
  assert.equal(filenameFromContentDisposition('attachment; filename="photo.png"'), 'photo.png')
  assert.equal(filenameFromContentDisposition('attachment; filename=doc.txt'), 'doc.txt')
  assert.equal(filenameFromContentDisposition(''), undefined)
  assert.match(generateReqId('stream'), /^stream_\d+_[0-9a-f]{8}$/)
})

test('WeCom WS client authenticates, emits callbacks and awaits reply acks', async () => {
  const noop = (): void => {}
  let handlers: WecomSocketHandlers | null = null
  const socket: WecomSocket & { sent: string[] } = {
    readyState: 0,
    sent: [],
    send(text: string) {
      socket.sent.push(text)
    },
    close() {
      socket.readyState = 3
    },
  }
  let url = ''
  const client = new WecomWsClient({
    botId: 'bot-id',
    secret: 'bot-secret',
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    createSocket: (targetUrl, socketHandlers) => {
      url = targetUrl
      handlers = socketHandlers
      return socket
    },
  })
  try {
    let authenticated = 0
    let gotMessage = ''
    client.on('authenticated', () => {
      authenticated += 1
    })
    client.on('message.text', () => {
      gotMessage = 'text'
    })
    client.connect()
    assert.equal(url, 'wss://openws.work.weixin.qq.com')
    assert.ok(handlers)
    socket.readyState = 1
    handlers!.onOpen()
    const authFrame = JSON.parse(socket.sent[0]) as { cmd: string; headers: { req_id: string }; body: Record<string, string> }
    assert.equal(authFrame.cmd, 'aibot_subscribe')
    assert.equal(authFrame.body.bot_id, 'bot-id')
    assert.equal(authFrame.body.secret, 'bot-secret')
    handlers!.onMessage(JSON.stringify({ headers: { req_id: authFrame.headers.req_id }, errcode: 0, errmsg: 'ok' }))
    assert.equal(authenticated, 1)

    handlers!.onMessage(
      JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'in-1' },
        body: { msgid: 'm1', msgtype: 'text', text: { content: 'hi' } },
      })
    )
    assert.equal(gotMessage, 'text')

    const replyPromise = client.replyStream({ headers: { req_id: 'in-1' } }, 'stream-1', 'hello', false)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const replyFrame = JSON.parse(socket.sent[socket.sent.length - 1]) as {
      cmd: string
      headers: { req_id: string }
      body: { stream: { id: string; finish: boolean; content: string } }
    }
    assert.equal(replyFrame.cmd, 'aibot_respond_msg')
    assert.equal(replyFrame.headers.req_id, 'in-1')
    assert.equal(replyFrame.body.stream.id, 'stream-1')
    assert.equal(replyFrame.body.stream.content, 'hello')
    handlers!.onMessage(JSON.stringify({ headers: { req_id: 'in-1' }, errcode: 0, errmsg: 'ok' }))
    await replyPromise
  } finally {
    client.disconnect()
  }
})
