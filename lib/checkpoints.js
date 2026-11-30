/**
 * T3-Style Hidden Git Ref Checkpoints (Temp Index, Zero Branch Pollution).
 * Stores snapshots under `refs/dsh-acp-hub/checkpoints/*` using a disposable
 * `GIT_INDEX_FILE` so the user's real index, HEAD, and branches remain untouched.
 */
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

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

  function parseDiffFiles(rawNames) {
    return String(rawNames || '')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, 15)
      .map((line) => {
        const parts = line.split(/\t+/)
        const status = parts[0] || 'M'
        const displayPath = parts.slice(1).join(' -> ') || line
        const openPath = parts.length > 1 ? (parts[parts.length - 1] || displayPath) : line
        return { status, path: displayPath, openPath }
      })
  }

  function classifyRevParseError(message) {
    return /EPERM|EACCES|spawnSync .* EPERM|blocked/i.test(message)
      ? 'spawn-blocked'
      : (/not a git repository/i.test(message) ? 'not-a-repo' : 'rev-parse-failed')
  }

  function captureGitCheckpoint(cwd, childId, turnNo, stage = 'pre') {
    if (!cwd || !childId || !existsSync(cwd)) return null
    // Pass cwd so the resolver can fall back to a workspace-local git (DSH ships mingit
    // inside the workspace, which is not always on the host process PATH).
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      onDiagnostic({ childId, stage, reason: 'git-not-found', cwd })
      return null
    }
    let gitDir = ''
    try {
      gitDir = execGit(gitBin, ['rev-parse', '--git-dir'], cwd)
    } catch (error) {
      const message = describeGitError(error)
      // Distinguish "cannot spawn git at all" from "this directory is not a repo":
      // they need completely different fixes and were previously reported identically.
      onDiagnostic({ childId, stage, reason: classifyRevParseError(message), cwd, error: message })
      return null
    }
    const resolvedGitDir = isAbsolute(gitDir) ? gitDir : resolve(cwd, gitDir)
    const realIndex = join(resolvedGitDir, 'index')
    const tempIndex = makeTempIndexPath(resolvedGitDir, 'dsh-acp-idx')
    try {
      if (existsSync(realIndex)) {
        copyFileSync(realIndex, tempIndex)
      }
      const idxEnv = { GIT_INDEX_FILE: tempIndex }
      // Primary strategy: full work-tree snapshot through a disposable index.
      // Fallback: `git stash create` snapshots tracked changes only, but works in huge
      // dirty repos (node_modules etc.) where `git add -A` fails or times out.
      let treeSha = ''
      let snapshotMode = 'index'
      let snapshotWarning = ''
      try {
        execGit(gitBin, GIT_ADD_SAFE_ARGS, cwd, idxEnv)
        treeSha = execGit(gitBin, ['write-tree'], cwd, idxEnv)
      } catch (error) {
        snapshotWarning = describeGitError(error)
        onDiagnostic({
          childId,
          stage,
          reason: 'git-add-failed',
          cwd,
          error: snapshotWarning,
        })
        treeSha = ''
      }
      if (!treeSha || !GIT_OID_RE.test(treeSha)) {
        snapshotMode = 'stash'
        try {
          const stashSha = execGit(gitBin, ['stash', 'create'], cwd)
          if (stashSha && GIT_OID_RE.test(stashSha)) {
            treeSha = execGit(gitBin, ['rev-parse', `${stashSha}^{tree}`], cwd)
          } else {
            // Nothing tracked is modified: the committed tree is the snapshot.
            treeSha = execGit(gitBin, ['rev-parse', 'HEAD^{tree}'], cwd)
          }
        } catch (error) {
          onDiagnostic({
            childId,
            stage,
            reason: 'stash-create-failed',
            cwd,
            error: describeGitError(error),
          })
          treeSha = ''
        }
      }
      if (!treeSha || !GIT_OID_RE.test(treeSha)) {
        onDiagnostic({ childId, stage, reason: 'bad-tree-sha', cwd, treeSha: String(treeSha).slice(0, 80) })
        return null
      }
      const commitSha = execGit(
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
      let ref = ''
      if (commitSha && GIT_OID_RE.test(commitSha)) {
        const candidateRef = `refs/dsh-acp-hub/checkpoints/${safeChild}/turn-${turnNo}-${stage}`
        execGit(gitBin, ['update-ref', candidateRef, commitSha], cwd)
        ref = candidateRef
      }
      return {
        ref,
        treeSha,
        commitSha,
        turn: turnNo,
        stage,
        snapshotMode,
        // Stash snapshots cover tracked changes only; callers must know that untracked
        // files created during the turn are NOT part of them.
        includesUntracked: snapshotMode === 'index',
        ...(snapshotWarning ? { snapshotWarning } : {}),
        createdAt: Date.now(),
      }
    } catch (error) {
      onDiagnostic({
        childId,
        stage,
        reason: 'capture-failed',
        cwd,
        error: describeGitError(error),
      })
      return null
    } finally {
      cleanupTempIndex(tempIndex)
    }
  }

  async function captureGitCheckpointAsync(cwd, childId, turnNo, stage = 'pre') {
    if (!cwd || !childId || !existsSync(cwd)) return null
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      onDiagnostic({ childId, stage, reason: 'git-not-found', cwd })
      return null
    }
    let gitDir = ''
    try {
      gitDir = await runAsync(gitBin, ['rev-parse', '--git-dir'], cwd)
    } catch (error) {
      const message = describeGitError(error)
      onDiagnostic({ childId, stage, reason: classifyRevParseError(message), cwd, error: message })
      return null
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
        onDiagnostic({
          childId,
          stage,
          reason: 'git-add-failed',
          cwd,
          error: snapshotWarning,
        })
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
          onDiagnostic({
            childId,
            stage,
            reason: 'stash-create-failed',
            cwd,
            error: describeGitError(error),
          })
          treeSha = ''
        }
      }
      if (!treeSha || !GIT_OID_RE.test(treeSha)) {
        onDiagnostic({ childId, stage, reason: 'bad-tree-sha', cwd, treeSha: String(treeSha).slice(0, 80) })
        return null
      }
      const commitSha = await runAsync(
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
      let ref = ''
      if (commitSha && GIT_OID_RE.test(commitSha)) {
        const candidateRef = `refs/dsh-acp-hub/checkpoints/${safeChild}/turn-${turnNo}-${stage}`
        await runAsync(gitBin, ['update-ref', candidateRef, commitSha], cwd)
        ref = candidateRef
      }
      return {
        ref,
        treeSha,
        commitSha,
        turn: turnNo,
        stage,
        snapshotMode,
        includesUntracked: snapshotMode === 'index',
        ...(snapshotWarning ? { snapshotWarning } : {}),
        createdAt: Date.now(),
      }
    } catch (error) {
      onDiagnostic({
        childId,
        stage,
        reason: 'capture-failed',
        cwd,
        error: describeGitError(error),
      })
      return null
    } finally {
      cleanupTempIndex(tempIndex)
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
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      return {
        changed: true,
        stat: untrackedExcluded ? '快照已记录（未含未跟踪文件）' : '快照已记录',
        files: [],
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
    try {
      const shortStat = execGit(gitBin, ['diff', '--shortstat', preTreeSha, postTreeSha, '--', '.'], cwd) || '文件已变更'
      const stat = untrackedExcluded ? `${shortStat}（未含未跟踪文件）` : shortStat
      const rawNames = execGit(gitBin, ['-c', 'core.quotepath=false', 'diff', '--name-status', preTreeSha, postTreeSha, '--', '.'], cwd)
      const files = parseDiffFiles(rawNames)
      return {
        changed: files.length > 0,
        stat,
        files,
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    } catch {
      return {
        changed: true,
        stat: untrackedExcluded ? '文件已变更（未含未跟踪文件）' : '文件已变更',
        files: [],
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
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      return {
        changed: true,
        stat: untrackedExcluded ? '快照已记录（未含未跟踪文件）' : '快照已记录',
        files: [],
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
    try {
      const shortStat = (await runAsync(gitBin, ['diff', '--shortstat', preTreeSha, postTreeSha, '--', '.'], cwd)) || '文件已变更'
      const stat = untrackedExcluded ? `${shortStat}（未含未跟踪文件）` : shortStat
      const rawNames = await runAsync(gitBin, ['-c', 'core.quotepath=false', 'diff', '--name-status', preTreeSha, postTreeSha, '--', '.'], cwd)
      const files = parseDiffFiles(rawNames)
      return {
        changed: files.length > 0,
        stat,
        files,
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    } catch {
      return {
        changed: true,
        stat: untrackedExcluded ? '文件已变更（未含未跟踪文件）' : '文件已变更',
        files: [],
        ...(untrackedExcluded ? { partial: true } : {}),
      }
    }
  }

  function restoreGitCheckpoint(cwd, childId, targetTreeSha, options = {}) {
    if (!cwd || !existsSync(cwd)) throw new Error('工作区目录不存在')
    if (!targetTreeSha || !GIT_OID_RE.test(targetTreeSha)) throw new Error('无效的快照 Tree SHA')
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

  return {
    captureGitCheckpoint,
    captureGitCheckpointAsync,
    summarizeGitCheckpointDiff,
    summarizeGitCheckpointDiffAsync,
    restoreGitCheckpoint,
    restoreGitCheckpointAsync,
  }
}
