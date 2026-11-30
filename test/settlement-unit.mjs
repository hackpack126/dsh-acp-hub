/**
 * Contract tests for lib/settlement.js.
 *
 * Run with: node test/settlement-unit.mjs
 * No DSH host required — these are the rules the turn finalizer depends on.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  SETTLEMENT_DEFAULTS,
  normalizeSettlement,
  withDeadline,
  decideClosingReport,
  sanitizeChildId,
  resolveSessionTurnsDir,
  spillClosingReport,
  formatChangedFiles,
  formatBridgeDigest,
  buildSettlementNotice,
  buildBatchNotice,
} from '../lib/settlement.js'

const results = []
async function test(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error })
  }
}

/* ------------------------------------------------------------------ config */

await test('normalizeSettlement defaults to enhanced', () => {
  const cfg = normalizeSettlement({})
  assert.equal(cfg.mode, 'enhanced')
  assert.equal(cfg.spillThreshold, SETTLEMENT_DEFAULTS.spillThreshold)
  assert.equal(cfg.checkpointWaitMs, SETTLEMENT_DEFAULTS.checkpointWaitMs)
})

await test('normalizeSettlement accepts string and object forms', () => {
  assert.equal(normalizeSettlement({ settlement: 'legacy' }).mode, 'legacy')
  const custom = normalizeSettlement({
    settlement: { mode: 'enhanced', spillThreshold: 999, checkpointWaitMs: '250' },
  })
  assert.equal(custom.spillThreshold, 999)
  assert.equal(custom.checkpointWaitMs, 250)
})

await test('normalizeSettlement clamps hostile values', () => {
  const cfg = normalizeSettlement({
    settlement: { spillThreshold: -5, previewChars: 999999, checkpointWaitMs: 10 ** 9 },
  })
  assert.equal(cfg.spillThreshold, 400)
  assert.equal(cfg.previewChars, 20000)
  assert.equal(cfg.checkpointWaitMs, 10000)
})

await test('normalizeSettlement ignore garbage modes', () => {
  assert.equal(normalizeSettlement({ settlement: 'shouty' }).mode, 'enhanced')
  assert.equal(normalizeSettlement({ settlement: 42 }).mode, 'enhanced')
})

/* -------------------------------------------------------------- deadline */

await test('withDeadline returns a fast value', async () => {
  const out = await withDeadline(Promise.resolve('ok'), 500)
  assert.equal(out.timedOut, false)
  assert.equal(out.value, 'ok')
})

await test('withDeadline reports a timeout instead of hanging', async () => {
  const out = await withDeadline(new Promise(resolve => setTimeout(() => resolve('late'), 200)), 20)
  assert.equal(out.timedOut, true)
  assert.equal(out.value, null)
})

await test('withDeadline converts rejection into error data', async () => {
  const out = await withDeadline(Promise.reject(new Error('git exploded')), 200)
  assert.equal(out.timedOut, false)
  assert.equal(out.value, null)
  assert.equal(out.error.message, 'git exploded')
})

await test('withDeadline with no budget does not hang', async () => {
  const out = await withDeadline(new Promise(() => {}), 0)
  assert.equal(out.timedOut, true)
})

/* --------------------------------------------------------- closing report */

await test('empty closing text asks for a bridge fallback', () => {
  const out = decideClosingReport({ stepText: '', stop: 'completed' })
  assert.equal(out.text, '')
  assert.equal(out.needsBridgeFallback, true)
})

await test('stub reply after real work asks for a bridge fallback', () => {
  const out = decideClosingReport({
    stepText: 'Done.',
    stop: 'completed',
    step: 3,
    toolResultSeen: true,
  })
  assert.equal(out.needsBridgeFallback, true)
})

await test('short answer to a short question is left alone', () => {
  const out = decideClosingReport({ stepText: 'It returns true.', stop: 'completed', step: 1 })
  assert.equal(out.needsBridgeFallback, false)
  assert.equal(out.busy, false)
})

await test('streamed TEXT blocks are not "work" (one-word answers stay clean)', () => {
  // Live regression: counting every streamed block as work wrapped `alpha`/`beta`
  // answers in a redundant digest.
  const out = decideClosingReport({
    stepText: 'alpha',
    stop: 'completed',
    step: 1,
    toolCallCount: 0,
    toolResultSeen: false,
  })
  assert.equal(out.busy, false)
  assert.equal(out.needsBridgeFallback, false)
})

await test('a planning step before the answer is not "work" either', () => {
  // Live regression #2: engines plan in step 1 and answer in step 2, so `step > 1`
  // made every short reply look busy even with no tools at all.
  const out = decideClosingReport({
    stepText: 'gamma',
    stop: 'completed',
    step: 2,
    toolCallCount: 0,
    toolResultSeen: false,
  })
  assert.equal(out.busy, false)
  assert.equal(out.needsBridgeFallback, false)
})

await test('a streamed tool call still counts as work', () => {
  const out = decideClosingReport({
    stepText: 'Done.',
    stop: 'completed',
    step: 1,
    toolCallCount: 1,
    toolResultSeen: false,
  })
  assert.equal(out.busy, true)
  assert.equal(out.needsBridgeFallback, true)
})

await test('long closing text never asks for a fallback', () => {
  const out = decideClosingReport({
    stepText: 'x'.repeat(400),
    stop: 'completed',
    step: 5,
    toolResultSeen: true,
  })
  assert.equal(out.needsBridgeFallback, false)
})

await test('failed turns never ask for a fallback', () => {
  const out = decideClosingReport({ stepText: '', stop: 'error', step: 4, toolResultSeen: true })
  assert.equal(out.needsBridgeFallback, false)
})

/* ------------------------------------------------------------- spill path */

await test('spill directory prefers the child session directory', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-settle-'))
  try {
    const childId = 'session-acp-abc'
    const sessionDir = join(home, 'sessions', 'proj-1', childId)
    mkdirSync(sessionDir, { recursive: true })
    const dir = resolveSessionTurnsDir(home, childId)
    assert.equal(dir, join(sessionDir, 'acp-turns'))
    assert.equal(existsSync(dir), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('spill directory falls back outside any workspace', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-settle-'))
  try {
    const dir = resolveSessionTurnsDir(home, 'session-acp-missing')
    assert.equal(dir, join(home, 'acp-turns', 'session-acp-missing'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('sanitizeChildId keeps a single safe segment', () => {
  assert.equal(sanitizeChildId('../../etc/passwd'), '..-..-etc-passwd')
  assert.equal(sanitizeChildId(''), 'unknown-child')
})

await test('spilling writes the full report and returns its path', () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-settle-'))
  try {
    const childId = 'session-acp-spill'
    const dir = resolveSessionTurnsDir(home, childId)
    const text = 'A'.repeat(9000)
    const spill = spillClosingReport({ dir, turn: 2, text })
    assert.ok(spill)
    assert.equal(spill.chars, 9000)
    assert.equal(readFileSync(spill.path, 'utf8').trim(), text)
    assert.match(spill.path, /turn-2-closing\.md$/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

await test('spilling empty text is a no-op', () => {
  assert.equal(spillClosingReport({ dir: tmpdir(), turn: 1, text: '   ' }), null)
})

/* ------------------------------------------------------------ diff render */

await test('formatChangedFiles is empty without changes', () => {
  assert.equal(formatChangedFiles(null), '')
  assert.equal(formatChangedFiles({ changed: false, files: [] }), '')
})

await test('formatChangedFiles lists files and caps the list', () => {
  const files = Array.from({ length: 20 }, (_, i) => ({ status: 'M', path: `src/f${i}.ts` }))
  const out = formatChangedFiles({ changed: true, stat: '3 files changed', files }, { maxFiles: 3 })
  assert.match(out, /3 files changed/)
  assert.match(out, /M src\/f0\.ts/)
  assert.match(out, /17 more file/)
  assert.equal(out.split('\n').filter(l => l.startsWith('  M ')).length, 3)
})

await test('formatChangedFiles surfaces a partial snapshot', () => {
  const out = formatChangedFiles({ changed: true, stat: 'x', files: [], partial: true })
  assert.match(out, /tracked files only/)
})

/* ---------------------------------------------------------- bridge digest */

await test('formatBridgeDigest renders slots and ignores empties', () => {
  const out = formatBridgeDigest({
    unfinishedPlan: 'Step 1: read',
    taskState: '1/3 done',
    keyFiles: ['src/a.ts (edit)'],
    toolResults: ['ok'],
    recentTurns: [
      { role: 'user', text: 'do it' },
      { role: 'assistant', text: 'doing' },
    ],
  })
  assert.match(out, /\[Plan\]/)
  assert.match(out, /Step 1: read/)
  assert.match(out, /\[Key Files\]/)
  assert.match(out, /Assistant: doing/)
  assert.equal(formatBridgeDigest(null), '')
  assert.equal(formatBridgeDigest({}), '')
})

/* -------------------------------------------------------------- notice */

const baseNotice = {
  label: 'Claude Code',
  agentKey: 'claude',
  childId: 'session-acp-1',
  turn: 2,
  stop: 'completed',
  resumeHint: 'Optional continuation (childId="session-acp-1").',
}

await test('notice keeps the envelope text and closing message', () => {
  const out = buildSettlementNotice({ ...baseNotice, closingText: 'All tests pass.' })
  assert.match(out, /Background ACP subagent Claude Code \(claude, childId=session-acp-1, round=2\) finished\./)
  assert.match(out, /Its closing message:\nAll tests pass\./)
  assert.doesNotMatch(out, /\[truncated\]/)
})

await test('notice reports a missing closing message', () => {
  const out = buildSettlementNotice({ ...baseNotice, closingText: '' })
  assert.match(out, /It left no closing message\./)
})

await test('legacy mode truncates exactly like v0.6.2 and labels the cut', () => {
  const text = 'B'.repeat(15000)
  const out = buildSettlementNotice({ ...baseNotice, closingText: text, mode: 'legacy' })
  assert.match(out, /\[truncated: the hub did not spill this report\]/)
  const body = out.split('Its closing message:\n')[1]
  assert.equal(body.split('\n')[0].length, 14000)
})

await test('enhanced mode spills long text and keeps a preview', () => {
  const spill = { path: '/tmp/turn-2-closing.md', chars: 9000 }
  const out = buildSettlementNotice({
    ...baseNotice,
    closingText: 'C'.repeat(9000),
    spill,
    previewChars: 100,
  })
  assert.match(out, /\(9000 chars; first 100 shown, full text saved\)/)
  assert.match(out, /Full closing message: \/tmp\/turn-2-closing\.md/)
  assert.match(out, /\[truncated\]/)
  assert.doesNotMatch(out, /C{101}/)
})

await test('notice carries the changed-file section', () => {
  const out = buildSettlementNotice({
    ...baseNotice,
    closingText: 'done',
    diff: { changed: true, stat: '2 files changed', files: [{ status: 'M', path: 'src/a.ts' }] },
  })
  assert.match(out, /Changed files this turn: 2 files changed/)
  assert.match(out, /M src\/a\.ts/)
})

await test('notice marks a pending checkpoint instead of showing a stale diff', () => {
  const out = buildSettlementNotice({ ...baseNotice, closingText: 'done', checkpointPending: true })
  assert.match(out, /still committing/)
  assert.doesNotMatch(out, /Changed files this turn/)
})

await test('notice warns about concurrent workspace writers', () => {
  const out = buildSettlementNotice({
    ...baseNotice,
    closingText: 'done',
    concurrentWorkspaceWrites: true,
  })
  assert.match(out, /another ACP child was running in the same workspace/)
})

await test('notice includes the bridge digest for stub replies', () => {
  const out = buildSettlementNotice({
    ...baseNotice,
    closingText: 'Done.',
    bridgeFallbackText: '[Plan]\nStep 1',
  })
  assert.match(out, /ended with a stub reply/)
  assert.match(out, /\[Plan\]/)
})

await test('failed turns use the ended-with wording', () => {
  const out = buildSettlementNotice({ ...baseNotice, stop: 'error', closingText: '' })
  assert.match(out, /ended with error\./)
})

/* ----------------------------------------------------------------- batch */

await test('buildBatchNotice counts members and lists each one', () => {
  const out = buildBatchNotice({
    batchId: 'b1',
    expected: 2,
    windowMs: 15000,
    entries: [
      { label: 'Claude Code', agentKey: 'claude', childId: 'c1', turn: 1, stop: 'completed', closingText: 'tests pass', diffStat: '2 files changed' },
      { label: 'Codex', agentKey: 'codex', childId: 'c2', turn: 1, stop: 'error', closingText: '' },
    ],
  })
  assert.match(out, /Background ACP batch b1 settled: 2 of 2 child session\(s\) reported\./)
  assert.match(out, /held for up to 15000 ms/)
  assert.match(out, /### Claude Code \(claude, childId=c1, R1\) — completed/)
  assert.match(out, /diff: 2 files changed/)
  assert.match(out, /### Codex \(codex, childId=c2, R1\) — error/)
  assert.match(out, /It left no closing message\./)
  assert.match(out, /acp_inspect/)
})

await test('buildBatchNotice reports members that never reported', () => {
  const out = buildBatchNotice({
    batchId: 'b2',
    expected: 3,
    entries: [{ label: 'Claude Code', agentKey: 'claude', childId: 'c1', turn: 1, stop: 'completed', closingText: 'ok' }],
  })
  assert.match(out, /1 of 3 child session\(s\) reported/)
  assert.match(out, /2 child session\(s\) in this batch had not reported yet/)
})

await test('buildBatchNotice previews long closing text', () => {
  const out = buildBatchNotice({
    batchId: 'b3',
    entries: [{ label: 'X', agentKey: 'x', childId: 'c', turn: 1, stop: 'completed', closingText: 'Z'.repeat(1200), spillPath: '/tmp/r.md' }],
  })
  assert.match(out, /…\[preview\]/)
  assert.match(out, /full report: \/tmp\/r\.md/)
})

/* ----------------------------------------------------------------- report */

const failed = results.filter(r => !r.ok)
for (const item of results) {
  console.log(`${item.ok ? 'ok  ' : 'FAIL'}  ${item.name}`)
  if (!item.ok) console.error(item.error)
}
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exit(1)
