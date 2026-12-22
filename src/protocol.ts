// Panel <-> worker contract
export {}

export type WecomStatus = {
  connected: boolean
  botId: string
  lastError: string
  since: number
  handled: number
  /** 派发目标原始配置（orcaTarget / orcaRoutes[].target，如 bot:x / dispatch:id / default-agent） */
  target: string
  /** 派发目标显示名（Bot 名或目标地址） */
  targetLabel: string
  /** 派发终端 handle（orchestration send 的发送者身份） */
  dispatcher: string
  workspaceId: string
  /** 媒体获取失败次数（图片/文件/视频） */
  mediaFailures: number
  /** 派发失败次数 */
  dispatchFailures: number
  /** 待重试失败队列长度 */
  failedCount: number
  /** 最近失败时间 / 消息 id / 媒体错误 */
  lastFailureAt: number
  lastFailureMsgId: string
  lastMediaError: string
  /** config.json 读取失败信息（无则空） */
  configError: string
  /** 入站队列等待数 / 正在处理数 / 重试互斥状态（0.9.0 起） */
  queued?: number
  active?: number
  retrying?: boolean
  /** Bot 连接总数 / 已连接数（0.15.0 起） */
  connections?: number
  connectedConnections?: number
  /** 当前生效的语言（0.16.0 起）：由配置 language 或 Orca locale 决定 */
  language?: 'zh' | 'en'
}

export type WecomMessageEntry = {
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
  state: 'processing' | 'delivered' | 'failed' | 'retried'
  note: string
  /** 派发目标显示名 */
  target: string
  /** 来源 Bot 连接名（0.15.0 起） */
  connection?: string
  mediaErrors: string[]
}

export type WecomFailedEntry = {
  id: string
  msgId: string
  at: number
  chatId: string
  userId: string
  where: string
  who: string
  /** 派发目标原始配置 */
  target: string
  /** 派发目标显示名 */
  targetLabel: string
  connectionId?: string
  connectionName?: string
  error: string
  mediaErrors: string[]
  dispatched: boolean
}

export type WecomConnectionView = {
  id: string
  name: string
  botId: string
  botIdMasked: string
  target: string
  targetLabel: string
  enabled: boolean
  source: 'env' | 'stored' | string
  hasSecret: boolean
  connected: boolean
  reconnecting: boolean
  lastError: string
  since: number
  handled: number
}

export type WecomConfigView = {
  orcaTarget: string
  orcaWorktree: string
  orcaPluginDir: string
  dataDir: string
  mediaRetryAttempts: number
  mediaRetryDelayMs: number
  streamTimeoutMs: number
  handoffTimeoutMs: number
  commandTimeoutMs: number
  inboxRetentionDays: number
  maxMediaMB: number
  handoffPrompt: string
  replyPrompt: string
  /** 界面/消息语言：auto 跟随 Orca，或强制 zh / en（0.16.0 起） */
  language: 'auto' | 'zh' | 'en'
  orcaRoutes: { target: string; chatId?: string; userId?: string }[]
  configPath: string
  secretsPath: string
  version: string
}

export type WecomDispatched = {
  id: string
  at: number
  where: string
  who: string
  summary: string
  ok: boolean
  note: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Connection state, dispatch target, dispatcher terminal */
    'wecom.status': { output: WecomStatus }
    /** Recent handoffs to the target */
    'wecom.dispatched': { output: { dispatched: WecomDispatched[] } }
    /** Inbound message ledger with processing state */
    'wecom.messages': { output: { messages: WecomMessageEntry[] } }
    /** Clear the visible message ledger + dispatched history (does not affect the target or the failed retry queue) */
    'wecom.clear': { output: { ok: boolean } }
    /** Reconnect the long connection and re-resolve the dispatcher terminal */
    'wecom.reconnect': { output: { ok: boolean; error?: string } }
    /** Failed message queue (persisted for replay) */
    'wecom.failed': { output: { failed: WecomFailedEntry[] } }
    /** Retry failed queue: re-fetch media and re-dispatch handoff */
    'wecom.retryFailed': {
      output: {
        ok: boolean
        total: number
        succeeded: number
        failed: number
        remaining: number
        skipped?: number
        error?: string
      }
    }
    /** Redacted diagnostics snapshot for support */
    'wecom.diagnostics': { output: Record<string, unknown> }
    /** Bot connections + config (for the setup page) */
    'wecom.connections': {
      output: { ok: boolean; connections: WecomConnectionView[]; config: WecomConfigView }
    }
    /** Report Orca UI locale from the panel so worker cards/status bar follow it */
    'wecom.locale.set': {
      input?: { locale?: string } | undefined
      output: { ok: boolean; language?: 'zh' | 'en' }
    }
    /** Read config (for the configuration page) */
    'wecom.config.get': {
      output: { ok: boolean; config: WecomConfigView; connections: WecomConnectionView[] }
    }
    /** Save global config fields */
    'wecom.config.save': {
      input?: Record<string, unknown> | undefined
      output: { ok: boolean; config?: WecomConfigView; error?: string }
    }
    /** Create/update a Bot connection */
    'wecom.connection.save': {
      input?: Record<string, unknown> | undefined
      output: { ok: boolean; id?: string; connections?: WecomConnectionView[]; error?: string }
    }
    /** Delete a Bot connection */
    'wecom.connection.delete': {
      input?: Record<string, unknown> | undefined
      output: { ok: boolean; connections?: WecomConnectionView[]; error?: string }
    }
    /** Connect / disconnect / reconnect one Bot connection */
    'wecom.connection.action': {
      input?: Record<string, unknown> | undefined
      output: { ok: boolean; connections?: WecomConnectionView[]; error?: string }
    }
    /** Start WeCom scan-to-create-bot QR flow */
    'wecom.qr.start': {
      output: { ok: boolean; qrId?: string; svg?: string; expiresAt?: number; error?: string }
    }
    /** Poll QR flow status */
    'wecom.qr.status': {
      input?: Record<string, unknown> | undefined
      output: {
        ok: boolean
        qrId?: string
        status?: string
        ready?: boolean
        error?: string
        botIdMasked?: string
        remainSec?: number
      }
    }
    /** Cancel QR flow */
    'wecom.qr.cancel': {
      input?: Record<string, unknown> | undefined
      output: { ok: boolean }
    }
  }
  interface PluginPanelEvents {
    /** Pushed whenever connection state or the dispatch/message log changes */
    'wecom.changed': {
      status: WecomStatus
      dispatched: WecomDispatched[]
      messages?: WecomMessageEntry[]
    }
  }
}
