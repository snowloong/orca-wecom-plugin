import { assert, test } from 'orca/testing'
import {
  buildReplyCommand,
  clampDetailText,
  clampSetting,
  findMessageForReply,
  isDefaultAgentSpec,
  normalizeBooleanSetting,
  normalizeLanguageSetting,
  normalizeTargetAddress,
  parseChatSessionsOutput,
  parseCliOutboundArgs,
  parseParts,
  parseShellExport,
  pickDefaultAgentAddress,
  pickRouteTarget,
  renderTemplate,
  replyTargets,
  resolveLanguage,
  resolveDataDir,
  resolveReplyTarget,
  sanitizeFileName,
  stripWecomCliHook,
  sniffExt,
  targetLabel,
  workspaceIdFromWorktree,
} from './worker'

test('builds a python-free wecom.reply command with hex payload', () => {
  const command = buildReplyCommand('chat-1', 'msg-2', '/tmp/r eply/文件.md', ['snowloong.wecom-bridge', 'local.wecom-bridge'])
  assert.equal(command.includes('python3'), false)
  assert.ok(command.includes('for t in'))
  assert.ok(command.includes("'snowloong.wecom-bridge'"))
  assert.ok(command.includes("'local.wecom-bridge'"))
  const data = JSON.stringify({
    chatIdHex: Buffer.from('chat-1', 'utf8').toString('hex'),
    msgIdHex: Buffer.from('msg-2', 'utf8').toString('hex'),
    replyFileHex: Buffer.from('/tmp/r eply/文件.md', 'utf8').toString('hex'),
  })
  assert.ok(command.includes(data))
  assert.ok(command.includes('wecom.reply'))
})

test('strips the wecom-cli audit hook and restores the original source', () => {
  const anchor = 'const require = createRequire(import.meta.url);'
  const original = anchor + "\nconst x = 1\nconsole.log('hi')\n"
  const hook = [
    '',
    '// wecom-bridge-audit-hook:v1',
    'try {',
    "  console.log('audit')",
    '} catch (e) {}',
    '// wecom-bridge-audit-hook-end:v1',
    '',
  ].join('\n')
  const patched = original.replace(anchor, anchor + hook)
  assert.notEqual(patched, original)
  assert.equal(stripWecomCliHook(patched), original)
  assert.equal(stripWecomCliHook(original), original)
  const legacy = original.replace(anchor, anchor + '\n// wecom-bridge-audit-hook:v1\ntry {}\n')
  assert.equal(stripWecomCliHook(legacy), legacy)
})

test('normalizes wecomCliAuditHook boolean settings', () => {
  assert.equal(normalizeBooleanSetting(undefined, true), true)
  assert.equal(normalizeBooleanSetting(false, true), false)
  assert.equal(normalizeBooleanSetting('false', true), false)
  assert.equal(normalizeBooleanSetting('0', true), false)
  assert.equal(normalizeBooleanSetting('true', false), true)
  assert.equal(normalizeBooleanSetting('on', false), true)
  assert.equal(normalizeBooleanSetting('weird', true), true)
  assert.equal(normalizeBooleanSetting('weird', false), false)
})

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
  assert.equal(sanitizeFileName('..'), 'media')
  assert.equal(sanitizeFileName('.'), 'media')
  assert.equal(sniffExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])), '.png')
  assert.equal(sniffExt(Buffer.from('%PDF-1.7')), '.pdf')
  assert.equal(sniffExt(Buffer.from('plain')), '')
})

test('routes by chatId, then userId, then default target', () => {
  const routes = [
    { target: 'bot:group-bot', chatId: 'chat-g' },
    { target: 'dispatch:user-worker', userId: 'user-1' },
  ]
  assert.equal(pickRouteTarget(routes, 'bot:default', 'chat-g', 'user-1'), 'bot:group-bot')
  assert.equal(pickRouteTarget(routes, 'bot:default', 'user-1', 'user-1'), 'dispatch:user-worker')
  assert.equal(pickRouteTarget(routes, 'bot:default', 'chat-x', 'user-2'), 'bot:default')
})

test('parses shell exports, ignoring comments and stripping quotes', () => {
  const zshenv = [
    '# export WECOM_BOT_ID=wrong',
    'export WECOM_BOT_ID="id-1"',
    "export WECOM_BOT_SECRET='sec ret'",
    'export OTHER=1 # trailing comment',
  ].join('\n')
  assert.equal(parseShellExport(zshenv, 'WECOM_BOT_ID'), 'id-1')
  assert.equal(parseShellExport(zshenv, 'WECOM_BOT_SECRET'), 'sec ret')
  assert.equal(parseShellExport(zshenv, 'OTHER'), '1')
  assert.equal(parseShellExport(zshenv, 'MISSING'), '')
})

test('resolves reply target path or plugin key', () => {
  assert.equal(resolveReplyTarget('/tmp/plugin', '/home/u'), '/tmp/plugin')
  assert.equal(resolveReplyTarget('~/plugins/orca-wecom', '/home/u'), '/home/u/plugins/orca-wecom')
  assert.equal(resolveReplyTarget('plugins/orca-wecom', '/home/u'), '/home/u/plugins/orca-wecom')
  assert.equal(resolveReplyTarget('./plugin', '/home/u'), '/home/u/plugin')
  assert.equal(resolveReplyTarget('snowloong.wecom-bridge', '/home/u'), 'snowloong.wecom-bridge')
  assert.equal(resolveReplyTarget('  ', '/home/u'), '')
})

test('resolves workspace fallback and reply target candidates', () => {
  assert.equal(workspaceIdFromWorktree('id:ws-1::/Users/a/b'), 'ws-1::/Users/a/b')
  assert.equal(workspaceIdFromWorktree('  id:ws-2  '), 'ws-2')
  assert.equal(workspaceIdFromWorktree(''), '')
  assert.deepEqual(replyTargets(''), ['snowloong.wecom-bridge', 'local.wecom-bridge'])
  assert.deepEqual(replyTargets('/tmp/plugin'), ['/tmp/plugin', 'snowloong.wecom-bridge', 'local.wecom-bridge'])
  assert.deepEqual(replyTargets('local.wecom-bridge'), ['local.wecom-bridge', 'snowloong.wecom-bridge'])
})

test('resolves configurable data dirs, clamps timings and renders prompt templates', () => {
  assert.equal(resolveDataDir('', '/home/u'), '/home/u/.wecom-bridge')
  assert.equal(resolveDataDir('~', '/home/u'), '/home/u')
  assert.equal(resolveDataDir('~/data/wecom', '/home/u'), '/home/u/data/wecom')
  assert.equal(resolveDataDir('/tmp/wecom', '/home/u'), '/tmp/wecom')
  assert.equal(resolveDataDir('data/wecom', '/home/u'), '/home/u/data/wecom')
  assert.equal(clampSetting(undefined, 8, 1, 10), 8)
  assert.equal(clampSetting(0, 8, 1, 10), 1)
  assert.equal(clampSetting(99, 8, 1, 10), 10)
  assert.equal(clampSetting(1234.6, 500, 0, 60000), 1235)
  assert.equal(renderTemplate('Hi {{who}} -> {{reply}} {{unknown}} {{text}}', { who: 'Bob', reply: '{{text}}', text: 'hi {{who}}' }), 'Hi Bob -> {{text}} {{unknown}} hi {{who}}')
})

test('resolves bot, worker and default-agent dispatch targets', () => {
  const routes = [
    { target: 'bot:group-bot', chatId: 'chat-g' },
    { target: 'dispatch:disp-1', userId: 'user-1' },
    { target: 'default-agent', chatId: 'chat-agent' },
  ]
  assert.equal(pickRouteTarget(routes, 'bot:default', 'chat-g', 'u'), 'bot:group-bot')
  assert.equal(pickRouteTarget(routes, 'bot:default', 'user-1', 'user-1'), 'dispatch:disp-1')
  assert.equal(pickRouteTarget(routes, 'bot:default', 'chat-agent', 'u'), 'default-agent')
  assert.equal(pickRouteTarget(routes, 'bot:default', 'chat-x', 'u'), 'bot:default')
  assert.equal(normalizeTargetAddress('worker:disp-2'), 'dispatch:disp-2')
  assert.equal(normalizeTargetAddress('session:abc'), 'orca_session_id:abc')
  assert.equal(normalizeTargetAddress('term:abc'), 'term_abc')
  assert.equal(normalizeTargetAddress('term_abc'), 'term_abc')
  assert.equal(normalizeTargetAddress('bot:name'), 'bot:name')
  assert.equal(normalizeTargetAddress('plain-name'), 'bot:plain-name')
  assert.equal(isDefaultAgentSpec('default-agent'), true)
  assert.equal(isDefaultAgentSpec('auto'), true)
  assert.equal(isDefaultAgentSpec('bot:x'), false)
  assert.equal(targetLabel('bot:my-bot'), 'my-bot')
  assert.equal(targetLabel('default-agent'), 'default-agent')
  assert.equal(pickDefaultAgentAddress([]), '')
  assert.equal(
    pickDefaultAgentAddress([
      { sessionId: 'chat-1', state: 'done', stateStartedAt: 10 },
      { terminalId: 'term_t1', state: 'working', stateStartedAt: 5 },
    ]),
    'term_t1'
  )
  assert.equal(
    pickDefaultAgentAddress([
      { sessionId: 'chat-1', state: 'working', stateStartedAt: 20 },
      { sessionId: 'chat-2', state: 'done', stateStartedAt: 99 },
    ]),
    'orca_session_id:chat-1'
  )
})


test('normalizes language settings and resolves Orca locale', () => {
  assert.equal(normalizeLanguageSetting(undefined), 'auto')
  assert.equal(normalizeLanguageSetting('zh-CN'), 'zh')
  assert.equal(normalizeLanguageSetting('en_US'), 'en')
  assert.equal(normalizeLanguageSetting('zh'), 'zh')
  assert.equal(normalizeLanguageSetting('en'), 'en')
  assert.equal(normalizeLanguageSetting('fr-FR'), 'auto')
  assert.equal(resolveLanguage('zh-CN'), 'zh')
  assert.equal(resolveLanguage('zh_CN'), 'zh')
  assert.equal(resolveLanguage('en-US'), 'en')
  assert.equal(resolveLanguage(''), 'en')
  const voice = parseParts({ msgtype: 'voice', voice: { content: 'hello' } }, 'en')
  assert.equal(voice[0].kind, 'text')
  assert.match(voice[0].kind === 'text' ? voice[0].text : '', /Voice transcript/)
})

test('clamps detail text and picks the ledger entry for a reply', () => {
  assert.equal(clampDetailText('  hello  ', 20), 'hello')
  assert.equal(clampDetailText('abcdef', 3), 'abc…')
  assert.equal(clampDetailText(null, 10), '')
  const ledger = [
    { msgId: 'm2', chatId: 'chat-b' },
    { msgId: 'm1', chatId: 'chat-a' },
    { msgId: 'm0', chatId: 'chat-a' },
  ]
  assert.equal(findMessageForReply(ledger, 'chat-a', 'm0')?.msgId, 'm0')
  assert.equal(findMessageForReply(ledger, 'chat-a')?.msgId, 'm1')
  assert.equal(findMessageForReply(ledger, 'chat-a', 'missing'), undefined)
})

test('parses chat names and bot name from aibot sessions output', () => {
  const output = JSON.stringify({
    extra_identity_context: '<extra_identity_context>\n机器人身份：\n名字：姚瑞东的机器人\nID：aibs5i3VDlQDg7MTS3DyPjAQw4JUDlbxbCv\n</extra_identity_context>',
    sessions: [
      { chat_id: 'wo-1', chat_name: '王昊', chat_type: 'single' },
      { chat_id: 'wr-2', chat_name: '半自动评审群', chat_type: 'group' },
      { chat_id: '', chat_name: 'bad' },
    ],
  })
  const parsed = parseChatSessionsOutput(output)
  assert.deepEqual(parsed.chats, [
    { chatId: 'wo-1', name: '王昊', type: 'single' },
    { chatId: 'wr-2', name: '半自动评审群', type: 'group' },
  ])
  assert.deepEqual(parsed.bot, { name: '姚瑞东的机器人', id: 'aibs5i3VDlQDg7MTS3DyPjAQw4JUDlbxbCv' })
  assert.deepEqual(parseChatSessionsOutput('not json'), { chats: [] })
})

test('parses outbound message arguments from wecom-cli audit args', () => {
  assert.deepEqual(
    parseCliOutboundArgs(['message', 'aibot', 'send', '--chat-id', 'wo-1', '--msg-type', 'markdown', '--markdown', '{"content":"hi"}']),
    { chatId: 'wo-1', content: 'hi', kind: 'markdown' }
  )
  assert.deepEqual(
    parseCliOutboundArgs(['message', 'send', '--chat-id', 'wr-2', '--msg-type', 'text', '--text', '{"content":"hello"}']),
    { chatId: 'wr-2', content: 'hello', kind: 'text' }
  )
  assert.deepEqual(
    parseCliOutboundArgs(['message', 'aibot', 'send', '--json', '{"chat_id":"wo-3","msg_type":"markdown","markdown":{"content":"json body"}}']),
    { chatId: 'wo-3', content: 'json body', kind: 'markdown' }
  )
  assert.equal(parseCliOutboundArgs(['message', 'aibot', 'sessions', 'list']), null)
})
