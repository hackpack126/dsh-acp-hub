/**
 * 运行时验证：hub-wide 事件必须以各自的事件名到达 SSE 流，
 * 而不是被降级成全量 snapshot（那会让客户端的 catalog-invalidated 处理永远不触发）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const prevHome = process.env.DSH_HOME
const tmpHome = mkdtempSync(join(tmpdir(), 'acp-sse-fwd-'))
process.env.DSH_HOME = tmpHome

const { apply } = await import('../index.js')
const { emitHubEvent } = await import('../lib/sse-hub.js')

const registered = { routes: [] }
const stub = () => {}
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  effect: (fn) => { try { const d = typeof fn === 'function' ? fn() : undefined; return typeof d === 'function' ? d : stub } catch { return stub } },
  inject: (_d, fn) => { try { if (typeof fn === 'function') fn(ctx) } catch {} ; return stub },
  get: () => undefined,
  on: () => stub,
  emit() {},
  tools: { register: () => stub, get: () => undefined },
  commands: { register: () => stub },
  connection: { fetch: { register: (r) => { registered.routes.push(r); return stub } } },
  sessions: { get: () => undefined, flush: async () => {} },
  slots: { inject: () => stub, register: () => stub },
  subprocess: { spawn() { throw new Error('no spawn') } },
  systemPrompt: { section: () => stub, getSectionOrder: () => 50 },
  getBuiltinModule: (n) => (n === 'node:path' ? { join, dirname } : { createRequire: () => ({ resolve: () => '' }) }),
  baseUrl: 'file:///',
}

apply(ctx, {})

const eventsRoute = registered.routes.find(r => r.path === '/api/acp-hub.events')
assert.ok(eventsRoute, 'SSE route must be registered')

const res = await eventsRoute.fetch(new Request('http://x/api/acp-hub.events'), ctx)
assert.ok(res?.body, 'SSE response must expose a body stream')

const reader = res.body.getReader()
const decoder = new TextDecoder()
const chunks = []
const pump = (async () => {
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(decoder.decode(value, { stream: true }))
    }
  } catch {}
})()

// Give the stream a tick to subscribe, then fire the hub-wide events.
await new Promise(r => setTimeout(r, 120))
emitHubEvent('catalog-invalidated', { agentId: 'dsh-acp', reason: 'test' })
emitHubEvent('trash-updated', { purged: ['t1'] })
emitHubEvent('session-restored', { childId: 'session-acp-x', trashId: 't1' })
await new Promise(r => setTimeout(r, 200))

const text = chunks.join('')
console.log('--- captured SSE stream ---')
console.log(text.split('\n').filter(l => l.startsWith('event:')).join('\n') || '(no event lines)')

assert.ok(/^event: catalog-invalidated$/m.test(text), 'catalog-invalidated must arrive under its own event name')
assert.ok(/^event: trash-updated$/m.test(text), 'trash-updated must arrive under its own event name')
assert.ok(/^event: session-restored$/m.test(text), 'session-restored must arrive under its own event name')
assert.ok(/^event: snapshot$/m.test(text), 'initial snapshot must still be sent')

await reader.cancel().catch(() => {})
await Promise.race([pump, new Promise(r => setTimeout(r, 200))])

// Verify bounded SSE lifetime rotation (prevents DSH Desktop update drain timeout)
// and idle `?after=<seq>` snapshot elision.
const { getHubEventSeq } = await import('../lib/sse-hub.js')
const currentSeq = getHubEventSeq()
const resRot = await eventsRoute.fetch(new Request(`http://x/api/acp-hub.events?after=${currentSeq}&maxMs=220`), ctx)
const rotReader = resRot.body.getReader()
const rotChunks = []
const t0 = Date.now()
const guardTimer = setTimeout(() => {}, 2000)
try {
  for (;;) {
    const { done, value } = await rotReader.read()
    if (done) break
    rotChunks.push(decoder.decode(value, { stream: true }))
  }
} finally {
  clearTimeout(guardTimer)
}
const elapsed = Date.now() - t0
const rotText = rotChunks.join('')
assert.ok(elapsed < 1500, `SSE rotation must close cleanly within maxMs budget (took ${elapsed}ms)`)
assert.ok(/^event: rotate$/m.test(rotText), 'SSE stream must emit rotate event before closing')
assert.ok(!/^event: snapshot$/m.test(rotText), 'idle rotation reconnect with matching after=<seq> must skip redundant snapshot')

if (prevHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevHome
try { rmSync(tmpHome, { recursive: true, force: true }) } catch {}

console.log('SSE_FORWARDING_OK: hub-wide events reach the client under their own names & rotate cleanly')
