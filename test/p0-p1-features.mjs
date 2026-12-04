/**
 * Comprehensive unit & integration test suite for P0 & P1 features:
 * - P0-1: Handoff title extraction, checkpoint/bridge-wrapper filtering, session/title emission
 * - P0-3: 7-day soft-delete trash (delete -> list -> restore -> purge -> auto-prune -> permanent)
 * - P1-4: Reverse handoff (ACP -> DSH main session: created, existing, draft fallback)
 * - P1-5: Git worktree isolation service (create, subdir preservation, containment, remove, status)
 * - P1-6: Structured session inspection (`inspectAcpSession`: status, diff, bridge, spilled output, worktree)
 * - P1-7: Native `interrupted: true` on aborted `assistant/message` in `AcpMirrorStream`
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-acp-p0p1-'))
const prevDshHome = process.env.DSH_HOME
process.env.DSH_HOME = tmpHome

const {
  AcpMirrorStream,
  extractLatestSessionTitle,
  buildHandoffSessionTitle,
  handoffSessionToAcp,
  handoffAcpToDsh,
  deleteAcpSession,
  listTrashedAcpSessions,
  restoreTrashedAcpSession,
  purgeTrashedAcpSession,
  pruneExpiredTrashEntries,
  repairStoredSessionLogsNow,
  isIndependentZstdHeaderFrame,
  encodeZstdSessionLog,
  inspectAcpSession,
  buildLiveDshAcpCatalog,
  probeAcpCatalog,
  syncDesktopModelsToAcpProfile,
  syncSubagentAllowedModelsFromHost,
  resolveGitBinary,
  buildDefaultAgentOptions,
} = await import('../index.js')

const {
  syncSubagentAllowedModelsInPatch,
  watchDesktopModelsSync,
} = await import('../lib/profile-sync.js')

const {
  isBoilerplateSessionTitle,
  deriveSessionTitleFromPrompt,
} = await import('../lib/sse-hub.js')

const { createWorktreeService } = await import('../lib/worktree.js')

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`ok    ${name}`)
}

function writeLedger(sessionsObj) {
  writeFileSync(
    join(tmpHome, 'acp-hub-sessions.json'),
    JSON.stringify({ sessions: sessionsObj }, null, 2),
    'utf8',
  )
}

function readLedger() {
  const p = join(tmpHome, 'acp-hub-sessions.json')
  if (!existsSync(p)) return {}
  return JSON.parse(readFileSync(p, 'utf8')).sessions || {}
}

function makeMockSession(id, initialEvents = [], cwd = tmpHome) {
  const events = [...initialEvents]
  return {
    id,
    header: { id, cwd },
    append(type, data) {
      const ev = { type, seq: events.length, data }
      events.push(ev)
      return ev
    },
    snapshotEvents() {
      return [...events]
    },
    _events: events,
  }
}

try {
  /* ---------------- P0-1: Handoff Title & Boilerplate Filtering ---------------- */

  await test('P0-1: extractLatestSessionTitle skips boilerplate and picks newest real title', () => {
    const events = [
      { type: 'session/title', seq: 1, data: { title: '视频制作' } },
      { type: 'session/title', seq: 2, data: { title: '请承接上方 DSH 会话的任务脉络' } },
      { type: 'session/title', seq: 3, data: { title: 'This is an automatically generated checkpoint' } },
      { type: 'session/title', seq: 4, data: { title: 'ACP_HUB_CONTEXT_BRIDGE_BEGIN' } },
    ]
    assert.equal(extractLatestSessionTitle(events), '视频制作')
    assert.equal(isBoilerplateSessionTitle('请承接上方 DSH 会话的任务脉络'), true)
    assert.equal(isBoilerplateSessionTitle('ACP_HUB_CONTEXT_BRIDGE_BEGIN\nNotice...'), true)
    assert.equal(isBoilerplateSessionTitle('修复 SSE 断连'), false)
  })

  await test('P0-1: deriveSessionTitleFromPrompt unwraps bridge-wrapped prompts cleanly', () => {
    const wrapped = [
      'ACP_HUB_CONTEXT_BRIDGE_BEGIN',
      'Handoff: dsh -> antigravity',
      'ACP_HUB_CONTEXT_BRIDGE_END',
      '',
      'ACP_HUB_CURRENT_USER_MESSAGE_BEGIN',
      '把回收站恢复按钮加上二次确认',
      'ACP_HUB_CURRENT_USER_MESSAGE_END',
    ].join('\n')
    assert.equal(deriveSessionTitleFromPrompt(wrapped, 'fallback'), '把回收站恢复按钮加上二次确认')

    const bridgeOnly = 'ACP_HUB_CONTEXT_BRIDGE_BEGIN\nNotice: historical context\nACP_HUB_CONTEXT_BRIDGE_END'
    assert.equal(deriveSessionTitleFromPrompt(bridgeOnly, 'fallback'), 'fallback')
  })

  await test('P0-1a: ContextBridge strips compaction checkpoint wrappers without eating real user text', async () => {
    const { buildContextBridge } = await import('../lib/context-bridge.js')
    const bridgeOf = (text) => {
      const { bridge } = buildContextBridge([
        { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text }] } },
      ])
      return (bridge?.recentTurns || []).map(t => t.text).join('\n')
    }

    // 1) Closed checkpoint wrapper: prefix + old summary must both be gone.
    const closed = bridgeOf([
      'This is an automatically generated checkpoint of the conversation.',
      '<compacted-summary>',
      '旧内容摘要：之前讨论了 A、B、C',
      '</compacted-summary>',
      '',
      '真正的问题是什么？',
    ].join('\n'))
    assert.ok(closed.includes('真正的问题是什么？'), 'real user question must survive')
    assert.equal(/automatically generated checkpoint|compacted-summary|旧内容摘要/.test(closed), false,
      `closed checkpoint wrapper must be fully stripped, got: ${JSON.stringify(closed)}`)

    // 2) Truncated wrapper: the real question MUST survive (losing it is worse than a leftover summary).
    const truncated = bridgeOf([
      'This is an automatically generated checkpoint of the conversation.',
      '<compacted-summary>',
      '旧内容摘要',
      '',
      '真正的问题是什么？',
    ].join('\n'))
    assert.ok(truncated.includes('真正的问题是什么？'), 'truncated wrapper must never swallow the real question')
    assert.equal(/automatically generated checkpoint|compacted-summary/.test(truncated), false,
      'wrapper markers must be stripped even when truncated')

    // 3) Checkpoint starting on a later line must be handled too (`^` needs the `m` flag).
    const midLine = bridgeOf([
      '第一行用户文本',
      'This is an automatically generated checkpoint of the conversation.',
      '<compacted-summary>',
      '摘要',
      '</compacted-summary>',
      '最后的问题',
    ].join('\n'))
    assert.ok(midLine.includes('第一行用户文本') && midLine.includes('最后的问题'))
    assert.equal(/automatically generated checkpoint|compacted-summary/.test(midLine), false,
      `mid-text checkpoint must be stripped, got: ${JSON.stringify(midLine)}`)

    // 4) A literal closing tag inside real user text must NOT be deleted.
    const literal = bridgeOf('请解释 </compacted-summary> 这个标签的含义')
    assert.ok(literal.includes('</compacted-summary>'),
      `literal closing tag in user text must be preserved, got: ${JSON.stringify(literal)}`)

    // 5) Ordinary text must be untouched.
    assert.ok(bridgeOf('帮我看看 index.js 的第 100 行').includes('帮我看看 index.js 的第 100 行'))
  })

  await test('P0-1: buildHandoffSessionTitle formats short engine label and avoids duplicate prefix', () => {
    assert.equal(
      buildHandoffSessionTitle({ label: 'Google Antigravity', sourceTitle: '视频制作' }),
      'Antigravity · 视频制作',
    )
    assert.equal(
      buildHandoffSessionTitle({ label: 'Google Antigravity', sourceTitle: 'Antigravity · 视频制作' }),
      'Antigravity · 视频制作',
    )
    assert.equal(
      buildHandoffSessionTitle({
        label: 'Google Antigravity',
        userPrompt: '排查工作区快照',
        sourceTitle: '旧标题',
      }),
      'Antigravity · 排查工作区快照',
    )
    assert.equal(
      buildHandoffSessionTitle({
        label: 'Google Antigravity',
        userPrompt: '请承接上方 DSH 会话的任务脉络',
        sourceTitle: 'This is an automatically generated checkpoint',
        firstRealUserText: '重构插件设置页',
      }),
      'Antigravity · 重构插件设置页',
    )
  })

  await test('P0-1: handoffSessionToAcp writes session/title event using source session/title', async () => {
    const sourceEvents = [
      { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: 'This is an automatically generated checkpoint\n<compacted-summary>old</compacted-summary>' }] } },
      { type: 'user/message', seq: 1, data: { content: [{ type: 'text', text: '帮我优化 ACP 面板' }] } },
      { type: 'session/title', seq: 2, data: { title: '视频制作工作流' } },
    ]
    const sourceSess = makeMockSession('session-main-p01', sourceEvents)
    const liveSessions = new Map([[sourceSess.id, sourceSess]])
    const mockCtx = {
      logger: { info() {}, warn() {}, error() {} },
      get(name) {
        if (name === 'agentPresets') return { async resolve() { return { id: 'standard' } } }
        return undefined
      },
      sessions: {
        get(id) { return liveSessions.get(id) },
        prepare(id, header) {
          const s = makeMockSession(id, [], header?.cwd || tmpHome)
          s.header = { id, ...header }
          liveSessions.set(id, s)
          return s
        },
        enter() {},
        announce() {},
        async flush() {},
      },
    }
    const agentsMap = new Map([
      ['antigravity', { id: 'antigravity', name: 'Google Antigravity', command: process.execPath, enabled: true }],
    ])
    const res = await handoffSessionToAcp(mockCtx, agentsMap, {
      sourceSessionId: sourceSess.id,
      agentId: 'antigravity',
      runAcpFn: async (_p, _c, _s, _prompt, _k, _t, opts) => ({ childId: opts.resumeChildId, model: 'gemini' }),
    })
    assert.equal(res.title, 'Antigravity · 视频制作工作流')
    const created = liveSessions.get(res.childId)
    const titleEvs = created._events.filter(e => e.type === 'session/title')
    assert.ok(titleEvs.length >= 1, 'handoffSessionToAcp must write a session/title event')
    assert.equal(titleEvs[titleEvs.length - 1].data.title, 'Antigravity · 视频制作工作流')
  })

  /* ---------------- P0-3: 7-Day Soft-Delete Trash Lifecycle ---------------- */

  await test('P0-3: soft-delete -> list -> restore -> purge -> pruneExpired -> permanent', async () => {
    const childId = 'session-acp-11111111-2222-3333-4444-555555555555'
    const sessDir = join(tmpHome, 'sessions', 'default', childId)
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(join(sessDir, 'marker.txt'), 'hello-session', 'utf8')
    writeLedger({
      [childId]: {
        childId,
        agentId: 'antigravity',
        label: 'Google Antigravity',
        title: 'Antigravity · 回收站测试',
        turn: 3,
        standalone: true,
        cwd: tmpHome,
      },
    })
    const mockCtx = { logger: { info() {}, warn() {} } }

    // 1. Soft delete moves session dir + ledger into acp-trash
    const delRes = await deleteAcpSession(mockCtx, childId)
    assert.equal(delRes.trashed, true)
    assert.ok(delRes.trashId.includes(childId))
    assert.equal(existsSync(sessDir), false, 'active session dir must be moved to trash')
    assert.equal(readLedger()[childId], undefined, 'ledger row must be removed on soft delete')

    const listed = listTrashedAcpSessions()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].trashId, delRes.trashId)
    assert.equal(listed[0].title, 'Antigravity · 回收站测试')
    assert.ok(listed[0].daysLeft >= 6 && listed[0].daysLeft <= 7)

    // 2. Restore brings back session dir & ledger row
    const restRes = await restoreTrashedAcpSession(mockCtx, delRes.trashId)
    assert.equal(restRes.childId, childId)
    assert.equal(existsSync(join(sessDir, 'marker.txt')), true, 'restored session dir must contain original data')
    assert.equal(readFileSync(join(sessDir, 'marker.txt'), 'utf8'), 'hello-session')
    assert.equal(readLedger()[childId]?.title, 'Antigravity · 回收站测试')
    assert.equal(listTrashedAcpSessions().length, 0)

    // 3. Soft delete again, then purge
    const delRes2 = await deleteAcpSession(mockCtx, childId)
    assert.equal(listTrashedAcpSessions().length, 1)
    const purgeRes = await purgeTrashedAcpSession(mockCtx, delRes2.trashId)
    assert.deepEqual(purgeRes.purged, [delRes2.trashId])
    assert.equal(listTrashedAcpSessions().length, 0)

    // 4. Prune expired (>7 days) while keeping fresh entries
    const expiredTs = Date.now() - 10 * 24 * 60 * 60 * 1000
    const expiredId = `${expiredTs}-session-acp-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`
    const freshId = `${Date.now()}-session-acp-bbbbbbbb-cccc-dddd-eeee-ffffffffffff`
    const trashRoot = join(tmpHome, 'acp-trash')
    mkdirSync(join(trashRoot, expiredId), { recursive: true })
    mkdirSync(join(trashRoot, freshId), { recursive: true })
    writeFileSync(join(trashRoot, expiredId, 'meta.json'), JSON.stringify({
      version: 1,
      trashId: expiredId,
      childId: 'session-acp-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      deletedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
      expiresAt: Date.now() - 3 * 24 * 60 * 60 * 1000,
    }))
    writeFileSync(join(trashRoot, freshId, 'meta.json'), JSON.stringify({
      version: 1,
      trashId: freshId,
      childId: 'session-acp-bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
      deletedAt: Date.now(),
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    }))
    const pruned = pruneExpiredTrashEntries(mockCtx)
    assert.equal(pruned, 1, 'must prune exactly the 1 expired trash entry')
    assert.equal(existsSync(join(trashRoot, expiredId)), false)
    assert.equal(existsSync(join(trashRoot, freshId)), true)

    // 5. Purge all clears remaining
    const purgedAll = await purgeTrashedAcpSession(mockCtx, 'all')
    assert.deepEqual(purgedAll.purged, [freshId])
    assert.equal(listTrashedAcpSessions().length, 0)

    // 6. Permanent delete bypasses trash completely
    mkdirSync(sessDir, { recursive: true })
    writeLedger({ [childId]: { childId, agentId: 'antigravity', title: 'Perm Test' } })
    const permRes = await deleteAcpSession(mockCtx, childId, { permanent: true })
    assert.equal(permRes.trashed, false)
    assert.equal(existsSync(sessDir), false)
    assert.equal(listTrashedAcpSessions().length, 0)
  })

  await test('P0-3b: restore pre-validates every move and rolls back on failure (no half-restored deadlock)', async () => {
    const mockCtx = { logger: { info() {}, warn() {} } }
    const childId = 'session-acp-cccccccc-dddd-eeee-ffff-000000000000'
    // Two cwd groups both hold a persisted dir for this childId (deleteAcpSession archives all).
    const dirA = join(tmpHome, 'sessions', 'groupA', childId)
    const dirB = join(tmpHome, 'sessions', 'groupB', childId)
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })
    writeFileSync(join(dirA, 'a.txt'), 'A', 'utf8')
    writeFileSync(join(dirB, 'b.txt'), 'B', 'utf8')
    writeLedger({ [childId]: { childId, agentId: 'codex', title: 'Rollback Test' } })

    const delRes = await deleteAcpSession(mockCtx, childId)
    assert.equal(delRes.trashed, true)
    assert.equal(delRes.removedDirs.length, 2, 'both group dirs must be archived')

    // Re-create ONE destination so restore must fail during validation.
    mkdirSync(dirB, { recursive: true })
    writeFileSync(join(dirB, 'existing.txt'), 'pre-existing', 'utf8')

    await assert.rejects(
      () => restoreTrashedAcpSession(mockCtx, delRes.trashId),
      /已存在/,
      'restore must refuse when any destination exists',
    )

    // Nothing may be half-restored: no group dir moved back, ledger still empty, entry intact.
    assert.equal(existsSync(join(dirA, 'a.txt')), false, 'no dir may be moved before validation passes')
    assert.equal(readFileSync(join(dirB, 'existing.txt'), 'utf8'), 'pre-existing', 'existing dest must be untouched')
    assert.equal(readLedger()[childId], undefined, 'ledger must not be written on a failed restore')
    const stillListed = listTrashedAcpSessions().find(t => t.trashId === delRes.trashId)
    assert.ok(stillListed, 'trash entry must survive a failed restore so it stays retryable')

    // Clearing the conflict makes the same entry restorable (no deadlock).
    rmSync(dirB, { recursive: true, force: true })
    const ok = await restoreTrashedAcpSession(mockCtx, delRes.trashId)
    assert.equal(ok.restoredDirs.length, 2)
    assert.equal(existsSync(join(dirA, 'a.txt')), true)
    assert.equal(existsSync(join(dirB, 'b.txt')), true)
    assert.equal(readLedger()[childId]?.title, 'Rollback Test')
  })

  await test('P0-3c: trash entries without meta.json stay visible and still expire (no disk leak)', async () => {
    const mockCtx = { logger: { info() {}, warn() {} } }
    const trashRoot = join(tmpHome, 'acp-trash')
    // Crash between moving dirs and writing meta.json -> orphan entry with no meta.
    const orphanTs = Date.now() - 10 * 24 * 60 * 60 * 1000
    const orphanId = `${orphanTs}-session-acp-12345678-1234-1234-1234-123456789012`
    mkdirSync(join(trashRoot, orphanId, 'session-dir-0'), { recursive: true })
    writeFileSync(join(trashRoot, orphanId, 'session-dir-0', 'data.txt'), 'orphaned', 'utf8')

    // Must be listed (so the user can purge it) and flagged corrupt.
    const listed = listTrashedAcpSessions().filter(t => t.trashId === orphanId)
    assert.equal(listed.length, 1, 'orphan entry must not be silently hidden')
    assert.equal(listed[0].corrupt, true)
    assert.equal(listed[0].deletedAt, orphanTs, 'timestamp must fall back to the directory-name prefix')

    // And it must expire using that fallback timestamp instead of leaking forever.
    const pruned = pruneExpiredTrashEntries(mockCtx)
    assert.ok(pruned >= 1, 'expired orphan entry must be pruned')
    assert.equal(existsSync(join(trashRoot, orphanId)), false)
  })

  await test('P0-3d: purge reports per-entry failures instead of aborting the whole batch', async () => {
    const mockCtx = { logger: { info() {}, warn() {} } }
    const trashRoot = join(tmpHome, 'acp-trash')
    const okId = `${Date.now()}-session-acp-22222222-2222-2222-2222-222222222222`
    mkdirSync(join(trashRoot, okId), { recursive: true })
    writeFileSync(join(trashRoot, okId, 'meta.json'), JSON.stringify({
      version: 1, trashId: okId, childId: 'session-acp-22222222-2222-2222-2222-222222222222',
      deletedAt: Date.now(), expiresAt: Date.now() + 1000, dirs: [],
    }))
    const res = await purgeTrashedAcpSession(mockCtx, 'all')
    assert.ok(res.purged.includes(okId), 'healthy entries must still be purged')
    assert.ok(Array.isArray(res.failed), 'purge must always return a failed array')
  })

  /* ---------------- P1-4: Reverse Handoff (ACP -> DSH Main Session) ---------------- */

  await test('P1-4: handoffAcpToDsh supports created, existing, and draft fallback modes', async () => {
    const childId = 'session-acp-44444444-5555-6666-7777-888888888888'
    const acpEvents = [
      { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '修复登录鉴权逻辑' }] } },
      { type: 'assistant/message', seq: 1, data: { content: [{ type: 'text', text: '已完成 auth.js 修复并补充单测。' }] } },
    ]
    const acpSession = makeMockSession(childId, acpEvents)
    writeLedger({
      [childId]: {
        childId,
        agentId: 'antigravity',
        label: 'Google Antigravity',
        title: 'Antigravity · 修复登录鉴权',
        model: 'gemini-4-neon',
        turn: 2,
        cwd: tmpHome,
        worktree: { path: join(tmpHome, 'acp-worktrees', '44444444'), repoRoot: tmpHome, baseSha: 'a'.repeat(40) },
        checkpointDiffs: {
          2: { turn: 2, changed: true, stat: '1 file changed, 12 insertions(+)', files: [{ status: 'M', path: 'auth.js' }] },
        },
      },
    })

    // Mode 1: created (agentLoop.create)
    const createdFollowups = []
    let createdSession = null
    const ctxCreated = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : createdSession), async flush() {} },
      get(name) {
        if (name === 'agentPresets') return { async resolve() { return { id: 'standard' } } }
        if (name === 'agentLoop') {
          return {
            async create(newId, _opts, header) {
              createdSession = makeMockSession(newId, [], header?.cwd || tmpHome)
              return {
                id: newId,
                session: createdSession,
                followup(msg) { createdFollowups.push(msg) },
              }
            },
          }
        }
        return undefined
      },
    }
    const rCreated = await handoffAcpToDsh(ctxCreated, { childId, prompt: '请审查 auth.js 的改动' })
    assert.equal(rCreated.mode, 'created')
    assert.equal(rCreated.createdNew, true)
    assert.ok(rCreated.targetSessionId.startsWith('session-'))
    assert.equal(rCreated.title, 'DSH · 请审查 auth.js 的改动')
    assert.equal(createdFollowups.length, 1)
    const sentText = createdFollowups[0].content[0].text
    assert.ok(sentText.includes('[从 ACP 会话移交回 DSH 主会话]'))
    assert.ok(sentText.includes('auth.js'))
    assert.ok(sentText.includes('隔离 Worktree 路径'))
    assert.ok(createdSession._events.some(e => e.type === 'session/title' && e.data.title === rCreated.title))
    // Mode 2: existing targetSessionId
    const existingFollowups = []
    const ctxExisting = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : undefined), async flush() {} },
      get(name) {
        if (name === 'agents') {
          return {
            get(id) {
              if (id !== 'session-main-origin') return undefined
              return {
                session: makeMockSession(id),
                followup(msg) { existingFollowups.push(msg) },
              }
            },
          }
        }
        return undefined
      },
    }
    const rExisting = await handoffAcpToDsh(ctxExisting, {
      childId,
      targetSessionId: 'session-main-origin',
      // This fixture has no parentSessionId/handoffFromSessionId, so delivering into an explicit
      // target is a deliberate cross-session handoff.
      allowAnyTarget: true,
    })
    assert.equal(rExisting.mode, 'existing')
    assert.equal(rExisting.createdNew, false)
    assert.equal(rExisting.targetSessionId, 'session-main-origin')
    assert.equal(existingFollowups.length, 1)

    // Mode 3: draft fallback (no agentLoop)
    const ctxDraft = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : undefined) },
      get() { return undefined },
    }
    const rDraft = await handoffAcpToDsh(ctxDraft, { childId })
    assert.equal(rDraft.mode, 'draft')
    assert.ok(rDraft.handoffText.includes('已完成 auth.js 修复并补充单测'))
  })

  await test('P1-4c: created DSH main session always gets AgentOptions.provider/model (no "has no provider/model")', async () => {
    const childId = 'session-acp-12121212-3434-5656-7878-909090909090'
    const acpSession = makeMockSession(childId, [
      { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '修复登录鉴权逻辑' }] } },
    ])
    writeLedger({
      [childId]: { childId, agentId: 'antigravity', label: 'Google Antigravity', title: 'Antigravity · 鉴权', turn: 1, cwd: tmpHome },
    })

    // The host `agentDefaultModel` service is the canonical source of the default route.
    const captured = []
    const ctxCreated = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : null), async flush() {} },
      get(name) {
        if (name === 'agentPresets') return { async resolve() { return { id: 'standard' } } }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'workbuddy', model: 'minimax-m4', reasoningEffort: 'high' }) }
        }
        if (name === 'agentLoop') {
          return {
            async create(newId, options, meta) {
              captured.push({ newId, options, meta })
              const session = makeMockSession(newId, [], meta?.cwd || tmpHome)
              return { id: newId, session, followup() {} }
            },
          }
        }
        return undefined
      },
    }

    const res = await handoffAcpToDsh(ctxCreated, { childId, prompt: '继续' })
    assert.equal(res.mode, 'created')
    assert.equal(captured.length, 1)

    // Regression: `agentLoop.create(id, {}, meta)` left the new agent without a route, so the
    // first turn threw `agent "..." has no provider/model`.
    const opts = captured[0].options
    assert.equal(typeof opts, 'object', 'AgentOptions must be passed as the 2nd argument')
    assert.equal(opts.provider, 'workbuddy', 'AgentOptions.provider must come from agentDefaultModel')
    assert.equal(opts.model, 'minimax-m4', 'AgentOptions.model must come from agentDefaultModel')
    assert.equal(opts.reasoningEffort, 'high')
    // meta must stay session metadata, never AgentOptions
    assert.equal(captured[0].meta?.cwd, tmpHome)

    // Must be live getters (host switches the default model mid-startup without stale routing).
    let current = { provider: 'deepseek-account', model: 'deepseek-flash' }
    const ctxGetter = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : null), async flush() {} },
      get(name) {
        if (name === 'agentPresets') return { async resolve() { return { id: 'standard' } } }
        if (name === 'agentDefaultModel') return { currentSelection: () => current }
        if (name === 'agentLoop') {
          return {
            async create(newId, options, meta) {
              captured.push({ newId, options, meta })
              return { id: newId, session: makeMockSession(newId, [], meta?.cwd || tmpHome), followup() {} }
            },
          }
        }
        return undefined
      },
    }
    const optsRef = buildDefaultAgentOptions(ctxGetter)
    assert.equal(optsRef.provider, 'deepseek-account')
    current = { provider: 'qwen-token-plan', model: 'qwen4-max' }
    assert.equal(optsRef.provider, 'qwen-token-plan', 'provider must be read lazily via getter')
    assert.equal(optsRef.model, 'qwen4-max', 'model must be read lazily via getter')

    // Without agentDefaultModel the getters must degrade to empty strings, never throw.
    const noDefaults = buildDefaultAgentOptions({ get: () => undefined })
    assert.equal(noDefaults.provider, '')
    assert.equal(noDefaults.model, '')

    // A resumed target with no recorded selection must be pinned before followup.
    const pinned = []
    const ctxCold = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : undefined), async flush() {} },
      get(name) {
        if (name === 'agents') {
          return {
            get: (id) => (id === 'session-main-origin'
              ? {
                session: makeMockSession(id),
                model: { current: () => undefined, select: (sel) => pinned.push(sel) },
                followup() {},
              }
              : undefined),
          }
        }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'workbuddy', model: 'minimax-m4' }) }
        }
        return undefined
      },
    }
    writeLedger({
      [childId]: { childId, agentId: 'antigravity', title: 'x', turn: 1, cwd: tmpHome, parentSessionId: 'session-main-origin' },
    })
    await handoffAcpToDsh(ctxCold, { childId, targetSessionId: 'session-main-origin' })
    assert.equal(pinned.length, 1, 'a model-less resumed agent must be pinned before followup')
    assert.equal(pinned[0].provider, 'workbuddy')
  })

  await test('P1-4b: handoffAcpToDsh refuses unrelated / ACP targets and calls agentLoop.resume correctly', async () => {
    const childId = 'session-acp-77777777-8888-9999-aaaa-bbbbbbbbbbbb'
    const acpSession = makeMockSession(childId, [
      { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '修复登录鉴权逻辑' }] } },
    ])
    writeLedger({
      [childId]: {
        childId,
        agentId: 'antigravity',
        label: 'Google Antigravity',
        title: 'Antigravity · 鉴权',
        turn: 1,
        cwd: tmpHome,
        parentSessionId: 'session-main-origin',
      },
    })

    const makeCtx = (agentsGet) => ({
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : undefined), async flush() {} },
      get(name) {
        if (name === 'agents') return { get: agentsGet }
        return undefined
      },
    })

    // 1) An unrelated DSH session must be refused: it is not this child's origin/parent.
    const leaked = []
    await assert.rejects(
      () => handoffAcpToDsh(makeCtx(id => (id === 'session-someone-else'
        ? { session: makeMockSession(id), followup(m) { leaked.push(m) } }
        : undefined)), { childId, targetSessionId: 'session-someone-else' }),
      /不是该 ACP 会话的来源或父会话/,
      'unrelated target must be rejected',
    )
    assert.equal(leaked.length, 0, 'nothing may be injected into an unrelated session')

    // 2) Another ACP child session must be refused outright.
    await assert.rejects(
      () => handoffAcpToDsh(makeCtx(() => ({ session: makeMockSession('x'), followup() {} })), {
        childId,
        targetSessionId: 'session-acp-other',
      }),
      /不能是 ACP 子会话/,
      'ACP child must never be a handoff target',
    )

    // 3) Explicit opt-in still works for a deliberate cross-session handoff.
    const opted = []
    const rOpt = await handoffAcpToDsh(makeCtx(id => (id === 'session-someone-else'
      ? { session: makeMockSession(id), followup(m) { opted.push(m) } }
      : undefined)), { childId, targetSessionId: 'session-someone-else', allowAnyTarget: true })
    assert.equal(rOpt.mode, 'existing')
    assert.equal(opted.length, 1)

    // 4) Cold target: agentLoop.resume must be called as (ownerCtx, { resumeSessionId }).
    const resumeCalls = []
    const ctxCold = {
      logger: { info() {}, warn() {} },
      sessions: { get: id => (id === childId ? acpSession : undefined), async flush() {} },
      get(name) {
        if (name === 'agents') return { get: () => undefined }
        if (name === 'agentLoop') {
          return {
            async resume(...args) {
              resumeCalls.push(args)
              return { session: makeMockSession('session-main-origin'), followup() {} }
            },
          }
        }
        return undefined
      },
    }
    const rCold = await handoffAcpToDsh(ctxCold, { childId, targetSessionId: 'session-main-origin' })
    assert.equal(rCold.mode, 'existing', 'cold origin session must be resumable')
    assert.equal(resumeCalls.length, 1)
    assert.equal(typeof resumeCalls[0][0], 'object', 'resume() first arg must be the owner context')
    assert.equal(resumeCalls[0][1]?.resumeSessionId, 'session-main-origin',
      'resume() must receive { resumeSessionId }')
  })

  /* ---------------- P1-5: Git Worktree Isolation Service ---------------- */

  await test('P1-5: createWorktreeService creates, preserves subdir, guards containment, and summarizes status', () => {
    const fakeRepo = join(tmpHome, 'fake-repo')
    const fakeSubdir = join(fakeRepo, 'packages', 'sub')
    mkdirSync(fakeSubdir, { recursive: true })
    const calls = []
    const fakeSha = 'b'.repeat(40)

    const svc = createWorktreeService(
      () => 'git-mock',
      () => tmpHome,
      (_bin, args, cwd) => {
        calls.push({ args, cwd })
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return fakeRepo
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return fakeSha
        if (args[0] === 'worktree' && args[1] === 'add') {
          const wtRoot = args[3]
          mkdirSync(join(wtRoot, 'packages', 'sub'), { recursive: true })
          return ''
        }
        if (args[0] === 'worktree' && args[1] === 'remove') {
          rmSync(args[3], { recursive: true, force: true })
          return ''
        }
        if (args[0] === 'worktree' && args[1] === 'prune') return ''
        if (args.includes('status') && args.includes('--short')) return ' M src/app.js\n?? src/new.js\n'
        return ''
      },
    )

    const wt = svc.createChildWorktree(fakeSubdir, 'session-acp-wt12345678')
    assert.equal(wt.baseSha, fakeSha)
    assert.equal(wt.repoRoot, resolve(fakeRepo))
    assert.ok(wt.worktreeRoot.startsWith(svc.worktreesBaseDir()))
    assert.equal(wt.path, resolve(wt.worktreeRoot, 'packages', 'sub'))

    const status = svc.summarizeWorktreeStatus(wt)
    assert.equal(status.exists, true)
    assert.equal(status.changed, true)
    assert.equal(status.fileCount, 2)

    // Containment check: must refuse to remove anything outside acp-worktrees/
    const outsideDir = join(tmpHome, 'do-not-touch')
    mkdirSync(outsideDir, { recursive: true })
    assert.equal(svc.removeChildWorktree({ worktreeRoot: outsideDir, repoRoot: fakeRepo }), false)
    assert.equal(existsSync(outsideDir), true, 'containment guard must protect directories outside acp-worktrees')

    // Valid removal
    assert.equal(svc.removeChildWorktree(wt), true)
    assert.equal(existsSync(wt.worktreeRoot), false)
    assert.ok(calls.some(c => c.args[0] === 'worktree' && c.args[1] === 'prune'))
  })

  await test('P1-5b: removeChildWorktree never follows junctions/symlinks out of the worktree', () => {
    const home = join(tmpHome, 'wt-junction-home')
    mkdirSync(home, { recursive: true })
    const victim = join(tmpHome, 'outside-victim')
    mkdirSync(victim, { recursive: true })
    writeFileSync(join(victim, 'precious.txt'), 'irreplaceable', 'utf8')

    const wtRoot = join(home, 'acp-worktrees', 'junc01')
    mkdirSync(join(wtRoot, 'sub'), { recursive: true })
    writeFileSync(join(wtRoot, 'sub', 'normal.txt'), 'normal', 'utf8')
    // An agent (pnpm store, npm link, build tool) may legitimately create links inside the worktree.
    symlinkSync(victim, join(wtRoot, 'sub', 'link-to-victim'), process.platform === 'win32' ? 'junction' : 'dir')

    const svc = createWorktreeService(
      () => 'git-mock',
      () => home,
      // `git worktree remove` cannot clean a dir containing a junction -> forces the fallback path.
      () => { throw new Error('simulated git failure') },
    )

    assert.equal(svc.removeChildWorktree({ worktreeRoot: wtRoot, repoRoot: join(tmpHome, 'repo') }), true)
    assert.equal(existsSync(wtRoot), false, 'worktree must be removed')
    assert.equal(
      existsSync(join(victim, 'precious.txt')),
      true,
      'deleting a worktree must NEVER delete files behind a junction/symlink outside it',
    )
  })

  await test('P1-5c: summarizeWorktreeStatus reports unavailable instead of claiming a clean tree', () => {
    const home = join(tmpHome, 'wt-nogit-home')
    const wtRoot = join(home, 'acp-worktrees', 'nogit01')
    mkdirSync(wtRoot, { recursive: true })
    const svc = createWorktreeService(() => '', () => home, () => '')

    // git cannot be resolved at all: status is UNKNOWN, never "clean".
    const st = svc.summarizeWorktreeStatus({ worktreeRoot: wtRoot, repoRoot: join(tmpHome, 'repo') })
    assert.equal(st.exists, true)
    assert.equal(st.unavailable, true, 'unresolvable git must be reported as unavailable')
    assert.equal(st.changed, false)

    // A binary captured at creation time must be preferred over re-resolving from the worktree.
    const svc2 = createWorktreeService(
      (cwd) => (String(cwd).includes('nogit01') ? '' : 'git-mock'),
      () => home,
      () => ' M src/app.js\n',
    )
    const st2 = svc2.summarizeWorktreeStatus({ worktreeRoot: wtRoot, repoRoot: join(tmpHome, 'repo'), gitBin: 'git-mock' })
    assert.equal(st2.unavailable, undefined, 'persisted gitBin must be used')
    assert.equal(st2.changed, true)
    assert.equal(st2.fileCount, 1)
  })

  await test('P1-5d: createChildWorktree flags a subdir that is missing from the checked-out commit', () => {
    const fakeRepo = join(tmpHome, 'subdir-repo')
    const missingSub = join(fakeRepo, 'packages', 'newpkg')
    mkdirSync(missingSub, { recursive: true })
    const svc = createWorktreeService(
      () => 'git-mock',
      () => tmpHome,
      (_bin, args) => {
        if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return fakeRepo
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'c'.repeat(40)
        // The commit does not contain packages/newpkg.
        if (args[0] === 'worktree' && args[1] === 'add') { mkdirSync(args[3], { recursive: true }); return '' }
        return ''
      },
    )
    const wt = svc.createChildWorktree(missingSub, 'session-acp-subdir01')
    assert.equal(wt.subdirMissing, true, 'silent fallback to repo root must be flagged')
    assert.equal(wt.path, wt.worktreeRoot)
    assert.equal(wt.gitBin, 'git-mock', 'resolved git binary must be persisted on the worktree record')
  })

  /* ---------------- P1-6: inspectAcpSession Structured Inspection ---------------- */

  await test('P1-6: inspectAcpSession returns status, diff, bridge, spilled output, and worktree', async () => {
    const childId = 'session-acp-99999999-aaaa-bbbb-cccc-dddddddddddd'
    const acpSession = makeMockSession(childId, [
      { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: '分析性能瓶颈' }] } },
      { type: 'assistant/message', seq: 1, data: { content: [{ type: 'text', text: '瓶颈在重复读取 JSON。' }] } },
    ])
    const spillDir = join(tmpHome, 'acp-turns', childId)
    mkdirSync(spillDir, { recursive: true })
    writeFileSync(join(spillDir, 'turn-1-closing.md'), '完整结案报告内容：共优化 3 处热点。', 'utf8')
    writeLedger({
      [childId]: {
        childId,
        agentId: 'codex',
        label: 'Codex',
        title: 'Codex · 性能分析',
        turn: 1,
        cwd: tmpHome,
        lastStopReason: 'end_turn',
        checkpointDiffs: {
          1: { turn: 1, changed: true, stat: '1 file changed', files: [{ status: 'M', path: 'perf.js' }] },
        },
        worktree: { path: join(tmpHome, 'acp-worktrees', '99999999'), baseSha: 'c'.repeat(40) },
      },
    })
    const mockCtx = { sessions: { get: id => (id === childId ? acpSession : undefined) } }
    const data = await inspectAcpSession(mockCtx, childId)
    assert.equal(data.childId, childId)
    assert.equal(data.state, 'idle')
    assert.equal(data.diff?.stat, '1 file changed')
    assert.ok(data.bridge && data.bridge.includes('分析性能瓶颈'))
    assert.ok(data.outputText && data.outputText.includes('完整结案报告内容'))
    assert.equal(data.worktree?.baseSha, 'c'.repeat(40))
  })

  /* ---------------- P1-7: Native interrupted:true on Aborted assistant/message ---------------- */

  await test('P1-7: AcpMirrorStream emits interrupted:true on aborted assistant/message and omits it normally', () => {
    const streamCtx = { emit() {}, logger: { info() {}, warn() {} } }
    // Case A: partial text streamed before abort
    const s1 = makeMockSession('session-acp-int-1')
    const stream1 = new AcpMirrorStream(streamCtx, s1, 'gemini-4-neon', 1)
    stream1.append('text', '正在修改文件…')
    stream1.finishAll(undefined, undefined, { interrupted: true })
    const msg1 = s1._events.find(e => e.type === 'assistant/message')
    assert.ok(msg1, 'must emit assistant/message on abort')
    assert.equal(msg1.data.interrupted, true, 'aborted partial assistant/message must carry interrupted:true')

    // Case B: aborted before any text or tool arrived
    const s2 = makeMockSession('session-acp-int-2')
    const stream2 = new AcpMirrorStream(streamCtx, s2, 'gemini-4-neon', 1)
    stream2.finishAll(undefined, undefined, { interrupted: true })
    const msg2 = s2._events.find(e => e.type === 'assistant/message')
    assert.ok(msg2, 'must emit assistant/message even when aborted with zero text')
    assert.equal(msg2.data.interrupted, true, 'empty aborted assistant/message must carry interrupted:true')

    // Case C: normal completion must NOT set interrupted:true
    const s3 = makeMockSession('session-acp-int-3')
    const stream3 = new AcpMirrorStream(streamCtx, s3, 'gemini-4-neon', 1)
    stream3.append('text', '全部完成。')
    stream3.finishAll()
    const msg3 = s3._events.find(e => e.type === 'assistant/message')
    assert.ok(msg3)
    assert.equal(msg3.data.interrupted, undefined, 'normal assistant/message must not set interrupted')
  })

  await test('P0-1b: repairStoredSessionLogsNow fixes colliding seq & syncs projcache title (respecting recent mtime)', () => {
    const cid = 'session-acp-55555555-6666-7777-8888-999999999999'
    const sdir = join(tmpHome, 'sessions', 'grp', cid)
    mkdirSync(sdir, { recursive: true })
    const logPath = join(sdir, 'session.v4.jsonl.zstd')
    const header = { type: 'session', version: 4, id: cid, createdAt: Date.now(), cwd: tmpHome, isSeeded: false, delegationDepth: 0 }
    const collidingEvents = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: '请承接上方 DSH 会话的任务脉络' }] } },
      // Colliding session/title injected at seq=2 followed by real event also at seq=2
      { type: 'session/title', seq: 2, time: 3, data: { title: 'Antigravity · 真实项目', messageSeqs: [], source: { kind: 'user' } } },
      { type: 'assistant/message', seq: 2, time: 4, data: { turn: 1, step: 1, message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stream: [] } },
      { type: 'turn/end', seq: 3, time: 5, data: { turn: 1, reason: { kind: 'aborted' } } },
    ]
    const payload = [JSON.stringify(header), ...collidingEvents.map(e => JSON.stringify(e))].join('\n') + '\n'
    writeFileSync(logPath, zstdCompressSync(Buffer.from(payload, 'utf8')))

    const pcDir = join(tmpHome, 'storages', 'session_projcache', 'sessions')
    mkdirSync(pcDir, { recursive: true })
    const pcFile = join(pcDir, `${cid}.json`)
    writeFileSync(pcFile, JSON.stringify({
      record: {
        identity: { formatVersion: 4, createdAt: header.createdAt, cwd: tmpHome, isSeeded: false, inheritedEventCount: 0 },
        rows: { title: { ver: 1, seq: 3, val: '请承接上方 DSH 会话的任务脉络' } },
      },
    }))

    // Non-forced run skips freshly modified file (< 10 min)
    const skipped = repairStoredSessionLogsNow({ logger: { info() {}, warn() {} } }, { force: false })
    assert.equal(skipped.repaired.length, 0, 'fresh file must be skipped when force=false')

    // Forced run repairs seq collision, bare aborted turn/end, and syncs projcache
    const res = repairStoredSessionLogsNow({ logger: { info() {}, warn() {} } }, { force: true })
    assert.deepEqual(res.repaired, [cid])
    assert.deepEqual(res.syncedCache, [cid])

    const rawRepaired = readFileSync(logPath)
    assert.equal(isIndependentZstdHeaderFrame(rawRepaired), true, 'repaired log MUST use an independent Zstd header frame for DSH assertZstdHeaderFrame')
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    const secondFrameOffset = rawRepaired.indexOf(magic, 4)
    assert.ok(secondFrameOffset > 4, 'repaired log must have separate header and event Zstd frames')
    const headerFramePt = zstdDecompressSync(rawRepaired.subarray(0, secondFrameOffset))
    assert.equal(headerFramePt.indexOf(10), headerFramePt.length - 1, 'frame 0 must contain exactly one header line')
    const eventFramePt = zstdDecompressSync(rawRepaired.subarray(secondFrameOffset))
    const repairedLines = (headerFramePt.toString('utf8') + eventFramePt.toString('utf8')).split('\n').filter(Boolean)
    const repairedEvents = repairedLines.slice(1).map(JSON.parse)
    assert.equal(repairedEvents.length, 5)
    for (let i = 0; i < repairedEvents.length; i += 1) {
      assert.equal(repairedEvents[i].seq, i, `seq at idx ${i} must be contiguous`)
    }
    assert.equal(repairedEvents[4].type, 'session/title')
    assert.equal(repairedEvents[4].data.title, 'Antigravity · 真实项目')
    assert.deepEqual(repairedEvents[3].data.reason, { kind: 'aborted', reason: { kind: 'user' } })

    const updatedPc = JSON.parse(readFileSync(pcFile, 'utf8'))
    assert.equal(updatedPc.record.rows.title.val, 'Antigravity · 真实项目')
    assert.equal(updatedPc.record.rows.title.seq, 4)

    // Verify checksum flag bit (0x04) is set on both header frame and event frame
    assert.equal(Boolean(rawRepaired[4] & 4), true, 'frame 0 must enable Zstd checksum flag')
    assert.equal(Boolean(rawRepaired[secondFrameOffset + 4] & 4), true, 'frame 1 must enable Zstd checksum flag')

    // Second pass on already-repaired 2-frame log must be a clean no-op
    const secondPass = repairStoredSessionLogsNow({ logger: { info() {}, warn() {} } }, { force: true })
    assert.deepEqual(secondPass.repaired, [], 'already-valid 2-frame log must not be rewritten again')
  })

  await test('P0-1c: repairStoredSessionLogsNow quarantines unparsable lines instead of silently deleting history', () => {
    const cid = 'session-acp-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const sdir = join(tmpHome, 'sessions', 'grp-quarantine', cid)
    mkdirSync(sdir, { recursive: true })
    const logPath = join(sdir, 'session.v4.jsonl.zstd')
    const header = JSON.stringify({ type: 'session', version: 4, id: cid })
    const events = [
      JSON.stringify({ type: 'user/message', seq: 0, data: { content: '第一条' } }),
      // Half-written / corrupted event line (crash, partial flush, encoding damage)
      '{"type":"assistant/message","seq":1,"data":{"stream":[{"type":"text","text":"半截',
      JSON.stringify({ type: 'user/message', seq: 2, data: { content: '最后一条' } }),
    ]
    writeFileSync(logPath, encodeZstdSessionLog(header, events))

    const res = repairStoredSessionLogsNow({ logger: { info() {}, warn() {} } }, { force: true })
    assert.deepEqual(res.repaired, [cid], 'log with a corrupted line must be repaired')

    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    const raw = readFileSync(logPath)
    const secondFrameOffset = raw.indexOf(magic, 4)
    const text = (zstdDecompressSync(raw.subarray(0, secondFrameOffset)).toString('utf8')
      + zstdDecompressSync(raw.subarray(secondFrameOffset)).toString('utf8'))
    const lines = text.split('\n').filter(Boolean)

    // 1) The rewritten log must stay fully parsable with contiguous seq (otherwise DSH's
    //    reader rejects the whole session and the user cannot open it at all).
    const parsed = lines.slice(1).map((l) => JSON.parse(l))
    assert.equal(lines.includes(events[1]), false, 'corrupted line must not remain in the active log')
    for (let i = 0; i < parsed.length; i += 1) {
      assert.equal(parsed[i].seq, i, `seq at idx ${i} must be contiguous`)
    }
    assert.ok(parsed.some(e => e.type === 'user/message' && e.data?.content === '最后一条'),
      'events after the corrupted line must survive')

    // 2) No history may be lost: the original file must be backed up verbatim.
    const qDir = join(tmpHome, 'acp-corrupt-logs')
    const backups = existsSync(qDir) ? readdirSync(qDir).filter(n => n.startsWith(cid)) : []
    assert.equal(backups.length, 1, 'corrupted log must be quarantined before rewrite')
    const backupRaw = readFileSync(join(qDir, backups[0]))
    const backupOff = backupRaw.indexOf(magic, 4)
    const backupText = (zstdDecompressSync(backupRaw.subarray(0, backupOff)).toString('utf8')
      + zstdDecompressSync(backupRaw.subarray(backupOff)).toString('utf8'))
    assert.ok(backupText.includes('半截'), 'quarantined backup must still contain the corrupted line')
  })

  await test('Auto-sync: buildLiveDshAcpCatalog & probeAcpCatalog read live ctx.get(llm) without spawning subprocess', async () => {
    let providerList = [
      { id: 'mininax-plan', name: 'MiniMax M Plan' },
      { id: 'qwen-token-plan', name: 'Qwen Token Plan' },
    ]
    const modelsByProvider = {
      'mininax-plan': [{ id: 'MiniMax-M4', name: 'MiniMax-M4' }],
      'qwen-token-plan': [{ id: 'qwen4-max', name: 'Qwen4 Max' }],
    }
    const mockCtx = {
      subprocess: {
        spawn() {
          throw new Error('must not spawn subprocess when host llm service is available')
        },
      },
      get(name) {
        if (name === 'llm') {
          return {
            listProviders: () => providerList,
            listModels: async (pid) => modelsByProvider[pid] || [],
            resolveModelInfo: async (pid, mid) => (mid === 'qwen4-max'
              ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'xhigh', name: 'XHigh' }], defaultEffort: 'low' } }
              : {}),
          }
        }
        if (name === 'agentDefaultModel') {
          return { currentSelection: () => ({ provider: 'mininax-plan', model: 'MiniMax-M4' }) }
        }
        return undefined
      },
    }
    const spec = { id: 'dsh-acp', name: 'DSH-ACP', command: 'dsh-acp', args: [] }
    const cat1 = await probeAcpCatalog(mockCtx, spec, { targetModel: '["qwen-token-plan","qwen4-max"]' })
    assert.equal(cat1.source, 'host-llm')
    assert.equal(cat1.current, '["mininax-plan","MiniMax-M4"]')
    assert.equal(cat1.probedModel, '["qwen-token-plan","qwen4-max"]')
    assert.deepEqual(cat1.models.map(m => m.value), [
      '["mininax-plan","MiniMax-M4"]',
      '["qwen-token-plan","qwen4-max"]',
    ])
    assert.deepEqual(cat1.reasoning.map(r => r.value), ['low', 'xhigh'])
    assert.equal(cat1.reasoningCurrent, 'low')

    // Dynamically add and remove models in host llm -> immediately reflected on next call
    modelsByProvider['mininax-plan'].push({ id: 'MiniMax-M5', name: 'MiniMax-M5' })
    providerList = providerList.filter(p => p.id !== 'qwen-token-plan')
    const cat2 = await buildLiveDshAcpCatalog(mockCtx, spec)
    assert.deepEqual(cat2.models.map(m => m.value), [
      '["mininax-plan","MiniMax-M4"]',
      '["mininax-plan","MiniMax-M5"]',
    ])
  })

  await test('Auto-sync: profile-sync mirrors additions, removals, and watchDesktopModelsSync triggers on change', async () => {
    const root = join(tmpHome, 'auto-sync-watch')
    const deskDir = join(root, 'profiles', 'desktop')
    const acpDir = join(root, 'profiles', 'acp')
    mkdirSync(deskDir, { recursive: true })
    mkdirSync(acpDir, { recursive: true })
    const deskFile = join(deskDir, 'cordis.patch.yml')
    const acpFile = join(acpDir, 'cordis.patch.yml')

    writeFileSync(deskFile, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      mininax-plan:',
      '        models:',
      '          - id: MiniMax-M4',
      '- id: llm-deepseek',
      '  config:',
      '    models: [deepseek-v4]',
    ].join('\n') + '\n', 'utf8')
    writeFileSync(acpFile, [
      '- id: acp',
      '  config:',
      '    model: deepseek-flash',
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      google:',
      '        apiKeyEnv: GEMINI_API_KEY',
      '- id: llm-deepseek',
      '  config:',
      '    models: [old-model]',
    ].join('\n') + '\n', 'utf8')

    const syncEvents = []
    const handle = watchDesktopModelsSync({
      homeDir: root,
      debounceMs: 60,
      onSynced: (res, reason) => syncEvents.push({ res, reason }),
    })
    try {
      // Startup sync must immediately copy MiniMax-M4 & deepseek-v4 into acp
      assert.equal(syncEvents.length, 1)
      assert.equal(syncEvents[0].reason, 'startup')
      let acpText = readFileSync(acpFile, 'utf8')
      assert.ok(acpText.includes('MiniMax-M4'))
      assert.ok(acpText.includes('deepseek-v4'))

      // Removing llm-deepseek completely from desktop must remove the stale block in acp
      writeFileSync(deskFile, [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      mininax-plan:',
        '        models:',
        '          - id: MiniMax-M5',
      ].join('\n') + '\n', 'utf8')
      const manual = handle.syncNow('after-delete')
      assert.equal(manual.changed, true)
      assert.deepEqual(manual.removedIds, ['llm-deepseek'])
      acpText = readFileSync(acpFile, 'utf8')
      assert.ok(acpText.includes('MiniMax-M5'))
      assert.ok(!acpText.includes('MiniMax-M4'))
      assert.ok(!acpText.includes('llm-deepseek'), 'removed desktop LLM block must be dropped from acp profile')
      assert.ok(acpText.includes('- id: acp'), 'acp-specific entries must remain intact')
    } finally {
      handle.dispose()
    }
  })

  await test('Auto-sync: mirrors third-party model-provider plugins (bundles + node_modules link + patch) and cleans up on uninstall', () => {
    const root = join(tmpHome, 'plugin-bundle-sync')
    const deskDir = join(root, 'profiles', 'desktop')
    const acpDir = join(root, 'profiles', 'acp')
    const fakePluginDir = join(deskDir, 'node_modules', 'dsh-connect-workbuddy')
    mkdirSync(fakePluginDir, { recursive: true })
    mkdirSync(acpDir, { recursive: true })

    writeFileSync(join(fakePluginDir, 'package.json'), JSON.stringify({
      name: 'dsh-connect-workbuddy',
      version: '5.36.1',
      keywords: ['dsh-plugin', 'model-provider'],
      main: 'lib/index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }, null, 2))
    writeFileSync(join(fakePluginDir, 'cordis.patch.yml'), '- insert:\n    - id: dsh-connect-workbuddy\n      name: dsh-connect-workbuddy\n')

    writeFileSync(join(deskDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-acp-hub', 'dsh-connect-workbuddy'] } },
      dependencies: { 'dsh-connect-workbuddy': '5.36.1' },
    }, null, 2))
    writeFileSync(join(acpDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-acp',
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } },
    }, null, 2))
    writeFileSync(join(deskDir, 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  config: {}',
      '- id: dsh-connect-workbuddy',
      '  name: dsh-connect-workbuddy',
      '  config:',
      '    regions:',
      '      cn:',
      '        lastCatalog:',
      '          - id: minimax-m4',
    ].join('\n') + '\n')
    writeFileSync(join(acpDir, 'cordis.patch.yml'), '- id: acp\n  config:\n    model: deepseek-flash\n')

    // 0. Pre-existing STALE link (plugin used to live elsewhere) must be re-pointed by the sync.
    //    Windows junctions report lstat().isSymbolicLink()===false and cannot be unlink()ed,
    //    so this also guards the junction-aware refresh/removal path.
    const staleDir = join(root, 'stale-plugin-copy')
    mkdirSync(staleDir, { recursive: true })
    writeFileSync(join(staleDir, 'marker.txt'), 'stale', 'utf8')
    const acpLinkPath = join(acpDir, 'node_modules', 'dsh-connect-workbuddy')
    mkdirSync(join(acpDir, 'node_modules'), { recursive: true })
    symlinkSync(staleDir, acpLinkPath, process.platform === 'win32' ? 'junction' : 'dir')

    // 1. Install sync
    const res1 = syncDesktopModelsToAcpProfile(root)
    assert.equal(res1.changed, true)
    assert.deepEqual(res1.syncedBundles, ['dsh-connect-workbuddy'])
    assert.ok(res1.syncedIds.includes('dsh-connect-workbuddy'))
    const acpPkg = JSON.parse(readFileSync(join(acpDir, 'package.json'), 'utf8'))
    assert.ok(acpPkg.dsh.profile.bundles.includes('dsh-connect-workbuddy'))
    assert.ok(existsSync(join(acpDir, 'node_modules', 'dsh-connect-workbuddy', 'package.json')))
    assert.ok(readFileSync(join(acpDir, 'cordis.patch.yml'), 'utf8').includes('minimax-m4'))
    assert.equal(
      JSON.parse(readFileSync(join(acpLinkPath, 'package.json'), 'utf8')).version,
      '5.36.1',
      'stale link must be re-pointed at the live desktop plugin',
    )
    assert.equal(existsSync(join(staleDir, 'marker.txt')), true, 'dropping a stale link must never delete its old target')

    // 2. Idempotent
    assert.equal(syncDesktopModelsToAcpProfile(root).changed, false)

    // 3. Uninstall from desktop -> cleanly removed from acp package.json, node_modules link, and patch
    writeFileSync(join(deskDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-acp-hub'] } },
      dependencies: {},
    }, null, 2))
    const res3 = syncDesktopModelsToAcpProfile(root)
    assert.equal(res3.changed, true)
    assert.deepEqual(res3.removedBundles, ['dsh-connect-workbuddy'])
    assert.ok(res3.removedIds.includes('dsh-connect-workbuddy'))
    const acpPkgAfter = JSON.parse(readFileSync(join(acpDir, 'package.json'), 'utf8'))
    assert.equal(acpPkgAfter.dsh.profile.bundles.includes('dsh-connect-workbuddy'), false)
    assert.equal(existsSync(join(acpDir, 'node_modules', 'dsh-connect-workbuddy')), false)
    assert.equal(readFileSync(join(acpDir, 'cordis.patch.yml'), 'utf8').includes('dsh-connect-workbuddy'), false)
    // Removing the acp link must never delete the real desktop plugin directory.
    assert.equal(existsSync(join(fakePluginDir, 'package.json')), true)
  })

  await test('Auto-sync: syncSubagentAllowedModelsFromHost updates desktop allowedModels idempotently and respects enabled:false', async () => {
    const root = join(tmpHome, 'subagent-models-sync')
    const deskDir = join(root, 'profiles', 'desktop')
    mkdirSync(deskDir, { recursive: true })
    const deskPatch = join(deskDir, 'cordis.patch.yml')
    writeFileSync(deskPatch, [
      '# keep header comment',
      '- id: subagent-model-selection-settings',
      '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
      '  config:',
      '    enabled: true',
      '    allowedModels:',
      '      - provider: deepseek-account',
      '        model: deepseek-flash',
      '- id: ui-chat',
      '  config:',
      '    transcriptView: standard',
    ].join('\n') + '\n')

    const mockCtx = {
      logger: { info() {}, warn() {} },
      get(name) {
        if (name !== 'llm') return undefined
        return {
          listProviders: () => [
            { id: 'workbuddy', name: 'WorkBuddy' },
            { id: 'mininax-plan', name: 'MiniMax' },
          ],
          listModels: async (pid) => (pid === 'workbuddy'
            ? [{ id: 'minimax-m4' }, { id: 'glm-5.4' }]
            : [{ id: 'MiniMax-M4' }]),
        }
      },
    }

    const r1 = await syncSubagentAllowedModelsFromHost(mockCtx, { homeDir: root, reason: 'test' })
    assert.equal(r1.changed, true)
    assert.equal(r1.total, 3)
    const content = readFileSync(deskPatch, 'utf8')
    assert.ok(content.includes('provider: workbuddy'))
    assert.ok(content.includes('model: minimax-m4'))
    assert.ok(content.includes('model: glm-5.4'))
    assert.ok(content.includes('provider: mininax-plan'))
    assert.ok(content.includes('# keep header comment'))
    assert.ok(content.includes('- id: ui-chat'))

    // Idempotent second run
    const r2 = await syncSubagentAllowedModelsFromHost(mockCtx, { homeDir: root, reason: 'test' })
    assert.equal(r2.changed, false)

    // Respects enabled: false
    writeFileSync(deskPatch, content.replace('enabled: true', 'enabled: false'))
    const r3 = syncSubagentAllowedModelsInPatch(root, [{ provider: 'other', model: 'm1' }])
    assert.equal(r3.changed, false)
    assert.ok(!readFileSync(deskPatch, 'utf8').includes('provider: other'))
  })

  await test('Auto-sync: a provider that cannot enumerate models right now never loses its whitelist entries', async () => {
    const root = join(tmpHome, 'subagent-models-offline')
    const deskDir = join(root, 'profiles', 'desktop')
    mkdirSync(deskDir, { recursive: true })
    const deskPatch = join(deskDir, 'cordis.patch.yml')
    writeFileSync(deskPatch, [
      '- id: subagent-model-selection-settings',
      '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
      '  config:',
      '    enabled: true',
      '    allowedModels:',
      '      - provider: workbuddy',
      '        model: minimax-m4',
      '      - provider: workbuddy',
      '        model: glm-5.4',
      '      - provider: stale-provider',
      '        model: gone-model',
      '- id: ui-chat',
      '  config:',
      '    transcriptView: standard',
    ].join('\n') + '\n')

    const offlineCtx = {
      logger: { info() {}, warn() {} },
      get(name) {
        if (name !== 'llm') return undefined
        return {
          listProviders: () => [
            { id: 'workbuddy', name: 'WorkBuddy' },   // throws -> offline plugin
            { id: 'mininax-plan', name: 'MiniMax' },  // returns [] -> not enumerable now
            { id: 'qwen-token-plan', name: 'Qwen' },  // healthy
          ],
          listModels: async (pid) => {
            if (pid === 'workbuddy') throw new Error('offline')
            if (pid === 'mininax-plan') return []
            return [{ id: 'qwen4-max' }]
          },
        }
      },
    }

    const r1 = await syncSubagentAllowedModelsFromHost(offlineCtx, { homeDir: root, reason: 'test' })
    const content = readFileSync(deskPatch, 'utf8')
    assert.ok(content.includes('model: minimax-m4'), 'offline provider routes must be preserved')
    assert.ok(content.includes('model: glm-5.4'), 'offline provider routes must be preserved')
    assert.ok(content.includes('provider: qwen-token-plan'), 'healthy provider must be added')
    assert.ok(!content.includes('gone-model'), 'genuinely removed provider routes must still be dropped')
    assert.equal(r1.preserved, 2)
    assert.equal(r1.total, 3)

    // Second run with everything healthy again -> offline routes are replaced by live ones
    const healthyCtx = {
      logger: { info() {}, warn() {} },
      get: () => ({
        listProviders: () => [{ id: 'workbuddy' }, { id: 'qwen-token-plan' }],
        listModels: async (pid) => (pid === 'workbuddy'
          ? [{ id: 'minimax-m4' }, { id: 'glm-5.4' }, { id: 'kimi-k3.1-pro' }]
          : [{ id: 'qwen4-max' }]),
      }),
    }
    const r2 = await syncSubagentAllowedModelsFromHost(healthyCtx, { homeDir: root, reason: 'test' })
    assert.equal(r2.changed, true)
    assert.ok(readFileSync(deskPatch, 'utf8').includes('model: kimi-k3.1-pro'))
  })

  await test('Audit-1: repairStoredSessionLogsNow refuses to overwrite an unreadable frame-0 log and handles multiple colliding titles cleanly', () => {
    // Part A: torn frame 0 (no readable header) must NEVER be overwritten with an empty header.
    const cidTorn = 'session-acp-deadbeef-0000-0000-0000-000000000001'
    const dirTorn = join(tmpHome, 'sessions', 'grp-audit', cidTorn)
    mkdirSync(dirTorn, { recursive: true })
    const logTorn = join(dirTorn, 'session.v4.jsonl.zstd')
    const rawGarbage = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01]) // truncated zstd frame 0
    writeFileSync(logTorn, rawGarbage)

    const rTorn = repairStoredSessionLogsNow({ logger: { info() {}, warn() {} } }, { force: true })
    assert.equal(rTorn.repaired.includes(cidTorn), false, 'unreadable frame-0 log must NOT be rewritten')
    assert.deepEqual(readFileSync(logTorn), rawGarbage, 'original bytes must stay untouched when header cannot be decoded')
    const qDir = join(tmpHome, 'acp-corrupt-logs')
    assert.ok(existsSync(qDir) && readdirSync(qDir).some(n => n.startsWith(cidTorn)), 'unreadable log should still be quarantined once')

    // Part B: two colliding injected titles must NOT leave a stale unnumbered seq behind.
    const cidMulti = 'session-acp-deadbeef-0000-0000-0000-000000000002'
    const dirMulti = join(tmpHome, 'sessions', 'grp-audit', cidMulti)
    mkdirSync(dirMulti, { recursive: true })
    const logMulti = join(dirMulti, 'session.v4.jsonl.zstd')
    const header = JSON.stringify({ type: 'session', version: 4, id: cidMulti })
    const events = [
      JSON.stringify({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }),
      JSON.stringify({ type: 'session/title', seq: 1, time: 2, data: { title: 'Title One', messageSeqs: [], source: { kind: 'user' } } }),
      JSON.stringify({ type: 'user/message', seq: 1, time: 3, data: { content: [{ type: 'text', text: 'hello' }] } }),
      JSON.stringify({ type: 'session/title', seq: 2, time: 4, data: { title: 'Title Two', messageSeqs: [], source: { kind: 'user' } } }),
      JSON.stringify({ type: 'assistant/message', seq: 2, time: 5, data: { stream: [] } }),
    ]
    writeFileSync(logMulti, encodeZstdSessionLog(header, events))

    const rMulti = repairStoredSessionLogsNow({ logger: { info() {}, warn() {} } }, { force: true })
    assert.ok(rMulti.repaired.includes(cidMulti))
    const repairedRaw = readFileSync(logMulti)
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    const off = repairedRaw.indexOf(magic, 4)
    const decoded = zstdDecompressSync(repairedRaw.subarray(0, off)).toString('utf8')
      + zstdDecompressSync(repairedRaw.subarray(off)).toString('utf8')
    const evs = decoded.split('\n').filter(Boolean).slice(1).map(JSON.parse)
    for (let i = 0; i < evs.length; i += 1) {
      assert.equal(evs[i].seq, i, `multiple colliding titles must still yield strictly contiguous seq at idx ${i}`)
    }
    assert.equal(evs[evs.length - 1].type, 'session/title')
    assert.equal(evs[evs.length - 1].data.title, 'Title Two')
  })

  await test('Audit-2: resolveGitBinary resolves workspace mingit from inside a detached worktree via .git pointer', () => {
    const ws = join(tmpHome, 'fake-ws-mingit')
    const fakeGit = join(ws, 'tools', 'git', 'mingit', 'cmd', 'git.exe')
    const repoRoot = join(ws, 'my-project')
    const wtDir = join(tmpHome, 'acp-worktrees', 'wt-pointer-test')
    mkdirSync(join(ws, 'tools', 'git', 'mingit', 'cmd'), { recursive: true })
    mkdirSync(join(repoRoot, '.git', 'worktrees', 'wt-pointer-test'), { recursive: true })
    mkdirSync(join(wtDir, 'src'), { recursive: true })
    writeFileSync(fakeGit, 'stub-exe', 'utf8')
    writeFileSync(join(wtDir, '.git'), `gitdir: ${join(repoRoot, '.git', 'worktrees', 'wt-pointer-test')}\n`, 'utf8')

    const prevPath = process.env.PATH
    const prevEnvGit = process.env.DSH_ACP_GIT
    const prevDshGit = process.env.DSH_GIT
    const prevPf = process.env.ProgramFiles
    const prevPf86 = process.env['ProgramFiles(x86)']
    const prevLocal = process.env.LOCALAPPDATA
    try {
      process.env.PATH = ''
      delete process.env.DSH_ACP_GIT
      delete process.env.DSH_GIT
      process.env.ProgramFiles = join(tmpHome, 'no-pf')
      process.env['ProgramFiles(x86)'] = join(tmpHome, 'no-pf86')
      process.env.LOCALAPPDATA = join(tmpHome, 'no-local')
      const resolved = resolveGitBinary(join(wtDir, 'src'))
      assert.equal(resolve(resolved), resolve(fakeGit), 'detached worktree must find workspace-bundled mingit via .git gitdir')
    } finally {
      process.env.PATH = prevPath ?? ''
      if (prevEnvGit !== undefined) process.env.DSH_ACP_GIT = prevEnvGit
      if (prevDshGit !== undefined) process.env.DSH_GIT = prevDshGit
      if (prevPf !== undefined) process.env.ProgramFiles = prevPf
      if (prevPf86 !== undefined) process.env['ProgramFiles(x86)'] = prevPf86
      if (prevLocal !== undefined) process.env.LOCALAPPDATA = prevLocal
    }
  })

  await test('Audit-3: removeChildWorktree & profile-sync cleanly handle dangling junctions', () => {
    const home = join(tmpHome, 'wt-dangling-home')
    const goneTarget = join(tmpHome, 'gone-target')
    const wtRoot = join(home, 'acp-worktrees', 'dangling01')
    mkdirSync(goneTarget, { recursive: true })
    mkdirSync(join(wtRoot, 'sub'), { recursive: true })
    symlinkSync(goneTarget, join(wtRoot, 'sub', 'dangling-link'), process.platform === 'win32' ? 'junction' : 'dir')
    // Delete the target so the junction becomes dangling (lstatSync throws ENOENT on Windows).
    rmSync(goneTarget, { recursive: true, force: true })

    const svc = createWorktreeService(() => '', () => home, () => '')
    assert.equal(svc.removeChildWorktree({ worktreeRoot: wtRoot, repoRoot: '' }), true)
    assert.equal(existsSync(wtRoot), false, 'worktree with dangling junction must still be removed cleanly')

    // Also verify profile-sync replaces a dangling junction in acp/node_modules instead of throwing EEXIST.
    const root = join(tmpHome, 'profile-dangling')
    const deskDir = join(root, 'profiles', 'desktop')
    const acpDir = join(root, 'profiles', 'acp')
    const livePlugin = join(deskDir, 'node_modules', 'dsh-connect-workbuddy')
    const oldTarget = join(root, 'old-gone-plugin')
    mkdirSync(livePlugin, { recursive: true })
    mkdirSync(oldTarget, { recursive: true })
    mkdirSync(join(acpDir, 'node_modules'), { recursive: true })
    writeFileSync(join(livePlugin, 'package.json'), JSON.stringify({
      name: 'dsh-connect-workbuddy',
      version: '5.36.1',
      keywords: ['model-provider'],
      main: 'index.js',
    }))
    writeFileSync(join(deskDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['dsh-connect-workbuddy'] } },
    }))
    writeFileSync(join(acpDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-acp',
      dependencies: {},
      dsh: { profile: { bundles: [] } },
    }))
    writeFileSync(join(deskDir, 'cordis.patch.yml'), '- id: dsh-connect-workbuddy\n  config: {}\n')
    writeFileSync(join(acpDir, 'cordis.patch.yml'), '- id: acp\n  config: {}\n')
    symlinkSync(oldTarget, join(acpDir, 'node_modules', 'dsh-connect-workbuddy'), process.platform === 'win32' ? 'junction' : 'dir')
    rmSync(oldTarget, { recursive: true, force: true })

    const res = syncDesktopModelsToAcpProfile(root)
    assert.equal(res.changed, true, 'dangling acp plugin link must be replaced')
    assert.equal(
      JSON.parse(readFileSync(join(acpDir, 'node_modules', 'dsh-connect-workbuddy', 'package.json'), 'utf8')).version,
      '5.36.1',
    )
  })

  console.log(`\nP0_P1_FEATURES_OK: ${passed}/${passed} passed`)
} finally {
  if (prevDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevDshHome
  try { rmSync(tmpHome, { recursive: true, force: true }) } catch {}
}
