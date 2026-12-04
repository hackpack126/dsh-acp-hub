/**
 * Desktop -> ACP Profile Model Config Sync.
 * Safely copies top-level `llm-pi-ai` and `llm-deepseek` patch items from
 * `~/.dsh/profiles/desktop/cordis.patch.yml` to `~/.dsh/profiles/acp/cordis.patch.yml`
 * without swallowing neighbouring operations, comments, or nested ids.
 */
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const TOP_LEVEL_ITEM_RE = /^-(?:\s|$)/
const TOP_LEVEL_KEY_RE = /^-\s+([A-Za-z_][\w-]*)\s*:/

/** Strip a trailing `# comment` that is not inside quotes. */
export function stripYamlTrailingComment(line) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle) {
      if (line[i - 1] !== '\\') inDouble = !inDouble
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) return line.slice(0, i)
    }
  }
  return line
}

/**
 * Split a cordis.patch.yml into top-level list items.
 * An item starts at a column-0 `- ` line and runs until the next column-0 `- ` line,
 * so nested `id:` keys, comments and other patch operations are never swallowed.
 * Leading comment / blank lines right before an item stay attached to the preceding
 * block (or preamble) and are separated cleanly from item body when copying.
 */
export function splitTopLevelItems(rawText) {
  const lines = String(rawText ?? '').split(/\r?\n/)
  const items = []
  let current = null
  for (const line of lines) {
    if (TOP_LEVEL_ITEM_RE.test(line)) {
      if (current) items.push(current)
      current = { lines: [line] }
    } else if (current) {
      current.lines.push(line)
    } else {
      if (items.length === 0) {
        if (!items.preamble) items.preamble = []
        items.preamble.push(line)
      }
    }
  }
  if (current) items.push(current)
  return { items, preamble: items.preamble || [], lines }
}

/**
 * Strip trailing blank lines and column-0 comment lines belonging to the NEXT item
 * when copying an item body from desktop -> acp, while returning those trailing lines
 * so the target item's own trailing comments can be preserved in place.
 */
function splitTrailingTrailer(lines) {
  let end = lines.length
  while (end > 1) {
    const trimmed = lines[end - 1].trim()
    if (trimmed === '' || /^#/.test(lines[end - 1])) {
      end -= 1
    } else {
      break
    }
  }
  return {
    body: lines.slice(0, end),
    trailer: lines.slice(end),
  }
}

/**
 * Read the plugin row id of a top-level item.
 * Supports BOTH real DSH formats:
 *   1. Shorthand patch item: `- id: llm-pi-ai`
 *   2. Explicit op wrapper:  `- override:\n  id: llm-pi-ai` (or `- update:`)
 */
export function itemRowId(item) {
  const first = item.lines[0] || ''
  const inlineMatch = /^-\s+id\s*:\s*(.+)$/.exec(first)
  if (inlineMatch) {
    const value = stripYamlTrailingComment(inlineMatch[1]).trim().replace(/^['"]|['"]$/g, '')
    if (value) return value
  }
  let inConfigBlock = false
  let configIndent = 0
  for (let i = 1; i < item.lines.length; i += 1) {
    const line = item.lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.match(/^\s*/)?.[0].length ?? 0
    if (inConfigBlock) {
      if (indent > configIndent) continue
      inConfigBlock = false
    }
    if ((indent === 2 || indent === 4) && /^\s*(?:config|data|meta)\s*:/i.test(line)) {
      inConfigBlock = true
      configIndent = indent
      continue
    }
    if (indent !== 2 && indent !== 4) continue
    const m = /^\s{2,4}id\s*:\s*(.+)$/.exec(line)
    if (!m) continue
    const value = stripYamlTrailingComment(m[1]).trim().replace(/^['"]|['"]$/g, '')
    if (value) return value
  }
  return ''
}

export function itemOp(item) {
  const m = TOP_LEVEL_KEY_RE.exec(item.lines[0] || '')
  return m ? m[1] : ''
}

function isPatchableOp(op) {
  return op === 'id' || op === 'override' || op === 'update'
}

function findLastPatchable(items, id) {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]
    if (itemRowId(it) === id && isPatchableOp(itemOp(it))) return it
  }
  return null
}

function atomicWriteText(filePath, content) {
  const tmp = `${filePath}.tmp-${randomUUID()}`
  try {
    writeFileSync(tmp, content, 'utf8')
    let lastRenameErr = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmp, filePath)
        lastRenameErr = null
        break
      } catch (err) {
        lastRenameErr = err
        if (process.platform !== 'win32' || !/EPERM|EBUSY|EACCES/i.test(String(err?.code || ''))) break
      }
    }
    if (lastRenameErr) throw lastRenameErr
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
    throw err
  }
}

function readJsonOrNull(filePath) {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function extractPatchRowIds(patchText) {
  const ids = []
  for (const line of String(patchText ?? '').split(/\r?\n/)) {
    const clean = stripYamlTrailingComment(line)
    const m = /^\s*(?:-\s+)?id\s*:\s*(.+)$/.exec(clean)
    if (!m) continue
    const val = m[1].trim().replace(/^['"]|['"]$/g, '')
    if (val && !ids.includes(val)) ids.push(val)
  }
  return ids
}

function isModelProviderPluginPkg(pkgName, pkgJson) {
  if (!pkgName || !pkgJson || typeof pkgJson !== 'object') return false
  if (pkgName.startsWith('@deepseek-ai/') || pkgName === 'dsh-acp-hub') return false
  const keywords = Array.isArray(pkgJson.keywords)
    ? pkgJson.keywords.map(k => String(k).toLowerCase())
    : []
  const byKeyword = keywords.includes('model-provider')
    || keywords.includes('llm-provider')
    || keywords.includes('llm')
  const byName = /^dsh-(?:llm|connect)-/i.test(pkgName)
  if (!byKeyword && !byName) return false
  // Must expose a bundle patch or main entry so acp profile can load it cleanly.
  return Boolean(pkgJson?.dsh?.bundle?.patch || pkgJson?.main)
}

/**
 * Inspect `~/.dsh/profiles/desktop/package.json` and discover third-party model-provider
 * bundle plugins (such as `dsh-connect-workbuddy`) installed in the desktop profile.
 */
export function detectDesktopModelProviderPlugins(homeDir = null) {
  const root = homeDir || process.env.DSH_HOME || join(homedir(), '.dsh')
  const desktopDir = join(root, 'profiles', 'desktop')
  const desktopPkg = readJsonOrNull(join(desktopDir, 'package.json'))
  const bundles = Array.isArray(desktopPkg?.dsh?.profile?.bundles) ? desktopPkg.dsh.profile.bundles : []
  const found = []
  for (const rawName of bundles) {
    const pkgName = String(rawName || '').trim()
    if (!pkgName || pkgName.startsWith('@deepseek-ai/') || pkgName === 'dsh-acp-hub') continue
    const pkgDir = join(desktopDir, 'node_modules', ...pkgName.split('/'))
    const pkgJson = readJsonOrNull(join(pkgDir, 'package.json'))
    if (!isModelProviderPluginPkg(pkgName, pkgJson)) continue
    // Resolve through pnpm/npm links so the acp profile links to the real package directory
    // (plain realpathSync does NOT resolve Windows junctions).
    const resolvedDir = resolveRealPathOrNull(pkgDir) || pkgDir
    let rowIds = []
    const patchRel = typeof pkgJson?.dsh?.bundle?.patch === 'string' ? pkgJson.dsh.bundle.patch : ''
    if (patchRel) {
      const patchFile = join(resolvedDir, patchRel)
      if (existsSync(patchFile)) {
        try { rowIds = extractPatchRowIds(readFileSync(patchFile, 'utf8')) } catch {}
      }
    }
    if (rowIds.length === 0) rowIds = [pkgName]
    found.push({ pkgName, packageDir: resolvedDir, rowIds })
  }
  return found
}

/**
 * Compare two filesystem paths the way the current platform does (Windows is case-insensitive).
 */
function normalizePathForCompare(p) {
  const s = String(p ?? '').replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? s.toLowerCase() : s
}

/**
 * `fs.realpathSync.native` resolves Windows reparse points (junctions), while the JS
 * implementation of `realpathSync` returns the link path itself. Always prefer `.native`.
 */
function resolveRealPathOrNull(p) {
  try {
    const fn = typeof realpathSync?.native === 'function' ? realpathSync.native : realpathSync
    return fn(p)
  } catch {
    return null
  }
}

/**
 * True when `p` is a link this module manages (POSIX symlink, Windows symlink OR Windows junction).
 *
 * Node cannot report Windows junctions through the usual APIs:
 *   - `lstat().isSymbolicLink()` is `false` (and `lstat` actually follows the junction),
 *   - `readlinkSync()` throws `EINVAL`,
 *   - `realpathSync()` (JS impl) returns the link path instead of the target.
 * Only `realpathSync.native()` resolves them, so a path is a reparse point when its native
 * realpath differs from "<native realpath of parent>/<basename>".
 */
/**
 * Detect a dangling Windows junction via its parent's dirent list.
 * On Windows, `lstatSync(danglingJunction)` throws `ENOENT`, yet the entry still occupies the
 * path (making `symlinkSync` fail with `EEXIST`). `readdirSync(parent, { withFileTypes: true })`
 * inspects `FILE_ATTRIBUTE_REPARSE_POINT` directly and reports `isSymbolicLink() === true`.
 */
function isDanglingLinkPath(p) {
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

function isLinkPath(p) {
  let st
  try {
    st = lstatSync(p)
  } catch (err) {
    return err?.code === 'ENOENT' ? isDanglingLinkPath(p) : false
  }
  if (st.isSymbolicLink()) return true
  if (!st.isDirectory()) return false
  const resolved = resolveRealPathOrNull(p)
  if (!resolved) {
    // Dangling reparse point (target deleted): stat() following the link fails with ENOENT.
    try {
      statSync(p)
      return false
    } catch (err) {
      return err?.code === 'ENOENT'
    }
  }
  const parentResolved = resolveRealPathOrNull(dirname(p))
  if (!parentResolved) return false
  const expected = join(parentResolved, basename(p))
  return normalizePathForCompare(resolved) !== normalizePathForCompare(expected)
}

/**
 * Remove a symlink / junction WITHOUT touching the link target.
 * Windows junctions are directory reparse points: `unlinkSync` fails with EPERM, while
 * `rmdirSync` detaches only the link and leaves the target tree intact.
 */
function removeLinkPath(p) {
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

function ensureNodeModulesLink(acpNodeModules, pkgName, targetDir) {
  const linkPath = join(acpNodeModules, ...pkgName.split('/'))
  let exists = false
  try {
    lstatSync(linkPath)
    exists = true
  } catch (err) {
    // A dangling Windows junction makes lstatSync throw ENOENT while still occupying the path.
    if (err?.code === 'ENOENT' && isDanglingLinkPath(linkPath)) exists = true
  }
  if (exists) {
    // Never clobber a real user-managed directory.
    if (!isLinkPath(linkPath)) return false
    const linkReal = resolveRealPathOrNull(linkPath)
    const targetReal = resolveRealPathOrNull(targetDir)
    if (linkReal && targetReal && normalizePathForCompare(linkReal) === normalizePathForCompare(targetReal)) {
      return false
    }
    // Stale or dangling link (plugin moved / reinstalled elsewhere) -> replace it.
    if (!removeLinkPath(linkPath)) return false
  }
  mkdirSync(dirname(linkPath), { recursive: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    symlinkSync(targetDir, linkPath, linkType)
  } catch (err) {
    // Lost a race with another writer (e.g. pnpm/npm install) -> accept an equivalent link.
    const linkReal = resolveRealPathOrNull(linkPath)
    const targetReal = resolveRealPathOrNull(targetDir)
    if (isLinkPath(linkPath) && linkReal && targetReal
      && normalizePathForCompare(linkReal) === normalizePathForCompare(targetReal)) {
      return false
    }
    throw err
  }
  return true
}

function removeNodeModulesLink(acpNodeModules, pkgName) {
  const linkPath = join(acpNodeModules, ...pkgName.split('/'))
  if (!isLinkPath(linkPath)) return false
  return removeLinkPath(linkPath)
}

/**
 * Mirror third-party model-provider bundle plugins from `desktop/package.json` into
 * `acp/package.json` + `acp/node_modules` (via junction/symlink) so `dsh-acp` subprocesses
 * can execute models provided by plugins like `dsh-connect-workbuddy`.
 */
export function syncModelProviderBundlesToAcp(homeDir = null) {
  const root = homeDir || process.env.DSH_HOME || join(homedir(), '.dsh')
  const acpDir = join(root, 'profiles', 'acp')
  const acpPkgPath = join(acpDir, 'package.json')
  const acpPkg = readJsonOrNull(acpPkgPath)
  if (!acpPkg) {
    return { changed: false, syncedBundles: [], removedBundles: [], activeRowIds: [], removedRowIds: [] }
  }

  const detected = detectDesktopModelProviderPlugins(root)
  const detectedNames = new Set(detected.map(d => d.pkgName))
  const prevSyncedBundles = Array.isArray(acpPkg?.dsh?.acpHubSyncedBundles)
    ? acpPkg.dsh.acpHubSyncedBundles.map(String)
    : []
  const prevSyncedRowIds = Array.isArray(acpPkg?.dsh?.acpHubSyncedRowIds)
    ? acpPkg.dsh.acpHubSyncedRowIds.map(String)
    : []

  const acpNodeModules = join(acpDir, 'node_modules')
  let linkChanged = false
  const syncedBundles = []
  const removedBundles = []
  const activeRowIds = []

  if (!acpPkg.dependencies || typeof acpPkg.dependencies !== 'object') acpPkg.dependencies = {}
  if (!acpPkg.dsh || typeof acpPkg.dsh !== 'object') acpPkg.dsh = {}
  if (!acpPkg.dsh.profile || typeof acpPkg.dsh.profile !== 'object') acpPkg.dsh.profile = {}
  const bundles = Array.isArray(acpPkg.dsh.profile.bundles) ? [...acpPkg.dsh.profile.bundles] : []

  for (const plugin of detected) {
    if (ensureNodeModulesLink(acpNodeModules, plugin.pkgName, plugin.packageDir)) {
      linkChanged = true
    }
    if (!bundles.includes(plugin.pkgName)) bundles.push(plugin.pkgName)
    const linkSpec = `link:${plugin.packageDir.replace(/\\/g, '/')}`
    if (acpPkg.dependencies[plugin.pkgName] !== linkSpec) {
      acpPkg.dependencies[plugin.pkgName] = linkSpec
    }
    syncedBundles.push(plugin.pkgName)
    for (const rid of plugin.rowIds) {
      if (!activeRowIds.includes(rid)) activeRowIds.push(rid)
    }
  }

  for (const oldPkg of prevSyncedBundles) {
    if (detectedNames.has(oldPkg)) continue
    removedBundles.push(oldPkg)
    const idx = bundles.indexOf(oldPkg)
    if (idx !== -1) bundles.splice(idx, 1)
    delete acpPkg.dependencies[oldPkg]
    if (removeNodeModulesLink(acpNodeModules, oldPkg)) linkChanged = true
  }

  const removedRowIds = prevSyncedRowIds.filter(rid => !activeRowIds.includes(rid))
  acpPkg.dsh.profile.bundles = bundles
  if (syncedBundles.length > 0) acpPkg.dsh.acpHubSyncedBundles = syncedBundles
  else delete acpPkg.dsh.acpHubSyncedBundles
  if (activeRowIds.length > 0) acpPkg.dsh.acpHubSyncedRowIds = activeRowIds
  else delete acpPkg.dsh.acpHubSyncedRowIds

  const nextJson = `${JSON.stringify(acpPkg, null, 2)}\n`
  const prevRaw = readFileSync(acpPkgPath, 'utf8').replace(/\r\n/g, '\n')
  const pkgChanged = nextJson !== prevRaw
  if (pkgChanged) {
    atomicWriteText(acpPkgPath, nextJson)
  }

  return {
    changed: pkgChanged || linkChanged,
    syncedBundles,
    removedBundles,
    activeRowIds,
    removedRowIds,
  }
}

export function syncDesktopModelsToAcpProfile(homeDir = null, onChanged = null) {
  const root = homeDir || process.env.DSH_HOME || join(homedir(), '.dsh')
  const desktopPatchPath = join(root, 'profiles', 'desktop', 'cordis.patch.yml')
  const acpPatchPath = join(root, 'profiles', 'acp', 'cordis.patch.yml')
  if (!existsSync(desktopPatchPath) || !existsSync(acpPatchPath)) {
    return {
      synced: false,
      changed: false,
      reason: 'desktop 或 acp profile 的 cordis.patch.yml 不存在',
    }
  }

  // First mirror any installed third-party model-provider bundle plugins (e.g. dsh-connect-workbuddy).
  const bundleSync = syncModelProviderBundlesToAcp(root)

  const desktopRaw = readFileSync(desktopPatchPath, 'utf8')
  const acpRaw = readFileSync(acpPatchPath, 'utf8')
  const desktopDoc = splitTopLevelItems(desktopRaw)
  const acpDoc = splitTopLevelItems(acpRaw)

  const TARGETS = Array.from(new Set([
    'llm-pi-ai',
    'llm-deepseek',
    ...bundleSync.activeRowIds,
    ...bundleSync.removedRowIds,
  ]))
  const syncedIds = []
  const removedIds = []
  const missing = []
  const nextItems = []

  for (const item of acpDoc.items) {
    const id = itemRowId(item)
    const op = itemOp(item)
    if (!id || !TARGETS.includes(id) || !isPatchableOp(op)) {
      nextItems.push(item.lines)
      continue
    }
    const isRemovedPlugin = bundleSync.removedRowIds.includes(id)
    const src = isRemovedPlugin ? null : findLastPatchable(desktopDoc.items, id)
    if (!src) {
      // Desktop removed this LLM override block or uninstalled the plugin -> drop the stale copy in acp.
      missing.push(id)
      if (!removedIds.includes(id)) removedIds.push(id)
      const { trailer: dstTrailer } = splitTrailingTrailer(item.lines)
      if (dstTrailer.some(line => line.trim() !== '')) {
        if (nextItems.length > 0) nextItems[nextItems.length - 1] = [...nextItems[nextItems.length - 1], ...dstTrailer]
      }
      continue
    }
    if (!syncedIds.includes(id)) syncedIds.push(id)
    const { body: srcBody } = splitTrailingTrailer(src.lines)
    const { trailer: dstTrailer } = splitTrailingTrailer(item.lines)
    nextItems.push([...srcBody, ...dstTrailer])
  }

  for (const targetId of TARGETS) {
    if (bundleSync.removedRowIds.includes(targetId)) continue
    if (syncedIds.includes(targetId) || missing.includes(targetId)) continue
    const already = acpDoc.items.some(it => itemRowId(it) === targetId && isPatchableOp(itemOp(it)))
    if (already) continue
    const src = findLastPatchable(desktopDoc.items, targetId)
    if (src) {
      const { body: srcBody } = splitTrailingTrailer(src.lines)
      nextItems.push(srcBody)
      syncedIds.push(targetId)
    }
  }

  const preamble = (acpDoc.preamble || []).filter(Boolean)
  const rebuilt = [
    ...preamble,
    ...nextItems.map(lines => lines.join('\n')),
  ].join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'

  const normalize = (t) => String(t ?? '').replace(/\r\n/g, '\n').trim()
  const patchChanged = normalize(rebuilt) !== normalize(acpRaw)
  if (patchChanged) {
    atomicWriteText(acpPatchPath, rebuilt)
  }
  const changed = patchChanged || bundleSync.changed
  if (changed && typeof onChanged === 'function') {
    try { onChanged() } catch {}
  }
  return {
    synced: syncedIds.length > 0 || removedIds.length > 0 || bundleSync.syncedBundles.length > 0 || bundleSync.removedBundles.length > 0,
    changed,
    syncedIds,
    removedIds,
    syncedBundles: bundleSync.syncedBundles,
    removedBundles: bundleSync.removedBundles,
    missing,
    desktopPatchPath,
    acpPatchPath,
  }
}

function yamlScalar(val) {
  const s = String(val)
  return /^[A-Za-z0-9._/@:+-]+$/.test(s) ? s : JSON.stringify(s)
}

function parseAllowedModelsFromItem(lines) {
  const routes = []
  let inAllowed = false
  let allowedIndent = -1
  let cur = null
  for (const line of lines) {
    const clean = stripYamlTrailingComment(line)
    const trimmed = clean.trim()
    if (!trimmed) continue
    const indent = line.match(/^\s*/)?.[0].length ?? 0
    if (!inAllowed) {
      if (/^\s*allowedModels\s*:/.test(clean)) {
        inAllowed = true
        allowedIndent = indent
      }
      continue
    }
    if (indent <= allowedIndent) {
      if (cur?.provider && cur?.model) routes.push(cur)
      cur = null
      break
    }
    const pm = /^\s*-\s+provider\s*:\s*(.+)$/.exec(clean)
    if (pm) {
      if (cur?.provider && cur?.model) routes.push(cur)
      cur = { provider: pm[1].trim().replace(/^['"]|['"]$/g, ''), model: '' }
      continue
    }
    const pm2 = /^\s*provider\s*:\s*(.+)$/.exec(clean)
    if (pm2 && cur) {
      cur.provider = pm2[1].trim().replace(/^['"]|['"]$/g, '')
      continue
    }
    const mm = /^\s*(?:-\s+)?model\s*:\s*(.+)$/.exec(clean)
    if (mm) {
      if (!cur) cur = { provider: '', model: '' }
      cur.model = mm[1].trim().replace(/^['"]|['"]$/g, '')
    }
  }
  if (cur?.provider && cur?.model) routes.push(cur)
  return routes
}

/**
 * Synchronize DSH native `subagent-model-selection-settings.config.allowedModels` inside
 * `~/.dsh/profiles/desktop/cordis.patch.yml` to mirror the live set of `{ provider, model }`
 * routes available in the host LLM registry. Strictly idempotent; never touches the block
 * if `enabled: false` or if `routes` is empty.
 *
 * `options.keepProviders` lists provider ids whose live enumeration failed or came back
 * empty (offline plugin, expired credentials, transient network error). Routes that already
 * exist in the patch for those providers are PRESERVED instead of being deleted, so a
 * temporarily unavailable provider can never wipe its models out of the subagent whitelist.
 */
export function syncSubagentAllowedModelsInPatch(homeDir = null, routes = [], options = {}) {
  const root = homeDir || process.env.DSH_HOME || join(homedir(), '.dsh')
  const desktopPatchPath = join(root, 'profiles', 'desktop', 'cordis.patch.yml')
  if (!existsSync(desktopPatchPath)) {
    return { synced: false, changed: false, reason: 'desktop cordis.patch.yml 不存在' }
  }
  const keepProviders = new Set(
    (Array.isArray(options?.keepProviders) ? options.keepProviders : [])
      .map(v => String(v ?? '').trim())
      .filter(Boolean),
  )
  const dedup = new Map()
  for (const r of Array.isArray(routes) ? routes : []) {
    const provider = String(r?.provider ?? '').trim()
    const model = String(r?.model ?? '').trim()
    if (!provider || !model) continue
    dedup.set(`${provider}\u0000${model}`, { provider, model })
  }
  const liveRoutes = Array.from(dedup.values())
  if (liveRoutes.length === 0) {
    return { synced: false, changed: false, reason: '无可用模型路由' }
  }

  const raw = readFileSync(desktopPatchPath, 'utf8')
  const doc = splitTopLevelItems(raw)
  const targetIdx = doc.items.findIndex(it => itemRowId(it) === 'subagent-model-selection-settings' && isPatchableOp(itemOp(it)))
  if (targetIdx === -1) {
    return { synced: false, changed: false, reason: '未配置 subagent-model-selection-settings' }
  }
  const item = doc.items[targetIdx]
  const { body, trailer } = splitTrailingTrailer(item.lines)
  const isDisabled = body.some(line => /^\s*enabled\s*:\s*false\b/i.test(stripYamlTrailingComment(line)))
  if (isDisabled) {
    return { synced: false, changed: false, reason: 'subagent-model-selection-settings 已关闭' }
  }

  const prevRoutes = parseAllowedModelsFromItem(body)
  const routeKey = (r) => `${r.provider}\u0000${r.model}`

  // Live routes + previously configured routes of providers that could not be enumerated now.
  const merged = new Map()
  for (const r of liveRoutes) merged.set(routeKey(r), r)
  let preserved = 0
  if (keepProviders.size > 0) {
    for (const r of prevRoutes) {
      if (!keepProviders.has(r.provider)) continue
      const key = routeKey(r)
      if (merged.has(key)) continue
      merged.set(key, { provider: r.provider, model: r.model })
      preserved += 1
    }
  }
  const normalized = Array.from(merged.values()).sort((a, b) =>
    a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  )

  const prevKeys = new Set(prevRoutes.map(routeKey))
  const nextKeys = new Set(normalized.map(routeKey))
  const added = normalized.filter(r => !prevKeys.has(routeKey(r)))
  const removed = prevRoutes.filter(r => !nextKeys.has(routeKey(r)))
  if (added.length === 0 && removed.length === 0 && prevRoutes.length === normalized.length) {
    return { synced: true, changed: false, total: normalized.length, added: 0, removed: 0, preserved }
  }

  const allowedStart = body.findIndex(line => /^\s*allowedModels\s*:/.test(stripYamlTrailingComment(line)))
  const baseIndent = allowedStart >= 0 ? (body[allowedStart].match(/^\s*/)?.[0] ?? '    ') : '    '
  const itemIndent = `${baseIndent}  `
  const subIndent = `${itemIndent}  `
  const renderedAllowed = [
    `${baseIndent}allowedModels:`,
    ...normalized.flatMap(r => [
      `${itemIndent}- provider: ${yamlScalar(r.provider)}`,
      `${subIndent}model: ${yamlScalar(r.model)}`,
    ]),
  ]

  let nextBody
  if (allowedStart >= 0) {
    let allowedEnd = allowedStart + 1
    while (allowedEnd < body.length) {
      const l = body[allowedEnd]
      const t = stripYamlTrailingComment(l).trim()
      if (t) {
        const ind = l.match(/^\s*/)?.[0].length ?? 0
        if (ind <= baseIndent.length) break
      }
      allowedEnd += 1
    }
    nextBody = [...body.slice(0, allowedStart), ...renderedAllowed, ...body.slice(allowedEnd)]
  } else {
    nextBody = [...body, ...renderedAllowed]
  }

  const nextItems = doc.items.map((it, i) => (i === targetIdx ? [...nextBody, ...trailer] : it.lines))
  const preamble = (doc.preamble || []).filter(Boolean)
  const rebuilt = [
    ...preamble,
    ...nextItems.map(lines => lines.join('\n')),
  ].join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'

  atomicWriteText(desktopPatchPath, rebuilt)
  return {
    synced: true,
    changed: true,
    total: normalized.length,
    added: added.length,
    removed: removed.length,
    preserved,
  }
}

/**
 * Watch `~/.dsh/profiles/desktop/{cordis.patch.yml,package.json}` (via parent dir so atomic
 * rename saves keep firing on Windows/macOS/Linux) and automatically sync both built-in LLM
 * configs and third-party model-provider plugins into `~/.dsh/profiles/acp/`.
 */
export function watchDesktopModelsSync({
  homeDir = null,
  onSynced = null,
  logger = null,
  debounceMs = 250,
} = {}) {
  const root = homeDir || process.env.DSH_HOME || join(homedir(), '.dsh')
  const desktopDir = join(root, 'profiles', 'desktop')
  const desktopPatchPath = join(desktopDir, 'cordis.patch.yml')
  const desktopPkgPath = join(desktopDir, 'package.json')
  let closed = false
  let timer = null
  let watcher = null
  let lastStatSig = ''

  const readStatSig = () => {
    const sigOf = (p) => {
      try {
        const st = statSync(p)
        return `${st.mtimeMs}:${st.size}`
      } catch {
        return ''
      }
    }
    return `${sigOf(desktopPatchPath)}|${sigOf(desktopPkgPath)}`
  }

  const runSync = (reason = 'watch') => {
    if (closed) return null
    const sig = readStatSig()
    if (reason === 'watch' && sig && sig === lastStatSig) return null
    lastStatSig = sig
    try {
      const res = syncDesktopModelsToAcpProfile(root)
      if (res.changed) {
        logger?.info?.(`acp-hub: auto-synced desktop models to acp profile (${reason}; synced=${(res.syncedIds || []).join(',') || '-'}, bundles=${(res.syncedBundles || []).join(',') || '-'}, removed=${(res.removedIds || []).join(',') || '-'})`)
        try { onSynced?.(res, reason) } catch {}
      }
      return res
    } catch (err) {
      logger?.warn?.(`acp-hub: auto-sync desktop models failed (${reason}): ${String(err?.message ?? err)}`)
      return null
    }
  }

  // Initial startup sync so changes made while DSH was closed or plugin was disabled are picked up immediately.
  runSync('startup')

  if (existsSync(desktopDir)) {
    try {
      watcher = watch(desktopDir, { persistent: false }, (_eventType, filename) => {
        if (closed) return
        if (filename) {
          const name = String(filename).toLowerCase()
          if (name !== 'cordis.patch.yml' && name !== 'package.json') return
        }
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          runSync('watch')
        }, Math.max(50, Number(debounceMs) || 250))
        timer?.unref?.()
      })
      watcher?.on?.('error', (err) => {
        logger?.warn?.(`acp-hub: desktop profile watcher error: ${String(err?.message ?? err)}`)
      })
      watcher?.unref?.()
    } catch (err) {
      logger?.warn?.(`acp-hub: failed to watch ${desktopDir}: ${String(err?.message ?? err)}`)
    }
  }

  return {
    syncNow: (reason = 'manual') => runSync(reason),
    dispose() {
      closed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      try { watcher?.close?.() } catch {}
      watcher = null
    },
  }
}
