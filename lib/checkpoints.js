/**
 * T3-Style Hidden Git Ref Checkpoints (Temp Index, Zero Branch Pollution).
 * Stores snapshots under `refs/dsh-acp-hub/checkpoints/*` using a disposable
 * `GIT_INDEX_FILE` so the user's real index, HEAD, and branches remain untouched.
 */
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readdirSync, unlinkSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const MAX_CHILD_REPOS = 16
const IGNORED_CHILD_DIRS = new Set(['node_modules', '__pycache__', 'venv', '.venv'])

export function discoverChildGitRepos(cwd, maxRepos = MAX_CHILD_REPOS) {
  if (!cwd || !existsSync(cwd)) return []
  let entries = []
  try {
    entries = readdirSync(cwd, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (!name || name.startsWith('.') || IGNORED_CHILD_DIRS.has(name)) continue
    const childPath = join(cwd, name)
    if (existsSync(join(childPath, '.git'))) {
      found.push({ name, cwd: childPath })
    }
  }
  found.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))
  return found.slice(0, Math.max(1, maxRepos))
}

export async function discoverChildGitReposAsync(cwd, maxRepos = MAX_CHILD_REPOS) {
  if (!cwd || !existsSync(cwd)) return []
  let entries = []
  try {
    entries = await readdir(cwd, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const name = entry.name
    if (!name || name.startsWith('.') || IGNORED_CHILD_DIRS.has(name)) continue
    const childPath = join(cwd, name)
    if (existsSync(join(childPath, '.git'))) {
      found.push({ name, cwd: childPath })
    }
  }
  found.sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))
  return found.slice(0, Math.max(1, maxRepos))
}

function computeCompositeTreeSha(subRepos) {
  const hash = createHash('sha1')
  const sorted = [...subRepos].sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)))
  for (const sub of sorted) {
    hash.update(`${sub.name}\0${sub.treeSha}\n`)
  }
  return hash.digest('hex')
}

function isContainedSubpath(parentDir, childDir) {
  const parentAbs = resolve(parentDir)
  const childAbs = resolve(childDir)
  const rel = relative(parentAbs, childAbs)
  if (!rel || rel === '.') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

function prefixDiffFile(repoName, file) {
  const prefix = `${repoName}/`
  const prefixedPath = String(file.path || '').includes(' -> ')
    ? String(file.path).split(' -> ').map(part => `${prefix}${part}`).join(' -> ')
    : `${prefix}${file.path}`
  const prefixedOpenPath = `${prefix}${file.openPath || file.path}`
  return {
    ...file,
    path: prefixedPath,
    openPath: prefixedOpenPath,
  }
}

export function parseUnifiedDiff(rawDiff, maxLines = 400) {
  const rawLines = String(rawDiff ?? '').split(/\r?\n/)
  const lines = []
  let oldLine = 0
  let newLine = 0
  let oldRem = 0
  let newRem = 0
  let additions = 0
  let deletions = 0
  let totalCodeLines = 0
  let displayedCodeLines = 0
  let inHunk = false
  let truncated = false

  for (const raw of rawLines) {
    // Only recognize new hunk / file headers when the previous hunk's line counts are exhausted.
    if (!inHunk || (oldRem <= 0 && newRem <= 0)) {
      if (raw.startsWith('@@')) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw)
        if (m) {
          oldLine = Number(m[1]) || 0
          oldRem = m[2] !== undefined ? Number(m[2]) : 1
          newLine = Number(m[3]) || 0
          newRem = m[4] !== undefined ? Number(m[4]) : 1
          inHunk = true
          if (lines.length < maxLines) {
            lines.push({ type: 'hunk', oldLine: null, newLine: null, text: raw })
          } else {
            truncated = true
          }
        }
        continue
      }
      if (raw.startsWith('diff --git ') || raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ')) {
        inHunk = false
        oldRem = 0
        newRem = 0
        continue
      }
      if (!inHunk) continue
    }
    if (raw.startsWith('\\ No newline at end of file')) continue
    if (raw.startsWith('+')) {
      additions += 1
      totalCodeLines += 1
      if (lines.length < maxLines) {
        lines.push({ type: 'add', oldLine: null, newLine, text: raw.slice(1) })
        displayedCodeLines += 1
      } else {
        truncated = true
      }
      newLine += 1
      if (newRem > 0) newRem -= 1
    } else if (raw.startsWith('-')) {
      deletions += 1
      totalCodeLines += 1
      if (lines.length < maxLines) {
        lines.push({ type: 'del', oldLine, newLine: null, text: raw.slice(1) })
        displayedCodeLines += 1
      } else {
        truncated = true
      }
      oldLine += 1
      if (oldRem > 0) oldRem -= 1
    } else if (raw.startsWith(' ')) {
      totalCodeLines += 1
      if (lines.length < maxLines) {
        lines.push({ type: 'ctx', oldLine, newLine, text: raw.slice(1) })
        displayedCodeLines += 1
      } else {
        truncated = true
      }
      oldLine += 1
      newLine += 1
      if (oldRem > 0) oldRem -= 1
      if (newRem > 0) newRem -= 1
    }
  }

  return { lines, truncated, displayedCodeLines, totalCodeLines, additions, deletions }
}

function isSafeRepoRelativePath(relPath) {
  const clean = String(relPath ?? '').replace(/\\/g, '/').trim()
  if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) return false
  const parts = clean.split('/')
  return !parts.some(p => p === '..')
}

// `-c core.safecrlf=false` silences Windows CRLF warning chatter.
// Disabling `filter.lfs.*` prevents `git add -A` from crashing with
// `initialization for subprocess 'git-lfs filter-process' failed` in environments
// (such as DSH's bundled mingit) that do not ship git-lfs.
const GIT_ADD_SAFE_ARGS = [
  '-c', 'core.safecrlf=false',
  '-c', 'filter.lfs.process=',
  '-c', 'filter.lfs.clean=',
  '-c', 'filter.lfs.smudge=',
  '-c', 'filter.lfs.required=false',
  'add', '-A',
]

export function runGitSync(gitBin, args, cwd, extraEnv = {}) {
  const timeout = Number(process.env.DSH_ACP_GIT_TIMEOUT_MS || 0) || 20000
  return execFileSync(gitBin, args, {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout,
    // Raise maxBuffer well above Node's 1MB default so noisy Windows CRLF warnings
    // or large `git diff --name-status` outputs never trip ENOBUFS.
    maxBuffer: 16 * 1024 * 1024,
    // stderr is piped (not discarded) so a failure can be explained instead of
    // surfacing as a bare "Command failed: git add -A".
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

export function runGitAsync(gitBin, args, cwd, extraEnv = {}) {
  const timeout = Number(process.env.DSH_ACP_GIT_TIMEOUT_MS || 0) || 20000
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(gitBin, args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr ?? error.stderr ?? ''
        error.stdout = stdout ?? error.stdout ?? ''
        rejectPromise(error)
        return
      }
      resolvePromise(String(stdout ?? '').trim())
    })
  })
}

/**
 * Best-effort human readable reason for a failed git invocation.
 * Prioritizes `fatal:` / `error:` lines at the tail of stderr and strips Windows
 * CRLF chatter so the real root cause (and exit/code/timeout tags) is never buried.
 */
export function describeGitError(error) {
  if (!error) return ''
  const stderr = typeof error.stderr === 'string'
    ? error.stderr
    : (Buffer.isBuffer(error.stderr) ? error.stderr.toString('utf8') : '')
  const lines = stderr.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const fatalLines = lines.filter(l => /^(fatal|error):/i.test(l))
  const nonCrlfLines = lines.filter(l => !/^warning:\s+in the working copy of .*LF will be replaced by CRLF/i.test(l))
  const picked = fatalLines.length > 0
    ? fatalLines.slice(-3).join(' | ')
    : (nonCrlfLines.length > 0 ? nonCrlfLines.slice(-4).join(' | ') : '')
  const detail = picked || String(error.message ?? error)
  const meta = []
  if (error.code) meta.push(`code=${error.code}`)
  if (typeof error.status === 'number') meta.push(`exit=${error.status}`)
  if (error.killed) meta.push('timed out')
  const suffix = meta.length > 0 ? ` [${meta.join(', ')}]` : ''
  return `${detail.replace(/\s+/g, ' ').slice(0, 340)}${suffix}`
}

function cleanupTempIndex(tempIndex) {
  if (!tempIndex) return
  for (const candidate of [tempIndex, `${tempIndex}.lock`]) {
    try {
      if (existsSync(candidate)) unlinkSync(candidate)
    } catch {}
  }
}

/**
 * Place the disposable index inside the repository's `.git` dir (same volume & ACL
 * scope where `git update-ref` and `git stash create` already write, and ignored by
 * `git add -A`). Fall back to `os.tmpdir()` only if `resolvedGitDir` is missing.
 */
function makeTempIndexPath(resolvedGitDir, prefix) {
  const baseDir = resolvedGitDir && existsSync(resolvedGitDir) ? resolvedGitDir : tmpdir()
  return join(baseDir, `${prefix}-${randomUUID()}`)
}

export function createCheckpointService(
  resolveGitBinary,
  onDiagnostic = () => {},
  execGit = runGitSync,
  execGitAsync = null,
) {
  const runAsync = typeof execGitAsync === 'function'
    ? execGitAsync
    : (execGit === runGitSync
      ? runGitAsync
      : async (gitBin, args, cwd, extraEnv = {}) => execGit(gitBin, args, cwd, extraEnv))

  const MAX_DIFF_FILES = 25

  function parseDiffFilesDetailed(rawNames) {
    const all = String(rawNames || '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
    const files = all.slice(0, MAX_DIFF_FILES).map((line) => {
      const parts = line.split(/\t+/)
      const status = parts[0] || 'M'
      const displayPath = parts.slice(1).join(' -> ') || line
      const openPath = parts.length > 1 ? (parts[parts.length - 1] || displayPath) : line
      return { status, path: displayPath, openPath }
    })
    return { files, totalFilesCount: all.length, filesTruncated: all.length > files.length }
  }

  function classifyRevParseError(message) {
    return /EPERM|EACCES|spawnSync .* EPERM|blocked/i.test(message)
      ? 'spawn-blocked'
      : (/not a git repository/i.test(message) ? 'not-a-repo' : 'rev-parse-failed')
  }

  function captureSingleRepoCheckpoint(cwd, childId, turnNo, stage = 'pre', opts = {}) {
    if (!cwd || !childId || !existsSync(cwd)) return { ok: false, reason: 'missing-cwd', snapshot: null }
    const reportDiag = opts.reportDiagnostic !== false
    const writeRef = opts.writeRef !== false
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      if (reportDiag) onDiagnostic({ childId, stage, reason: 'git-not-found', cwd })
      return { ok: false, reason: 'git-not-found', snapshot: null }
    }
    let gitDir = ''
    try {
      gitDir = execGit(gitBin, ['rev-parse', '--git-dir'], cwd)
    } catch (error) {
      const message = describeGitError(error)
      const reason = classifyRevParseError(message)
      if (reportDiag) onDiagnostic({ childId, stage, reason, cwd, error: message })
      return { ok: false, reason, error: message, snapshot: null }
    }
    const resolvedGitDir = isAbsolute(gitDir) ? gitDir : resolve(cwd, gitDir)
    const realIndex = join(resolvedGitDir, 'index')
    const tempIndex = makeTempIndexPath(resolvedGitDir, 'dsh-acp-idx')
    try {
      if (existsSync(realIndex)) {
        copyFileSync(realIndex, tempIndex)
      }
      const idxEnv = { GIT_INDEX_FILE: tempIndex }
      let treeSha = ''
      let snapshotMode = 'index'
      let snapshotWarning = ''
      try {
        execGit(gitBin, GIT_ADD_SAFE_ARGS, cwd, idxEnv)
        treeSha = execGit(gitBin, ['write-tree'], cwd, idxEnv)
      } catch (error) {
        snapshotWarning = describeGitError(error)
        if (reportDiag) {
          onDiagnostic({
            childId,
            stage,
            reason: 'git-add-failed',
            cwd,
            error: snapshotWarning,
          })
        }
        treeSha = ''
      }
      if (!treeSha || !GIT_OID_RE.test(treeSha)) {
        snapshotMode = 'stash'
        try {
          const stashSha = execGit(gitBin, ['stash', 'create'], cwd)
          if (stashSha && GIT_OID_RE.test(stashSha)) {
            treeSha = execGit(gitBin, ['rev-parse', `${stashSha}^{tree}`], cwd)
          } else {
            treeSha = execGit(gitBin, ['rev-parse', 'HEAD^{tree}'], cwd)
          }
        } catch (error) {
          if (reportDiag) {
            onDiagnostic({
              childId,
              stage,
              reason: 'stash-create-failed',
              cwd,
              error: describeGitError(error),
            })
          }
          treeSha = ''
        }
      }
      if (!treeSha || !GIT_OID_RE.test(treeSha)) {
        if (reportDiag) onDiagnostic({ childId, stage, reason: 'bad-tree-sha', cwd, treeSha: String(treeSha).slice(0, 80) })
        return { ok: false, reason: 'bad-tree-sha', snapshot: null }
      }
      let commitSha = ''
      let ref = ''
      if (writeRef) {
        commitSha = execGit(
          gitBin,
          ['commit-tree', treeSha, '-m', `dsh-acp-hub checkpoint ${childId} turn ${turnNo} ${stage}`],
          cwd,
          {
            ...idxEnv,
            GIT_AUTHOR_NAME: 'dsh-acp-hub',
            GIT_AUTHOR_EMAIL: 'acp-hub@local',
            GIT_COMMITTER_NAME: 'dsh-acp-hub',
            GIT_COMMITTER_EMAIL: 'acp-hub@local',
          },
        )
        const safeChild = String(childId).replace(/[^A-Za-z0-9_.-]/g, '-')
        if (commitSha && GIT_OID_RE.test(commitSha)) {
          const candidateRef = `refs/dsh-acp-hub/checkpoints/${safeChild}/turn-${turnNo}-${stage}`
          execGit(gitBin, ['update-ref', candidateRef, commitSha], cwd)
          ref = candidateRef
        }
      }
      return {
        ok: true,
        reason: '',
        snapshot: {
          ref,
          treeSha,
          commitSha,
          turn: turnNo,
          stage,
          snapshotMode,
          includesUntracked: snapshotMode === 'index',
          ...(snapshotWarning ? { snapshotWarning } : {}),
          createdAt: Date.now(),
        },
      }
    } catch (error) {
      if (reportDiag) {
        onDiagnostic({
          childId,
          stage,
          reason: 'capture-failed',
          cwd,
          error: describeGitError(error),
        })
      }
      return { ok: false, reason: 'capture-failed', snapshot: null }
    } finally {
      cleanupTempIndex(tempIndex)
    }
  }

  function captureGitCheckpoint(cwd, childId, turnNo, stage = 'pre') {
    if (!cwd || !childId || !existsSync(cwd)) return null
    const direct = captureSingleRepoCheckpoint(cwd, childId, turnNo, stage, { reportDiagnostic: false })
    if (direct.ok && direct.snapshot) return direct.snapshot
    if (direct.reason !== 'not-a-repo') {
      if (direct.reason === 'git-not-found') {
        onDiagnostic({ childId, stage, reason: 'git-not-found', cwd })
      } else if (direct.reason) {
        onDiagnostic({ childId, stage, reason: direct.reason, cwd, ...(direct.error ? { error: direct.error } : {}) })
      }
      return null
    }
    // Umbrella workspace (no root .git): auto-discover direct child git repositories.
    const childRepos = discoverChildGitRepos(cwd)
    if (childRepos.length === 0) {
      onDiagnostic({ childId, stage, reason: 'not-a-repo', cwd, ...(direct.error ? { error: direct.error } : {}) })
      return null
    }
    const subRepos = []
    for (const repo of childRepos) {
      const subRes = captureSingleRepoCheckpoint(repo.cwd, childId, turnNo, stage, { reportDiagnostic: false })
      if (subRes.ok && subRes.snapshot) {
        subRepos.push({
          name: repo.name,
          cwd: repo.cwd,
          ref: subRes.snapshot.ref,
          treeSha: subRes.snapshot.treeSha,
          commitSha: subRes.snapshot.commitSha,
          snapshotMode: subRes.snapshot.snapshotMode,
          includesUntracked: subRes.snapshot.includesUntracked,
        })
      }
    }
    if (subRepos.length === 0) {
      onDiagnostic({
        childId,
        stage,
        reason: 'multi-repo-capture-failed',
        cwd,
        error: `探测到 ${childRepos.length} 个子仓（${childRepos.map(r => r.name).join(', ')}），但均未能生成快照`,
      })
      return null
    }
    return {
      ref: `multi-repo:${subRepos.map(s => s.name).join(',')}`,
      treeSha: computeCompositeTreeSha(subRepos),
      commitSha: '',
      turn: turnNo,
      stage,
      snapshotMode: 'multi-repo',
      includesUntracked: subRepos.every(s => s.includesUntracked),
      subRepos,
      createdAt: Date.now(),
    }
  }

  async function captureSingleRepoCheckpointAsync(cwd, childId, turnNo, stage = 'pre', opts = {}) {
    if (!cwd || !childId || !existsSync(cwd)) return { ok: false, reason: 'missing-cwd', snapshot: null }
    const reportDiag = opts.reportDiagnostic !== false
    const writeRef = opts.writeRef !== false
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      if (reportDiag) onDiagnostic({ childId, stage, reason: 'git-not-found', cwd })
      return { ok: false, reason: 'git-not-found', snapshot: null }
    }
    let gitDir = ''
    try {
      gitDir = await runAsync(gitBin, ['rev-parse', '--git-dir'], cwd)
    } catch (error) {
      const message = describeGitError(error)
      const reason = classifyRevParseError(message)
      if (reportDiag) onDiagnostic({ childId, stage, reason, cwd, error: message })
      return { ok: false, reason, error: message, snapshot: null }
    }
    const resolvedGitDir = isAbsolute(gitDir) ? gitDir : resolve(cwd, gitDir)
    const realIndex = join(resolvedGitDir, 'index')
    const tempIndex = makeTempIndexPath(resolvedGitDir, 'dsh-acp-idx')
    try {
      if (existsSync(realIndex)) {
        copyFileSync(realIndex, tempIndex)
      }
      const idxEnv = { GIT_INDEX_FILE: tempIndex }
      let treeSha = ''
      let snapshotMode = 'index'
      let snapshotWarning = ''
      try {
        await runAsync(gitBin, GIT_ADD_SAFE_ARGS, cwd, idxEnv)
        treeSha = await runAsync(gitBin, ['write-tree'], cwd, idxEnv)
      } catch (error) {
        snapshotWarning = describeGitError(error)
        if (reportDiag) {
          onDiagnostic({
            childId,
            stage,
            reason: 'git-add-failed',
            cwd,
            error: snapshotWarning,
          })
        }
        treeSha = ''
      }
      if (!treeSha || !GIT_OID_RE.test(treeSha)) {
        snapshotMode = 'stash'
        try {
          const stashSha = await runAsync(gitBin, ['stash', 'create'], cwd)
          if (stashSha && GIT_OID_RE.test(stashSha)) {
            treeSha = await runAsync(gitBin, ['rev-parse', `${stashSha}^{tree}`], cwd)
          } else {
            treeSha = await runAsync(gitBin, ['rev-parse', 'HEAD^{tree}'], cwd)
          }
        } catch (error) {
          if (reportDiag) {
            onDiagnostic({
              childId,
              stage,
              reason: 'stash-create-failed',
              cwd,
              error: describeGitError(error),
            })
          }
          treeSha = ''
        }
      }
      if (!treeSha || !GIT_OID_RE.test(treeSha)) {
        if (reportDiag) onDiagnostic({ childId, stage, reason: 'bad-tree-sha', cwd, treeSha: String(treeSha).slice(0, 80) })
        return { ok: false, reason: 'bad-tree-sha', snapshot: null }
      }
      let commitSha = ''
      let ref = ''
      if (writeRef) {
        commitSha = await runAsync(
          gitBin,
          ['commit-tree', treeSha, '-m', `dsh-acp-hub checkpoint ${childId} turn ${turnNo} ${stage}`],
          cwd,
          {
            ...idxEnv,
            GIT_AUTHOR_NAME: 'dsh-acp-hub',
            GIT_AUTHOR_EMAIL: 'acp-hub@local',
            GIT_COMMITTER_NAME: 'dsh-acp-hub',
            GIT_COMMITTER_EMAIL: 'acp-hub@local',
          },
        )
        const safeChild = String(childId).replace(/[^A-Za-z0-9_.-]/g, '-')
        if (commitSha && GIT_OID_RE.test(commitSha)) {
          const candidateRef = `refs/dsh-acp-hub/checkpoints/${safeChild}/turn-${turnNo}-${stage}`
          await runAsync(gitBin, ['update-ref', candidateRef, commitSha], cwd)
          ref = candidateRef
        }
      }
      return {
        ok: true,
        reason: '',
        snapshot: {
          ref,
          treeSha,
          commitSha,
          turn: turnNo,
          stage,
          snapshotMode,
          includesUntracked: snapshotMode === 'index',
          ...(snapshotWarning ? { snapshotWarning } : {}),
          createdAt: Date.now(),
        },
      }
    } catch (error) {
      if (reportDiag) {
        onDiagnostic({
          childId,
          stage,
          reason: 'capture-failed',
          cwd,
          error: describeGitError(error),
        })
      }
      return { ok: false, reason: 'capture-failed', snapshot: null }
    } finally {
      cleanupTempIndex(tempIndex)
    }
  }

  async function captureGitCheckpointAsync(cwd, childId, turnNo, stage = 'pre') {
    if (!cwd || !childId || !existsSync(cwd)) return null
    const direct = await captureSingleRepoCheckpointAsync(cwd, childId, turnNo, stage, { reportDiagnostic: false })
    if (direct.ok && direct.snapshot) return direct.snapshot
    if (direct.reason !== 'not-a-repo') {
      if (direct.reason === 'git-not-found') {
        onDiagnostic({ childId, stage, reason: 'git-not-found', cwd })
      } else if (direct.reason) {
        onDiagnostic({ childId, stage, reason: direct.reason, cwd, ...(direct.error ? { error: direct.error } : {}) })
      }
      return null
    }
    const childRepos = await discoverChildGitReposAsync(cwd)
    if (childRepos.length === 0) {
      onDiagnostic({ childId, stage, reason: 'not-a-repo', cwd, ...(direct.error ? { error: direct.error } : {}) })
      return null
    }
    const settled = await Promise.all(
      childRepos.map(async (repo) => {
        const subRes = await captureSingleRepoCheckpointAsync(repo.cwd, childId, turnNo, stage, { reportDiagnostic: false })
        if (!subRes.ok || !subRes.snapshot) return null
        return {
          name: repo.name,
          cwd: repo.cwd,
          ref: subRes.snapshot.ref,
          treeSha: subRes.snapshot.treeSha,
          commitSha: subRes.snapshot.commitSha,
          snapshotMode: subRes.snapshot.snapshotMode,
          includesUntracked: subRes.snapshot.includesUntracked,
        }
      }),
    )
    const subRepos = settled.filter(Boolean)
    if (subRepos.length === 0) {
      onDiagnostic({
        childId,
        stage,
        reason: 'multi-repo-capture-failed',
        cwd,
        error: `探测到 ${childRepos.length} 个子仓（${childRepos.map(r => r.name).join(', ')}），但均未能生成快照`,
      })
      return null
    }
    return {
      ref: `multi-repo:${subRepos.map(s => s.name).join(',')}`,
      treeSha: computeCompositeTreeSha(subRepos),
      commitSha: '',
      turn: turnNo,
      stage,
      snapshotMode: 'multi-repo',
      includesUntracked: subRepos.every(s => s.includesUntracked),
      subRepos,
      createdAt: Date.now(),
    }
  }

  function summarizeGitCheckpointDiff(cwd, preTreeSha, postTreeSha, options = {}) {
    if (!cwd || !preTreeSha || !postTreeSha) return { changed: false, stat: '无文件变更', files: [] }
    const untrackedExcluded = Boolean(options?.untrackedExcluded)
    // A tracked-only (stash fallback) snapshot cannot see new files at all. Saying
    // "no files changed" there is actively misleading, so report the blind spot.
    const noChangeStat = untrackedExcluded
      ? '仅跟踪文件快照，未包含未跟踪文件'
      : '无文件变更'
    if (preTreeSha === postTreeSha) {
      return {
        changed: false,
        stat: noChangeStat,
        files: [],
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
    const preSubs = options?.preCheckpoint?.subRepos
    const postSubs = options?.postCheckpoint?.subRepos
    if (Array.isArray(preSubs) && Array.isArray(postSubs) && (preSubs.length > 0 || postSubs.length > 0)) {
      const preByName = new Map(preSubs.map(s => [s.name, s]))
      const files = []
      const statParts = []
      let totalFilesCount = 0
      let anyPartial = untrackedExcluded
      let anyCountUnavailable = false
      for (const postSub of postSubs) {
        const preSub = preByName.get(postSub.name)
        if (!preSub || preSub.treeSha === postSub.treeSha) continue
        const subDiff = summarizeGitCheckpointDiff(postSub.cwd, preSub.treeSha, postSub.treeSha, {
          untrackedExcluded: preSub.includesUntracked === false || postSub.includesUntracked === false,
        })
        if (subDiff.partial) anyPartial = true
        if (subDiff.changed || subDiff.files.length > 0) {
          statParts.push(`[${postSub.name}] ${subDiff.stat}`)
          if (subDiff.countUnavailable || typeof subDiff.totalFilesCount !== 'number') {
            anyCountUnavailable = true
          }
          totalFilesCount += Number(subDiff.totalFilesCount ?? subDiff.files.length)
          for (const f of subDiff.files) {
            if (files.length < MAX_DIFF_FILES) files.push(prefixDiffFile(postSub.name, f))
          }
        }
      }
      return {
        changed: files.length > 0 || statParts.length > 0,
        stat: statParts.length > 0 ? statParts.join(' · ') : noChangeStat,
        files,
        ...(!anyCountUnavailable || totalFilesCount > 0 ? { totalFilesCount } : {}),
        ...(anyCountUnavailable ? { countUnavailable: true } : {}),
        ...(totalFilesCount > files.length ? { filesTruncated: true } : {}),
        ...(anyPartial ? { partial: true } : {}),
      }
    }
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      return {
        changed: true,
        stat: untrackedExcluded ? '快照已记录（未含未跟踪文件）' : '快照已记录',
        files: [],
        countUnavailable: true,
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
    try {
      const shortStat = execGit(gitBin, ['diff', '--shortstat', preTreeSha, postTreeSha, '--', '.'], cwd) || '文件已变更'
      const stat = untrackedExcluded ? `${shortStat}（未含未跟踪文件）` : shortStat
      const rawNames = execGit(gitBin, ['-c', 'core.quotepath=false', 'diff', '--name-status', preTreeSha, postTreeSha, '--', '.'], cwd)
      const { files, totalFilesCount, filesTruncated } = parseDiffFilesDetailed(rawNames)
      return {
        changed: files.length > 0,
        stat,
        files,
        totalFilesCount,
        ...(filesTruncated ? { filesTruncated: true } : {}),
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    } catch {
      return {
        changed: true,
        stat: untrackedExcluded ? '文件已变更（未含未跟踪文件）' : '文件已变更',
        files: [],
        countUnavailable: true,
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
  }

  async function summarizeGitCheckpointDiffAsync(cwd, preTreeSha, postTreeSha, options = {}) {
    if (!cwd || !preTreeSha || !postTreeSha) return { changed: false, stat: '无文件变更', files: [] }
    const untrackedExcluded = Boolean(options?.untrackedExcluded)
    const noChangeStat = untrackedExcluded
      ? '仅跟踪文件快照，未包含未跟踪文件'
      : '无文件变更'
    if (preTreeSha === postTreeSha) {
      return {
        changed: false,
        stat: noChangeStat,
        files: [],
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
    const preSubs = options?.preCheckpoint?.subRepos
    const postSubs = options?.postCheckpoint?.subRepos
    if (Array.isArray(preSubs) && Array.isArray(postSubs) && (preSubs.length > 0 || postSubs.length > 0)) {
      const preByName = new Map(preSubs.map(s => [s.name, s]))
      const changedPairs = postSubs
        .map(postSub => ({ preSub: preByName.get(postSub.name), postSub }))
        .filter(({ preSub, postSub }) => preSub && preSub.treeSha !== postSub.treeSha)
      const subResults = await Promise.all(
        changedPairs.map(async ({ preSub, postSub }) => ({
          name: postSub.name,
          diff: await summarizeGitCheckpointDiffAsync(postSub.cwd, preSub.treeSha, postSub.treeSha, {
            untrackedExcluded: preSub.includesUntracked === false || postSub.includesUntracked === false,
          }),
        })),
      )
      const files = []
      const statParts = []
      let totalFilesCount = 0
      let anyPartial = untrackedExcluded
      let anyCountUnavailable = false
      for (const { name, diff: subDiff } of subResults) {
        if (subDiff.partial) anyPartial = true
        if (subDiff.changed || subDiff.files.length > 0) {
          statParts.push(`[${name}] ${subDiff.stat}`)
          if (subDiff.countUnavailable || typeof subDiff.totalFilesCount !== 'number') {
            anyCountUnavailable = true
          }
          totalFilesCount += Number(subDiff.totalFilesCount ?? subDiff.files.length)
          for (const f of subDiff.files) {
            if (files.length < MAX_DIFF_FILES) files.push(prefixDiffFile(name, f))
          }
        }
      }
      return {
        changed: files.length > 0 || statParts.length > 0,
        stat: statParts.length > 0 ? statParts.join(' · ') : noChangeStat,
        files,
        ...(!anyCountUnavailable || totalFilesCount > 0 ? { totalFilesCount } : {}),
        ...(anyCountUnavailable ? { countUnavailable: true } : {}),
        ...(totalFilesCount > files.length ? { filesTruncated: true } : {}),
        ...(anyPartial ? { partial: true } : {}),
      }
    }
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      return {
        changed: true,
        stat: untrackedExcluded ? '快照已记录（未含未跟踪文件）' : '快照已记录',
        files: [],
        countUnavailable: true,
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
    try {
      const shortStat = (await runAsync(gitBin, ['diff', '--shortstat', preTreeSha, postTreeSha, '--', '.'], cwd)) || '文件已变更'
      const stat = untrackedExcluded ? `${shortStat}（未含未跟踪文件）` : shortStat
      const rawNames = await runAsync(gitBin, ['-c', 'core.quotepath=false', 'diff', '--name-status', preTreeSha, postTreeSha, '--', '.'], cwd)
      const { files, totalFilesCount, filesTruncated } = parseDiffFilesDetailed(rawNames)
      return {
        changed: files.length > 0,
        stat,
        files,
        totalFilesCount,
        ...(filesTruncated ? { filesTruncated: true } : {}),
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    } catch {
      return {
        changed: true,
        stat: untrackedExcluded ? '文件已变更（未含未跟踪文件）' : '文件已变更',
        files: [],
        countUnavailable: true,
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
  }

  function restoreGitCheckpoint(cwd, childId, targetTreeSha, options = {}) {
    if (!cwd || !existsSync(cwd)) throw new Error('工作区目录不存在')
    if (!targetTreeSha || !GIT_OID_RE.test(targetTreeSha)) throw new Error('无效的快照 Tree SHA')
    const subRepos = options?.snapshot?.subRepos
    if (Array.isArray(subRepos) && subRepos.length > 0) {
      const restoredRepos = []
      const backupRefs = []
      let preservedUntracked = false
      for (const sub of subRepos) {
        if (!sub?.cwd || !sub?.treeSha || !GIT_OID_RE.test(sub.treeSha)) continue
        if (!isContainedSubpath(cwd, sub.cwd)) {
          throw new Error(`回滚被拒绝：子仓路径越界 (${sub.name || sub.cwd})`)
        }
        if (!existsSync(sub.cwd)) continue
        // Skip sibling child repos whose working tree already matches the target snapshot.
        const probe = captureSingleRepoCheckpoint(sub.cwd, childId || 'manual', Date.now(), 'probe', {
          reportDiagnostic: false,
          writeRef: false,
        })
        if (probe.ok && probe.snapshot?.treeSha === sub.treeSha) continue
        const subIncludesUntracked = options?.includesUntracked !== false && sub.includesUntracked !== false
        const res = restoreGitCheckpoint(sub.cwd, childId, sub.treeSha, { includesUntracked: subIncludesUntracked })
        restoredRepos.push(sub.name)
        if (res.backupRef) backupRefs.push(`${sub.name}:${res.backupRef}`)
        if (res.preservedUntracked) preservedUntracked = true
      }
      return {
        restoredTreeSha: targetTreeSha,
        backupRef: backupRefs.join(', '),
        backupTreeSha: '',
        preservedUntracked,
        scopedSubdir: '',
        restoredRepos,
      }
    }
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) throw new Error('未找到 git 可执行程序')
    const includesUntracked = options?.includesUntracked !== false
    let resolvedGitDir = ''
    let repoPrefix = ''
    try {
      const gitDir = execGit(gitBin, ['rev-parse', '--git-dir'], cwd)
      if (gitDir) resolvedGitDir = isAbsolute(gitDir) ? gitDir : resolve(cwd, gitDir)
      try {
        repoPrefix = execGit(gitBin, ['rev-parse', '--show-prefix'], cwd) || ''
      } catch {
        repoPrefix = ''
      }
    } catch (error) {
      throw new Error(`回滚失败：无法定位 Git 目录 (${describeGitError(error)})；原工作区未被破坏`)
    }
    const backup = captureGitCheckpoint(cwd, childId || 'manual', Date.now(), 'before-restore')
    const realIndex = join(resolvedGitDir, 'index')
    const tempIndex = makeTempIndexPath(resolvedGitDir, 'dsh-acp-restore')
    const idxEnv = { GIT_INDEX_FILE: tempIndex }
    try {
      if (repoPrefix) {
        // Subdirectory cwd inside a larger repo: NEVER run root-wide `read-tree --reset -u`
        // (which would overwrite sibling directories outside cwd). Scope strictly to `.`.
        execGit(gitBin, ['read-tree', targetTreeSha], cwd, idxEnv)
        if (backup?.treeSha && GIT_OID_RE.test(backup.treeSha)) {
          const addedRaw = execGit(
            gitBin,
            ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=A', targetTreeSha, backup.treeSha, '--', '.'],
            cwd,
          )
          const addedPaths = addedRaw.split(/\r?\n/).map(p => p.trim()).filter(Boolean)
          for (const relFromRoot of addedPaths) {
            const relInsideCwd = repoPrefix && relFromRoot.startsWith(repoPrefix)
              ? relFromRoot.slice(repoPrefix.length)
              : relFromRoot
            if (!relInsideCwd) continue
            const absTarget = resolve(cwd, relInsideCwd)
            if (absTarget.startsWith(resolve(cwd)) && existsSync(absTarget)) {
              if (includesUntracked) {
                try { unlinkSync(absTarget) } catch {}
              } else {
                // Tracked-only restore: remove only files tracked in the real git index.
                let isTracked = false
                try {
                  execGit(gitBin, ['ls-files', '--error-unmatch', '--', relInsideCwd], cwd)
                  isTracked = true
                } catch {}
                if (isTracked) {
                  try { unlinkSync(absTarget) } catch {}
                }
              }
            }
          }
        }
        try {
          execGit(gitBin, ['checkout', targetTreeSha, '--', '.'], cwd, idxEnv)
        } catch (coErr) {
          // targetTreeSha may have no files under this subdir (directory was empty before turn)
          if (!/did not match any file/i.test(describeGitError(coErr))) throw coErr
        }
        if (includesUntracked) {
          execGit(gitBin, ['clean', '-fd', '--', '.'], cwd, idxEnv)
        }
      } else {
        // Seed tempIndex from realIndex when restoring tracked-only (stash) snapshots so
        // `read-tree --reset -u` removes newly added tracked files without running `git clean`.
        if (!includesUntracked && existsSync(realIndex)) {
          copyFileSync(realIndex, tempIndex)
        }
        execGit(gitBin, ['read-tree', '--reset', '-u', targetTreeSha], cwd, idxEnv)
        // CRITICAL:
        // 1. Always pass GIT_INDEX_FILE to `git clean -fd` so untracked files that were
        //    part of `targetTreeSha` are recognized as present in the snapshot and NOT wiped.
        // 2. When the snapshot was captured in tracked-only `stash` mode (`includesUntracked=false`),
        //    NEVER run `git clean -fd` or it would delete all untracked workspace files.
        if (includesUntracked) {
          execGit(gitBin, ['clean', '-fd'], cwd, idxEnv)
        }
      }
    } catch (error) {
      // read-tree -u can update some paths before failing (permission denied, locked
      // file, disk full). Do not claim the workspace is untouched; point at the backup.
      const backupNote = backup?.ref
        ? `已保留回滚前备份 ${backup.ref}，可用它核对/恢复`
        : '回滚前备份创建失败，工作区可能已被部分修改'
      throw new Error(`回滚失败：无法应用快照 (${describeGitError(error)})；${backupNote}`)
    } finally {
      cleanupTempIndex(tempIndex)
    }
    return {
      restoredTreeSha: targetTreeSha,
      backupRef: backup?.ref || '',
      backupTreeSha: backup?.treeSha || '',
      preservedUntracked: !includesUntracked,
      scopedSubdir: repoPrefix || '',
    }
  }

  async function restoreGitCheckpointAsync(cwd, childId, targetTreeSha, options = {}) {
    if (!cwd || !existsSync(cwd)) throw new Error('工作区目录不存在')
    if (!targetTreeSha || !GIT_OID_RE.test(targetTreeSha)) throw new Error('无效的快照 Tree SHA')
    const subRepos = options?.snapshot?.subRepos
    if (Array.isArray(subRepos) && subRepos.length > 0) {
      const restoredRepos = []
      const backupRefs = []
      let preservedUntracked = false
      for (const sub of subRepos) {
        if (!sub?.cwd || !sub?.treeSha || !GIT_OID_RE.test(sub.treeSha)) continue
        if (!isContainedSubpath(cwd, sub.cwd)) {
          throw new Error(`回滚被拒绝：子仓路径越界 (${sub.name || sub.cwd})`)
        }
        if (!existsSync(sub.cwd)) continue
        const probe = await captureSingleRepoCheckpointAsync(sub.cwd, childId || 'manual', Date.now(), 'probe', {
          reportDiagnostic: false,
          writeRef: false,
        })
        if (probe.ok && probe.snapshot?.treeSha === sub.treeSha) continue
        const subIncludesUntracked = options?.includesUntracked !== false && sub.includesUntracked !== false
        const res = await restoreGitCheckpointAsync(sub.cwd, childId, sub.treeSha, { includesUntracked: subIncludesUntracked })
        restoredRepos.push(sub.name)
        if (res.backupRef) backupRefs.push(`${sub.name}:${res.backupRef}`)
        if (res.preservedUntracked) preservedUntracked = true
      }
      return {
        restoredTreeSha: targetTreeSha,
        backupRef: backupRefs.join(', '),
        backupTreeSha: '',
        preservedUntracked,
        scopedSubdir: '',
        restoredRepos,
      }
    }
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) throw new Error('未找到 git 可执行程序')
    const includesUntracked = options?.includesUntracked !== false
    let resolvedGitDir = ''
    let repoPrefix = ''
    try {
      const gitDir = await runAsync(gitBin, ['rev-parse', '--git-dir'], cwd)
      if (gitDir) resolvedGitDir = isAbsolute(gitDir) ? gitDir : resolve(cwd, gitDir)
      try {
        repoPrefix = (await runAsync(gitBin, ['rev-parse', '--show-prefix'], cwd)) || ''
      } catch {
        repoPrefix = ''
      }
    } catch (error) {
      throw new Error(`回滚失败：无法定位 Git 目录 (${describeGitError(error)})；原工作区未被破坏`)
    }
    const backup = await captureGitCheckpointAsync(cwd, childId || 'manual', Date.now(), 'before-restore')
    const realIndex = join(resolvedGitDir, 'index')
    const tempIndex = makeTempIndexPath(resolvedGitDir, 'dsh-acp-restore')
    const idxEnv = { GIT_INDEX_FILE: tempIndex }
    try {
      if (repoPrefix) {
        await runAsync(gitBin, ['read-tree', targetTreeSha], cwd, idxEnv)
        if (backup?.treeSha && GIT_OID_RE.test(backup.treeSha)) {
          const addedRaw = await runAsync(
            gitBin,
            ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=A', targetTreeSha, backup.treeSha, '--', '.'],
            cwd,
          )
          const addedPaths = addedRaw.split(/\r?\n/).map(p => p.trim()).filter(Boolean)
          for (const relFromRoot of addedPaths) {
            const relInsideCwd = repoPrefix && relFromRoot.startsWith(repoPrefix)
              ? relFromRoot.slice(repoPrefix.length)
              : relFromRoot
            if (!relInsideCwd) continue
            const absTarget = resolve(cwd, relInsideCwd)
            if (absTarget.startsWith(resolve(cwd)) && existsSync(absTarget)) {
              if (includesUntracked) {
                try { unlinkSync(absTarget) } catch {}
              } else {
                let isTracked = false
                try {
                  await runAsync(gitBin, ['ls-files', '--error-unmatch', '--', relInsideCwd], cwd)
                  isTracked = true
                } catch {}
                if (isTracked) {
                  try { unlinkSync(absTarget) } catch {}
                }
              }
            }
          }
        }
        try {
          await runAsync(gitBin, ['checkout', targetTreeSha, '--', '.'], cwd, idxEnv)
        } catch (coErr) {
          if (!/did not match any file/i.test(describeGitError(coErr))) throw coErr
        }
        if (includesUntracked) {
          await runAsync(gitBin, ['clean', '-fd', '--', '.'], cwd, idxEnv)
        }
      } else {
        if (!includesUntracked && existsSync(realIndex)) {
          copyFileSync(realIndex, tempIndex)
        }
        await runAsync(gitBin, ['read-tree', '--reset', '-u', targetTreeSha], cwd, idxEnv)
        if (includesUntracked) {
          await runAsync(gitBin, ['clean', '-fd'], cwd, idxEnv)
        }
      }
    } catch (error) {
      const backupNote = backup?.ref
        ? `已保留回滚前备份 ${backup.ref}，可用它核对/恢复`
        : '回滚前备份创建失败，工作区可能已被部分修改'
      throw new Error(`回滚失败：无法应用快照 (${describeGitError(error)})；${backupNote}`)
    } finally {
      cleanupTempIndex(tempIndex)
    }
    return {
      restoredTreeSha: targetTreeSha,
      backupRef: backup?.ref || '',
      backupTreeSha: backup?.treeSha || '',
      preservedUntracked: !includesUntracked,
      scopedSubdir: repoPrefix || '',
    }
  }

  async function getGitCheckpointFileDiffAsync(cwd, preTreeSha, postTreeSha, filePath, options = {}) {
    const cleanFile = String(filePath ?? '').replace(/\\/g, '/').trim()
    if (!cwd || !preTreeSha || !postTreeSha || !cleanFile) {
      return { ok: false, error: '缺少快照或文件路径参数', file: cleanFile, lines: [] }
    }
    if (!isSafeRepoRelativePath(cleanFile)) {
      return { ok: false, error: '非法文件路径（禁止越界路径）', file: cleanFile, lines: [] }
    }
    const maxLines = Math.max(40, Math.min(800, Number(options?.maxLines) || 400))
    const preSubs = options?.preCheckpoint?.subRepos
    const postSubs = options?.postCheckpoint?.subRepos
    let targetCwd = cwd
    let targetPre = preTreeSha
    let targetPost = postTreeSha
    let targetRel = cleanFile

    if (Array.isArray(preSubs) && Array.isArray(postSubs) && (preSubs.length > 0 || postSubs.length > 0)) {
      const slash = cleanFile.indexOf('/')
      if (slash <= 0) {
        return { ok: false, error: '多子仓路径缺少子仓前缀', file: cleanFile, lines: [] }
      }
      const repoName = cleanFile.slice(0, slash)
      const relInside = cleanFile.slice(slash + 1)
      if (!isSafeRepoRelativePath(relInside)) {
        return { ok: false, error: '非法子仓相对路径', file: cleanFile, lines: [] }
      }
      const preSub = preSubs.find(s => s.name === repoName)
      const postSub = postSubs.find(s => s.name === repoName)
      if (!preSub || !postSub) {
        return { ok: false, error: `未找到子仓 "${repoName}" 的对照快照`, file: cleanFile, lines: [] }
      }
      if (!isContainedSubpath(cwd, postSub.cwd)) {
        return { ok: false, error: '子仓路径越界，已拒绝读取', file: cleanFile, lines: [] }
      }
      targetCwd = postSub.cwd
      targetPre = preSub.treeSha
      targetPost = postSub.treeSha
      targetRel = relInside
    }

    if (targetPre === targetPost) {
      return { ok: true, file: cleanFile, lines: [], truncated: false, additions: 0, deletions: 0, empty: true }
    }
    const gitBin = resolveGitBinary(targetCwd)
    if (!gitBin) {
      return { ok: false, error: '未找到可用的 git 可执行程序', file: cleanFile, lines: [] }
    }
    try {
      const rawDiff = await runAsync(
        gitBin,
        ['-c', 'core.quotepath=false', 'diff', '-U3', '--no-color', targetPre, targetPost, '--', targetRel],
        targetCwd,
      )
      const parsed = parseUnifiedDiff(rawDiff, maxLines)
      return {
        ok: true,
        file: cleanFile,
        ...parsed,
        empty: parsed.lines.length === 0,
      }
    } catch (error) {
      return {
        ok: false,
        error: `读取文件 Diff 失败：${describeGitError(error)}`,
        file: cleanFile,
        lines: [],
      }
    }
  }

  return {
    captureGitCheckpoint,
    captureGitCheckpointAsync,
    summarizeGitCheckpointDiff,
    summarizeGitCheckpointDiffAsync,
    getGitCheckpointFileDiffAsync,
    restoreGitCheckpoint,
    restoreGitCheckpointAsync,
  }
}
