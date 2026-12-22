// WeCom "scan QR to create an API-mode smart bot" protocol.
// GET https://work.weixin.qq.com/ai/qc/generate?source=wecom_cli_external&plat=<1|2|3>
//   -> { data: { scode, auth_url } }
// GET https://work.weixin.qq.com/ai/qc/query_result?scode=<scode>
//   -> { data: { status, bot_info?: { botid, secret } } }
export const QR_SOURCE = 'wecom_cli_external'
export const QR_GENERATE_URL = 'https://work.weixin.qq.com/ai/qc/generate'
export const QR_QUERY_URL = 'https://work.weixin.qq.com/ai/qc/query_result'
export const QR_POLL_INTERVAL_MS = 3000
export const QR_TTL_MS = 5 * 60 * 1000

export function qrPlatCode(platform = process.platform): number {
  if (platform === 'darwin') return 1
  if (platform === 'win32') return 2
  if (platform === 'linux') return 3
  return 0
}

export function qrGenerateUrl(platform = process.platform): string {
  return `${QR_GENERATE_URL}?source=${QR_SOURCE}&plat=${qrPlatCode(platform)}`
}

export function qrQueryUrl(scode: string): string {
  return `${QR_QUERY_URL}?scode=${encodeURIComponent(String(scode ?? ''))}`
}

export type QrStartResult = { ok: true; scode: string; authUrl: string } | { ok: false; error: string }
export type QrPollResult =
  | { status: string; kind: 'init' | 'pending' }
  | { status: string; kind: 'success'; botId: string; secret: string }
  | { status: string; kind: 'expired' | 'cancel' | 'fail' | 'error'; error: string }

export function parseQrGenerateResponse(json: unknown): QrStartResult {
  const data = json && typeof json === 'object' ? (json as { data?: unknown }).data : null
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  const scode = typeof record?.scode === 'string' ? record.scode.trim() : ''
  const authUrl = typeof record?.auth_url === 'string' ? record.auth_url.trim() : ''
  if (!scode || !authUrl) return { ok: false, error: '企微返回的二维码数据异常（缺少 scode 或 auth_url）' }
  return { ok: true, scode, authUrl }
}

export function parseQrQueryResponse(json: unknown): QrPollResult {
  const data = json && typeof json === 'object' ? (json as { data?: unknown }).data : null
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : null
  const status = typeof record?.status === 'string' ? record.status.trim().toLowerCase() : ''
  if (!status) return { status: '', kind: 'error', error: '企微返回的扫码状态为空' }
  if (status === 'success') {
    const info = record?.bot_info && typeof record.bot_info === 'object' ? (record.bot_info as Record<string, unknown>) : null
    const botId = typeof info?.botid === 'string' ? info.botid.trim() : ''
    const secret = typeof info?.secret === 'string' ? info.secret.trim() : ''
    if (!botId || !secret) return { status, kind: 'error', error: '扫码成功但企微未返回完整 Bot 信息，请重新生成二维码' }
    return { status, kind: 'success', botId, secret }
  }
  if (/expire/.test(status)) return { status, kind: 'expired', error: '二维码已过期，请重新生成' }
  if (/cancel/.test(status)) return { status, kind: 'cancel', error: '已取消扫码，请重新生成二维码' }
  if (/fail|error/.test(status)) return { status, kind: 'fail', error: '企微返回扫码失败，请重新生成二维码' }
  if (/continue|scanned|scan/.test(status)) return { status, kind: 'pending' }
  return { status, kind: 'init' }
}

async function getJson(url: string, timeoutMs = 15_000): Promise<unknown> {
  if (typeof fetch !== 'function') throw new Error('当前运行环境缺少 fetch')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { method: 'GET', signal: controller.signal })
    const text = await response.text()
    if (!response.ok) throw new Error(`企微接口 HTTP ${response.status}`)
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('企微接口返回的不是 JSON')
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function requestQrCode(platform = process.platform): Promise<QrStartResult> {
  try {
    const json = await getJson(qrGenerateUrl(platform))
    return parseQrGenerateResponse(json)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

export async function pollQrCode(scode: string): Promise<QrPollResult> {
  try {
    const json = await getJson(qrQueryUrl(scode))
    return parseQrQueryResponse(json)
  } catch (error) {
    return { status: '', kind: 'error', error: error instanceof Error ? error.message : String(error) }
  }
}
