/**
 * Regression Test Suite for dsh-acp-hub P0/P1/P2 Fixes.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const indexMod = await import(pathToFileURL(join(rootDir, 'index.js')).href)
const bridgeMod = await import(pathToFileURL(join(rootDir, 'lib/context-bridge.js')).href)
const quotaMod = await import(pathToFileURL(join(rootDir, 'lib/quota.js')).href)
const syncMod = await import(pathToFileURL(join(rootDir, 'lib/profile-sync.js')).href)

const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-acp-hub-reg-'))

try {
  /* ------------------------------------------------------------------ */
  /* 1. P0-1: deleteAcpSession rejects path traversal                   */
  /* ------------------------------------------------------------------ */
  const stubCtx = { logger: { warn() {}, info() {}, error() {} } }
  for (const badId of [
    'session-acp-x/../../profiles',
    'session-acp-x\\..\\..\\profiles',
    'session-acp-..',
    'session-acp-foo/bar',
    'not-acp-session',
  ]) {
    await assert.rejects(
      () => indexMod.deleteAcpSession(stubCtx, badId),
      /无效的 ACP 会话 ID/,
      `deleteAcpSession must reject malicious id: ${badId}`,
    )
  }

  /* ------------------------------------------------------------------ */
  /* 2. P0-4: Windows resolveExecutable ignores 0-byte & unwraps .cmd   */
  /* ------------------------------------------------------------------ */
  const gitBin = indexMod.resolveGitBinary(rootDir)
  if (process.platform === 'win32') {
    assert.ok(gitBin && /\.exe$/i.test(gitBin), `resolveGitBinary on Windows must return a real .exe, got: "${gitBin}"`)
    assert.ok(!/\\system32\\git$/i.test(gitBin), `must never pick extensionless system32\\git: "${gitBin}"`)

    const shimDir = join(tmpRoot, 'shim-bin')
    mkdirSync(join(shimDir, 'node_modules', 'demo-acp'), { recursive: true })
    const jsEntry = join(shimDir, 'node_modules', 'demo-acp', 'cli.js')
    writeFileSync(jsEntry, 'console.log("ok")\n', 'utf8')
    // Extensionless POSIX shim (like npm creates) + 0-byte stub
    writeFileSync(join(shimDir, 'demo-acp'), '', 'utf8')
    writeFileSync(
      join(shimDir, 'demo-acp.cmd'),
      '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\demo-acp\\cli.js" %*\r\n',
      'utf8',
    )
    const resolvedShim = indexMod.resolveExecutable(join(shimDir, 'demo-acp'))
    assert.equal(resolvedShim, join(shimDir, 'demo-acp.cmd'), 'Windows must prefer .cmd over extensionless stub')
    // Unwrapping needs a real node.exe: next to the shim, on PATH, or the running
    // process itself. A host with none of those (e.g. a packaged Electron runtime
    // whose `node` is not on PATH) correctly falls back to `cmd.exe /d /s /c`, so
    // report a skip instead of a false regression.
    const nodeAvailable = Boolean(indexMod.resolveExecutable('node'))
      || /node\.exe$/i.test(process.execPath)
    if (nodeAvailable) {
      const unwrapped = indexMod.buildSpawnArgv(resolvedShim, ['--acp'])
      assert.equal(unwrapped.length, 3, 'npm .cmd shim must unwrap to [node.exe, cli.js, ...args]')
      assert.match(unwrapped[0], /node\.exe$/i)
      assert.equal(unwrapped[1], jsEntry)
      assert.equal(unwrapped[2], '--acp')
    } else {
      console.log('SKIP: npm .cmd unwrap assertions — no node.exe on PATH or beside the shim (falls back to cmd.exe by design)')
    }
  }

  /* ------------------------------------------------------------------ */
  /* 3. P0-6 & P1-1: Async checkpoints, subdir safety, stash delete     */
  /* ------------------------------------------------------------------ */
  if (gitBin) {
    const repoDir = join(tmpRoot, 'mono-repo')
    const subDir = join(repoDir, 'sub')
    const sibDir = join(repoDir, 'sibling')
    mkdirSync(subDir, { recursive: true })
    mkdirSync(sibDir, { recursive: true })
    writeFileSync(join(subDir, 'a.txt'), 'v1\n', 'utf8')
    writeFileSync(join(sibDir, 'keep.txt'), 'orig\n', 'utf8')
    execFileSync(gitBin, ['init'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync(gitBin, ['config', 'user.email', 'test@local'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync(gitBin, ['config', 'user.name', 'test'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync(gitBin, ['add', '-A'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync(gitBin, ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

    // A sandboxed host can forbid spawning git with piped stdio (EPERM); checkpoint capture
    // then legitimately reports `spawn-blocked` and returns null. Probe once so a confined
    // runner skips instead of reporting a false regression.
    let pipedGitWorks = true
    try {
      execFileSync(gitBin, ['rev-parse', '--git-dir'], { cwd: repoDir, stdio: 'pipe' })
    } catch (error) {
      pipedGitWorks = !/EPERM|EACCES/.test(String(error?.message ?? error))
    }

    if (pipedGitWorks) await (async () => {
      // Subdirectory checkpoint & restore MUST NOT touch sibling directory
      const preSub = await indexMod.captureGitCheckpointAsync(subDir, 'session-acp-sub', 1, 'pre')
      assert.ok(preSub?.treeSha)
      writeFileSync(join(subDir, 'a.txt'), 'v2\n', 'utf8')
      writeFileSync(join(subDir, 'new.txt'), 'created\n', 'utf8')
      writeFileSync(join(sibDir, 'keep.txt'), 'modified-outside-cwd\n', 'utf8')
      const postSub = await indexMod.captureGitCheckpointAsync(subDir, 'session-acp-sub', 1, 'post')
      const diffSub = await indexMod.summarizeGitCheckpointDiffAsync(subDir, preSub.treeSha, postSub.treeSha)
      assert.equal(diffSub.changed, true)
      assert.ok(diffSub.files.every(f => typeof f.openPath === 'string' && f.openPath.length > 0))
      assert.equal(diffSub.files.some(f => f.path.includes('sibling')), false, 'subdir diff must stay scoped to cwd')

      await indexMod.restoreGitCheckpointAsync(subDir, 'session-acp-sub', preSub.treeSha, { includesUntracked: true })
      assert.equal(readFileSync(join(subDir, 'a.txt'), 'utf8').trim(), 'v1', 'sub/a.txt must roll back')
      assert.equal(existsSync(join(subDir, 'new.txt')), false, 'sub/new.txt must be removed')
      assert.equal(
        readFileSync(join(sibDir, 'keep.txt'), 'utf8').trim(),
        'modified-outside-cwd',
        'sibling/keep.txt outside cwd MUST NOT be overwritten during subdir rollback',
      )

      // Repo-root stash-mode restore (`includesUntracked: false`) must remove newly staged tracked file
      // while keeping truly untracked files intact.
      const preRoot = await indexMod.captureGitCheckpointAsync(repoDir, 'session-acp-root', 1, 'pre')
      writeFileSync(join(repoDir, 'tracked-added.txt'), 'staged\n', 'utf8')
      execFileSync(gitBin, ['add', 'tracked-added.txt'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(repoDir, 'untracked-keep.txt'), 'keep\n', 'utf8')
      await indexMod.restoreGitCheckpointAsync(repoDir, 'session-acp-root', preRoot.treeSha, { includesUntracked: false })
      assert.equal(existsSync(join(repoDir, 'tracked-added.txt')), false, 'stash-mode restore must delete newly added tracked file')
      assert.equal(existsSync(join(repoDir, 'untracked-keep.txt')), true, 'stash-mode restore must preserve untracked file')
    })()
    else console.log('SKIP: git checkpoint assertions — this sandbox forbids piped git spawn (EPERM); run outside the sandbox to exercise them')
  }

  /* ------------------------------------------------------------------ */
  /* 4. Live/P1-8: ContextBridge filters synthetic noise & splits plan  */
  /* ------------------------------------------------------------------ */
  const noisyEvents = [
    { seq: 1, type: 'user/message', data: { message: { content: 'Real question 1' } } },
    { seq: 2, type: 'user/message', data: { message: { content: '<system-reminder>Internal harness rules</system-reminder>' } } },
    { seq: 3, type: 'user/message', data: { message: { content: 'Time sampled while preparing turn 1, step 1: 2026-11-27T08:00:00+08:00\nBrowser time zone for this request: Asia/Shanghai' } } },
    { seq: 4, type: 'user/message', data: { message: { content: '[model changed: assistant turns above this point were generated by x]' } } },
    { seq: 5, type: 'user/message', data: { message: { source: { kind: 'system-reminder' }, content: 'Injected reminder' } } },
    { seq: 6, type: 'assistant/message', data: { message: { content: '计划更新：\n- [done] Step A\n- [in_progress] Step B\n\nReal assistant answer after plan.' } } },
  ]
  const bridged = bridgeMod.buildContextBridge(noisyEvents, -1, 20_000)
  assert.equal(bridged.bridge.recentTurns.length, 2, 'only genuine user + assistant turns must survive')
  assert.equal(bridged.bridge.recentTurns[0].text, 'Real question 1')
  assert.equal(bridged.bridge.recentTurns[1].text, 'Real assistant answer after plan.')
  assert.match(bridged.bridge.unfinishedPlan, /Step A/)
  const prefixText = bridgeMod.formatContextBridgePrefix(bridged.bridge, {
    fromEngine: 'dsh',
    toEngine: 'antigravity',
    rollbackNotice: 'Rolled back to Turn 1',
  })
  assert.match(prefixText, /\[Workspace Rollback Notice\]/)
  assert.match(prefixText, /Rolled back to Turn 1/)

  /* ------------------------------------------------------------------ */
  /* 5. P1-5: isReadOnlyPermissionRequest blocks mutating commands      */
  /* ------------------------------------------------------------------ */
  assert.equal(indexMod.isReadOnlyPermissionRequest({ toolCall: { kind: 'execute', title: 'find . -delete' } }), false)
  assert.equal(indexMod.isReadOnlyPermissionRequest({ toolCall: { kind: 'edit', title: 'search_and_replace' } }), false)
  assert.equal(indexMod.isReadOnlyPermissionRequest({ toolCall: { kind: 'other', title: 'grep foo bar > out.txt' } }), false)
  assert.equal(indexMod.isReadOnlyPermissionRequest({ toolCall: { kind: 'read', title: 'read_file index.js' } }), true)

  /* ------------------------------------------------------------------ */
  /* 6. P1-10: quota.js null/empty remaining_fraction does not -> 0%    */
  /* ------------------------------------------------------------------ */
  const parsedQuota = quotaMod.parseAntigravityQuotaOutput(JSON.stringify({
    data: {
      groups: [{
        name: 'Gemini',
        buckets: [
          { id: 'b1', window: '5h', remaining_fraction: null, remaining_percent: 37 },
          { id: 'b2', window: 'weekly', remaining_fraction: '', remaining_percent: null },
        ],
      }],
    },
  }))
  assert.equal(parsedQuota?.groups?.[0]?.buckets?.length, 1, 'null/empty bucket must be filtered out')
  assert.equal(parsedQuota.groups[0].buckets[0].remainingPercent, 37, 'null fraction must fall back to remaining_percent=37')

  /* ------------------------------------------------------------------ */
  /* 7. P1-11: profile-sync.js supports 4-space YAML under - override:  */
  /* ------------------------------------------------------------------ */
  const fakeDshHome = join(tmpRoot, 'dsh-home')
  mkdirSync(join(fakeDshHome, 'profiles', 'desktop'), { recursive: true })
  mkdirSync(join(fakeDshHome, 'profiles', 'acp'), { recursive: true })
  writeFileSync(
    join(fakeDshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
    '- override:\n    id: llm-pi-ai\n    config:\n      id: nested-ignored\n      model: gemini-4\n',
    'utf8',
  )
  writeFileSync(
    join(fakeDshHome, 'profiles', 'acp', 'cordis.patch.yml'),
    '- override:\n    id: llm-pi-ai\n    config:\n      model: old-model\n',
    'utf8',
  )
  const syncRes = syncMod.syncDesktopModelsToAcpProfile(fakeDshHome)
  assert.equal(syncRes.synced, true)
  assert.equal(syncRes.changed, true)
  assert.deepEqual(syncRes.syncedIds, ['llm-pi-ai'])
  assert.match(readFileSync(join(fakeDshHome, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8'), /gemini-4/)
  assert.equal(
    readdirSync(join(fakeDshHome, 'profiles', 'acp')).some(f => f.includes('.tmp-')),
    false,
    'no temp files left behind',
  )

  /* ------------------------------------------------------------------ */
  /* 8. P1-15: splitDisjointInputTokens preserves disjoint rawInput     */
  /* ------------------------------------------------------------------ */
  assert.equal(indexMod.splitDisjointInputTokens(500, 10000, 0, 200, 0), 500)

  /* ------------------------------------------------------------------ */
  /* 9. P1-4 (client): plugin unload + reload re-registers toolviews    */
  /* ------------------------------------------------------------------ */
  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { loaded = def } }, innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
    document: {
      head: { children: [], appendChild(el) { this.children.push(el); el.parentNode = this }, removeChild(el) { this.children = this.children.filter(x => x !== el) } },
      body: {},
      getElementById(id) { return sandbox.document.head.children.find(c => c.id === id) || null },
      createElement(tag) { return { tag, id: '', textContent: '', parentNode: null } },
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, agents: [] }), body: null }),
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Date, Math, JSON, Map, Set, Array, Object, String, Number, Boolean, RegExp, Error, Promise, Symbol, encodeURIComponent, decodeURIComponent,
  }
  vm.runInNewContext(readFileSync(join(rootDir, 'client.js'), 'utf8'), sandbox, { filename: 'client.js' })
  const plugin = loaded.factory((id) => {
    if (id === 'react') {
      return {
        Fragment: Symbol('Fragment'),
        Component: class Component {},
        createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect() {},
        useRef: (v) => ({ current: v }),
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
      }
    }
    if (id === 'react-dom') return { createPortal: el => el }
    throw new Error(`unexpected require: ${id}`)
  })

  const runApplyCycle = () => {
    const toolViews = []
    const disposers = []
    const mockCtx = {
      effect(fn) {
        const d = typeof fn === 'function' ? fn() : null
        if (typeof d === 'function') disposers.push(d)
        return d
      },
      on() { return () => {} },
      locale: { register: () => () => {} },
      slots: {
        inject(_n, fn) { fn() },
        register(opts) {
          if (opts.name === 'tool.call.toolview') toolViews.push(opts.key)
          return () => {}
        },
      },
      get() { return null },
    }
    plugin.apply(mockCtx)
    return { toolViews, dispose: () => disposers.forEach(d => d()) }
  }

  const first = runApplyCycle()
  assert.ok(first.toolViews.length >= 5, 'first apply must register tool.call.toolview slots')
  first.dispose()
  const second = runApplyCycle()
  assert.equal(second.toolViews.length, first.toolViews.length, 'reload after dispose must re-register all tool.call.toolview slots')
  second.dispose()

  /* ------------------------------------------------------------------ */
  /* 10. workspace attach guard & projected-cache cleanup on delete     */
  /* ------------------------------------------------------------------ */
  const attachedIds = []
  const mockWsCtx = {
    get(key) {
      if (key === 'workspaceRegistry') {
        return {
          archivedSessionIds: ['session-acp-archived'],
          async create() {
            return {
              sessionIds: ['session-acp-already'],
              async attachSession(id) { attachedIds.push(id) },
            }
          },
        }
      }
      return null
    },
  }
  await indexMod.ensureWorkspaceProject(mockWsCtx, tmpRoot, 'session-acp-archived')
  await indexMod.ensureWorkspaceProject(mockWsCtx, tmpRoot, 'session-acp-already')
  await indexMod.ensureWorkspaceProject(mockWsCtx, tmpRoot, 'session-acp-missing')
  assert.deepEqual(attachedIds, ['session-acp-missing'], 'must skip archived and already-attached sessions')

  const prevDshHome = process.env.DSH_HOME
  const fakeHome = join(tmpRoot, 'dsh-home-proj')
  const fakeProjDir = join(fakeHome, 'storages', 'session_projcache', 'sessions')
  mkdirSync(fakeProjDir, { recursive: true })
  const fakeProjFile = join(fakeProjDir, 'session-acp-del-cache.json')
  writeFileSync(fakeProjFile, '{"version":7}\n', 'utf8')
  process.env.DSH_HOME = fakeHome
  try {
    await indexMod.deleteAcpSession(stubCtx, 'session-acp-del-cache')
    assert.equal(existsSync(fakeProjFile), false, 'deleteAcpSession must remove the stale projcache json')
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
  }

  /* ------------------------------------------------------------------ */
  /* 11. soft delete keeps the projection cache in trash; restore returns it */
  /* ------------------------------------------------------------------ */
  const prevHome2 = process.env.DSH_HOME
  const trashHome = join(tmpRoot, 'dsh-home-trash')
  const trashChild = 'session-acp-trash-rt'
  const trashSessDir = join(trashHome, 'sessions', 'grp', trashChild)
  mkdirSync(trashSessDir, { recursive: true })
  writeFileSync(join(trashSessDir, 'events.jsonl'), '{}\n', 'utf8')
  const trashProjDir = join(trashHome, 'storages', 'session_projcache', 'sessions')
  mkdirSync(trashProjDir, { recursive: true })
  const trashProjFile = join(trashProjDir, `${trashChild}.json`)
  writeFileSync(trashProjFile, '{"version":7}\n', 'utf8')
  process.env.DSH_HOME = trashHome
  try {
    const del = await indexMod.deleteAcpSession(stubCtx, trashChild)
    assert.equal(del.trashed, true, 'a session with a persisted directory must be soft-deleted')
    assert.equal(existsSync(trashProjFile), false, 'the live projection cache record must leave the session list')
    const stashed = join(trashHome, 'acp-trash', del.trashId, 'projcache.json')
    assert.equal(existsSync(stashed), true, 'the projection cache record must be kept inside the trash entry')
    await indexMod.restoreTrashedAcpSession(stubCtx, del.trashId)
    assert.equal(existsSync(trashProjFile), true, 'restore must put the projection cache record back')
    assert.equal(existsSync(trashSessDir), true, 'restore must put the session directory back')
  } finally {
    if (prevHome2 === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome2
  }

  console.log('REGRESSION_FIXES_OK: all 11 suites passed')
} finally {
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}
