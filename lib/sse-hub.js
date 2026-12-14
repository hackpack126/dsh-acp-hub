/**
 * Real-time SSE Pub/Sub Hub & Session Auto-Title Derivation.
 */

const sseSubscribers = new Set()
let hubEventSeq = 1

/** Monotonic revision counter advanced on every hub event, even while no SSE client is attached. */
export function getHubEventSeq() {
  return hubEventSeq
}

/** Subscribe to real-time hub state change notifications (used by `/api/acp-hub.events` SSE). */
export function subscribeHubEvents(listener) {
  if (typeof listener !== 'function') return () => {}
  sseSubscribers.add(listener)
  return () => { sseSubscribers.delete(listener) }
}

export function emitHubEvent(type, payload = {}) {
  hubEventSeq += 1
  if (sseSubscribers.size === 0) return
  const event = { type, seq: hubEventSeq, at: Date.now(), ...payload }
  for (const listener of Array.from(sseSubscribers)) {
    try { listener(event) } catch {}
  }
}

export function closeAllSseSubscribers() {
  for (const listener of Array.from(sseSubscribers)) {
    try { listener({ type: 'close', at: Date.now() }) } catch {}
  }
  sseSubscribers.clear()
}

const BOILERPLATE_TITLE_PATTERNS = [
  /^This is an automatically generated checkpoint\b/i,
  /^请承接上方\s*DSH\s*会话/,
  // Reverse handoff header / instruction: a DSH <-> ACP round trip would otherwise title the
  // next session with these metadata lines.
  /^\[从\s*ACP\s*会话移交回\s*DSH\s*主会话\]/i,
  /^请承接上方\s*ACP\s*会话/,
  // Truncated compaction summary (no closing tag) can leak into titles as checkpoint markup.
  /<compacted-summary>/i,
  /^##\s*Primary Request and Intent\b/i,
  /^请检查当前工作区并说明可以如何继续推进任务/,
  /ACP_HUB_CONTEXT_BRIDGE_BEGIN\b/i,
  /ACP_HUB_CURRENT_USER_MESSAGE_BEGIN\b/i,
]

export function isBoilerplateSessionTitle(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return true
  return BOILERPLATE_TITLE_PATTERNS.some(re => re.test(s))
}

/** Derive a concise, readable DSH session title from the user's first prompt. */
export function deriveSessionTitleFromPrompt(rawPrompt, fallback = 'ACP 会话') {
  let raw = String(rawPrompt ?? '')
  const wrapped = /ACP_HUB_CURRENT_USER_MESSAGE_BEGIN\s*([\s\S]*?)\s*ACP_HUB_CURRENT_USER_MESSAGE_END/.exec(raw)
  if (wrapped) {
    raw = wrapped[1]
  } else {
    raw = raw
      .replace(/ACP_HUB_CONTEXT_BRIDGE_BEGIN[\s\S]*?ACP_HUB_CONTEXT_BRIDGE_END/g, ' ')
      .replace(/ACP_HUB_CONTEXT_BRIDGE_BEGIN[\s\S]*$/g, ' ')
  }
  const cleaned = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<system-reminder>[\s\S]*$/gi, ' ')
    .replace(/<compacted-summary>[\s\S]*?<\/compacted-summary>/gi, ' ')
    .replace(/<compacted-summary>[\s\S]*$/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned || isBoilerplateSessionTitle(cleaned)) return fallback
  const firstSentence = cleaned.split(/[。！？!?\n]/)[0]?.trim() || cleaned
  const candidate = firstSentence.length >= 6 ? firstSentence : cleaned
  if (isBoilerplateSessionTitle(candidate)) return fallback
  const chars = Array.from(candidate)
  if (chars.length <= 30) return candidate
  return `${chars.slice(0, 29).join('').trimEnd()}…`
}
