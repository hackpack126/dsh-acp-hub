/**
 * Event-driven Notification Dispatcher for dsh-acp-hub (Zero Dependencies).
 *
 * Fires concise alerts on:
 *  - Pending permission approval (`permission`)
 *  - Long-running ACP turn completion (`done`)
 *  - ACP turn error (`error`)
 *  - Quota exhaustion auto-retry / fallback (`quota`)
 *
 * Supports Feishu, WeCom, DingTalk, ntfy, and generic JSON webhooks, plus optional
 * Windows desktop toast notifications. Never sends full transcripts or source code.
 */
import { execFile } from 'node:child_process'

export const DEFAULT_NOTIFICATION_SETTINGS = Object.freeze({
  enabled: false,
  webhookUrl: '',
  webhookFormat: 'auto', // 'auto' | 'feishu' | 'wecom' | 'dingtalk' | 'ntfy' | 'generic'
  webBaseUrl: '',
  desktopToast: false,
  onPermission: true,
  onDone: true,
  onError: true,
  onQuota: true,
  minDoneDurationSec: 20,
  cooldownSec: 10,
})

const ALLOWED_FORMATS = new Set(['auto', 'feishu', 'wecom', 'dingtalk', 'ntfy', 'generic'])
const BLOCKED_METADATA_HOSTS = new Set(['169.254.169.254', '169.254.170.2', 'metadata.google.internal', 'metadata'])

function parseBool(val, fallback) {
  if (typeof val === 'boolean') return val
  if (typeof val === 'number') return val !== 0
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase()
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true
    if (s === 'false' || s === '0' || s === 'no' || s === 'off' || s === '') return false
  }
  return fallback
}

export function validateHttpUrl(rawUrl, { rejectMetadata = true } = {}) {
  const s = String(rawUrl ?? '').trim()
  if (!s) return { valid: true, url: '', reason: '' }
  let parsed
  try {
    parsed = new URL(s)
  } catch {
    return { valid: false, url: '', reason: 'URL 格式无效' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, url: '', reason: '仅允许 http/https 协议' }
  }
  if (parsed.username || parsed.password) {
    return { valid: false, url: '', reason: 'URL 中禁止包含账号凭据' }
  }
  const host = parsed.hostname.toLowerCase()
  if (rejectMetadata && BLOCKED_METADATA_HOSTS.has(host)) {
    return { valid: false, url: '', reason: '禁止向云元数据地址发送请求' }
  }
  return { valid: true, url: s, reason: '' }
}

export function normalizeNotificationSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const rawFormat = String(src.webhookFormat ?? DEFAULT_NOTIFICATION_SETTINGS.webhookFormat).trim().toLowerCase()
  const whCheck = validateHttpUrl(src.webhookUrl ?? '', { rejectMetadata: true })
  const webCheck = validateHttpUrl(String(src.webBaseUrl ?? '').trim().replace(/\/+$/, ''), { rejectMetadata: true })
  const minDone = Number(src.minDoneDurationSec)
  const cooldown = Number(src.cooldownSec)
  return {
    enabled: parseBool(src.enabled, DEFAULT_NOTIFICATION_SETTINGS.enabled),
    webhookUrl: whCheck.valid ? whCheck.url : '',
    webhookFormat: ALLOWED_FORMATS.has(rawFormat) ? rawFormat : 'auto',
    webBaseUrl: webCheck.valid ? webCheck.url.replace(/\/+$/, '') : '',
    desktopToast: parseBool(src.desktopToast, DEFAULT_NOTIFICATION_SETTINGS.desktopToast),
    onPermission: parseBool(src.onPermission, DEFAULT_NOTIFICATION_SETTINGS.onPermission),
    onDone: parseBool(src.onDone, DEFAULT_NOTIFICATION_SETTINGS.onDone),
    onError: parseBool(src.onError, DEFAULT_NOTIFICATION_SETTINGS.onError),
    onQuota: parseBool(src.onQuota, DEFAULT_NOTIFICATION_SETTINGS.onQuota),
    minDoneDurationSec: Number.isFinite(minDone) ? Math.max(0, Math.min(3600, Math.trunc(minDone))) : 20,
    cooldownSec: Number.isFinite(cooldown) ? Math.max(0, Math.min(600, Math.trunc(cooldown))) : 10,
  }
}

export function detectWebhookFormat(format, webhookUrl) {
  if (format && format !== 'auto' && ALLOWED_FORMATS.has(format)) return format
  const u = String(webhookUrl ?? '').toLowerCase()
  if (u.includes('feishu.cn') || u.includes('larksuite.com')) return 'feishu'
  if (u.includes('qyapi.weixin.qq.com')) return 'wecom'
  if (u.includes('oapi.dingtalk.com')) return 'dingtalk'
  if (u.includes('ntfy.sh') || /\/ntfy\b/.test(u)) return 'ntfy'
  return 'generic'
}

export function buildNotificationMessage(event, webBaseUrl = '') {
  const kind = String(event?.kind || 'info')
  const titleMap = {
    permission: '⚠️ ACP 待权限审批',
    done: '✅ ACP 任务已完成',
    error: '❌ ACP 任务异常',
    quota: '⏳ ACP 触发额度策略',
    test: '🔔 DSH ACP Hub 推送连通测试',
  }
  const heading = titleMap[kind] || 'ℹ️ ACP Hub 通知'
  const lines = [heading]
  if (event?.title) lines.push(`会话：${String(event.title).slice(0, 80)}`)
  const meta = []
  if (event?.agentId) meta.push(`引擎 ${event.agentId}`)
  if (event?.turn) meta.push(`第 ${event.turn} 轮`)
  if (Number.isFinite(event?.durationMs) && event.durationMs > 0) {
    meta.push(`耗时 ${Math.max(1, Math.round(event.durationMs / 1000))}s`)
  }
  if (meta.length > 0) lines.push(`状态：${meta.join(' · ')}`)
  if (event?.detail) lines.push(`详情：${String(event.detail).slice(0, 200)}`)
  if (event?.diffStat) lines.push(`变更：${String(event.diffStat).slice(0, 140)}`)
  if (event?.childId && event.childId !== 'test') lines.push(`会话 ID：${String(event.childId).slice(0, 48)}`)
  const linkUrl = webBaseUrl ? `${webBaseUrl}` : ''
  if (linkUrl) lines.push(`Web 入口：${linkUrl}`)
  return {
    heading,
    text: lines.join('\n'),
    linkUrl,
  }
}

export function formatWebhookRequest(format, webhookUrl, event, webBaseUrl = '') {
  const resolved = detectWebhookFormat(format, webhookUrl)
  const msg = buildNotificationMessage(event, webBaseUrl)
  if (resolved === 'feishu') {
    return {
      format: resolved,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        msg_type: 'text',
        content: { text: msg.text },
      }),
    }
  }
  if (resolved === 'wecom') {
    return {
      format: resolved,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { content: msg.text },
      }),
    }
  }
  if (resolved === 'dingtalk') {
    return {
      format: resolved,
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title: msg.heading, text: msg.text.replace(/\n/g, '\n\n') },
      }),
    }
  }
  if (resolved === 'ntfy') {
    const rawHeading = String(msg.heading || 'DSH ACP Hub').replace(/[\r\n]+/g, ' ').trim()
    const priority = event?.kind === 'permission' || event?.kind === 'error' ? '4' : '3'
    // Pass UTF-8 title & priority via ntfy query params (supported natively by ntfy alongside RFC 2047 headers).
    let targetUrl = webhookUrl
    try {
      const u = new URL(webhookUrl)
      u.searchParams.set('title', rawHeading)
      u.searchParams.set('priority', priority)
      targetUrl = u.toString()
    } catch {}
    return {
      format: resolved,
      url: targetUrl,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
      },
      body: msg.text,
    }
  }
  return {
    format: 'generic',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      source: 'dsh-acp-hub',
      kind: event?.kind || 'info',
      heading: msg.heading,
      text: msg.text,
      childId: event?.childId || '',
      title: event?.title || '',
      agentId: event?.agentId || '',
      turn: event?.turn || 0,
      detail: event?.detail || '',
      diffStat: event?.diffStat || '',
      url: msg.linkUrl,
      timestamp: Date.now(),
    }),
  }
}

export function buildWindowsToastEncodedCommand(heading, bodyText) {
  const cleanTitle = String(heading || 'DSH ACP Hub').replace(/['"`\r\n]/g, ' ').slice(0, 80)
  const cleanBody = String(bodyText || '').replace(/['"`\r\n]/g, ' ').slice(0, 200)
  const psScript = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.Visible = $true',
    `$n.ShowBalloonTip(4000, '${cleanTitle}', '${cleanBody}', [System.Windows.Forms.ToolTipIcon]::Info)`,
    'Start-Sleep -Milliseconds 3500',
    '$n.Dispose()',
  ].join('; ')
  return Buffer.from(psScript, 'utf16le').toString('base64')
}

function sendWindowsToastAsync(heading, bodyText) {
  if (process.platform !== 'win32') return Promise.resolve(false)
  const encoded = buildWindowsToastEncodedCommand(heading, bodyText)
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      timeout: 7000,
      windowsHide: true,
    }, (err) => resolve(!err))
  })
}

export function createNotifierService({
  getSettings = () => DEFAULT_NOTIFICATION_SETTINGS,
  logger = null,
  fetchImpl = null,
  sendToastImpl = sendWindowsToastAsync,
} = {}) {
  const lastSentAt = new Map() // `${childId}:${kind}` -> ts
  const recentLog = [] // ring buffer of last 20 dispatch attempts (no webhook URL leaked)

  function recordLog(entry) {
    recentLog.push({ at: Date.now(), ...entry })
    if (recentLog.length > 20) recentLog.splice(0, recentLog.length - 20)
  }

  async function notifyEvent(event = {}) {
    const kind = String(event?.kind || 'info')
    const settings = normalizeNotificationSettings(getSettings())
    const isTest = kind === 'test'

    if (!isTest) {
      if (!settings.enabled) return { sent: false, skippedReason: 'disabled' }
      if (kind === 'permission' && !settings.onPermission) return { sent: false, skippedReason: 'kind-disabled' }
      if (kind === 'done' && !settings.onDone) return { sent: false, skippedReason: 'kind-disabled' }
      if (kind === 'error' && !settings.onError) return { sent: false, skippedReason: 'kind-disabled' }
      if (kind === 'quota' && !settings.onQuota) return { sent: false, skippedReason: 'kind-disabled' }
      if (kind === 'done' && settings.minDoneDurationSec > 0) {
        const durSec = Number(event?.durationMs || 0) / 1000
        if (durSec < settings.minDoneDurationSec) return { sent: false, skippedReason: 'below-min-duration' }
      }
    }

    // Check configured channels BEFORE recording cooldown so unconfigured periods never swallow later real alerts.
    if (!settings.webhookUrl && !settings.desktopToast) {
      return { sent: false, skippedReason: 'no-channel-configured' }
    }

    if (!isTest && settings.cooldownSec > 0) {
      const key = `${event?.childId || ''}:${kind}`
      const prev = lastSentAt.get(key) || 0
      if (Date.now() - prev < settings.cooldownSec * 1000) {
        return { sent: false, skippedReason: 'cooldown' }
      }
      lastSentAt.set(key, Date.now())
    }

    // Yield one macrotask so caller turn-settlement paths never block synchronously.
    await new Promise(r => setImmediate(r))

    let webhookOk = false
    let webhookStatus = 0
    let webhookError = ''
    let toastSent = false

    const msg = buildNotificationMessage(event, settings.webBaseUrl)

    if (settings.webhookUrl) {
      const doFetch = fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null)
      if (doFetch) {
        const req = formatWebhookRequest(settings.webhookFormat, settings.webhookUrl, event, settings.webBaseUrl)
        const drainResponse = async (r) => {
          try {
            if (typeof r?.body?.cancel === 'function') await r.body.cancel()
            else if (typeof r?.arrayBuffer === 'function') await r.arrayBuffer()
            else if (typeof r?.text === 'function') await r.text()
          } catch {}
        }
        const postOnce = (targetUrl) => doFetch(targetUrl, {
          method: 'POST',
          headers: req.headers,
          body: req.body,
          redirect: 'manual',
          signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(8000)
            : undefined,
        })
        try {
          const initialUrl = req.url || settings.webhookUrl
          let resp = await postOnce(initialUrl)
          webhookStatus = Number(resp?.status || 0)
          // Allow a single safe 301/308 http->https upgrade on the exact same host (preserves legacy http webhook configs without SSRF bypass).
          if (webhookStatus === 301 || webhookStatus === 308) {
            const loc = typeof resp?.headers?.get === 'function'
              ? resp.headers.get('location')
              : (resp?.headers?.location || resp?.headers?.Location || '')
            if (loc) {
              try {
                const fromUrl = new URL(initialUrl)
                const nextUrl = new URL(loc, fromUrl)
                const validNext = validateHttpUrl(nextUrl.toString(), { rejectMetadata: true })
                const isSafeHttpsUpgrade = validNext.valid
                  && fromUrl.protocol === 'http:'
                  && nextUrl.protocol === 'https:'
                  && fromUrl.hostname.toLowerCase() === nextUrl.hostname.toLowerCase()
                if (isSafeHttpsUpgrade) {
                  await drainResponse(resp)
                  resp = await postOnce(nextUrl.toString())
                  webhookStatus = Number(resp?.status || 0)
                }
              } catch {}
            }
          }
          webhookOk = Boolean(resp?.ok || (webhookStatus >= 200 && webhookStatus < 300))
          if (!webhookOk) {
            await drainResponse(resp)
            webhookError = webhookStatus >= 300 && webhookStatus < 400
              ? `HTTP ${webhookStatus} (redirect blocked — 请直接使用最终 HTTPS 地址)`
              : `HTTP ${webhookStatus}`
          } else if (
            (req.format === 'feishu' || req.format === 'wecom' || req.format === 'dingtalk')
            && (typeof resp?.text === 'function' || typeof resp?.json === 'function')
          ) {
            // Only apply IM-bot logical error-code checks to Feishu / WeCom / DingTalk (never generic `{"code":200}`).
            try {
              const rawText = typeof resp.text === 'function'
                ? await resp.text()
                : JSON.stringify(await resp.json())
              const parsed = rawText && rawText.trim().startsWith('{') ? JSON.parse(rawText) : null
              if (parsed && typeof parsed === 'object') {
                if (req.format === 'feishu') {
                  if (typeof parsed.code === 'number' && parsed.code !== 0) {
                    webhookOk = false
                    webhookError = `code=${parsed.code}: ${String(parsed.msg || parsed.message || 'feishu rejected').slice(0, 120)}`
                  } else if (typeof parsed.StatusCode === 'number' && parsed.StatusCode !== 0) {
                    webhookOk = false
                    webhookError = `StatusCode=${parsed.StatusCode}: ${String(parsed.StatusMessage || 'feishu rejected').slice(0, 120)}`
                  }
                } else if (typeof parsed.errcode === 'number' && parsed.errcode !== 0) {
                  webhookOk = false
                  webhookError = `errcode=${parsed.errcode}: ${String(parsed.errmsg || 'webhook rejected').slice(0, 120)}`
                }
              }
            } catch {}
          } else {
            // Drain unread body for generic/ntfy responses so pooled connections are released immediately.
            await drainResponse(resp)
          }
        } catch (err) {
          webhookError = String(err?.message ?? err).slice(0, 180)
          logger?.warn?.(`acp-hub: webhook notify (${kind}) failed: ${webhookError}`)
        }
      }
    }

    if (settings.desktopToast) {
      try {
        toastSent = Boolean(await sendToastImpl(msg.heading, msg.text))
      } catch {
        toastSent = false
      }
    }

    const sent = webhookOk || toastSent
    recordLog({
      kind,
      childId: event?.childId || '',
      sent,
      webhookStatus,
      toastSent,
      ...(webhookError ? { error: webhookError } : {}),
    })
    return {
      sent,
      webhookOk,
      webhookStatus,
      toastSent,
      ...(webhookError ? { error: webhookError } : {}),
    }
  }

  function getRecentDeliveries() {
    return [...recentLog].reverse()
  }

  return {
    notifyEvent,
    getRecentDeliveries,
  }
}
