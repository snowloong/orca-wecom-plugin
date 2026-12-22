// Minimal WeCom (企业微信) AI Bot API-mode long-connection client.
// Only what this plugin needs: auth, heartbeat, reconnect, message/event callbacks,
// streaming reply acks and media download + AES-256-CBC decryption.
// It implements the small RFC 6455 client subset needed here using node:http/https,
// so no third-party WebSocket dependency is bundled.
import { createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ClientRequest } from 'node:http'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'

export type WecomClientLogger = {
  debug(message: string, ...args: unknown[]): void
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

export type WecomSocketHandlers = {
  onOpen(): void
  onMessage(text: string): void
  onClose(code: number, reason: string): void
  onError(error: Error): void
}

export type WecomSocket = {
  readonly readyState: number
  send(text: string): void
  close(): void
}

export type WecomClientOptions = {
  botId: string
  secret: string
  wsUrl?: string
  logger?: WecomClientLogger
  heartbeatIntervalMs?: number
  replyAckTimeoutMs?: number
  maxAuthFailureAttempts?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
  /** Test seam; defaults to the built-in RFC 6455 client. */
  createSocket?: (url: string, handlers: WecomSocketHandlers) => WecomSocket
}

const NOOP_LOGGER: WecomClientLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const WS_URL = 'wss://openws.work.weixin.qq.com'
const OPEN = 1
const MAX_MISSED_PONG = 2
const MAX_REPLY_QUEUE_SIZE = 500
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export function generateReqId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString('hex')}`
}

export function filenameFromContentDisposition(header: string): string | undefined {
  const raw = String(header ?? '')
  const utf8 = raw.match(/filename\*=UTF-8''([^;\s]+)/i)
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1])
    } catch {
      return utf8[1]
    }
  }
  const quoted = raw.match(/filename="?([^";\s]+)"?/i)
  if (quoted) {
    try {
      return decodeURIComponent(quoted[1])
    } catch {
      return quoted[1]
    }
  }
  return undefined
}

/** Decrypt WeCom media: AES-256-CBC, IV = first 16 bytes of key, PKCS#7 padding (block size 32). */
export function decryptWecomMedia(encrypted: Buffer, aesKey: string): Buffer {
  if (!encrypted || encrypted.length === 0) throw new Error('decrypt media: empty buffer')
  if (!aesKey || typeof aesKey !== 'string') throw new Error('decrypt media: missing aesKey')
  const key = Buffer.from(aesKey, 'base64')
  if (key.length !== 32) throw new Error(`decrypt media: invalid aesKey length ${key.length}, expected 32 bytes`)
  const iv = key.subarray(0, 16)
  let decrypted: Buffer
  try {
    const decipher = createDecipheriv('aes-256-cbc', key, iv)
    decipher.setAutoPadding(false)
    decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()])
  } catch (error) {
    throw new Error(`decrypt media: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!decrypted.length) throw new Error('decrypt media: empty plaintext')
  const padLen = decrypted[decrypted.length - 1]
  if (padLen < 1 || padLen > 32 || padLen > decrypted.length) {
    throw new Error(`decrypt media: invalid PKCS#7 padding value ${padLen}`)
  }
  for (let i = decrypted.length - padLen; i < decrypted.length; i += 1) {
    if (decrypted[i] !== padLen) throw new Error('decrypt media: padding bytes mismatch')
  }
  return decrypted.subarray(0, decrypted.length - padLen)
}

/** Minimal RFC 6455 WebSocket client (text frames, ping/pong, close, fragmentation). */
class MiniWebSocket implements WecomSocket {
  readyState = 0
  private readonly url: URL
  private readonly handlers: WecomSocketHandlers
  private req: ClientRequest | null = null
  private stream: Duplex | null = null
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private closed = false
  private closeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(url: string, handlers: WecomSocketHandlers) {
    this.url = new URL(url)
    this.handlers = handlers
    this.start()
  }

  private start(): void {
    const secure = this.url.protocol === 'wss:'
    if (!secure && this.url.protocol !== 'ws:') throw new Error(`unsupported WebSocket protocol: ${this.url.protocol}`)
    const key = randomBytes(16).toString('base64')
    const requestFn = secure ? httpsRequest : httpRequest
    const req = requestFn(
      {
        hostname: this.url.hostname,
        port: this.url.port ? Number(this.url.port) : secure ? 443 : 80,
        path: `${this.url.pathname || '/'}${this.url.search}`,
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      },
      (res: IncomingMessage) => {
        res.resume()
        this.fail(new Error(`WebSocket handshake failed: HTTP ${res.statusCode ?? 0}`))
      }
    )
    this.req = req
    req.setTimeout(15_000, () => req.destroy(new Error('WebSocket handshake timeout')))
    req.on('upgrade', (res, socket, head) => {
      const expected = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
      if (res.statusCode !== 101 || res.headers['sec-websocket-accept'] !== expected) {
        socket.destroy()
        this.fail(new Error(`WebSocket handshake rejected: HTTP ${res.statusCode ?? 0}`))
        return
      }
      this.req = null
      this.stream = socket
      this.readyState = 1
      if (typeof (socket as { setNoDelay?: (value: boolean) => void }).setNoDelay === 'function') {
        ;(socket as { setNoDelay: (value: boolean) => void }).setNoDelay(true)
      }
      socket.on('data', (chunk: Buffer) => this.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
      socket.on('close', () => this.emitClose(1006, 'connection closed'))
      socket.on('end', () => this.emitClose(1006, 'connection ended'))
      socket.on('error', (error: Error) => this.fail(error))
      if (head?.length) this.onData(head)
      this.handlers.onOpen()
    })
    req.on('error', (error: Error) => this.fail(error))
    req.end()
  }

  send(text: string): void {
    if (this.readyState !== OPEN) throw new Error('WebSocket not open')
    this.writeFrame(0x1, Buffer.from(text, 'utf8'))
  }

  close(): void {
    if (this.closed) return
    const wasOpen = this.readyState === OPEN
    this.readyState = 2
    if (wasOpen) {
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(1000, 0)
      try {
        this.writeFrame(0x8, payload)
      } catch {}
    }
    this.req?.destroy()
    this.req = null
    const socket = this.stream
    this.stream = null
    if (socket) {
      try {
        socket.end()
      } catch {}
      this.closeTimer = setTimeout(() => {
        try {
          socket.destroy()
        } catch {}
      }, 200)
      ;(this.closeTimer as unknown as { unref?: () => void }).unref?.()
    }
    this.finishClose(1000, 'client closed')
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    const socket = this.stream
    if (!socket || socket.destroyed) throw new Error('WebSocket not connected')
    const length = payload.length
    let header: Buffer
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | length])
    } else if (length <= 0xffff) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 126
      header.writeUInt16BE(length, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 0x80 | 127
      header.writeBigUInt64BE(BigInt(length), 2)
    }
    const mask = randomBytes(4)
    const masked = Buffer.from(payload)
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4]
    socket.write(Buffer.concat([header, mask, masked]))
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    try {
      while (this.parseFrame()) {}
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)))
    }
  }

  private parseFrame(): boolean {
    const buffer = this.buffer
    if (buffer.length < 2) return false
    const b0 = buffer[0]
    const b1 = buffer[1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let length = b1 & 0x7f
    let offset = 2
    if (length === 126) {
      if (buffer.length < offset + 2) return false
      length = buffer.readUInt16BE(offset)
      offset += 2
    } else if (length === 127) {
      if (buffer.length < offset + 8) return false
      const big = buffer.readBigUInt64BE(offset)
      if (big > BigInt(MAX_FRAME_BYTES)) throw new Error(`WebSocket frame too large: ${big.toString()} bytes`)
      length = Number(big)
      offset += 8
    }
    if (length > MAX_FRAME_BYTES) throw new Error(`WebSocket frame too large: ${length} bytes`)
    let mask: Buffer | null = null
    if (masked) {
      if (buffer.length < offset + 4) return false
      mask = buffer.subarray(offset, offset + 4)
      offset += 4
    }
    if (buffer.length < offset + length) return false
    let payload = buffer.subarray(offset, offset + length)
    this.buffer = buffer.subarray(offset + length)
    if (mask) {
      const copy = Buffer.from(payload)
      for (let i = 0; i < copy.length; i += 1) copy[i] ^= mask[i % 4]
      payload = copy
    }
    this.handleFrame(fin, opcode, payload)
    return true
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      let code = 1000
      let reason = ''
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0)
        reason = payload.subarray(2).toString('utf8')
      }
      const socket = this.stream
      this.stream = null
      this.readyState = 3
      if (socket) {
        try {
          this.writeFrameTo(socket, 0x8, payload.subarray(0, Math.min(payload.length, 2)))
          socket.end()
        } catch {}
      }
      this.finishClose(code, reason)
      return
    }
    if (opcode === 0x9) {
      try {
        this.writeFrame(0xa, payload)
      } catch {}
      return
    }
    if (opcode === 0xa) return
    if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
      if (opcode !== 0) {
        this.fragmentOpcode = opcode
        this.fragments = []
      }
      if (!this.fragmentOpcode) return
      this.fragments.push(payload)
      if (fin) {
        const full = Buffer.concat(this.fragments)
        const op = this.fragmentOpcode
        this.fragments = []
        this.fragmentOpcode = 0
        if (full.length > MAX_FRAME_BYTES) throw new Error(`WebSocket message too large: ${full.length} bytes`)
        if (op === 0x1) this.handlers.onMessage(full.toString('utf8'))
      }
    }
  }

  private writeFrameTo(socket: Duplex, opcode: number, payload: Buffer): void {
    const mask = randomBytes(4)
    const masked = Buffer.from(payload)
    for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i % 4]
    socket.write(Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]))
  }

  private fail(error: Error): void {
    if (this.closed) return
    this.handlers.onError(error)
    this.req?.destroy()
    this.req = null
    const stream = this.stream
    this.stream = null
    if (stream) {
      try {
        stream.destroy()
      } catch {}
    }
    this.emitClose(1006, error.message)
  }

  private emitClose(code: number, reason: string): void {
    if (this.closed) return
    if (this.stream) {
      const stream = this.stream
      this.stream = null
      try {
        stream.destroy()
      } catch {}
    }
    this.finishClose(code, reason)
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 3
    if (this.closeTimer) {
      clearTimeout(this.closeTimer)
      this.closeTimer = null
    }
    this.handlers.onClose(code, reason)
  }
}

type ReplyQueueItem = {
  frame: unknown
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
}

type PendingAck = {
  item: ReplyQueueItem
  timer: ReturnType<typeof setTimeout>
}

type FrameRecord = Record<string, unknown>

function frameHeaderReqId(frame: unknown): string {
  if (!frame || typeof frame !== 'object') return ''
  const headers = (frame as { headers?: unknown }).headers
  if (!headers || typeof headers !== 'object') return ''
  const reqId = (headers as { req_id?: unknown }).req_id
  return typeof reqId === 'string' ? reqId : ''
}

export class WecomWsClient {
  private readonly botId: string
  private readonly secret: string
  private readonly wsUrl: string
  private readonly logger: WecomClientLogger
  private readonly heartbeatIntervalMs: number
  private readonly replyAckTimeoutMs: number
  private readonly maxAuthFailureAttempts: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly createSocket: (url: string, handlers: WecomSocketHandlers) => WecomSocket

  private socket: WecomSocket | null = null
  private manualClose = false
  private lastCloseWasAuthFailure = false
  private reconnectAttempts = 0
  private authFailureAttempts = 0
  private missedPongCount = 0
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readonly handlers = new Map<string, Set<(payload: unknown) => void>>()
  private readonly replyQueues = new Map<string, ReplyQueueItem[]>()
  private readonly pendingAcks = new Map<string, PendingAck>()

  constructor(options: WecomClientOptions) {
    if (!options?.botId || !options.secret) throw new Error('WecomWsClient: botId and secret are required')
    this.botId = options.botId
    this.secret = options.secret
    this.wsUrl = options.wsUrl || WS_URL
    this.logger = options.logger ?? NOOP_LOGGER
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000
    this.replyAckTimeoutMs = options.replyAckTimeoutMs ?? 5_000
    this.maxAuthFailureAttempts = options.maxAuthFailureAttempts ?? 5
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000
    this.createSocket = options.createSocket ?? ((url, handlers) => new MiniWebSocket(url, handlers))
  }

  on(event: string, handler: (payload: unknown) => void): void {
    let set = this.handlers.get(event)
    if (!set) {
      set = new Set()
      this.handlers.set(event, set)
    }
    set.add(handler)
  }

  private emit(event: string, payload: unknown = undefined): void {
    const set = this.handlers.get(event)
    if (!set) return
    for (const handler of [...set]) {
      try {
        handler(payload)
      } catch (error) {
        this.logger.error(`handler for ${event} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  connect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.socket && this.socket.readyState <= OPEN) return
    this.manualClose = false
    this.logger.info(`Connecting to WebSocket: ${this.wsUrl}...`)
    let socket: WecomSocket
    try {
      socket = this.createSocket(this.wsUrl, {
        onOpen: () => {
          if (this.socket !== socket) return
          this.logger.info('WebSocket connection established, sending auth...')
          this.missedPongCount = 0
          this.lastCloseWasAuthFailure = false
          this.sendAuth()
          this.emit('connected')
        },
        onMessage: (text) => {
          if (this.socket !== socket) return
          try {
            const clean = String(text).replace(/[\x00-\x08\x0B-\x0D\x0E-\x1F]/g, '')
            this.handleFrame(JSON.parse(clean) as unknown)
          } catch (error) {
            this.logger.error(`Failed to parse WebSocket message: ${error instanceof Error ? error.message : String(error)}`)
          }
        },
        onClose: (code, reason) => {
          if (this.socket !== socket) return
          const reasonText = reason || `code: ${code}`
          this.logger.warn(`WebSocket connection closed: code=${code}${reason ? ` reason=${reason}` : ''}`)
          this.socket = null
          this.stopHeartbeat()
          this.clearPendingMessages(`WebSocket connection closed (${reasonText})`)
          this.emit('disconnected', reasonText)
          if (!this.manualClose) this.scheduleReconnect()
        },
        onError: (error) => {
          if (this.socket !== socket) return
          this.logger.error(`WebSocket error: ${error.message}`)
          this.emit('error', error)
        },
      })
    } catch (error) {
      this.logger.error(`Failed to create WebSocket: ${error instanceof Error ? error.message : String(error)}`)
      this.emit('error', error instanceof Error ? error : new Error(String(error)))
      this.scheduleReconnect()
      return
    }
    this.socket = socket
  }

  disconnect(): void {
    this.manualClose = true
    this.stopHeartbeat()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.clearPendingMessages('Connection manually closed')
    const socket = this.socket
    this.socket = null
    try {
      socket?.close()
    } catch {}
    this.logger.info('WebSocket disconnected')
  }

  private sendAuth(): void {
    try {
      this.send({
        cmd: 'aibot_subscribe',
        headers: { req_id: generateReqId('aibot_subscribe') },
        body: { bot_id: this.botId, secret: this.secret },
      })
    } catch (error) {
      this.logger.error(`Failed to send auth frame: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private send(frame: unknown): void {
    if (!this.socket || this.socket.readyState !== OPEN) {
      throw new Error('WebSocket not connected, unable to send data')
    }
    this.socket.send(JSON.stringify(frame))
  }

  private handleFrame(frame: unknown): void {
    if (!frame || typeof frame !== 'object') return
    const record = frame as FrameRecord
    const cmd = typeof record.cmd === 'string' ? record.cmd : ''
    const reqId = frameHeaderReqId(record)
    const body = record.body && typeof record.body === 'object' ? (record.body as FrameRecord) : undefined
    if (cmd === 'aibot_msg_callback') {
      this.emit('message', record)
      const msgtype = body && typeof body.msgtype === 'string' ? body.msgtype : ''
      if (msgtype) this.emit(`message.${msgtype}`, record)
      return
    }
    if (cmd === 'aibot_event_callback') {
      this.emit('event', record)
      const eventBody = body?.event && typeof body.event === 'object' ? (body.event as FrameRecord) : undefined
      const eventtype = eventBody && typeof eventBody.eventtype === 'string' ? eventBody.eventtype : ''
      if (eventtype === 'disconnected_event') {
        this.logger.warn('Received disconnected_event: a new connection has been established, closing this connection')
        this.stopHeartbeat()
        this.clearPendingMessages('Server disconnected due to new connection')
        this.manualClose = true
        this.emit('disconnected', 'New connection established, server disconnected this connection')
        const socket = this.socket
        this.socket = null
        try {
          socket?.close()
        } catch {}
        return
      }
      if (eventtype) this.emit(`event.${eventtype}`, record)
      return
    }
    if (reqId.startsWith('aibot_subscribe')) {
      if (record.errcode !== 0) {
        const message = `Authentication failed: ${String(record.errmsg ?? 'unknown')} (code: ${String(record.errcode)})`
        this.logger.error(message)
        this.lastCloseWasAuthFailure = true
        this.emit('error', new Error(message))
        const socket = this.socket
        this.socket = null
        try {
          socket?.close()
        } catch {}
        this.stopHeartbeat()
        this.clearPendingMessages('Authentication failed')
        if (!this.manualClose) this.scheduleReconnect()
        return
      }
      this.logger.info('Authentication successful')
      this.reconnectAttempts = 0
      this.authFailureAttempts = 0
      this.startHeartbeat()
      this.emit('authenticated')
      return
    }
    if (reqId.startsWith('ping')) {
      if (record.errcode !== 0) {
        this.logger.warn(`Heartbeat ack error: errcode=${String(record.errcode)}, errmsg=${String(record.errmsg)}`)
      } else {
        this.missedPongCount = 0
      }
      return
    }
    if (this.pendingAcks.has(reqId)) {
      this.handleReplyAck(reqId, record)
      return
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), this.heartbeatIntervalMs)
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  private sendHeartbeat(): void {
    if (this.missedPongCount >= MAX_MISSED_PONG) {
      this.logger.warn(`No heartbeat ack received for ${this.missedPongCount} consecutive pings, reconnecting`)
      this.stopHeartbeat()
      const socket = this.socket
      try {
        socket?.close()
      } catch {}
      return
    }
    this.missedPongCount += 1
    try {
      this.send({ cmd: 'ping', headers: { req_id: generateReqId('ping') } })
    } catch (error) {
      this.logger.error(`Failed to send heartbeat: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private scheduleReconnect(): void {
    if (this.manualClose || this.reconnectTimer) return
    if (this.lastCloseWasAuthFailure) {
      if (this.authFailureAttempts >= this.maxAuthFailureAttempts) {
        this.logger.error(`Max auth failure attempts reached (${this.maxAuthFailureAttempts}), giving up`)
        this.emit('error', new Error(`Authentication failed after ${this.maxAuthFailureAttempts} attempts`))
        return
      }
      this.authFailureAttempts += 1
      const delay = Math.min(this.reconnectBaseDelayMs * 2 ** (this.authFailureAttempts - 1), this.reconnectMaxDelayMs)
      this.logger.info(`Auth failed, reconnecting in ${delay}ms (auth attempt ${this.authFailureAttempts}/${this.maxAuthFailureAttempts})...`)
      this.emit('reconnecting', this.authFailureAttempts)
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        if (!this.manualClose) this.connect()
      }, delay)
      return
    }
    this.reconnectAttempts += 1
    const delay = Math.min(this.reconnectBaseDelayMs * 2 ** (this.reconnectAttempts - 1), this.reconnectMaxDelayMs)
    this.logger.info(`Connection lost, reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})...`)
    this.emit('reconnecting', this.reconnectAttempts)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.manualClose) this.connect()
    }, delay)
  }

  replyStream(frame: unknown, streamId: string, content: string, finish = false): Promise<unknown> {
    const reqId = frameHeaderReqId(frame)
    return this.sendReply(reqId, {
      msgtype: 'stream',
      stream: { id: streamId, finish, content },
    })
  }

  private sendReply(reqId: string, body: unknown, cmd = 'aibot_respond_msg'): Promise<unknown> {
    if (!this.socket || this.socket.readyState !== OPEN) {
      return Promise.reject(new Error('WebSocket not connected, unable to send data'))
    }
    return new Promise((resolve, reject) => {
      let queue = this.replyQueues.get(reqId)
      if (!queue) {
        queue = []
        this.replyQueues.set(reqId, queue)
      }
      if (queue.length >= MAX_REPLY_QUEUE_SIZE) {
        reject(new Error(`Reply queue for reqId ${reqId} exceeds max size (${MAX_REPLY_QUEUE_SIZE})`))
        return
      }
      queue.push({ frame: { cmd, headers: { req_id: reqId }, body }, resolve, reject })
      if (queue.length === 1) this.processReplyQueue(reqId)
    })
  }

  private processReplyQueue(reqId: string): void {
    const queue = this.replyQueues.get(reqId)
    if (!queue || queue.length === 0) {
      this.replyQueues.delete(reqId)
      return
    }
    const item = queue[0]
    try {
      this.send(item.frame)
    } catch (error) {
      queue.shift()
      item.reject(error instanceof Error ? error : new Error(String(error)))
      queueMicrotask(() => this.processReplyQueue(reqId))
      return
    }
    const pending: PendingAck = {
      item,
      timer: setTimeout(() => {
        if (this.pendingAcks.get(reqId) !== pending) return
        this.logger.warn(`Reply ack timeout (${this.replyAckTimeoutMs}ms) for reqId: ${reqId}`)
        this.pendingAcks.delete(reqId)
        queue.shift()
        item.reject(new Error(`Reply ack timeout (${this.replyAckTimeoutMs}ms) for reqId: ${reqId}`))
        this.processReplyQueue(reqId)
      }, this.replyAckTimeoutMs),
    }
    this.pendingAcks.set(reqId, pending)
  }

  private handleReplyAck(reqId: string, frame: FrameRecord): void {
    const pending = this.pendingAcks.get(reqId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingAcks.delete(reqId)
    const queue = this.replyQueues.get(reqId)
    if (queue) queue.shift()
    if (frame.errcode !== 0) {
      this.logger.warn(`Reply ack error: reqId=${reqId}, errcode=${String(frame.errcode)}, errmsg=${String(frame.errmsg)}`)
      pending.item.reject(new Error(`Reply ack error: ${String(frame.errmsg ?? frame.errcode)}`))
    } else {
      pending.item.resolve(frame)
    }
    this.processReplyQueue(reqId)
  }

  private clearPendingMessages(reason: string): void {
    const pendingItems = new Set<ReplyQueueItem>()
    for (const [reqId, pending] of this.pendingAcks) {
      clearTimeout(pending.timer)
      pendingItems.add(pending.item)
      pending.item.reject(new Error(`${reason}, reply for reqId: ${reqId} cancelled`))
    }
    this.pendingAcks.clear()
    for (const [reqId, queue] of this.replyQueues) {
      for (const item of queue) {
        if (pendingItems.has(item)) continue
        item.reject(new Error(`${reason}, reply for reqId: ${reqId} cancelled`))
      }
    }
    this.replyQueues.clear()
  }

  async downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }> {
    if (!url) throw new Error('downloadFile: missing url')
    if (typeof fetch !== 'function') throw new Error('downloadFile: fetch is not available in this runtime')
    let response: Response
    try {
      response = await fetch(url)
    } catch (error) {
      throw new Error(`downloadFile: request failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!response.ok) throw new Error(`downloadFile: HTTP ${response.status}`)
    const encrypted = Buffer.from(await response.arrayBuffer())
    const filename = filenameFromContentDisposition(response.headers.get('content-disposition') ?? '')
    if (!aesKey) return { buffer: encrypted, filename }
    return { buffer: decryptWecomMedia(encrypted, aesKey), filename }
  }
}
