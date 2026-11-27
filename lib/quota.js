/**
 * Antigravity Account Quota Probe (Official CLI `/usage` Path).
 *
 * Runs the unmodified `agy` CLI with `--output-format json --print=/usage`
 * (zero LLM turns, zero tokens consumed, no private token scraping or UA spoofing)
 * with async execution, 5-minute TTL caching, in-flight request deduplication,
 * and stale-on-error fallback.
 */
import { execFile } from 'node:child_process'

function clampFraction(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  return Math.max(0, Math.min(1, num))
}

function normalizeWindowKey(windowVal, nameVal = '') {
  const w = String(windowVal || '').trim().toLowerCase()
  if (w === '5h' || w === 'five_hour' || w === 'five-hour') return '5h'
  if (w === 'weekly' || w === 'week' || w === '7d') return 'weekly'
  const label = String(nameVal || '').toLowerCase()
  if (label.includes('five hour') || label.includes('5-hour') || label.includes('5h')) return '5h'
  if (label.includes('weekly') || label.includes('week')) return 'weekly'
  return w || 'other'
}

/** Deterministic display order: 5-hour limit, then weekly, then anything else. */
function windowSortRank(windowKey) {
  if (windowKey === '5h') return 0
  if (windowKey === 'weekly') return 1
  return 2
}

function parseTsvQuotaText(raw) {
  const lines = String(raw || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const groupMap = new Map()
  for (const line of lines) {
    const parts = line.split('\t').map(p => p.trim())
    if (parts.length < 3) continue
    const [groupName, label, pctRaw, resetTime = ''] = parts
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw)
    if (!pctMatch) continue
    const pct = Math.max(0, Math.min(100, Number(pctMatch[1])))
    const fraction = pct / 100
    const window = normalizeWindowKey('', label)
    if (!groupMap.has(groupName)) {
      groupMap.set(groupName, { name: groupName, description: '', buckets: [] })
    }
    groupMap.get(groupName).buckets.push({
      id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${window}`,
      name: label,
      window,
      remainingFraction: fraction,
      remainingPercent: Math.round(pct),
      resetTime: resetTime || '',
      description: '',
    })
  }
  for (const group of groupMap.values()) {
    group.buckets.sort((a, b) => windowSortRank(a.window) - windowSortRank(b.window))
  }
  return Array.from(groupMap.values())
}

/**
 * Parse stdout from `agy --output-format json --print=/usage` (or plain TSV fallback).
 */
export function parseAntigravityQuotaOutput(stdout) {
  const text = String(stdout ?? '').trim()
  if (!text) return null

  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    // Handle leading non-JSON chatter if any by locating the outermost JSON object.
    const firstBrace = text.indexOf('{')
    const lastBrace = text.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(text.slice(firstBrace, lastBrace + 1))
      } catch {}
    }
  }

  if (parsed && typeof parsed === 'object') {
    const data = parsed.command?.data || parsed.data || null
    const rawGroups = Array.isArray(data?.groups) ? data.groups : []
    const groups = rawGroups
      .filter(g => g && typeof g === 'object' && Array.isArray(g.buckets))
      .map((g) => ({
        name: String(g.name || 'Models'),
        description: typeof g.description === 'string' ? g.description : '',
        buckets: g.buckets
          .filter(b => b && typeof b === 'object')
          .map((b) => {
            // Newer CLI builds may expose a percentage instead of a 0..1 fraction.
            let frac = clampFraction(b.remaining_fraction ?? b.remainingFraction)
            if (frac === null) {
              const rawPct = b.remaining_percent ?? b.remainingPercent
              if (rawPct !== null && rawPct !== undefined && rawPct !== '' && typeof rawPct !== 'boolean') {
                const pctDirect = Number(rawPct)
                if (Number.isFinite(pctDirect)) frac = clampFraction(pctDirect / 100)
              }
            }
            const pct = frac !== null ? Math.round(frac * 100) : null
            const window = normalizeWindowKey(b.window, b.name)
            return {
              id: String(b.id || `${String(g.name || 'm').toLowerCase()}-${window}`),
              name: String(b.name || window),
              window,
              remainingFraction: frac,
              remainingPercent: pct,
              resetTime: typeof (b.reset_time ?? b.resetTime) === 'string'
                ? String(b.reset_time ?? b.resetTime)
                : '',
              description: typeof b.description === 'string' ? b.description : '',
            }
          })
          .filter(b => b.remainingPercent !== null)
          .sort((a, b) => windowSortRank(a.window) - windowSortRank(b.window)),
      }))
      .filter(g => g.buckets.length > 0)

    if (groups.length > 0) {
      return {
        description: typeof data?.description === 'string' ? data.description : '',
        groups,
      }
    }
    if (typeof parsed.response === 'string' && parsed.response.trim()) {
      const tsvGroups = parseTsvQuotaText(parsed.response)
      if (tsvGroups.length > 0) {
        return { description: '', groups: tsvGroups }
      }
    }
  }

  const tsvGroups = parseTsvQuotaText(text)
  if (tsvGroups.length > 0) {
    return { description: '', groups: tsvGroups }
  }
  return null
}

/** Pick the most actionable line(s) from agy's very noisy stderr. */
function summarizeCliError(stderr, stdout, fallback) {
  const lines = String(stderr || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const fatal = lines.filter(l => /^(?:fatal|error):/i.test(l))
  const picked = fatal.length > 0 ? fatal.slice(-3).join(' | ') : lines.slice(-3).join(' | ')
  return String(picked || stdout || fallback || 'agy quota query failed').trim().slice(0, 300)
}

function defaultRunCli(binary, args, { timeoutMs = 15_000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(binary || ''))
    const execCmd = isWinBatch ? (process.env.ComSpec || 'cmd.exe') : binary
    const execArgs = isWinBatch ? ['/d', '/s', '/c', binary, ...args] : args
    execFile(execCmd, execArgs, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      env,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        // `agy` is known to emit a complete JSON payload and still exit non-zero
        // (log-write failures, update checks, shutdown noise). Keep stdout on the
        // error so the service can salvage a valid payload before giving up.
        const wrapped = new Error(summarizeCliError(stderr, stdout, error.message || error))
        wrapped.stdout = String(stdout || '')
        wrapped.stderr = String(stderr || '')
        wrapped.exitCode = typeof error.code === 'number' ? error.code : undefined
        wrapped.killed = Boolean(error.killed)
        reject(wrapped)
        return
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function buildQuotaEnvKey(env) {
  if (!env || env === process.env) return ''
  const tracked = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'AGY_BIN', 'GOOGLE_APPLICATION_CREDENTIALS']
  return tracked
    .filter(k => env[k] !== undefined && env[k] !== process.env[k])
    .map(k => `${k}=${String(env[k])}`)
    .join('\0')
}

export function createQuotaService({
  ttlMs = 5 * 60_000,
  timeoutMs = 18_000,
  runCli = defaultRunCli,
} = {}) {
  const cache = new Map()
  const inflight = new Map()

  async function queryAntigravityQuota(binary, { forceRefresh = false, env = process.env } = {}) {
    const binPath = String(binary || '').trim()
    if (!binPath) {
      return { ok: false, error: '未找到 Antigravity CLI (agy)，请先在 ACP Hub 配置或安装。' }
    }
    const envDigest = buildQuotaEnvKey(env)
    const key = envDigest ? `${binPath}\0${envDigest}` : binPath
    const now = Date.now()
    const cached = cache.get(key)
    if (!forceRefresh && cached && (now - cached.fetchedAt) < ttlMs) {
      return {
        ok: true,
        cached: true,
        stale: false,
        fetchedAt: cached.fetchedAt,
        groups: cached.groups,
        description: cached.description,
      }
    }

    if (inflight.has(key)) {
      return await inflight.get(key)
    }

    const promise = (async () => {
      try {
        const { stdout } = await runCli(binPath, ['--output-format', 'json', '--print=/usage'], { timeoutMs, env })
        const parsed = parseAntigravityQuotaOutput(stdout)
        if (!parsed || !Array.isArray(parsed.groups) || parsed.groups.length === 0) {
          throw new Error('Antigravity CLI 未返回可解析的额度数据（可能尚未完成 OAuth 登录）')
        }
        const entry = {
          fetchedAt: Date.now(),
          groups: parsed.groups,
          description: parsed.description || '',
        }
        cache.set(key, entry)
        return {
          ok: true,
          cached: false,
          stale: false,
          fetchedAt: entry.fetchedAt,
          groups: entry.groups,
          description: entry.description,
        }
      } catch (error) {
        const message = String(error?.message ?? error)
        // A non-zero exit can still carry a perfectly good `/usage` payload on stdout
        // (the CLI logs its own failures to stderr). Prefer the data over the exit code.
        const salvaged = parseAntigravityQuotaOutput(error?.stdout)
        if (salvaged && Array.isArray(salvaged.groups) && salvaged.groups.length > 0) {
          const entry = {
            fetchedAt: Date.now(),
            groups: salvaged.groups,
            description: salvaged.description || '',
          }
          cache.set(key, entry)
          return {
            ok: true,
            cached: false,
            stale: false,
            recovered: true,
            warning: message,
            fetchedAt: entry.fetchedAt,
            groups: entry.groups,
            description: entry.description,
          }
        }
        if (cached) {
          return {
            ok: true,
            cached: true,
            stale: true,
            fetchedAt: cached.fetchedAt,
            groups: cached.groups,
            description: cached.description,
            error: message,
          }
        }
        return { ok: false, error: message }
      } finally {
        inflight.delete(key)
      }
    })()

    inflight.set(key, promise)
    return await promise
  }

  function clearQuotaCache() {
    cache.clear()
  }

  return {
    queryAntigravityQuota,
    clearQuotaCache,
  }
}
