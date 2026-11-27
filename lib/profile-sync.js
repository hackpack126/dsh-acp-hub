/**
 * Desktop -> ACP Profile Model Config Sync.
 * Safely copies top-level `llm-pi-ai` and `llm-deepseek` patch items from
 * `~/.dsh/profiles/desktop/cordis.patch.yml` to `~/.dsh/profiles/acp/cordis.patch.yml`
 * without swallowing neighbouring operations, comments, or nested ids.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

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
  const desktopRaw = readFileSync(desktopPatchPath, 'utf8')
  const acpRaw = readFileSync(acpPatchPath, 'utf8')
  const desktopDoc = splitTopLevelItems(desktopRaw)
  const acpDoc = splitTopLevelItems(acpRaw)

  const TARGETS = ['llm-pi-ai', 'llm-deepseek']
  const syncedIds = []
  const missing = []
  const nextItems = []

  for (const item of acpDoc.items) {
    const id = itemRowId(item)
    const op = itemOp(item)
    if (!id || !TARGETS.includes(id) || !isPatchableOp(op)) {
      nextItems.push(item.lines)
      continue
    }
    const src = findLastPatchable(desktopDoc.items, id)
    if (!src) {
      missing.push(id)
      nextItems.push(item.lines)
      continue
    }
    if (!syncedIds.includes(id)) syncedIds.push(id)
    const { body: srcBody } = splitTrailingTrailer(src.lines)
    const { trailer: dstTrailer } = splitTrailingTrailer(item.lines)
    nextItems.push([...srcBody, ...dstTrailer])
  }

  for (const targetId of TARGETS) {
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
  const changed = normalize(rebuilt) !== normalize(acpRaw)
  if (changed) {
    const tmp = `${acpPatchPath}.tmp-${randomUUID()}`
    try {
      writeFileSync(tmp, rebuilt, 'utf8')
      let lastRenameErr = null
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          renameSync(tmp, acpPatchPath)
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
    if (typeof onChanged === 'function') {
      try { onChanged() } catch {}
    }
  }
  return {
    synced: syncedIds.length > 0,
    changed,
    syncedIds,
    missing,
    desktopPatchPath,
    acpPatchPath,
  }
}
