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
const cpMod = await import(pathToFileURL(join(rootDir, 'lib/checkpoints.js')).href)
const notifierMod = await import(pathToFileURL(join(rootDir, 'lib/notifier.js')).href)
const worktreeMod = await import(pathToFileURL(join(rootDir, 'lib/worktree.js')).href)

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

  /* ------------------------------------------------------------------ */
  /* 12. Umbrella workspace (no root .git) auto-discovers child repos   */
  /* ------------------------------------------------------------------ */
  const gitBinReal = indexMod.resolveGitBinary(tmpRoot)
  const canSpawnGitReal = (() => {
    if (!gitBinReal) return false
    try {
      cpMod.runGitSync(gitBinReal, ['--version'], tmpRoot)
      return true
    } catch {
      return false
    }
  })()
  if (canSpawnGitReal) {
    const umbrellaDir = join(tmpRoot, 'umbrella-ws')
    const repoA = join(umbrellaDir, 'repoA')
    const repoB = join(umbrellaDir, 'repoB')
    const plainDir = join(umbrellaDir, 'notes')
    const hiddenGit = join(umbrellaDir, '.hidden-repo')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })
    mkdirSync(plainDir, { recursive: true })
    mkdirSync(join(hiddenGit, '.git'), { recursive: true })

    const initChildRepo = (dir, file, content) => {
      cpMod.runGitSync(gitBinReal, ['init', '-q'], dir)
      cpMod.runGitSync(gitBinReal, ['config', 'user.email', 'test@local'], dir)
      cpMod.runGitSync(gitBinReal, ['config', 'user.name', 'test'], dir)
      writeFileSync(join(dir, file), content, 'utf8')
      cpMod.runGitSync(gitBinReal, ['add', '-A'], dir)
      cpMod.runGitSync(gitBinReal, ['commit', '-q', '-m', 'init'], dir)
    }
    initChildRepo(repoA, 'a.txt', 'alpha-v1\n')
    initChildRepo(repoB, 'b.txt', 'beta-v1\n')

    const discovered = cpMod.discoverChildGitRepos(umbrellaDir)
    assert.deepEqual(discovered.map(r => r.name), ['repoA', 'repoB'], 'must discover direct child git repos and skip hidden/non-git dirs')

    const diags = []
    const cpSvc = cpMod.createCheckpointService(
      () => gitBinReal,
      entry => diags.push(entry),
    )

    // Empty non-repo umbrella still reports not-a-repo and returns null
    const emptyUmbrella = join(tmpRoot, 'empty-umbrella')
    mkdirSync(join(emptyUmbrella, 'plain'), { recursive: true })
    assert.equal(await cpSvc.captureGitCheckpointAsync(emptyUmbrella, 'session-acp-empty', 1, 'pre'), null)
    assert.equal(diags[diags.length - 1]?.reason, 'not-a-repo')

    // Multi-repo pre -> edit only repoA -> post -> diff -> restore
    const pre = await cpSvc.captureGitCheckpointAsync(umbrellaDir, 'session-acp-multi', 1, 'pre')
    assert.equal(pre?.snapshotMode, 'multi-repo')
    assert.equal(pre?.subRepos?.length, 2)
    assert.match(pre?.treeSha || '', /^[0-9a-f]{40}$/)

    writeFileSync(join(repoA, 'a.txt'), 'alpha-v2\n', 'utf8')
    writeFileSync(join(repoA, 'added.txt'), 'brand new\n', 'utf8')

    const post = await cpSvc.captureGitCheckpointAsync(umbrellaDir, 'session-acp-multi', 1, 'post')
    assert.equal(post?.snapshotMode, 'multi-repo')
    assert.notEqual(pre.treeSha, post.treeSha)

    const diff = await cpSvc.summarizeGitCheckpointDiffAsync(umbrellaDir, pre.treeSha, post.treeSha, {
      preCheckpoint: pre,
      postCheckpoint: post,
    })
    assert.equal(diff.changed, true)
    assert.ok(diff.stat.includes('[repoA]'), `expected [repoA] in stat, got: ${diff.stat}`)
    assert.equal(diff.stat.includes('[repoB]'), false, 'untouched repoB must not appear in diff stat')
    assert.ok(diff.files.some(f => f.path === 'repoA/a.txt' && f.openPath === 'repoA/a.txt'))
    assert.ok(diff.files.some(f => f.path === 'repoA/added.txt' && f.openPath === 'repoA/added.txt'))

    const restored = await cpSvc.restoreGitCheckpointAsync(umbrellaDir, 'session-acp-multi', pre.treeSha, {
      includesUntracked: true,
      snapshot: pre,
    })
    assert.deepEqual(restored.restoredRepos, ['repoA'], 'only modified child repo must be restored')
    assert.equal(readFileSync(join(repoA, 'a.txt'), 'utf8').trim(), 'alpha-v1')
    assert.equal(existsSync(join(repoA, 'added.txt')), false, 'untracked file added during turn must be removed on restore')
    assert.equal(readFileSync(join(repoB, 'b.txt'), 'utf8').trim(), 'beta-v1')
    const repoBRefs = cpMod.runGitSync(gitBinReal, ['for-each-ref', '--format=%(refname)', 'refs/dsh-acp-hub'], repoB)
    assert.equal(repoBRefs.includes('before-restore'), false, 'untouched sibling repo must not get a before-restore ref')

    // Containment guard: reject sub-repo path escaping umbrella workspace
    await assert.rejects(
      () => cpSvc.restoreGitCheckpointAsync(umbrellaDir, 'session-acp-multi', pre.treeSha, {
        snapshot: {
          ...pre,
          subRepos: [{ name: 'escape', cwd: tmpRoot, treeSha: pre.subRepos[0].treeSha }],
        },
      }),
      /越界/,
      'restore must refuse subRepos escaping workspace cwd',
    )

    /* ------------------------------------------------------------------ */
    /* 13. Features 1-5: file-diff, notifier, fork, quota-policy, sub-wt  */
    /* ------------------------------------------------------------------ */
    // F1: multi-repo line-level diff + Chinese filename + traversal rejection
    writeFileSync(join(repoA, '深调_V5.py'), 'def run():\n    return 1\n', 'utf8')
    const postCn = await cpSvc.captureGitCheckpointAsync(umbrellaDir, 'session-acp-multi', 2, 'post')
    const cnDiff = await cpSvc.getGitCheckpointFileDiffAsync(umbrellaDir, pre.treeSha, postCn.treeSha, 'repoA/深调_V5.py', {
      preCheckpoint: pre,
      postCheckpoint: postCn,
    })
    assert.equal(cnDiff.ok, true, `Chinese filename diff must succeed: ${cnDiff.error}`)
    assert.equal(cnDiff.additions, 2)
    assert.ok(cnDiff.lines.some(l => l.type === 'add' && l.text.includes('return 1')))
    // Clean up extra Chinese file so earlier assertions stay consistent
    rmSync(join(repoA, '深调_V5.py'), { force: true })

    // #12: file list cap at 25 must expose totalFilesCount + filesTruncated instead of silent drop
    for (let idx = 0; idx < 30; idx += 1) {
      writeFileSync(join(repoA, `bulk_${String(idx).padStart(2, '0')}.txt`), `v${idx}\n`, 'utf8')
    }
    const postBulk = await cpSvc.captureGitCheckpointAsync(umbrellaDir, 'session-acp-multi', 3, 'post')
    const bulkDiff = await cpSvc.summarizeGitCheckpointDiffAsync(umbrellaDir, pre.treeSha, postBulk.treeSha, {
      preCheckpoint: pre,
      postCheckpoint: postBulk,
    })
    assert.equal(bulkDiff.files.length, 25, 'checkpoint diff file list must cap at 25')
    assert.equal(bulkDiff.totalFilesCount, 30, 'totalFilesCount must report true changed file count')
    assert.equal(bulkDiff.filesTruncated, true, 'filesTruncated must flag when files > 25')
    for (let idx = 0; idx < 30; idx += 1) {
      rmSync(join(repoA, `bulk_${String(idx).padStart(2, '0')}.txt`), { force: true })
    }

    const fileDiff = await cpSvc.getGitCheckpointFileDiffAsync(umbrellaDir, pre.treeSha, post.treeSha, 'repoA/a.txt', {
      preCheckpoint: pre,
      postCheckpoint: post,
    })
    assert.equal(fileDiff.ok, true)
    assert.equal(fileDiff.additions, 1)
    assert.equal(fileDiff.deletions, 1)
    assert.ok(fileDiff.lines.some(l => l.type === 'add' && l.newLine === 1 && l.text === 'alpha-v2'))
    const badPathDiff = await cpSvc.getGitCheckpointFileDiffAsync(umbrellaDir, pre.treeSha, post.treeSha, 'repoA/../../outside.txt', {
      preCheckpoint: pre,
      postCheckpoint: post,
    })
    assert.equal(badPathDiff.ok, false, 'file-diff must reject traversal paths')

    // F5: multi-repo umbrella worktree with targetRepo
    const wtHome = join(tmpRoot, 'wt-home-f5')
    const wtSvc = worktreeMod.createWorktreeService(() => gitBinReal, () => wtHome)
    assert.throws(
      () => wtSvc.createChildWorktree(umbrellaDir, 'session-acp-wt-fail'),
      /可用子仓：repoA, repoB/,
      'umbrella worktree without targetRepo must list available child repos',
    )
    const childWt = wtSvc.createChildWorktree(umbrellaDir, 'session-acp-wt-ok', { targetRepo: 'repoA' })
    assert.equal(existsSync(join(childWt.path, 'a.txt')), true)
    wtSvc.removeChildWorktree(childWt)
    assert.equal(existsSync(childWt.worktreeRoot), false)
  }

  // F2: Notifier formatting, errcode check, ntfy RFC2047, cooldown order, bool parsing, SSRF guard
  const normBools = notifierMod.normalizeNotificationSettings({
    enabled: 'false',
    desktopToast: 'false',
    onQuota: '0',
    onPermission: 'true',
  })
  assert.equal(normBools.enabled, false, '"false" string must normalize to boolean false')
  assert.equal(normBools.desktopToast, false)
  assert.equal(normBools.onQuota, false)
  assert.equal(normBools.onPermission, true)
  assert.equal(notifierMod.validateHttpUrl('http://169.254.169.254/latest/meta-data').valid, false)
  assert.equal(notifierMod.validateHttpUrl('https://user:pass@example.com/hook').valid, false)

  const ntfyReq = notifierMod.formatWebhookRequest('ntfy', 'https://ntfy.sh/test-topic', { kind: 'permission', title: '审批测试' })
  assert.ok(ntfyReq.url && ntfyReq.url.includes('title='), 'ntfy must pass UTF-8 title via query param instead of RFC 2047 header')
  assert.equal(ntfyReq.headers['X-Title'], undefined)
  assert.ok(new URL(ntfyReq.url).searchParams.get('title').includes('待权限审批'))

  // Generic webhook returning HTTP 200 + {"code":200,"message":"ok"} must succeed and drain response body!
  let genericBodyDrained = false
  const genericOkNotifier = notifierMod.createNotifierService({
    getSettings: () => ({ enabled: true, webhookUrl: 'https://hooks.example.com/notify', webhookFormat: 'generic', desktopToast: false }),
    fetchImpl: async (_url, init) => {
      assert.equal(init.redirect, 'manual', 'webhook fetch must block redirects')
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => { genericBodyDrained = true; return new ArrayBuffer(0) },
        text: async () => JSON.stringify({ code: 200, message: 'ok' }),
      }
    },
  })
  const genericRes = await genericOkNotifier.notifyEvent({ kind: 'test', title: 'ping' })
  assert.equal(genericRes.sent, true, 'generic webhook {"code":200} must be treated as success')
  assert.equal(genericBodyDrained, true, 'generic webhook response body must be drained to avoid socket leak')

  // Legacy http:// -> https:// 301/308 upgrade on exact same host must follow 1 hop and succeed
  const seenUpgradeUrls = []
  let redirectBodyDrained = false
  const httpUpgradeNotifier = notifierMod.createNotifierService({
    getSettings: () => ({ enabled: true, webhookUrl: 'http://hooks.example.com/notify', webhookFormat: 'generic', desktopToast: false }),
    fetchImpl: async (url) => {
      seenUpgradeUrls.push(url)
      if (url.startsWith('http://')) {
        return {
          ok: false,
          status: 301,
          headers: new Headers({ location: 'https://hooks.example.com/notify' }),
          arrayBuffer: async () => { redirectBodyDrained = true; return new ArrayBuffer(0) },
        }
      }
      return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) }
    },
  })
  const upgradeRes = await httpUpgradeNotifier.notifyEvent({ kind: 'test', title: 'ping' })
  assert.equal(upgradeRes.sent, true, 'same-host 301 http->https upgrade must succeed')
  assert.deepEqual(seenUpgradeUrls, ['http://hooks.example.com/notify', 'https://hooks.example.com/notify'])
  assert.equal(redirectBodyDrained, true)

  // Cross-host 301 redirect and HTTP 302 metadata redirect must BOTH be rejected
  const crossHostNotifier = notifierMod.createNotifierService({
    getSettings: () => ({ enabled: true, webhookUrl: 'http://hooks.example.com/notify', webhookFormat: 'generic', desktopToast: false }),
    fetchImpl: async () => ({
      ok: false,
      status: 301,
      headers: new Headers({ location: 'https://evil.other.com/steal' }),
      text: async () => '',
    }),
  })
  const crossRes = await crossHostNotifier.notifyEvent({ kind: 'test', title: 'ping' })
  assert.equal(crossRes.sent, false, 'cross-host 301 must be blocked')
  assert.ok(crossRes.error.includes('redirect'))

  const redirectNotifier = notifierMod.createNotifierService({
    getSettings: () => ({ enabled: true, webhookUrl: 'https://hooks.example.com/redir', desktopToast: false }),
    fetchImpl: async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'http://169.254.169.254/latest/meta-data' }),
      text: async () => '',
    }),
  })
  const redirRes = await redirectNotifier.notifyEvent({ kind: 'test', title: 'ping' })
  assert.equal(redirRes.sent, false)
  assert.ok(redirRes.error.includes('redirect'))

  // Feishu HTTP 200 + {"code":19002} must report code=19002 (not errcode=)
  const feishuErrNotifier = notifierMod.createNotifierService({
    getSettings: () => ({ enabled: true, webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/x', desktopToast: false }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 19002, msg: 'invalid token' }) }),
  })
  const feishuErrRes = await feishuErrNotifier.notifyEvent({ kind: 'test', title: 'ping' })
  assert.equal(feishuErrRes.sent, false)
  assert.ok(feishuErrRes.error.startsWith('code=19002:'))

  // Cooldown must NOT be burned when no channel is configured yet
  let dynCfg = { enabled: true, webhookUrl: '', desktopToast: false, cooldownSec: 60 }
  const dynDelivered = []
  const dynNotifier = notifierMod.createNotifierService({
    getSettings: () => dynCfg,
    fetchImpl: async () => { dynDelivered.push(1); return { ok: true, status: 200, text: async () => '{"code":0}' } },
  })
  const noChan = await dynNotifier.notifyEvent({ kind: 'permission', childId: 'cd1', title: 't' })
  assert.equal(noChan.skippedReason, 'no-channel-configured')
  dynCfg = { enabled: true, webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', desktopToast: false, cooldownSec: 60 }
  const afterCfg = await dynNotifier.notifyEvent({ kind: 'permission', childId: 'cd1', title: 't' })
  assert.equal(afterCfg.sent, true, 'configuring channel right after no-channel-configured must not be swallowed by cooldown')

  // HTTP 200 with DingTalk / Feishu JSON errcode != 0 must report webhookOk=false, sent=false
  const errCodeNotifier = notifierMod.createNotifierService({
    getSettings: () => ({ enabled: true, webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=x', desktopToast: false }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ errcode: 310000, errmsg: 'keywords not in content' }) }),
  })
  const rejectedRes = await errCodeNotifier.notifyEvent({ kind: 'test', title: 'ping' })
  assert.equal(rejectedRes.sent, false, 'HTTP 200 + errcode=310000 must NOT be reported as sent')
  assert.ok(rejectedRes.error.includes('310000'))

  const delivered = []
  let notifCfg = {
    enabled: true,
    webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/mock-token',
    webhookFormat: 'auto',
    webBaseUrl: 'http://100.64.0.10:8765',
    desktopToast: false,
    onPermission: true,
    onDone: true,
    onError: true,
    onQuota: true,
    minDoneDurationSec: 30,
    cooldownSec: 60,
  }
  const testNotifier = notifierMod.createNotifierService({
    getSettings: () => notifCfg,
    fetchImpl: async (url, init) => {
      delivered.push({ url, headers: init.headers, body: init.body })
      return { ok: true, status: 200, text: async () => '{"code":0}' }
    },
  })
  const skipShort = await testNotifier.notifyEvent({ kind: 'done', childId: 'c1', durationMs: 5000, title: 'short' })
  assert.equal(skipShort.skippedReason, 'below-min-duration')
  const permSent = await testNotifier.notifyEvent({ kind: 'permission', childId: 'c1', title: '测试审批', agentId: 'antigravity', turn: 3, detail: 'bash rm' })
  assert.equal(permSent.sent, true)
  assert.equal(delivered.length, 1)
  const feishuBody = JSON.parse(delivered[0].body)
  assert.equal(feishuBody.msg_type, 'text')
  assert.ok(feishuBody.content.text.includes('100.64.0.10:8765'))
  const skipCooldown = await testNotifier.notifyEvent({ kind: 'permission', childId: 'c1', title: '重复', detail: 'bash' })
  assert.equal(skipCooldown.skippedReason, 'cooldown')

  // F1-audit: parseUnifiedDiff preserves `--- ` SQL comment deletions and counts full totals past maxLines
  const sqlDiff = [
    'diff --git a/q.sql b/q.sql',
    '--- a/q.sql',
    '+++ b/q.sql',
    '@@ -1,3 +1,3 @@',
    ' SELECT 1;',
    '--- old sql comment',
    '+++new_counter',
    ' SELECT 2;',
  ].join('\n')
  const parsedSql = cpMod.parseUnifiedDiff(sqlDiff, 100)
  assert.equal(parsedSql.deletions, 1, 'deleted "-- old sql comment" (raw "--- ") must NOT be misparsed as file header')
  assert.equal(parsedSql.additions, 1, 'added "++new_counter" (raw "+++") must NOT be misparsed as file header')
  assert.ok(parsedSql.lines.some(l => l.type === 'del' && l.text === '-- old sql comment'))
  const bigDiff = ['@@ -1,1 +1,10 @@', ' keep', ...Array.from({ length: 9 }, (_, i) => `+line ${i}`)].join('\n')
  const parsedBig = cpMod.parseUnifiedDiff(bigDiff, 4)
  assert.equal(parsedBig.truncated, true)
  assert.equal(parsedBig.lines.length, 4)
  assert.equal(parsedBig.displayedCodeLines, 3, 'displayedCodeLines must exclude the hunk header')
  assert.equal(parsedBig.totalCodeLines, 10)
  assert.equal(parsedBig.additions, 9, 'additions count must reflect full diff even when lines array is truncated')

  // F4: Quota classifier precision (ms unit, combined usage+token errors, bare 429, false-positive exclusions)
  const q429 = quotaMod.classifyQuotaExhaustedError('HTTP 429 Too Many Requests: try again in 3 minutes 15 seconds')
  assert.equal(q429.isQuotaError, true)
  assert.equal(q429.retryAfterMs, 195000)
  assert.equal(quotaMod.classifyQuotaExhaustedError('429').isQuotaError, true, 'bare 429 must be recognized')
  assert.equal(quotaMod.classifyQuotaExhaustedError('Error: 429').isQuotaError, true, 'bare "Error: 429" must be recognized')
  const qCombined1 = quotaMod.classifyQuotaExhaustedError('context token limit reached; usage limit exhausted for this month')
  assert.equal(qCombined1.isQuotaError, true, 'real usage limit alongside context token limit must NOT be swallowed')
  const qCombined2 = quotaMod.classifyQuotaExhaustedError('output token limit hit. Your usage limit has been reached, retry after 10 minutes')
  assert.equal(qCombined2.isQuotaError, true)
  assert.equal(qCombined2.retryAfterMs, 600000)
  const qMs = quotaMod.classifyQuotaExhaustedError('Rate limit exceeded, retry after 500 ms')
  assert.equal(qMs.isQuotaError, true)
  assert.equal(qMs.retryAfterMs, 500, '500 ms must NOT be parsed as 500 minutes')
  const qZhMin = quotaMod.classifyQuotaExhaustedError('额度已用尽，请在 5 分钟后重试')
  assert.equal(qZhMin.isQuotaError, true)
  assert.equal(qZhMin.retryAfterMs, 300000, 'Chinese "5 分钟后重试" must parse to 300000ms')
  const qZhSec = quotaMod.classifyQuotaExhaustedError('触发限流，30 秒后重试')
  assert.equal(qZhSec.isQuotaError, true)
  assert.equal(qZhSec.retryAfterMs, 30000)
  const qCredit = quotaMod.classifyQuotaExhaustedError('Your credit balance is too low to access the Anthropic API.')
  assert.equal(qCredit.isQuotaError, true)
  assert.equal(quotaMod.classifyQuotaExhaustedError('tool failed at line 429').isQuotaError, false, 'line 429 must NOT trigger quota error')
  assert.equal(quotaMod.classifyQuotaExhaustedError('Error: 429 lines changed').isQuotaError, false)
  assert.equal(quotaMod.classifyQuotaExhaustedError('output token limit reached (max 8192)').isQuotaError, false, 'max output token limit must NOT trigger quota retry')
  assert.equal(quotaMod.classifyQuotaExhaustedError('SyntaxError: unexpected token').isQuotaError, false)
  assert.equal(indexMod.deriveHerdrSessionStatus('s1', null, { unseenError: true, lastStopReason: 'error' }, false, true), 'retrying')

  const prevOpsHome = process.env.DSH_HOME
  const opsHome = join(tmpRoot, 'dsh-home-ops')
  process.env.DSH_HOME = opsHome
  try {
    indexMod.writeHubOpsSettings({
      quotaPolicy: { mode: 'fallback-agent', fallbackAgentId: 'claude', maxWaitMinutes: 10, maxRetries: 2 },
    })
    const loadedOps = indexMod.readHubOpsSettings()
    assert.equal(loadedOps.quotaPolicy.mode, 'fallback-agent')
    assert.equal(loadedOps.quotaPolicy.fallbackAgentId, 'claude')
    assert.equal(loadedOps.quotaPolicy.maxRetries, 2)

    // F3: formatCarryoverForkPrefix + forkAcpSession records forkedFromSessionId
    const forkBridge = bridgeMod.buildContextBridge([
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '优化深调反弹V5恐慌臂' }] } },
      { seq: 2, type: 'tool/call', data: { name: 'edit_file', arguments: JSON.stringify({ path: 'quant-system/深调反弹_V5.py' }) } },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已验证 P3_PN_HALF05 过检' }] } } },
    ])
    const forkPrefix = bridgeMod.formatCarryoverForkPrefix(forkBridge, {
      fromSessionId: 'session-acp-src-1',
      fromTitle: '深调V5优化',
      fromAgent: 'antigravity',
      toAgent: 'claude',
      diffStat: '[quant-system] 1 file changed',
    })
    assert.ok(forkPrefix.includes('ACP_HUB_CONTEXT_BRIDGE_BEGIN'))
    assert.ok(forkPrefix.includes('quant-system/深调反弹_V5.py'))
    assert.ok(forkPrefix.includes('P3_PN_HALF05'))

    // F6-audit: Windows toast UTF-16LE Base64 preserves Chinese without mojibake
    const encToast = notifierMod.buildWindowsToastEncodedCommand('⚠️ ACP 待审批', '深调反弹V5需要确认')
    const decToast = Buffer.from(encToast, 'base64').toString('utf16le')
    assert.ok(decToast.includes('待审批') && decToast.includes('深调反弹V5') && decToast.includes('3500'))

    // F3-audit: forkAcpSession records forkedFromSessionId on success AND rolls back turn-0 zombie on failure
    const memSessions = new Map()
    const forkStubCtx = {
      logger: { warn() {}, info() {}, error() {} },
      get() { return null },
      sessions: {
        get(id) { return memSessions.get(id) },
        prepare(id, opts) {
          const s = { id, header: { id, ...(opts?.meta || {}) }, events: [], append(t, p) { s.events.push({ type: t, data: p }); return { seq: s.events.length } }, snapshotEvents() { return s.events } }
          memSessions.set(id, s)
          return s
        },
        enter() {},
        announce() {},
        async flush() {},
      },
    }
    const fakeAgentsMap = new Map([['demo', { id: 'demo', name: 'Demo', command: process.execPath, enabled: true, cwd: tmpRoot }]])
    let capturedForkOpts = null
    const forkOk = await indexMod.forkAcpSession(forkStubCtx, fakeAgentsMap, {
      sourceChildId: 'session-acp-src-1',
      agentId: 'demo',
      isolation: 'worktree',
      targetRepo: 'repoA',
      runAcpFn: async (_p, _c, _s, _t, _a, _tn, opts) => {
        capturedForkOpts = opts
        return { childId: opts.resumeChildId, round: 1 }
      },
    })
    assert.equal(forkOk.forkedFromSessionId, 'session-acp-src-1')
    assert.equal(capturedForkOpts?.isolation, 'worktree')
    assert.equal(capturedForkOpts?.targetRepo, 'repoA')
    const ledgerAfterOk = JSON.parse(readFileSync(join(opsHome, 'acp-hub-sessions.json'), 'utf8'))
    assert.equal(ledgerAfterOk.sessions?.[forkOk.childId]?.forkedFromSessionId, 'session-acp-src-1')

    let failedChildId = ''
    await assert.rejects(
      () => indexMod.forkAcpSession(forkStubCtx, fakeAgentsMap, {
        sourceChildId: 'session-acp-src-1',
        agentId: 'demo',
        isolation: 'worktree',
        targetRepo: 'bad-repo',
        runAcpFn: async (_p, _c, _s, _t, _a, _tn, opts) => {
          failedChildId = opts.resumeChildId
          throw new Error('simulated worktree failure')
        },
      }),
      /simulated worktree failure/,
    )
    assert.ok(failedChildId.startsWith('session-acp-'))
    const ledgerAfterFail = JSON.parse(readFileSync(join(opsHome, 'acp-hub-sessions.json'), 'utf8'))
    assert.equal(ledgerAfterFail.sessions?.[failedChildId], undefined, 'failed fork must roll back turn-0 zombie ledger entry')
    // F3-audit: fork from a session running inside an ephemeral worktree must resolve cwd back to ownerRepo
    const wtSourceOwner = join(tmpRoot, 'owner-repo-src')
    const wtSourcePath = join(opsHome, 'acp-worktrees', 'ephemeral-src-wt')
    mkdirSync(wtSourceOwner, { recursive: true })
    mkdirSync(wtSourcePath, { recursive: true })
    const curLedgerObj = JSON.parse(readFileSync(join(opsHome, 'acp-hub-sessions.json'), 'utf8'))
    curLedgerObj.sessions['session-acp-wt-src'] = {
      agentId: 'demo',
      cwd: wtSourcePath,
      worktree: { ownerRepo: wtSourceOwner, path: wtSourcePath, worktreeRoot: wtSourcePath },
      turn: 3,
      updatedAt: Date.now(),
    }
    writeFileSync(join(opsHome, 'acp-hub-sessions.json'), JSON.stringify(curLedgerObj), 'utf8')
    const forkFromWt = await indexMod.forkAcpSession(forkStubCtx, fakeAgentsMap, {
      sourceChildId: 'session-acp-wt-src',
      agentId: 'demo',
      runAcpFn: async (_p, _c, _s, _t, _a, _tn, opts) => ({ childId: opts.resumeChildId, round: 1 }),
    })
    assert.equal(forkFromWt.cwd, wtSourceOwner, 'fork from worktree session must resolve cwd back to ownerRepo')

    // #11: fork when relSubdir does NOT exist in ownerRepo must fall back to existing ownerRepo (not nonexistent dir)
    const curLedgerObj2 = JSON.parse(readFileSync(join(opsHome, 'acp-hub-sessions.json'), 'utf8'))
    curLedgerObj2.sessions['session-acp-wt-missing-sub'] = {
      agentId: 'demo',
      cwd: join(wtSourcePath, 'only-in-worktree'),
      worktree: { ownerRepo: wtSourceOwner, relSubdir: 'only-in-worktree', path: wtSourcePath, worktreeRoot: wtSourcePath },
      turn: 2,
      updatedAt: Date.now(),
    }
    writeFileSync(join(opsHome, 'acp-hub-sessions.json'), JSON.stringify(curLedgerObj2), 'utf8')
    const forkMissingSub = await indexMod.forkAcpSession(forkStubCtx, fakeAgentsMap, {
      sourceChildId: 'session-acp-wt-missing-sub',
      agentId: 'demo',
      runAcpFn: async (_p, _c, _s, _t, _a, _tn, opts) => ({ childId: opts.resumeChildId, round: 1 }),
    })
    assert.equal(forkMissingSub.cwd, wtSourceOwner, 'fork must fall back to ownerRepo when relSubdir is missing on disk')

    // #14: deriveHerdrSessionStatus is pure and reflects explicit retrying flag
    assert.equal(indexMod.deriveHerdrSessionStatus('session-acp-pure', null, { lastStopReason: 'error', unseenError: false, turn: 1 }, false, true), 'retrying')
    assert.equal(indexMod.deriveHerdrSessionStatus('session-acp-pure', null, { lastStopReason: 'error', unseenError: true, turn: 1 }, false, false), 'error')

    // #3 & #10 (R4): registerPendingQuotaRetry + cancelPendingQuotaRetry({ markError: true }) preserves error evidence & updatedAt
    const retryCid = 'session-acp-retry-mark-err'
    const fixedUpdatedAt = 1700000000000
    const retryLedger0 = JSON.parse(readFileSync(join(opsHome, 'acp-hub-sessions.json'), 'utf8'))
    retryLedger0.sessions[retryCid] = {
      agentId: 'demo',
      turn: 2,
      lastStopReason: 'error',
      unseenError: true,
      updatedAt: fixedUpdatedAt,
    }
    writeFileSync(join(opsHome, 'acp-hub-sessions.json'), JSON.stringify(retryLedger0), 'utf8')
    const dummyTimer = setTimeout(() => {}, 60_000)
    dummyTimer.unref?.()
    const targetRetryAt = Date.now() + 60_000
    indexMod.registerPendingQuotaRetry(retryCid, {
      timer: dummyTimer,
      retryAt: targetRetryAt,
      mode: 'wait-retry',
      targetLabel: 'Demo',
      attempt: 1,
      maxRetries: 2,
      pattern: 'http-429',
      errorText: 'HTTP 429 rate limited',
    })
    const retryLedgerScheduled = JSON.parse(readFileSync(join(opsHome, 'acp-hub-sessions.json'), 'utf8'))
    assert.equal(retryLedgerScheduled.sessions[retryCid].quotaRetryAt, targetRetryAt)
    assert.equal(retryLedgerScheduled.sessions[retryCid].quotaRetryPid, process.pid)
    assert.equal(retryLedgerScheduled.sessions[retryCid].unseenError, false)
    // Reset updatedAt to verify cancelPendingQuotaRetry preserves updatedAt instead of bumping to top of list
    retryLedgerScheduled.sessions[retryCid].updatedAt = fixedUpdatedAt
    writeFileSync(join(opsHome, 'acp-hub-sessions.json'), JSON.stringify(retryLedgerScheduled), 'utf8')
    const cancelledCount = indexMod.cancelPendingQuotaRetry(retryCid, { markError: true })
    assert.equal(cancelledCount, 1)
    const retryLedgerCancelled = JSON.parse(readFileSync(join(opsHome, 'acp-hub-sessions.json'), 'utf8'))
    assert.equal(retryLedgerCancelled.sessions[retryCid].quotaRetryAt, 0)
    assert.equal(retryLedgerCancelled.sessions[retryCid].quotaRetryPid, 0)
    assert.equal(retryLedgerCancelled.sessions[retryCid].unseenError, true, 'cancelling quota retry with markError must restore unseenError')
    assert.equal(retryLedgerCancelled.sessions[retryCid].lastStopReason, 'error')
    assert.equal(retryLedgerCancelled.sessions[retryCid].lastErrorMessage, 'HTTP 429 rate limited')
    assert.equal(retryLedgerCancelled.sessions[retryCid].updatedAt, fixedUpdatedAt, 'cancelling retry must preserve updatedAt')

    // #7 (R4): multi-repo checkpoint diff marks countUnavailable when a sub-repo git diff fails
    const cpBrokenSvc = cpMod.createCheckpointService(() => '')
    const brokenMulti = await cpBrokenSvc.summarizeGitCheckpointDiffAsync(tmpRoot, '1'.repeat(40), '2'.repeat(40), {
      preCheckpoint: { subRepos: [{ name: 'repoBroken', cwd: tmpRoot, treeSha: '1'.repeat(40) }] },
      postCheckpoint: { subRepos: [{ name: 'repoBroken', cwd: tmpRoot, treeSha: '2'.repeat(40) }] },
    })
    assert.equal(brokenMulti.changed, true)
    assert.equal(brokenMulti.countUnavailable, true, 'multi-repo diff must mark countUnavailable when sub-repo count is unavailable')
    assert.equal(brokenMulti.totalFilesCount, undefined, 'must not fabricate totalFilesCount=0 when all sub-repo counts are unavailable')

    // #8: dsh-acp launch & spawn args auto-fallback between app.asar and unpacked app
    const fakeResRoot = join(tmpRoot, 'dsh-install', 'resources')
    const unpackedBin = join(fakeResRoot, 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    mkdirSync(dirname(unpackedBin), { recursive: true })
    writeFileSync(unpackedBin, '// fake bin\n', 'utf8')
    const staleAsarBin = join(fakeResRoot, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    assert.equal(indexMod.resolveDshResourcePath(staleAsarBin), unpackedBin, 'stale app.asar path must fall back to unpacked app path')
    const spawned = indexMod.buildSpawnArgv(join(tmpRoot, 'dsh-install', 'DeepSeek Harness.exe'), [staleAsarBin, '--profile', 'acp'])
    assert.equal(spawned[1], unpackedBin, 'buildSpawnArgv must rewrite stale app.asar entry arg to unpacked app path')
    const launchCfg = indexMod.resolveDshAcpLaunch({
      resourcesPath: fakeResRoot,
      execPath: process.execPath,
      installDir: '',
      nodeExecutable: process.execPath,
      winDefaultDirs: [],
    })
    assert.deepEqual(launchCfg.args, [unpackedBin, '--profile', 'acp'])
  } finally {
    if (prevOpsHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevOpsHome
  }

  console.log('REGRESSION_FIXES_OK: all 13 suites passed')
} finally {
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch {}
}
