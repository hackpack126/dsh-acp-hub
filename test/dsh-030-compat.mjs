/**
 * Contract tests verifying dual-version compatibility of `dsh-acp-hub`
 * across DSH 0.2.2-rc.5 (legacy SessionStore.prepare(id, opts) + agentLoop)
 * and DSH 0.3.0-rc.2 (`ctx.sessionData` + `SessionStore.prepare(data, { mode })` + `ctx.agents`).
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-acp-hub-030-'))
process.env.DSH_HOME = tmpHome

const {
  acquireChildSession,
  handoffAcpToDsh,
  handoffSessionToAcp,
} = await import('../index.js')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok    ${name}`)
  } catch (err) {
    failed += 1
    console.error(`FAIL  ${name}`)
    console.error(err?.stack || err)
  }
}

function makeFakeSessionData(id, meta = {}, initialEvents = []) {
  const events = initialEvents.map((e, i) => ({ ...e, seq: e.seq ?? i }))
  const ops = []
  let closed = false
  return {
    ops,
    get closed() { return closed },
    header: {
      version: 4,
      id,
      createdAt: Date.now(),
      isSeeded: false,
      delegationDepth: meta.delegationDepth ?? 0,
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      ...(meta.parentSession ? { parentSession: meta.parentSession } : {}),
      ...(meta.origin ? { origin: meta.origin } : {}),
      ...(meta.agentPreset ? { agentPreset: meta.agentPreset } : {}),
    },
    inheritedEventCount: 0,
    get seq() { return events.length },
    get isEmpty() { return events.length === 0 },
    snapshotEvents(from = 0) { return events.slice(from) },
    async readEvents(from = 0) { return events.slice(from) },
    append(batch) {
      ops.push(`data.append(${batch.length})`)
      events.push(...batch)
    },
    async flush() {
      ops.push('data.flush')
    },
    async close() {
      if (closed) return
      closed = true
      ops.push('data.close')
    },
    readonlyView() { return this },
  }
}

function makeStrict030Host(storedMap = new Map()) {
  const liveSessions = new Map()
  const timeline = []
  let activeWriteOpen = 0

  const sessionData = {
    async create(id, meta = {}) {
      timeline.push(`sessionData.create(${id})`)
      const data = makeFakeSessionData(id, meta, [])
      storedMap.set(id, data)
      return data
    },
    async open(id, opts) {
      timeline.push(`sessionData.open(${id},${opts?.mode})`)
      const existing = storedMap.get(id)
      if (!existing) throw new Error(`SessionPersistenceNotFoundError: ${id}`)
      if (opts?.mode === 'read') {
        return {
          header: existing.header,
          async readEvents() { return existing.snapshotEvents() },
          snapshotEvents() { return existing.snapshotEvents() },
        }
      }
      if (opts?.mode !== 'write') throw new Error(`unexpected open mode: ${opts?.mode}`)
      // Return fresh writable data bound to stored events
      const fresh = makeFakeSessionData(id, existing.header, existing.snapshotEvents())
      storedMap.set(id, fresh)
      return fresh
    },
  }

  const sessionPersistence = {
    async open(id, access) {
      timeline.push(`sessionPersistence.open(${id},${access})`)
      if (access === 'write') activeWriteOpen += 1
      return {
        id,
        header: storedMap.get(id)?.header || { id },
        async close() {
          timeline.push(`sessionPersistence.handle.close(${id})`)
          if (access === 'write') activeWriteOpen -= 1
        },
      }
    },
  }

  const sessions = {
    prepare(data, opts) {
      // Strictly enforce DSH 0.3.0-rc.2 SessionStore.prepare(data: SessionData, { mode })
      assert.equal(typeof data, 'object', '0.3.0 sessions.prepare must receive SessionData object, not string id')
      assert.ok(data !== null && typeof data.header?.id === 'string', 'SessionData must carry header.id')
      assert.ok(opts && (opts.mode === 'create' || opts.mode === 'restore'),
        `0.3.0 sessions.prepare requires { mode: "create" | "restore" }, got ${JSON.stringify(opts)}`)
      timeline.push(`sessions.prepare(${data.header.id},${opts.mode})`)
      const session = {
        id: data.header.id,
        header: data.header,
        inheritedEventCount: data.inheritedEventCount,
        _data: data,
        snapshotEvents(from = 0) { return data.snapshotEvents(from) },
        append(type, payload) {
          const ev = { type, seq: data.seq, time: Date.now(), data: payload }
          data.append([ev])
          return ev
        },
      }
      if (opts.mode === 'restore') {
        session.append('session/end-seed', {})
      }
      return session
    },
    enter(session) {
      timeline.push(`sessions.enter(${session.id})`)
      liveSessions.set(session.id, session)
      return () => { liveSessions.delete(session.id) }
    },
    announce(session) {
      timeline.push(`sessions.announce(${session.id})`)
    },
    async flush(session) {
      timeline.push(`sessions.flush(${session.id})`)
    },
    get(id) { return liveSessions.get(id) },
  }

  const ctx = {
    logger: { info() {}, warn() {} },
    sessions,
    get(name) {
      if (name === 'sessionData') return sessionData
      if (name === 'sessionPersistence') return sessionPersistence
      return undefined
    },
  }
  return { ctx, timeline, liveSessions, storedMap, getActiveWriteOpen: () => activeWriteOpen }
}

try {
  await test('0.3.0: acquireChildSession creates fresh session via sessionData.create -> prepare(data, create) -> flush -> enter -> announce', async () => {
    const { ctx, timeline, storedMap } = makeStrict030Host()
    const childId = 'session-acp-030-fresh-1'
    const acquired = await acquireChildSession(ctx, childId, false, { cwd: tmpHome, agentPreset: 'standard' }, 0)

    assert.equal(acquired.isNewSession, true)
    assert.equal(acquired.turnNo, 1)
    assert.equal(acquired.childSession.id, childId)
    assert.equal(acquired.childSession.header.cwd, tmpHome)
    assert.equal(acquired.childSession.header.agentPreset, 'standard')

    const data = storedMap.get(childId)
    assert.ok(data, 'SessionData must be created')
    assert.equal(data.closed, false, 'SessionData must remain open until persistence.close()')
    assert.deepEqual(data.ops, ['data.flush'], 'data.flush() must run once before enter()')
    assert.deepEqual(timeline, [
      `sessionData.create(${childId})`,
      `sessions.prepare(${childId},create)`,
      `sessions.enter(${childId})`,
      `sessions.announce(${childId})`,
    ])

    await acquired.persistence.close()
    assert.equal(data.closed, true, 'persistence.close() must close SessionData')
    assert.equal(timeline.at(-1), `sessions.flush(${childId})`,
      'sessions.flush() must drain live writer before data.close()')
  })

  await test('0.3.0: acquireChildSession closes SessionData if prepare/enter/announce fails (no lock leak)', async () => {
    const { ctx, storedMap } = makeStrict030Host()
    ctx.sessions.announce = () => { throw new Error('announce vetoed') }
    const childId = 'session-acp-030-fail-1'

    await assert.rejects(
      () => acquireChildSession(ctx, childId, false, { cwd: tmpHome }, 0),
      /announce vetoed/,
    )
    const data = storedMap.get(childId)
    assert.equal(data.closed, true, 'SessionData must be closed on rollback')
  })

  await test('0.3.0: acquireChildSession cold-restores via sessionData.open(write) -> prepare(data, restore) -> flush -> enter -> announce', async () => {
    const childId = 'session-acp-030-restore-1'
    const storedMap = new Map()
    storedMap.set(childId, makeFakeSessionData(childId, { cwd: tmpHome }, [
      { type: 'turn/start', seq: 0, data: { turn: 1 } },
      { type: 'step/start', seq: 1, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: 'hello' }] } },
      { type: 'step/end', seq: 3, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ]))

    const { ctx, timeline } = makeStrict030Host(storedMap)
    const acquired = await acquireChildSession(ctx, childId, true, { cwd: tmpHome }, 1)

    assert.equal(acquired.isNewSession, false)
    assert.equal(acquired.turnNo, 2)
    assert.equal(acquired.childSession.id, childId)
    assert.deepEqual(timeline, [
      `sessionData.open(${childId},write)`,
      `sessions.prepare(${childId},restore)`,
      `sessions.enter(${childId})`,
      `sessions.announce(${childId})`,
    ])
    const data = storedMap.get(childId)
    assert.ok(data.ops.includes('data.flush'), 'restore marker must be flushed before enter()')
    await acquired.persistence.close()
    assert.equal(data.closed, true)
  })

  await test('0.3.0: acquireChildSession live continuation reuses in-memory session and reopens persistence writer', async () => {
    const { ctx, timeline, getActiveWriteOpen } = makeStrict030Host()
    const childId = 'session-acp-030-live-1'
    const turn1 = await acquireChildSession(ctx, childId, false, { cwd: tmpHome }, 0)
    turn1.childSession.append('turn/start', { turn: 1 })
    turn1.childSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await turn1.persistence.close()

    timeline.length = 0
    const turn2 = await acquireChildSession(ctx, childId, true, { cwd: tmpHome }, 1)
    assert.equal(turn2.isNewSession, false)
    assert.equal(turn2.turnNo, 2)
    assert.equal(turn2.childSession, turn1.childSession, 'must reuse existing live session')
    assert.equal(getActiveWriteOpen(), 1)
    await turn2.persistence.close()
    assert.equal(getActiveWriteOpen(), 0)
  })

  await test('0.2.2 legacy: acquireChildSession still works without ctx.sessionData', async () => {
    const calls = []
    const live = new Map()
    const ctxLegacy = {
      logger: { info() {}, warn() {} },
      sessions: {
        prepare(id, opts) {
          assert.equal(typeof id, 'string', 'legacy 0.2.2 prepare receives string id')
          calls.push(`legacy.prepare(${id})`)
          return {
            id,
            header: { id, ...(opts?.meta || {}) },
            inheritedEventCount: 0,
            snapshotEvents() { return [] },
          }
        },
        enter(s) { live.set(s.id, s); calls.push(`legacy.enter(${s.id})`) },
        announce(s) { calls.push(`legacy.announce(${s.id})`) },
        async flush(s) { calls.push(`legacy.flush(${s.id})`) },
        get(id) { return live.get(id) },
      },
      get(name) {
        if (name === 'sessionPersistence') {
          return {
            async create(header) {
              calls.push(`legacy.persistence.create(${header.id})`)
              return { async append() {}, async close() { calls.push(`legacy.handle.close(${header.id})`) } }
            },
          }
        }
        return undefined
      },
    }
    const acquired = await acquireChildSession(ctxLegacy, 'session-acp-022-1', false, { cwd: tmpHome }, 0)
    assert.equal(acquired.isNewSession, true)
    await acquired.persistence.close()
    assert.deepEqual(calls, [
      'legacy.prepare(session-acp-022-1)',
      'legacy.persistence.create(session-acp-022-1)',
      'legacy.enter(session-acp-022-1)',
      'legacy.announce(session-acp-022-1)',
      'legacy.flush(session-acp-022-1)',
      'legacy.handle.close(session-acp-022-1)',
    ])
  })

  await test('0.3.0: handoffAcpToDsh uses ctx.agents.resume & ctx.agents.create (unwrapping AgentHandle) without agentLoop.resume', async () => {
    const childId = 'session-acp-030-handoff-1'
    const ledgerPath = join(tmpHome, 'acp-hub-sessions.json')
    writeFileSync(ledgerPath, JSON.stringify({
      version: 1,
      sessions: {
        [childId]: {
          childId,
          agentId: 'antigravity',
          label: 'Google Antigravity',
          title: 'Antigravity · 0.3.0 兼容验证',
          turn: 1,
          cwd: tmpHome,
          parentSessionId: 'session-main-030',
        },
      },
    }), 'utf8')

    const acpSession = {
      id: childId,
      header: { id: childId, cwd: tmpHome },
      snapshotEvents() {
        return [
          { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '检查 0.3.0 兼容' }] } },
          { type: 'assistant/message', seq: 1, data: { content: [{ type: 'text', text: '已确认 sessionData 变更。' }] } },
        ]
      },
    }

    // 1) Resume existing cold DSH session via ctx.agents.resume() returning AgentHandle
    const resumeCalls = []
    const followups = []
    const ctxResume = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : undefined), async flush() {} },
      get(name) {
        if (name === 'agents') {
          return {
            get: () => undefined,
            async resume(opts) {
              resumeCalls.push(opts)
              // Real DSH returns AgentHandle { agent, dispose }
              return {
                agent: {
                  id: opts.resumeSessionId,
                  session: { id: opts.resumeSessionId, header: { id: opts.resumeSessionId } },
                  followup(msg) { followups.push(msg) },
                },
                async dispose() {},
              }
            },
          }
        }
        // Explicitly NO agentLoop.resume (private in 0.3.0-rc.2)
        if (name === 'agentLoop') return {}
        return undefined
      },
    }

    const rExist = await handoffAcpToDsh(ctxResume, { childId, targetSessionId: 'session-main-030' })
    assert.equal(rExist.mode, 'existing')
    assert.equal(resumeCalls.length, 1)
    assert.equal(resumeCalls[0].resumeSessionId, 'session-main-030')
    assert.equal(followups.length, 1)

    // 2) Create brand-new DSH session via ctx.agents.create() returning AgentHandle (no agentLoop)
    const createCalls = []
    const createdFollowups = []
    const ctxCreate = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : undefined), async flush() {} },
      get(name) {
        if (name === 'agentPresets') return { async resolve() { return { id: 'standard' } } }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-v4-pro' }) }
        }
        if (name === 'agents') {
          return {
            get: () => undefined,
            async create(opts) {
              createCalls.push(opts)
              const session = {
                id: opts.sessionId,
                header: { id: opts.sessionId, ...opts.meta },
                _events: [],
                append(type, data) { this._events.push({ type, data }) },
                snapshotEvents() { return this._events },
              }
              return {
                agent: {
                  id: opts.sessionId,
                  session,
                  followup(msg) { createdFollowups.push(msg) },
                },
                async dispose() {},
              }
            },
          }
        }
        return undefined
      },
    }

    const rNew = await handoffAcpToDsh(ctxCreate, { childId, prompt: '继续推进 0.3.0 适配' })
    assert.equal(rNew.mode, 'created')
    assert.equal(rNew.createdNew, true)
    assert.equal(createCalls.length, 1)
    assert.equal(createCalls[0].agentOptions.provider, 'deepseek-account')
    assert.equal(createCalls[0].agentOptions.model, 'deepseek-v4-pro')
    assert.equal(createCalls[0].meta.agentPreset, 'standard')
    assert.equal(createdFollowups.length, 1)
  })

  await test('0.3.0: handoffSessionToAcp cold-reads source session via ctx.sessionData.open(read) when sessionPersistence is absent', async () => {
    const srcId = 'session-main-cold-read'
    const storedMap = new Map()
    storedMap.set(srcId, makeFakeSessionData(srcId, { cwd: tmpHome }, [
      { type: 'session/title', seq: 0, data: { title: '0.3.0 架构迁移' } },
      { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '把 SessionData 跑通' }] } },
    ]))
    const { ctx } = makeStrict030Host(storedMap)
    const origGet = ctx.get
    ctx.get = (name) => (name === 'sessionPersistence' ? undefined : origGet(name))

    const agentsMap = new Map([['antigravity', { id: 'antigravity', name: 'Google Antigravity', enabled: true, command: process.execPath, args: [] }]])
    let capturedBridge = null
    const res = await handoffSessionToAcp(ctx, agentsMap, {
      sourceSessionId: srcId,
      agentId: 'antigravity',
      cwd: tmpHome,
      runAcpFn: async (_parent, _ctx, _spec, _prompt, _agentId, _tool, opts) => {
        capturedBridge = opts?.initialBridge || null
        return { round: 1 }
      },
    })
    assert.ok(res.childId.startsWith('session-acp-'))
    assert.equal(res.title, 'Antigravity · 0.3.0 架构迁移')
    assert.equal(capturedBridge?.hasContent, true, 'cold-read via sessionData.open(read) must populate initialBridge')
    assert.ok(capturedBridge.bridge.recentTurns.some(t => t.text.includes('把 SessionData 跑通')))
  })
} finally {
  try { rmSync(tmpHome, { recursive: true, force: true }) } catch {}
}

console.log(`\nDSH_030_COMPAT: ${passed}/${passed + failed} passed`)
if (failed > 0) process.exit(1)
