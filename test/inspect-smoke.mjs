/**
 * End-to-end smoke for the `acp_inspect` tool against a seeded ledger.
 *
 * Unlike the settlement unit tests, this boots the bundle through `apply()` with a
 * permissive mock context (same approach as activation-smoke) and then executes the
 * registered tool, so a schema/`execute` mismatch cannot hide behind green units.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const home = mkdtempSync(join(tmpdir(), 'dsh-acp-inspect-'))
process.env.DSH_HOME = home

const childId = 'session-acp-inspect1'
const closing = 'All 12 tests pass.\nRisk: none observed.'

// Seed the continuation ledger the tool reads.
const ledgerPath = join(home, 'acp-hub-sessions.json')
writeFileSync(ledgerPath, JSON.stringify({
  sessions: {
    [childId]: {
      childId,
      agentId: 'claude',
      label: 'Claude Code',
      model: 'claude-sonnet-4-5',
      cwd: home,
      turn: 2,
      lastStopReason: 'completed',
      lastTurnAt: 1_700_000_000_000,
      checkpointPending: false,
      checkpointDiffs: {
        2: {
          turn: 2,
          changed: true,
          stat: '1 file changed, 3 insertions(+)',
          files: [{ status: 'M', path: 'src/a.ts' }],
        },
        3: {
          turn: 3,
          changed: true,
          stat: '3 files changed',
          files: [{ status: 'A', path: 'src/b.ts' }],
        },
      },
      lastCheckpointDiff: {
        turn: 2,
        changed: true,
        stat: '1 file changed, 3 insertions(+)',
        files: [{ status: 'M', path: 'src/a.ts' }],
      },
    },
  },
}), 'utf8')

// Seed the spilled closing report where settlement would have written it.
const turnsDir = join(home, 'sessions', 'proj', childId, 'acp-turns')
mkdirSync(turnsDir, { recursive: true })
const spillPath = join(turnsDir, 'turn-2-closing.md')
writeFileSync(spillPath, closing, 'utf8')

const registered = { tools: [] }
const stubDisposer = () => {}
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  effect(fn) {
    const dispose = typeof fn === 'function' ? fn() : undefined
    return typeof dispose === 'function' ? dispose : stubDisposer
  },
  inject(_deps, fn) {
    if (typeof fn === 'function') fn(ctx)
    return stubDisposer
  },
  get() { return undefined },
  on() { return stubDisposer },
  emit() {},
  tools: {
    register(def) {
      registered.tools.push(def)
      return stubDisposer
    },
    get() { return undefined },
  },
  commands: { register() { return stubDisposer } },
  connection: { fetch: { register() { return stubDisposer } } },
  sessions: { get() { return undefined }, flush: async () => {} },
  slots: { inject() { return stubDisposer }, register() { return stubDisposer } },
  subprocess: { spawn() { throw new Error('subprocess.spawn must not run during activation') } },
  systemPrompt: {
    section() { return stubDisposer },
    getSectionOrder() { return 50 },
  },
  settings: { section() { return stubDisposer }, register() { return stubDisposer } },
}

try {
  const mod = await import(pathToFileURL(join(rootDir, 'index.js')).href)
  mod.apply(ctx, {})

  const tool = registered.tools.find(def => def.name === 'acp_inspect')
  assert.ok(tool, 'acp_inspect must be registered')

  const digest = await tool.execute({ childId }, {})
  assert.equal(digest.childId, childId)
  assert.equal(digest.state, 'idle', 'a settled child with no run and no approval is idle')
  assert.equal(digest.label, 'Claude Code')
  assert.equal(digest.agentId, 'claude')
  assert.equal(digest.turn, 2)
  assert.equal(digest.pendingApproval, 0)
  assert.equal(digest.lastStopReason, 'completed')
  assert.equal(digest.diff?.stat, '1 file changed, 3 insertions(+)')
  assert.equal(digest.diff?.files?.[0]?.path, 'src/a.ts')
  assert.equal(digest.outputPath, spillPath)
  assert.match(digest.outputText, /All 12 tests pass/)

  // Section filtering must actually drop work.
  const statusOnly = await tool.execute({ childId, sections: ['status'] }, {})
  assert.equal(statusOnly.diff, undefined, 'status-only must not include the diff')
  assert.equal(statusOnly.outputPath, undefined, 'status-only must not read the spill file')

  // An explicitly requested turn must never be served another turn's diff or spilled output.
  const explicitTurn = await tool.execute({ childId, turn: 3, sections: ['diff'] }, {})
  assert.equal(explicitTurn.diff?.stat, '3 files changed')
  const missingTurn = await tool.execute({ childId, turn: 4, sections: ['diff', 'output'] }, {})
  assert.equal(missingTurn.diff, undefined, 'turn 4 has no recorded diff; turn 2/3 must not be substituted')
  assert.equal(missingTurn.outputPath, undefined, 'turn 4 has no spilled report; turn 2 must not be substituted')
  assert.equal(missingTurn.outputText, undefined, 'turn 4 must not return turn 2 output text')

  // A child awaiting approval must read as `blocked`, not `running`.
  const { pendingPermissions, activeRuns } = mod.__testing
  pendingPermissions.set(childId, new Set(['permission-1']))
  activeRuns.set(childId, { generation: 1 })
  const blocked = await tool.execute({ childId, sections: ['status'] }, {})
  assert.equal(blocked.state, 'blocked', 'an approval request must win over the running state')
  pendingPermissions.delete(childId)
  const runningOnly = await tool.execute({ childId, sections: ['status'] }, {})
  assert.equal(runningOnly.state, 'running')
  activeRuns.delete(childId)
  const idle = await tool.execute({ childId, sections: ['status'] }, {})
  assert.equal(idle.state, 'idle')

  // An unknown id must fail loudly instead of returning an empty digest.
  await assert.rejects(() => tool.execute({ childId: 'session-acp-nope' }, {}), /未找到该 ACP 会话记录/)

  // The rendered digest must carry the essentials a human reviews.
  const rendered = tool.output.render({}, digest)
  const renderedText = JSON.stringify(rendered)
  assert.match(renderedText, /Claude Code/)
  assert.match(renderedText, /src\/a\.ts/)
  assert.match(renderedText, /All 12 tests pass/)

  console.log('INSPECT_SMOKE_OK: state/diff/output/sections/render')
} finally {
  rmSync(home, { recursive: true, force: true })
}
