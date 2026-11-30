/**
 * Turn settlement helpers for the ACP hub.
 *
 * Everything here is deliberately free of DSH host objects: the finalizer passes
 * plain values in, and gets plain values (or one written file) back. That keeps
 * the rules below testable without booting a profile.
 *
 * The rules encode three failures the previous finalizer had:
 *   1. the closing message was silently sliced at 14k, so the parent could not
 *      tell a complete report from a truncated one;
 *   2. a child that did real work but ended with "Done." sent the parent nothing;
 *   3. the post-turn checkpoint committed *after* the notice was sent, so reading
 *      it raced and could return the previous turn's diff.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve, basename, sep } from 'node:path'

export const SETTLEMENT_DEFAULTS = Object.freeze({
  /** 'enhanced' enables spill + bounded checkpoint wait; 'legacy' reproduces v0.6.2. */
  mode: 'enhanced',
  /** Closing text longer than this is written to disk; the notice keeps a preview. */
  spillThreshold: 6000,
  /** Characters kept inline when a closing report is spilled. */
  previewChars: 2000,
  /** A completed turn shorter than this that also ran tools is treated as a stub. */
  shortReplyChars: 240,
  /** Bounded wait for the post-turn checkpoint before the notice leaves. */
  checkpointWaitMs: 1500,
  /** Legacy hard cap, kept so `legacy` mode is byte-for-byte the old behaviour. */
  legacyNoticeChars: 14000,
})

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/**
 * Accept `settlement: 'enhanced'`, or `settlement: { mode, spillThreshold, ... }`
 * from the plugin config. Unknown shapes fall back to the enhanced defaults rather
 * than disabling the feature by accident.
 */
export function normalizeSettlement(config = {}) {
  const raw = config?.settlement
  const input = typeof raw === 'string'
    ? { mode: raw }
    : (raw && typeof raw === 'object' ? raw : {})
  const legacy = String(input.mode ?? SETTLEMENT_DEFAULTS.mode).toLowerCase() === 'legacy'
  return {
    mode: legacy ? 'legacy' : 'enhanced',
    spillThreshold: clampInt(input.spillThreshold, SETTLEMENT_DEFAULTS.spillThreshold, 400, 200_000),
    previewChars: clampInt(input.previewChars, SETTLEMENT_DEFAULTS.previewChars, 200, 20_000),
    shortReplyChars: clampInt(input.shortReplyChars, SETTLEMENT_DEFAULTS.shortReplyChars, 0, 4_000),
    checkpointWaitMs: clampInt(input.checkpointWaitMs, SETTLEMENT_DEFAULTS.checkpointWaitMs, 0, 10_000),
    legacyNoticeChars: SETTLEMENT_DEFAULTS.legacyNoticeChars,
  }
}

/**
 * Await `promise` for at most `ms`. Never rejects and never leaves an unhandled
 * rejection behind — a failed checkpoint must degrade to `error`, not crash the
 * detached finalizer.
 *
 * @returns {Promise<{value: unknown, timedOut: boolean, error: unknown}>}
 */
export async function withDeadline(promise, ms) {
  const budget = Number.isFinite(Number(ms)) ? Math.max(0, Math.trunc(Number(ms))) : 0
  const settled = Promise.resolve(promise)
    .then(value => ({ value, timedOut: false, error: null }))
    .catch(error => ({ value: null, timedOut: false, error }))
  if (budget === 0) {
    // No budget: report a timeout immediately but still observe the promise so a
    // later rejection cannot surface as unhandled.
    void settled.catch(() => {})
    return { value: null, timedOut: true, error: null }
  }
  let timer = null
  const timeout = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout({ value: null, timedOut: true, error: null }), budget)
    if (typeof timer?.unref === 'function') timer.unref()
  })
  try {
    return await Promise.race([settled, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Decide what the parent should see for this turn.
 *
 * `busy` means "this turn actually did work": a finished tool call, or a streamed tool
 * call. Step count and text/reasoning blocks are NOT work — engines routinely use a
 * planning step before answering, so counting steps marked every one-word reply as busy.
 */
export function decideClosingReport({
  stepText = '',
  stop = 'completed',
  step = 1,
  stepSettled = false,
  toolCallCount = 0,
  toolResultSeen = false,
  shortReplyChars = SETTLEMENT_DEFAULTS.shortReplyChars,
} = {}) {
  const text = String(stepText ?? '').trim()
  const busy = Boolean(toolResultSeen) || Number(toolCallCount) > 0
  const threshold = Number.isFinite(Number(shortReplyChars))
    ? Math.max(0, Number(shortReplyChars))
    : SETTLEMENT_DEFAULTS.shortReplyChars
  const needsBridgeFallback = stop === 'completed'
    && (text.length === 0 || (text.length < threshold && busy))
  return { text, busy, needsBridgeFallback, stepSettled: Boolean(stepSettled), step: Number(step) || 1 }
}

/** Keep a child id usable as a single path segment. */
export function sanitizeChildId(childId) {
  return String(childId ?? '').replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 120) || 'unknown-child'
}

/**
 * Locate (and optionally create) the spill directory for one child session.
 *
 * Preference order:
 *   1. `<DSH_HOME>/sessions/<group>/<childId>/acp-turns` — inside the session the
 *      host already owns, so `deleteAcpSession` reaps the spill with the session
 *      and nothing lands in the user's repository;
 *   2. `<DSH_HOME>/acp-turns/<childId>` — sessions root missing or unreadable.
 *
 * The second form is still outside any workspace, so it can never pollute a git
 * checkpoint diff.
 */
export function resolveSessionTurnsDir(homeRoot, childId, { create = true } = {}) {
  const safeId = sanitizeChildId(childId)
  const root = String(homeRoot ?? '').trim()
  if (!root) return null
  const sessionsRoot = resolve(root, 'sessions')
  let chosen = null
  try {
    if (existsSync(sessionsRoot)) {
      for (const group of readdirSync(sessionsRoot)) {
        const candidate = resolve(sessionsRoot, group, childId)
        // Defense-in-depth: never follow a crafted childId out of the group dir.
        if (!candidate.startsWith(`${resolve(sessionsRoot, group)}${sep}`)) continue
        if (basename(candidate) !== String(childId)) continue
        if (existsSync(candidate)) {
          chosen = join(candidate, 'acp-turns')
          break
        }
      }
    }
  } catch {
    chosen = null
  }
  if (!chosen) chosen = join(resolve(root, 'acp-turns'), safeId)
  if (create) {
    try {
      mkdirSync(chosen, { recursive: true })
    } catch {
      return null
    }
  }
  return chosen
}

/**
 * Write a long closing report next to its session.
 * @returns {{path: string, chars: number, bytes: number} | null}
 */
export function spillClosingReport({ dir, turn, text }) {
  if (!dir) return null
  const body = String(text ?? '')
  if (!body.trim()) return null
  const target = join(dir, `turn-${Number(turn) || 0}-closing.md`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(target, body.endsWith('\n') ? body : `${body}\n`, 'utf8')
    return { path: target, chars: body.length, bytes: Buffer.byteLength(body, 'utf8') }
  } catch {
    return null
  }
}

/**
 * Compact, engine-neutral digest of a 6-slot ContextBridge.
 *
 * `formatContextBridgePrefix` is shaped for engine handoff ("transferred from a
 * previous engine"); the parent needs a plain summary instead, and must not be
 * told to treat it as instructions.
 */
export function formatBridgeDigest(bridge, { maxTurns = 2 } = {}) {
  if (!bridge) return ''
  const lines = []
  if (bridge.unfinishedPlan) lines.push(`[Plan]\n${bridge.unfinishedPlan}`)
  if (bridge.taskState) lines.push(`[Task State]\n${bridge.taskState}`)
  if (Array.isArray(bridge.keyFiles) && bridge.keyFiles.length > 0) {
    lines.push(`[Key Files]\n${bridge.keyFiles.map(f => `- ${f}`).join('\n')}`)
  }
  if (Array.isArray(bridge.toolResults) && bridge.toolResults.length > 0) {
    lines.push(`[Recent Tool Outputs]\n${bridge.toolResults.map(r => `- ${r}`).join('\n')}`)
  }
  const turns = Array.isArray(bridge.recentTurns) ? bridge.recentTurns.slice(-maxTurns) : []
  if (turns.length > 0) {
    lines.push(`[Recent Conversation]\n${turns
      .map(t => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.text}`)
      .join('\n')}`)
  }
  if (lines.length === 0 && bridge.rollingSummary) lines.push(`[Earlier Summary]\n${bridge.rollingSummary}`)
  if (lines.length === 0) return ''
  return lines.join('\n\n')
}

/**
 * Compose the single fan-in notice for a `batchId`.
 *
 * A batch exists so N parallel children wake the parent once with ONE comparable
 * table instead of N separate turns. The text stays engine-neutral and keeps the
 * same "Background ACP subagent …" framing, so a batch notice is recognisable as
 * the same kind of event as a single one.
 */
export function buildBatchNotice({
  batchId = '',
  entries = [],
  expected = 0,
  windowMs = 0,
} = {}) {
  const total = expected > 0 ? expected : entries.length
  // Derived, never trusted from the caller: `expected` is the batch's own count, so
  // the "did not report" line can never disagree with the "N of M" headline.
  const missing = Math.max(0, total - entries.length)
  const head = `Background ACP batch ${batchId} settled: ${entries.length} of ${total} child session(s) reported.`
  const lines = [head]
  if (windowMs > 0) {
    lines.push(`The first result was held for up to ${windowMs} ms to fan the rest in.`)
  }
  if (missing > 0) {
    lines.push(`${missing} child session(s) in this batch had not reported yet; they will notify separately.`)
  }
  lines.push('')
  for (const entry of entries) {
    const label = String(entry?.label ?? 'ACP agent')
    const key = String(entry?.agentKey ?? '')
    const stop = String(entry?.stop ?? 'completed')
    const turn = Number(entry?.turn) || 1
    const stat = String(entry?.diffStat ?? '').trim()
    lines.push(`### ${label} (${key}, childId=${entry?.childId ?? ''}, R${turn}) — ${stop}`)
    if (stat) lines.push(`diff: ${stat}`)
    if (entry?.checkpointPending) lines.push('checkpoint: still committing this turn')
    const closing = String(entry?.closingText ?? '').trim()
    if (closing) {
      const preview = closing.length > 900 ? `${closing.slice(0, 900)}\n…[preview]` : closing
      lines.push(preview)
    } else {
      lines.push('It left no closing message.')
    }
    if (entry?.bridgeDigest) lines.push(`structured summary:\n${entry.bridgeDigest}`)
    if (entry?.concurrentWorkspaceWrites) {
      lines.push('caution: another ACP child was running in the same workspace during this turn, so this diff may include its changes.')
    }
    if (entry?.spillPath) lines.push(`full report: ${entry.spillPath}`)
    lines.push('')
  }
  lines.push('Use acp_inspect with a childId above for its diff, ContextBridge summary or full spilled report.')
  return lines.join('\n')
}

/**
 * Render `git diff --name-status` results compactly. The checkpoint already
 * caps at 15 files; the notice shows fewer so a huge change set cannot crowd out
 * the closing message.
 */
export function formatChangedFiles(diff, { maxFiles = 12 } = {}) {
  if (!diff || typeof diff !== 'object') return ''
  const files = Array.isArray(diff.files) ? diff.files : []
  const stat = String(diff.stat ?? '').trim()
  if (!diff.changed && files.length === 0) return ''
  const lines = []
  if (stat) lines.push(`Changed files this turn: ${stat}`)
  for (const file of files.slice(0, maxFiles)) {
    const status = String(file?.status ?? 'M').trim() || 'M'
    const path = String(file?.path ?? file?.openPath ?? '').trim()
    if (path) lines.push(`  ${status} ${path}`)
  }
  if (files.length > maxFiles) lines.push(`  … ${files.length - maxFiles} more file(s)`)
  if (diff.partial) lines.push('  (tracked files only: this snapshot excluded untracked files)')
  return lines.join('\n')
}

/**
 * Compose the `subagent-settled` notice body.
 *
 * The caller keeps the envelope (`role: 'user'`, `source.kind: 'subagent-settled'`)
 * so `SYNTHETIC_USER_SOURCE_KINDS` in `context-bridge.js` keeps filtering it out of
 * future handoffs. Only the text lives here.
 */
export function buildSettlementNotice({
  label = 'ACP agent',
  agentKey = '',
  childId = '',
  turn = 1,
  stop = 'completed',
  resumeHint = '',
  closingText = '',
  bridgeFallbackText = '',
  spill = null,
  previewChars = SETTLEMENT_DEFAULTS.previewChars,
  diff = null,
  checkpointPending = false,
  concurrentWorkspaceWrites = false,
  legacyNoticeChars = SETTLEMENT_DEFAULTS.legacyNoticeChars,
  mode = 'enhanced',
} = {}) {
  const heading = stop === 'completed'
    ? `Background ACP subagent ${label} (${agentKey}, childId=${childId}, round=${turn}) finished.`
    : `Background ACP subagent ${label} (${agentKey}, childId=${childId}, round=${turn}) ended with ${stop}.`
  const body = []
  body.push(heading)
  if (resumeHint) body.push(resumeHint)

  if (spill) {
    const preview = String(closingText ?? '').slice(0, previewChars)
    body.push(`Its closing message (${spill.chars} chars; first ${preview.length} shown, full text saved):\n${preview}`)
    body.push(`Full closing message: ${spill.path}`)
    body.push('[truncated]')
  } else if (closingText) {
    const limit = mode === 'legacy' ? legacyNoticeChars : Number.MAX_SAFE_INTEGER
    const shown = String(closingText).slice(0, limit)
    const cut = shown.length < String(closingText).length
    body.push(`Its closing message:\n${shown}${cut ? '\n[truncated: the hub did not spill this report]' : ''}`)
  } else {
    body.push('It left no closing message.')
  }

  if (bridgeFallbackText) {
    body.push(`This turn ended with a stub reply, so here is its structured summary:\n${bridgeFallbackText}`)
  }

  const changed = formatChangedFiles(diff)
  if (changed) body.push(changed)
  if (checkpointPending) {
    body.push('Workspace checkpoint for this turn is still committing; call the ACP checkpoint tool for the final diff.')
  }
  if (concurrentWorkspaceWrites) {
    body.push('Caution: another ACP child was running in the same workspace during this turn, so the diff above may include its changes.')
  }
  return body.join('\n\n')
}
