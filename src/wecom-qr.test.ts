import { assert, test } from 'orca/testing'
import {
  parseQrGenerateResponse,
  parseQrQueryResponse,
  qrGenerateUrl,
  qrQueryUrl,
} from './wecom-qr'

test('builds and parses the WeCom QR create-bot flow', () => {
  assert.match(qrGenerateUrl('darwin'), /source=wecom_cli_external/)
  assert.match(qrGenerateUrl('darwin'), /plat=1/)
  assert.equal(qrQueryUrl('a+b/c'), 'https://work.weixin.qq.com/ai/qc/query_result?scode=a%2Bb%2Fc')
  assert.deepEqual(
    parseQrGenerateResponse({ data: { scode: 'sc_1', auth_url: 'https://work.weixin.qq.com/ai/qc?x=1' } }),
    { ok: true, scode: 'sc_1', authUrl: 'https://work.weixin.qq.com/ai/qc?x=1' }
  )
  assert.equal(parseQrGenerateResponse({ data: {} }).ok, false)
})

test('parses QR poll states and rejects incomplete success info', () => {
  assert.equal(parseQrQueryResponse({ data: { status: 'init' } }).kind, 'init')
  assert.equal(parseQrQueryResponse({ data: { status: 'scanned' } }).kind, 'pending')
  const ok = parseQrQueryResponse({ data: { status: 'success', bot_info: { botid: 'b1', secret: 's1' } } })
  assert.deepEqual(ok, { status: 'success', kind: 'success', botId: 'b1', secret: 's1' })
  assert.equal(parseQrQueryResponse({ data: { status: 'success', bot_info: { botid: 'b1' } } }).kind, 'error')
  assert.equal(parseQrQueryResponse({ data: { status: 'expired' } }).kind, 'expired')
  assert.equal(parseQrQueryResponse({ data: { status: 'canceled' } }).kind, 'cancel')
  assert.equal(parseQrQueryResponse({ data: { status: 'fail' } }).kind, 'fail')
  assert.equal(parseQrQueryResponse({}).kind, 'error')
})


test('localizes QR flow errors when English is requested', () => {
  const generate = parseQrGenerateResponse({ data: {} }, 'en')
  assert.equal(generate.ok, false)
  assert.match(!generate.ok ? generate.error : '', /invalid QR data/i)
  const status = parseQrQueryResponse({ data: { status: 'expired' } }, 'en')
  assert.equal(status.kind, 'expired')
  assert.match(status.error || '', /expired/i)
})
