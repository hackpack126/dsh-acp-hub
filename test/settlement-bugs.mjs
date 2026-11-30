/**
 * Regression suite for the settlement / fan-in / concurrency fixes.
 *
 * Each case maps to a concrete defect found by review; the comment names the
 * failure mode that would return if the case ever goes green again.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { decideClosingReport, buildBatchNotice } from '../lib/settlement.js'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const mod = await import(pathToFileURL(join(rootDir, 'index.js')).href)
const t = mod.__testing

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  } finally {
    // Every case starts from a clean registry, and leaves nothing armed.
    t.clearPendingBatches()
    for (const id of [...t.activeRunCwds.keys()]) t.untrackRunCwd(id)
  }
}

function captureParent() {
  const seen = []
  return {
    seen,
    followup(notice) {
      seen.push(notice)
    },
  }
}

const entry = (childId, overrides = {}) => ({
  label: 'Claude Code',
  agentKey: 'claude',
  childId,
  turn: 1,
  stop: 'completed',
  closingText: 'ok',
  diffStat: '',
  spillPath: '',
  checkpointPending: false,
  ...overrides,
})

/* --------------------------------------------------- short-reply threshold */

await test('config.shortReplyChars reaches decideClosingReport', () => {
  // Bug: the helper hard-coded the 240 default, so the configured value never applied.
  const text = 'x'.repeat(300)
  const strict = decideClosingReport({ stepText: text, step: 2, toolResultSeen: true, shortReplyChars: 400 })
  assert.equal(strict.needsBridgeFallback, true)
  const loose = decideClosingReport({ stepText: text, step: 2, toolResultSeen: true, shortReplyChars: 100 })
  assert.equal(loose.needsBridgeFallback, false)
})

/* --------------------------------------------------------- batch fan-in */

await test('a member that never starts is released from the batch', async () => {
  // Bug: expected was incremented before runAcp; a throw left the batch one short forever.
  t.registerBatchExpectation('b1', 15000)
  t.registerBatchExpectation('b1', 15000)
  assert.equal(t.pendingBatches.get('b1').expected, 2)
  t.releaseBatchExpectation('b1')
  assert.equal(t.pendingBatches.get('b1').expected, 1)
  const parent = captureParent()
  t.enqueueBatchEntry('b1', entry('c1'), parent)
  assert.equal(parent.seen.length, 1, 'the surviving member must flush once it is the only one left')
  assert.match(parent.seen[0].content[0].text, /1 of 1 child session/)
})

await test('releasing the last member removes the group instead of leaking it', () => {
  t.registerBatchExpectation('b2', 15000)
  t.releaseBatchExpectation('b2')
  assert.equal(t.pendingBatches.has('b2'), false)
})

await test('a failed member still settles its batch slot', () => {
  // Bug: the catch path sent its own notice, so siblings waited the full window.
  t.registerBatchExpectation('b3', 15000)
  t.registerBatchExpectation('b3', 15000)
  const parent = captureParent()
  t.enqueueBatchEntry('b3', entry('c1', { stop: 'error', closingText: 'failed: boom' }), parent)
  assert.equal(parent.seen.length, 0, 'one failure alone must not flush a two-member batch')
  t.enqueueBatchEntry('b3', entry('c2'), parent)
  assert.equal(parent.seen.length, 1)
  assert.equal(parent.seen[0].source.stopReason, 'error', 'a batch containing a failure must not report completed')
})

await test('a batch of only aborts reports aborted', () => {
  t.registerBatchExpectation('b4', 0)
  const parent = captureParent()
  t.enqueueBatchEntry('b4', entry('c1', { stop: 'aborted', closingText: '' }), parent)
  assert.equal(parent.seen.length, 1)
  assert.equal(parent.seen[0].source.stopReason, 'aborted')
})

await test('windowMs 0 flushes immediately instead of being coerced to the default', () => {
  // Bug: `Number(x) || 15000` turned an explicit 0 into a 15s hold.
  t.registerBatchExpectation('b5', 0)
  assert.equal(t.pendingBatches.get('b5').windowMs, 0)
  const parent = captureParent()
  t.enqueueBatchEntry('b5', entry('c1'), parent)
  assert.equal(parent.seen.length, 1)
})

await test('clearPendingBatches drops timers and groups on reload', () => {
  t.registerBatchExpectation('b6', 60000)
  t.registerBatchExpectation('b6', 60000)
  const parent = captureParent()
  t.enqueueBatchEntry('b6', entry('c1'), parent)
  assert.equal(t.pendingBatches.has('b6'), true, 'one of two members still waiting keeps the group armed')
  t.clearPendingBatches()
  assert.equal(t.pendingBatches.size, 0)
  assert.equal(parent.seen.length, 0, 'a disposed group must never wake the parent')
})

await test('batch entries keep the bridge digest and the concurrency warning', () => {
  const text = buildBatchNotice({
    batchId: 'b7',
    expected: 2,
    entries: [
      entry('c1', { bridgeDigest: '[Plan]\nstep 1', concurrentWorkspaceWrites: true }),
      entry('c2'),
    ],
  })
  assert.match(text, /structured summary:\n\[Plan\]/)
  assert.match(text, /another ACP child was running in the same workspace/)
})

/* ------------------------------------------------- workspace concurrency */

await test('two children in one workspace are BOTH marked as overlapping', () => {
  // Bug: only the later finisher ever learned about the sibling.
  const ws = join(rootDir, 'src')
  t.trackRunCwd('a', ws)
  t.trackRunCwd('b', ws)
  assert.equal(t.hasConcurrentWorkspaceWriter('a', ws), true)
  assert.equal(t.hasConcurrentWorkspaceWriter('b', ws), true)
})

await test('the overlap mark survives the sibling finishing first', () => {
  // Bug: the check ran at settlement time, so A finished after B saw no conflict.
  const ws = join(rootDir, 'src')
  t.trackRunCwd('a', ws)
  t.trackRunCwd('b', ws)
  t.untrackRunCwd('b')
  assert.equal(t.hasConcurrentWorkspaceWriter('a', ws), true, 'A still ran alongside B')
  t.untrackRunCwd('a')
  assert.equal(t.activeRunCwds.size, 0)
  assert.equal(t.overlappedRuns.size, 0)
})

await test('a lone child is never reported as concurrent', () => {
  const ws = join(rootDir, 'lib')
  t.trackRunCwd('solo', ws)
  assert.equal(t.hasConcurrentWorkspaceWriter('solo', ws), false)
})

await test('untracking removes the cwd registration (no permanent leak)', () => {
  // Bug: the acquireChildSession failure path never untracked, poisoning the directory.
  const ws = join(rootDir, 'docs')
  t.trackRunCwd('a', ws)
  assert.equal(t.activeCwdRuns.get(t.normalizeRunCwd(ws))?.size, 1)
  t.untrackRunCwd('a')
  assert.equal(t.activeRunCwds.size, 0)
  assert.equal(t.activeCwdRuns.size, 0)
  t.trackRunCwd('b', ws)
  assert.equal(t.hasConcurrentWorkspaceWriter('b', ws), false)
})

if (process.platform === 'win32') {
  await test('cwd comparison is case- and separator-insensitive on Windows', () => {
    t.trackRunCwd('a', 'C:\\Repo')
    t.trackRunCwd('b', 'c:\\repo\\')
    assert.equal(t.hasConcurrentWorkspaceWriter('a', 'C:/Repo'), true)
  })
}

/* ------------------------------------------------------- child titles */

await test('a delegated child gets engine, task, batch and a unique suffix', () => {
  const title = mod.buildChildSessionTitle({
    label: 'Google Antigravity',
    task: 'Review the diff for risky changes',
    batchId: 'batch-smoke-5',
    childId: 'session-acp-eb423e76-e673-4cd0-a908-bfca97679146',
    maxChars: 96,
  })
  assert.match(title, /^Google Antigravity · /)
  assert.match(title, /Review the diff/)
  assert.match(title, /batch:batch-smoke-5/)
  assert.match(title, /eb423e76$/)
})

await test('clipping keeps the batch and suffix, trimming only the summary', () => {
  // Regression: truncating the whole string cut off exactly the identifying tail.
  const title = mod.buildChildSessionTitle({
    label: 'Antigravity',
    task: 'y'.repeat(200),
    batchId: 'b1',
    childId: 'session-acp-eeeeeeee-5',
    maxChars: 48,
  })
  assert.equal(title.length, 48)
  assert.match(title, /batch:b1/)
  assert.match(title, /eeeeeeee$/)
})

await test('siblings with the same prompt still differ by suffix', () => {
  const base = { label: 'Codex', task: 'same prompt', batchId: 'b1' }
  const a = mod.buildChildSessionTitle({ ...base, childId: 'session-acp-aaaaaaaa-1' })
  const b = mod.buildChildSessionTitle({ ...base, childId: 'session-acp-bbbbbbbb-2' })
  assert.notEqual(a, b)
})

await test('long titles are clipped instead of overflowing the sidebar', () => {
  const title = mod.buildChildSessionTitle({
    label: 'Antigravity',
    task: 'x'.repeat(200),
    batchId: 'b1',
    childId: 'session-acp-cccccccc-3',
    maxChars: 40,
  })
  assert.ok(title.length <= 40, `title must stay within the cap, got ${title.length}`)
  assert.match(title, /…/)
  assert.match(title, /cccccccc$/, 'the suffix stays visible at the end')
})

await test('an empty task still yields an identifiable title', () => {
  const title = mod.buildChildSessionTitle({ label: 'Codex', task: '', childId: 'session-acp-dddddddd-4' })
  assert.match(title, /^Codex · dddddddd$/)
})

await test('a long batch id is shortened for the badge', () => {
  const short = mod.batchIdShort('batch-with-a-very-long-identifier-123')
  assert.equal(short.length, 16)
  assert.match(short, /…$/)
  assert.equal(mod.batchIdShort('b1'), 'b1')
})

/* ------------------------------------------------------------ TDZ guard */

await test('runAcp never touches `state` before it is initialised', () => {
  // Live regression: `state.batchId` was read for the badge and the title before
  // `const state = …`, so every delegate/handoff threw
  // "Cannot access 'state' before initialization".
  const source = readFileSync(join(rootDir, 'index.js'), 'utf8')
  const start = source.indexOf('async function runAcp(')
  assert.ok(start > 0, 'runAcp must exist')
  const stateInit = source.indexOf('const state = {', start)
  assert.ok(stateInit > start, 'state must be declared inside runAcp')
  const beforeInit = source.slice(start, stateInit)
  const hit = /\bstate\.[A-Za-z_]/.exec(beforeInit)
  assert.equal(hit, null, `runAcp references ${hit?.[0]} before \`const state\` is initialised`)
})

/* ---------------------------------------------------- log-shape guard */

await test('a failed startup never emits step/end before turn/start', () => {
  // Live bug: the outer catch appended step/end + turn/end even when the run died before
  // turn/start, producing a log that failed projection on reopen.
  const source = readFileSync(join(rootDir, 'index.js'), 'utf8')
  const marker = 'ACP startup error:'
  const idx = source.indexOf(marker)
  assert.ok(idx > 0, 'the startup-error branch must exist')
  const tail = source.slice(idx, idx + 1600)
  assert.match(tail, /startedTurn/, 'the branch must check whether a turn was opened')
  assert.match(tail, /if \(startedTurn\)/, 'and branch on it')
})

await test('buildTurnEndReason produces schema-compliant reason shapes', () => {
  assert.deepEqual(mod.buildTurnEndReason('completed'), { kind: 'completed' })
  assert.deepEqual(mod.buildTurnEndReason('aborted'), { kind: 'aborted', reason: { kind: 'user' } })
  const errRes = mod.buildTurnEndReason('error', new Error('test-err'))
  assert.equal(errRes.kind, 'error')
  assert.equal(errRes.error.message, 'test-err')
  assert.equal(errRes.error.code, 'UNKNOWN')
})

await test('turn/end events in index.js never omit required inner reason/error members', () => {
  const source = readFileSync(join(rootDir, 'index.js'), 'utf8')
  // Bare { kind: 'aborted' } or { kind: 'error' } crashes DSH client projections
  assert.equal(/'turn\/end',\s*\{\s*turn:\s*[^,]+,\s*reason:\s*\{\s*kind:\s*'(aborted|error)'\s*\}\s*\}/.test(source), false)
})

await test('stored-log repair is exported, deferred and never throws on a hostile ctx', () => {
  assert.equal(typeof mod.repairStoredSessionLogsOnDisk, 'function')
  const hostile = {
    get sessions() { throw new Error('boom') },
    logger: { info() {}, warn() {} },
    get: () => { throw new Error('boom') },
  }
  // Must not throw synchronously, and must be safe to call twice.
  assert.doesNotThrow(() => mod.repairStoredSessionLogsOnDisk(hostile))
  assert.doesNotThrow(() => mod.repairStoredSessionLogsOnDisk(hostile))
})

/* ---------------------------------------------------------------- report */

const failed = results.filter(r => !r.ok)
for (const item of results) {
  console.log(`${item.ok ? 'ok  ' : 'FAIL'}  ${item.name}`)
  if (!item.ok) console.error(item.error)
}
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exit(1)
