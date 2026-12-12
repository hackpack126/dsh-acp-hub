/**
 * Optional Git Worktree isolation for concurrent ACP child sessions.
 *
 * Each isolated child receives a detached worktree under `$DSH_HOME/acp-worktrees/<shortId>`
 * so parallel `batchId` siblings never stomp on each other's files or muddy each other's
 * checkpoints and diffs. Worktrees live outside the project tree (so the main repo's
 * `git status` stays clean) and are pruned automatically when the session is permanently
 * deleted or expires from trash.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { describeGitError, discoverChildGitRepos, runGitSync } from './checkpoints.js'

const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i
const SAFE_SHORT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/

/**
 * True when `p` is a reparse point (POSIX symlink, Windows symlink OR Windows junction).
 *
 * Node cannot detect Windows junctions through the normal APIs: `lstat().isSymbolicLink()`
 * is `false` (and `lstat` follows the junction), while `readlinkSync()` throws `EINVAL`.
 * `realpathSync.native()` is the only call that resolves them, so a path is a reparse point
 * when its native realpath differs from "<native realpath of parent>/<basename>".
 * For a dangling junction (target deleted), `realpathSync.native` throws and `statSync` fails
 * with `ENOENT`, which we also classify as a reparse point so it is detached rather than recursed.
 */
/**
 * Check the parent directory's raw dirent list to detect a dangling Windows junction.
 * On Windows, `lstatSync(danglingJunction)` throws `ENOENT` even though the directory entry
 * still exists and blocks `rmdirSync(parent)`. `readdirSync(parent, { withFileTypes: true })`
 * reads `FILE_ATTRIBUTE_REPARSE_POINT` directly and reports `dirent.isSymbolicLink() === true`.
 */
function isDanglingReparsePoint(p) {
  try {
    const targetName = basename(p)
    const want = process.platform === 'win32' ? targetName.toLowerCase() : targetName
    for (const d of readdirSync(dirname(p), { withFileTypes: true })) {
      const n = process.platform === 'win32' ? d.name.toLowerCase() : d.name
      if (n === want) return d.isSymbolicLink()
    }
  } catch {}
  return false
}

function isReparsePoint(p) {
  let st
  try {
    st = lstatSync(p)
  } catch (err) {
    return err?.code === 'ENOENT' ? isDanglingReparsePoint(p) : false
  }
  if (st.isSymbolicLink()) return true
  if (!st.isDirectory()) return false
  const native = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync
  let resolved
  try {
    resolved = native(p)
  } catch {
    try {
      statSync(p)
      return false
    } catch (err) {
      return err?.code === 'ENOENT'
    }
  }
  let parentResolved
  try {
    parentResolved = native(dirname(p))
  } catch {
    return false
  }
  const expected = join(parentResolved, basename(p))
  const norm = (s) => {
    const t = String(s ?? '').replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? t.toLowerCase() : t
  }
  return norm(resolved) !== norm(expected)
}

function detachReparsePoint(p) {
  try {
    unlinkSync(p)
    return true
  } catch {
    try {
      rmdirSync(p)
      return true
    } catch {
      return false
    }
  }
}

/**
 * Delete a directory tree WITHOUT ever following reparse points.
 *
 * `fs.rmSync(dir, { recursive: true })` walks INTO Windows junctions and symlinked
 * directories, deleting the *target's* contents — that can irreversibly destroy files
 * outside the worktree (an agent may legitimately create `node_modules` junctions, pnpm
 * stores, `npm link` targets, or the repo may track symlinks). This implementation uses
 * `readdirSync(..., { withFileTypes: true })` (which catches live AND dangling Windows
 * junctions), detaches every reparse point with `unlinkSync`/`rmdirSync` (which remove
 * only the link), and only recurses into real directories, NEVER falling back to recursive `rmSync`.
 */
function removeTreeNoFollow(root) {
  if (isReparsePoint(root)) {
    detachReparsePoint(root)
    return
  }
  let st
  try {
    st = lstatSync(root)
  } catch {
    return
  }
  if (!st.isDirectory()) {
    try { rmSync(root, { force: true }) } catch {}
    return
  }
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const dirent of entries) {
    const child = join(root, dirent.name)
    if (dirent.isSymbolicLink() || isReparsePoint(child)) {
      // Detach the link only — never descend into its target.
      detachReparsePoint(child)
      continue
    }
    removeTreeNoFollow(child)
  }
  // Never fall back to `rmSync(root, { recursive: true })` here: if an inner junction could
  // not be unlinked (e.g. locked), recursive rmSync would traverse it and wipe external files.
  try { rmdirSync(root) } catch {}
}

export function createWorktreeService(resolveGitBinary, resolveHomeRoot, execGit = runGitSync) {
  function worktreesBaseDir() {
    return resolve(resolveHomeRoot(), 'acp-worktrees')
  }

  function createChildWorktree(sourceCwd, childId, options = {}) {
    let cwd = String(sourceCwd ?? '').trim()
    if (!cwd || !existsSync(cwd)) {
      throw new Error(`Worktree 隔离失败：工作目录不存在（${cwd || '(empty)'}）`)
    }
    const targetRepo = String(options?.targetRepo ?? '').trim()
    if (targetRepo) {
      if (/[\\/]/.test(targetRepo) || targetRepo === '.' || targetRepo === '..') {
        throw new Error(`Worktree 隔离失败：非法子仓名称（${targetRepo}）`)
      }
      const subPath = resolve(cwd, targetRepo)
      if (!existsSync(join(subPath, '.git'))) {
        throw new Error(`Worktree 隔离失败：子目录 "${targetRepo}" 不是 Git 仓库`)
      }
      cwd = subPath
    }
    const gitBin = resolveGitBinary(cwd)
    if (!gitBin) {
      throw new Error('Worktree 隔离失败：当前环境未找到可用的 git 可执行文件')
    }
    let repoRoot = ''
    let baseSha = ''
    try {
      repoRoot = execGit(gitBin, ['rev-parse', '--show-toplevel'], cwd)
      baseSha = execGit(gitBin, ['rev-parse', 'HEAD'], cwd)
    } catch (error) {
      const childRepos = !targetRepo ? discoverChildGitRepos(cwd) : []
      if (childRepos.length > 0) {
        const names = childRepos.map(r => r.name).join(', ')
        throw new Error(`Worktree 隔离失败：当前父目录不是 Git 仓库，请指定具体子仓（可用子仓：${names}）`)
      }
      throw new Error(`Worktree 隔离失败（目录必须是已有提交的 Git 仓库）：${describeGitError(error)}`)
    }
    if (!repoRoot || !GIT_OID_RE.test(baseSha)) {
      throw new Error('Worktree 隔离失败：无法解析仓库根目录或 HEAD 提交')
    }

    const shortId = String(childId ?? '').replace(/^session-acp-/, '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24)
    if (!SAFE_SHORT_ID_RE.test(shortId)) {
      throw new Error(`Worktree 隔离失败：无效的会话标识 "${childId}"`)
    }

    const baseDir = worktreesBaseDir()
    mkdirSync(baseDir, { recursive: true })
    const worktreeRoot = resolve(baseDir, shortId)
    if (!worktreeRoot.startsWith(`${baseDir}${sep}`)) {
      throw new Error('Worktree 隔离失败：目标路径越界')
    }
    if (existsSync(worktreeRoot)) {
      try {
        execGit(gitBin, ['worktree', 'remove', '--force', worktreeRoot], repoRoot)
      } catch {
        // Never use a plain recursive rmSync here: it would walk into junctions/symlinks
        // created inside the worktree and delete files OUTSIDE it.
        removeTreeNoFollow(worktreeRoot)
      }
    }

    try {
      execGit(gitBin, ['worktree', 'add', '--detach', worktreeRoot, baseSha], repoRoot)
    } catch (error) {
      throw new Error(`创建 Git Worktree 失败：${describeGitError(error)}`)
    }

    // Preserve relative subdir when the caller delegated from a subdirectory of the repo.
    const rel = relative(resolve(repoRoot), resolve(cwd))
    const relSubdir = rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : ''
    const effectiveCwd = relSubdir ? resolve(worktreeRoot, relSubdir) : worktreeRoot
    // A subdir that exists in the working tree but not in the checked-out commit (new package,
    // gitignored dir) silently degrades to the repo root; flag it so callers can warn.
    const subdirMissing = Boolean(relSubdir) && !existsSync(effectiveCwd)
    const path = subdirMissing ? worktreeRoot : effectiveCwd

    return {
      path,
      worktreeRoot,
      repoRoot: resolve(repoRoot),
      baseSha,
      relSubdir,
      subdirMissing,
      // Persist the resolved binary: the worktree path alone can never re-resolve a
      // workspace-bundled git, which would silently disable status/checkpoint/rollback.
      gitBin,
      createdAt: Date.now(),
    }
  }

  function removeChildWorktree(worktree) {
    if (!worktree || typeof worktree !== 'object') return false
    const worktreeRoot = resolve(String(worktree.worktreeRoot || worktree.path || ''))
    const baseDir = worktreesBaseDir()
    // Strict containment: never delete any directory outside `$DSH_HOME/acp-worktrees/`.
    if (!worktreeRoot || !worktreeRoot.startsWith(`${baseDir}${sep}`)) {
      return false
    }
    const repoRoot = String(worktree.repoRoot || '').trim()
    const savedGitBin = String(worktree.gitBin || '').trim()
    const gitBin = (savedGitBin && existsSync(savedGitBin) ? savedGitBin : '')
      || (repoRoot && existsSync(repoRoot) ? resolveGitBinary(repoRoot) : '')
      || resolveGitBinary(worktreeRoot)
      || null
    if (gitBin && repoRoot) {
      try {
        execGit(gitBin, ['worktree', 'remove', '--force', worktreeRoot], repoRoot)
      } catch {}
      try {
        execGit(gitBin, ['worktree', 'prune'], repoRoot)
      } catch {}
    }
    if (existsSync(worktreeRoot)) {
      removeTreeNoFollow(worktreeRoot)
    }
    return !existsSync(worktreeRoot)
  }

  function summarizeWorktreeStatus(worktree) {
    if (!worktree || typeof worktree !== 'object') return null
    const wtRoot = String(worktree.worktreeRoot || worktree.path || '').trim()
    if (!wtRoot || !existsSync(wtRoot)) return { exists: false, changed: false, files: [] }
    // Prefer the binary captured at creation time: the worktree lives under $DSH_HOME and its
    // ancestors never reach a workspace-bundled mingit, so re-resolving from the worktree path
    // alone fails even though git is available.
    const gitBin = String(worktree.gitBin || '').trim() || resolveGitBinary(wtRoot)
      || (worktree.repoRoot ? resolveGitBinary(String(worktree.repoRoot)) : '')
    if (!gitBin) {
      // Must NOT look like "clean": an unresolved git means the status is unknown.
      return { exists: true, changed: false, files: [], unavailable: true, reason: 'git-not-found' }
    }
    try {
      const raw = execGit(gitBin, ['-c', 'core.quotepath=false', 'status', '--short'], wtRoot)
      const files = raw
        .split(/\r?\n/)
        .map(l => l.trimEnd())
        .filter(Boolean)
        .slice(0, 30)
      return {
        exists: true,
        changed: files.length > 0,
        fileCount: files.length,
        files,
      }
    } catch (err) {
      return {
        exists: true,
        changed: false,
        files: [],
        unavailable: true,
        reason: String(err?.message ?? err).slice(0, 200),
      }
    }
  }

  return {
    worktreesBaseDir,
    createChildWorktree,
    removeChildWorktree,
    summarizeWorktreeStatus,
  }
}
