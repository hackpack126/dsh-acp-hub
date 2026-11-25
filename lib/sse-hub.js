/**
 * Real-time SSE Pub/Sub Hub & Session Auto-Title Derivation.
 */

const sseSubscribers = new Set()

/** Subscribe to real-time hub state change notifications (used by `/api/acp-hub.events` SSE). */
export function subscribeHubEvents(listener) {
  if (typeof listener !== 'function') return () => {}
  sseSubscribers.add(listener)
  return () => { sseSubscribers.delete(listener) }
}

export function emitHubEvent(type, payload = {}) {
  if (sseSubscribers.size === 0) return
  const event = { type, at: Date.now(), ...payload }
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

/** Derive a concise, readable DSH session title from the user's first prompt. */
export function deriveSessionTitleFromPrompt(rawPrompt, fallback = 'ACP 会话') {
  const cleaned = String(rawPrompt ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return fallback
  const firstSentence = cleaned.split(/[。！？!?\n]/)[0]?.trim() || cleaned
  const candidate = firstSentence.length >= 6 ? firstSentence : cleaned
  const chars = Array.from(candidate)
  if (chars.length <= 30) return candidate
  return `${chars.slice(0, 29).join('').trimEnd()}…`
}
