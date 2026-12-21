import { assert, test } from 'orca/testing'
import { parseParts, sanitizeFileName, sniffExt } from './worker'

test('parses mixed text/image/file in wire order', () => {
  const parts = parseParts({
    msgtype: 'mixed',
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: '看下这个问题' } },
        { msgtype: 'image', image: { url: 'https://example.test/a.png', aeskey: 'k1' } },
        { msgtype: 'file', file: { url: 'https://example.test/a.pdf', aeskey: 'k2', filename: 'a.pdf' } },
      ],
    },
  })
  assert.deepEqual(
    parts.map((p) => p.kind),
    ['text', 'image', 'file']
  )
  assert.equal(parts[0].kind === 'text' ? parts[0].text : '', '看下这个问题')
})

test('parses standalone file/image and voice transcript', () => {
  const fileParts = parseParts({
    msgtype: 'file',
    file: { url: 'https://example.test/a.pdf', aeskey: 'k' },
  })
  assert.equal(fileParts.length, 1)
  assert.equal(fileParts[0].kind, 'file')

  const voiceParts = parseParts({ msgtype: 'voice', voice: { content: '你好' } })
  assert.equal(voiceParts[0].kind, 'text')
  assert.match(voiceParts[0].kind === 'text' ? voiceParts[0].text : '', /语音转文字/)
})

test('sanitizes file names and sniffs media extensions', () => {
  assert.equal(sanitizeFileName('../a/b:c?.pdf'), 'b c .pdf')
  assert.equal(sniffExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), '.png')
  assert.equal(sniffExt(Buffer.from('%PDF-1.7')), '.pdf')
  assert.equal(sniffExt(Buffer.from('plain')), '')
})
