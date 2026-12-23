// SQLite 消息账本：把每条入站消息的处理过程、入站全文与回复结果落到 <dataDir>/bridge.db。
// 运行时用 Node 内置 node:sqlite（DatabaseSync）；不可用时 open() 返回 null，由 worker 回退到 Orca storage。
import { chmod, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

export type StoredMessageState = 'processing' | 'delivered' | 'failed' | 'retried'

export type StoredAttachment = {
  kind: string
  name: string
  path?: string
  error?: string
}

export type StoredMessage = {
  id: string
  msgId: string
  at: number
  updatedAt: number
  chatId: string
  where: string
  who: string
  msgtype: string
  summary: string
  parts: string
  state: StoredMessageState
  note: string
  /** 派发目标显示名 */
  target: string
  /** 来源连接名（多 Bot 时显示） */
  connection?: string
  mediaErrors: string[]
  /** 完整入站文本（截断到上限） */
  content?: string
  /** 最近一次回复正文 */
  reply?: string
  /** 回复记录时间 */
  replyAt?: number
  /** 流式卡片当前进度文本（思考中/等待回复），收到最终回复后清除 */
  progress?: string
  /** 该回复来自面板手动回复 */
  manualReply?: boolean
  /** 入站附件（图片/文件/视频的本地路径或下载错误） */
  attachments?: StoredAttachment[]
  /** 接收并回复该消息的企业微信机器人（脱敏 BotID） */
  botId?: string
  /** 来源连接 id（连接改名/换头像后仍能匹配） */
  connectionId?: string
  /** 会话名称（transient：由 chatNames 缓存装饰，不落库） */
  chatName?: string
  chatType?: string
  /** 企业微信机器人显示名（transient：连接配置名，默认取企微名称） */
  botName?: string
  /** 企业微信机器人本地头像路径（transient） */
  botAvatar?: string
}

/** SQLite 里保留的最大消息条数（面板只展示最新 MAX_MESSAGES 条，历史更长的留在库里） */
export const MAX_STORED_MESSAGES = 1000

type SqliteStatement = {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

type SqliteDatabase = {
  exec(sql: string): void
  prepare(sql: string): SqliteStatement
  close(): void
}

type SqliteModule = {
  DatabaseSync: new (path: string) => SqliteDatabase
}

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS messages (
  msg_id TEXT PRIMARY KEY,
  id TEXT NOT NULL,
  at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  chat_id TEXT NOT NULL,
  where_label TEXT NOT NULL,
  who TEXT NOT NULL,
  msgtype TEXT NOT NULL,
  summary TEXT NOT NULL,
  parts TEXT NOT NULL,
  state TEXT NOT NULL,
  note TEXT NOT NULL,
  target TEXT NOT NULL,
  connection TEXT,
  media_errors TEXT NOT NULL DEFAULT '[]',
  content TEXT,
  reply TEXT,
  reply_at INTEGER,
  attachments TEXT,
  bot_id TEXT,
  connection_id TEXT,
  progress TEXT,
  manual_reply INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_at ON messages(at DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_chat_at ON messages(chat_id, at DESC);
`

const UPSERT_SQL = `
INSERT INTO messages (
  msg_id, id, at, updated_at, chat_id, where_label, who, msgtype, summary, parts,
  state, note, target, connection, media_errors, content, reply, reply_at, attachments, bot_id, connection_id, progress, manual_reply
) VALUES (
  :msgId, :id, :at, :updatedAt, :chatId, :whereLabel, :who, :msgtype, :summary, :parts,
  :state, :note, :target, :connection, :mediaErrors, :content, :reply, :replyAt, :attachments, :botId, :connectionId, :progress, :manualReply
)
ON CONFLICT(msg_id) DO UPDATE SET
  id = excluded.id,
  at = excluded.at,
  updated_at = excluded.updated_at,
  chat_id = excluded.chat_id,
  where_label = excluded.where_label,
  who = excluded.who,
  msgtype = excluded.msgtype,
  summary = excluded.summary,
  parts = excluded.parts,
  state = excluded.state,
  note = excluded.note,
  target = excluded.target,
  connection = excluded.connection,
  media_errors = excluded.media_errors,
  content = excluded.content,
  reply = excluded.reply,
  reply_at = excluded.reply_at,
  attachments = excluded.attachments,
  bot_id = excluded.bot_id,
  connection_id = excluded.connection_id,
  progress = excluded.progress,
  manual_reply = excluded.manual_reply
`

const PRUNE_SQL = `
DELETE FROM messages WHERE msg_id IN (
  SELECT msg_id FROM messages ORDER BY at DESC, updated_at DESC LIMIT -1 OFFSET ${MAX_STORED_MESSAGES}
)
`

const SELECT_SQL = `
SELECT msg_id, id, at, updated_at, chat_id, where_label, who, msgtype, summary, parts,
       state, note, target, connection, media_errors, content, reply, reply_at, attachments, bot_id, connection_id, progress, manual_reply
FROM messages
ORDER BY at DESC, updated_at DESC
LIMIT ?
`

function normalizeState(value: unknown): StoredMessageState {
  return value === 'delivered' || value === 'failed' || value === 'retried' || value === 'processing' ? value : 'failed'
}

function normalizeMediaErrors(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string')
  if (typeof value === 'string' && value) {
    try {
      const parsed = JSON.parse(value) as unknown
      if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string')
    } catch {
      return []
    }
  }
  return []
}

function normalizeAttachments(value: unknown): StoredAttachment[] {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
        kind: typeof item.kind === 'string' ? item.kind : 'file',
        name: typeof item.name === 'string' ? item.name : '',
        ...(typeof item.path === 'string' && item.path ? { path: item.path } : {}),
        ...(typeof item.error === 'string' && item.error ? { error: item.error } : {}),
      }))
      .filter((item) => item.name || item.path)
  }
  if (typeof value === 'string' && value) {
    try {
      return normalizeAttachments(JSON.parse(value) as unknown)
    } catch {
      return []
    }
  }
  return []
}

function rowToMessage(row: Record<string, unknown>): StoredMessage {
  const replyAt = typeof row.reply_at === 'number' ? row.reply_at : undefined
  const attachments = normalizeAttachments(row.attachments)
  return {
    id: String(row.id ?? ''),
    msgId: String(row.msg_id ?? ''),
    at: typeof row.at === 'number' ? row.at : 0,
    updatedAt: typeof row.updated_at === 'number' ? row.updated_at : typeof row.at === 'number' ? row.at : 0,
    chatId: String(row.chat_id ?? ''),
    where: String(row.where_label ?? ''),
    who: String(row.who ?? ''),
    msgtype: String(row.msgtype ?? ''),
    summary: String(row.summary ?? ''),
    parts: String(row.parts ?? ''),
    state: normalizeState(row.state),
    note: String(row.note ?? ''),
    target: String(row.target ?? ''),
    ...(typeof row.connection === 'string' && row.connection ? { connection: row.connection } : {}),
    mediaErrors: normalizeMediaErrors(row.media_errors),
    ...(typeof row.content === 'string' && row.content ? { content: row.content } : {}),
    ...(typeof row.reply === 'string' && row.reply ? { reply: row.reply } : {}),
    ...(replyAt !== undefined ? { replyAt } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(typeof row.bot_id === 'string' && row.bot_id ? { botId: row.bot_id } : {}),
    ...(typeof row.connection_id === 'string' && row.connection_id ? { connectionId: row.connection_id } : {}),
    ...(typeof row.progress === 'string' && row.progress ? { progress: row.progress } : {}),
    ...(row.manual_reply ? { manualReply: true } : {}),
  }
}

function upsertParams(entry: StoredMessage): Record<string, unknown> {
  return {
    msgId: entry.msgId,
    id: entry.id,
    at: Math.trunc(entry.at),
    updatedAt: Math.trunc(entry.updatedAt),
    chatId: entry.chatId,
    whereLabel: entry.where,
    who: entry.who,
    msgtype: entry.msgtype,
    summary: entry.summary,
    parts: entry.parts,
    state: entry.state,
    note: entry.note,
    target: entry.target,
    connection: entry.connection ?? null,
    mediaErrors: JSON.stringify(entry.mediaErrors ?? []),
    content: entry.content ?? null,
    reply: entry.reply ?? null,
    replyAt: typeof entry.replyAt === 'number' && Number.isFinite(entry.replyAt) ? Math.round(entry.replyAt) : null,
    attachments: Array.isArray(entry.attachments) && entry.attachments.length ? JSON.stringify(entry.attachments) : null,
    botId: entry.botId ?? null,
    connectionId: entry.connectionId ?? null,
    progress: entry.progress ?? null,
    manualReply: entry.manualReply ? 1 : null,
  }
}

async function loadSqlite(): Promise<SqliteModule | null> {
  try {
    // 变量模块名：避免在旧 Node / 打包器里静态解析 node:sqlite
    const specifier: string = 'node:' + 'sqlite'
    const mod = (await import(specifier)) as unknown as SqliteModule
    return mod && typeof mod.DatabaseSync === 'function' ? mod : null
  } catch {
    return null
  }
}

export class MessageStore {
  private constructor(private readonly db: SqliteDatabase) {}

  /** 打开（必要时创建）SQLite 库；运行时不支持 node:sqlite 时返回 null */
  static async open(file: string): Promise<MessageStore | null> {
    const sqlite = await loadSqlite()
    if (!sqlite) return null
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const db = new sqlite.DatabaseSync(file)
    try {
      const store = new MessageStore(db)
      store.db.exec(SCHEMA_SQL)
      // 迁移旧库：为已存在的 messages 表补新列
      const columns = new Set(
        (db.prepare('PRAGMA table_info(messages)').all() as { name?: string }[])
          .map((item) => item.name)
          .filter((name): name is string => typeof name === 'string')
      )
      if (!columns.has('attachments')) db.exec('ALTER TABLE messages ADD COLUMN attachments TEXT')
      if (!columns.has('bot_id')) db.exec('ALTER TABLE messages ADD COLUMN bot_id TEXT')
      if (!columns.has('connection_id')) db.exec('ALTER TABLE messages ADD COLUMN connection_id TEXT')
      if (!columns.has('progress')) db.exec('ALTER TABLE messages ADD COLUMN progress TEXT')
      if (!columns.has('manual_reply')) db.exec('ALTER TABLE messages ADD COLUMN manual_reply INTEGER')
      await chmod(file, 0o600).catch(() => {})
      return store
    } catch (e) {
      try {
        db.close()
      } catch {
        /* ignore close errors after a failed schema init */
      }
      throw e
    }
  }

  list(limit: number): StoredMessage[] {
    const max = Math.max(1, Math.trunc(limit))
    const rows = this.db.prepare(SELECT_SQL).all(max) as Record<string, unknown>[]
    return rows.map(rowToMessage)
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c?: number } | undefined
    return typeof row?.c === 'number' ? row.c : 0
  }

  upsert(entry: StoredMessage): void {
    this.db.prepare(UPSERT_SQL).run(upsertParams(entry))
    this.db.exec(PRUNE_SQL)
  }

  replaceAll(entries: readonly StoredMessage[]): void {
    const stmt = this.db.prepare(UPSERT_SQL)
    this.db.exec('BEGIN')
    try {
      this.db.exec('DELETE FROM messages')
      for (const entry of entries) stmt.run(upsertParams(entry))
      this.db.exec(PRUNE_SQL)
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  clear(): void {
    this.db.exec('DELETE FROM messages')
  }

  close(): void {
    this.db.close()
  }
}
