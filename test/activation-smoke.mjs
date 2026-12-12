/**
 * Activation Smoke Test for dsh-acp-hub.
 *
 * The contract test only imports pure functions, so it cannot catch a bundle that
 * imports fine but throws while `apply()` runs — which is exactly how a bad tool
 * JSON schema (e.g. `type: ['boolean', 'number']`) silently disabled the whole
 * plugin: tests were green, nothing was mounted.
 *
 * This test therefore:
 *   1. statically rejects unsupported JSON-schema constructs in tool declarations,
 *   2. actually runs `apply()` against a permissive mock context and asserts every
 *      tool / command / HTTP route registers.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Isolate DSH_HOME so running apply() in tests NEVER scans or modifies the user's real ~/.dsh/!
const prevDshHome = process.env.DSH_HOME
const tmpDshHome = mkdtempSync(join(tmpdir(), 'dsh-acp-activation-'))
process.env.DSH_HOME = tmpDshHome

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const indexPath = join(rootDir, 'index.js')
const source = readFileSync(indexPath, 'utf8')

/* ------------------------------------------------------------------ */
/* 1. Static schema validation                                         */
/* ------------------------------------------------------------------ */

// Strip comments so documentation examples never trip the scan.
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')

const typeArrays = [...code.matchAll(/type:\s*\[[^\]]*\]/g)].map(m => m[0])
assert.deepEqual(
  typeArrays,
  [],
  `DSH rejects JSON-schema type arrays (activate fails with JsonSchemaError). Found: ${typeArrays.join(' | ')}`,
)

// Every tool output schema must be an object schema with single-type properties.
const toolRegistrations = [...code.matchAll(/name:\s*'(acp_[a-z_]+|delegate_acp|list_acp_agents|handoff_to_acp)'/g)]
assert.ok(toolRegistrations.length >= 8, `expected >=8 registered tools, found ${toolRegistrations.length}`)

/* ------------------------------------------------------------------ */
/* 2. Live apply() against a permissive mock context                   */
/* ------------------------------------------------------------------ */

const registered = { tools: [], commands: [], routes: [], effects: [] }

const stubDisposer = () => {}

const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  effect(fn, _label) {
    registered.effects.push(_label || 'effect')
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
  commands: {
    register(def) {
      registered.commands.push(def)
      return stubDisposer
    },
  },
  connection: {
    fetch: {
      register(route) {
        registered.routes.push(route)
        return stubDisposer
      },
    },
  },
  sessions: {
    get() { return undefined },
    prepare() { throw new Error('sessions.prepare must not run during activation') },
    enter() {},
    announce() {},
    flush: async () => {},
  },
  slots: {
    inject() { return stubDisposer },
    register() { return stubDisposer },
  },
  subprocess: {
    spawn() { throw new Error('subprocess.spawn must not run during activation') },
  },
  // Optional service the plugin injects; provide a realistic surface so the
  // `ctx.inject(['systemPrompt'], ...)` branch is exercised rather than skipped.
  systemPrompt: {
    section(def) {
      registered.effects.push(`systemPrompt.section:${def?.name || ''}`)
      return stubDisposer
    },
    getSectionOrder() { return 50 },
  },
  settings: {
    section() { return stubDisposer },
    register() { return stubDisposer },
  },
}

const mod = await import(pathToFileURL(indexPath).href)
assert.equal(typeof mod.apply, 'function', 'index.js must export apply()')

let applyError = null
try {
  const dispose = mod.apply(ctx, {})
  if (typeof dispose === 'function') dispose()
} catch (error) {
  applyError = error
}
assert.equal(
  applyError,
  null,
  `apply() must not throw (that disables the whole bundle): ${String(applyError?.message ?? applyError)}`,
)

/* ------------------------------------------------------------------ */
/* 3. Registration assertions                                          */
/* ------------------------------------------------------------------ */

const toolNames = registered.tools.map(t => t.name)
const activationCounts = {
  tools: registered.tools.length,
  commands: registered.commands.length,
  routes: registered.routes.length,
}
for (const required of ['delegate_acp', 'list_acp_agents', 'handoff_to_acp', 'handoff_from_acp', 'acp_set_model', 'acp_hibernate', 'acp_checkpoints', 'acp_delete_session', 'acp_inspect']) {
  assert.ok(toolNames.includes(required), `tool "${required}" must register (got: ${toolNames.join(', ')})`)
}

for (const tool of registered.tools) {
  assert.equal(tool.parameters?.type, 'object', `tool "${tool.name}" parameters must be an object schema`)
  assert.equal(typeof tool.execute, 'function', `tool "${tool.name}" must expose execute()`)
}

/* --- settlement / fan-in wiring must survive activation --------------- */

const delegateTool = registered.tools.find(t => t.name === 'delegate_acp')
const delegateProps = delegateTool?.parameters?.properties ?? {}
assert.deepEqual(
  delegateProps.contextMode?.enum,
  ['none', 'compact'],
  'delegate_acp must expose contextMode with the two supported modes',
)
assert.equal(delegateProps.batchId?.type, 'string', 'delegate_acp must expose batchId for fan-in')
assert.equal(delegateProps.batchWindowMs?.type, 'number', 'delegate_acp must expose batchWindowMs')
assert.deepEqual(
  delegateProps.isolation?.enum,
  ['none', 'worktree'],
  'delegate_acp must expose optional git worktree isolation',
)

const inspectTool = registered.tools.find(t => t.name === 'acp_inspect')
assert.deepEqual(inspectTool?.parameters?.required, ['childId'], 'acp_inspect must require childId')
const sectionEnum = inspectTool?.parameters?.properties?.sections?.items?.enum
assert.deepEqual(sectionEnum, ['status', 'diff', 'bridge', 'output'], 'acp_inspect sections enum drifted')
assert.equal(
  typeof inspectTool?.output?.render,
  'function',
  'acp_inspect must render a human-readable digest',
)

const firstApplyRoutes = registered.routes.slice()

// `legacy` must stay a legal configuration: a throw here would disable the bundle.
let legacyApplyError = null
try {
  const dispose = mod.apply(ctx, { settlement: { mode: 'legacy' } })
  if (typeof dispose === 'function') dispose()
} catch (error) {
  legacyApplyError = error
}
assert.equal(legacyApplyError, null, `apply({settlement:{mode:'legacy'}}) must not throw: ${String(legacyApplyError?.message ?? legacyApplyError)}`)

assert.ok(registered.commands.length >= 1, 'at least one slash command must register')
assert.ok(firstApplyRoutes.length >= 15, `expected >=15 HTTP routes, got ${firstApplyRoutes.length}`)
const seenRoutePaths = new Set()
for (const route of firstApplyRoutes) {
  assert.ok(typeof route.path === 'string' && route.path.startsWith('/api/acp-hub'), `bad route path: ${route.path}`)
  assert.equal(typeof route.fetch, 'function', `route ${route.path} must expose fetch()`)
  assert.equal(seenRoutePaths.has(route.path), false, `duplicate HTTP route registered: ${route.path}`)
  seenRoutePaths.add(route.path)
}
for (const requiredRoute of [
  '/api/acp-hub.inspect',
  '/api/acp-hub.inspect-session',
  '/api/acp-hub.handoff',
  '/api/acp-hub.handoff-to-dsh',
  '/api/acp-hub.trash',
  '/api/acp-hub.trash-restore',
  '/api/acp-hub.trash-purge',
  '/api/acp-hub.unlink-worktree',
]) {
  assert.ok(seenRoutePaths.has(requiredRoute), `expected HTTP route "${requiredRoute}" to be registered`)
}

// Live contract check for POST /api/acp-hub.unlink-worktree (existsSync guard, prefix boundary, vanished ownerRepo -> cwd:null, preserve updatedAt)
{
  const unlinkRoute = firstApplyRoutes.find(r => r.path === '/api/acp-hub.unlink-worktree')
  const wtLive = join(tmpDshHome, 'acp-worktrees', 'wt-abc')
  const wtSibling = join(tmpDshHome, 'acp-worktrees', 'wt-abcd')
  const ownerAlive = join(tmpDshHome, 'owner-alive')
  const ownerGone = join(tmpDshHome, 'owner-gone')
  mkdirSync(wtLive, { recursive: true })
  mkdirSync(wtSibling, { recursive: true })
  mkdirSync(ownerAlive, { recursive: true })
  const oldTs = 1700001234567
  writeFileSync(join(tmpDshHome, 'acp-hub-sessions.json'), JSON.stringify({
    sessions: {
      'session-acp-wt-a': {
        cwd: join(wtLive, 'sub'),
        worktree: { path: wtLive, worktreeRoot: wtLive, ownerRepo: ownerAlive },
        updatedAt: oldTs,
      },
      'session-acp-wt-b': {
        cwd: wtLive,
        worktree: { path: wtLive, worktreeRoot: wtLive, ownerRepo: ownerGone },
        updatedAt: oldTs,
      },
      'session-acp-wt-sib': {
        cwd: wtSibling,
        worktree: { path: wtSibling, worktreeRoot: wtSibling, ownerRepo: ownerAlive },
        updatedAt: oldTs,
      },
    },
  }), 'utf8')

  // Must refuse while worktree directory still exists on disk
  const refuseResp = await unlinkRoute.fetch(new Request('http://local/api/acp-hub.unlink-worktree', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ worktreePath: wtLive }),
  }))
  const refuseJson = await refuseResp.json()
  assert.equal(refuseJson.ok, false, 'unlink-worktree must refuse while target dir exists')

  // Remove target dir, then unlink must succeed cleanly
  rmSync(wtLive, { recursive: true, force: true })
  const okResp = await unlinkRoute.fetch(new Request('http://local/api/acp-hub.unlink-worktree', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ worktreePath: wtLive }),
  }))
  const okJson = await okResp.json()
  assert.equal(okJson.ok, true)
  assert.equal(okJson.updated, 2)
  const afterLedger = JSON.parse(readFileSync(join(tmpDshHome, 'acp-hub-sessions.json'), 'utf8'))
  assert.equal(afterLedger.sessions['session-acp-wt-a'].worktree, null)
  assert.equal(afterLedger.sessions['session-acp-wt-a'].cwd, ownerAlive)
  assert.equal(afterLedger.sessions['session-acp-wt-a'].updatedAt, oldTs, 'unlink must preserve updatedAt')
  assert.equal(afterLedger.sessions['session-acp-wt-b'].worktree, null)
  assert.equal(afterLedger.sessions['session-acp-wt-b'].cwd, null, 'vanished ownerRepo must clear dead worktree cwd to null')
  assert.equal(afterLedger.sessions['session-acp-wt-sib'].cwd, wtSibling, 'prefix-similar sibling wt-abcd must remain untouched')
  assert.ok(afterLedger.sessions['session-acp-wt-sib'].worktree, 'prefix-similar sibling worktree must remain untouched')
}

/* ------------------------------------------------------------------ */
/* 4. Checkpoint capability must never fail silently                   */
/* ------------------------------------------------------------------ */

// The host process does not always inherit the workspace-local mingit PATH entry, which
// once made every checkpoint capture return null with no visible symptom. The resolver
// must therefore work from the workspace cwd alone.
const workspaceDir = process.cwd()
const gitBinary = mod.resolveGitBinary(workspaceDir)
const gitOnPath = (() => {
  try {
    return mod.resolveGitBinary('') !== ''
  } catch {
    return false
  }
})()
assert.equal(
  typeof gitBinary,
  'string',
  'resolveGitBinary must always return a string (empty string when unavailable)',
)
assert.ok(
  gitBinary !== '' || !gitOnPath,
  `resolveGitBinary(cwd) must not regress to "" when git is otherwise reachable; cwd=${workspaceDir}`,
)

console.log(
  `ACTIVATION_SMOKE_OK: tools=${activationCounts.tools}, commands=${activationCounts.commands}, `
  + `routes=${activationCounts.routes}, schemaTypeArrays=${typeArrays.length}`,
)

if (prevDshHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = prevDshHome
try { rmSync(tmpDshHome, { recursive: true, force: true }) } catch {}
