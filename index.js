/**
 * dsh-acp-hub v0.8.1
 *
 * Observable ACP delegation hub for DeepSeek Harness:
 * - Configurable same-session continuation (`allowResume`: strict clean-slate isolation when off;
 *   autonomous per-task continuation vs fresh-session judgment when on, plus direct follow-up inside
 *   `session-acp-*` child panes).
 * - Exact per-step & per-turn DSH `TurnUsagePanel` + `SessionProjectionCache` accounting
 *   (`uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `reasoningTokens`,
 *   `request/context` `contextWindow`) with ZCode & MiniMax SQLite per-step attribution and parallel tool-call safety.
 * - Dynamic multi-source session MCP discovery (live DSH Host Loader + `cordis.patch.yml` + 7-family
 *   per-agent native MCP configs) with strict secret redaction and native-enabled lock & skip linkage.
 * - Collapsible low-frequency launch drawer + unified POSIX `commandLine` parser, `Magpie.app` native
 *   desktop launcher, and 4-layer DSH upgrade hardening (`safeAppendEvent`, `DockErrorBoundary`,
 *   relaxed `engines.dsh`, and `runHostContractSmokeTest`).
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { client as createAcpClientApp, methods, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { buildContextBridge, clipText, extractTextFromContent, formatCarryoverForkPrefix, formatContextBridgePrefix } from './lib/context-bridge.js'
import { createCheckpointService, runGitSync } from './lib/checkpoints.js'
import { createWorktreeService } from './lib/worktree.js'
import {
  syncDesktopModelsToAcpProfile as syncDesktopModelsToAcpProfileImpl,
  syncSubagentAllowedModelsInPatch,
  watchDesktopModelsSync,
} from './lib/profile-sync.js'
import {
  DEFAULT_QUOTA_POLICY,
  classifyQuotaExhaustedError,
  createQuotaService,
  normalizeQuotaPolicy,
  parseAntigravityQuotaOutput,
} from './lib/quota.js'
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  createNotifierService,
  normalizeNotificationSettings,
  validateHttpUrl,
} from './lib/notifier.js'
import {
  SETTLEMENT_DEFAULTS,
  buildBatchNotice,
  buildSettlementNotice,
  decideClosingReport,
  formatBridgeDigest,
  normalizeSettlement,
  resolveSessionTurnsDir,
  spillClosingReport,
  withDeadline,
} from './lib/settlement.js'
import {
  closeAllSseSubscribers,
  deriveSessionTitleFromPrompt,
  emitHubEvent,
  getHubEventSeq,
  isBoilerplateSessionTitle,
  subscribeHubEvents,
} from './lib/sse-hub.js'

export {
  buildContextBridge,
  formatContextBridgePrefix,
  formatCarryoverForkPrefix,
  subscribeHubEvents,
  emitHubEvent,
  closeAllSseSubscribers,
  deriveSessionTitleFromPrompt,
  isBoilerplateSessionTitle,
  parseAntigravityQuotaOutput,
  createQuotaService,
  classifyQuotaExhaustedError,
  normalizeQuotaPolicy,
  normalizeNotificationSettings,
  createNotifierService,
}

/**
 * Active settlement policy. Replaced on every `apply()` so a profile reload
 * re-reads `config.settlement` instead of keeping a stale mode.
 */
let activeSettlement = { ...SETTLEMENT_DEFAULTS }
function getSettlementPolicy() {
  return activeSettlement
}

/** childId -> normalized cwd for in-flight runs. */
const activeRunCwds = new Map()
/** normalized cwd -> childIds currently running there. */
const activeCwdRuns = new Map()
/** childIds that shared a cwd with a sibling run during their turn. */
const overlappedRuns = new Set()

function normalizeRunCwd(cwd) {
  const raw = String(cwd ?? '').trim()
  if (!raw) return ''
  let normalized
  try {
    normalized = resolve(raw)
  } catch {
    normalized = raw
  }
  // Windows paths are case-insensitive and may mix separators.
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function trackRunCwd(childId, cwd) {
  const key = normalizeRunCwd(cwd)
  if (!childId || !key) return
  const previous = activeRunCwds.get(childId)
  if (previous && previous !== key) untrackRunCwd(childId)
  activeRunCwds.set(childId, key)
  const peers = activeCwdRuns.get(key) ?? new Set()
  // Mark BOTH sides: the earlier finisher must also learn that a sibling was
  // writing while it ran, otherwise only the later one warns.
  for (const peer of peers) overlappedRuns.add(peer)
  peers.add(childId)
  activeCwdRuns.set(key, peers)
  if (peers.size > 1) overlappedRuns.add(childId)
}

function untrackRunCwd(childId) {
  const key = activeRunCwds.get(childId)
  activeRunCwds.delete(childId)
  overlappedRuns.delete(childId)
  if (!key) return
  const peers = activeCwdRuns.get(key)
  if (!peers) return
  peers.delete(childId)
  if (peers.size === 0) activeCwdRuns.delete(key)
}

function hasConcurrentWorkspaceWriter(childId, cwd) {
  if (overlappedRuns.has(childId)) return true
  const key = normalizeRunCwd(cwd)
  if (!key) return false
  const peers = activeCwdRuns.get(key)
  if (!peers) return false
  for (const otherId of peers) {
    if (otherId !== childId) return true
  }
  return false
}

/**
 * In-flight `batchId` fan-in groups.
 *
 * Memory-only on purpose: after a host restart nothing re-creates a group, so a
 * late child settles as an individual notice instead of vanishing into a group
 * nobody will ever flush.
 */
const pendingBatches = new Map()

function registerBatchExpectation(batchId, windowMs) {
  if (!batchId) return
  const existing = pendingBatches.get(batchId)
  if (existing) {
    existing.expected += 1
    return
  }
  pendingBatches.set(batchId, {
    batchId,
    expected: 1,
    windowMs: Math.max(0, Math.trunc(Number(windowMs) || 0)),
    entries: [],
    parent: null,
    timer: null,
    flushed: false,
    firstSettledAt: 0,
  })
}

/**
 * Undo a registration whose run never started (validation error, spawn failure).
 * Without this the batch waits forever for a member that will never report.
 */
function releaseBatchExpectation(batchId) {
  if (!batchId) return
  const batch = pendingBatches.get(batchId)
  if (!batch) return
  batch.expected -= 1
  if (batch.expected <= 0 && batch.entries.length === 0) {
    if (batch.timer) {
      clearTimeout(batch.timer)
      batch.timer = null
    }
    pendingBatches.delete(batchId)
    return
  }
  if (batch.entries.length >= batch.expected) flushBatch(batch)
}

function flushBatch(batch) {
  if (!batch || batch.flushed) return
  batch.flushed = true
  if (batch.timer) {
    clearTimeout(batch.timer)
    batch.timer = null
  }
  pendingBatches.delete(batch.batchId)
  const parent = batch.parent
  if (!parent) return
  const body = buildBatchNotice({
    batchId: batch.batchId,
    entries: batch.entries,
    expected: batch.expected,
    windowMs: batch.windowMs,
  })
  // The envelope must describe the batch, not assume success: a batch of failures
  // previously reported `completed`.
  const stops = batch.entries.map(entry => String(entry?.stop ?? 'completed'))
  const overallStop = stops.length === 0
    ? 'completed'
    : (stops.every(s => s === 'completed')
      ? 'completed'
      : (stops.every(s => s === 'aborted') ? 'aborted' : 'error'))
  try {
    parent.followup({
      id: makeId('acp-batch'),
      role: 'user',
      content: text(body),
      source: {
        kind: 'subagent-settled',
        form: 'notice',
        summary: `batch ${batch.batchId} ${batch.entries.length}/${batch.expected}`,
        stopReason: overallStop,
        senderSessionId: batch.entries[0]?.childId || '',
      },
    })
  } catch {}
}

function enqueueBatchEntry(batchId, entry, parent) {
  const batch = pendingBatches.get(batchId)
  if (!batch) return false
  batch.parent = parent || batch.parent
  batch.entries.push(entry)
  if (!batch.firstSettledAt) {
    batch.firstSettledAt = Date.now()
    if (batch.windowMs > 0) {
      batch.timer = setTimeout(() => flushBatch(batch), batch.windowMs)
      if (typeof batch.timer?.unref === 'function') batch.timer.unref()
    }
  }
  // `windowMs: 0` means "no hold": flush as soon as this member arrives.
  if (batch.windowMs === 0 || batch.entries.length >= batch.expected) flushBatch(batch)
  return true
}

/** Drop every pending group so a profile reload cannot leave stale timers behind. */
function clearPendingBatches() {
  for (const batch of pendingBatches.values()) {
    if (batch.timer) clearTimeout(batch.timer)
    batch.timer = null
    batch.flushed = true
  }
  pendingBatches.clear()
}

/**
 * Internals exposed for the regression suite only. They are not part of the plugin
 * contract and carry no behaviour of their own.
 */
export const __testing = {
  normalizeRunCwd,
  trackRunCwd,
  untrackRunCwd,
  hasConcurrentWorkspaceWriter,
  activeRunCwds,
  activeCwdRuns,
  overlappedRuns,
  registerBatchExpectation,
  releaseBatchExpectation,
  enqueueBatchEntry,
  flushBatch,
  clearPendingBatches,
  pendingBatches,
  // Declared further down; getters avoid touching them during module initialisation.
  get pendingPermissions() { return pendingPermissions },
  get activeRuns() { return activeRuns },
}

export const name = 'acp-hub'
export const inject = ['tools', 'sessions', 'subprocess', 'connection', 'commands']

const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
const ZCODE_SESSION_ID_RE = /^sess_[A-Za-z0-9_-]+$/
const MINIMAX_SESSION_ID_RE = /^mvs_[A-Za-z0-9_-]+$/
const RESERVED_TOOL_NAMES = new Set([
  'read', 'write', 'edit', 'bash', 'glob', 'grep', 'subagent', 'subagent_fork',
  'delegate_acp', 'list_acp_agents', 'acp_set_model', 'acp_delete_session', 'acp_hibernate',
  'acp_checkpoints', 'acp_inspect', 'acp_fork_session', 'handoff_to_acp', 'handoff_from_acp', 'acp-stop', 'acp-handoff',
  'list_roster_agents', 'delegate_to_roster_agent',
])
const MAX_STORED_SESSIONS = 300

const REASONING_CONFIG_IDS = new Set([
  'reasoning_effort',
  'thinkingEffort',
  'reasoningEffort',
  'thought_level',
  'effort',
])

const MODE_CONFIG_IDS = new Set([
  'mode',
  'permissionMode',
  'approval_policy',
  'approvalMode',
])

const text = value => [{ type: 'text', text: String(value ?? '') }]
const makeId = prefix => `${prefix}-${randomUUID()}`

function dshHomeRoot() {
  const home = process.env.DSH_HOME?.trim()
  return home !== undefined && home.length > 0 ? home : join(homedir(), '.dsh')
}

function hubSettingsPath() {
  return join(dshHomeRoot(), 'acp-hub.json')
}

function hubOpsSettingsPath() {
  return join(dshHomeRoot(), 'acp-hub-ops.json')
}

export function readHubOpsSettings() {
  const doc = readJsonSafe(hubOpsSettingsPath(), {})
  return {
    notifications: normalizeNotificationSettings(doc?.notifications),
    quotaPolicy: normalizeQuotaPolicy(doc?.quotaPolicy),
  }
}

export function writeHubOpsSettings(patch = {}) {
  const cur = readHubOpsSettings()
  const next = {
    version: 1,
    notifications: patch.notifications !== undefined
      ? normalizeNotificationSettings({ ...cur.notifications, ...patch.notifications })
      : cur.notifications,
    quotaPolicy: patch.quotaPolicy !== undefined
      ? normalizeQuotaPolicy({ ...cur.quotaPolicy, ...patch.quotaPolicy })
      : cur.quotaPolicy,
    updatedAt: Date.now(),
  }
  atomicWriteJson(hubOpsSettingsPath(), next)
  return next
}

function legacyMirrorSettingsPath() {
  return join(dshHomeRoot(), 'acp-mirror.json')
}

function hubSessionsPath() {
  return join(dshHomeRoot(), 'acp-hub-sessions.json')
}

function legacyMirrorSessionsPath() {
  return join(dshHomeRoot(), 'acp-mirror-sessions.json')
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmp, filePath)
        lastErr = null
        break
      } catch (err) {
        lastErr = err
        if (process.platform !== 'win32' || !/EPERM|EBUSY|EACCES/i.test(String(err?.code || ''))) break
      }
    }
    if (lastErr) throw lastErr
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
    throw err
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

async function readJsonBody(request) {
  try {
    const parsed = JSON.parse(await request.text())
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/* -------------------------------------------------------------------------- */
/* Rich PATH & Executable Discovery                                           */
/* -------------------------------------------------------------------------- */

function candidateBinDirs() {
  const home = homedir()
  const dirs = [
    join(home, 'agentrelay'),
    join(home, '.minimax-code', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.local', 'bin'),
  ]
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      dirs.push(join(process.env.LOCALAPPDATA, 'agy', 'bin'))
      dirs.push(join(process.env.LOCALAPPDATA, 'Programs', 'agy'))
      // Magpie's standalone Antigravity CLI distribution; it is not always on PATH
      // (the desktop app and the agent shell can inherit different environments).
      dirs.push(join(process.env.LOCALAPPDATA, 'magpie-agy-cli'))
    }
    if (process.env.APPDATA) {
      dirs.push(join(process.env.APPDATA, 'npm'))
    }
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  }
  const nvmDir = join(home, '.nvm', 'versions', 'node')
  try {
    if (existsSync(nvmDir)) {
      const versions = readdirSync(nvmDir).sort().reverse()
      for (const ver of versions) {
        dirs.push(join(nvmDir, ver, 'bin'))
      }
    }
  } catch {}
  const envPath = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean)
  for (const entry of envPath) {
    if (!dirs.includes(entry)) dirs.push(entry)
  }
  return dirs
}

function buildRichEnv(extraEnv = {}, family = '') {
  const richPath = candidateBinDirs().join(delimiter)
  const merged = {
    ...process.env,
    PATH: richPath,
    ...(process.platform === 'win32' ? { Path: richPath } : {}),
    ...extraEnv,
  }
  if (family === 'codex') {
    const configured = typeof merged.CODEX_PATH === 'string' ? merged.CODEX_PATH.trim() : ''
    if (!configured || !isExecutableFile(configured)) {
      const discovered = resolveCodexCliExecutable()
      if (discovered) merged.CODEX_PATH = discovered
    }
  }
  return merged
}

const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat|com)$/i

function isExecutableFile(filePath) {
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return false
    if (process.platform === 'win32') {
      return WIN_EXEC_EXT_RE.test(filePath)
    }
    accessSync(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function expandHome(input) {
  const trimmed = String(input ?? '').trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2))
  return trimmed
}

export function resolveCodexCliExecutable(homeOverride = null) {
  const home = homeOverride || homedir()
  const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex'
  if (process.env.CODEX_PATH && isExecutableFile(process.env.CODEX_PATH)) {
    return process.env.CODEX_PATH
  }
  try {
    const cfgPath = join(home, '.codex', 'config.toml')
    if (existsSync(cfgPath)) {
      const raw = readFileSync(cfgPath, 'utf8')
      const m = /^\s*CODEX_CLI_PATH\s*=\s*['"]([^'"\r\n]+)['"]/m.exec(raw)
      if (m && m[1]) {
        const candidate = m[1].replace(/\\\\/g, '\\')
        if (isExecutableFile(candidate)) return candidate
      }
    }
  } catch {}
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin')
    try {
      if (existsSync(binRoot)) {
        const entries = readdirSync(binRoot)
          .map((name) => {
            const exe = join(binRoot, name, exeName)
            try {
              return isExecutableFile(exe) ? { exe, mtime: statSync(exe).mtimeMs } : null
            } catch {
              return null
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtime - a.mtime)
        if (entries.length > 0) return entries[0].exe
      }
    } catch {}
  }
  return null
}

export function resolveAntigravityExecutable(homeOverride = null) {
  const home = homeOverride || homedir()
  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy'
  if (process.env.AGY_BIN && isExecutableFile(process.env.AGY_BIN)) {
    return process.env.AGY_BIN
  }
  const platformKey = `${process.platform}-${process.arch}`
  const t3Base = join(home, '.t3', 'tools', 'antigravity-acp', platformKey)
  try {
    const activeDoc = readJsonSafe(join(t3Base, 'active.json'), null)
    const releaseId = typeof activeDoc?.releaseId === 'string' ? activeDoc.releaseId.trim() : ''
    if (releaseId) {
      const activeExe = join(t3Base, 'versions', releaseId, exeName)
      if (isExecutableFile(activeExe)) return activeExe
    }
  } catch {}
  try {
    const versionsDir = join(t3Base, 'versions')
    if (existsSync(versionsDir)) {
      const entries = readdirSync(versionsDir)
        .map(name => {
          const exe = join(versionsDir, name, exeName)
          try {
            return isExecutableFile(exe) ? { exe, mtime: statSync(exe).mtimeMs } : null
          } catch {
            return null
          }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime)
      if (entries.length > 0) return entries[0].exe
    }
  } catch {}
  return null
}

const DSH_RESOURCE_LAYOUTS = ['app', 'app.asar', 'app.asar.unpacked']

export function resolveDshResourcePath(entryPath, checkExists = existsSync) {
  const raw = String(entryPath ?? '')
  const match = /^(.*[/\\]resources)[/\\](app\.asar\.unpacked|app\.asar|app)([/\\].+)$/i.exec(raw)
  if (!match) return raw
  const [, resourcesDir, currentLayout, tail] = match
  const relTail = tail.replace(/^[/\\]+/, '')
  if (checkExists(raw)) return raw
  for (const layout of DSH_RESOURCE_LAYOUTS) {
    if (layout.toLowerCase() === currentLayout.toLowerCase()) continue
    const candidate = join(resourcesDir, layout, relTail)
    if (checkExists(candidate)) return candidate
  }
  if (currentLayout.toLowerCase() !== 'app.asar' && !process.versions?.electron) {
    const asarFile = join(resourcesDir, 'app.asar')
    if (checkExists(asarFile)) return join(asarFile, relTail)
  }
  return raw
}

export function resolveDshAcpLaunch(options = {}) {
  const checkExists = options.existsSync || existsSync
  const checkExecutable = options.isExecutableFile || isExecutableFile
  const resourcesPath = options.resourcesPath !== undefined
    ? options.resourcesPath
    : (typeof process.resourcesPath === 'string' ? process.resourcesPath : '')
  const winDefaultDirs = options.winDefaultDirs !== undefined
    ? options.winDefaultDirs
    : (process.platform === 'win32'
      ? [
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness') : '',
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'DeepSeek Harness') : '',
      ].filter(Boolean)
      : [])
  const resourceRoots = [
    resourcesPath,
    ...winDefaultDirs.map(d => join(d, 'resources')),
  ].filter(Boolean)
  const candidateInstallDirs = [
    options.installDir ?? process.env.DSH_INSTALL_DIR ?? '',
    ...resourceRoots.flatMap(resDir =>
      DSH_RESOURCE_LAYOUTS.map(layout => join(resDir, layout, 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))),
  ].filter(Boolean)
  const installDir = candidateInstallDirs.find(dir => checkExists(join(dir, 'lib', 'bin.js'))) || ''
  const dshBin = installDir ? join(installDir, 'lib', 'bin.js') : ''
  const execPath = options.execPath !== undefined ? options.execPath : process.execPath
  const candidateExes = [
    options.nodeExecutable ?? process.env.DSH_NODE_EXECUTABLE ?? '',
    (typeof execPath === 'string' && /deepseek harness/i.test(execPath)) ? execPath : '',
    ...winDefaultDirs.map(d => join(d, 'DeepSeek Harness.exe')),
  ].filter(Boolean)
  const candidateExe = candidateExes.find(exe => checkExecutable(exe)) || ''
  if (candidateExe && dshBin) {
    return {
      command: candidateExe,
      args: [dshBin, '--profile', 'acp'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }
  }
  return {
    command: 'dsh',
    args: ['--profile', 'acp'],
    env: {},
  }
}

export function resolveExecutable(command) {
  const expanded = expandHome(command)
  if (!expanded) return null
  if (expanded === 'agy-auto') {
    return resolveAntigravityExecutable() || resolveExecutable('agy')
  }
  const hasSep = expanded.includes('/') || expanded.includes('\\') || isAbsolute(expanded)
  if (hasSep) {
    if (process.platform === 'win32' && !WIN_EXEC_EXT_RE.test(expanded)) {
      for (const ext of ['.exe', '.com', '.cmd', '.bat']) {
        if (isExecutableFile(expanded + ext)) return expanded + ext
      }
    }
    if (isExecutableFile(expanded)) return expanded
    // Dynamic recovery when a previously saved T3 Antigravity version hash was rotated
    if (/[\\/]\.t3[\\/]tools[\\/]antigravity-acp[\\/]/i.test(expanded)) {
      const refreshed = resolveAntigravityExecutable()
      if (refreshed) return refreshed
    }
    return null
  }
  const winExts = process.platform === 'win32'
    ? (WIN_EXEC_EXT_RE.test(expanded) ? [''] : ['.exe', '.com', '.cmd', '.bat'])
    : ['']
  for (const dir of candidateBinDirs()) {
    for (const ext of winExts) {
      const full = join(dir, expanded + ext)
      if (isExecutableFile(full)) return full
    }
  }
  if (/^agy(?:\.exe)?$/i.test(expanded)) {
    const managed = resolveAntigravityExecutable()
    if (managed) return managed
  }
  return null
}

/**
 * Node 22+ on Windows rejects direct spawn/execFile of `.cmd`/`.bat` shims (CVE-2024-27980).
 * For standard npm-generated `.cmd` shims, unwrap directly to `[node.exe, target.js, ...args]`;
 * for other batch files, wrap with `cmd.exe /d /s /c`.
 */
export function buildSpawnArgv(resolvedCommand, args = []) {
  const argList = (Array.isArray(args) ? args : []).map(arg => (
    typeof arg === 'string' ? resolveDshResourcePath(arg) : arg
  ))
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(resolvedCommand || ''))) {
    try {
      const shimDir = dirname(resolvedCommand)
      const content = readFileSync(resolvedCommand, 'utf8').slice(0, 4096)
      const relMatch = /"%?(?:dp0|~dp0)%?[\\/]([^"\r\n]+?\.(?:m?js|cjs))"/i.exec(content)
      if (relMatch && relMatch[1]) {
        const scriptPath = resolve(shimDir, relMatch[1].replace(/\\/g, sep))
        if (existsSync(scriptPath)) {
          const localNode = join(shimDir, 'node.exe')
          const nodeExe = isExecutableFile(localNode)
            ? localNode
            : (resolveExecutable('node') || (/node\.exe$/i.test(process.execPath) ? process.execPath : ''))
          if (nodeExe) {
            return [nodeExe, scriptPath, ...argList]
          }
        }
      }
    } catch {}
    return [process.env.ComSpec || 'cmd.exe', '/d', '/s', '/c', resolvedCommand, ...argList]
  }
  return [resolvedCommand, ...argList]
}

export function parseCommandLine(raw) {
  const str = String(raw ?? '')
  const tokens = []
  let cur = ''
  let inToken = false
  let quote = null

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]
    if (quote === "'") {
      if (ch === "'") {
        quote = null
      } else {
        cur += ch
      }
    } else if (quote === '"') {
      if (ch === '"') {
        quote = null
      } else if (ch === '\\') {
        if (i + 1 < str.length) {
          const next = str[i + 1]
          if (next === '"' || next === '\\') {
            cur += next
            i += 1
          } else {
            cur += '\\' + next
            i += 1
          }
        } else {
          cur += '\\'
        }
      } else {
        cur += ch
      }
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur)
        cur = ''
        inToken = false
      }
    } else if (ch === "'" || ch === '"') {
      inToken = true
      quote = ch
    } else if (ch === '\\') {
      inToken = true
      if (i + 1 < str.length && (str[i + 1] === '"' || str[i + 1] === "'" || /\s/.test(str[i + 1]))) {
        cur += str[i + 1]
        i += 1
      } else {
        cur += '\\'
      }
    } else {
      inToken = true
      cur += ch
    }
  }

  if (inToken) {
    tokens.push(cur)
  }

  return {
    command: tokens[0] ?? '',
    args: tokens.slice(1),
  }
}

export function formatCommandLine(command, args = []) {
  const cmd = String(command ?? '').trim()
  if (!cmd) return ''
  const quoteToken = (tok) => {
    const s = String(tok ?? '')
    if (s.length === 0 || /[\s"'\\]/.test(s)) {
      return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    }
    return s
  }
  const list = Array.isArray(args) ? args : []
  return [quoteToken(cmd), ...list.map(quoteToken)].join(' ')
}

/* -------------------------------------------------------------------------- */
/* Built-in ACP Presets & Brand Icon Resolution                               */
/* -------------------------------------------------------------------------- */

const DSH_ACP_LAUNCH = resolveDshAcpLaunch()

const PRESET_TEMPLATES = [
  {
    id: 'antigravity',
    name: 'Google Antigravity',
    iconKey: 'antigravity',
    candidates: ['agy-auto', 'agy'],
    args: ['acp'],
    env: {},
    permission: 'allow',
    whenToUse: '调用 Google 官方 Antigravity ACP Agent（Gemini 4 / Claude / GPT-OSS），原生 OAuth 登录，支持会话内热切模型与思考档位。',
    loginHint: '首次使用请在终端运行一次 agy 完成 Google 原生 OAuth 登录（自动动态追踪 T3 托管版 active.json）。',
  },
  {
    id: 'dsh-acp',
    name: 'DSH-ACP',
    iconKey: 'dsh-acp',
    candidates: [DSH_ACP_LAUNCH.command, 'dsh'],
    args: DSH_ACP_LAUNCH.args,
    env: DSH_ACP_LAUNCH.env,
    permission: 'allow',
    whenToUse: '接入本地 DeepSeek Harness ACP profile（含 DeepSeek / Qwen / GLM / Google / AI Studio 全部已配置模型与 acp-plus 工具）。',
    loginHint: '自动复用 ~/.dsh/.credentials.yaml 与 ~/.dsh/profiles/acp/cordis.patch.yml 配置。',
  },
  {
    id: 'zcode',
    name: 'ZCode',
    iconKey: 'zcode',
    candidates: [join(homedir(), 'agentrelay', 'zcode-acp'), 'zcode-acp'],
    args: [],
    permission: 'allow',
    whenToUse: '跨仓库深度检索、复杂实现对照或调用 ZCode 独立工具链执行子任务。',
    loginHint: '请先在 ZCode 客户端登录，本地桥会自动复用现有登录态。',
  },
  {
    id: 'minimax',
    name: 'MiniMax Code',
    iconKey: 'minimax',
    candidates: [join(homedir(), '.minimax-code', 'bin', 'mcode'), 'mcode'],
    args: ['acp'],
    permission: 'allow',
    whenToUse: '异构模型交叉评审（方案/代码多轮 Review）、独立视角排查或委派 MiniMax Code。',
    loginHint: '若提示未登录，请在终端执行 mcode login。',
  },
  {
    id: 'codebuddy',
    name: 'CodeBuddy',
    iconKey: 'codebuddy',
    candidates: ['codebuddy'],
    args: ['--acp'],
    permission: 'allow',
    whenToUse: '委派给腾讯 CodeBuddy / WorkBuddy CLI 独立执行或审查任务。',
    loginHint: '首次使用请在终端运行 codebuddy 完成登录。',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    iconKey: 'opencode',
    candidates: [join(homedir(), '.opencode', 'bin', 'opencode'), 'opencode'],
    args: ['acp'],
    permission: 'allow',
    whenToUse: '调用 OpenCode CLI 及其本地配置的工具链独立完成任务。',
    loginHint: '使用 ~/.config/opencode/opencode.json 中的模型与供应商配置。',
  },
  {
    id: 'codex',
    name: 'Codex',
    iconKey: 'codex',
    candidates: ['codex-acp'],
    args: [],
    permission: 'allow',
    whenToUse: '委派给 OpenAI Codex ACP 执行高难度代码分析、重构或严格推理审查。',
    loginHint: '请在终端运行 codex login 确保认证有效。',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    iconKey: 'claude-code',
    candidates: ['claude-agent-acp'],
    args: [],
    permission: 'allow',
    whenToUse: '委派给 Claude Code ACP 执行独立编码或评审任务。',
    loginHint: '请在终端运行 claude 确保认证有效。',
  },
  {
    id: 'qoder',
    name: 'Qoder',
    iconKey: 'qoder',
    candidates: ['qodercli'],
    args: ['--acp'],
    permission: 'allow',
    whenToUse: '委派给 Qoder CLI 执行独立任务。',
    loginHint: '请确认 qodercli 已安装并登录。',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    iconKey: 'gemini-cli',
    candidates: ['gemini'],
    args: ['--acp'],
    permission: 'allow',
    whenToUse: '委派给 Gemini CLI 执行长上下文检索或分析任务。',
    loginHint: '请在终端运行 gemini 完成认证。',
  },
]

const ICON_FILES = {
  zcode: { file: 'zcode.svg', mime: 'image/svg+xml' },
  minimax: { file: 'minimax.png', mime: 'image/png' },
  mcode: { file: 'minimax.png', mime: 'image/png' },
  codebuddy: { file: 'codebuddy.svg', mime: 'image/svg+xml' },
  workbuddy: { file: 'codebuddy.svg', mime: 'image/svg+xml' },
  codex: { file: 'codex.svg', mime: 'image/svg+xml' },
  claude: { file: 'claude-code.svg', mime: 'image/svg+xml' },
  'claude-code': { file: 'claude-code.svg', mime: 'image/svg+xml' },
  opencode: { file: 'opencode.svg', mime: 'image/svg+xml' },
  gemini: { file: 'gemini-cli.svg', mime: 'image/svg+xml' },
  'gemini-cli': { file: 'gemini-cli.svg', mime: 'image/svg+xml' },
  antigravity: { file: 'google-antigravity.svg', mime: 'image/svg+xml' },
  'dsh-acp': { file: 'dsh-acp.svg', mime: 'image/svg+xml' },
  dsh: { file: 'dsh-acp.svg', mime: 'image/svg+xml' },
  qoder: { file: 'qoder.svg', mime: 'image/svg+xml' },
  kimi: { file: 'kimi-code.svg', mime: 'image/svg+xml' },
}

function inferClientFamily(agentId, spec) {
  const hay = `${agentId ?? ''} ${basename(spec?.command ?? '')} ${spec?.name ?? ''}`.toLowerCase()
  if (hay.includes('antigravity') || hay.includes('agy')) return 'antigravity'
  if (hay.includes('dsh-acp') || hay.includes('deepseek harness') || agentId === 'dsh-acp') return 'dsh-acp'
  if (hay.includes('zcode')) return 'zcode'
  if (hay.includes('minimax') || hay.includes('mcode')) return 'minimax'
  if (hay.includes('codebuddy') || hay.includes('workbuddy')) return 'codebuddy'
  if (hay.includes('opencode')) return 'opencode'
  if (hay.includes('codex')) return 'codex'
  if (hay.includes('claude')) return 'claude'
  if (hay.includes('qoder')) return 'qoder'
  if (hay.includes('gemini')) return 'gemini'
  if (hay.includes('kimi')) return 'kimi'
  return 'generic'
}

function escapeXmlChar(ch) {
  if (ch === '&') return '&amp;'
  if (ch === '<') return '&lt;'
  if (ch === '>') return '&gt;'
  if (ch === '"') return '&quot;'
  if (ch === "'") return '&#39;'
  return ch
}

function monogramSvg(label) {
  const clean = String(label || 'A').trim()
  const firstChar = Array.from(clean)[0] || 'A'
  const glyph = escapeXmlChar(firstChar.toUpperCase())
  const palette = ['#2563EB', '#0891B2', '#7C3AED', '#059669', '#D97706', '#DB2777']
  let hash = 0
  for (let i = 0; i < clean.length; i += 1) hash = (hash * 31 + clean.charCodeAt(i)) >>> 0
  const color = palette[hash % palette.length]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 32 32">
    <rect width="32" height="32" rx="7.2" fill="${color}"/>
    <text x="16" y="21.5" text-anchor="middle" font-family="ui-sans-serif,-apple-system,BlinkMacSystemFont,sans-serif" font-size="16" font-weight="700" fill="#FFFFFF">${glyph}</text>
  </svg>`
}

function serveAgentIcon(agentId, agentsMap) {
  const spec = agentsMap.get(agentId)
  const family = inferClientFamily(agentId, spec)
  const entry = ICON_FILES[agentId] ?? ICON_FILES[family]
  if (entry) {
    try {
      const bytes = readFileSync(new URL(`./icons/${entry.file}`, import.meta.url))
      return new Response(bytes, {
        headers: { 'content-type': entry.mime, 'cache-control': 'public, max-age=300' },
      })
    } catch {}
  }
  return new Response(monogramSvg(spec?.name || agentId || 'A'), {
    headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=300' },
  })
}

/* -------------------------------------------------------------------------- */
/* Read-Only Live Introspection + True Source Resolution & Jump               */
/* -------------------------------------------------------------------------- */

const CLIENT_APP_CANDIDATES = {
  zcode: [
    { name: 'ZCode', path: '/Applications/ZCode.app' },
  ],
  minimax: [
    { name: 'MiniMax Code', path: '/Applications/MiniMax Code.app' },
  ],
  codebuddy: [
    { name: 'WorkBuddy', path: '/Applications/WorkBuddy.app' },
    { name: 'WorkBuddy AI', path: '/Applications/WorkBuddy AI.app' },
    { name: 'CodeBuddy', path: '/Applications/CodeBuddy.app' },
  ],
  opencode: [
    { name: 'OpenCode', path: '/Applications/OpenCode.app' },
  ],
  qoder: [
    { name: 'Qoder', path: '/Applications/Qoder.app' },
    { name: 'Qoder CN', path: '/Applications/Qoder CN.app' },
    { name: 'Qoder IDE', path: '/Applications/Qoder IDE.app' },
  ],
  antigravity: [
    { name: 'Antigravity', path: '/Applications/Antigravity.app' },
  ],
}

function detectClientApp(family) {
  for (const cand of CLIENT_APP_CANDIDATES[family] ?? []) {
    if (existsSync(cand.path)) return cand
  }
  return null
}

export function detectMagpieApp(candidatesOverride = null) {
  const home = homedir()
  const candidates = Array.isArray(candidatesOverride)
    ? candidatesOverride
    : [
        '/Applications/magpie.app',
        '/Applications/Magpie.app',
        join(home, 'Applications', 'magpie.app'),
        join(home, 'Applications', 'Magpie.app'),
      ]
  for (const appPath of candidates) {
    if (typeof appPath === 'string' && appPath && existsSync(appPath)) {
      return { name: 'Magpie', path: appPath }
    }
  }
  return null
}

function detectPreferredEditorApp() {
  const editors = [
    '/Applications/Visual Studio Code.app',
    '/Applications/Cursor.app',
    '/Applications/Zed.app',
    '/Applications/Sublime Text.app',
  ]
  for (const app of editors) {
    if (existsSync(app)) return app
  }
  return null
}

const SECRET_ARG_FLAG_RE = /^(?:--?(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|auth(?:[-_]?token)?|secret|client[-_]?secret|password|passwd|credential|bearer|header|cookie)|-H)$/i
const SECRET_ARG_INLINE_RE = /(?:api[-_]?key|token|secret|password|passwd|auth|bearer|cookie|credential)[^=\s]*\s*=/i
const SECRET_VALUE_TOKEN_RE = /^(?:sk-[A-Za-z0-9_-]{6,}|Bearer\s+\S+|Basic\s+\S+|gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|xox[baprs]-[A-Za-z0-9-]+|AIza[0-9A-Za-z_-]{20,})/i

export function redactUrlForSummary(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) return ''
  try {
    const parsed = new URL(trimmed)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return trimmed.split(/[?#]/)[0].replace(/\/\/[^/@]+@/, '//')
  }
}

export function safeTargetSummary(server) {
  if (!server || typeof server !== 'object') return ''
  if (typeof server.url === 'string' && server.url.trim()) {
    return redactUrlForSummary(server.url)
  }
  let rawCmd = ''
  let rawArgs = []
  if (typeof server.command === 'string' && server.command.trim()) {
    rawCmd = server.command.trim()
    rawArgs = Array.isArray(server.args) ? server.args.map(a => String(a ?? '')) : []
  } else if (Array.isArray(server.command) && server.command.length > 0) {
    rawCmd = String(server.command[0] ?? '').trim()
    rawArgs = [
      ...server.command.slice(1).map(a => String(a ?? '')),
      ...(Array.isArray(server.args) ? server.args.map(a => String(a ?? '')) : []),
    ]
  }
  if (!rawCmd) return ''
  const head = basename(rawCmd)
  const safeArgs = []
  for (let i = 0; i < rawArgs.length && safeArgs.length < 2; i += 1) {
    const arg = rawArgs[i].trim()
    if (!arg) continue
    if (SECRET_ARG_FLAG_RE.test(arg)) {
      i += 1
      continue
    }
    if (SECRET_ARG_INLINE_RE.test(arg) || SECRET_VALUE_TOKEN_RE.test(arg)) {
      continue
    }
    if (/^https?:\/\//i.test(arg)) {
      safeArgs.push(redactUrlForSummary(arg))
      continue
    }
    safeArgs.push(arg)
  }
  return `${head}${safeArgs.length ? ` ${safeArgs.join(' ')}` : ''}`
}

function classifyMcpTransport(server) {
  const url = typeof server?.url === 'string' ? server.url : ''
  if (url.includes('127.0.0.1:3425/mcp/magpie')) return 'magpie-hub'
  const rawType = (typeof server?.type === 'string' && server.type.trim())
    ? server.type.trim()
    : ((typeof server?.transport === 'string' && server.transport.trim())
      ? server.transport.trim()
      : ((typeof server?.rawType === 'string' && server.rawType.trim()) ? server.rawType.trim() : ''))
  if (rawType === 'local') return 'stdio'
  if (rawType === 'remote') return 'http'
  if (rawType) return rawType
  if (url) return 'http'
  return 'stdio'
}

function stripUnquotedComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === "'") {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1
        else quote = null
      }
    } else if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = null
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]) || /[,[\]{}]/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line
}

function unquoteScalar(raw) {
  const s = stripUnquotedComment(String(raw ?? '')).trim()
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'")
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    let out = ''
    const inner = s.slice(1, -1)
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const nx = inner[i + 1]
        if (nx === 'n') out += '\n'
        else if (nx === 'r') out += '\r'
        else if (nx === 't') out += '\t'
        else out += nx
        i += 1
      } else {
        out += inner[i]
      }
    }
    return out
  }
  return s
}

function splitTopLevelCommas(inner) {
  const parts = []
  let cur = ''
  let quote = null
  let depth = 0
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === "'") {
      cur += ch
      if (ch === "'") {
        if (inner[i + 1] === "'") { cur += inner[++i] }
        else quote = null
      }
    } else if (quote === '"') {
      cur += ch
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[++i]
      } else if (ch === '"') {
        quote = null
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
      cur += ch
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
      cur += ch
    } else if (ch === ',' && depth === 0) {
      if (cur.trim().length > 0) parts.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim().length > 0) parts.push(cur.trim())
  return parts
}

function collectBalancedBlock(lines, startIdx, firstLineText, openChar, closeChar) {
  let idx = startIdx
  let textChunk = stripUnquotedComment(firstLineText).trim()
  if (!textChunk) {
    while (idx + 1 < lines.length) {
      const peek = stripUnquotedComment(lines[idx + 1]).trim()
      if (!peek) { idx += 1; continue }
      if (peek.startsWith(openChar)) {
        idx += 1
        textChunk = peek
      }
      break
    }
  }
  if (!textChunk.startsWith(openChar)) return null

  let buf = ''
  let depth = 0
  let quote = null
  let started = false

  while (idx < lines.length) {
    const seg = idx === startIdx && firstLineText.trim() ? textChunk : stripUnquotedComment(lines[idx])
    for (let k = 0; k < seg.length; k += 1) {
      const ch = seg[k]
      if (quote === "'") {
        if (started) buf += ch
        if (ch === "'") {
          if (seg[k + 1] === "'") {
            if (started) buf += seg[k + 1]
            k += 1
          } else {
            quote = null
          }
        }
      } else if (quote === '"') {
        if (started) buf += ch
        if (ch === '\\' && k + 1 < seg.length) {
          if (started) buf += seg[k + 1]
          k += 1
        } else if (ch === '"') {
          quote = null
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch
        if (started) buf += ch
      } else if (ch === openChar) {
        if (depth === 0) {
          started = true
        } else {
          buf += ch
        }
        depth += 1
      } else if (ch === closeChar) {
        depth -= 1
        if (depth === 0) {
          return { inner: buf, endIdx: idx }
        }
        if (started) buf += ch
      } else if (started) {
        buf += ch
      }
    }
    if (started) buf += '\n'
    idx += 1
  }
  return started ? { inner: buf, endIdx: lines.length - 1 } : null
}

function findUnquotedSeparator(str, sepChar) {
  let quote = null
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]
    if (quote === "'") {
      if (ch === "'") {
        if (str[i + 1] === "'") i += 1
        else quote = null
      }
    } else if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = null
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === sepChar) {
      return i
    }
  }
  return -1
}

export function parseCodexTomlMcpRaw(filePath, contentOverride = null) {
  const byName = new Map()
  try {
    const content = typeof contentOverride === 'string' ? contentOverride : readFileSync(filePath, 'utf8')
    const lines = content.split(/\r?\n/)
    let current = null
    let subTable = null

    const getOrCreate = (rawName) => {
      const cleanName = unquoteScalar(rawName)
      if (!byName.has(cleanName)) {
        byName.set(cleanName, {
          name: cleanName,
          enabled: true,
          rawType: '',
          command: '',
          args: [],
          env: {},
          url: '',
          headers: {},
          bearerEnvVar: '',
          source: '~/.codex/config.toml',
          sourcePath: filePath,
        })
      }
      return byName.get(cleanName)
    }

    for (let i = 0; i < lines.length; i += 1) {
      const stripped = stripUnquotedComment(lines[i]).trim()
      if (!stripped) continue

      if (stripped.startsWith('[') && stripped.endsWith(']')) {
        const secBody = stripped.slice(1, -1).trim()
        const subMatch = /^mcp_servers\.((?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+))\.(env|headers|http_headers|env_http_headers)$/.exec(secBody)
        if (subMatch) {
          current = getOrCreate(subMatch[1])
          subTable = subMatch[2]
          continue
        }
        const mainMatch = /^mcp_servers\.((?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+))$/.exec(secBody)
        if (mainMatch) {
          current = getOrCreate(mainMatch[1])
          subTable = null
          continue
        }
        current = null
        subTable = null
        continue
      }

      if (!current) continue
      const eqIdx = findUnquotedSeparator(stripped, '=')
      if (eqIdx <= 0) continue
      const key = unquoteScalar(stripped.slice(0, eqIdx))
      const rawVal = stripped.slice(eqIdx + 1).trim()

      if (subTable === 'env') {
        if (key) current.env[key] = unquoteScalar(rawVal)
        continue
      }
      if (subTable === 'headers' || subTable === 'http_headers') {
        if (key) current.headers[key] = unquoteScalar(rawVal)
        continue
      }
      if (subTable === 'env_http_headers') {
        const envName = unquoteScalar(rawVal)
        if (key && envName && typeof process.env[envName] === 'string' && process.env[envName]) {
          current.headers[key] = process.env[envName]
        }
        continue
      }

      if (key === 'args' && rawVal.startsWith('[')) {
        const collected = collectBalancedBlock(lines, i, rawVal, '[', ']')
        if (collected) {
          current.args = splitTopLevelCommas(collected.inner).map(unquoteScalar)
          i = collected.endIdx
        }
      } else if ((key === 'env' || key === 'headers' || key === 'http_headers' || key === 'env_http_headers') && rawVal.startsWith('{')) {
        const collected = collectBalancedBlock(lines, i, rawVal, '{', '}')
        if (collected) {
          for (const pair of splitTopLevelCommas(collected.inner)) {
            const pEq = findUnquotedSeparator(pair, '=')
            if (pEq <= 0) continue
            const pKey = unquoteScalar(pair.slice(0, pEq))
            const pVal = unquoteScalar(pair.slice(pEq + 1))
            if (!pKey) continue
            if (key === 'env') {
              current.env[pKey] = pVal
            } else if (key === 'env_http_headers') {
              if (pVal && typeof process.env[pVal] === 'string' && process.env[pVal]) {
                current.headers[pKey] = process.env[pVal]
              }
            } else {
              current.headers[pKey] = pVal
            }
          }
          i = collected.endIdx
        }
      } else if (key === 'command') {
        current.command = unquoteScalar(rawVal)
      } else if (key === 'url') {
        current.url = unquoteScalar(rawVal)
      } else if (key === 'type' || key === 'transport') {
        current.rawType = unquoteScalar(rawVal)
      } else if (key === 'enabled') {
        current.enabled = unquoteScalar(rawVal).toLowerCase() !== 'false'
      } else if (key === 'disabled') {
        if (unquoteScalar(rawVal).toLowerCase() === 'true') current.enabled = false
      } else if (key === 'bearer_token_env_var') {
        current.bearerEnvVar = unquoteScalar(rawVal)
      }
    }

    for (const item of byName.values()) {
      if (item.bearerEnvVar && !item.headers.Authorization && !item.headers.authorization) {
        const tok = process.env[item.bearerEnvVar]
        if (typeof tok === 'string' && tok.trim()) {
          item.headers.Authorization = `Bearer ${tok.trim()}`
        }
      }
      delete item.bearerEnvVar
    }
  } catch {}
  return Array.from(byName.values())
}

function canonicalMcpConfigSpecs(family, spec = {}, options = {}) {
  const home = options.homeDir || homedir()
  const hay = `${spec?.command ?? ''} ${spec?.name ?? ''}`.toLowerCase()
  const qoderStd = join(home, '.qoder', 'mcp.json')
  const qoderCn = join(home, '.qoder-cn', 'mcp.json')
  const useQoderCn = hay.includes('qoder-cn') || (!existsSync(qoderStd) && existsSync(qoderCn))

  const table = {
    zcode: [{ label: '~/.zcode/cli/config.json', path: join(home, '.zcode', 'cli', 'config.json') }],
    minimax: [{ label: '~/.minimax/mcp.json', path: join(home, '.minimax', 'mcp.json') }],
    codebuddy: [{ label: '~/.codebuddy/.mcp.json', path: join(home, '.codebuddy', '.mcp.json') }],
    opencode: [{ label: '~/.config/opencode/opencode.json', path: join(home, '.config', 'opencode', 'opencode.json') }],
    codex: [{ label: '~/.codex/config.toml', path: join(home, '.codex', 'config.toml') }],
    claude: [{ label: '~/.claude.json', path: join(home, '.claude.json') }],
    qoder: [useQoderCn
      ? { label: '~/.qoder-cn/mcp.json', path: qoderCn }
      : { label: '~/.qoder/mcp.json', path: qoderStd }],
  }
  return (table[family] ?? []).map(item => ({
    ...item,
    exists: existsSync(item.path),
  }))
}

function extractRawJsonServerEntry(id, srv, enabled, sourceLabel, sourcePath) {
  let command = ''
  let args = []
  if (Array.isArray(srv.command) && srv.command.length > 0) {
    command = String(srv.command[0] ?? '').trim()
    args = [
      ...srv.command.slice(1).map(a => String(a ?? '')),
      ...(Array.isArray(srv.args) ? srv.args.map(a => String(a ?? '')) : []),
    ]
  } else if (typeof srv.command === 'string') {
    command = srv.command.trim()
    args = Array.isArray(srv.args) ? srv.args.map(a => String(a ?? '')) : []
  }
  const envRaw = srv.environment && typeof srv.environment === 'object'
    ? srv.environment
    : (srv.env && typeof srv.env === 'object' ? srv.env : {})
  const headersRaw = srv.headers && typeof srv.headers === 'object'
    ? srv.headers
    : (srv.http_headers && typeof srv.http_headers === 'object' ? srv.http_headers : {})
  const rawType = typeof srv.type === 'string' && srv.type.trim()
    ? srv.type.trim()
    : (typeof srv.transport === 'string' && srv.transport.trim() ? srv.transport.trim() : '')
  return {
    name: id,
    enabled: Boolean(enabled),
    rawType,
    command,
    args,
    env: envRaw,
    url: typeof srv.url === 'string' ? srv.url.trim() : '',
    headers: headersRaw,
    description: typeof srv.description === 'string' ? srv.description.slice(0, 120) : '',
    source: sourceLabel,
    sourcePath,
  }
}

export function readRawClientMcpServers(family, spec = {}, options = {}) {
  const rawServers = []
  const configFiles = canonicalMcpConfigSpecs(family, spec, options)
  const primary = configFiles[0]

  if (family === 'zcode' && primary?.exists) {
    const doc = readJsonSafe(primary.path, {})
    const map = doc?.mcp?.servers ?? doc?.mcpServers ?? {}
    for (const [id, srv] of Object.entries(map)) {
      if (!srv || typeof srv !== 'object') continue
      rawServers.push(extractRawJsonServerEntry(
        id,
        srv,
        srv.enabled !== false && srv.disabled !== true,
        primary.label,
        primary.path,
      ))
    }
  } else if (family === 'minimax' && primary?.exists) {
    const doc = readJsonSafe(primary.path, {})
    for (const [id, srv] of Object.entries(doc?.mcpServers ?? {})) {
      if (!srv || typeof srv !== 'object') continue
      rawServers.push(extractRawJsonServerEntry(
        id,
        srv,
        srv.enabled !== false && srv.disabled !== true,
        primary.label,
        primary.path,
      ))
    }
  } else if (family === 'codebuddy' && primary?.exists) {
    const doc = readJsonSafe(primary.path, {})
    const disabled = new Set(Array.isArray(doc?.disabledMcpServers) ? doc.disabledMcpServers : [])
    for (const [id, srv] of Object.entries(doc?.mcpServers ?? {})) {
      if (!srv || typeof srv !== 'object') continue
      rawServers.push(extractRawJsonServerEntry(
        id,
        srv,
        !disabled.has(id) && srv.enabled !== false && srv.disabled !== true,
        primary.label,
        primary.path,
      ))
    }
  } else if (family === 'opencode' && primary?.exists) {
    const doc = readJsonSafe(primary.path, {})
    const mcp = doc?.mcp ?? {}
    for (const [id, srv] of Object.entries(mcp)) {
      if (id === 'servers' && srv && typeof srv === 'object') {
        for (const [subId, subSrv] of Object.entries(srv)) {
          if (!subSrv || typeof subSrv !== 'object') continue
          rawServers.push(extractRawJsonServerEntry(
            subId,
            subSrv,
            subSrv.enabled !== false && subSrv.disabled !== true,
            primary.label,
            primary.path,
          ))
        }
        continue
      }
      if (!srv || typeof srv !== 'object') continue
      rawServers.push(extractRawJsonServerEntry(
        id,
        srv,
        srv.enabled !== false && srv.disabled !== true,
        primary.label,
        primary.path,
      ))
    }
  } else if (family === 'codex' && primary?.exists) {
    rawServers.push(...parseCodexTomlMcpRaw(primary.path).map(item => ({
      ...item,
      source: primary.label,
      sourcePath: primary.path,
    })))
  } else if ((family === 'claude' || family === 'qoder') && primary?.exists) {
    const doc = readJsonSafe(primary.path, {})
    for (const [id, srv] of Object.entries(doc?.mcpServers ?? {})) {
      if (!srv || typeof srv !== 'object') continue
      rawServers.push(extractRawJsonServerEntry(
        id,
        srv,
        srv.disabled !== true && srv.enabled !== false,
        primary.label,
        primary.path,
      ))
    }
  }

  return {
    rawServers,
    configFiles,
  }
}

function inspectNativeMcpServers(family, spec = {}, options = {}) {
  const { rawServers, configFiles } = readRawClientMcpServers(family, spec, options)
  const servers = rawServers.map(raw => ({
    name: raw.name,
    enabled: raw.enabled,
    transport: classifyMcpTransport(raw),
    summary: safeTargetSummary(raw),
    ...(raw.description ? { description: raw.description } : {}),
    source: raw.source,
    sourcePath: raw.sourcePath,
  }))

  return {
    servers,
    configPaths: configFiles.filter(c => c.exists).map(c => c.label),
    configFiles,
  }
}

function readSkillMetaAndSummary(skillDir) {
  const mdPath = join(skillDir, 'SKILL.md')
  try {
    if (!existsSync(mdPath)) return { name: basename(skillDir), description: '' }
    const head = readFileSync(mdPath, 'utf8').slice(0, 2400)
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head)
    let parsedName = ''
    let parsedDesc = ''
    if (fm) {
      const lines = fm[1].split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const trimmed = lines[i].trim()
        if (/^name\s*:/.test(trimmed)) {
          parsedName = trimmed.replace(/^name\s*:\s*/, '').replace(/^["']+|["']+$/g, '').trim()
        } else if (/^description\s*:/.test(trimmed)) {
          const rest = trimmed.replace(/^description\s*:\s*/, '').trim()
          if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
            const chunks = []
            for (let j = i + 1; j < lines.length; j += 1) {
              if (!/^\s+/.test(lines[j])) break
              chunks.push(lines[j].trim())
              i = j
            }
            parsedDesc = chunks.join(' ').trim()
          } else {
            parsedDesc = rest.replace(/^["']+|["']+$/g, '').trim()
          }
        }
      }
    }
    if (!parsedDesc) {
      parsedDesc = head
        .replace(/^---[\s\S]*?---/, '')
        .split('\n')
        .map(line => line.replace(/^#+\s*/, '').trim())
        .find(Boolean) ?? ''
    }
    return {
      name: parsedName || basename(skillDir),
      description: parsedDesc.slice(0, 150),
    }
  } catch {
    return { name: basename(skillDir), description: '' }
  }
}

function isReadableFile(filePath) {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function scanValidSkillDir(dirPath, scopeLabel, originType, disabledPaths = new Set(), forceEnabled = null) {
  const items = []
  try {
    if (!existsSync(dirPath)) return items
    for (const entry of readdirSync(dirPath)) {
      if (entry.startsWith('.')) {
        if (entry === '.system') {
          items.push(...scanValidSkillDir(join(dirPath, '.system'), `${scopeLabel}/.system`, 'builtin', disabledPaths, forceEnabled))
        }
        continue
      }
      const fullPath = join(dirPath, entry)
      let st
      try {
        st = lstatSync(fullPath)
      } catch {
        continue
      }
      let targetDir = fullPath
      if (st.isSymbolicLink()) {
        try {
          targetDir = realpathSync(fullPath)
        } catch {
          // Broken/dangling symlink: does NOT exist in the native client UI — skip completely
          continue
        }
      }
      try {
        if (!statSync(targetDir).isDirectory()) continue
      } catch {
        continue
      }
      const skillMdReal = join(targetDir, 'SKILL.md')
      const skillMdRaw = join(fullPath, 'SKILL.md')
      if (!isReadableFile(skillMdReal)) continue

      const meta = readSkillMetaAndSummary(targetDir)
      const isDisabled = forceEnabled === false
        || disabledPaths.has(skillMdReal)
        || disabledPaths.has(skillMdRaw)
      items.push({
        name: meta.name || entry,
        enabled: !isDisabled,
        origin: originType,
        scope: scopeLabel,
        dirPath: targetDir,
        skillMdPath: skillMdReal,
        description: meta.description,
      })
    }
  } catch {}
  return items
}

const ZCODE_DEFAULT_ENABLED_PLUGINS = new Set([
  'node-repl-host',
  'browser-use',
  'documents',
  'pdf',
  'presentations',
  'spreadsheets',
  'image-search',
  'plugin-creator',
  'skill-creator',
  'zcode-guide',
  'zcode-site',
])

function scanZcodePluginSkills(home, disabledPaths, enabledPluginsMap) {
  const items = []
  const bundledPath = join(home, '.zcode', 'cli', 'plugins', 'marketplaces', 'zcode-plugins-official', 'bundled-marketplace.json')
  const bundledDoc = readJsonSafe(bundledPath, {})
  const bundledPlugins = Array.isArray(bundledDoc?.manifest?.plugins) ? bundledDoc.manifest.plugins : []
  const seenPlugins = new Set()

  const collectFromPluginRoot = (pluginName, displayLabel, rootPath, pluginEnabled) => {
    if (!rootPath || !existsSync(rootPath)) return
    const skillsDir = join(rootPath, 'skills')
    if (!existsSync(skillsDir)) return
    for (const skillItem of scanValidSkillDir(skillsDir, `Plugin · ${displayLabel}`, 'plugin', disabledPaths, pluginEnabled ? null : false)) {
      items.push({
        ...skillItem,
        pluginName: displayLabel,
      })
    }
  }

  for (const p of bundledPlugins) {
    const pName = typeof p?.name === 'string' ? p.name.trim() : ''
    const cachePath = typeof p?.cachePath === 'string' ? p.cachePath.trim() : ''
    if (!pName || !cachePath) continue
    seenPlugins.add(pName)
    const pluginId = `${pName}@zcode-plugins-official`
    const pluginEnabled = typeof enabledPluginsMap[pluginId] === 'boolean'
      ? enabledPluginsMap[pluginId]
      : ZCODE_DEFAULT_ENABLED_PLUGINS.has(pName)
    const zhName = p?.displayName_i18n?.['zh-CN'] || p?.displayName || pName
    collectFromPluginRoot(pName, zhName, cachePath, pluginEnabled)
  }

  // Also check any non-bundled official cached plugin (e.g. superpowers)
  const officialCacheDir = join(home, '.zcode', 'cli', 'plugins', 'cache', 'zcode-plugins-official')
  try {
    if (existsSync(officialCacheDir)) {
      for (const pName of readdirSync(officialCacheDir)) {
        if (pName.startsWith('.') || seenPlugins.has(pName)) continue
        const pDir = join(officialCacheDir, pName)
        const versions = readdirSync(pDir).filter(v => !v.startsWith('.')).sort()
        if (versions.length === 0) continue
        const latestRoot = join(pDir, versions[versions.length - 1])
        const pluginId = `${pName}@zcode-plugins-official`
        // Non-bundled plugins default to disabled unless explicitly enabled
        const pluginEnabled = enabledPluginsMap[pluginId] === true
        collectFromPluginRoot(pName, pName, latestRoot, pluginEnabled)
      }
    }
  } catch {}
  return items
}

function inspectNativeSkills(family, spec = {}) {
  const home = homedir()
  const disabledPaths = new Set()
  let zcodeEnabledPlugins = {}

  if (family === 'zcode') {
    const doc = readJsonSafe(join(home, '.zcode', 'cli', 'config.json'), {})
    for (const [k, v] of Object.entries(doc?.skills ?? {})) {
      if (v && typeof v === 'object' && v.enable === false) {
        disabledPaths.add(k)
        try { disabledPaths.add(realpathSync(k)) } catch {}
      }
    }
    if (doc?.plugins?.enabledPlugins && typeof doc.plugins.enabledPlugins === 'object') {
      zcodeEnabledPlugins = doc.plugins.enabledPlugins
    }
  }

  const hay = `${spec?.command ?? ''} ${spec?.name ?? ''}`.toLowerCase()
  let dirs = []
  if (family === 'zcode') {
    // Matches ZCode Desktop `createSkillsService`: ~/.zcode/skills + ~/.agents/skills + official plugins
    dirs = [
      { path: join(home, '.zcode', 'skills'), label: '~/.zcode/skills', origin: 'personal' },
      { path: join(home, '.agents', 'skills'), label: '~/.agents/skills', origin: 'agents-shared' },
    ]
  } else if (family === 'minimax') {
    // Matches MiniMax Code (`pi` runtime): ~/.minimax/skills + ~/.minimax/.builtin-skills + ~/.agents/skills
    dirs = [
      { path: join(home, '.minimax', 'skills'), label: '~/.minimax/skills', origin: 'personal' },
      { path: join(home, '.minimax', '.builtin-skills'), label: '~/.minimax/.builtin-skills', origin: 'builtin' },
      { path: join(home, '.agents', 'skills'), label: '~/.agents/skills', origin: 'agents-shared' },
    ]
  } else if (family === 'codebuddy') {
    if (hay.includes('workbuddy-ai') || existsSync(join(home, '.workbuddy-ai', 'skills'))) {
      dirs.push({ path: join(home, '.workbuddy-ai', 'skills'), label: '~/.workbuddy-ai/skills', origin: 'personal' })
    }
    if (hay.includes('workbuddy') || existsSync(join(home, '.workbuddy', 'skills'))) {
      dirs.push({ path: join(home, '.workbuddy', 'skills'), label: '~/.workbuddy/skills', origin: 'personal' })
    }
    if (dirs.length === 0 || existsSync(join(home, '.codebuddy', 'skills'))) {
      dirs.push({ path: join(home, '.codebuddy', 'skills'), label: '~/.codebuddy/skills', origin: 'personal' })
    }
  } else if (family === 'opencode') {
    dirs = [
      { path: join(home, '.config', 'opencode', 'skills'), label: '~/.config/opencode/skills', origin: 'personal' },
    ]
  } else if (family === 'codex') {
    dirs = [
      { path: join(home, '.codex', 'skills'), label: '~/.codex/skills', origin: 'personal' },
      { path: join(home, '.agents', 'skills'), label: '~/.agents/skills', origin: 'agents-shared' },
    ]
  } else if (family === 'claude') {
    dirs = [
      { path: join(home, '.claude', 'skills'), label: '~/.claude/skills', origin: 'personal' },
    ]
  } else if (family === 'qoder') {
    if (hay.includes('qoder-cn') || (!existsSync(join(home, '.qoder', 'skills')) && existsSync(join(home, '.qoder-cn', 'skills')))) {
      dirs = [{ path: join(home, '.qoder-cn', 'skills'), label: '~/.qoder-cn/skills', origin: 'personal' }]
    } else {
      dirs = [{ path: join(home, '.qoder', 'skills'), label: '~/.qoder/skills', origin: 'personal' }]
    }
  }

  const seenByName = new Map()
  const seenByRealMd = new Set()
  const skillDirectories = []

  for (const d of dirs) {
    const exists = existsSync(d.path)
    skillDirectories.push({ label: d.label, path: d.path, exists })
    for (const skill of scanValidSkillDir(d.path, d.label, d.origin, disabledPaths)) {
      const nameKey = skill.name.toLowerCase()
      if (seenByRealMd.has(skill.skillMdPath) || seenByName.has(nameKey)) continue
      seenByRealMd.add(skill.skillMdPath)
      seenByName.set(nameKey, skill)
    }
  }

  if (family === 'zcode') {
    for (const pSkill of scanZcodePluginSkills(home, disabledPaths, zcodeEnabledPlugins)) {
      const nameKey = pSkill.name.toLowerCase()
      if (seenByRealMd.has(pSkill.skillMdPath) || seenByName.has(nameKey)) continue
      seenByRealMd.add(pSkill.skillMdPath)
      seenByName.set(nameKey, pSkill)
    }
  }

  return {
    skills: Array.from(seenByName.values()).sort((a, b) => a.name.localeCompare(b.name)),
    skillDirs: skillDirectories.filter(d => d.exists).map(d => d.label),
    skillDirectories,
  }
}

function probeLocalPortOpen(port, timeoutMs = 350) {
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (ok) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch {}
      resolvePromise(ok)
    }
    const socket = createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function inspectExternalAgent(agentId, spec, ctx = null) {
  const family = inferClientFamily(agentId, spec)
  const { servers, configPaths, configFiles } = inspectNativeMcpServers(family, spec)
  const { skills, skillDirs, skillDirectories } = inspectNativeSkills(family, spec)
  const clientApp = detectClientApp(family)
  const [skillsHubUp, magpieUp] = await Promise.all([
    probeLocalPortOpen(7799),
    probeLocalPortOpen(3425),
  ])
  const sessionMcpCandidates = buildSessionMcpCandidatesForAgent(agentId, spec, ctx)
  return {
    family,
    clientApp,
    mcpServers: servers,
    mcpConfigPaths: configPaths,
    mcpConfigFiles: configFiles,
    sessionMcpCandidates,
    skills,
    skillDirs,
    skillDirectories,
    hubs: {
      skillsHubUrl: 'http://127.0.0.1:7799',
      skillsHubOnline: skillsHubUp,
      magpieApp: detectMagpieApp(),
      magpieOnline: magpieUp,
    },
  }
}

function spawnDetachedWindows(exe, args) {
  return new Promise((resolvePromise, rejectPromise) => {
    try {
      const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false })
      child.once('error', rejectPromise)
      child.once('spawn', () => {
        child.unref()
        resolvePromise()
      })
    } catch (err) {
      rejectPromise(err)
    }
  })
}

function runMacOpen(args) {
  if (process.platform === 'win32') {
    const list = Array.isArray(args) ? args : []
    if (list[0] === '-R' && list[1]) {
      return spawnDetachedWindows('explorer.exe', [`/select,${list[1]}`])
    }
    if (list[0] === '-t' && list[1]) {
      return spawnDetachedWindows('notepad.exe', [list[1]])
    }
    const target = list[list.length - 1]
    if (!target) return Promise.reject(new Error('missing target path'))
    return spawnDetachedWindows('explorer.exe', [target])
  }
  return new Promise((resolvePromise, rejectPromise) => {
    execFile('/usr/bin/open', args, { timeout: 5000 }, (err) => {
      if (err) rejectPromise(err)
      else resolvePromise()
    })
  })
}

export async function openAllowedTrueSource(agentId, spec, action, targetPath, ctx = null) {
  const inspection = await inspectExternalAgent(agentId, spec, ctx)
  const allowedApps = new Set(inspection.clientApp ? [inspection.clientApp.path] : [])
  const allowedFiles = new Set()
  const allowedDirs = new Set()

  for (const cfg of inspection.mcpConfigFiles ?? []) {
    allowedFiles.add(cfg.path)
    allowedDirs.add(dirname(cfg.path))
  }
  for (const dir of inspection.skillDirectories ?? []) {
    allowedDirs.add(dir.path)
    allowedDirs.add(dirname(dir.path))
  }
  for (const skill of inspection.skills ?? []) {
    if (skill.dirPath) allowedDirs.add(skill.dirPath)
    if (skill.skillMdPath) allowedFiles.add(skill.skillMdPath)
  }

  const cleanTarget = String(targetPath ?? '').trim()

  if (action === 'magpie-app') {
    const magpieApp = inspection.hubs?.magpieApp
    if (!magpieApp?.path || !existsSync(magpieApp.path)) {
      throw new Error('未检测到本机 Magpie.app 应用')
    }
    if (cleanTarget && cleanTarget !== magpieApp.path) {
      throw new Error('目标路径与受检 Magpie 应用不匹配')
    }
    await runMacOpen(['-a', magpieApp.path])
    return { opened: magpieApp.path, via: 'Magpie.app' }
  }

  if (!cleanTarget) throw new Error('目标路径为空')

  if (action === 'app') {
    if (!allowedApps.has(cleanTarget) || !existsSync(cleanTarget)) {
      throw new Error('未找到对应的客户端应用')
    }
    await runMacOpen(['-a', cleanTarget])
    return { opened: cleanTarget, via: 'app' }
  }

  if (action === 'edit') {
    if (!allowedFiles.has(cleanTarget)) {
      throw new Error('仅允许打开受检客户端的真源配置文件或 SKILL.md')
    }
    if (!existsSync(cleanTarget)) {
      // Ensure parent directory exists and reveal parent if file hasn't been created yet
      const parentDir = dirname(cleanTarget)
      mkdirSync(parentDir, { recursive: true })
      await runMacOpen([parentDir])
      return { opened: parentDir, via: 'parent-folder' }
    }
    const editor = detectPreferredEditorApp()
    if (editor) {
      await runMacOpen(['-a', editor, cleanTarget])
      return { opened: cleanTarget, via: basename(editor, '.app') }
    }
    await runMacOpen(['-t', cleanTarget])
    return { opened: cleanTarget, via: 'TextEdit' }
  }

  if (action === 'reveal') {
    if (!allowedFiles.has(cleanTarget) && !allowedDirs.has(cleanTarget)) {
      throw new Error('目标路径不在受检客户端真源范围内')
    }
    if (!existsSync(cleanTarget)) {
      const parentDir = dirname(cleanTarget)
      mkdirSync(parentDir, { recursive: true })
      await runMacOpen([parentDir])
      return { opened: parentDir, via: 'Finder' }
    }
    await runMacOpen(['-R', cleanTarget])
    return { opened: cleanTarget, via: 'Finder' }
  }

  if (action === 'folder') {
    if (!allowedDirs.has(cleanTarget)) {
      throw new Error('目标目录不在受检客户端真源范围内')
    }
    mkdirSync(cleanTarget, { recursive: true })
    await runMacOpen([cleanTarget])
    return { opened: cleanTarget, via: 'Finder' }
  }

  throw new Error(`未知操作类型: ${action}`)
}

/* -------------------------------------------------------------------------- */
/* Host DSH MCP Discovery & Dynamic Per-Agent Session MCP Linkage             */
/* -------------------------------------------------------------------------- */

const ACP_VALID_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/

export function normalizeAcpServerName(rawName) {
  const trimmed = String(rawName ?? '').trim() || 'mcp'
  if (ACP_VALID_SERVER_NAME_RE.test(trimmed)) return trimmed
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 8)
  const slug = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    || 'mcp'
  const prefix = slug.slice(0, Math.max(1, 32 - hash.length - 1)).replace(/-+$/g, '') || 'mcp'
  return `${prefix}_${hash}`
}

export function parseCordisPatchMcpEntries(yamlText) {
  if (typeof yamlText !== 'string' || !yamlText.trim()) return []
  const lines = yamlText.split(/\r?\n/)
  const orderedIds = []
  const byId = new Map()
  const anonymousEntries = []

  const mergeEntry = (entry) => {
    if (!entry) return
    const id = entry.id ? String(entry.id).trim() : ''
    if (id) {
      const prev = byId.get(id)
      if (!prev) {
        orderedIds.push(id)
        byId.set(id, entry)
      } else {
        byId.set(id, {
          ...prev,
          ...(entry.name ? { name: entry.name } : {}),
          ...(entry.disabled !== undefined ? { disabled: entry.disabled } : {}),
          config: { ...prev.config, ...entry.config },
        })
      }
    } else {
      anonymousEntries.push(entry)
    }
  }

  let cur = null
  let inConfig = false
  let configIndent = -1
  let configFieldIndent = null

  const flushCur = () => {
    if (cur) {
      mergeEntry(cur)
      cur = null
    }
    inConfig = false
    configIndent = -1
    configFieldIndent = null
  }

  const readIndentedBlockMap = (startIdx, parentIndent) => {
    const out = {}
    let idx = startIdx
    while (idx + 1 < lines.length) {
      const rawLine = lines[idx + 1]
      const cleanLine = stripUnquotedComment(rawLine)
      if (!cleanLine.trim()) { idx += 1; continue }
      const ind = rawLine.length - rawLine.trimStart().length
      if (ind <= parentIndent) break
      const trimmed = cleanLine.trim()
      if (trimmed.startsWith('-')) break
      const colonIdx = findUnquotedSeparator(trimmed, ':')
      if (colonIdx > 0) {
        const k = unquoteScalar(trimmed.slice(0, colonIdx))
        const v = unquoteScalar(trimmed.slice(colonIdx + 1))
        if (k) out[k] = v
      }
      idx += 1
    }
    return { map: out, endIdx: idx }
  }

  const readIndentedBlockSeq = (startIdx, parentIndent) => {
    const out = []
    let idx = startIdx
    while (idx + 1 < lines.length) {
      const rawLine = lines[idx + 1]
      const cleanLine = stripUnquotedComment(rawLine)
      if (!cleanLine.trim()) { idx += 1; continue }
      const ind = rawLine.length - rawLine.trimStart().length
      if (ind < parentIndent) break
      const trimmed = cleanLine.trim()
      if (!trimmed.startsWith('-')) break
      out.push(unquoteScalar(trimmed.slice(1).trim()))
      idx += 1
    }
    return { list: out, endIdx: idx }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]
    const clean = stripUnquotedComment(rawLine)
    if (!clean.trim()) continue
    const indent = rawLine.length - rawLine.trimStart().length
    const trimmed = clean.trim()

    if (trimmed.startsWith('---') || trimmed === '...') continue

    const listMatch = /^-\s*(.*)$/.exec(trimmed)
    if (listMatch && (!inConfig || indent <= configIndent)) {
      const afterDash = listMatch[1].trim()
      if (afterDash === 'insert:' || afterDash.startsWith('insert:')) {
        flushCur()
        continue
      }
      flushCur()
      cur = { id: '', name: '', disabled: undefined, config: {}, itemIndent: indent }
      if (afterDash) {
        const colonIdx = findUnquotedSeparator(afterDash, ':')
        if (colonIdx > 0) {
          const k = unquoteScalar(afterDash.slice(0, colonIdx))
          const v = unquoteScalar(afterDash.slice(colonIdx + 1))
          if (k === 'id') cur.id = v
          else if (k === 'name') cur.name = v
          else if (k === 'disabled') cur.disabled = v.toLowerCase() === 'true'
          else if (k === 'config') {
            inConfig = true
            configIndent = indent + 2
          }
        }
      }
      continue
    }

    if (!cur) continue
    if (indent <= cur.itemIndent && !listMatch) {
      flushCur()
      continue
    }

    if (inConfig) {
      if (indent <= configIndent) {
        inConfig = false
        configIndent = -1
        configFieldIndent = null
      } else {
        if (configFieldIndent === null) configFieldIndent = indent
        if (indent !== configFieldIndent) continue
        const colonIdx = findUnquotedSeparator(trimmed, ':')
        if (colonIdx <= 0) continue
        const k = unquoteScalar(trimmed.slice(0, colonIdx))
        const rest = trimmed.slice(colonIdx + 1).trim()
        if (k === 'args') {
          const collected = rest.startsWith('[') || rest === ''
            ? collectBalancedBlock(lines, i, rest, '[', ']')
            : null
          if (collected) {
            cur.config.args = splitTopLevelCommas(collected.inner).map(unquoteScalar)
            i = collected.endIdx
          } else if (rest === '') {
            const seq = readIndentedBlockSeq(i, indent)
            cur.config.args = seq.list
            i = seq.endIdx
          }
        } else if (k === 'env' || k === 'headers') {
          const collected = rest.startsWith('{') || rest === ''
            ? collectBalancedBlock(lines, i, rest, '{', '}')
            : null
          if (collected) {
            const map = {}
            for (const pair of splitTopLevelCommas(collected.inner)) {
              const pCol = findUnquotedSeparator(pair, ':')
              if (pCol <= 0) continue
              const pk = unquoteScalar(pair.slice(0, pCol))
              const pv = unquoteScalar(pair.slice(pCol + 1))
              if (pk) map[pk] = pv
            }
            cur.config[k] = map
            i = collected.endIdx
          } else if (rest === '') {
            const blk = readIndentedBlockMap(i, indent)
            cur.config[k] = blk.map
            i = blk.endIdx
          }
        } else {
          cur.config[k] = unquoteScalar(rest)
        }
        continue
      }
    }

    const colonIdx = findUnquotedSeparator(trimmed, ':')
    if (colonIdx <= 0) continue
    const k = unquoteScalar(trimmed.slice(0, colonIdx))
    const vStr = trimmed.slice(colonIdx + 1).trim()
    if (k === 'id') cur.id = unquoteScalar(vStr)
    else if (k === 'name') cur.name = unquoteScalar(vStr)
    else if (k === 'disabled') cur.disabled = unquoteScalar(vStr).toLowerCase() === 'true'
    else if (k === 'config') {
      inConfig = true
      configIndent = indent
      configFieldIndent = null
    }
  }
  flushCur()

  const allEntries = [...orderedIds.map(id => byId.get(id)), ...anonymousEntries]
  return allEntries
    .filter(e => e && e.name === '@deepseek-ai/dsh-mcp-client' && e.disabled !== true)
    .map(e => e.config)
    .filter(cfg => cfg && typeof cfg === 'object' && typeof cfg.serverName === 'string' && cfg.serverName.trim())
}

function normalizeHostConfigToRawServer(cfg, sourceLabel, sourcePath = '') {
  if (!cfg || typeof cfg !== 'object') return null
  const serverName = typeof cfg.serverName === 'string' && cfg.serverName.trim()
    ? cfg.serverName.trim()
    : (typeof cfg.name === 'string' ? cfg.name.trim() : '')
  if (!serverName) return null
  const rawType = typeof cfg.transport === 'string' && cfg.transport.trim()
    ? cfg.transport.trim()
    : (typeof cfg.type === 'string' && cfg.type.trim() ? cfg.type.trim() : '')
  const url = typeof cfg.url === 'string' ? cfg.url.trim() : ''
  const command = typeof cfg.command === 'string' ? cfg.command.trim() : ''
  const args = Array.isArray(cfg.args) ? cfg.args.map(a => String(a ?? '')) : []
  const env = cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env) ? cfg.env : {}
  const headers = cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? cfg.headers : {}
  const cwd = typeof cfg.cwd === 'string' && cfg.cwd.trim() ? cfg.cwd.trim() : ''
  return {
    name: serverName,
    enabled: true,
    rawType,
    command,
    args,
    env,
    url,
    headers,
    ...(cwd ? { cwd } : {}),
    source: sourceLabel,
    sourcePath,
  }
}

export function discoverRawHostDshMcpServers(ctx = null, options = {}) {
  const byId = new Map()

  // 1. Live Cordis Loader tree entries (highest priority)
  try {
    const loader = typeof ctx?.get === 'function' ? ctx.get('loader') : ctx?.loader
    const entries = typeof loader?.entries === 'function' ? loader.entries() : []
    for (const entry of entries) {
      if (!entry || entry.options?.name !== '@deepseek-ai/dsh-mcp-client') continue
      if (entry.disabled === true) continue
      if (entry.fiber && entry.fiber.uid === null) continue
      const cfg = entry.options?.config ?? entry.fiber?._config
      const raw = normalizeHostConfigToRawServer(cfg, 'DSH 运行时 Loader')
      if (!raw) continue
      const normId = normalizeAcpServerName(raw.name)
      if (!byId.has(normId)) byId.set(normId, raw)
    }
  } catch {}

  // 2. Active profile cordis.patch.yml fallback (zero external dependencies)
  const patchPath = (
    (typeof options.patchPath === 'string' && options.patchPath.trim())
    || ctx?.get?.('profileContext')?.patchPath
    || ctx?.profileContext?.patchPath
    || (process.env.DSH_PROFILE_DIR ? join(process.env.DSH_PROFILE_DIR, 'cordis.patch.yml') : '')
    || join(dshHomeRoot(), 'profiles', 'desktop', 'cordis.patch.yml')
  )
  try {
    if (patchPath && existsSync(patchPath)) {
      const yamlText = readFileSync(patchPath, 'utf8')
      const configs = parseCordisPatchMcpEntries(yamlText)
      for (const cfg of configs) {
        const raw = normalizeHostConfigToRawServer(cfg, 'DSH 宿主', patchPath)
        if (!raw) continue
        const normId = normalizeAcpServerName(raw.name)
        if (!byId.has(normId)) byId.set(normId, raw)
      }
    }
  } catch {}

  return Array.from(byId.values())
}

function classifyWireType(raw) {
  const tr = classifyMcpTransport(raw)
  if (tr === 'stdio') return 'stdio'
  if (tr === 'http' || tr === 'streamable-http' || tr === 'remote' || tr === 'magpie-hub') return 'http'
  if (tr === 'sse') return 'sse'
  return 'unsupported'
}

function isRawServerReady(raw) {
  if (!raw) return false
  const wireType = classifyWireType(raw)
  if (wireType === 'stdio') {
    return Boolean(resolveExecutable(raw.command))
  }
  if (wireType === 'http' || wireType === 'sse') {
    try {
      const parsed = new URL(String(raw.url || '').trim())
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      return false
    }
  }
  return false
}

export function buildSessionMcpCandidatesForAgent(agentId, spec = {}, ctx = null, options = {}) {
  const family = inferClientFamily(agentId, spec)
  const { rawServers } = readRawClientMcpServers(family, spec, options)
  const hostServers = discoverRawHostDshMcpServers(ctx, options)

  const byId = new Map()
  for (const srv of rawServers) {
    const id = normalizeAcpServerName(srv.name)
    const cur = byId.get(id) ?? { id, clientRaw: null, hostRaw: null }
    if (!cur.clientRaw || (!cur.clientRaw.enabled && srv.enabled)) {
      cur.clientRaw = srv
    }
    byId.set(id, cur)
  }
  for (const hSrv of hostServers) {
    const id = normalizeAcpServerName(hSrv.name)
    const cur = byId.get(id) ?? { id, clientRaw: null, hostRaw: null }
    cur.hostRaw = hSrv
    byId.set(id, cur)
  }

  const out = []
  for (const { id, clientRaw, hostRaw } of byId.values()) {
    const nativeState = clientRaw ? (clientRaw.enabled ? 'enabled' : 'disabled') : 'absent'
    const inDshHost = Boolean(hostRaw)
    const preferredRaw = (clientRaw && (isRawServerReady(clientRaw) || !hostRaw)) ? clientRaw : (hostRaw ?? clientRaw)
    const transport = classifyMcpTransport(preferredRaw)
    const wireType = classifyWireType(preferredRaw)
    const ready = isRawServerReady(preferredRaw) || Boolean(hostRaw && isRawServerReady(hostRaw))
    const sourceLabel = clientRaw
      ? (inDshHost ? `${clientRaw.source} · DSH 宿主` : clientRaw.source)
      : 'DSH 宿主'
    out.push({
      id,
      name: (clientRaw?.name || hostRaw?.name || id),
      transport,
      wireType,
      summary: safeTargetSummary(preferredRaw),
      inDshHost,
      nativeState,
      sourceLabel,
      ready,
    })
  }

  // Sort: enabled first -> disabled -> absent, preserving name stability
  const rank = { enabled: 0, disabled: 1, absent: 2 }
  out.sort((a, b) => (rank[a.nativeState] - rank[b.nativeState]) || a.name.localeCompare(b.name))
  return out
}

function kvObjectToAcpPairs(obj, { validateHttpHeader = false } = {}) {
  const src = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  const pairs = []
  const seen = new Set()
  for (const [rawKey, rawVal] of Object.entries(src)) {
    const k = String(rawKey ?? '').trim()
    if (!k) continue
    const v = String(rawVal ?? '')
    if (validateHttpHeader) {
      try {
        validateHeaderName(k)
        validateHeaderValue(k, v)
      } catch {
        continue
      }
      const lower = k.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      pairs.push({ name: k, value: v })
    } else {
      if (k.includes('=') || k.includes('\0') || seen.has(k)) continue
      seen.add(k)
      pairs.push({ name: k, value: v })
    }
  }
  return pairs
}

function toAcpWireMcpServer(name, raw, { supportsHttp, supportsSse }) {
  if (!raw || typeof raw !== 'object') return null
  const wireType = classifyWireType(raw)
  if (wireType === 'stdio') {
    const rawCmd = String(raw.command || '').trim()
    const resolvedCmd = resolveExecutable(rawCmd) || expandHome(rawCmd)
    if (!resolvedCmd || !isAbsolute(resolvedCmd)) return null
    const args = Array.isArray(raw.args) ? raw.args.filter(a => typeof a === 'string') : []
    const env = kvObjectToAcpPairs(raw.env, { validateHttpHeader: false })
    // ACP stdio McpServer must NOT carry a `type` property (packages/acp/acp/src/mcp.ts & zcode-acp)
    return {
      name,
      command: resolvedCmd,
      args,
      env,
    }
  }
  if (wireType === 'http' || wireType === 'sse') {
    if (wireType === 'http' && !supportsHttp) return null
    if (wireType === 'sse' && !supportsSse) return null
    const rawUrl = String(raw.url || '').trim()
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    } catch {
      return null
    }
    const headers = kvObjectToAcpPairs(raw.headers, { validateHttpHeader: true })
    return {
      name,
      type: wireType,
      url: rawUrl,
      headers,
    }
  }
  return null
}

export function buildSessionMcpServers(spec, agentCapabilities = {}, ctx = null, options = {}) {
  const forwarded = Array.isArray(spec.forwardMcpIds) ? spec.forwardMcpIds : []
  const custom = Array.isArray(spec.extraMcpServers) ? spec.extraMcpServers : []
  if (forwarded.length === 0 && custom.length === 0) return []

  const family = inferClientFamily(spec.id ?? '', spec)
  const supportsHttp = Boolean(agentCapabilities?.mcpCapabilities?.http || family === 'zcode')
  const supportsSse = Boolean(agentCapabilities?.mcpCapabilities?.sse || family === 'zcode')

  const { rawServers } = readRawClientMcpServers(family, spec, options)
  const hostServers = discoverRawHostDshMcpServers(ctx, options)

  const clientById = new Map()
  const nativeEnabledIds = new Set()
  for (const srv of rawServers) {
    const id = normalizeAcpServerName(srv.name)
    if (!clientById.has(id) || (!clientById.get(id).enabled && srv.enabled)) {
      clientById.set(id, srv)
    }
    if (srv.enabled) nativeEnabledIds.add(id)
  }

  const hostById = new Map()
  for (const hSrv of hostServers) {
    const id = normalizeAcpServerName(hSrv.name)
    if (!hostById.has(id)) hostById.set(id, hSrv)
  }

  const seenNames = new Set(nativeEnabledIds)
  const out = []

  for (const rawId of forwarded) {
    const id = normalizeAcpServerName(rawId)
    if (seenNames.has(id)) continue
    const cSrv = clientById.get(id)
    const hSrv = hostById.get(id)
    const chosen = (cSrv && isRawServerReady(cSrv))
      ? cSrv
      : (hSrv && isRawServerReady(hSrv) ? hSrv : (cSrv ?? hSrv))
    if (!chosen) continue
    const wire = toAcpWireMcpServer(id, chosen, { supportsHttp, supportsSse })
    if (wire) {
      out.push(wire)
      seenNames.add(id)
    }
  }

  for (const item of custom) {
    if (!item || typeof item !== 'object' || typeof item.name !== 'string' || !item.name.trim()) continue
    const id = normalizeAcpServerName(item.name)
    if (seenNames.has(id)) continue
    const wire = toAcpWireMcpServer(id, item, { supportsHttp, supportsSse })
    if (wire) {
      out.push(wire)
      seenNames.add(id)
    }
  }

  return out
}

/* -------------------------------------------------------------------------- */
/* Agent Normalization, Progressive Disclosure & Persistent Store             */
/* -------------------------------------------------------------------------- */

function normalizePromptDisclosure(value) {
  if (value === 'full' || value === 'none' || value === 'compact') return value
  return 'compact'
}

export function normalizeAgentEntry(id, value, fallback = {}) {
  const raw = value && typeof value === 'object' ? value : {}
  const base = fallback && typeof fallback === 'object' ? fallback : {}
  const parsedCmdLine = (!raw.command && typeof raw.commandLine === 'string' && raw.commandLine.trim())
    ? parseCommandLine(raw.commandLine)
    : null
  const command = typeof raw.command === 'string' && raw.command.trim()
    ? raw.command.trim()
    : (parsedCmdLine?.command || (typeof base.command === 'string' ? base.command.trim() : ''))
  if (!command) return null
  const args = Array.isArray(raw.args)
    ? raw.args.filter(a => typeof a === 'string')
    : (parsedCmdLine
      ? parsedCmdLine.args
      : (Array.isArray(base.args) ? base.args.filter(a => typeof a === 'string') : []))
  const envSrc = raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)
    ? raw.env
    : (base.env && typeof base.env === 'object' && !Array.isArray(base.env) ? base.env : {})
  const cfgSrc = raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config)
    ? raw.config
    : (base.config && typeof base.config === 'object' && !Array.isArray(base.config) ? base.config : {})

  const pickOptionalStr = (key) => {
    if (raw[key] !== undefined) {
      const trimmed = String(raw[key] ?? '').trim()
      return trimmed.length > 0 ? trimmed : undefined
    }
    const baseTrimmed = String(base[key] ?? '').trim()
    return baseTrimmed.length > 0 ? baseTrimmed : undefined
  }

  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim()
      : (typeof base.name === 'string' && base.name.trim() ? base.name.trim() : id),
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : (base.enabled !== undefined ? Boolean(base.enabled) : true),
    autoLaunch: raw.autoLaunch !== undefined ? Boolean(raw.autoLaunch) : (base.autoLaunch !== undefined ? Boolean(base.autoLaunch) : true),
    allowResume: raw.allowResume !== undefined ? Boolean(raw.allowResume) : (base.allowResume !== undefined ? Boolean(base.allowResume) : true),
    command,
    args,
    mode: pickOptionalStr('mode'),
    modeSource: pickOptionalStr('modeSource'),
    modeConfigId: pickOptionalStr('modeConfigId'),
    permission: (raw.permission ?? base.permission) === 'reject'
      ? 'reject'
      : ((raw.permission ?? base.permission) === 'ask-write' ? 'ask-write' : 'allow'),
    cwd: pickOptionalStr('cwd'),
    model: pickOptionalStr('model'),
    reasoning: pickOptionalStr('reasoning'),
    reasoningConfigId: pickOptionalStr('reasoningConfigId'),
    whenToUse: typeof raw.whenToUse === 'string'
      ? raw.whenToUse.trim().slice(0, 600)
      : (typeof base.whenToUse === 'string' ? base.whenToUse.trim().slice(0, 600) : ''),
    instructions: typeof raw.instructions === 'string'
      ? raw.instructions.trim().slice(0, 4000)
      : (typeof base.instructions === 'string' ? base.instructions.trim().slice(0, 4000) : ''),
    forwardMcpIds: Array.isArray(raw.forwardMcpIds)
      ? raw.forwardMcpIds.filter(x => typeof x === 'string')
      : (Array.isArray(base.forwardMcpIds) ? base.forwardMcpIds.filter(x => typeof x === 'string') : []),
    extraMcpServers: Array.isArray(raw.extraMcpServers)
      ? raw.extraMcpServers.filter(x => x && typeof x === 'object')
      : (Array.isArray(base.extraMcpServers) ? base.extraMcpServers.filter(x => x && typeof x === 'object') : []),
    env: Object.fromEntries(Object.entries(envSrc).filter(([, v]) => typeof v === 'string')),
    config: Object.fromEntries(Object.entries(cfgSrc).filter(([, v]) => typeof v === 'string')),
  }
}

export function loadMergedSettings(seedConfig, settingsPath, legacyPath = legacyMirrorSettingsPath()) {
  const sourcePath = existsSync(settingsPath)
    ? settingsPath
    : (legacyPath && existsSync(legacyPath) ? legacyPath : settingsPath)
  const savedDoc = readJsonSafe(sourcePath, { version: 3, promptDisclosure: 'compact', agents: {}, deleted: [] })
  const deleted = new Set(Array.isArray(savedDoc.deleted) ? savedDoc.deleted : [])
  const promptDisclosure = normalizePromptDisclosure(savedDoc.promptDisclosure)
  const map = new Map()
  const seedAgents = seedConfig && typeof seedConfig === 'object' ? seedConfig : {}
  const savedAgents = savedDoc.agents && typeof savedDoc.agents === 'object' ? savedDoc.agents : {}

  for (const [id, seed] of Object.entries(seedAgents)) {
    if (!AGENT_ID_PATTERN.test(id) || deleted.has(id)) continue
    const merged = normalizeAgentEntry(id, savedAgents[id], seed)
    if (merged) map.set(id, merged)
  }
  for (const [id, saved] of Object.entries(savedAgents)) {
    if (!AGENT_ID_PATTERN.test(id) || deleted.has(id) || map.has(id)) continue
    const entry = normalizeAgentEntry(id, saved)
    if (entry) map.set(id, entry)
  }
  return { map, deleted, promptDisclosure }
}

function persistSettings(settingsPath, agentsMap, deletedSet, promptDisclosure) {
  const agents = {}
  for (const [id, spec] of agentsMap.entries()) {
    agents[id] = {
      name: spec.name,
      enabled: spec.enabled,
      autoLaunch: spec.autoLaunch,
      allowResume: spec.allowResume !== false,
      command: spec.command,
      args: spec.args,
      permission: spec.permission,
      ...(spec.mode ? { mode: spec.mode } : {}),
      ...(spec.modeSource ? { modeSource: spec.modeSource } : {}),
      ...(spec.modeConfigId ? { modeConfigId: spec.modeConfigId } : {}),
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.reasoning ? { reasoning: spec.reasoning } : {}),
      ...(spec.reasoningConfigId ? { reasoningConfigId: spec.reasoningConfigId } : {}),
      ...(spec.whenToUse ? { whenToUse: spec.whenToUse } : {}),
      ...(spec.instructions ? { instructions: spec.instructions } : {}),
      ...(spec.forwardMcpIds?.length ? { forwardMcpIds: spec.forwardMcpIds } : {}),
      ...(spec.extraMcpServers?.length ? { extraMcpServers: spec.extraMcpServers } : {}),
      env: spec.env ?? {},
      ...(Object.keys(spec.config ?? {}).length ? { config: spec.config } : {}),
    }
  }
  atomicWriteJson(settingsPath, {
    version: 3,
    promptDisclosure: normalizePromptDisclosure(promptDisclosure),
    agents,
    deleted: Array.from(deletedSet),
  })
}

function estimateTokensApprox(str) {
  if (!str) return 0
  let cjk = 0
  let rest = 0
  for (const ch of str) {
    if (ch.charCodeAt(0) > 0x2E80) cjk += 1
    else rest += 1
  }
  return Math.ceil(cjk * 0.65 + rest * 0.28)
}

function buildRoutingPromptText(agentsMap, promptDisclosure) {
  const mode = normalizePromptDisclosure(promptDisclosure)
  if (mode === 'none') return ''
  const enabled = Array.from(agentsMap.values()).filter(a => a.enabled !== false && a.autoLaunch !== false)
  if (enabled.length === 0) return ''

  if (mode === 'compact') {
    const items = enabled.map((spec) => {
      const brief = spec.whenToUse
        ? spec.whenToUse.replace(/\s+/g, ' ').slice(0, 42) + (spec.whenToUse.length > 42 ? '…' : '')
        : spec.name
      const contTag = spec.allowResume === false ? ' [clean-slate only]' : ''
      return `- \`${spec.id}\` (${spec.name})${contTag}: ${brief}`
    })
    return [
      'External ACP subagents (`delegate_acp`; load `list_acp_agents` for full profiles):',
      ...items,
      'Do NOT reuse prior sessions blindly: for resumable agents, pass `resumeChildId` ONLY when directly iterating on that subagent\'s prior context; omit `resumeChildId` for independent tasks or unbiased fresh review (never pass `resumeChildId` for `[clean-slate only]` agents). End your turn after delegating.',
    ].join('\n')
  }

  const lines = enabled.map((spec) => {
    const modelNote = spec.model ? ` [model: ${spec.model}]` : ''
    const contNote = spec.allowResume === false ? ' [clean-slate only: resumeChildId forbidden]' : ' [resumable on demand]'
    const useNote = spec.whenToUse ? ` — ${spec.whenToUse}` : ''
    return `- \`${spec.id}\` (${spec.name})${modelNote}${contNote}${useNote}`
  })
  return [
    'External ACP agents available for asynchronous delegation (`delegate_acp`):',
    ...lines,
    'Session continuation policy: do NOT pass `resumeChildId` by default. Decide per task — pass `resumeChildId` ONLY when continuing the exact same thread of investigation/edits; omit `resumeChildId` for new topics or clean-slate independent review. Never pass `resumeChildId` to `[clean-slate only]` agents. End your turn after delegating without polling.',
  ].join('\n')
}

/* -------------------------------------------------------------------------- */
/* Continuation Ledger (childId <-> remoteSessionId & parentSessionId)        */
/* -------------------------------------------------------------------------- */

function readContinuationLedger() {
  const primary = hubSessionsPath()
  const legacy = legacyMirrorSessionsPath()
  const sourcePath = existsSync(primary) ? primary : (existsSync(legacy) ? legacy : primary)
  const doc = readJsonSafe(sourcePath, { sessions: {} })
  return doc.sessions && typeof doc.sessions === 'object' ? doc.sessions : {}
}

// Tombstones for sessions the user deleted. A cancelled run (or its deferred
// post-turn checkpoint) can finish AFTER the delete request and would otherwise
// recreate the ledger row it just removed.
const deletedSessionIds = new Set()

function recordContinuationEntry(childId, record, { preserveUpdatedAt = false } = {}) {
  if (deletedSessionIds.has(childId)) return
  const sessions = readContinuationLedger()
  const prev = sessions[childId] ?? {}
  sessions[childId] = {
    ...prev,
    ...record,
    updatedAt: preserveUpdatedAt && prev.updatedAt ? prev.updatedAt : Date.now(),
  }
  const entries = Object.entries(sessions)
    .sort(([, a], [, b]) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0))
    .slice(0, MAX_STORED_SESSIONS)
  try {
    atomicWriteJson(hubSessionsPath(), { sessions: Object.fromEntries(entries) })
  } catch {}
  emitHubEvent('session', { childId })
}

function lookupContinuationEntry(resumeChildId) {
  const needle = String(resumeChildId ?? '').trim()
  if (!needle) return null
  const sessions = readContinuationLedger()
  if (sessions[needle]) return { childId: needle, ...sessions[needle] }
  const matches = Object.entries(sessions).filter(([id]) => id.startsWith(needle))
  if (matches.length === 1) return { childId: matches[0][0], ...matches[0][1] }
  return null
}

/* -------------------------------------------------------------------------- */
/* Disjoint Token Accounting + ZCode SQLite Per-Step Usage & Context Window   */
/* -------------------------------------------------------------------------- */

function toNonNegInt(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0
}

export function splitDisjointInputTokens(rawInput, cacheRead, cacheWrite, output, reportedTotal, reasoning = 0) {
  const cacheSum = cacheRead + cacheWrite
  if (rawInput <= 0) return 0
  if (cacheSum <= 0) return rawInput
  if (reportedTotal > 0) {
    const diffInclusive = Math.min(
      Math.abs(reportedTotal - (rawInput + output)),
      Math.abs(reportedTotal - (rawInput + output + reasoning)),
    )
    const diffDisjoint = Math.min(
      Math.abs(reportedTotal - (rawInput + cacheSum + output)),
      Math.abs(reportedTotal - (rawInput + cacheSum + output + reasoning)),
    )
    if (diffDisjoint < diffInclusive) {
      return rawInput
    }
  } else if (rawInput < cacheSum) {
    // Provider omitted totalTokens and reported inputTokens smaller than cacheSum:
    // rawInput cannot include cacheSum, so it is already disjoint uncached input.
    return rawInput
  }
  return Math.max(0, rawInput - cacheSum)
}

export function reconcileOutputAndReasoning(promptTokens, rawOut, rawReasoning, reportedTotal = 0) {
  const out = toNonNegInt(rawOut)
  const reasoning = toNonNegInt(rawReasoning)
  if (reasoning <= 0) return { outputTokens: out, reasoningTokens: 0 }
  const tot = toNonNegInt(reportedTotal)
  if (tot > 0) {
    const diffDisjoint = Math.abs(tot - (promptTokens + out + reasoning))
    const diffInclusive = Math.abs(tot - (promptTokens + out))
    if (diffDisjoint < diffInclusive) {
      return { outputTokens: out + reasoning, reasoningTokens: reasoning }
    }
  }
  if (reasoning > out) {
    return { outputTokens: out + reasoning, reasoningTokens: reasoning }
  }
  return { outputTokens: out, reasoningTokens: reasoning }
}

export function normalizeDisjointUsage(reported, context) {
  if (reported && typeof reported === 'object') {
    const rawIn = toNonNegInt(reported.inputTokens)
    const rawOut = toNonNegInt(reported.outputTokens)
    const cacheRead = toNonNegInt(reported.cachedReadTokens ?? reported.cacheReadTokens)
    const cacheWrite = toNonNegInt(reported.cachedWriteTokens ?? reported.cacheWriteTokens)
    const rawReasoning = toNonNegInt(reported.thoughtTokens ?? reported.reasoningTokens)
    const tot = toNonNegInt(reported.totalTokens)
    if (rawIn > 0 || rawOut > 0 || rawReasoning > 0 || cacheRead > 0 || cacheWrite > 0 || tot > 0) {
      const uncachedIn = tot > 0 && rawIn === 0 && cacheRead === 0 && cacheWrite === 0
        ? Math.max(0, tot - Math.max(rawOut, rawReasoning))
        : splitDisjointInputTokens(rawIn, cacheRead, cacheWrite, rawOut, tot, rawReasoning)
      const promptTokens = uncachedIn + cacheRead + cacheWrite
      const { outputTokens, reasoningTokens } = reconcileOutputAndReasoning(promptTokens, rawOut, rawReasoning, tot)
      const totalTokens = promptTokens + outputTokens
      return {
        inputTokens: uncachedIn,
        outputTokens,
        cacheReadTokens: cacheRead,
        totalTokens,
        ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      }
    }
  }
  if (context && typeof context.used === 'number' && context.used > 0) {
    const used = toNonNegInt(context.used)
    return {
      inputTokens: used,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalTokens: used,
    }
  }
  return undefined
}

let cachedNodeSqlite = undefined
function loadNodeSqlite() {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite')
    cachedNodeSqlite = typeof mod?.DatabaseSync === 'function' ? mod : null
  } catch {
    cachedNodeSqlite = null
  }
  return cachedNodeSqlite
}

function querySqliteRows(dbPath, sql) {
  if (!dbPath || !existsSync(dbPath)) return null
  // Prefer the in-process binding: /usr/bin/sqlite3 never exists on Windows.
  const sqlite = loadNodeSqlite()
  if (sqlite) {
    let db
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
      const rows = db.prepare(sql).all()
      return Array.isArray(rows) ? rows : []
    } catch {
      // Fall through to the CLI binary when the binding refuses this database.
    } finally {
      try { db?.close?.() } catch {}
    }
  }
  if (process.platform === 'win32' && !existsSync('/usr/bin/sqlite3')) return null
  try {
    const out = execFileSync('/usr/bin/sqlite3', ['-readonly', '-json', dbPath, sql], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!out) return []
    const parsed = JSON.parse(out)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return null
  }
}

function zcodeDbPath() {
  return join(homedir(), '.zcode', 'cli', 'db', 'db.sqlite')
}

function minimaxDbPath() {
  return join(homedir(), '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite')
}

export function queryZcodeModelUsageRows(remoteSessionId) {
  if (typeof remoteSessionId !== 'string' || !remoteSessionId.startsWith('zc-')) return null
  const zsid = remoteSessionId.slice(3)
  if (!ZCODE_SESSION_ID_RE.test(zsid)) return null
  const sql = `SELECT id, query_source, status, provider_id, model_id, started_at, first_token_at, completed_at, input_tokens, output_tokens, reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens, provider_total_tokens, computed_total_tokens FROM model_usage WHERE session_id = '${zsid}' AND COALESCE(query_source, '') NOT IN ('session_title', 'goal_summary_title') ORDER BY started_at ASC, id ASC`
  return querySqliteRows(zcodeDbPath(), sql)
}

export function queryMinimaxTokenUsageRows(remoteSessionId) {
  if (typeof remoteSessionId !== 'string' || !MINIMAX_SESSION_ID_RE.test(remoteSessionId)) return null
  const sql = `SELECT id, model, ts, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, raw FROM local_runtime_token_usage WHERE session_id = '${remoteSessionId}' ORDER BY ts ASC, id ASC`
  return querySqliteRows(minimaxDbPath(), sql)
}

function normalizeUsageRowCollection(rows, extractFields) {
  if (!Array.isArray(rows) || rows.length === 0) return undefined
  let uncachedIn = 0
  let out = 0
  let cacheRead = 0
  let cacheWrite = 0
  let reasoning = 0
  let route
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const f = extractFields(row)
    const stepUncachedIn = f.alreadyDisjoint && f.rTot <= 0
      ? f.rIn
      : splitDisjointInputTokens(f.rIn, f.rCacheRead, f.rCacheWrite, f.rOut, f.rTot, f.rReason)
    const stepPrompt = stepUncachedIn + f.rCacheRead + f.rCacheWrite
    const reconciled = reconcileOutputAndReasoning(stepPrompt, f.rOut, f.rReason, f.rTot)
    uncachedIn += stepUncachedIn
    out += reconciled.outputTokens
    cacheRead += f.rCacheRead
    cacheWrite += f.rCacheWrite
    reasoning += reconciled.reasoningTokens
    if (f.route) route = f.route
  }
  const totalTokens = uncachedIn + cacheRead + cacheWrite + out
  if (totalTokens <= 0) return undefined
  return {
    usage: {
      inputTokens: uncachedIn,
      outputTokens: out,
      cacheReadTokens: cacheRead,
      totalTokens,
      ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
      ...(reasoning > 0 ? { reasoningTokens: reasoning } : {}),
    },
    route,
  }
}

export function normalizeZcodeUsageRows(rows) {
  return normalizeUsageRowCollection(rows, (row) => {
    const prov = typeof row.provider_id === 'string' ? row.provider_id.trim() : ''
    const mod = typeof row.model_id === 'string' ? row.model_id.trim() : ''
    const route = mod ? { provider: prov || 'zcode', model: mod } : undefined
    return {
      rIn: toNonNegInt(row.input_tokens),
      rOut: toNonNegInt(row.output_tokens),
      rCacheRead: toNonNegInt(row.cache_read_input_tokens),
      rCacheWrite: toNonNegInt(row.cache_creation_input_tokens),
      rReason: toNonNegInt(row.reasoning_tokens),
      rTot: toNonNegInt(row.provider_total_tokens ?? row.computed_total_tokens),
      alreadyDisjoint: false,
      route,
    }
  })
}

export function normalizeMinimaxUsageRows(rows) {
  return normalizeUsageRowCollection(rows, (row) => {
    const mod = typeof row.model === 'string' ? row.model.trim() : ''
    let rawTotal = 0
    if (typeof row.raw === 'string' && row.raw.trim().startsWith('{')) {
      try {
        rawTotal = toNonNegInt(JSON.parse(row.raw)?.totalTokens)
      } catch {}
    }
    return {
      rIn: toNonNegInt(row.input_tokens),
      rOut: toNonNegInt(row.output_tokens),
      rCacheRead: toNonNegInt(row.cache_read_tokens),
      rCacheWrite: toNonNegInt(row.cache_write_tokens),
      rReason: toNonNegInt(row.reasoning_tokens),
      rTot: rawTotal,
      alreadyDisjoint: true,
      route: mod ? { provider: 'minimax', model: mod } : undefined,
    }
  })
}

export function consumeNewSqliteStepUsage(family, remoteSessionId, consumedRowIds, queryFn = undefined) {
  if (!(consumedRowIds instanceof Set)) return null
  if (family !== 'zcode' && family !== 'minimax') return null
  const reader = queryFn ?? (family === 'minimax' ? queryMinimaxTokenUsageRows : queryZcodeModelUsageRows)
  const rows = reader(remoteSessionId)
  const fresh = (rows ?? []).filter((r) => {
    if (!r || consumedRowIds.has(r.id)) return false
    return family === 'zcode' ? r.status === 'completed' : true
  })
  if (fresh.length === 0) return null
  for (const r of fresh) consumedRowIds.add(r.id)
  const normalized = family === 'minimax' ? normalizeMinimaxUsageRows(fresh) : normalizeZcodeUsageRows(fresh)
  if (!normalized) return null
  return { ...normalized, rowCount: fresh.length }
}

export function consumeNewZcodeStepUsage(family, remoteSessionId, consumedRowIds, queryFn = queryZcodeModelUsageRows) {
  if (family !== 'zcode') return null
  return consumeNewSqliteStepUsage(family, remoteSessionId, consumedRowIds, queryFn)
}

export async function resolveTurnTokenUsage(
  family,
  remoteSessionId,
  consumedRowIds,
  reportedUsage,
  contextUsage,
  { priorZcodeRowsConsumed = 0, priorSqliteRowsConsumed, queryFn = undefined } = {},
) {
  const priorConsumed = priorSqliteRowsConsumed ?? priorZcodeRowsConsumed
  if ((family === 'zcode' || family === 'minimax') && consumedRowIds instanceof Set) {
    let stepResult = consumeNewSqliteStepUsage(family, remoteSessionId, consumedRowIds, queryFn)
    if (!stepResult) {
      await new Promise(r => setTimeout(r, family === 'minimax' ? 150 : 260))
      stepResult = consumeNewSqliteStepUsage(family, remoteSessionId, consumedRowIds, queryFn)
    }
    if (stepResult) return stepResult
    if (priorConsumed > 0) {
      // Earlier steps in this turn already consumed SQLite rows;
      // never fall back to turn-aggregate reportedUsage to avoid double-counting.
      return { usage: undefined, route: undefined }
    }
  }
  const usage = normalizeDisjointUsage(reportedUsage, contextUsage)
  return { usage, route: undefined }
}

export function extractEffectiveModelHint(family, specModel = '', catalogCurrent = '') {
  const direct = String(specModel || '').trim()
  if (direct) return direct
  const probed = String(catalogCurrent || '').trim()
  if (probed) return probed
  const home = homedir()
  try {
    if (family === 'zcode') {
      const doc = readJsonSafe(join(home, '.zcode', 'cli', 'config.json'), {})
      if (typeof doc?.model === 'string' && doc.model.trim()) return doc.model.trim()
    } else if (family === 'minimax') {
      const cfgPath = join(home, '.minimax', 'config.yaml')
      if (existsSync(cfgPath)) {
        const raw = readFileSync(cfgPath, 'utf8')
        const m = /^defaultModel:\s*(.+)$/m.exec(raw)
        if (m && m[1]) {
          const clean = m[1].replace(/#.*$/, '').replace(/^["']+|["']+$/g, '').trim()
          if (clean) return clean
        }
      }
    } else if (family === 'opencode') {
      const doc = readJsonSafe(join(home, '.config', 'opencode', 'opencode.json'), {})
      if (typeof doc?.model === 'string' && doc.model.trim()) return doc.model.trim()
    } else if (family === 'codex') {
      const cfgPath = join(home, '.codex', 'config.toml')
      if (existsSync(cfgPath)) {
        const raw = readFileSync(cfgPath, 'utf8')
        const m = /^model\s*=\s*["']?([^"'\s#]+)["']?/m.exec(raw)
        if (m && m[1]) return m[1].trim()
      }
    }
  } catch {}
  return ''
}

function normalizeModelLeafForWindow(rawModel) {
  let s = String(rawModel || '').trim()
  if (!s) return ''
  try { s = decodeURIComponent(s) } catch {}
  const mm = /^m:([^:]+):(.+?)(?::v:([^:]*))?$/.exec(s)
  if (mm) s = mm[2]
  s = s.replace(/:v:[^:]*$/, '')
  const parts = s.split(/[/:~]/).filter(Boolean)
  return parts[parts.length - 1] || s
}

function readConfiguredModelContextLimit(family, modelStr) {
  if (!modelStr) return 0
  const home = homedir()
  const leaf = normalizeModelLeafForWindow(modelStr).toLowerCase()
  try {
    if (family === 'zcode') {
      const doc = readJsonSafe(join(home, '.zcode', 'cli', 'config.json'), {})
      for (const prov of Object.values(doc?.provider ?? {})) {
        for (const [mKey, mVal] of Object.entries(prov?.models ?? {})) {
          const ctxLim = toNonNegInt(mVal?.limit?.context ?? mVal?.contextWindow)
          if (ctxLim > 0 && (mKey.toLowerCase() === leaf || modelStr.toLowerCase().endsWith(`/${mKey.toLowerCase()}`))) {
            return ctxLim
          }
        }
      }
    } else if (family === 'opencode') {
      const doc = readJsonSafe(join(home, '.config', 'opencode', 'opencode.json'), {})
      for (const prov of Object.values(doc?.provider ?? {})) {
        for (const [mKey, mVal] of Object.entries(prov?.models ?? {})) {
          const ctxLim = toNonNegInt(mVal?.limit?.context ?? mVal?.contextWindow)
          if (ctxLim > 0 && (mKey.toLowerCase() === leaf || modelStr.toLowerCase().endsWith(`/${mKey.toLowerCase()}`))) {
            return ctxLim
          }
        }
      }
    } else if (family === 'minimax') {
      const catPath = join(home, '.minimax', 'cache', 'models-dev-catalog.json')
      if (existsSync(catPath)) {
        const cat = readJsonSafe(catPath, {})
        for (const prov of Object.values(cat ?? {})) {
          for (const [mKey, mVal] of Object.entries(prov?.models ?? {})) {
            const ctxLim = toNonNegInt(mVal?.limit?.context)
            if (ctxLim > 0 && mKey.toLowerCase() === leaf) return ctxLim
          }
        }
      }
    }
  } catch {}
  return 0
}

export function resolveAgentContextWindow(family, specModel = '', catalogCurrent = '') {
  const effectiveModel = extractEffectiveModelHint(family, specModel, catalogCurrent)
  const configured = readConfiguredModelContextLimit(family, effectiveModel)
  if (configured > 0) return configured

  const leaf = normalizeModelLeafForWindow(effectiveModel)
  if (leaf) {
    if (/claude/i.test(leaf)) return 200_000
    if (/magpie/i.test(effectiveModel)) return 1_000_000
    if (/minimax-m3|m3\.1|\bm3\b/i.test(leaf)) return 512_000
    if (/dfmodel|deepseek-flash|deepseek-v4|glm-5\.3|qfmodel|qwen3\.8|gemini/i.test(leaf)) return 1_000_000
    if (/gpt-5|codex/i.test(leaf)) return 400_000
    if (/kimi|moonshot|step-5|stepfun/i.test(leaf)) return 256_000
    if (/deepseek/i.test(leaf)) return 128_000
  }
  if (/magpie/i.test(effectiveModel)) return 1_000_000

  if (family === 'zcode' || family === 'gemini' || family === 'antigravity' || family === 'dsh-acp') return 1_048_576
  if (family === 'minimax') return 512_000
  if (family === 'codex') return 400_000
  return 200_000
}

/* -------------------------------------------------------------------------- */
/* ACP Tool Call Reducer & Native DSH Live Stream Projector                   */
/* -------------------------------------------------------------------------- */

export class AcpToolCallReducer {
  constructor() {
    this.calls = new Map()
  }

  apply(update) {
    const callId = String(update.toolCallId || makeId('acp-tool'))
    const prev = this.calls.get(callId) ?? {
      toolCallId: callId,
      status: 'pending',
      title: undefined,
      kind: undefined,
      name: undefined,
      rawInput: undefined,
      input: undefined,
      rawOutput: undefined,
      content: undefined,
    }
    const next = {
      ...prev,
      ...(typeof update.title === 'string' && update.title ? { title: update.title } : {}),
      ...(typeof update.kind === 'string' && update.kind ? { kind: update.kind } : {}),
      ...(typeof update.name === 'string' && update.name ? { name: update.name } : {}),
      ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
      ...(update.input !== undefined ? { input: update.input } : {}),
      ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {}),
      ...(Array.isArray(update.content) && update.content.length > 0 ? { content: update.content } : {}),
      ...(typeof update.status === 'string' && update.status ? { status: update.status } : {}),
    }
    this.calls.set(callId, next)
    return next
  }
}

export function safeAppendEvent(session, type, data, opts = undefined, ctx = undefined) {
  try {
    return opts !== undefined ? session.append(type, data, opts) : session.append(type, data)
  } catch (err) {
    ctx?.logger?.warn?.(`acp-hub: decorative event "${type}" skipped: ${String(err?.message ?? err)}`)
    return null
  }
}

const sessionStreamCounters = new Map()

function getSessionStreamCounter(sessionId) {
  const key = String(sessionId || '')
  let counter = sessionStreamCounters.get(key)
  if (!counter) {
    counter = { attemptNo: 0, revision: 0 }
  } else {
    sessionStreamCounters.delete(key)
  }
  sessionStreamCounters.set(key, counter)
  if (sessionStreamCounters.size > MAX_STORED_SESSIONS) {
    const oldest = sessionStreamCounters.keys().next().value
    if (oldest !== undefined) sessionStreamCounters.delete(oldest)
  }
  return counter
}

export function extractAcpChunkText(content) {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(extractAcpChunkText).join('')
  if (typeof content === 'object') {
    if ((!content.type || content.type === 'text' || content.type === 'thinking' || content.type === 'reasoning') && typeof content.text === 'string') {
      return content.text
    }
    if (typeof content.thinking === 'string') return content.thinking
  }
  return ''
}

function parseFileUriDestination(rawDest) {
  const value = String(rawDest ?? '').trim()
  if (!/^file:\/\//i.test(value)) return null
  const hashIdx = value.indexOf('#')
  const beforeHash = hashIdx >= 0 ? value.slice(0, hashIdx) : value
  const fragment = hashIdx >= 0 ? value.slice(hashIdx) : ''
  let parsed
  try {
    // Query strings on file: URLs carry no filesystem meaning; URL parsing
    // drops them from pathname, matching how paths are resolved below.
    parsed = new URL(beforeHash)
  } catch {
    return null
  }
  if (parsed.protocol !== 'file:') return null
  const host = parsed.hostname
  const pathname = parsed.pathname || ''
  let decodedPath
  try {
    decodedPath = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (!decodedPath || /[\u0000-\u001f\u007f]/.test(decodedPath)) return null
  let localPath
  if (host && host.toLowerCase() !== 'localhost') {
    localPath = `//${host}${pathname}`
  } else if (/^\/[a-z]:(?:[\\/]|$)/i.test(decodedPath)) {
    // file:///C:/foo/bar -> C:/foo/bar (preserve percent-encoding except drive colon)
    localPath = pathname.slice(1).replace(/^([a-z])%3a/i, '$1:')
  } else {
    localPath = pathname
  }
  let decodedForCheck
  try {
    decodedForCheck = decodeURIComponent(localPath)
  } catch {
    return null
  }
  if (/[\u0000-\u001f\u007f]/.test(decodedForCheck)) return null
  const destination = `${localPath}${fragment}`
  const needsAngles = /[\s()<>]/.test(destination) && !/[<>]/.test(destination)
  return {
    localPath: decodedForCheck,
    destination: needsAngles ? `<${destination}>` : destination,
  }
}

/**
 * Rewrite Markdown `file://` link destinations into DSH-native local file paths
 * so DSH's MarkdownFileLink handles both left-click sidebar preview and right-click
 * context menus. Skips fenced/indented code blocks (including inside blockquotes
 * and list items) and inline code spans (including multi-line spans).
 */
export function normalizeFileUriLinksInMarkdown(input, { isDirectory = null } = {}) {
  const source = String(input ?? '')
  if (!/file:\/\//i.test(source)) return source
  const rewriteLinkDestinations = (segment) => {
    let out = ''
    let pos = 0
    while (pos < segment.length) {
      const marker = segment.indexOf('](', pos)
      if (marker < 0) {
        out += segment.slice(pos)
        break
      }
      const destStart = marker + 2
      let uri = ''
      let uriEnd = -1
      if (segment[destStart] === '<') {
        const closeAngle = segment.indexOf('>', destStart + 1)
        if (closeAngle > destStart + 1) {
          const inside = segment.slice(destStart + 1, closeAngle)
          if (/^file:\/\//i.test(inside) && !/[\r\n]/.test(inside)) {
            uri = inside
            uriEnd = closeAngle + 1
          }
        }
      } else if (/^file:\/\//i.test(segment.slice(destStart, destStart + 7))) {
        // Bare destinations may contain balanced parentheses (CommonMark).
        let depth = 0
        let i = destStart
        while (i < segment.length) {
          const ch = segment[i]
          if (ch === '\\' && i + 1 < segment.length) { i += 2; continue }
          if (ch === '(') { depth += 1; i += 1; continue }
          if (ch === ')') {
            if (depth === 0) break
            depth -= 1
            i += 1
            continue
          }
          if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '<' || ch === '>') break
          i += 1
        }
        if (depth === 0 && i > destStart) {
          uri = segment.slice(destStart, i)
          uriEnd = i
        }
      }
      const tailMatch = uriEnd >= 0
        ? /^(?:\s+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))?\s*\)/.exec(segment.slice(uriEnd))
        : null
      const parsed = uriEnd >= 0 && tailMatch ? parseFileUriDestination(uri) : null
      let keepAsIs = !parsed
      if (parsed && typeof isDirectory === 'function') {
        try {
          if (isDirectory(parsed.localPath)) keepAsIs = true
        } catch {}
      }
      if (keepAsIs) {
        out += segment.slice(pos, marker + 2)
        pos = marker + 2
        continue
      }
      const tail = tailMatch[0]
      out += segment.slice(pos, marker) + '](' + parsed.destination + tail
      pos = uriEnd + tail.length
    }
    return out
  }

  // Content used for block classification: peel leading blockquote markers.
  const stripBlockquotes = (line) => {
    let content = line
    let quote = false
    for (;;) {
      const match = /^ {0,3}> ?/.exec(content)
      if (!match) break
      quote = true
      content = content.slice(match[0].length)
    }
    return { content, quote }
  }
  const findBacktickRun = (line, from) => {
    const index = line.indexOf('`', from)
    if (index < 0) return null
    let length = 1
    while (index + length < line.length && line[index + length] === '`') length += 1
    return { index, length }
  }
  const findMatchingRun = (line, from, length) => {
    let pos = from
    for (;;) {
      const run = findBacktickRun(line, pos)
      if (!run) return -1
      if (run.length === length) return run.index
      pos = run.index + run.length
    }
  }
  const isEscaped = (line, index) => {
    let count = 0
    for (let p = index - 1; p >= 0 && line[p] === '\\'; p -= 1) count += 1
    return count % 2 === 1
  }
  // Process one non-code line, carrying an open multi-line inline code span.
  // Conservative on purpose: when a backtick run has no closer on this line,
  // the rest of the paragraph is left untouched rather than risking edits
  // inside a code span that closes on a later line.
  const processInline = (line, pending) => {
    let out = ''
    let i = 0
    if (pending > 0) {
      const closeIdx = findMatchingRun(line, 0, pending)
      if (closeIdx < 0) return { text: out + line, pending }
      out += line.slice(0, closeIdx + pending)
      i = closeIdx + pending
      pending = 0
    }
    for (;;) {
      const run = findBacktickRun(line, i)
      if (!run) {
        out += rewriteLinkDestinations(line.slice(i))
        return { text: out, pending }
      }
      if (isEscaped(line, run.index)) {
        out += rewriteLinkDestinations(line.slice(i, run.index + 1))
        i = run.index + 1
        continue
      }
      const closeIdx = findMatchingRun(line, run.index + run.length, run.length)
      if (closeIdx < 0) {
        out += line.slice(i)
        return { text: out, pending: run.length }
      }
      out += rewriteLinkDestinations(line.slice(i, run.index))
      out += line.slice(run.index, closeIdx + run.length)
      i = closeIdx + run.length
    }
  }

  const parts = source.split(/(\r?\n)/)
  let fenceChar = ''
  let fenceLen = 0
  let fenceQuote = false
  let fenceIndent = 0
  let pendingTicks = 0
  let pendingQuote = false
  let prevBlank = true
  let inIndentedCode = false
  for (let idx = 0; idx < parts.length; idx += 2) {
    const line = parts[idx]
    const { content, quote } = stripBlockquotes(line)
    if (fenceChar) {
      if (fenceQuote && !quote) {
        // The blockquote ended without a closing fence; resume normal handling.
        fenceChar = ''
        fenceLen = 0
        fenceQuote = false
        fenceIndent = 0
      } else {
        if (fenceQuote === quote) {
          const closeMatch = /^([ \t]*)(`+|~+)[ \t]*$/.exec(content)
          if (closeMatch && closeMatch[2][0] === fenceChar && closeMatch[2].length >= fenceLen
            && closeMatch[1].replace(/\t/g, '    ').length <= fenceIndent + 3) {
            fenceChar = ''
            fenceLen = 0
            fenceQuote = false
            fenceIndent = 0
          }
        }
        prevBlank = false
        inIndentedCode = false
        parts[idx] = line
        continue
      }
    }
    // A blank line ends the paragraph (and any open multi-line inline code).
    if (/^[ \t]*$/.test(content)) {
      pendingTicks = 0
      pendingQuote = false
      prevBlank = true
      inIndentedCode = false
      parts[idx] = line
      continue
    }
    // Indented code block (4+ spaces or a tab): leave the line untouched.
    // A nested list item following a non-blank line (without an active indented
    // code block) is prose structure rather than a code block.
    const isIndented = /^(?: {4,}|\t)/.test(content)
    const isNestedListItem = /^ {4,}(?:[-+*]|\d{1,9}[.)])[ \t]+/.test(content)
    if (isIndented && (inIndentedCode || prevBlank || !isNestedListItem)) {
      pendingTicks = 0
      pendingQuote = false
      prevBlank = false
      inIndentedCode = true
      parts[idx] = line
      continue
    }
    inIndentedCode = false
    if (quote !== pendingQuote) {
      pendingTicks = 0
      pendingQuote = quote
    }
    // Fenced code opener: top-level, inside a blockquote, or after a list marker.
    const listStripped = content.replace(/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/, '')
    const topCandidate = content.replace(/^ {0,3}/, '')
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(topCandidate)
      || (listStripped !== content ? /^(`{3,}|~{3,})(.*)$/.exec(listStripped) : null)
    if (openMatch) {
      const marker = openMatch[1]
      const info = openMatch[2] || ''
      if (marker[0] === '~' || !info.includes('`')) {
        fenceChar = marker[0]
        fenceLen = marker.length
        fenceQuote = quote
        fenceIndent = Math.max(0, content.indexOf(marker))
        pendingTicks = 0
        pendingQuote = false
        prevBlank = false
        parts[idx] = line
        continue
      }
    }
    // Other block boundaries end a paragraph: headings, list items, thematic breaks.
    if (/^ {0,3}(?:#{1,6}(?:[ \t]|$)|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)|(?:([-*_])(?:[ \t]*\1){2,})[ \t]*$)/.test(content)) {
      pendingTicks = 0
    }
    const processed = processInline(line, pendingTicks)
    parts[idx] = processed.text
    pendingTicks = processed.pending
    pendingQuote = pendingTicks > 0 ? quote : false
    prevBlank = false
  }
  return parts.join('')
}

/**
 * Predicate for Markdown file-URI normalization: true keeps the link as file:///.
 * - Local directories return true so their links stay for the client interceptor.
 * - UNC/network paths are never probed synchronously (a stat on an unreachable
 *   share can block the Host event loop for seconds); they are preserved as-is
 *   and resolved asynchronously by the client interceptor.
 * - POSIX-style paths are not stat'ed on Windows (Node would resolve them
 *   against the current drive root, e.g. /Users -> C:\Users).
 */
function isExistingDirectoryPath(localPath, cache = null) {
  const clean = String(localPath ?? '').replace(/:(\d+)(?::\d+|-(\d+))?$/, '')
  if (!clean) return false
  if (cache && cache.has(clean)) return cache.get(clean)
  let result = false
  if (/^(?:\\\\|\/\/)/.test(clean)) {
    result = true
  } else {
    const isDriveRooted = /^[A-Za-z]:(?:[\\/]|$)/.test(clean)
    const isPosixAbsolute = clean.startsWith('/')
    const canProbe = process.platform === 'win32' ? isDriveRooted : isPosixAbsolute
    if (canProbe) {
      try {
        result = statSync(clean).isDirectory()
      } catch {
        result = false
      }
    }
  }
  if (cache) cache.set(clean, result)
  return result
}

export class AcpMirrorStream {
  constructor(ctx, session, modelLabel, turnNo = 1, options = {}) {
    this.ctx = ctx
    this.session = session
    this.provider = String(options.provider || 'acp-hub')
    this.model = String(modelLabel || 'acp-model')
    this.turn = turnNo
    this.agent = { id: session.id, session }
    this._streamCounter = getSessionStreamCounter(session?.id)
    this.attempt = undefined
    this.activeBlock = undefined
    this.blocks = []
    this.step = 1
    this.stepSettled = false
    this.settled = false
    this.sawReasoning = Boolean(options.sawReasoning)
    this.sawReasoningPositive = false
    this.sawCacheWritePositive = false
    this.zcodeRowsConsumed = 0
    this.resolveStepUsage = typeof options.resolveStepUsage === 'function' ? options.resolveStepUsage : null
  }

  get attemptNo() {
    return this._streamCounter.attemptNo
  }

  set attemptNo(val) {
    this._streamCounter.attemptNo = val
  }

  get revision() {
    return this._streamCounter.revision
  }

  set revision(val) {
    this._streamCounter.revision = val
  }

  zeroStepUsage() {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    }
  }

  formatStepUsage(raw, { isFinal = false } = {}) {
    if (!raw || typeof raw !== 'object') return undefined
    const inputTokens = toNonNegInt(raw.inputTokens)
    const cacheReadTokens = toNonNegInt(raw.cacheReadTokens)
    const rawCacheWrite = toNonNegInt(raw.cacheWriteTokens)
    const rawReasoning = toNonNegInt(raw.reasoningTokens)
    const promptTokens = inputTokens + cacheReadTokens + rawCacheWrite
    const { outputTokens, reasoningTokens } = reconcileOutputAndReasoning(
      promptTokens,
      raw.outputTokens,
      rawReasoning,
      raw.totalTokens,
    )
    const totalTokens = promptTokens + outputTokens

    if (rawCacheWrite > 0) this.sawCacheWritePositive = true
    if (reasoningTokens > 0) {
      this.sawReasoningPositive = true
      this.sawReasoning = true
    }

    const includeCacheWrite = rawCacheWrite > 0 || this.sawCacheWritePositive || !isFinal
    const includeReasoning = reasoningTokens > 0 || this.sawReasoningPositive || (!isFinal && this.sawReasoning)

    return {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens,
      ...(includeCacheWrite ? { cacheWriteTokens: rawCacheWrite } : {}),
      ...(includeReasoning ? { reasoningTokens } : {}),
    }
  }

  buildRoute(routeOverride) {
    const provider = String(routeOverride?.provider || this.provider || 'acp-hub').trim() || 'acp-hub'
    const model = String(routeOverride?.model || this.model || 'acp-model').trim() || 'acp-model'
    return { kind: 'model', provider, model }
  }

  emit(frame) {
    try {
      this.ctx.emit('agent/assistant-stream', { agent: this.agent, frame })
    } catch {}
  }

  chunk(chunk) {
    if (!this.attempt) return
    const time = Date.now()
    this.attempt.records.push({ type: 'chunk', time, chunk })
    this.emit({
      type: 'chunk',
      attemptId: this.attempt.attemptId,
      revision: ++this.revision,
      index: this.attempt.nextIndex++,
      time,
      chunk,
    })
  }

  beginAttempt() {
    if (this.attempt) return
    if (this.stepSettled) {
      this.nextStep()
    }
    const attemptId = `${this.session.id}:t${this.turn}:${++this.attemptNo}`
    this.attempt = { attemptId, records: [], nextIndex: 0 }
    this.emit({
      type: 'start',
      attemptId,
      revision: ++this.revision,
      turn: this.turn,
      step: this.step,
    })
  }

  closeBlock() {
    const active = this.activeBlock
    if (!active) return
    this.activeBlock = undefined
    if (active.text === '' && active.type !== 'tool-call') return
    if ((active.type === 'text' || active.type === 'reasoning') && active.block) {
      const dirCache = new Map()
      const normalized = normalizeFileUriLinksInMarkdown(active.block.text, {
        isDirectory: path => isExistingDirectoryPath(path, dirCache),
      })
      if (normalized !== active.block.text) {
        active.text = normalized
        active.block.text = normalized
      }
    }
    this.chunk({ type: 'block-end', index: active.index, block: active.block })
  }

  beginBlock(type) {
    this.beginAttempt()
    this.closeBlock()
    const index = this.blocks.length
    const block = type === 'tool-call' ? undefined : { type, text: '' }
    this.blocks.push(block ?? { type: 'tool-call', id: '', name: '', arguments: '' })
    this.activeBlock = { index, type, text: '', block }
    this.chunk({ type: 'block-start', index, blockType: type })
  }

  append(type, value) {
    const body = String(value ?? '')
    if (!body) return
    if (type === 'reasoning') this.sawReasoning = true
    if (!this.activeBlock || this.activeBlock.type !== type) this.beginBlock(type)
    this.activeBlock.text += body
    if (type !== 'tool-call') this.activeBlock.block.text = this.activeBlock.text
    this.chunk({
      type: type === 'reasoning' ? 'reasoning-delta' : 'text-delta',
      index: this.activeBlock.index,
      text: body,
    })
  }

  tool(mergedCall, precomputed = null) {
    this.beginAttempt()
    this.closeBlock()
    const index = this.blocks.length
    const callId = String(precomputed?.callId ?? mergedCall.toolCallId ?? makeId('acp-tool'))
    const toolTitle = String(precomputed?.name ?? acpToolName(mergedCall))
    const args = String(precomputed?.arguments ?? acpToolArguments(mergedCall))
    const block = { type: 'tool-call', id: callId, name: toolTitle, arguments: args }
    this.blocks.push(block)
    this.activeBlock = { index, type: 'tool-call', text: args, block }
    this.chunk({ type: 'block-start', index, blockType: 'tool-call' })
    this.chunk({ type: 'tool-call-delta', index, id: callId, name: toolTitle, argumentsDelta: args })
    this.closeBlock()
  }

  settle(explicitUsage = undefined, explicitRoute = undefined, { isFinal = false, interrupted = false } = {}) {
    this.closeBlock()
    if (!this.attempt) return
    if (this.blocks.length > 0) {
      let stepUsage = explicitUsage !== undefined
        ? this.formatStepUsage(explicitUsage, { isFinal })
        : undefined
      let stepRoute = explicitRoute
      if (stepUsage === undefined && !isFinal && this.resolveStepUsage) {
        const resolved = this.resolveStepUsage()
        if (resolved?.usage) {
          stepUsage = this.formatStepUsage(resolved.usage, { isFinal: false })
          stepRoute = resolved.route ?? stepRoute
          this.zcodeRowsConsumed += Number(resolved.rowCount || 1)
        }
      }
      if (stepUsage === undefined && !isFinal) {
        stepUsage = this.zeroStepUsage()
      } else if (stepUsage === undefined && isFinal && (this.step > 1 || this.zcodeRowsConsumed > 0)) {
        stepUsage = this.formatStepUsage(
          { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
          { isFinal: true },
        )
      }
      if (stepUsage !== undefined) {
        this.chunk({ type: 'usage', usage: stepUsage })
      }
      const hasToolCalls = this.blocks.some(b => b?.type === 'tool-call')
      this.chunk({ type: 'finish', reason: { kind: hasToolCalls ? 'tool-calls' : 'stop' } })
      const seq = this.session.append('assistant/message', {
        turn: this.turn,
        step: this.step,
        message: {
          id: makeId('acp-message'),
          role: 'assistant',
          content: this.blocks.map(block => block.type === 'tool-call'
            ? { type: 'tool-call', id: block.id, name: block.name, arguments: block.arguments }
            : { type: block.type, text: block.text }),
          source: this.buildRoute(stepRoute),
        },
        ...(stepUsage !== undefined ? { usage: stepUsage } : {}),
        ...(interrupted ? { interrupted: true } : {}),
        stream: this.attempt.records,
      }, { surfaceOp: 'append' }).seq
      this.stepSettled = true
      this.emit({
        type: 'end',
        attemptId: this.attempt.attemptId,
        revision: ++this.revision,
        index: this.attempt.nextIndex,
        outcome: { kind: 'committed', eventType: 'assistant/message', seq },
      })
    } else {
      this.emit({
        type: 'end',
        attemptId: this.attempt.attemptId,
        revision: ++this.revision,
        index: this.attempt.nextIndex,
        outcome: { kind: 'abandoned' },
      })
    }
    this.attempt = undefined
    this.activeBlock = undefined
    this.blocks = []
  }

  nextStep() {
    if (this.attempt) this.settle(undefined, undefined, { isFinal: false })
    if (!this.stepSettled) {
      this.session.append('assistant/message', {
        turn: this.turn,
        step: this.step,
        message: {
          id: makeId('acp-message'),
          role: 'assistant',
          content: [],
          source: this.buildRoute(),
        },
        usage: this.zeroStepUsage(),
        stream: [],
      }, { surfaceOp: 'append' })
      this.stepSettled = true
    }
    this.session.append('step/end', { turn: this.turn, step: this.step })
    this.step += 1
    this.stepSettled = false
    this.session.append('step/start', { turn: this.turn, step: this.step })
  }

  finishAll(finalUsage = undefined, finalRoute = undefined, { interrupted = false } = {}) {
    if (this.attempt && this.blocks.length > 0) {
      this.settle(finalUsage, finalRoute, { isFinal: true, interrupted })
      this.settled = true
      return
    }
    if (this.attempt) {
      // Empty attempt with 0 blocks -> abandon stream frame first
      this.settle(undefined, undefined, { isFinal: true, interrupted })
    }
    if (this.stepSettled) {
      // Never emit a trailing empty-content assistant/message step: DSH latestAnswer()
      // inspects turn.steps.at(-1), so a trailing content:[] step breaks foldedReplies:final.
      this.settled = true
      return
    }
    // Current step is open (`stepSettled === false`) with 0 blocks:
    if (finalUsage !== undefined || this.step > 1 || this.zcodeRowsConsumed > 0 || interrupted) {
      const formatted = finalUsage !== undefined
        ? this.formatStepUsage(finalUsage, { isFinal: true })
        : this.formatStepUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 }, { isFinal: true })
      this.session.append('assistant/message', {
        turn: this.turn,
        step: this.step,
        message: {
          id: makeId('acp-message'),
          role: 'assistant',
          content: [],
          source: this.buildRoute(finalRoute),
        },
        ...(formatted !== undefined ? { usage: formatted } : {}),
        ...(interrupted ? { interrupted: true } : {}),
        stream: [],
      }, { surfaceOp: 'append' })
      this.stepSettled = true
    } else {
      // Unbilled 1-step empty failure (e.g. CLI startup error before any output or usage):
      // still append an unattributed empty message ONLY if nothing settled, or leave unbilled.
      this.session.append('assistant/message', {
        turn: this.turn,
        step: this.step,
        message: {
          id: makeId('acp-message'),
          role: 'assistant',
          content: [],
          source: this.buildRoute(finalRoute),
        },
        stream: [],
      }, { surfaceOp: 'append' })
      this.stepSettled = true
    }
    this.settled = true
  }
}

function publishMirrorStatus(ctx, agent, status) {
  try { ctx.emit('agent/status', { agent, status }) } catch {}
  try { ctx.emit('api-session/status', agent.id, status === 'running') } catch {}
}

function acpToolName(update) {
  return String(update.title || update.name || update.kind || update.toolCallId || 'acp-tool')
}

function acpToolArguments(update) {
  const input = update.rawInput ?? update.input
  if (input === undefined) return '{}'
  if (typeof input === 'string') return input
  try { return JSON.stringify(input) } catch { return '{}' }
}

function acpToolContent(update) {
  const content = []
  for (const item of Array.isArray(update.content) ? update.content : []) {
    if (item && item.type === 'content' && item.content && item.content.type === 'text') {
      content.push({ type: 'text', text: String(item.content.text ?? '') })
    } else if (item && item.type === 'text') {
      content.push({ type: 'text', text: String(item.text ?? '') })
    } else if (item && item.type === 'diff') {
      const fileHeader = typeof item.path === 'string' ? `--- ${item.path}\n` : ''
      const diffBody = item.diff ?? (item.newText !== undefined ? item.newText : '')
      content.push({ type: 'text', text: `${fileHeader}${String(diffBody ?? '')}` })
    }
  }
  if (content.length === 0 && update.rawOutput !== undefined) {
    const output = update.rawOutput
    if (output && Array.isArray(output.content)) {
      for (const item of output.content) {
        if (item && item.type === 'text') content.push({ type: 'text', text: String(item.text ?? '') })
      }
    }
    if (content.length === 0) {
      content.push({ type: 'text', text: typeof output === 'string' ? output : JSON.stringify(output, null, 2) })
    }
  }
  if (content.length === 0) content.push({ type: 'text', text: String(update.status || 'completed') })
  return content
}

function hasAcpToolInput(update) {
  return update.rawInput !== undefined || update.input !== undefined
}

export function createAcpToolCoordinator({
  stream,
  session,
  coalesceMs = 60,
  enqueue = fn => fn(),
  onStepSettled = () => {},
  onAllStepToolsFinished = () => {},
}) {
  const unready = new Map()
  const readyBuffer = new Map()
  const readyTerminal = new Map()
  const advertised = new Map()
  const deferred = new Map()
  const deferredTerminal = new Map()
  const completedIds = new Set()
  let flushTimer = null
  let disposed = false

  const clearTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
  }

  const emitResult = (entry, call) => {
    const failed = call.status === 'failed' || call.status === 'cancelled'
    session.append('tool/result', {
      turn: stream.turn,
      step: stream.step,
      message: {
        id: makeId('acp-tool-result'),
        role: 'tool',
        toolCallId: entry.callId,
        source: { kind: 'tool', callId: entry.callId },
        content: acpToolContent(call),
        isError: failed,
      },
      ...(failed ? { error: { name: 'AcpToolError', code: 'ACP_TOOL_FAILED' } } : {}),
    }, { surfaceOp: 'append', sourceEventSeqs: entry.seq === null ? [] : [entry.seq] })
  }

  const flushReadyBuffer = ({ forceUnready = false } = {}) => {
    clearTimer()
    if (forceUnready && unready.size > 0) {
      for (const [cid, c] of unready) {
        if (!readyBuffer.has(cid)) readyBuffer.set(cid, c)
      }
      unready.clear()
    }
    if (readyBuffer.size === 0) return false
    if (stream.stepSettled) {
      for (const [cid, c] of readyBuffer) {
        deferred.set(cid, c)
      }
      for (const [cid, tc] of readyTerminal) {
        deferredTerminal.set(cid, tc)
      }
      readyBuffer.clear()
      readyTerminal.clear()
      return false
    }
    if (unready.size > 0) {
      for (const [cid, c] of unready) {
        deferred.set(cid, c)
      }
      unready.clear()
    }
    const batch = []
    for (const [callId, call] of readyBuffer) {
      batch.push({
        callId,
        name: acpToolName(call),
        arguments: acpToolArguments(call),
        call,
      })
    }
    readyBuffer.clear()
    // Emit all tool-call blocks into the single assistant/message of this step BEFORE settle()
    // so DSH v4 worker validator accepts parallel tool/call events in the same step.
    for (const item of batch) {
      stream.tool(item.call, item)
    }
    stream.settle()
    onStepSettled()
    for (const item of batch) {
      const seq = session.append('tool/call', {
        turn: stream.turn,
        step: stream.step,
        callId: item.callId,
        name: item.name,
        arguments: item.arguments,
      }).seq
      advertised.set(item.callId, { ...item, seq })
    }
    for (const item of batch) {
      const termCall = readyTerminal.get(item.callId)
      if (!termCall) continue
      readyTerminal.delete(item.callId)
      const adv = advertised.get(item.callId)
      if (adv) {
        emitResult(adv, termCall)
        advertised.delete(item.callId)
        completedIds.add(item.callId)
      }
    }
    readyTerminal.clear()
    return true
  }

  const drainAfterStepTools = () => {
    while (advertised.size === 0) {
      if (deferred.size > 0) {
        if (stream.stepSettled) {
          onAllStepToolsFinished({ advanceStepOnly: true })
        }
        for (const [cid, c] of deferred) {
          if (deferredTerminal.has(cid)) {
            const tc = deferredTerminal.get(cid)
            readyBuffer.set(cid, tc)
            readyTerminal.set(cid, tc)
          } else if (hasAcpToolInput(c)) {
            readyBuffer.set(cid, c)
          } else {
            unready.set(cid, c)
          }
        }
        deferred.clear()
        deferredTerminal.clear()
        if (readyBuffer.size > 0) {
          const flushed = flushReadyBuffer({ forceUnready: false })
          if (!flushed) break
          continue
        }
        return
      }
      onAllStepToolsFinished({ advanceStepOnly: false })
      return
    }
  }

  const armTimer = () => {
    if (flushTimer || disposed) return
    if (coalesceMs <= 0) {
      flushReadyBuffer({ forceUnready: false })
      if (advertised.size === 0) drainAfterStepTools()
      return
    }
    flushTimer = setTimeout(() => {
      flushTimer = null
      if (disposed) return
      enqueue(() => {
        if (disposed) return
        if (flushReadyBuffer({ forceUnready: false }) && advertised.size === 0) {
          drainAfterStepTools()
        }
      })
    }, coalesceMs)
    flushTimer.unref?.()
  }

  return {
    hasTool(callId) {
      const cid = String(callId || '')
      if (!cid) return false
      return advertised.has(cid) || readyBuffer.has(cid) || unready.has(cid) || deferred.has(cid)
    },
    idleInStep() {
      return advertised.size === 0 && readyBuffer.size === 0 && unready.size === 0 && deferred.size === 0
    },
    hasPendingOrActiveTools() {
      return advertised.size > 0 || readyBuffer.size > 0 || unready.size > 0 || deferred.size > 0
    },
    onToolUpdate(mergedCall, terminal) {
      const callId = String(mergedCall.toolCallId)
      if (completedIds.has(callId)) return
      if (advertised.has(callId)) {
        const entry = advertised.get(callId)
        entry.call = mergedCall
        if (terminal) {
          emitResult(entry, mergedCall)
          advertised.delete(callId)
          completedIds.add(callId)
          if (advertised.size === 0) drainAfterStepTools()
        }
        return
      }
      if (stream.stepSettled) {
        deferred.set(callId, mergedCall)
        if (terminal) deferredTerminal.set(callId, mergedCall)
        if (advertised.size === 0) drainAfterStepTools()
        return
      }
      if (hasAcpToolInput(mergedCall) || terminal) {
        unready.delete(callId)
        readyBuffer.set(callId, mergedCall)
        if (terminal) {
          readyTerminal.set(callId, mergedCall)
          flushReadyBuffer({ forceUnready: false })
          if (advertised.size === 0) drainAfterStepTools()
        } else {
          armTimer()
        }
      } else if (!readyBuffer.has(callId)) {
        unready.set(callId, mergedCall)
      }
    },
    flushBeforeChunk() {
      if (readyBuffer.size === 0 && unready.size === 0) return
      if (!stream.stepSettled) {
        flushReadyBuffer({ forceUnready: true })
        if (advertised.size === 0) drainAfterStepTools()
      }
    },
    flushAllIncomplete(reason) {
      disposed = true
      clearTimer()
      if (!stream.stepSettled && (readyBuffer.size > 0 || unready.size > 0)) {
        flushReadyBuffer({ forceUnready: true })
      }
      let guard = 0
      const maxPasses = 64
      while (advertised.size > 0 || deferred.size > 0 || readyBuffer.size > 0 || unready.size > 0) {
        guard += 1
        if (guard > maxPasses) {
          advertised.clear()
          deferred.clear()
          deferredTerminal.clear()
          readyBuffer.clear()
          readyTerminal.clear()
          unready.clear()
          break
        }
        const beforeCount = advertised.size + deferred.size + readyBuffer.size + unready.size
        for (const [cid, entry] of advertised) {
          session.append('tool/result', {
            turn: stream.turn,
            step: stream.step,
            message: {
              id: makeId('acp-tool-result'),
              role: 'tool',
              toolCallId: cid,
              source: { kind: 'tool', callId: cid },
              content: text(reason),
              isError: true,
            },
            error: { name: 'AcpToolError', code: 'ACP_TOOL_INCOMPLETE' },
          }, { surfaceOp: 'append', sourceEventSeqs: entry.seq === null ? [] : [entry.seq] })
          completedIds.add(cid)
          advertised.delete(cid)
        }
        if (deferred.size > 0 || unready.size > 0 || readyBuffer.size > 0) {
          if (stream.stepSettled) {
            onAllStepToolsFinished({ advanceStepOnly: true })
            if (stream.stepSettled && typeof stream.nextStep === 'function') {
              try { stream.nextStep() } catch {}
            }
          }
          for (const [cid, c] of deferred) {
            const chosen = deferredTerminal.get(cid) ?? c
            readyBuffer.set(cid, chosen)
            if (deferredTerminal.has(cid)) readyTerminal.set(cid, chosen)
          }
          deferred.clear()
          deferredTerminal.clear()
          for (const [cid, c] of unready) {
            if (!readyBuffer.has(cid)) readyBuffer.set(cid, c)
          }
          unready.clear()
          if (readyBuffer.size > 0) {
            flushReadyBuffer({ forceUnready: true })
          }
        }
        const afterCount = advertised.size + deferred.size + readyBuffer.size + unready.size
        if (afterCount >= beforeCount && advertised.size === 0) {
          deferred.clear()
          deferredTerminal.clear()
          readyBuffer.clear()
          readyTerminal.clear()
          unready.clear()
          break
        }
      }
      onAllStepToolsFinished({ advanceStepOnly: false })
    },
  }
}

export function announceAcpToolIfReady(stream, session, mergedCall, pending, forceAnnounce = false) {
  const callId = String(mergedCall.toolCallId)
  let entry = pending.get(callId)
  if (!entry) {
    entry = { seq: null, announced: false, call: mergedCall, name: '', arguments: '' }
    pending.set(callId, entry)
  }
  entry.call = mergedCall
  const terminal = mergedCall.status === 'completed' || mergedCall.status === 'failed' || mergedCall.status === 'cancelled'
  if (!entry.announced && (hasAcpToolInput(mergedCall) || terminal || forceAnnounce)) {
    if (stream.stepSettled) {
      stream.nextStep()
    }
    const name = acpToolName(mergedCall)
    const args = acpToolArguments(mergedCall)
    entry.name = name
    entry.arguments = args
    stream.tool(mergedCall, { callId, name, arguments: args })
    stream.settle()
    entry.seq = session.append('tool/call', {
      turn: stream.turn,
      step: stream.step,
      callId,
      name,
      arguments: args,
    }).seq
    entry.announced = true
  }
  return entry
}

export function completeAcpTool(stream, session, mergedCall, pending) {
  const callId = String(mergedCall.toolCallId)
  const entry = announceAcpToolIfReady(stream, session, mergedCall, pending, true)
  pending.delete(callId)
  const failed = mergedCall.status === 'failed' || mergedCall.status === 'cancelled'
  session.append('tool/result', {
    turn: stream.turn,
    step: stream.step,
    message: {
      id: makeId('acp-tool-result'),
      role: 'tool',
      toolCallId: callId,
      source: { kind: 'tool', callId },
      content: acpToolContent(mergedCall),
      isError: failed,
    },
    ...(failed ? { error: { name: 'AcpToolError', code: 'ACP_TOOL_FAILED' } } : {}),
  }, { surfaceOp: 'append', sourceEventSeqs: entry.seq === null ? [] : [entry.seq] })
}

export function flushIncompleteAcpTools(stream, session, pending, reason) {
  for (const [rawId, entry] of pending) {
    const callId = String(rawId)
    const finalized = announceAcpToolIfReady(stream, session, entry.call, pending, true)
    session.append('tool/result', {
      turn: stream.turn,
      step: stream.step,
      message: {
        id: makeId('acp-tool-result'),
        role: 'tool',
        toolCallId: callId,
        source: { kind: 'tool', callId },
        content: text(reason),
        isError: true,
      },
      error: { name: 'AcpToolError', code: 'ACP_TOOL_INCOMPLETE' },
    }, { surfaceOp: 'append', sourceEventSeqs: finalized.seq === null ? [] : [finalized.seq] })
  }
  pending.clear()
}

/* -------------------------------------------------------------------------- */
/* ACP Session Config Selection & Same-ChildId Session Acquisition            */
/* -------------------------------------------------------------------------- */
/* ACP Session Config Selection, ContextBridge Handoff & Session Acquisition  */
/* -------------------------------------------------------------------------- */

export function flattenModelConfigOptions(rawOptions) {
  const out = []
  for (const item of Array.isArray(rawOptions) ? rawOptions : []) {
    if (!item || typeof item !== 'object') continue
    if (Array.isArray(item.options)) {
      const groupId = String(item.group ?? item.id ?? '').trim()
      const groupName = String(item.name ?? groupId).trim()
      for (const sub of item.options) {
        if (!sub || sub.value === undefined) continue
        out.push({
          value: String(sub.value),
          name: String(sub.name ?? sub.value),
          ...(groupId ? { group: groupId, groupName } : {}),
          ...(typeof sub.description === 'string' && sub.description ? { description: sub.description } : {}),
        })
      }
    } else if (item.value !== undefined) {
      out.push({
        value: String(item.value),
        name: String(item.name ?? item.value),
        ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      })
    }
  }
  return out
}

/* ContextBridge (`buildContextBridge`, `formatContextBridgePrefix`) lives in `./lib/context-bridge.js`. */

export async function applyAcpSelection(ctx, agent, sessionId, spec, initialConfigOptions = null) {
  let latestOptions = Array.isArray(initialConfigOptions) ? initialConfigOptions : []
  const initialModelOpt = findModelConfigOption(latestOptions)
  let effectiveModel = String(initialModelOpt?.currentValue ?? '')
  let effectiveReasoning = typeof spec.reasoning === 'string' ? spec.reasoning : ''

  // 1. Apply native client permission/execution mode if configured
  if (typeof spec.mode === 'string' && spec.mode.length > 0) {
    if (spec.modeSource === 'setMode') {
      try {
        await agent.request(methods.agent.session.setMode, { sessionId, modeId: spec.mode })
      } catch (err) {
        ctx.logger?.warn?.(`acp-hub: setMode ${spec.mode} failed: ${String(err?.message ?? err)}`)
      }
    } else {
      const modeOpt = findModeConfigOption(latestOptions)
      const modeIds = spec.modeConfigId
        ? [spec.modeConfigId]
        : (modeOpt?.id ? [modeOpt.id] : ['mode', 'permissionMode', 'approval_policy'])
      for (const cid of modeIds) {
        try {
          const resp = await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: cid, value: spec.mode })
          if (Array.isArray(resp?.configOptions)) latestOptions = resp.configOptions
          break
        } catch {}
      }
    }
  }

  // 2. Apply model BEFORE reasoning effort so per-model effort validation uses the new model
  const requestedModel = typeof spec.model === 'string' ? spec.model.trim() : ''
  let modelSwitchError = ''
  if (requestedModel.length > 0) {
    const modelOpt = findModelConfigOption(latestOptions)
    const modelConfigId = modelOpt?.id || 'model'
    if (String(modelOpt?.currentValue ?? '') !== requestedModel) {
      try {
        const resp = await agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: modelConfigId,
          value: requestedModel,
        })
        if (Array.isArray(resp?.configOptions)) {
          latestOptions = resp.configOptions
        }
        const postOpt = findModelConfigOption(latestOptions)
        effectiveModel = String(postOpt?.currentValue ?? requestedModel)
        if (effectiveModel !== requestedModel) {
          modelSwitchError = `agent kept ${effectiveModel}`
        }
      } catch (error) {
        modelSwitchError = String(error?.message ?? error)
        ctx.logger?.warn?.(`acp-hub: set ${modelConfigId}=${requestedModel} failed: ${modelSwitchError}`)
        effectiveModel = String(modelOpt?.currentValue ?? '')
      }
    } else {
      effectiveModel = requestedModel
    }
  } else {
    const modelOpt = findModelConfigOption(latestOptions)
    if (modelOpt?.currentValue) effectiveModel = String(modelOpt.currentValue)
  }

  // 3. Apply reasoning effort with T3-style lazy downgrade:
  //    drop unoffered reasoning values cleanly when the newly selected model does not advertise them.
  if (typeof spec.reasoning === 'string' && spec.reasoning.length > 0) {
    const rOpt = findReasoningConfigOption(latestOptions)
    if (latestOptions.length > 0 && !rOpt) {
      ctx.logger?.info?.(`acp-hub: lazy-downgrade dropped reasoning=${spec.reasoning} (model exposes no reasoning option)`)
      effectiveReasoning = ''
    } else if (rOpt && Array.isArray(rOpt.options) && rOpt.options.length > 0
      && !rOpt.options.some(o => String(o?.value) === spec.reasoning)) {
      ctx.logger?.info?.(`acp-hub: lazy-downgrade dropped unsupported reasoning=${spec.reasoning}`)
      effectiveReasoning = String(rOpt.currentValue ?? '')
    } else {
      const rIds = rOpt?.id
        ? [rOpt.id]
        : (spec.reasoningConfigId
          ? [spec.reasoningConfigId]
          : ['reasoning_effort', 'thinkingEffort', 'thought_level', 'effort'])
      let applied = false
      for (const cid of rIds) {
        try {
          const resp = await agent.request(methods.agent.session.setConfigOption, {
            sessionId,
            configId: cid,
            value: spec.reasoning,
          })
          if (Array.isArray(resp?.configOptions)) latestOptions = resp.configOptions
          applied = true
          break
        } catch {}
      }
      if (!applied) effectiveReasoning = ''
    }
  } else {
    const rOpt = findReasoningConfigOption(latestOptions)
    if (rOpt?.currentValue) effectiveReasoning = String(rOpt.currentValue)
  }

  // 4. Apply any extra custom config keys
  for (const [configId, raw] of Object.entries(spec.config ?? {})) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    if (configId === 'model' || REASONING_CONFIG_IDS.has(configId) || MODE_CONFIG_IDS.has(configId)) continue
    try {
      const resp = await agent.request(methods.agent.session.setConfigOption, { sessionId, configId, value: raw })
      if (Array.isArray(resp?.configOptions)) latestOptions = resp.configOptions
    } catch (error) {
      ctx.logger?.warn?.(`acp-hub: set ${configId}=${raw} failed: ${String(error?.message ?? error)}`)
    }
  }

  return { effectiveModel, effectiveReasoning, configOptions: latestOptions, modelSwitchError, requestedModel }
}

export function wrapPersistenceHandle(ctx, session, handle) {
  let closed = false
  return {
    handle,
    async close() {
      if (closed) return
      closed = true
      // Yield one turn and drain `session/flush` (including `SessionProjectionCache`'s `turn/end`
      // checkpoint barrier) BEFORE closing the handle so `writer.flush()` never races `handle.closing`.
      await new Promise(r => setTimeout(r, 0))
      try { await ctx.sessions?.flush?.(session) } catch {}
      try { await handle?.close?.() } catch {}
    },
  }
}

/**
 * Build a schema-compliant `turn/end` reason payload.
 *
 * DSH runtime contracts require:
 * - `completed`: `{ kind: 'completed' }`
 * - `aborted`: `{ kind: 'aborted', reason: { kind: 'user' } }` (mandatory inner `reason` object)
 *   Otherwise `dsh-client-ui-chat`'s `endFailure` throws `Cannot read properties of undefined (reading 'kind')`.
 * - `error`: `{ kind: 'error', error: { message, code } }` (mandatory inner `error` object)
 *   Otherwise DSH's continuation projection throws `Cannot read properties of undefined (reading 'code')`.
 */
export function buildTurnEndReason(stop, error = null) {
  if (stop === 'completed') {
    return { kind: 'completed' }
  }
  if (stop === 'aborted') {
    return { kind: 'aborted', reason: { kind: 'user' } }
  }
  const msg = typeof error === 'string'
    ? error
    : (error?.message || (typeof stop === 'string' ? stop : 'ACP execution error'))
  const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN'
  return {
    kind: 'error',
    error: {
      message: msg,
      code,
    },
  }
}

export function computeNextTurnAndRepairOpenTail(session, fallbackPrevTurn = 0) {
  let maxTurn = fallbackPrevTurn
  let openTurn = null
  let openStep = null
  try {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (const ev of events) {
      const t = ev?.data?.turn
      if (typeof t === 'number' && Number.isSafeInteger(t) && t > maxTurn) {
        maxTurn = t
      }
      if (ev.type === 'turn/start' && typeof t === 'number') {
        openTurn = t
        openStep = null
      } else if (ev.type === 'step/start' && typeof ev?.data?.step === 'number') {
        openStep = ev.data.step
      } else if (ev.type === 'step/end') {
        openStep = null
      } else if (ev.type === 'turn/end') {
        openTurn = null
        openStep = null
      }
    }
    if (openTurn !== null) {
      if (openStep !== null) {
        try { session.append('step/end', { turn: openTurn, step: openStep }) } catch {}
      }
      try { session.append('turn/end', { turn: openTurn, reason: buildTurnEndReason('aborted') }) } catch {}
    }
  } catch {}
  return Math.max(1, maxTurn + 1)
}

export async function acquireChildSession(ctx, childId, isContinuation, createMeta, priorTurn = 0) {
  const persistenceSvc = ctx.get?.('sessionPersistence')
  const sessionDataSvc = ctx.get?.('sessionData')
  const hasSessionData = Boolean(
    sessionDataSvc
    && typeof sessionDataSvc.create === 'function'
    && typeof sessionDataSvc.open === 'function',
  )

  const createFreshSession = async (targetId) => {
    // DSH >=0.3.0 (`@deepseek-ai/dsh-session-data`): SessionStore.prepare(id, opts) was removed;
    // sessions must be constructed from writable SessionData via ctx.sessionData.create().
    if (hasSessionData) {
      const data = await sessionDataSvc.create(targetId, createMeta)
      let childSession
      try {
        childSession = ctx.sessions.prepare(data, { mode: 'create' })
        // Flush any buffered seed/markers BEFORE enter() so live session/event routing never double-appends.
        await data.flush?.()
        ctx.sessions.enter(childSession)
        ctx.sessions.announce(childSession)
      } catch (err) {
        try { await data?.close?.() } catch {}
        throw err
      }
      return {
        childSession,
        persistence: wrapPersistenceHandle(ctx, childSession, data),
        turnNo: 1,
        isNewSession: true,
      }
    }

    // DSH 0.2.x legacy path: SessionStore.prepare(id, { meta }) + manual sessionPersistence handle.
    const childSession = ctx.sessions.prepare(targetId, { meta: createMeta })
    let handle
    if (persistenceSvc && typeof persistenceSvc.create === 'function') {
      try {
        handle = await persistenceSvc.create(childSession.header, {
          inheritedEventCount: childSession.inheritedEventCount,
        })
        const unstored = typeof childSession.snapshotEvents === 'function'
          ? childSession.snapshotEvents(0)
          : []
        if (Array.isArray(unstored) && unstored.length > 0) {
          await handle.append(unstored)
        }
      } catch (err) {
        try { await handle?.close?.() } catch {}
        handle = undefined
        ctx.logger?.warn?.(`acp-hub: create persistence ${targetId} failed: ${String(err?.message ?? err)}`)
      }
    }
    try {
      ctx.sessions.enter(childSession)
      ctx.sessions.announce(childSession)
    } catch (err) {
      try { await handle?.close?.() } catch {}
      throw err
    }
    return {
      childSession,
      persistence: wrapPersistenceHandle(ctx, childSession, handle),
      turnNo: 1,
      isNewSession: true,
    }
  }

  if (!isContinuation) {
    return await createFreshSession(childId)
  }

  // Continuation on existing childId: reuse live session or cold-restore from persistence
  let childSession = ctx.sessions.get?.(childId)
  let handle
  if (childSession) {
    if (persistenceSvc && typeof persistenceSvc.open === 'function') {
      try {
        handle = await persistenceSvc.open(childId, 'write')
      } catch (err) {
        ctx.logger?.warn?.(`acp-hub: reopen write persistence ${childId} failed: ${String(err?.message ?? err)}`)
      }
    }
    const turnNo = computeNextTurnAndRepairOpenTail(childSession, priorTurn)
    return {
      childSession,
      persistence: wrapPersistenceHandle(ctx, childSession, handle),
      turnNo,
      isNewSession: false,
    }
  }

  if (hasSessionData) {
    let data
    try {
      data = await sessionDataSvc.open(childId, { mode: 'write' })
      childSession = ctx.sessions.prepare(data, { mode: 'restore' })
      await data.flush?.()
      ctx.sessions.enter(childSession)
      ctx.sessions.announce(childSession)
      const turnNo = computeNextTurnAndRepairOpenTail(childSession, priorTurn)
      return {
        childSession,
        persistence: wrapPersistenceHandle(ctx, childSession, data),
        turnNo,
        isNewSession: false,
      }
    } catch (err) {
      try { await data?.close?.() } catch {}
      ctx.logger?.warn?.(`acp-hub: cold restore ${childId} via sessionData failed, falling back to new session: ${String(err?.message ?? err)}`)
    }
  } else if (persistenceSvc && typeof persistenceSvc.open === 'function') {
    try {
      handle = await persistenceSvc.open(childId, 'write')
      const stored = await handle.read()
      childSession = ctx.sessions.prepare(childId, {
        seed: stored.events,
        meta: handle.header,
        inheritedEventCount: stored.inheritedEventCount ?? handle.header?.inheritedEventCount ?? 0,
        eventState: stored.eventState ?? 'shared-frozen',
      })
      const unstored = typeof childSession.snapshotEvents === 'function'
        ? childSession.snapshotEvents(stored.events.length)
        : []
      if (Array.isArray(unstored) && unstored.length > 0) {
        await handle.append(unstored)
      }
      ctx.sessions.enter(childSession)
      ctx.sessions.announce(childSession)
      const turnNo = computeNextTurnAndRepairOpenTail(childSession, priorTurn)
      return {
        childSession,
        persistence: wrapPersistenceHandle(ctx, childSession, handle),
        turnNo,
        isNewSession: false,
      }
    } catch (err) {
      try { await handle?.close?.() } catch {}
      ctx.logger?.warn?.(`acp-hub: cold restore ${childId} failed, falling back to new session: ${String(err?.message ?? err)}`)
    }
  }

  // Fallback if persistence file was manually deleted: keep the requested childId when valid
  // so the caller's open pane and ledger stay attached instead of becoming orphaned.
  const fallbackId = (childId && /^session-acp-[A-Za-z0-9_-]{1,128}$/.test(childId))
    ? childId
    : `session-acp-${randomUUID()}`
  return await createFreshSession(fallbackId)
}

function composeTaskPrompt(spec, rawTask, isResume) {
  const instructions = typeof spec.instructions === 'string' ? spec.instructions.trim() : ''
  if (!instructions || isResume) return rawTask
  return `${instructions}\n\n---\n\n${rawTask}`
}

/* -------------------------------------------------------------------------- */
/* Core ACP Execution (Same-ChildId Multi-Turn & Cooperative Cancellation)    */
/* -------------------------------------------------------------------------- */

const activeRuns = new Map()
const startingRuns = new Set()
const warmSessions = new Map()
const pendingPermissions = new Map()
/** Recent client-side composer diagnostics (mount / unmount / render-error), newest last. */
const composerDebugLog = []
export const DEFAULT_IDLE_HIBERNATE_MS = 20 * 60 * 1000
const PERMISSION_WAIT_TIMEOUT_MS = 5 * 60 * 1000

/**
 * Commit a native DSH `session/title` event via `SessionTitleService.rename()` when available,
 * falling back to a spec-compliant `session/title` append so the sidebar, header, and search
 * index show a real title instead of a generic placeholder.
 */
export function setSessionTitle(ctx, session, title) {
  const value = String(title ?? '').trim()
  if (!session || !value) return ''
  try {
    const titleSvc = ctx?.get?.('sessionTitle')
    if (titleSvc && typeof titleSvc.rename === 'function') {
      const snap = titleSvc.rename(session, value)
      return snap?.title || value
    }
  } catch {}
  try {
    safeAppendEvent(session, 'session/title', {
      title: value,
      messageSeqs: [],
      source: { kind: 'user' },
    }, undefined, ctx)
    return value
  } catch {
    return ''
  }
}

/**
 * Title for a delegated child so the sidebar can tell siblings apart.
 *
 * `agent · task summary · batch:<id> · <8-char child suffix>` keeps the three things a
 * person scans for first — which engine, which job, which sibling — and the suffix makes
 * two identical prompts under the same batch distinguishable.
 */
export function buildChildSessionTitle({ label = 'ACP', task = '', batchId = '', childId = '', maxChars = 64 } = {}) {
  const sep = ' · '
  const shortId = String(childId ?? '').replace(/^session-acp-/, '').slice(0, 8)
  // Tail first: batch + suffix are the identifying parts, so they must survive clipping.
  const tailParts = []
  if (batchId) tailParts.push(`batch:${batchId}`)
  if (shortId) tailParts.push(shortId)
  const tail = tailParts.length > 0 ? `${sep}${tailParts.join(sep)}` : ''
  const head = String(label || 'ACP')
  const rawSummary = String(deriveSessionTitleFromPrompt(task, '') ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  const budget = Math.max(0, maxChars - head.length - tail.length - sep.length)
  let summary = rawSummary
  if (summary.length > budget) {
    summary = budget > 1 ? `${summary.slice(0, budget - 1)}…` : ''
  }
  const composed = `${head}${summary ? `${sep}${summary}` : ''}${tail}`
  if (composed.length <= maxChars) return composed
  return `${composed.slice(0, Math.max(1, maxChars - 1))}…`
}

/** Short, badge-safe form of a batch id. */
export function batchIdShort(batchId) {
  const value = String(batchId ?? '').trim()
  return value.length <= 16 ? value : `${value.slice(0, 15)}…`
}

/**
 * Extract the latest meaningful `session/title` from a DSH event log.
 * DSH v4 stores titles as `session/title` events rather than in `header.title`.
 */
export function extractLatestSessionTitle(events) {
  if (!Array.isArray(events) || events.length === 0) return ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== 'session/title') continue
    const t = String(ev?.data?.title ?? ev?.payload?.title ?? '').trim()
    if (t && !isBoilerplateSessionTitle(t)) return t
  }
  return ''
}

/**
 * Short display prefix for an ACP engine so titles stay scannable in narrow sidebars.
 */
function shortEngineLabel(label) {
  const s = String(label ?? '').trim()
  if (!s) return 'ACP'
  if (/^google\s+antigravity$/i.test(s)) return 'Antigravity'
  return s
}

/**
 * Compose a distinct title for a handoff standalone ACP session:
 * `<engine> · <topic>` where topic prefers userPrompt -> sourceTitle -> first real user turn.
 */
export function buildHandoffSessionTitle({
  label = 'ACP',
  userPrompt = '',
  sourceTitle = '',
  firstRealUserText = '',
  maxChars = 48,
} = {}) {
  const engine = shortEngineLabel(label)
  const rawTopic = [userPrompt, sourceTitle, firstRealUserText]
    .map(v => deriveSessionTitleFromPrompt(v, ''))
    .find(v => v && !isBoilerplateSessionTitle(v)) || ''
  if (!rawTopic) return `${engine} 接力会话`
  // Avoid duplicating engine prefix if topic already starts with it.
  const sep = ' · '
  if (rawTopic.toLowerCase().startsWith(`${engine.toLowerCase()}${sep}`)) {
    const chars = Array.from(rawTopic)
    return chars.length <= maxChars ? rawTopic : `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`
  }
  const budget = Math.max(8, maxChars - Array.from(engine).length - sep.length)
  const topicChars = Array.from(rawTopic)
  const clipped = topicChars.length <= budget
    ? rawTopic
    : `${topicChars.slice(0, budget - 1).join('').trimEnd()}…`
  return `${engine}${sep}${clipped}`
}

export function applySessionAutoTitle(ctx, session, rawPrompt, fallbackTitle = 'ACP 会话') {
  if (!session) return ''
  const title = deriveSessionTitleFromPrompt(rawPrompt, fallbackTitle)
  if (!title) return ''
  return setSessionTitle(ctx, session, title)
}

/**
 * Herdr 5-state machine:
 * - `blocked`: agent is waiting on user approval / permission decision
 * - `working`: agent turn is actively running
 * - `done`: agent completed a turn and user has not viewed/acknowledged it yet
 * - `error`: last turn ended in error or abort (and not yet acknowledged)
 * - `idle`: ready for input and already viewed
 */
/**
 * Herdr-style session state: `blocked` > `working` > `done` > `error` > `idle` > `unknown`.
 *
 * `unknown` exists on purpose (Vibex: "读不到时状态是「未知」，而不是猜成空闲"). A session with
 * no live run and no settled turn — never started, or hibernated before its first turn — cannot
 * be observed, and reporting it as `idle` would be a guess that hides a broken session.
 */
export function deriveHerdrSessionStatus(childId, activeRun = null, ledgerRecord = null, hasPendingPerm = false, hasPendingQuotaRetry = false) {
  if (hasPendingPerm || (activeRun && activeRun.status === 'blocked')) return 'blocked'
  if (activeRun) return 'working'
  if (hasPendingQuotaRetry) return 'retrying'
  if (ledgerRecord?.unseenDone) return 'done'
  if (ledgerRecord?.lastStopReason && ledgerRecord.lastStopReason !== 'completed' && ledgerRecord?.unseenError) {
    return 'error'
  }
  if (!ledgerRecord) return 'unknown'
  // A freshly created standalone session awaiting its first turn is idle.
  if (ledgerRecord.standalone && Number(ledgerRecord.turn ?? 0) === 0 && !ledgerRecord.lastStopReason) return 'idle'
  // A turn that actually settled is genuinely idle; anything less is unobservable.
  if (typeof ledgerRecord.lastStopReason === 'string' && Number(ledgerRecord.turn ?? 0) > 0) return 'idle'
  return 'unknown'
}

function clearWarmSessionIdleTimer(warm) {
  if (warm?.idleTimer) {
    clearTimeout(warm.idleTimer)
    warm.idleTimer = null
  }
}

export async function hibernateWarmSession(childId, reason = 'idle-timeout', { immediate = false } = {}) {
  const warm = warmSessions.get(childId)
  // Approvals waiting on a process that is about to die can never be answered:
  // resolve them first so neither the Promise nor its 5-minute timer leaks.
  cancelAllPendingPermissions(childId)
  if (reason !== 'run-finally' && reason !== 'turn-error') {
    cancelPendingQuotaRetry(childId)
  }
  if (!warm) return false
  clearWarmSessionIdleTimer(warm)
  warmSessions.delete(childId)
  warm.disposed = true
  warm.activeTurnContext = null
  await closeAndTerminateAcpChild(warm.agent, warm.remoteSessionId, warm.caps, warm.child, {
    connection: warm.connection,
    immediate,
  })
  const ledger = lookupContinuationEntry(childId)
  if (ledger) {
    recordContinuationEntry(childId, {
      hibernatedAt: Date.now(),
      hibernateReason: reason,
    })
  } else {
    emitHubEvent('session', { childId })
  }
  return true
}

/** Hibernate only sessions that are not mid-turn and not awaiting approval. */
export async function hibernateIdleWarmSessions(reason = 'idle-sweep') {
  const ids = Array.from(warmSessions.keys())
  let count = 0
  let skipped = 0
  for (const cid of ids) {
    if (activeRuns.has(cid) || hasPendingPermission(cid)) {
      skipped += 1
      continue
    }
    if (await hibernateWarmSession(cid, reason)) count += 1
  }
  return { hibernated: count, skipped }
}

export async function hibernateAllWarmSessions(reason = 'plugin-disposed') {
  const ids = Array.from(warmSessions.keys())
  let count = 0
  for (const cid of ids) {
    if (await hibernateWarmSession(cid, reason)) count += 1
  }
  return count
}

function armWarmSessionIdleTimer(childId, idleMs = DEFAULT_IDLE_HIBERNATE_MS) {
  const warm = warmSessions.get(childId)
  if (!warm || warm.disposed) return
  clearWarmSessionIdleTimer(warm)
  warm.lastActiveAt = Date.now()
  warm.idleTimer = setTimeout(() => {
    if (!activeRuns.has(childId) && !hasPendingPermission(childId)) {
      void hibernateWarmSession(childId, 'idle-timeout')
    }
  }, Math.max(1000, idleMs))
  warm.idleTimer.unref?.()
}

/**
 * Pending approvals, keyed by childId → Map<requestId, entry>.
 * A single session may have several approvals in flight at once (parallel tool calls),
 * so entries must never overwrite one another.
 */
const pendingPermissionEntries = (childId) => {
  let bucket = pendingPermissions.get(childId)
  if (!bucket) {
    bucket = new Map()
    pendingPermissions.set(childId, bucket)
  }
  return bucket
}

export function hasPendingPermission(childId) {
  const bucket = pendingPermissions.get(childId)
  return Boolean(bucket && bucket.size > 0 && childId)
}

export function firstPendingPermission(childId) {
  const bucket = pendingPermissions.get(childId)
  if (!bucket || bucket.size === 0) return null
  return bucket.values().next().value || null
}

/** Resolve every waiting approval for a session (used on teardown / hibernate / cancel). */
export function cancelAllPendingPermissions(childId) {
  const bucket = pendingPermissions.get(childId)
  if (!bucket || bucket.size === 0) return 0
  pendingPermissions.delete(childId)
  let count = 0
  for (const [, entry] of bucket) {
    if (entry.timer) clearTimeout(entry.timer)
    try { entry.resolve({ outcome: { outcome: 'cancelled' } }) } catch {}
    count += 1
  }
  const run = activeRuns.get(childId)
  if (run && run.status === 'blocked') run.status = 'working'
  emitHubEvent('permission', { childId, action: 'cancelled-all' })
  return count
}

export function resolvePendingPermission(childId, { optionId = '', outcome = 'selected', requestId = '' } = {}) {
  const bucket = pendingPermissions.get(childId)
  if (!bucket || bucket.size === 0) return false
  let targetId = requestId
  if (!targetId) {
    targetId = bucket.keys().next().value
  }
  const entry = bucket.get(targetId)
  if (!entry) return false
  bucket.delete(targetId)
  if (bucket.size === 0) pendingPermissions.delete(childId)
  if (entry.timer) clearTimeout(entry.timer)
  const run = activeRuns.get(childId)
  if (run && run.status === 'blocked' && !hasPendingPermission(childId)) {
    run.status = 'working'
  }
  if (outcome === 'cancelled' || !optionId) {
    entry.resolve({ outcome: { outcome: 'cancelled' } })
  } else {
    entry.resolve({ outcome: { outcome: 'selected', optionId } })
  }
  emitHubEvent('permission', { childId, requestId: targetId, action: outcome === 'cancelled' || !optionId ? 'cancelled' : 'resolved' })
  return true
}

/* -------------------------------------------------------------------------- */
/* T3-Style Hidden Git Ref Checkpoints & Profile Sync (Extracted Modules)     */
/* -------------------------------------------------------------------------- */

/**
 * Locate a git executable.
 *
 * `resolveExecutable('git')` alone is not enough: the DSH host process does not always
 * inherit the workspace-local mingit directory that the *tool* sandbox injects into PATH,
 * so checkpoint capture silently produced zero snapshots while every shell looked fine.
 * Probe env overrides, PATH, the workspace-local mingit shipped with DSH, then the usual
 * install locations.
 */
/**
 * If `cwd` lives inside a detached git worktree (e.g. `$DSH_HOME/acp-worktrees/<id>`),
 * read its `.git` pointer file (`gitdir: <repoRoot>/.git/worktrees/<name>`) to locate the
 * owning repo root so workspace-bundled mingit can still be discovered for checkpoints,
 * diffs, and rollbacks inside isolated worktrees.
 */
function resolveWorktreeOwnerRepoRoot(cwd) {
  if (!cwd) return ''
  let dir = cwd
  for (let i = 0; i < 6; i += 1) {
    const dotGit = join(dir, '.git')
    try {
      if (existsSync(dotGit) && statSync(dotGit).isFile()) {
        const raw = readFileSync(dotGit, 'utf8')
        const m = /^\s*gitdir:\s*(.+?)\s*$/mi.exec(raw)
        if (m) {
          const gitdir = isAbsolute(m[1]) ? m[1] : resolve(dir, m[1])
          // `<repoRoot>/.git/worktrees/<name>` -> `<repoRoot>`
          const normalized = gitdir.replace(/\\/g, '/')
          const idx = normalized.lastIndexOf('/.git/worktrees/')
          if (idx > 0) return resolve(normalized.slice(0, idx))
        }
        return ''
      }
    } catch {}
    const parent = dirname(dir)
    if (!parent || parent === dir) break
    dir = parent
  }
  return ''
}

export function resolveGitBinary(cwd = '') {
  const envGit = (process.env.DSH_ACP_GIT || process.env.DSH_GIT || '').trim()
  if (envGit && isExecutableFile(envGit)) return envGit
  const onPath = resolveExecutable('git')
  if (onPath) return onPath
  const candidates = []
  const searchRoots = []
  if (cwd) {
    searchRoots.push(cwd)
    const ownerRepo = resolveWorktreeOwnerRepoRoot(cwd)
    if (ownerRepo && ownerRepo !== cwd) searchRoots.push(ownerRepo)
  }
  for (const root of searchRoots) {
    let dir = root
    for (let i = 0; i < 4; i += 1) {
      candidates.push(join(dir, 'tools', 'git', 'mingit', 'cmd', 'git.exe'))
      candidates.push(join(dir, 'tools', 'git', 'cmd', 'git.exe'))
      candidates.push(join(dir, 'tools', 'git', 'bin', 'git.exe'))
      const parent = dirname(dir)
      if (!parent || parent === dir) break
      dir = parent
    }
  }
  for (const base of [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs') : '',
  ]) {
    if (base) candidates.push(join(base, 'Git', 'cmd', 'git.exe'))
  }
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return candidate
  }
  return ''
}

let gitUnavailableWarned = false
/** Recent checkpoint-capture diagnostics, newest last (surfaced via tool + session API). */
const checkpointDiagnostics = []
export function recordCheckpointDiagnostic(entry) {
  try {
    checkpointDiagnostics.push({ at: Date.now(), ...entry })
    if (checkpointDiagnostics.length > 20) checkpointDiagnostics.splice(0, checkpointDiagnostics.length - 20)
  } catch {}
}
export function lastCheckpointDiagnostic(childId = '') {
  if (childId) {
    for (let i = checkpointDiagnostics.length - 1; i >= 0; i -= 1) {
      if (checkpointDiagnostics[i]?.childId === childId) return checkpointDiagnostics[i]
    }
    return null
  }
  return checkpointDiagnostics.length > 0 ? checkpointDiagnostics[checkpointDiagnostics.length - 1] : null
}
export function noteGitUnavailable(ctx, cwd) {
  if (gitUnavailableWarned) return
  gitUnavailableWarned = true
  ctx?.logger?.warn?.(
    'acp-hub: git 未找到，工作区快照（隐藏 Git Ref）不可用。'
    + `已尝试 PATH、DSH_ACP_GIT、<cwd>/tools/git/mingit 与常见安装位置（cwd=${cwd || 'n/a'}）。`,
  )
}

const checkpointService = createCheckpointService(resolveGitBinary, recordCheckpointDiagnostic)
const worktreeService = createWorktreeService(resolveGitBinary, dshHomeRoot)

export const {
  worktreesBaseDir,
  createChildWorktree,
  removeChildWorktree,
  summarizeWorktreeStatus,
} = worktreeService
export const captureGitCheckpoint = checkpointService.captureGitCheckpoint
export const captureGitCheckpointAsync = checkpointService.captureGitCheckpointAsync
export const summarizeGitCheckpointDiff = checkpointService.summarizeGitCheckpointDiff
export const summarizeGitCheckpointDiffAsync = checkpointService.summarizeGitCheckpointDiffAsync
export const getGitCheckpointFileDiffAsync = checkpointService.getGitCheckpointFileDiffAsync
export const restoreGitCheckpoint = checkpointService.restoreGitCheckpoint
export const restoreGitCheckpointAsync = checkpointService.restoreGitCheckpointAsync

const quotaService = createQuotaService()
const notifierService = createNotifierService({
  getSettings: () => readHubOpsSettings().notifications,
})
const pendingQuotaRetryTimers = new Map()

export function registerPendingQuotaRetry(childId, entry) {
  if (!childId || !entry) return
  pendingQuotaRetryTimers.set(childId, entry)
  recordContinuationEntry(childId, {
    unseenError: false,
    quotaRetryAt: Number(entry.retryAt || 0),
    quotaRetryPid: process.pid,
  })
  emitHubEvent('session', { childId, phase: 'quota-retry-scheduled' })
}

export function cancelPendingQuotaRetry(childId, { markError = false } = {}) {
  const clearEntry = (cid, entry) => {
    clearTimeout(entry?.timer || entry)
    pendingQuotaRetryTimers.delete(cid)
    if (!deletedSessionIds.has(cid) && lookupContinuationEntry(cid)) {
      recordContinuationEntry(cid, {
        quotaRetryAt: 0,
        quotaRetryPid: 0,
        ...(markError ? {
          unseenError: true,
          lastStopReason: 'error',
          ...(entry?.errorText ? { lastErrorMessage: entry.errorText } : {}),
        } : {}),
      }, { preserveUpdatedAt: true })
    } else {
      emitHubEvent('session', { childId: cid, phase: 'quota-retry-cancelled' })
    }
  }
  if (childId === 'all') {
    let n = 0
    for (const [cid, entry] of Array.from(pendingQuotaRetryTimers.entries())) {
      clearEntry(cid, entry)
      n += 1
    }
    return n
  }
  const entry = pendingQuotaRetryTimers.get(childId)
  if (!entry) return 0
  clearEntry(childId, entry)
  return 1
}

function getPendingQuotaRetryInfo(childId) {
  const entry = pendingQuotaRetryTimers.get(childId)
  if (!entry) return null
  return {
    retryAt: entry.retryAt || 0,
    mode: entry.mode || 'wait-retry',
    targetLabel: entry.targetLabel || '',
    attempt: entry.attempt || 1,
    maxRetries: entry.maxRetries || 1,
    pattern: entry.pattern || '',
  }
}

function invalidateDshAcpModels(reason = 'profile-sync') {
  modelCatalogCache.clear()
  for (const [cid, warm] of Array.from(warmSessions.entries())) {
    if (warm?.agentId !== 'dsh-acp') continue
    if (activeRuns.has(cid)) {
      warm.profileStale = true
    } else {
      void hibernateWarmSession(cid, `dsh-models-${reason}`)
    }
  }
  emitHubEvent('catalog-invalidated', {
    agentId: 'dsh-acp',
    reason,
    ts: Date.now(),
  })
}

export function syncDesktopModelsToAcpProfile(homeDir = null, { reason = 'profile-sync' } = {}) {
  return syncDesktopModelsToAcpProfileImpl(homeDir, () => {
    modelCatalogCache.clear()
    // Only touch live warm sessions / SSE subscribers when syncing the real active DSH_HOME.
    if (!homeDir) invalidateDshAcpModels(reason)
  })
}

let subagentSyncInflight = null
export async function syncSubagentAllowedModelsFromHost(ctx, { homeDir = null, reason = 'auto' } = {}) {
  const llm = ctx?.get?.('llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { synced: false, changed: false, reason: 'llm service unavailable' }
  }
  const run = async () => {
    let providers = []
    try { providers = llm.listProviders() || [] } catch { return { synced: false, changed: false } }
    if (!Array.isArray(providers) || providers.length === 0) return { synced: false, changed: false }
    const keepProviders = []
    const routeGroups = await Promise.all(providers.map(async (p) => {
      if (!p?.id) return []
      let models
      try {
        models = await llm.listModels(p.id)
      } catch {
        keepProviders.push(String(p.id))
        return []
      }
      if (!Array.isArray(models) || models.length === 0) {
        // Provider exists but could not enumerate models right now (offline plugin, expired
        // credentials, transient upstream error): never let it delete its whitelist entries.
        keepProviders.push(String(p.id))
        return []
      }
      return models.filter(m => m?.id).map(m => ({ provider: String(p.id), model: String(m.id) }))
    }))
    const routes = routeGroups.flat()
    if (routes.length === 0) return { synced: false, changed: false }
    const res = syncSubagentAllowedModelsInPatch(homeDir, routes, { keepProviders })
    if (res.changed) {
      ctx?.logger?.info?.(`acp-hub: auto-synced subagent allowedModels (${reason}; total=${res.total}, +${res.added}/-${res.removed}, preserved=${res.preserved ?? 0})`)
    }
    return res
  }
  if (homeDir) return await run()
  if (subagentSyncInflight) return await subagentSyncInflight
  const p = run().finally(() => { if (subagentSyncInflight === p) subagentSyncInflight = null })
  subagentSyncInflight = p
  return await p
}

function terminateChildProcess(child, { immediate = false } = {}) {
  if (!child) return
  try { child.stdin?.end?.() } catch {}
  if (immediate) {
    try { child.kill?.('SIGTERM') } catch {}
  }
  const timerTerm = immediate
    ? null
    : setTimeout(() => {
      try { child.kill?.('SIGTERM') } catch {}
    }, 1800)
  timerTerm?.unref?.()
  const timerKill = setTimeout(() => {
    try { child.kill?.('SIGKILL') } catch {}
  }, immediate ? 1500 : 4500)
  timerKill.unref?.()
  const clearTimers = () => {
    if (timerTerm) clearTimeout(timerTerm)
    clearTimeout(timerKill)
  }
  if (child?.done && typeof child.done.finally === 'function') {
    child.done.catch(() => {}).finally(clearTimers)
  }
}

function lookupCachedCatalogCurrent(resolvedCommand, spec) {
  if (!resolvedCommand) return ''
  const baseKey = `${resolvedCommand}\u0000${(spec.args ?? []).join('\u0000')}\u0000${JSON.stringify(spec.env ?? {})}`
  return modelCatalogCache.get(baseKey)?.value?.current ?? ''
}

async function closeAndTerminateAcpChild(agent, remoteSessionId, caps, child, { connection = null, immediate = false } = {}) {
  if (agent && remoteSessionId && (caps?.sessionCapabilities?.close || caps?.session_capabilities?.close)) {
    try {
      await withTimeout(
        agent.request('session/close', { sessionId: remoteSessionId }),
        900,
      )
    } catch {}
  }
  try { connection?.close?.() } catch {}
  terminateChildProcess(child, { immediate })
  if (child?.done && typeof child.done.then === 'function') {
    await Promise.race([
      child.done.catch(() => {}),
      new Promise(r => setTimeout(r, immediate ? 1500 : 320)),
    ])
  }
}

function sessionLatestSeq(session) {
  try {
    const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    if (events.length === 0) return -1
    const last = events[events.length - 1]
    return typeof last?.seq === 'number' ? last.seq : events.length - 1
  } catch {
    return -1
  }
}

export function planSessionRouteSwitch(priorRecord, requestedAgentKey, requestedSpec, agentsMap = null) {
  const pending = priorRecord?.pendingSwitch && typeof priorRecord.pendingSwitch === 'object'
    ? priorRecord.pendingSwitch
    : null
  const targetAgentKey = pending?.agentId || requestedAgentKey
  const baseSpec = (agentsMap && targetAgentKey ? agentsMap.get(targetAgentKey) : null) || requestedSpec
  if (!baseSpec || baseSpec.enabled === false) {
    throw new Error(`目标 ACP 引擎 "${targetAgentKey}" 不存在或已停用，本次发送已阻止（未回退旧引擎）。`)
  }
  const hasExplicitModel = pending && typeof pending.model === 'string' && pending.model.trim().length > 0
  const hasExplicitDefaultModel = Boolean(pending && typeof pending.model === 'string' && pending.model.trim().length === 0)
  const hasExplicitReasoning = pending && typeof pending.reasoning === 'string'
  const effectiveSpec = {
    ...baseSpec,
    model: hasExplicitModel
      ? pending.model.trim()
      : hasExplicitDefaultModel
        ? (baseSpec.model || '')
        : (targetAgentKey === priorRecord?.agentId && priorRecord?.model ? priorRecord.model : baseSpec.model),
    reasoning: hasExplicitReasoning
      ? pending.reasoning.trim()
      : (targetAgentKey === priorRecord?.agentId && priorRecord?.reasoning !== undefined ? priorRecord.reasoning : baseSpec.reasoning),
  }
  const prevAgentId = priorRecord?.agentId || ''
  const isCrossEngine = Boolean(prevAgentId && prevAgentId !== targetAgentKey)
  const isModelOrReasoningSwitch = Boolean(
    pending && (
      isCrossEngine
      || (effectiveSpec.model || '') !== (priorRecord?.model || '')
      || (effectiveSpec.reasoning || '') !== (priorRecord?.reasoning || '')
    ),
  )
  const targetEngineState = priorRecord?.remoteSessions?.[targetAgentKey]
    || (targetAgentKey === prevAgentId && priorRecord?.remoteSessionId
      ? { remoteSessionId: priorRecord.remoteSessionId, lastBridgeSeq: priorRecord.lastBridgeSeq ?? 0 }
      : null)
  const nextGeneration = Number(priorRecord?.generation ?? 1) + (pending ? 1 : 0)
  return {
    pending,
    targetAgentKey,
    effectiveSpec,
    prevAgentId,
    isCrossEngine,
    isModelOrReasoningSwitch,
    targetEngineState,
    nextGeneration,
  }
}

const MUTATING_PERMISSION_KINDS = new Set([
  'execute',
  'edit',
  'write',
  'delete',
  'move',
  'terminal',
  'bash',
  'shell',
  'command',
  'patch',
])

const MUTATING_TITLE_PATTERN = /(?:[>|;&`]|\$\(|(?:^|[\s._-])(?:delete|remove|rm|exec|write|replace|edit|patch|modify|create|mkdir|mv|cp|chmod|chown|kill|install|uninstall|push|reset|clean|drop|truncate)\b)/i

export function isReadOnlyPermissionRequest(params) {
  const title = String(params?.toolCall?.title ?? params?.toolCall?.kind ?? '').trim().toLowerCase()
  const kind = String(params?.toolCall?.kind ?? '').trim().toLowerCase()
  if (kind && MUTATING_PERMISSION_KINDS.has(kind)) return false
  if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
    return !MUTATING_TITLE_PATTERN.test(title)
  }
  if (kind && kind !== 'other' && kind !== 'unknown') return false
  if (!title || MUTATING_TITLE_PATTERN.test(title)) return false
  return /^(?:read|list|glob|grep|search|inspect|view|get_|find)(?:[\s_(]|$)/.test(title)
}

async function runAcp(parentAgentOrNull, ctx, spec, rawTask, agentKey, toolName, options = {}) {
  const priorRecord = options.resumeChildId ? lookupContinuationEntry(options.resumeChildId) : null
  if (options.resumeChildId && !priorRecord) {
    throw new Error(`未找到可续派的子会话记录 "${options.resumeChildId}"。请去掉 resumeChildId 发起新委派。`)
  }

  const routePlan = planSessionRouteSwitch(priorRecord, agentKey, spec, options.agentsMap || null)
  const activeAgentKey = routePlan.targetAgentKey
  const activeSpec = routePlan.effectiveSpec

  const resolvedCommand = resolveExecutable(activeSpec.command)
  if (!resolvedCommand) {
    throw new Error(`找不到可执行命令 "${activeSpec.command}"，请在「ACP 委派」设置页检查路径或安装对应 CLI。`)
  }

  if (options.resumeChildId && activeSpec.allowResume === false && !priorRecord?.standalone) {
    throw new Error(`ACP agent "${activeSpec.name}" (${activeAgentKey}) has same-session continuation disabled (allowResume=false); omit resumeChildId to start an independent clean-slate subagent session.`)
  }
  if (priorRecord && priorRecord.agentId && priorRecord.agentId !== activeAgentKey && !routePlan.pending) {
    throw new Error(`子会话 "${options.resumeChildId}" 属于 "${priorRecord.agentId}"，请先通过路由切换再跨引擎续派。`)
  }

  const targetChildId = priorRecord ? priorRecord.childId : `session-acp-${randomUUID()}`
  if (activeRuns.has(targetChildId) || startingRuns.has(targetChildId)) {
    throw new Error(`子会话 "${targetChildId}" 当前正在运行中，请等待本轮结束或先点击「中断任务」后再发送后续消息。`)
  }
  startingRuns.add(targetChildId)

  const parentSession = parentAgentOrNull?.session
    ?? (priorRecord?.parentSessionId ? ctx.sessions.get?.(priorRecord.parentSessionId) : undefined)
  const parentSessionId = parentSession?.id ?? priorRecord?.parentSessionId ?? ''
  const isStandalone = Boolean(priorRecord?.standalone || options.standalone)
  const baseCwd = options.cwd ?? activeSpec.cwd ?? priorRecord?.cwd ?? parentSession?.header?.cwd ?? process.cwd()
  let worktreeInfo = priorRecord?.worktree && typeof priorRecord.worktree === 'object' ? priorRecord.worktree : null
  let createdFreshWorktree = false
  let cwd = baseCwd
  if (options.isolation === 'worktree' && !worktreeInfo && (!priorRecord || Number(priorRecord.turn ?? 0) === 0)) {
    try {
      worktreeInfo = createChildWorktree(baseCwd, targetChildId, { targetRepo: options.targetRepo })
      createdFreshWorktree = true
      cwd = worktreeInfo.path
      if (worktreeInfo.subdirMissing) {
        ctx.logger?.warn?.(
          `acp-hub: worktree subdir "${worktreeInfo.relSubdir}" does not exist in commit ${worktreeInfo.baseSha.slice(0, 8)}; `
          + `falling back to worktree root (${worktreeInfo.worktreeRoot})`,
        )
      }
    } catch (wtErr) {
      startingRuns.delete(targetChildId)
      throw wtErr
    }
  }
  const notifyParent = !isStandalone && options.notifyParent !== false
  trackRunCwd(targetChildId, cwd)

  let acquired
  try {
    acquired = await acquireChildSession(
      ctx,
      targetChildId,
      Boolean(priorRecord),
      isStandalone
        ? { cwd }
        : {
          cwd,
          ...(parentSessionId ? { parentSession: parentSessionId } : {}),
          origin: 'subagent',
          delegationDepth: (parentSession?.header?.delegationDepth ?? 0) + 1,
        },
      Number(priorRecord?.turn ?? 0),
    )
  } catch (acquireErr) {
    startingRuns.delete(targetChildId)
    // Nothing runs for this child, so its cwd registration and fresh worktree must not survive.
    untrackRunCwd(targetChildId)
    if (createdFreshWorktree && worktreeInfo) {
      try { removeChildWorktree(worktreeInfo) } catch {}
    }
    throw acquireErr
  }

  const childSession = acquired.childSession
  const childId = childSession.id
  const persistence = acquired.persistence
  const turnNo = acquired.turnNo
  const runGeneration = routePlan.nextGeneration
  // Resolve the batch id BEFORE `state` exists: `state` is declared further down, and
  // touching it here threw "Cannot access 'state' before initialization" on every run.
  const runBatchId = typeof options.batchId === 'string' ? options.batchId.trim() : ''
  const badgeLabel = runBatchId
    ? `${activeSpec.name} · ${batchIdShort(runBatchId)}`
    : `${activeSpec.name} · ${activeAgentKey}`
  const family = inferClientFamily(activeAgentKey, activeSpec)
  const catalogCurrent = lookupCachedCatalogCurrent(resolvedCommand, activeSpec)
  const effectiveModel = extractEffectiveModelHint(family, activeSpec.model, catalogCurrent)
  let lastContextWindow = resolveAgentContextWindow(family, activeSpec.model, catalogCurrent)
  let pendingContextWindow = 0

  // Capture historical ContextBridge BEFORE appending the new user message
  const priorSeqBeforeTurn = sessionLatestSeq(childSession)
  const targetSavedSession = routePlan.targetEngineState
  const incrementalFromSeq = targetSavedSession?.remoteSessionId
    ? Number(targetSavedSession.lastBridgeSeq ?? -1)
    : -1
  const crossEngineBridge = (routePlan.isCrossEngine && turnNo > 1)
    ? buildContextBridge(childSession, incrementalFromSeq, 20_000, priorSeqBeforeTurn)
    : null

  if (acquired.isNewSession && !isStandalone) {
    safeAppendEvent(childSession, 'subagent/descriptor', {
      version: 3,
      mode: 'one-shot',
      provider: 'acp-hub',
      label: badgeLabel,
    }, undefined, ctx)
  }
  childSession.append('turn/start', { turn: turnNo })
  if (lastContextWindow > 0) {
    safeAppendEvent(childSession, 'request/context', { contextWindow: lastContextWindow }, undefined, ctx)
  }
  childSession.append('step/start', { turn: turnNo, step: 1 })

  const basePromptText = composeTaskPrompt(activeSpec, rawTask, Boolean(priorRecord && turnNo > 1 && !routePlan.isCrossEngine))
  let finalPromptText = basePromptText
  // Opt-in parent-context injection. A fresh ACP child otherwise has no idea what the
  // main session is working on; 'compact' prepends the deterministic 6-slot
  // ContextBridge, while the default 'none' keeps clean-slate isolation (unbiased
  // review, independent second opinion).
  if (options.contextMode === 'compact' && !priorRecord && parentSession) {
    try {
      const parentBridge = buildContextBridge(parentSession, -1, 6000)
      if (parentBridge?.hasContent) {
        const prefix = formatContextBridgePrefix(parentBridge.bridge, {
          fromEngine: 'dsh-main-session',
          toEngine: activeAgentKey,
          cwd,
        })
        // Same delimiters the cross-engine path uses, so a later handoff can strip the
        // bridge instead of re-embedding it as an ordinary user turn.
        finalPromptText = `${prefix}\n\nACP_HUB_CURRENT_USER_MESSAGE_BEGIN\n${basePromptText}\nACP_HUB_CURRENT_USER_MESSAGE_END`
      }
    } catch (bridgeErr) {
      ctx.logger?.warn?.(`acp-hub: parent context bridge failed: ${String(bridgeErr?.message ?? bridgeErr)}`)
    }
  }
  childSession.append('user/message', {
    id: makeId('acp-task'),
    role: 'user',
    content: text(rawTask),
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })

  let autoTitle = priorRecord?.title || ''
  const existingLogTitle = (() => {
    try {
      const evs = typeof childSession.snapshotEvents === 'function' ? childSession.snapshotEvents() : []
      return extractLatestSessionTitle(evs)
    } catch {
      return ''
    }
  })()
  if (turnNo === 1 && !existingLogTitle) {
    if (autoTitle && !isBoilerplateSessionTitle(autoTitle)) {
      autoTitle = setSessionTitle(ctx, childSession, autoTitle)
    } else if (isStandalone) {
      autoTitle = applySessionAutoTitle(ctx, childSession, rawTask, `${activeSpec.name} 会话`)
    } else {
      // Delegated children used to get no title at all, so every sibling looked the same
      // in the sidebar. Compose one that carries engine, task, batch and a unique suffix.
      autoTitle = setSessionTitle(ctx, childSession, buildChildSessionTitle({
        label: activeSpec.name,
        task: rawTask,
        batchId: runBatchId,
        childId,
      }))
    }
  } else if (existingLogTitle && (!autoTitle || isBoilerplateSessionTitle(autoTitle))) {
    autoTitle = existingLogTitle
  }
  // Flush the opening turn events right away so newly created standalone sessions are
  // immediately visible to DSH's session list and projections without timed focus-stealing retries.
  try { await ctx.sessions?.flush?.(childSession) } catch {}

  if (acquired.isNewSession && parentSession && !isStandalone) {
    safeAppendEvent(parentSession, 'subagent/catalog', {
      version: 0,
      childId,
      childCreatedAt: childSession.header?.createdAt ?? Date.now(),
      mode: 'one-shot',
      label: badgeLabel,
    }, undefined, ctx)
  }

  let remoteSessionId
  let consumedSqliteRowIds = null
  const preseedReasoning = Boolean(activeSpec.reasoning) || /thinking|:v:thinking|reasoner/i.test(`${effectiveModel} ${activeSpec.model ?? ''}`)
  const stream = new AcpMirrorStream(
    ctx,
    childSession,
    effectiveModel || activeSpec.name,
    turnNo,
    {
      provider: activeAgentKey,
      sawReasoning: preseedReasoning,
      resolveStepUsage: () => consumeNewSqliteStepUsage(family, remoteSessionId, consumedSqliteRowIds),
    },
  )
  const mirrorAgent = { id: childId, session: childSession }
  publishMirrorStatus(ctx, mirrorAgent, 'running')

  const reducer = new AcpToolCallReducer()
  const state = {
    finished: false,
    cancelled: false,
    cancelReason: '',
    replaying: false,
    stepText: '',
    contextUsage: undefined,
    completedTools: new Set(),
    toolResultSeen: false,
    /** Sticky across steps: true once any step of this turn finished tool calls. */
    turnToolWork: false,
    deferredChunks: [],
    generation: runGeneration,
    batchId: runBatchId,
  }

  const flushPendingContextWindow = () => {
    if (pendingContextWindow > 0 && pendingContextWindow !== lastContextWindow && !stream.attempt) {
      lastContextWindow = pendingContextWindow
      pendingContextWindow = 0
      safeAppendEvent(childSession, 'request/context', { contextWindow: lastContextWindow }, undefined, ctx)
    }
  }

  const advanceToNextStep = () => {
    stream.nextStep()
    flushPendingContextWindow()
    state.toolResultSeen = false
    state.stepText = ''
  }

  const flushDeferredChunks = () => {
    if (state.deferredChunks.length === 0 || coordinator.hasPendingOrActiveTools()) return
    if (state.toolResultSeen || stream.stepSettled) {
      advanceToNextStep()
    }
    const items = state.deferredChunks.splice(0)
    for (const item of items) {
      if (item.trackAsAnswer) state.stepText += item.text
      stream.append(item.type, item.text)
    }
  }

  let child
  let agent
  let resumed = false
  let updateChain = Promise.resolve()
  const coordinator = createAcpToolCoordinator({
    stream,
    session: childSession,
    coalesceMs: 60,
    enqueue: (fn) => {
      updateChain = updateChain.then(() => {
        if (state.finished || state.replaying) return
        try {
          fn()
        } catch (err) {
          ctx.logger?.warn?.(`acp-hub: deferred tool flush error in ${childId}: ${String(err?.message ?? err)}`)
        }
      })
      return updateChain
    },
    onStepSettled: () => {
      // Tool-bearing steps are intermediate orchestration steps, never the closing answer.
      state.stepText = ''
    },
    onAllStepToolsFinished: ({ advanceStepOnly }) => {
      // NOT a work signal: the coordinator drains this callback even when a step had
      // zero tools (see `drainAfterStepTools`). Real tool activity is recorded when a
      // `tool_call` update arrives.
      if (advanceStepOnly) {
        advanceToNextStep()
        return
      }
      state.toolResultSeen = true
      flushDeferredChunks()
    },
  })

  const handleStreamChunk = ({ type, text: chunkText, trackAsAnswer = false }) => {
    if (!chunkText) return
    coordinator.flushBeforeChunk()
    if (coordinator.hasPendingOrActiveTools() && stream.stepSettled) {
      state.deferredChunks.push({ type, text: chunkText, trackAsAnswer })
      return
    }
    if (state.toolResultSeen || stream.stepSettled) {
      advanceToNextStep()
    }
    if (trackAsAnswer) state.stepText += chunkText
    stream.append(type, chunkText)
  }
  const startedAt = Date.now()
  let resolveCancelGate
  const cancelGate = new Promise((resolvePromise) => { resolveCancelGate = resolvePromise })
  let forceKillTimer = null

  const cancelRun = (reason = 'user-cancelled') => {
    if (state.finished || state.cancelled) return false
    state.cancelled = true
    state.cancelReason = reason
    cancelAllPendingPermissions(childId)
    if (agent && remoteSessionId) {
      try {
        void agent.notify(methods.agent.session.cancel, { sessionId: remoteSessionId }).catch(() => {})
      } catch {}
    } else if (child) {
      terminateChildProcess(child, { immediate: true })
    }
    if (forceKillTimer) clearTimeout(forceKillTimer)
    forceKillTimer = setTimeout(() => {
      forceKillTimer = null
      // Guard against killing a later turn that already reused this childId: only act
      // while this exact generation is still the live run and nothing has finished yet.
      const liveRun = activeRuns.get(childId)
      if (state.finished || !liveRun || liveRun.generation !== runGeneration) return
      state.forceKilled = true
      resolveCancelGate?.({ stopReason: 'cancelled' })
      if (warmSessions.has(childId)) {
        void hibernateWarmSession(childId, 'cancel-force-kill', { immediate: true })
      } else if (child) {
        terminateChildProcess(child, { immediate: true })
      }
    }, 650)
    forceKillTimer.unref?.()
    return true
  }

  const clearForceKillTimer = () => {
    if (forceKillTimer) {
      clearTimeout(forceKillTimer)
      forceKillTimer = null
    }
  }

  activeRuns.set(childId, {
    childId,
    parentSessionId,
    agentId: activeAgentKey,
    label: activeSpec.name,
    model: activeSpec.model || effectiveModel || '',
    reasoning: activeSpec.reasoning || '',
    round: turnNo,
    startedAt,
    generation: runGeneration,
    status: 'working',
    cancel: cancelRun,
  })
  startingRuns.delete(targetChildId)
  cancelPendingQuotaRetry(childId)
  recordContinuationEntry(childId, {
    activePid: process.pid,
    activeSince: startedAt,
    quotaRetryAt: 0,
    quotaRetryPid: 0,
    lastErrorMessage: '',
    ...(priorRecord?.unseenDone || priorRecord?.unseenError ? { unseenDone: false, unseenError: false } : {}),
  })
  emitHubEvent('session', { childId, phase: 'started' })

  // Pre-turn checkpoint (T3-style hidden git ref, temp index => zero branch pollution; async so host never blocks)
  const preCheckpoint = await captureGitCheckpointAsync(cwd, childId, turnNo, 'pre')
  if (!preCheckpoint) {
    const diag = lastCheckpointDiagnostic(childId) || lastCheckpointDiagnostic()
    if (diag) recordContinuationEntry(childId, { checkpointDiagnostic: diag })
    if (!resolveGitBinary(cwd)) noteGitUnavailable(ctx, cwd)
  }
  if (preCheckpoint) {
    const freshLedger = lookupContinuationEntry(childId)
    const existingPre = Array.isArray(freshLedger?.checkpoints)
      ? freshLedger.checkpoints
      : (Array.isArray(priorRecord?.checkpoints) ? priorRecord.checkpoints : [])
    recordContinuationEntry(childId, {
      checkpointDiagnostic: null,
      checkpoints: [
        ...existingPre.filter(c => !(c.turn === turnNo && c.stage === 'pre')),
        preCheckpoint,
      ].slice(-24),
    })
  }

  const handleTurnUpdate = (update) => {
    const currentRun = activeRuns.get(childId)
    if (!update || typeof update !== 'object' || state.finished || state.replaying || (currentRun && currentRun.generation !== runGeneration)) {
      return Promise.resolve()
    }
    const nestedParentId = update._meta?.zcode?.parentToolUseId
    if (nestedParentId !== undefined && nestedParentId !== null && String(nestedParentId).trim() !== '') {
      return Promise.resolve()
    }
    updateChain = updateChain.then(() => {
      const liveRun = activeRuns.get(childId)
      if (state.finished || state.replaying || (liveRun && liveRun.generation !== runGeneration)) return
      try {
        switch (update.sessionUpdate) {
          case 'agent_message_chunk': {
            const chunk = extractAcpChunkText(update.content)
            handleStreamChunk({ type: 'text', text: chunk, trackAsAnswer: true })
            break
          }
          case 'agent_thought_chunk': {
            const chunk = extractAcpChunkText(update.content)
            handleStreamChunk({ type: 'reasoning', text: chunk, trackAsAnswer: false })
            break
          }
          case 'tool_call':
          case 'tool_call_update': {
            // The only trustworthy "this turn used tools" evidence: an actual tool call
            // from the agent. Sticky for the whole turn, unlike `toolResultSeen`.
            state.turnToolWork = true
            const rawCallId = String(update.toolCallId || '')
            if (rawCallId !== '' && state.completedTools.has(rawCallId)) break
            if (!coordinator.hasTool(rawCallId) && coordinator.idleInStep() && state.toolResultSeen) {
              advanceToNextStep()
            }
            const merged = reducer.apply(update)
            const terminal = merged.status === 'completed' || merged.status === 'failed' || merged.status === 'cancelled'
            coordinator.onToolUpdate(merged, terminal)
            if (terminal) {
              state.completedTools.add(merged.toolCallId)
            }
            break
          }
          case 'usage_update': {
            state.contextUsage = update
            if (typeof update.size === 'number' && Number.isSafeInteger(update.size) && update.size > 0 && update.size !== lastContextWindow) {
              if (!stream.attempt) {
                lastContextWindow = update.size
                pendingContextWindow = 0
                safeAppendEvent(childSession, 'request/context', { contextWindow: update.size }, undefined, ctx)
              } else {
                pendingContextWindow = update.size
              }
            }
            break
          }
          case 'plan': {
            const lines = (Array.isArray(update.entries) ? update.entries : [])
              .map(entry => `${entry.status ? `[${entry.status}] ` : ''}${entry.content ?? ''}`)
              .filter(Boolean)
              .join('\n')
            if (lines) {
              handleStreamChunk({ type: 'text', text: `计划更新：\n${lines}`, trackAsAnswer: false })
            }
            break
          }
          default:
            break
        }
      } catch (updateErr) {
        ctx.logger?.warn?.(`acp-hub: session/update error in ${childId}: ${String(updateErr?.message ?? updateErr)}`)
      }
    })
    return updateChain
  }

  const handleTurnPermission = (params) => {
    if (state.cancelled || state.finished) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    const optionsList = Array.isArray(params?.options) ? params.options : []
    const allow = optionsList.find(option => option.kind === 'allow_once' || option.kind === 'allow_always')
    const reject = optionsList.find(option => option.kind === 'reject_once' || option.kind === 'reject_always')
    if (activeSpec.permission === 'allow') {
      if (allow) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } })
      return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    }
    if (activeSpec.permission === 'ask-write') {
      if (isReadOnlyPermissionRequest(params) && allow) {
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } })
      }
      // Enter Herdr `blocked` state and wait for user approval in UI
      return new Promise((resolvePerm) => {
        const liveRun = activeRuns.get(childId)
        if (liveRun) liveRun.status = 'blocked'
        const toolTitle = String(params?.toolCall?.title ?? params?.toolCall?.name ?? '需要权限的操作')
        const toolKind = String(params?.toolCall?.kind ?? 'other')
        const requestId = makeId('acp-perm')
        const callId = typeof params?.toolCall?.toolCallId === 'string' && params.toolCall.toolCallId
          ? params.toolCall.toolCallId
          : undefined
        // Mirror the wait into DSH's native audit trail (`approval/asked` + `approval/decided`).
        let auditClosed = false
        safeAppendEvent(childSession, 'approval/asked', {
          id: requestId,
          toolName: toolTitle,
          ...(callId ? { callId } : {}),
          reason: `ACP ${activeSpec.name} (${toolKind})`,
        }, undefined, ctx)
        const settlePermission = (payload) => {
          if (!auditClosed && !state.finished) {
            auditClosed = true
            let auditOutcome = 'cancelled'
            const chosenId = payload?.outcome?.outcome === 'selected' ? payload?.outcome?.optionId : ''
            if (chosenId) {
              const matchedOpt = optionsList.find(o => String(o.optionId ?? '') === String(chosenId))
              auditOutcome = matchedOpt && /^allow/i.test(String(matchedOpt.kind ?? '')) ? 'allowed-once' : 'rejected'
            }
            safeAppendEvent(childSession, 'approval/decided', { id: requestId, outcome: auditOutcome }, undefined, ctx)
          }
          resolvePerm(payload)
        }
        const bucket = pendingPermissionEntries(childId)
        const timer = setTimeout(() => {
          // Only retire this exact request; a newer parallel request must survive.
          const liveBucket = pendingPermissions.get(childId)
          if (liveBucket) {
            liveBucket.delete(requestId)
            if (liveBucket.size === 0) pendingPermissions.delete(childId)
          }
          const runAfter = activeRuns.get(childId)
          if (runAfter && runAfter.status === 'blocked' && !hasPendingPermission(childId)) {
            runAfter.status = 'working'
          }
          emitHubEvent('permission', { childId, requestId, action: 'timeout' })
          if (reject) settlePermission({ outcome: { outcome: 'selected', optionId: reject.optionId } })
          else settlePermission({ outcome: { outcome: 'cancelled' } })
        }, PERMISSION_WAIT_TIMEOUT_MS)
        timer.unref?.()
        bucket.set(requestId, {
          requestId,
          childId,
          agentId: activeAgentKey,
          toolTitle,
          toolKind,
          options: optionsList.map(o => ({
            optionId: String(o.optionId ?? ''),
            name: String(o.name ?? o.kind ?? o.optionId ?? ''),
            kind: String(o.kind ?? ''),
          })),
          createdAt: Date.now(),
          timer,
          resolve: settlePermission,
        })
        emitHubEvent('permission', { childId, requestId, action: 'asked' })
        void notifierService.notifyEvent({
          kind: 'permission',
          childId,
          title: autoTitle || activeSpec.name,
          agentId: activeAgentKey,
          turn: turnNo,
          detail: toolTitle || '需要权限审批',
        }).catch(() => {})
      })
    }
    if (reject) return Promise.resolve({ outcome: { outcome: 'selected', optionId: reject.optionId } })
    return Promise.resolve({ outcome: { outcome: 'cancelled' } })
  }

  let warmEntry = null
  let reusedWarm = false
  let keepWarm = false
  const commandKey = `${resolvedCommand}\u0000${(activeSpec.args ?? []).join('\u0000')}\u0000${JSON.stringify(activeSpec.env ?? {})}`

  try {
    if (routePlan.isCrossEngine && warmSessions.has(childId)) {
      await hibernateWarmSession(childId, 'cross-engine-switch')
    }
    const existingWarm = warmSessions.get(childId)
    if (
      existingWarm
      && !existingWarm.disposed
      && !existingWarm.profileStale
      && existingWarm.agentId === activeAgentKey
      && existingWarm.commandKey === commandKey
      && existingWarm.cwd === cwd
      && existingWarm.remoteSessionId
    ) {
      clearWarmSessionIdleTimer(existingWarm)
      warmEntry = existingWarm
      child = existingWarm.child
      agent = existingWarm.agent
      remoteSessionId = existingWarm.remoteSessionId
      resumed = true
      reusedWarm = true
      warmEntry.activeTurnContext = {
        onUpdate: handleTurnUpdate,
        onPermission: handleTurnPermission,
      }
    } else {
      if (existingWarm) {
        await hibernateWarmSession(childId, 'recreate-warm-session')
      }
      if (activeAgentKey === 'dsh-acp') {
        try { syncDesktopModelsToAcpProfile() } catch {}
      }
      child = ctx.subprocess.spawn({
        argv: buildSpawnArgv(resolvedCommand, activeSpec.args),
        cwd,
        env: buildRichEnv(activeSpec.env, family),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
        graceMs: 3000,
      })
      if (!child.stdin || !child.stdout) throw new Error('ACP child did not expose stdio')

      warmEntry = {
        childId,
        agentId: activeAgentKey,
        commandKey,
        cwd,
        child,
        connection: null,
        agent: null,
        caps: {},
        canResume: false,
        canLoad: false,
        remoteSessionId: '',
        sessionConfigOptions: [],
        lastActiveAt: Date.now(),
        idleTimer: null,
        disposed: false,
        activeTurnContext: {
          onUpdate: handleTurnUpdate,
          onPermission: handleTurnPermission,
        },
      }

      const app = createAcpClientApp({ name: 'dsh-acp-hub' })
        .onNotification(methods.client.session.update, ({ params }) => {
          const fn = warmEntry?.activeTurnContext?.onUpdate
          return typeof fn === 'function' ? fn(params?.update) : Promise.resolve()
        })
        .onRequest(methods.client.session.requestPermission, ({ params }) => {
          const fn = warmEntry?.activeTurnContext?.onPermission
          return typeof fn === 'function' ? fn(params) : Promise.resolve({ outcome: { outcome: 'cancelled' } })
        })

      const connection = app.connect(ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout),
      ))
      agent = connection.agent
      warmEntry.connection = connection
      warmEntry.agent = agent
      if (connection?.closed && typeof connection.closed.then === 'function') {
        connection.closed.then(() => {
          warmEntry.disposed = true
          clearWarmSessionIdleTimer(warmEntry)
          if (warmSessions.get(childId) === warmEntry) {
            warmSessions.delete(childId)
          }
        }, () => {
          warmEntry.disposed = true
          clearWarmSessionIdleTimer(warmEntry)
          if (warmSessions.get(childId) === warmEntry) {
            warmSessions.delete(childId)
          }
        })
      }

      const initResp = await withTimeout(
        agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }),
        15_000,
        () => terminateChildProcess(child),
      )
      const caps = initResp?.agentCapabilities ?? {}
      const canResume = caps?.sessionCapabilities?.resume !== undefined && caps?.sessionCapabilities?.resume !== null
      const canLoad = caps?.loadSession === true
      const mcpServers = buildSessionMcpServers(activeSpec, caps, ctx)
      warmEntry.caps = caps
      warmEntry.canResume = canResume
      warmEntry.canLoad = canLoad

      let sessionConfigOptions = []
      const candidateRemoteId = targetSavedSession?.remoteSessionId || ''

      if (candidateRemoteId && (canResume || canLoad)) {
        try {
          if (canResume) {
            const resumedResp = await withTimeout(
              agent.request(methods.agent.session.resume, {
                sessionId: candidateRemoteId,
                cwd,
                mcpServers,
              }),
              20_000,
            )
            remoteSessionId = resumedResp?.sessionId ?? candidateRemoteId
            if (Array.isArray(resumedResp?.configOptions)) sessionConfigOptions = resumedResp.configOptions
            resumed = true
          } else {
            state.replaying = true
            try {
              const loadedResp = await withTimeout(
                agent.request(methods.agent.session.load, {
                  sessionId: candidateRemoteId,
                  cwd,
                  mcpServers,
                }),
                25_000,
              )
              remoteSessionId = loadedResp?.sessionId ?? candidateRemoteId
              if (Array.isArray(loadedResp?.configOptions)) sessionConfigOptions = loadedResp.configOptions
              resumed = true
            } finally {
              state.replaying = false
            }
          }
        } catch (resumeErr) {
          state.replaying = false
          ctx.logger?.warn?.(`acp-hub: resume ${candidateRemoteId} failed, starting fresh: ${String(resumeErr?.message ?? resumeErr)}`)
        }
      }

      if (!remoteSessionId) {
        const created = await withTimeout(
          agent.request(methods.agent.session.new, { cwd, mcpServers }),
          20_000,
          () => terminateChildProcess(child),
        )
        remoteSessionId = created?.sessionId
        if (Array.isArray(created?.configOptions)) sessionConfigOptions = created.configOptions
        if (priorRecord && candidateRemoteId && !resumed && !routePlan.isCrossEngine) {
          stream.append('reasoning', `[提示] 远端会话恢复不可用，已自动建立新远端会话并注入上下文交接摘要。\n`)
        }
      }

      if (typeof remoteSessionId !== 'string' || !remoteSessionId) {
        throw new Error('ACP 智能体未返回有效 sessionId')
      }

      warmEntry.remoteSessionId = remoteSessionId
      warmEntry.sessionConfigOptions = sessionConfigOptions
      warmSessions.set(childId, warmEntry)

      if (child?.done && typeof child.done.then === 'function') {
        child.done.then(() => {
          warmEntry.disposed = true
          clearWarmSessionIdleTimer(warmEntry)
          if (warmSessions.get(childId) === warmEntry) {
            warmSessions.delete(childId)
          }
        }, () => {
          warmEntry.disposed = true
          clearWarmSessionIdleTimer(warmEntry)
          if (warmSessions.get(childId) === warmEntry) {
            warmSessions.delete(childId)
          }
        })
      }
    }

    const caps = warmEntry.caps ?? {}
    const canResume = Boolean(warmEntry.canResume)
    const canLoad = Boolean(warmEntry.canLoad)
    const sessionConfigOptions = warmEntry.sessionConfigOptions ?? []

    if (state.cancelled) throw new Error('ACP run cancelled before selection')
    const appliedSelection = await applyAcpSelection(ctx, agent, remoteSessionId, activeSpec, sessionConfigOptions)
    if (Array.isArray(appliedSelection.configOptions) && appliedSelection.configOptions.length > 0) {
      warmEntry.sessionConfigOptions = appliedSelection.configOptions
    }
    if (state.cancelled) throw new Error('ACP run cancelled before prompt dispatch')

    const resolvedAppliedModel = appliedSelection.effectiveModel || activeSpec.model || effectiveModel || ''
    const resolvedAppliedReasoning = appliedSelection.effectiveReasoning || ''
    stream.model = resolvedAppliedModel || activeSpec.name
    const liveEntry = activeRuns.get(childId)
    if (liveEntry) {
      liveEntry.model = resolvedAppliedModel
      liveEntry.reasoning = resolvedAppliedReasoning
    }

    // Build / attach ContextBridge when switching engines, handing off from a DSH main session,
    // OR when same-engine resume fell back to a fresh session
    let bridgeUsed = null
    let bridgeFromLabel = priorRecord?.agentId || ''
    const effectiveBridgeMaxSeq = (typeof priorRecord?.restoreCutoffSeq === 'number' && priorRecord.restoreCutoffSeq >= 0)
      ? Math.min(priorSeqBeforeTurn, priorRecord.restoreCutoffSeq)
      : priorSeqBeforeTurn
    const pendingRollbackNotice = typeof priorRecord?.restoreNotice === 'string' ? priorRecord.restoreNotice : ''
    if (options.initialBridge?.hasContent) {
      bridgeUsed = options.initialBridge
      bridgeFromLabel = options.initialBridgeFrom || 'dsh-main'
      stream.append(
        'reasoning',
        `[已接收 DSH 会话上下文移交：${bridgeFromLabel} → ${activeSpec.name}${resolvedAppliedModel ? ` (${resolvedAppliedModel})` : ''}]\n`,
      )
    } else if (routePlan.isCrossEngine && turnNo > 1) {
      // If resume succeeded on target engine, use incremental bridge; if fresh session on target engine, bridge from seq -1 up to effectiveBridgeMaxSeq
      bridgeUsed = resumed
        ? crossEngineBridge
        : buildContextBridge(childSession, -1, 20_000, effectiveBridgeMaxSeq)
      const prevLabel = priorRecord?.label || routePlan.prevAgentId || '原引擎'
      stream.append(
        'reasoning',
        `[已切换引擎：${prevLabel} → ${activeSpec.name}${resolvedAppliedModel ? ` (${resolvedAppliedModel})` : ''}${resumed ? ' · 增量接续' : ' · 已携带上下文交接'}]\n`,
      )
    } else if (!resumed && turnNo > 1 && priorRecord && !routePlan.isCrossEngine) {
      bridgeUsed = buildContextBridge(childSession, -1, 20_000, effectiveBridgeMaxSeq)
    } else if (routePlan.isModelOrReasoningSwitch && !routePlan.isCrossEngine) {
      if (appliedSelection.modelSwitchError && appliedSelection.requestedModel && appliedSelection.requestedModel !== resolvedAppliedModel) {
        stream.append(
          'reasoning',
          `[模型热切换未生效：目标 ${appliedSelection.requestedModel} 被客户端拒绝（${appliedSelection.modelSwitchError}），当前仍为 ${resolvedAppliedModel || activeSpec.name}${resolvedAppliedReasoning ? ` · ${resolvedAppliedReasoning}` : ''}]\n`,
        )
      } else {
        stream.append(
          'reasoning',
          `[已热切换模型：${resolvedAppliedModel || activeSpec.name}${resolvedAppliedReasoning ? ` · ${resolvedAppliedReasoning}` : ''}]\n`,
        )
      }
    }

    if (options.initialBridgePrefix || bridgeUsed?.hasContent || pendingRollbackNotice) {
      const prefix = options.initialBridgePrefix || formatContextBridgePrefix(
        bridgeUsed?.bridge || { version: 1, fromSeq: -1, throughSeq: effectiveBridgeMaxSeq, rollingSummary: '', recentTurns: [], taskState: '', unfinishedPlan: '', keyFiles: [], toolResults: [], truncated: false },
        {
          fromEngine: bridgeFromLabel,
          toEngine: activeAgentKey,
          cwd,
          rollbackNotice: pendingRollbackNotice,
        },
      )
      finalPromptText = `${prefix}\n\nACP_HUB_CURRENT_USER_MESSAGE_BEGIN\n${basePromptText}\nACP_HUB_CURRENT_USER_MESSAGE_END`
    }

    const updatedRemoteSessions = {
      ...(priorRecord?.remoteSessions && typeof priorRecord.remoteSessions === 'object' ? priorRecord.remoteSessions : {}),
      [activeAgentKey]: {
        remoteSessionId,
        lastBridgeSeq: priorSeqBeforeTurn,
        model: resolvedAppliedModel,
        reasoning: resolvedAppliedReasoning,
      },
    }

    recordContinuationEntry(childId, {
      remoteSessionId,
      remoteSessions: updatedRemoteSessions,
      parentSessionId,
      agentId: activeAgentKey,
      label: activeSpec.name,
      ...(autoTitle ? { title: autoTitle } : {}),
      model: resolvedAppliedModel,
      reasoning: resolvedAppliedReasoning,
      pendingSwitch: null,
      restoreCutoffSeq: null,
      restoreNotice: '',
      generation: runGeneration,
      standalone: isStandalone,
      cwd,
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      canResume: canResume || canLoad,
      turn: turnNo,
    })

    const initialSqliteRows = family === 'zcode'
      ? queryZcodeModelUsageRows(remoteSessionId)
      : family === 'minimax'
        ? queryMinimaxTokenUsageRows(remoteSessionId)
        : null
    consumedSqliteRowIds = Array.isArray(initialSqliteRows)
      ? new Set(initialSqliteRows.map(r => r.id))
      : null

    const resolveParentAgent = () => {
      if (parentAgentOrNull && typeof parentAgentOrNull.followup === 'function') return parentAgentOrNull
      if (parentSessionId) {
        const liveParent = ctx.get?.('agents')?.get?.(parentSessionId)
        if (liveParent && typeof liveParent.followup === 'function') return liveParent
      }
      return null
    }

    // T3-style terminal settlement: unexpected child exit must never hang the active prompt race
    const childExitGate = child?.done && typeof child.done.then === 'function'
      ? child.done.then(
        (outcome) => Promise.reject(new Error(`ACP process exited unexpectedly (code=${outcome?.exitCode ?? 'null'}, signal=${outcome?.signal ?? 'null'})`)),
        (err) => Promise.reject(err),
      )
      : new Promise(() => {})

    void (async () => {
      try {
        // From here on the child agent may already be writing into the worktree, so a failure
        // must NOT delete it (that would destroy completed work).
        state.promptDispatched = true
        const result = await Promise.race([
          agent.request(methods.agent.session.prompt, {
            sessionId: remoteSessionId,
            prompt: [{ type: 'text', text: finalPromptText }],
          }),
          cancelGate,
          childExitGate,
        ])
        await updateChain.catch(() => {})
        coordinator.flushAllIncomplete(
          state.cancelled ? 'ACP run was cancelled before this tool completed' : 'ACP ended before this tool reported completion',
        )
        flushDeferredChunks()
        const stop = state.cancelled || result?.stopReason === 'cancelled'
          ? 'aborted'
          : result?.stopReason === 'end_turn'
            ? 'completed'
            : result?.stopReason === 'max_tokens'
              ? 'max-tokens'
              : result?.stopReason === 'refusal'
                ? 'refusal'
                : 'error'
        if (stop === 'aborted') {
          stream.append('text', `\n[已中断] ACP 子任务已停止（${state.cancelReason || 'cancelled'}）。`)
        } else if (stop !== 'completed') {
          stream.append('text', `ACP child stopped: ${String(result?.stopReason ?? 'unknown')}`)
        }
        if (!state.stepText && stop === 'completed' && !stream.stepSettled && stream.blocks.length === 0) {
          stream.append('text', 'ACP completed without a closing message.')
        }
        const { usage: finalUsage, route: finalRoute } = await resolveTurnTokenUsage(
          family,
          remoteSessionId,
          consumedSqliteRowIds,
          result?.usage,
          state.contextUsage,
          { priorSqliteRowsConsumed: stream.zcodeRowsConsumed },
        )
        // Count streamed TOOL CALLS before `finishAll` clears `stream.blocks`. Reading the
        // list afterwards yields 0; counting text blocks instead would mark every one-word
        // answer as "did real work" and wrap it in a redundant digest.
        const toolCallsBeforeFinish = Array.isArray(stream.blocks)
          ? stream.blocks.filter(block => block?.type === 'tool-call').length
          : 0
        stream.finishAll(finalUsage, finalRoute, { interrupted: stop === 'aborted' })
        state.finished = true
        childSession.append('step/end', { turn: turnNo, step: stream.step })
        flushPendingContextWindow()
        childSession.append('turn/end', {
          turn: turnNo,
          reason: buildTurnEndReason(stop),
        })

        // Advance this engine's incremental ContextBridge cursor after turn settlement
        const settledSeq = sessionLatestSeq(childSession)
        const latestLedger = lookupContinuationEntry(childId)
        const settledCtxTokens = Number(
          state.contextUsage?.used
          ?? state.contextUsage?.totalTokens
          ?? finalUsage?.promptTokens
          ?? ((finalUsage?.uncachedInputTokens || 0) + (finalUsage?.cacheReadTokens || 0) + (finalUsage?.cacheWriteTokens || 0)),
        ) || 0
        if (latestLedger && Number(latestLedger.generation ?? 0) === runGeneration) {
          recordContinuationEntry(childId, {
            ...(settledCtxTokens > 0 ? { lastContextTokens: settledCtxTokens } : {}),
            ...(lastContextWindow > 0 ? { lastContextWindow } : {}),
            remoteSessions: {
              ...(latestLedger.remoteSessions ?? {}),
              [activeAgentKey]: {
                remoteSessionId,
                lastBridgeSeq: settledSeq,
                model: resolvedAppliedModel,
                reasoning: resolvedAppliedReasoning,
              },
            },
          })
        }

        // Detach this turn's handlers. Whether the process itself survives is decided
        // after the stop reason is known (below): only a completed turn keeps it warm.
        if (warmEntry && !warmEntry.disposed) {
          warmEntry.activeTurnContext = null
          warmEntry.sessionConfigOptions = appliedSelection.configOptions || warmEntry.sessionConfigOptions
        }

        // ---- Settlement (T3 model): the turn is settled NOW; workspace checkpoints are a
        // side effect that commits afterwards. Late finalization must never keep the client
        // showing provider work as active, so nothing below this point may block the turn.
        recordContinuationEntry(childId, {
          unseenDone: stop === 'completed',
          unseenError: stop !== 'completed' && stop !== 'aborted',
          lastStopReason: stop,
          lastTurnAt: Date.now(),
          checkpointPending: true,
        })

        // Only a fully completed turn keeps the warm process (Orca-style reuse); cancelled,
        // refused, max-token or errored turns release it so the next turn starts clean.
        if (stop === 'completed' && warmEntry && !warmEntry.disposed) {
          keepWarm = true
          armWarmSessionIdleTimer(childId)
        } else {
          keepWarm = false
        }
        publishMirrorStatus(ctx, mirrorAgent, 'idle')

        // ---- Parent notice + post-turn checkpoint ------------------------------
        //
        // `enhanced` (default) runs both in ONE detached coroutine: the checkpoint is
        // awaited behind a bounded deadline so the notice can carry THIS turn's diff
        // (reading the ledger synchronously used to race and report the previous turn),
        // while the turn, `activeRuns`, and the client still settle without waiting —
        // nothing below this line is awaited by the caller.
        //
        // `legacy` reproduces the v0.6.2 ordering exactly: notice first, checkpoint after.
        const settlementPolicy = getSettlementPolicy()
        const targetParent = notifyParent ? resolveParentAgent() : null
        const resumeHint = activeSpec.allowResume === false
          ? `Continuation policy: clean-slate only (same-session continuation is disabled for ${activeSpec.name}; omit resumeChildId on future calls).`
          : (canResume || canLoad)
            ? `Optional continuation (childId="${childId}"): do NOT resume by default — pass resumeChildId="${childId}" ONLY if a follow-up directly depends on this subagent's prior context/edits; omit resumeChildId to start a fresh independent subagent for unrelated tasks or unbiased review.`
            : `childId="${childId}" (external ACP agent did not advertise session resume).`
        const closing = decideClosingReport({
          stepText: state.stepText,
          stop,
          step: stream.step,
          stepSettled: stream.stepSettled,
          toolCallCount: toolCallsBeforeFinish,
          toolResultSeen: state.turnToolWork,
          shortReplyChars: settlementPolicy.shortReplyChars,
        })
        const concurrentWorkspaceWrites = hasConcurrentWorkspaceWriter(childId, cwd)
        // Keep the inputs that produced this decision: if a later build ever misjudges
        // "did work", `acp_inspect` can show why without another live repro.
        recordContinuationEntry(childId, {
          lastClosingDecision: {
            stop,
            step: Number(stream.step) || 0,
            toolCallsInFinalStep: toolCallsBeforeFinish,
            turnToolWork: Boolean(state.turnToolWork),
            textChars: closing.text.length,
            busy: closing.busy,
            fallback: closing.needsBridgeFallback,
            at: Date.now(),
          },
        })

        const emitSettlementNotice = ({ diff = null, checkpointPending = false, bridgeFallbackText = '' } = {}) => {
          if (!targetParent || deletedSessionIds.has(childId)) {
            if (settlementPolicy.mode === 'enhanced' && state.batchId) {
              releaseBatchExpectation(state.batchId)
            }
            return
          }
          let spill = null
          if (settlementPolicy.mode === 'enhanced' && closing.text.length > settlementPolicy.spillThreshold) {
            const turnsDir = resolveSessionTurnsDir(dshHomeRoot(), childId)
            spill = spillClosingReport({ dir: turnsDir, turn: turnNo, text: closing.text })
          }
          // Fan-in: when this child belongs to a batch, hold the notice so one
          // aggregated message wakes the parent instead of N separate turns.
          if (settlementPolicy.mode === 'enhanced' && state.batchId) {
            const queued = enqueueBatchEntry(state.batchId, {
              label: activeSpec.name,
              agentKey: activeAgentKey,
              childId,
              turn: turnNo,
              stop,
              closingText: closing.text,
              diffStat: String(diff?.stat ?? ''),
              spillPath: spill?.path || '',
              checkpointPending: Boolean(checkpointPending),
              bridgeDigest: bridgeFallbackText,
              concurrentWorkspaceWrites,
            }, targetParent)
            if (queued) return
          }
          const body = buildSettlementNotice({
            label: activeSpec.name,
            agentKey: activeAgentKey,
            childId,
            turn: turnNo,
            stop,
            resumeHint,
            closingText: closing.text,
            bridgeFallbackText,
            spill,
            previewChars: settlementPolicy.previewChars,
            diff,
            checkpointPending,
            concurrentWorkspaceWrites,
            legacyNoticeChars: settlementPolicy.legacyNoticeChars,
            mode: settlementPolicy.mode,
          })
          const worktreeNotice = worktreeInfo?.path
            ? `\n[Isolated Worktree] ${worktreeInfo.path} (base ${(worktreeInfo.baseSha || '').slice(0, 8)} — changes are isolated from the main workspace until merged/copied)`
            : ''
          const notice = {
            id: makeId('acp-notice'),
            role: 'user',
            content: text(`${body}${worktreeNotice}`),
            source: {
              kind: 'subagent-settled',
              form: 'notice',
              summary: `${activeSpec.name} R${turnNo} ${stop}`,
              stopReason: stop,
              senderSessionId: childId,
            },
          }
          try { targetParent.followup(notice) } catch {}
        }

        // A stub final answer gets the structured digest; a plain short answer to a
        // short question stays untouched.
        const buildBridgeFallbackText = () => {
          if (!closing.needsBridgeFallback) return ''
          try {
            const bridge = buildContextBridge(childSession, priorSeqBeforeTurn, 3000)
            return bridge?.hasContent ? formatBridgeDigest(bridge.bridge) : ''
          } catch {
            return ''
          }
        }

        if (settlementPolicy.mode === 'legacy') emitSettlementNotice()

        // Outbox-style: yield first so settlement never waits on git I/O, and use async
        // git calls so the host stays responsive.
        void (async () => {
          await new Promise(resolveImmediate => setImmediate(resolveImmediate))
          if (deletedSessionIds.has(childId)) {
            if (settlementPolicy.mode === 'enhanced' && state.batchId) {
              releaseBatchExpectation(state.batchId)
            }
            return
          }
          const checkpointJob = (async () => {
            try {
              const postCheckpoint = await captureGitCheckpointAsync(cwd, childId, turnNo, 'post')
              const checkpointDiff = (preCheckpoint && postCheckpoint)
                ? await summarizeGitCheckpointDiffAsync(cwd, preCheckpoint.treeSha, postCheckpoint.treeSha, {
                  untrackedExcluded: preCheckpoint.includesUntracked === false
                    || postCheckpoint.includesUntracked === false,
                  preCheckpoint,
                  postCheckpoint,
                })
                : null
              if (deletedSessionIds.has(childId)) return null
              const latestLedger = lookupContinuationEntry(childId)
              const existingCheckpoints = Array.isArray(latestLedger?.checkpoints) ? latestLedger.checkpoints : []
              const checkpointHistory = [
                ...existingCheckpoints.filter(c => !(c.turn === turnNo && c.stage === 'post')),
                ...(preCheckpoint && !existingCheckpoints.some(c => c.turn === turnNo && c.stage === 'pre')
                  ? [preCheckpoint]
                  : []),
                ...(postCheckpoint ? [postCheckpoint] : []),
              ].slice(-24)
              const existingDiffs = (latestLedger?.checkpointDiffs && typeof latestLedger.checkpointDiffs === 'object')
                ? latestLedger.checkpointDiffs
                : {}
              const nextDiffs = checkpointDiff
                ? Object.fromEntries(
                  Object.entries({ ...existingDiffs, [String(turnNo)]: { turn: turnNo, ...checkpointDiff } })
                    .sort(([a], [b]) => Number(a) - Number(b))
                    .slice(-12),
                )
                : existingDiffs
              recordContinuationEntry(childId, {
                checkpoints: checkpointHistory,
                checkpointDiffs: nextDiffs,
                checkpointPending: false,
                ...(checkpointDiff ? { lastCheckpointDiff: { turn: turnNo, ...checkpointDiff } } : {}),
              })
              return checkpointDiff
            } catch (effectErr) {
              ctx.logger?.warn?.(`acp-hub: post-turn checkpoint for ${childId} failed: ${String(effectErr?.message ?? effectErr)}`)
              const diag = lastCheckpointDiagnostic(childId) || lastCheckpointDiagnostic()
              recordContinuationEntry(childId, {
                checkpointPending: false,
                ...(diag ? { checkpointDiagnostic: diag } : {}),
              })
              return null
            }
          })()

          let diffForNotice = null
          let checkpointPending = false
          if (settlementPolicy.mode === 'enhanced') {
            const waited = await withDeadline(checkpointJob, settlementPolicy.checkpointWaitMs)
            diffForNotice = waited.timedOut ? null : (waited.value || null)
            checkpointPending = waited.timedOut
          } else {
            void checkpointJob.catch(() => {})
          }
          if (settlementPolicy.mode === 'enhanced') {
            emitSettlementNotice({
              diff: diffForNotice,
              checkpointPending,
              bridgeFallbackText: buildBridgeFallbackText(),
            })
          }
          void notifierService.notifyEvent({
            kind: 'done',
            childId,
            title: autoTitle || activeSpec.name,
            agentId: activeAgentKey,
            turn: turnNo,
            durationMs: Date.now() - startedAt,
            diffStat: diffForNotice?.stat || '',
          }).catch(() => {})
        })()
      } catch (error) {
        state.finished = true
        await updateChain.catch(() => {})
        const stop = state.cancelled ? 'aborted' : 'error'
        coordinator.flushAllIncomplete(
          state.cancelled ? 'ACP run cancelled' : 'ACP stream failed before this tool reported completion',
        )
        flushDeferredChunks()
        stream.append('text', state.cancelled
          ? `\n[已中断] ACP 子任务已停止。`
          : `ACP error: ${String(error?.message ?? error)}`)
        const { usage: finalUsage, route: finalRoute } = await resolveTurnTokenUsage(
          family,
          remoteSessionId,
          consumedSqliteRowIds,
          undefined,
          state.contextUsage,
          { priorSqliteRowsConsumed: stream.zcodeRowsConsumed },
        )
        stream.finishAll(finalUsage, finalRoute, { interrupted: stop === 'aborted' })
        childSession.append('step/end', { turn: turnNo, step: stream.step })
        flushPendingContextWindow()
        childSession.append('turn/end', { turn: turnNo, reason: buildTurnEndReason(stop, error) })
        // A failed/aborted turn may have left the child in an unknown state: hibernate it
        keepWarm = false
        await hibernateWarmSession(childId, state.cancelled ? 'turn-cancelled' : 'turn-error')
        const errMsgSummary = state.cancelled ? '' : clipText(String(error?.message ?? error), 240)
        recordContinuationEntry(childId, {
          unseenError: stop !== 'aborted',
          lastStopReason: stop,
          lastTurnAt: Date.now(),
          ...(errMsgSummary ? { lastErrorMessage: errMsgSummary } : {}),
        })
        if (!state.cancelled && !deletedSessionIds.has(childId)) {
          const errMsgText = String(error?.message ?? error)
          const quotaHit = classifyQuotaExhaustedError(errMsgText)
          const qPolicy = readHubOpsSettings().quotaPolicy
          const attemptNo = Number(options.quotaRetryCount || 0)
          let quotaHandled = false
          if (quotaHit.isQuotaError && qPolicy.mode !== 'fail' && attemptNo < qPolicy.maxRetries) {
            if (qPolicy.mode === 'fallback-agent' && qPolicy.fallbackAgentId && qPolicy.fallbackAgentId !== activeAgentKey && options.agentsMap) {
              const fbSpec = options.agentsMap.get(qPolicy.fallbackAgentId)
              if (fbSpec && fbSpec.enabled !== false) {
                quotaHandled = true
                const nextSpec = qPolicy.fallbackModel ? { ...fbSpec, model: qPolicy.fallbackModel } : fbSpec
                void notifierService.notifyEvent({
                  kind: 'quota',
                  childId,
                  title: autoTitle || activeSpec.name,
                  agentId: activeAgentKey,
                  turn: turnNo,
                  detail: `触发限额 (${quotaHit.matchedPattern})，已自动切至 ${nextSpec.name} 续跑`,
                }).catch(() => {})
                const retryAt = Date.now() + 400
                const preserveFirstTurnBridge = turnNo === 1
                const fallbackTimer = setTimeout(() => {
                  pendingQuotaRetryTimers.delete(childId)
                  if (!deletedSessionIds.has(childId) && lookupContinuationEntry(childId)) {
                    recordContinuationEntry(childId, { quotaRetryAt: 0, quotaRetryPid: 0 })
                  }
                  if (deletedSessionIds.has(childId) || activeRuns.has(childId)) return
                  recordContinuationEntry(childId, {
                    pendingSwitch: {
                      agentId: nextSpec.id,
                      model: nextSpec.model || '',
                      reasoning: nextSpec.reasoning || '',
                    },
                  })
                  void runAcp(parentAgentOrNull, ctx, nextSpec, rawTask, nextSpec.id, toolName, {
                    ...options,
                    resumeChildId: childId,
                    isolation: 'none',
                    quotaRetryCount: attemptNo + 1,
                    initialBridge: preserveFirstTurnBridge ? options.initialBridge : undefined,
                    initialBridgePrefix: preserveFirstTurnBridge ? options.initialBridgePrefix : undefined,
                  }).catch((fbErr) => {
                    ctx.logger?.warn?.(`acp-hub: quota fallback run for ${childId} failed: ${String(fbErr?.message ?? fbErr)}`)
                  })
                }, 400)
                fallbackTimer.unref?.()
                registerPendingQuotaRetry(childId, {
                  timer: fallbackTimer,
                  retryAt,
                  mode: 'fallback-agent',
                  targetLabel: nextSpec.name,
                  attempt: attemptNo + 1,
                  maxRetries: qPolicy.maxRetries,
                  pattern: quotaHit.matchedPattern,
                  errorText: errMsgSummary,
                })
              }
            } else if (qPolicy.mode === 'wait-retry') {
              const maxWaitMs = qPolicy.maxWaitMinutes * 60 * 1000
              const rawWait = quotaHit.retryAfterMs && quotaHit.retryAfterMs > 0 ? quotaHit.retryAfterMs : 60_000
              if (rawWait <= maxWaitMs) {
                quotaHandled = true
                const waitMs = Math.max(5000, Math.min(maxWaitMs, rawWait))
                const waitSec = Math.ceil(waitMs / 1000)
                const retryAt = Date.now() + waitMs
                const preserveFirstTurnBridge = turnNo === 1
                void notifierService.notifyEvent({
                  kind: 'quota',
                  childId,
                  title: autoTitle || activeSpec.name,
                  agentId: activeAgentKey,
                  turn: turnNo,
                  detail: `触发限额 (${quotaHit.matchedPattern})，将在 ${waitSec}s 后自动重试（第 ${attemptNo + 1}/${qPolicy.maxRetries} 次）`,
                }).catch(() => {})
                const retryTimer = setTimeout(() => {
                  pendingQuotaRetryTimers.delete(childId)
                  if (!deletedSessionIds.has(childId) && lookupContinuationEntry(childId)) {
                    recordContinuationEntry(childId, { quotaRetryAt: 0, quotaRetryPid: 0 })
                  }
                  if (deletedSessionIds.has(childId) || activeRuns.has(childId)) return
                  void runAcp(parentAgentOrNull, ctx, activeSpec, rawTask, activeAgentKey, toolName, {
                    ...options,
                    resumeChildId: childId,
                    isolation: 'none',
                    quotaRetryCount: attemptNo + 1,
                    initialBridge: preserveFirstTurnBridge ? options.initialBridge : undefined,
                    initialBridgePrefix: preserveFirstTurnBridge ? options.initialBridgePrefix : undefined,
                  }).catch((reErr) => {
                    ctx.logger?.warn?.(`acp-hub: quota retry run for ${childId} failed: ${String(reErr?.message ?? reErr)}`)
                  })
                }, waitMs)
                retryTimer.unref?.()
                registerPendingQuotaRetry(childId, {
                  timer: retryTimer,
                  retryAt,
                  mode: 'wait-retry',
                  targetLabel: activeSpec.name,
                  attempt: attemptNo + 1,
                  maxRetries: qPolicy.maxRetries,
                  pattern: quotaHit.matchedPattern,
                  errorText: errMsgSummary,
                })
              }
            }
          }
          if (!quotaHandled) {
            void notifierService.notifyEvent({
              kind: 'error',
              childId,
              title: autoTitle || activeSpec.name,
              agentId: activeAgentKey,
              turn: turnNo,
              durationMs: Date.now() - startedAt,
              detail: errMsgText,
            }).catch(() => {})
          }
        }
        publishMirrorStatus(ctx, mirrorAgent, 'idle')
        const targetParent = notifyParent ? resolveParentAgent() : null
        // A failed or cancelled member still has to settle its batch slot, otherwise the
        // siblings wait out the whole window and an all-failed batch never flushes.
        let queuedInBatch = false
        if (getSettlementPolicy().mode === 'enhanced' && state.batchId) {
          if (!targetParent || deletedSessionIds.has(childId)) {
            releaseBatchExpectation(state.batchId)
            queuedInBatch = true
          } else {
            queuedInBatch = enqueueBatchEntry(state.batchId, {
              label: activeSpec.name,
              agentKey: activeAgentKey,
              childId,
              turn: turnNo,
              stop,
              closingText: state.cancelled
                ? ''
                : `failed: ${String(error?.message ?? error)}`,
              diffStat: '',
              spillPath: '',
              checkpointPending: false,
            }, targetParent)
          }
        }
        if (targetParent && !queuedInBatch) {
          try {
            targetParent.followup({
              id: makeId('acp-notice'),
              role: 'user',
              content: text(state.cancelled
                ? `Background ACP subagent ${activeSpec.name} (${activeAgentKey}, childId=${childId}, round=${turnNo}) was cancelled.`
                : `Background ACP subagent ${activeSpec.name} (${activeAgentKey}, childId=${childId}, round=${turnNo}) failed: ${String(error?.message ?? error)}`),
              source: {
                kind: 'subagent-settled',
                form: 'notice',
                summary: `${activeSpec.name} R${turnNo} ${stop}`,
                stopReason: stop,
                senderSessionId: childId,
              },
            })
          } catch {}
        }
      } finally {
        clearForceKillTimer()
        startingRuns.delete(targetChildId)
        untrackRunCwd(childId)
        // Any permission approvals still waiting on this turn can never be answered now:
        // cancel all of them so `pendingPermissions` and their 5-minute timers never leak.
        cancelAllPendingPermissions(childId)
        if (warmEntry && !warmEntry.disposed) {
          warmEntry.activeTurnContext = null
        }
        if (activeRuns.get(childId)?.generation === runGeneration) {
          activeRuns.delete(childId)
          if (!deletedSessionIds.has(childId) && lookupContinuationEntry(childId)) {
            recordContinuationEntry(childId, { activePid: 0, activeSince: 0 })
          }
        }
        emitHubEvent('session', { childId, phase: 'settled' })
        await persistence?.close?.()
        if (!keepWarm) {
          await hibernateWarmSession(childId, 'run-finally')
        }
      }
    })()

    return {
      name: toolName,
      childId,
      parentSessionId,
      agentId: activeAgentKey,
      model: resolvedAppliedModel,
      reasoning: resolvedAppliedReasoning,
      startedAt,
      resumed,
      round: turnNo,
      switchedEngine: routePlan.isCrossEngine,
    }
  } catch (error) {
    state.finished = true
    clearForceKillTimer()
    startingRuns.delete(targetChildId)
    cancelAllPendingPermissions(childId)
    if (warmEntry) {
      warmEntry.disposed = true
      warmEntry.activeTurnContext = null
      clearWarmSessionIdleTimer(warmEntry)
      if (warmSessions.get(childId) === warmEntry) {
        warmSessions.delete(childId)
      }
      try { warmEntry.connection?.close?.() } catch {}
    }
    if (activeRuns.get(childId)?.generation === runGeneration) {
      activeRuns.delete(childId)
      if (!deletedSessionIds.has(childId) && lookupContinuationEntry(childId)) {
        recordContinuationEntry(childId, { activePid: 0, activeSince: 0 })
      }
    }
    untrackRunCwd(childId)
    // A run that failed BEFORE the prompt was dispatched never let the agent touch the worktree,
    // so clean it up now and do NOT record a dead worktree path in the ledger.
    // Once the prompt was dispatched the worktree may hold completed work — keep it and record
    // it in the ledger so it stays reclaimable via delete / purge / prune.
    let worktreeRemoved = false
    if (createdFreshWorktree && worktreeInfo && !state.promptDispatched) {
      try { worktreeRemoved = Boolean(removeChildWorktree(worktreeInfo)) } catch {}
    }
    recordContinuationEntry(childId, {
      lastStopReason: state.cancelled ? 'cancelled' : 'error',
      unseenError: !state.cancelled,
      lastTurnAt: Date.now(),
      ...(worktreeInfo && !worktreeRemoved
        ? { worktree: worktreeInfo }
        : (worktreeRemoved ? { worktree: null, cwd: baseCwd } : {})),
    })
    emitHubEvent('session', { childId, phase: 'startup-error' })
    coordinator.flushAllIncomplete('ACP failed to start')
    stream.append('text', `ACP startup error: ${String(error?.message ?? error)}`)
    stream.finishAll()
    // Only close a turn this run actually opened. Appending `step/end`/`turn/end` without a
    // matching `turn/start` leaves a log that fails projection on reopen
    // ("Cannot read properties of undefined (reading 'code')").
    const startedTurn = (() => {
      try {
        const events = typeof childSession.snapshotEvents === 'function' ? childSession.snapshotEvents() : []
        return events.some(ev => ev?.type === 'turn/start' && Number(ev?.data?.turn) === turnNo)
      } catch {
        return false
      }
    })()
    if (startedTurn) {
      childSession.append('step/end', { turn: turnNo, step: stream.step })
      childSession.append('turn/end', { turn: turnNo, reason: buildTurnEndReason('error', error) })
    } else {
      // Nothing ran: leave a well-formed, terminated empty turn so the stored log stays projectable.
      childSession.append('turn/start', { turn: turnNo })
      childSession.append('turn/end', { turn: turnNo, reason: buildTurnEndReason('error', error) })
    }
    publishMirrorStatus(ctx, mirrorAgent, 'idle')
    terminateChildProcess(child, { immediate: true })
    await persistence?.close?.()
    throw error
  }
}

/* -------------------------------------------------------------------------- */
/* ACP Catalog, Model<->Reasoning Linkage & Permission Mode Probe             */
/* -------------------------------------------------------------------------- */

const modelCatalogCache = new Map()
const inflightCatalogProbes = new Map()

function withTimeout(promise, ms, onTimeout) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.()
        reject(new Error(`timed out after ${ms}ms`))
      }, ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

function findModelConfigOption(options) {
  return options.find(opt =>
    opt && (opt.id === 'model' || (opt.category === 'model' && !REASONING_CONFIG_IDS.has(opt.id))),
  )
}

function findReasoningConfigOption(options) {
  return options.find(opt =>
    opt && (opt.category === 'thought_level' || REASONING_CONFIG_IDS.has(opt.id)),
  )
}

function findModeConfigOption(options) {
  return options.find(opt =>
    opt && (opt.category === 'mode' || opt.category === '_permission' || MODE_CONFIG_IDS.has(opt.id)),
  )
}

/**
 * Build the `dsh-acp` model & reasoning catalog directly from the host DSH `ctx.get('llm')`
 * registry (matching `@deepseek-ai/dsh-acp`'s exact `JSON.stringify([provider, model])` wire
 * encoding). Instant (<5ms), always reflects live DSH model additions/removals, and avoids
 * spawning a probe subprocess that creates blank ghost sessions on disk.
 */
export async function buildLiveDshAcpCatalog(ctx, spec = {}, effectiveModel = '') {
  const llm = ctx?.get?.('llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return null
  }
  let providers = []
  try {
    providers = llm.listProviders() || []
  } catch {
    return null
  }
  if (!Array.isArray(providers) || providers.length === 0) return null

  const groups = await Promise.all(providers.map(async (provider) => {
    if (!provider?.id) return []
    let rawModels = []
    try {
      rawModels = await llm.listModels(provider.id)
    } catch {
      return []
    }
    if (!Array.isArray(rawModels) || rawModels.length === 0) return []
    const entries = await Promise.all(rawModels.map(async (model) => {
      if (!model?.id) return null
      const value = JSON.stringify([String(provider.id), String(model.id)])
      let effortOptions
      let defaultEffort = ''
      if (typeof llm.resolveModelInfo === 'function') {
        try {
          const info = await llm.resolveModelInfo(provider.id, model.id)
          if (info?.reasoning && Array.isArray(info.reasoning.efforts)) {
            effortOptions = info.reasoning.efforts.map(e => ({
              value: String(e.id),
              name: String(e.name ?? e.id),
            }))
            if (typeof info.reasoning.defaultEffort === 'string' && info.reasoning.defaultEffort) {
              defaultEffort = info.reasoning.defaultEffort
            }
          } else if (info && info.reasoning === undefined) {
            effortOptions = []
          }
        } catch {}
      }
      return {
        value,
        name: String(model.name ?? model.id),
        group: String(provider.id),
        groupName: String(provider.name ?? provider.id),
        ...(typeof model.description === 'string' && model.description ? { description: model.description } : {}),
        ...(effortOptions !== undefined ? { effortOptions } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      }
    }))
    return entries.filter(Boolean)
  }))

  const models = groups.flat()
  if (models.length === 0) return null

  let initialCurrentModel = ''
  try {
    const sel = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
    if (sel?.provider && sel?.model) {
      initialCurrentModel = JSON.stringify([String(sel.provider), String(sel.model)])
    }
  } catch {}
  if (!initialCurrentModel || !models.some(m => m.value === initialCurrentModel)) {
    const specModel = String(spec?.model ?? '').trim()
    initialCurrentModel = (specModel && models.some(m => m.value === specModel))
      ? specModel
      : (models[0]?.value || '')
  }

  const wanted = String(effectiveModel || '').trim()
  const probedModel = (wanted && models.some(m => m.value === wanted)) ? wanted : initialCurrentModel
  const activeMeta = models.find(m => m.value === probedModel)
  const reasoning = Array.isArray(activeMeta?.effortOptions) ? activeMeta.effortOptions : []
  const reasoningCurrent = activeMeta?.defaultEffort || reasoning[0]?.value || ''

  return {
    models,
    modelConfigId: 'model',
    current: initialCurrentModel,
    probedModel,
    reasoning,
    reasoningCurrent,
    reasoningConfigId: 'reasoning_effort',
    permissionModes: null,
    agentInfo: { name: 'dsh-acp', title: 'DSH-ACP (Host LLM)' },
    capabilities: {
      sessionResume: false,
      loadSession: true,
      promptImage: true,
      mcpHttp: false,
      mcpSse: false,
    },
    slashCommands: [],
    source: 'host-llm',
  }
}

export async function probeAcpCatalog(ctx, spec, { forceRefresh = false, targetModel = '' } = {}) {
  const family = inferClientFamily(spec.id, spec)
  const effectiveModel = String(targetModel || spec.model || '').trim()

  // Fast-path for `dsh-acp`: read the live host `ctx.get('llm')` registry directly so
  // models added/removed in DSH appear immediately without spawning a subprocess.
  if (family === 'dsh-acp') {
    try { syncDesktopModelsToAcpProfile(null, { reason: 'catalog-probe' }) } catch {}
    const liveCatalog = await buildLiveDshAcpCatalog(ctx, spec, effectiveModel)
    if (liveCatalog) return liveCatalog
  }

  const resolvedCommand = resolveExecutable(spec.command)
  if (!resolvedCommand) {
    throw new Error(`找不到可执行文件: ${spec.command}`)
  }
  const baseKey = `${resolvedCommand}\u0000${spec.args.join('\u0000')}\u0000${JSON.stringify(spec.env ?? {})}`
  const cached = modelCatalogCache.get(baseKey)

  if (!forceRefresh && cached !== undefined && Date.now() - cached.at < 90_000) {
    const baseVal = cached.value
    if (!effectiveModel || effectiveModel === baseVal.probedModel) {
      return baseVal
    }
    const modelHit = baseVal.models.find(m => m.value === effectiveModel)
    if (Array.isArray(modelHit?.effortOptions)) {
      return {
        ...baseVal,
        probedModel: effectiveModel,
        reasoning: modelHit.effortOptions,
        reasoningCurrent: modelHit.defaultEffort || modelHit.effortOptions[0]?.value || '',
      }
    }
    if (cached.byModel?.has(effectiveModel)) {
      const sub = cached.byModel.get(effectiveModel)
      return {
        ...baseVal,
        probedModel: effectiveModel,
        reasoning: sub.reasoning,
        reasoningCurrent: sub.reasoningCurrent,
      }
    }
  }

  const probeKey = `${baseKey}\u0000${effectiveModel}`
  if (!forceRefresh && inflightCatalogProbes.has(probeKey)) {
    return await inflightCatalogProbes.get(probeKey)
  }

  const runProbe = async () => {
    const slashCommands = []
    const probeCwd = spec.cwd ?? resolveDefaultWorkspaceCwd(ctx)
    const family = inferClientFamily(spec.id, spec)
    let probedSessionId = ''
    const child = ctx.subprocess.spawn({
      argv: buildSpawnArgv(resolvedCommand, spec.args),
      cwd: probeCwd,
      env: buildRichEnv(spec.env, family),
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' },
      graceMs: 1000,
    })
    let connection = null
    try {
      if (!child.stdin || !child.stdout) throw new Error('ACP catalog process did not expose stdio')

      const app = createAcpClientApp({ name: 'dsh-acp-hub-catalog' })
        .onNotification(methods.client.session.update, ({ params }) => {
          const update = params?.update
          if (update?.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
            for (const cmd of update.availableCommands) {
              if (cmd && typeof cmd.name === 'string' && !slashCommands.some(c => c.name === cmd.name)) {
                slashCommands.push({
                  name: cmd.name,
                  description: typeof cmd.description === 'string' ? cmd.description.slice(0, 120) : '',
                })
              }
            }
          }
          return Promise.resolve()
        })

      connection = app.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)))
      const agent = connection.agent
      const initResp = await withTimeout(
        agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }),
        12_000,
        () => terminateChildProcess(child, { immediate: true }),
      )
      const session = await withTimeout(
        agent.request(methods.agent.session.new, { cwd: probeCwd, mcpServers: [] }),
        15_000,
        () => terminateChildProcess(child, { immediate: true }),
      )
      probedSessionId = typeof session?.sessionId === 'string' ? session.sessionId.trim() : ''
      await new Promise(r => setTimeout(r, 100))

      let options = Array.isArray(session.configOptions) ? session.configOptions : []
      const modelOption = findModelConfigOption(options)
      const modeOption = findModeConfigOption(options)
      let reasoningOption = findReasoningConfigOption(options)

    // Map per-model effortOptions from session.models.availableModels._meta if present (keep raw identifier, no translation)
    const availMetaByModel = new Map()
    for (const m of session.models?.availableModels ?? []) {
      const mid = String(m?.modelId ?? '')
      if (!mid) continue
      const eff = Array.isArray(m?._meta?.effortOptions)
        ? m._meta.effortOptions.map(e => ({ value: String(e.value), name: String(e.value) }))
        : undefined
      const dflt = typeof m?._meta?.defaultEffort === 'string' ? m._meta.defaultEffort : undefined
      const supportsReasoning = m?.supportsReasoningEffort !== false && m?._meta?.supportsReasoning !== false
      availMetaByModel.set(mid, { effortOptions: eff, defaultEffort: dflt, supportsReasoning })
    }

    const rawModels = Array.isArray(modelOption?.options)
      ? flattenModelConfigOptions(modelOption.options)
      : (Array.isArray(session.models?.availableModels)
        ? session.models.availableModels.map(model => ({
          value: String(model.modelId),
          name: String(model.name ?? model.label ?? model.modelId),
        }))
        : [])

    const models = rawModels.map((item) => {
      const meta = availMetaByModel.get(item.value)
      return {
        ...item,
        ...(meta?.effortOptions ? { effortOptions: meta.effortOptions } : {}),
        ...(meta?.defaultEffort ? { defaultEffort: meta.defaultEffort } : {}),
        ...(meta && !meta.supportsReasoning ? { effortOptions: [] } : {}),
      }
    })

    const initialCurrentModel = String(modelOption?.currentValue ?? session.models?.currentModelId ?? '')
    let probedModel = initialCurrentModel

    // If caller asked for a specific model (or spec has a pinned model) and we need live reasoning options:
    if (effectiveModel && effectiveModel !== initialCurrentModel && models.some(m => m.value === effectiveModel)) {
      const preMeta = models.find(m => m.value === effectiveModel)
      if (Array.isArray(preMeta?.effortOptions)) {
        probedModel = effectiveModel
      } else if (modelOption) {
        try {
          const switched = await withTimeout(
            agent.request(methods.agent.session.setConfigOption, {
              sessionId: session.sessionId,
              configId: modelOption.id || 'model',
              value: effectiveModel,
            }),
            8_000,
          )
          if (Array.isArray(switched?.configOptions)) {
            options = switched.configOptions
            reasoningOption = findReasoningConfigOption(options)
            probedModel = effectiveModel
          }
        } catch {}
      }
    }

    const activeModelMeta = models.find(m => m.value === probedModel)
    const reasoning = Array.isArray(activeModelMeta?.effortOptions)
      ? activeModelMeta.effortOptions
      : (Array.isArray(reasoningOption?.options)
        ? reasoningOption.options.map(option => ({ value: String(option.value), name: String(option.value) }))
        : [])
    const reasoningCurrent = activeModelMeta?.defaultEffort
      || String(reasoningOption?.currentValue ?? '')

    let permissionModes = null
    if (modeOption && Array.isArray(modeOption.options) && modeOption.options.length > 0) {
      permissionModes = {
        source: 'configOption',
        configId: String(modeOption.id || 'mode'),
        name: String(modeOption.name || '权限模式'),
        current: String(modeOption.currentValue ?? ''),
        options: modeOption.options.map(opt => ({
          value: String(opt.value),
          name: String(opt.name ?? opt.value),
          description: typeof opt.description === 'string' ? opt.description : '',
        })),
      }
    } else if (Array.isArray(session.modes?.availableModes) && session.modes.availableModes.length > 0) {
      permissionModes = {
        source: 'setMode',
        configId: 'mode',
        name: '会话权限模式',
        current: String(session.modes.currentModeId ?? ''),
        options: session.modes.availableModes.map(m => ({
          value: String(m.id),
          name: String(m.name ?? m.id),
          description: typeof m.description === 'string' ? m.description : '',
        })),
      }
    }

    const caps = initResp?.agentCapabilities ?? {}
    const value = {
      models,
      modelConfigId: String(modelOption?.id || 'model'),
      current: initialCurrentModel,
      probedModel,
      reasoning,
      reasoningCurrent,
      reasoningConfigId: String(reasoningOption?.id || 'reasoning_effort'),
      permissionModes,
      agentInfo: initResp?.agentInfo ?? null,
      capabilities: {
        sessionResume: Boolean(caps?.sessionCapabilities?.resume != null),
        loadSession: Boolean(caps?.loadSession === true),
        promptImage: Boolean(caps?.promptCapabilities?.image === true),
        mcpHttp: Boolean(caps?.mcpCapabilities?.http === true || family === 'zcode'),
        mcpSse: Boolean(caps?.mcpCapabilities?.sse === true || family === 'zcode'),
      },
      slashCommands,
    }

    const byModel = forceRefresh ? new Map() : (cached?.byModel ?? new Map())
    if (probedModel) {
      byModel.set(probedModel, { reasoning, reasoningCurrent })
    }
    modelCatalogCache.set(baseKey, { at: Date.now(), value, byModel })

    try {
      await withTimeout(agent.request(methods.agent.session.close, { sessionId: session.sessionId }), 1200)
    } catch {}
    return value
  } finally {
    try { connection?.close?.() } catch {}
    terminateChildProcess(child, { immediate: true })
    // `dsh-acp` persists an empty 4-event session dir on every `session/new` probe.
    // Remove that blank probe dir so refreshing model lists never fills the sidebar with "新会话".
    if (family === 'dsh-acp' && probedSessionId && /^[0-9a-f-]{16,64}$/i.test(probedSessionId)) {
      setTimeout(() => {
        try {
          const sessionsRoot = resolve(dshHomeRoot(), 'sessions')
          if (!existsSync(sessionsRoot)) return
          for (const group of readdirSync(sessionsRoot)) {
            const groupRoot = resolve(sessionsRoot, group)
            const dir = resolve(groupRoot, probedSessionId)
            if (!dir.startsWith(`${groupRoot}${sep}`) || basename(dir) !== probedSessionId) continue
            const logFile = join(dir, 'session.v4.jsonl.zstd')
            if (!existsSync(logFile)) continue
            const lines = decodeZstdMultiFrame(readFileSync(logFile)).split('\n').filter(Boolean)
            if (lines.length <= 6 && !lines.slice(1).some(l => /"(?:user|assistant)\/message"/.test(l))) {
              rmSync(dir, { recursive: true, force: true })
            }
          }
        } catch {}
      }, 400).unref?.()
    }
  }
  }

  const inflightPromise = runProbe().finally(() => {
    if (inflightCatalogProbes.get(probeKey) === inflightPromise) {
      inflightCatalogProbes.delete(probeKey)
    }
  })
  inflightCatalogProbes.set(probeKey, inflightPromise)
  return await inflightPromise
}

/* -------------------------------------------------------------------------- */
/* Tool & Command Registration (Dynamic Live Reconciliation)                  */
/* -------------------------------------------------------------------------- */

const ACTIVATION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'name'],
  properties: {
    kind: { type: 'string', const: 'activation' },
    name: { type: 'string' },
    agent: { type: 'string' },
    label: { type: 'string' },
    model: { type: 'string' },
    childId: { type: 'string' },
    parentSessionId: { type: 'string' },
    startedAt: { type: 'number' },
    resumed: { type: 'boolean' },
    round: { type: 'number' },
  },
}

function makeActivationOutput(defaultAgentId, defaultLabel, defaultModel) {
  return {
    schema: ACTIVATION_OUTPUT_SCHEMA,
    render: (_args, value) => text(
      `delegated to ${value.label ?? defaultLabel ?? value.name}${value.round > 1 ? ` (R${value.round})` : ''} [childId=${value.childId ?? ''}]`,
    ),
    presentationMeta: (_args, value) => ({
      kind: 'activation',
      name: value.name,
      agent: value.agent ?? defaultAgentId,
      label: value.label ?? defaultLabel ?? value.name,
      model: value.model ?? defaultModel ?? '',
      ...(value.childId === undefined ? {} : { childId: value.childId }),
      ...(value.parentSessionId === undefined ? {} : { parentSessionId: value.parentSessionId }),
      ...(value.startedAt === undefined ? {} : { startedAt: value.startedAt }),
      ...(value.resumed === undefined ? {} : { resumed: value.resumed }),
      ...(value.round === undefined ? {} : { round: value.round }),
    }),
  }
}

function registerDirectAgentTool(ctx, key, getSpec, agentsMap = null) {
  const initial = getSpec()
  return ctx.tools.register({
    name: key,
    description: `Delegate a self-contained task to ${initial.name} via ACP. Do NOT pass resumeChildId by default — decide per task: pass resumeChildId ONLY when directly building on a prior ${initial.name} subagent run (if allowResume is enabled); omit resumeChildId for independent tasks or unbiased review. End your turn after calling.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Complete task instructions (or follow-up message when resumeChildId is set).' },
        resumeChildId: { type: 'string', description: 'Optional childId from an earlier run of this ACP agent when continuing the same work thread (forbidden if allowResume=false).' },
        cwd: { type: 'string', description: 'Optional absolute working directory.' },
        isolation: {
          type: 'string',
          enum: ['none', 'worktree'],
          description: "Optional. 'worktree' checks out a detached Git worktree under $DSH_HOME/acp-worktrees/ for this child.",
        },
      },
    },
    output: makeActivationOutput(key, initial.name, initial.model),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const spec = getSpec()
      if (!spec || spec.enabled === false) throw new Error(`ACP agent "${key}" is currently disabled`)
      const parent = exec.agent
      if (!parent) throw new Error(`${key} requires a calling agent`)
      const task = typeof args?.prompt === 'string' ? args.prompt : ''
      if (!task.trim()) throw new Error('prompt must not be empty')
      const cwd = typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
      const resumeChildId = typeof args?.resumeChildId === 'string' && args.resumeChildId.trim()
        ? args.resumeChildId.trim()
        : undefined
      const started = await runAcp(parent, ctx, spec, task, key, key, {
        cwd,
        resumeChildId,
        agentsMap,
        isolation: args?.isolation === 'worktree' ? 'worktree' : 'none',
      })
      const resolvedAgent = started.agentId || key
      const resolvedSpec = (agentsMap && agentsMap.get(resolvedAgent)) || spec
      return {
        kind: 'activation',
        name: started.name,
        agent: resolvedAgent,
        label: resolvedSpec.name,
        model: started.model || resolvedSpec.model || '',
        childId: started.childId,
        parentSessionId: started.parentSessionId,
        startedAt: started.startedAt,
        resumed: started.resumed,
        round: started.round,
      }
    },
  })
}

function registerDirectAgentCommand(ctx, key, getSpec, agentsMap = null) {
  if (typeof ctx.commands?.register !== 'function') return () => {}
  const initial = getSpec()
  return ctx.commands.register({
    name: key,
    description: `直接通过 ACP 启动 ${initial.name} 子会话（支持 --resume <childId> 同会话续派）`,
    input: { hint: '[--resume <childId>] <任务内容>' },
    handler: async ({ agent, rawInput }) => {
      const spec = getSpec()
      if (!spec || spec.enabled === false) {
        return { kind: 'error', text: `${key} 当前已停用，请先在「ACP 委派」面板启用。` }
      }
      let rest = typeof rawInput === 'string' ? rawInput.trim() : ''
      let resumeChildId
      const resumeMatch = /^--resume\s+(\S+)\s+([\s\S]+)$/.exec(rest)
      if (resumeMatch) {
        resumeChildId = resumeMatch[1]
        rest = resumeMatch[2].trim()
      }
      if (!rest) {
        return { kind: 'error', text: `用法：/${key} [--resume <childId>] <完整任务>` }
      }
      try {
        const started = await runAcp(agent, ctx, spec, rest, key, key, { resumeChildId, agentsMap })
        const resolvedSpec = (agentsMap && agentsMap.get(started.agentId || key)) || spec
        return {
          kind: 'success',
          text: `已启动 ${resolvedSpec.name}${started.round > 1 ? ` 第 ${started.round} 轮（同会话续接）` : ''}（${started.childId}）。完成后自动通知本会话。`,
        }
      } catch (error) {
        return { kind: 'error', text: `${spec.name} 启动失败：${String(error?.message ?? error)}` }
      }
    },
  })
}

/* -------------------------------------------------------------------------- */
/* Plugin Entry (`apply`)                                                     */
/* -------------------------------------------------------------------------- */

function buildDefaultSeedAgents() {
  const seeds = {}
  for (const id of ['antigravity', 'dsh-acp']) {
    const tpl = PRESET_TEMPLATES.find(p => p.id === id)
    if (!tpl) continue
    let resolved = null
    for (const cand of tpl.candidates) {
      const hit = resolveExecutable(cand)
      if (hit) {
        resolved = hit
        break
      }
    }
    if (!resolved) continue
    seeds[id] = {
      name: tpl.name,
      enabled: true,
      autoLaunch: true,
      allowResume: true,
      command: id === 'antigravity' ? 'agy-auto' : resolved,
      args: tpl.args ?? [],
      env: tpl.env ?? {},
      permission: tpl.permission ?? 'allow',
      whenToUse: tpl.whenToUse ?? '',
    }
  }
  return seeds
}

/** Prefer a real DSH project directory over the process CWD (which is the profile dir). */
export function resolveDefaultWorkspaceCwd(ctx) {
  try {
    const registry = ctx?.get?.('workspaceRegistry')
    const list = typeof registry?.list === 'function' ? registry.list() : null
    const first = Array.isArray(list) ? list[0] : null
    const candidate = first?.path || first?.directory || first?.dir || ''
    if (typeof candidate === 'string' && candidate && existsSync(candidate)) return candidate
  } catch {}
  return process.cwd()
}

/**
 * Delete an ACP session completely: stop it if running, drop every approval, remove the
 * ledger row and its persisted session directory. Runs inside the DSH host process, which
 * has the filesystem permission the agent shell does not.
 */
const SAFE_ACP_SESSION_ID_RE = /^session-acp-[A-Za-z0-9_-]{1,128}$/
const SAFE_TRASH_ID_RE = /^\d{10,16}-session-acp-[A-Za-z0-9_-]{1,128}$/
const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

function acpTrashRoot() {
  return resolve(dshHomeRoot(), 'acp-trash')
}

/** Move a single file, falling back to copy+delete across volumes / while a handle is open. */
function moveFileSafe(src, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  try {
    renameSync(src, dest)
    return
  } catch (err) {
    if (!['EXDEV', 'EPERM', 'EBUSY', 'EACCES'].includes(String(err?.code || ''))) throw err
  }
  copyFileSync(src, dest)
  try { rmSync(src, { force: true }) } catch {}
}

/**
 * Move a directory, falling back to copy+delete across volumes / while a handle is open.
 *
 * The copy fallback must NEVER merge into an existing destination: on Windows `renameSync`
 * onto an existing directory fails with EPERM, and `cpSync({ force: true })` would then
 * silently merge old and new history into one dir (duplicate seqs, corrupted log). Copy into
 * a temporary sibling first and `renameSync` it into place so the destination appears
 * atomically or not at all.
 */
function moveDirSafe(src, dest) {
  mkdirSync(dirname(dest), { recursive: true })
  try {
    renameSync(src, dest)
    return
  } catch (err) {
    if (!['EXDEV', 'EPERM', 'EBUSY', 'EACCES'].includes(String(err?.code || ''))) throw err
  }
  if (existsSync(dest)) {
    throw new Error(`目标目录已存在，拒绝合并覆盖：${dest}`)
  }
  const staging = `${dest}.move-${randomUUID()}`
  try {
    cpSync(src, staging, { recursive: true, force: true, errorOnExist: true })
    try {
      renameSync(staging, dest)
    } catch (renameErr) {
      // Destination appeared concurrently -> refuse rather than merge.
      try { rmSync(staging, { recursive: true, force: true }) } catch {}
      throw renameErr
    }
  } catch (copyErr) {
    try { if (existsSync(staging)) rmSync(staging, { recursive: true, force: true }) } catch {}
    throw copyErr
  }
  rmSync(src, { recursive: true, force: true })
}

/**
 * Remove an ACP session. By default soft-deletes into `$DSH_HOME/acp-trash/<ts>-<childId>`
 * (retained 7 days, restorable via `restoreTrashedAcpSession`). Pass `{ permanent: true }`
 * to destroy immediately (used for rolling back aborted handoffs or explicit purge).
 */
export async function deleteAcpSession(ctx, rawChildId, { permanent = false } = {}) {
  const ledger = lookupContinuationEntry(rawChildId)
  const childId = ledger?.childId || String(rawChildId ?? '').trim()
  if (!childId || !SAFE_ACP_SESSION_ID_RE.test(childId)) {
    throw new Error('无效的 ACP 会话 ID')
  }
  const run = activeRuns.get(childId)
  // Mark the id dead *before* cancelling: the run's settlement path writes the ledger
  // asynchronously, and without the tombstone a quick delete re-creates the row.
  deletedSessionIds.add(childId)
  if (deletedSessionIds.size > 500) {
    const first = deletedSessionIds.values().next().value
    if (first) deletedSessionIds.delete(first)
  }
  if (run) {
    try { run.cancel('session-deleted') } catch {}
    // Give the run a bounded chance to release its session directory/ledger before
    // the files are removed, so its finalizer can't write a half-deleted session.
    const deadline = Date.now() + 5_000
    while (activeRuns.get(childId) === run && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  cancelPendingQuotaRetry(childId)
  cancelAllPendingPermissions(childId)
  await hibernateWarmSession(childId, 'session-deleted', { immediate: true })

  const sessions = readContinuationLedger()
  const savedLedger = sessions[childId] ? { ...sessions[childId] } : (ledger ? { ...ledger } : null)
  if (sessions[childId]) {
    delete sessions[childId]
    atomicWriteJson(hubSessionsPath(), { sessions })
  }

  // Locate every persisted session directory for this childId.
  const matchedDirs = []
  const sessionsRoot = resolve(dshHomeRoot(), 'sessions')
  try {
    if (existsSync(sessionsRoot)) {
      for (const group of readdirSync(sessionsRoot)) {
        const groupRoot = resolve(sessionsRoot, group)
        const dir = resolve(groupRoot, childId)
        // Defense-in-depth containment check against path traversal.
        if (!dir.startsWith(`${groupRoot}${sep}`) || basename(dir) !== childId) continue
        if (existsSync(dir)) {
          matchedDirs.push({ group, dir })
        }
      }
    }
  } catch (error) {
    ctx.logger?.warn?.(`acp-hub: scan session dirs for ${childId} failed: ${String(error?.message ?? error)}`)
  }

  const removedDirs = []
  let trashId = ''
  let trashed = false

  if (permanent || (!savedLedger && matchedDirs.length === 0)) {
    for (const { dir } of matchedDirs) {
      try {
        rmSync(dir, { recursive: true, force: true })
        removedDirs.push(dir)
      } catch (error) {
        ctx.logger?.warn?.(`acp-hub: remove session dir for ${childId} failed: ${String(error?.message ?? error)}`)
      }
    }
    if (savedLedger?.worktree?.path) {
      try { removeChildWorktree(savedLedger.worktree) } catch {}
    }
  } else {
    const now = Date.now()
    trashId = `${now}-${childId}`
    const trashRoot = acpTrashRoot()
    const entryDir = resolve(trashRoot, trashId)
    if (!entryDir.startsWith(`${trashRoot}${sep}`)) {
      throw new Error('无效的回收站路径')
    }
    mkdirSync(entryDir, { recursive: true })
    const archivedDirs = []
    for (let i = 0; i < matchedDirs.length; i += 1) {
      const { group, dir } = matchedDirs[i]
      const subdirName = `session-dir-${i}`
      const dest = join(entryDir, subdirName)
      try {
        moveDirSafe(dir, dest)
        removedDirs.push(dir)
        archivedDirs.push({ group, originalDir: dir, subdir: subdirName })
      } catch (error) {
        ctx.logger?.warn?.(`acp-hub: move session dir for ${childId} to trash failed: ${String(error?.message ?? error)}`)
      }
    }
    const meta = {
      version: 1,
      trashId,
      childId,
      deletedAt: now,
      expiresAt: now + TRASH_RETENTION_MS,
      ledger: savedLedger,
      dirs: archivedDirs,
    }
    atomicWriteJson(join(entryDir, 'meta.json'), meta)
    trashed = true
  }

  // The projection cache must follow the session's fate. A stale record keeps a deleted
  // session visible in the list, but a soft-deleted session must KEEP its record: the cache
  // never refolds from the log on its own, so restoring from `acp-trash` without it would
  // lose the cached title/statistics until the session next commits events.
  try {
    const projRoot = resolve(dshHomeRoot(), 'storages', 'session_projcache', 'sessions')
    const projFile = resolve(projRoot, `${childId}.json`)
    if (projFile.startsWith(`${projRoot}${sep}`) && basename(projFile) === `${childId}.json` && existsSync(projFile)) {
      const trashEntryDir = trashed && trashId ? resolve(acpTrashRoot(), trashId) : ''
      if (trashEntryDir && existsSync(trashEntryDir)) {
        moveFileSafe(projFile, join(trashEntryDir, 'projcache.json'))
      } else {
        rmSync(projFile, { force: true })
      }
    }
  } catch {}

  emitHubEvent('session-deleted', { childId, trashed, trashId })
  return { childId, trashed, trashId, removedLedger: Boolean(savedLedger), removedDirs }
}

/** List all restorable ACP sessions currently in `$DSH_HOME/acp-trash`. */
export function listTrashedAcpSessions() {
  const trashRoot = acpTrashRoot()
  if (!existsSync(trashRoot)) return []
  const now = Date.now()
  const items = []
  let entries = []
  try { entries = readdirSync(trashRoot) } catch { return [] }
  for (const name of entries) {
    if (!SAFE_TRASH_ID_RE.test(name)) continue
    const entryDir = resolve(trashRoot, name)
    if (!entryDir.startsWith(`${trashRoot}${sep}`)) continue
    const meta = readJsonSafe(join(entryDir, 'meta.json'), null)
    const metaChildId = String(meta?.childId || '')
    // An entry whose meta.json is missing/corrupt (crash between moving dirs and writing meta)
    // must stay VISIBLE so the user can purge it manually; hiding it would leak disk space.
    const corrupt = !meta || !SAFE_ACP_SESSION_ID_RE.test(metaChildId)
    const deletedAt = trashEntryDeletedAt(entryDir, name, meta)
    const expiresAt = Number(meta?.expiresAt) || (deletedAt > 0 ? deletedAt + TRASH_RETENTION_MS : 0)
    const ledger = meta?.ledger && typeof meta.ledger === 'object' ? meta.ledger : {}
    items.push({
      trashId: name,
      childId: corrupt ? '' : metaChildId,
      corrupt,
      agentId: String(ledger.agentId || ''),
      label: String(ledger.label || ledger.agentId || 'ACP 会话'),
      title: String(ledger.title || ledger.label || (corrupt ? '损坏的回收站条目' : metaChildId)),
      model: String(ledger.model || ''),
      turn: Number(ledger.turn) || 0,
      standalone: Boolean(ledger.standalone),
      hasWorktree: Boolean(ledger.worktree?.path),
      deletedAt,
      expiresAt,
      daysLeft: Math.max(0, Math.ceil((expiresAt - now) / (24 * 60 * 60 * 1000))),
      dirCount: Array.isArray(meta?.dirs) ? meta.dirs.length : 0,
    })
  }
  return items.sort((a, b) => b.deletedAt - a.deletedAt)
}

/** Restore a soft-deleted ACP session from `$DSH_HOME/acp-trash` back into active sessions + ledger. */
export async function restoreTrashedAcpSession(ctx, rawTrashId) {
  const trashId = String(rawTrashId ?? '').trim()
  if (!SAFE_TRASH_ID_RE.test(trashId)) {
    throw new Error('无效的回收站条目 ID')
  }
  const trashRoot = acpTrashRoot()
  const entryDir = resolve(trashRoot, trashId)
  if (!entryDir.startsWith(`${trashRoot}${sep}`) || !existsSync(entryDir)) {
    throw new Error(`未找到回收站条目 "${trashId}"`)
  }
  const meta = readJsonSafe(join(entryDir, 'meta.json'), null)
  if (!meta || !SAFE_ACP_SESSION_ID_RE.test(String(meta.childId || ''))) {
    throw new Error('回收站元数据损坏，无法恢复')
  }
  const childId = meta.childId
  const sessionsRoot = resolve(dshHomeRoot(), 'sessions')
  // Phase 1 — validate EVERY planned move before touching the filesystem. Moving first and
  // failing later would leave a half-restored state (dirs on disk, no ledger row, trash entry
  // still present) that the user can never recover from by retrying.
  const plan = []
  for (const item of (Array.isArray(meta.dirs) ? meta.dirs : [])) {
    const src = resolve(entryDir, String(item.subdir || ''))
    const dest = resolve(sessionsRoot, String(item.group || ''), childId)
    if (!src.startsWith(`${entryDir}${sep}`) || !dest.startsWith(`${sessionsRoot}${sep}`) || basename(dest) !== childId) {
      continue
    }
    if (!existsSync(src)) continue
    if (existsSync(dest)) {
      throw new Error(`目标会话目录已存在，无法覆盖恢复：${childId}`)
    }
    plan.push({ src, dest })
  }

  // Phase 2 — move, rolling back every completed move if one fails, so the trash entry stays
  // intact and the operation is safely retryable.
  const moved = []
  try {
    for (const { src, dest } of plan) {
      moveDirSafe(src, dest)
      moved.push({ src, dest })
    }
  } catch (moveErr) {
    for (const { src, dest } of moved.reverse()) {
      try { moveDirSafe(dest, src) } catch (rbErr) {
        ctx?.logger?.warn?.(`acp-hub: rollback of restored dir failed for ${childId}: ${String(rbErr?.message ?? rbErr)}`)
      }
    }
    throw moveErr
  }
  const restoredDirs = moved.map(m => m.dest)
  if (meta.ledger && typeof meta.ledger === 'object') {
    const sessions = readContinuationLedger()
    sessions[childId] = { ...meta.ledger, childId, updatedAt: Date.now() }
    atomicWriteJson(hubSessionsPath(), { sessions })
  }
  deletedSessionIds.delete(childId)
  // Put the projection-cache record back (see deleteAcpSession): without it the restored
  // session has no cached title/statistics until it next commits events.
  try {
    const stashed = join(entryDir, 'projcache.json')
    if (existsSync(stashed)) {
      const projRoot = resolve(dshHomeRoot(), 'storages', 'session_projcache', 'sessions')
      const projFile = resolve(projRoot, `${childId}.json`)
      if (projFile.startsWith(`${projRoot}${sep}`) && basename(projFile) === `${childId}.json` && !existsSync(projFile)) {
        moveFileSafe(stashed, projFile)
      }
    }
  } catch {}
  try { rmSync(entryDir, { recursive: true, force: true }) } catch {}
  emitHubEvent('session-restored', { childId, trashId })
  return { childId, trashId, restoredDirs, restoredLedger: Boolean(meta.ledger) }
}

/** Permanently purge one trash entry (or `'all'`), releasing any associated git worktree. */
export async function purgeTrashedAcpSession(ctx, rawTrashId) {
  const target = String(rawTrashId ?? '').trim()
  const trashRoot = acpTrashRoot()
  if (!existsSync(trashRoot)) return { purged: [], failed: [] }
  const targets = target === 'all'
    ? readdirSync(trashRoot).filter(name => SAFE_TRASH_ID_RE.test(name))
    : [target]
  const purged = []
  // A single locked / read-only entry must not abort the whole batch, and partial progress
  // must still be reported so the UI can refresh.
  const failed = []
  for (const id of targets) {
    if (!SAFE_TRASH_ID_RE.test(id)) {
      throw new Error(`无效的回收站条目 ID "${id}"`)
    }
    const entryDir = resolve(trashRoot, id)
    if (!entryDir.startsWith(`${trashRoot}${sep}`) || !existsSync(entryDir)) continue
    const meta = readJsonSafe(join(entryDir, 'meta.json'), null)
    try {
      if (meta?.ledger?.worktree?.path) {
        try { removeChildWorktree(meta.ledger.worktree) } catch {}
      }
      rmSync(entryDir, { recursive: true, force: true })
      purged.push(id)
    } catch (err) {
      failed.push({ id, error: String(err?.message ?? err) })
      ctx?.logger?.warn?.(`acp-hub: purge trash ${id} failed: ${String(err?.message ?? err)}`)
    }
  }
  if (purged.length > 0) emitHubEvent('trash-updated', { purged })
  return { purged, failed }
}

/**
 * Best-effort deletion timestamp for a trash entry whose `meta.json` is missing or corrupt
 * (crash between moving dirs and writing meta). Falls back to the `<ts>-` prefix encoded in the
 * directory name, then to the directory mtime, so orphan entries still expire instead of
 * leaking disk space forever.
 */
function trashEntryDeletedAt(entryDir, name, meta) {
  const fromMeta = Number(meta?.deletedAt)
  if (Number.isFinite(fromMeta) && fromMeta > 0) return fromMeta
  const fromName = Number(String(name).split('-')[0])
  if (Number.isFinite(fromName) && fromName > 0) return fromName
  try {
    const st = statSync(entryDir)
    return Number(st.mtimeMs) || 0
  } catch {
    return 0
  }
}

/** Auto-purge expired trash entries older than 7 days. */
export function pruneExpiredTrashEntries(ctx) {
  const trashRoot = acpTrashRoot()
  if (!existsSync(trashRoot)) return 0
  const now = Date.now()
  let count = 0
  let entries = []
  try { entries = readdirSync(trashRoot) } catch { return 0 }
  for (const name of entries) {
    if (!SAFE_TRASH_ID_RE.test(name)) continue
    const entryDir = resolve(trashRoot, name)
    if (!entryDir.startsWith(`${trashRoot}${sep}`)) continue
    const meta = readJsonSafe(join(entryDir, 'meta.json'), null)
    const deletedAt = trashEntryDeletedAt(entryDir, name, meta)
    const expiresAt = Number(meta?.expiresAt) || (deletedAt > 0 ? deletedAt + TRASH_RETENTION_MS : 0)
    if (expiresAt > 0 && expiresAt < now) {
      try {
        if (meta?.ledger?.worktree?.path) {
          try { removeChildWorktree(meta.ledger.worktree) } catch {}
        }
        rmSync(entryDir, { recursive: true, force: true })
        count += 1
      } catch (e) {
        ctx?.logger?.warn?.(`acp-hub: prune expired trash ${name} failed: ${String(e?.message ?? e)}`)
      }
    }
  }
  if (count > 0) ctx?.logger?.info?.(`acp-hub: pruned ${count} expired trash session(s)`)
  return count
}

let sessionLogRepairStarted = false

const ZSTD_MAGIC_U32 = 0xfd2fb528
const ZSTD_CHECKSUM_OPTIONS = { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }

/**
 * RFC 8878 structural Zstandard frame scanner (matching DSH `dsh-session-persistence-jsonl`).
 * Parses frame headers & block sizes instead of scanning for raw magic bytes so compressed
 * payloads that happen to contain `28 b5 2f fd` never cause false frame splits.
 */
function scanZstdFrames(buf, maxFrames = Number.POSITIVE_INFINITY) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return { frames: [] }
  const frames = []
  let offset = 0
  while (offset < buf.length) {
    const start = offset
    if (buf.length - offset < 4) return { frames, tornStart: start }
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC_U32) return { frames, tornStart: start }
    offset += 4
    if (offset === buf.length) return { frames, tornStart: start }
    const descriptor = buf.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) return { frames, tornStart: start }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buf.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buf.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buf.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) return { frames, tornStart: start }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buf.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buf.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset, checksum })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

/**
 * Decode every complete Zstandard frame and concatenate the plaintext.
 *
 * Returns `{ text, tornStart }`: `tornStart` is defined when the file ends with a truncated /
 * corrupted frame (crash, power loss, killed writer). Callers MUST NOT treat a torn tail as
 * "nothing there" — the bytes after `tornStart` may still hold fully written events, so the
 * original file has to be quarantined before any rewrite.
 */
function decodeZstdMultiFrameDetailed(buf) {
  const { frames, tornStart } = scanZstdFrames(buf)
  if (frames.length === 0) return { text: '', tornStart }
  const parts = []
  for (const f of frames) {
    try {
      parts.push(zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf8'))
    } catch {
      // A frame whose header parsed but whose payload is damaged: stop here and report the
      // remainder as torn so the caller backs the file up instead of rewriting from partial data.
      return { text: parts.join(''), tornStart: f.start }
    }
  }
  return { text: parts.join(''), tornStart }
}

function decodeZstdMultiFrame(buf) {
  return decodeZstdMultiFrameDetailed(buf).text
}

/**
 * Matches DSH `dsh-session-persistence-jsonl` `assertZstdHeaderFrame`:
 * the first Zstandard frame of a `session.v4.jsonl.zstd` file MUST contain
 * exactly one newline-terminated header line and nothing else.
 */
export function isIndependentZstdHeaderFrame(buf) {
  const { frames } = scanZstdFrames(buf, 1)
  if (frames.length === 0) return false
  try {
    const pt = zstdDecompressSync(buf.subarray(frames[0].start, frames[0].end))
    return pt.length > 0 && pt.indexOf(10) === pt.length - 1
  } catch {
    return false
  }
}

/**
 * Encode a DSH v4 session log in the exact physical framing required by
 * `dsh-session-persistence-jsonl`: an independent checksummed Zstandard frame
 * for the header line, followed by a separate checksummed frame for event lines.
 */
export function encodeZstdSessionLog(headerLine, eventLines) {
  const headerBuf = Buffer.from(`${String(headerLine).replace(/\r?\n$/, '')}\n`, 'utf8')
  const headerFrame = zstdCompressSync(headerBuf, ZSTD_CHECKSUM_OPTIONS)
  if (!Array.isArray(eventLines) || eventLines.length === 0) return headerFrame
  const bodyBuf = Buffer.from(`${eventLines.join('\n')}\n`, 'utf8')
  const eventFrame = zstdCompressSync(bodyBuf, ZSTD_CHECKSUM_OPTIONS)
  return Buffer.concat([headerFrame, eventFrame])
}

function readTitleFromProjcache(sessionId) {
  const sid = String(sessionId ?? '').trim()
  if (!sid || /[/\\]/.test(sid)) return ''
  const p = resolve(dshHomeRoot(), 'storages', 'session_projcache', 'sessions', `${sid}.json`)
  const doc = readJsonSafe(p, null)
  const t = String(doc?.record?.rows?.title?.val ?? '').trim()
  return t && !isBoilerplateSessionTitle(t) ? t : ''
}

function syncProjcacheTitleOnDisk(sessionId, titleVal, titleSeq) {
  const sid = String(sessionId ?? '').trim()
  const title = String(titleVal ?? '').trim()
  if (!sid || !title || /[/\\]/.test(sid)) return false
  const p = resolve(dshHomeRoot(), 'storages', 'session_projcache', 'sessions', `${sid}.json`)
  if (!existsSync(p)) return false
  const doc = readJsonSafe(p, null)
  const rows = doc?.record?.rows
  if (!rows || typeof rows !== 'object') return false
  const prevTitle = String(rows.title?.val ?? '').trim()
  if (prevTitle === title) return false
  rows.title = {
    ver: Number(rows.title?.ver) || 1,
    seq: Number.isFinite(titleSeq) ? titleSeq : (Number(rows.title?.seq) || 0),
    val: title,
  }
  try {
    atomicWriteJson(p, doc)
    return true
  } catch {
    return false
  }
}

const LOG_REPAIR_RECENT_WINDOW_MS = 10 * 60 * 1000

/**
 * Scan stored ACP child sessions on disk and repair:
 * 1) malformed `turn/end` reason payloads (bare `{ kind: 'aborted' }` / `{ kind: 'error' }`);
 * 2) duplicate/colliding `seq` numbers caused by an earlier concurrent title injection;
 * 3) boilerplate handoff fallback titles (`请承接上方 DSH 会话…`), appending a real
 *    `session/title` event derived from the source session title or ledger and syncing
 *    `session_projcache` so sidebars show distinct names immediately;
 * 4) expired soft-deleted trash entries (> 7 days).
 *
 * Runs at most once per process, off the plugin-activation path, never touches a live
 * session or a file modified in the last 10 minutes (unless `force: true`).
 */
export function repairStoredSessionLogsOnDisk(ctx) {
  if (sessionLogRepairStarted) return
  sessionLogRepairStarted = true
  const run = () => {
    try { repairStoredSessionLogsNow(ctx) } catch {}
    try { pruneExpiredTrashEntries(ctx) } catch {}
  }
  // Defer + unref so plugin activation and test processes never block on disk scans.
  if (typeof setTimeout === 'function') {
    const timer = setTimeout(run, 1500)
    timer?.unref?.()
  } else {
    run()
  }
}

export function repairStoredSessionLogsNow(ctx, { force = false } = {}) {
  const isLive = (childId) => {
    if (activeRuns.has(childId) || startingRuns.has(childId)) return true
    try {
      if (ctx?.sessions?.get?.(childId)) return true
      if (ctx?.get?.('agents')?.get?.(childId)) return true
      return false
    } catch {
      return true
    }
  }
  const root = resolve(dshHomeRoot(), 'sessions')
  if (!existsSync(root)) return { repaired: [], syncedCache: [] }
  const ledgerMap = readContinuationLedger()
  let ledgerDirty = false
  const repaired = []
  const syncedCache = []
  const now = Date.now()
  for (const group of readdirSync(root)) {
    const gdir = join(root, group)
    let subs = []
    try { subs = readdirSync(gdir) } catch { continue }
    for (const d of subs) {
      if (!d.startsWith('session-acp-')) continue
      if (isLive(d)) continue
      const file = join(gdir, d, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      try {
        if (!force) {
          const st = statSync(file)
          if (now - st.mtimeMs < LOG_REPAIR_RECENT_WINDOW_MS) continue
        }
        const raw = readFileSync(file)
        const needsHeaderFrameSplit = !isIndependentZstdHeaderFrame(raw)
        const { text, tornStart } = decodeZstdMultiFrameDetailed(raw)
        // A torn tail frame means the writer died mid-append: the bytes after `tornStart` may
        // contain fully written events, so this file MUST be rewritten (to drop the garbage)
        // AND backed up first. Never rewrite a torn log without quarantining the original.
        const hasTornTail = tornStart !== undefined
        if (!text) {
          // Even frame 0 (the header frame) is unreadable/torn: we cannot reconstruct a valid
          // header, so NEVER overwrite the file with an empty header. Quarantine a copy once
          // (if not already backed up) and skip rewriting.
          if (hasTornTail) {
            try {
              const qDir = resolve(dshHomeRoot(), 'acp-corrupt-logs')
              mkdirSync(qDir, { recursive: true })
              const existing = readdirSync(qDir).some(n => n.startsWith(`${d}-`))
              if (!existing) {
                copyFileSync(file, join(qDir, `${d}-${now}.jsonl.zstd`))
                ctx?.logger?.warn?.(`acp-hub: quarantined unreadable log ${d} (tornStart=${tornStart}) into ${qDir}`)
              }
            } catch {}
          }
          continue
        }
        const lines = text.split('\n').filter(Boolean)
        if (lines.length === 0) continue
        if (lines.length < 2 && !hasTornTail) continue
        const headerLine = lines[0]
        let headerValid = false
        try {
          const parsedHeader = JSON.parse(headerLine)
          headerValid = Boolean(parsedHeader && typeof parsedHeader === 'object')
        } catch {}
        if (!headerValid) continue
        let fileChanged = needsHeaderFrameSplit || hasTornTail
        // `slots` keeps a strict 1:1 mapping to the original physical lines:
        //   - parsed entry -> { ev }   (repairable event object)
        //   - unparsable  -> { raw }  (corrupted / half-written line; excluded from the rewritten
        //                               log but quarantined verbatim before the rewrite)
        const slots = []
        for (let i = 1; i < lines.length; i += 1) {
          let ev = null
          try {
            ev = JSON.parse(lines[i])
          } catch {
            slots.push({ raw: lines[i] })
            continue
          }
          if (ev && typeof ev === 'object' && ev.type === 'turn/end') {
            const reason = ev.data?.reason
            if (reason?.kind === 'aborted' && !reason.reason) {
              ev.data.reason = { kind: 'aborted', reason: { kind: 'user' } }
              fileChanged = true
            } else if (reason?.kind === 'error' && !reason.error) {
              ev.data.reason = { kind: 'error', error: { message: 'error', code: 'UNKNOWN' } }
              fileChanged = true
            }
          }
          slots.push({ ev })
        }
        if (!slots.some(s => s.ev) && !hasTornTail) continue
        // An unparsable line makes DSH's reader reject the whole session, so the presence of a
        // corrupted line is itself a required repair even when nothing else needs fixing.
        if (slots.some(s => s.raw)) fileChanged = true

        // Repair duplicate `seq` / colliding injected `session/title` events so
        // `sessionFormatCatalog.createRestore` never rejects the log with a seq gap.
        // Raw (unparsable) slots are excluded from seq logic.
        const eventSlots = slots.filter(s => s.ev)
        const hasSeqBad = eventSlots.some((s, idx) => s.ev.seq !== idx)
        let orderedSlots = slots
        if (hasSeqBad) {
          let rescuedCollidingTitle = null
          const filtered = []
          for (let i = 0; i < eventSlots.length; i += 1) {
            const cur = eventSlots[i]
            const next = eventSlots[i + 1]
            if (
              next
              && cur.ev.type === 'session/title'
              && cur.ev.seq === next.ev.seq
              && Array.isArray(cur.ev.data?.messageSeqs)
              && cur.ev.data.messageSeqs.length === 0
            ) {
              // Keep the latest colliding injected title and move it to the tail; superseded
              // duplicate empty-messageSeqs titles are folded so no unnumbered stale seq leaks back.
              rescuedCollidingTitle = cur
              continue
            }
            filtered.push(cur)
          }
          for (let i = 0; i < filtered.length; i += 1) {
            filtered[i].ev.seq = i
          }
          if (rescuedCollidingTitle) {
            rescuedCollidingTitle.ev.seq = filtered.length
            filtered.push(rescuedCollidingTitle)
          }
          const rawSlots = slots.filter(s => s.raw)
          orderedSlots = [...rawSlots, ...filtered]
          fileChanged = true
        }
        const workingEvents = orderedSlots.filter(s => s.ev).map(s => s.ev)

        let maxSeq = -1
        let lastTitleVal = ''
        let lastTitleSeq = -1
        for (const ev of workingEvents) {
          if (typeof ev.seq === 'number' && ev.seq > maxSeq) maxSeq = ev.seq
          if (ev.type === 'session/title') {
            lastTitleVal = String(ev.data?.title ?? '').trim()
            lastTitleSeq = typeof ev.seq === 'number' ? ev.seq : maxSeq
          }
        }

        // Repair boilerplate handoff fallback titles by appending a real `session/title` event.
        if (workingEvents.length > 0 && isBoilerplateSessionTitle(lastTitleVal)) {
          const rec = ledgerMap[d] || null
          const srcTitle = rec?.handoffFromSessionId ? readTitleFromProjcache(rec.handoffFromSessionId) : ''
          const ledgerTitle = rec?.title && !isBoilerplateSessionTitle(rec.title) ? rec.title : ''
          const followUserMsg = workingEvents
            .filter(e => e.type === 'user/message')
            .map(e => extractTextFromContent(e.data?.content ?? e.data?.message?.content))
            .find(t => t && !isBoilerplateSessionTitle(t)) || ''
          const repairedTitle = buildHandoffSessionTitle({
            label: rec?.label || 'ACP',
            sourceTitle: srcTitle || ledgerTitle,
            firstRealUserText: followUserMsg,
          })
          if (repairedTitle && !isBoilerplateSessionTitle(repairedTitle)) {
            const nextSeq = maxSeq + 1
            const titleEv = {
              type: 'session/title',
              seq: nextSeq,
              time: Date.now(),
              data: {
                title: repairedTitle,
                messageSeqs: [],
                source: { kind: 'user' },
              },
            }
            orderedSlots.push({ ev: titleEv })
            lastTitleVal = repairedTitle
            lastTitleSeq = nextSeq
            fileChanged = true
            if (rec) {
              ledgerMap[d] = { ...rec, title: repairedTitle }
              ledgerDirty = true
            }
          }
        }

        if (lastTitleVal && !isBoilerplateSessionTitle(lastTitleVal)) {
          if (syncProjcacheTitleOnDisk(d, lastTitleVal, lastTitleSeq)) {
            syncedCache.push(d)
          }
        }

        if (!fileChanged) continue
        // Data that cannot survive the rewrite is removed from the active log (a log containing
        // an unparsable line or a torn frame makes DSH's reader reject the whole session) but is
        // NEVER lost: the original file is copied verbatim into
        // `$DSH_HOME/acp-corrupt-logs/<childId>-<ts>.jsonl.zstd` BEFORE the rewrite.
        const quarantinedLines = orderedSlots.filter(s => s.raw).map(s => s.raw)
        if (quarantinedLines.length > 0 || hasTornTail) {
          try {
            const qDir = resolve(dshHomeRoot(), 'acp-corrupt-logs')
            mkdirSync(qDir, { recursive: true })
            copyFileSync(file, join(qDir, `${d}-${now}.jsonl.zstd`))
            ctx?.logger?.warn?.(
              `acp-hub: quarantined ${d} (${quarantinedLines.length} unparsable line(s), tornTail=${hasTornTail}) into ${qDir}`,
            )
          } catch (qErr) {
            // Refuse to rewrite when the backup failed — losing history is worse than not repairing.
            ctx?.logger?.warn?.(`acp-hub: skip repair for ${d}, corrupt-log backup failed: ${String(qErr?.message ?? qErr)}`)
            continue
          }
        }
        const eventLines = orderedSlots.filter(s => s.ev).map(s => JSON.stringify(s.ev))
        // Atomic replace: a crash mid-write must never truncate the user's history.
        // MUST use independent Zstd header frame + separate event frame to satisfy
        // DSH `dsh-session-persistence-jsonl` `assertZstdHeaderFrame`.
        const tmp = `${file}.repair-${process.pid}.tmp`
        try {
          writeFileSync(tmp, encodeZstdSessionLog(headerLine, eventLines))
          renameSync(tmp, file)
        } catch (writeErr) {
          try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
          throw writeErr
        }
        repaired.push(d)
        ctx?.logger?.info?.(`acp-hub: repaired stored log for ${d}`)
      } catch (e) {
        ctx?.logger?.warn?.(`acp-hub: log repair check failed for ${d}: ${String(e?.message ?? e)}`)
      }
    }
  }
  if (ledgerDirty) {
    try { atomicWriteJson(hubSessionsPath(), { sessions: ledgerMap }) } catch {}
  }
  return { repaired, syncedCache }
}

/**
 * Give a brand-new standalone session one complete, renderable welcome turn.
 *
 * A session with zero events renders as an empty conversation (that is what made
 * "+ 新建对话" show a blank page), and every `assistant/message` MUST carry an array
 * `stream` because the projector calls `expandAssistantStream(payload.stream)`
 * (omitting it fails history loading with "stream is not iterable").
 */
/** Make sure the session's directory is a registered Workspace project, so DSH's
 *  sidebar/main view treats the new session as a first-class project session instead
 *  of an orphan it renders as an empty page. */
export async function ensureWorkspaceProject(ctx, cwd, attachSessionId = '') {
  if (!cwd || typeof cwd !== 'string') return null
  try {
    const registry = ctx?.get?.('workspaceRegistry')
    if (registry && typeof registry.create === 'function') {
      const project = await registry.create(cwd)
      if (project && attachSessionId && typeof project.attachSession === 'function') {
        const archived = Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(attachSessionId)
        const attached = Array.isArray(project.sessionIds) && project.sessionIds.includes(attachSessionId)
        if (!archived && !attached) {
          try { await project.attachSession(attachSessionId) } catch {}
        }
      }
      return project ?? null
    }
  } catch (error) {
    ctx?.logger?.warn?.(`acp-hub: register workspace project ${cwd} failed: ${String(error?.message ?? error)}`)
  }
  return null
}

/**
 * Resolve the profile's default agent preset id WITHOUT starting an Agent
 * (`AgentPresetRegistry.resolve(undefined)` falls back to the default).
 *
 * A session created without `header.agentPreset` has no composition, and DSH renders it
 * degraded — the conversation surface never mounts `conversation.composer`, so the user sees
 * a session with no input box. Stamping the preset into the creation header keeps the session
 * first-class for the UI while the actual turns are still driven by our ACP bridge.
 */
export async function resolveDefaultAgentPresetId(ctx) {
  try {
    const presets = ctx?.get?.('agentPresets')
    if (presets && typeof presets.resolve === 'function') {
      const resolved = await presets.resolve()
      if (resolved?.id) return String(resolved.id)
    }
  } catch (error) {
    ctx?.logger?.warn?.(`acp-hub: resolve default agent preset failed: ${String(error?.message ?? error)}`)
  }
  return ''
}

/**
 * Load a DSH session's events & cwd (live from `ctx.sessions`, or cold-read from
 * `sessionPersistence`) so a main DSH session can be cleanly handed off to an ACP session.
 */
export async function readSourceSessionForHandoff(ctx, sourceSessionId) {
  const sid = String(sourceSessionId ?? '').trim()
  if (!sid) return { events: [], cwd: '', title: '' }
  const live = ctx?.sessions?.get?.(sid)
  if (live) {
    const events = typeof live.snapshotEvents === 'function' ? live.snapshotEvents() : []
    const evList = Array.isArray(events) ? events : []
    let svcTitle = ''
    try {
      const titleSvc = ctx?.get?.('sessionTitle')
      const snap = typeof titleSvc?.get === 'function' ? titleSvc.get(live) : null
      if (typeof snap?.title === 'string' && !isBoilerplateSessionTitle(snap.title)) svcTitle = snap.title.trim()
    } catch {}
    const title = svcTitle || extractLatestSessionTitle(evList) || String(live.header?.title ?? '').trim()
    return {
      events: evList,
      cwd: live.header?.cwd || '',
      title,
    }
  }
  const persistenceSvc = ctx?.get?.('sessionPersistence')
  if (persistenceSvc && typeof persistenceSvc.open === 'function') {
    let handle
    try {
      handle = await persistenceSvc.open(sid, 'read')
      const stored = await handle.read()
      const evList = Array.isArray(stored?.events) ? stored.events : []
      const title = extractLatestSessionTitle(evList) || String(handle?.header?.title ?? '').trim()
      return {
        events: evList,
        cwd: handle?.header?.cwd || '',
        title,
      }
    } catch {
      // Fall through to sessionData read fallback when available.
    } finally {
      try { await handle?.close?.() } catch {}
    }
  }
  const sessionDataSvc = ctx?.get?.('sessionData')
  if (sessionDataSvc && typeof sessionDataSvc.open === 'function') {
    try {
      const data = await sessionDataSvc.open(sid, { mode: 'read' })
      const events = typeof data?.readEvents === 'function'
        ? await data.readEvents()
        : (typeof data?.snapshotEvents === 'function' ? data.snapshotEvents() : [])
      const evList = Array.isArray(events) ? events : []
      const title = extractLatestSessionTitle(evList) || String(data?.header?.title ?? '').trim()
      return {
        events: evList,
        cwd: data?.header?.cwd || '',
        title,
      }
    } catch {
      return { events: [], cwd: '', title: '' }
    }
  }
  return { events: [], cwd: '', title: '' }
}

/**
 * Seamless DSH Main Session -> Standalone ACP Session handoff.
 * Extracts a deterministic 6-slot ContextBridge from `sourceSessionId` (never leaking reasoning),
 * creates a first-class standalone `session-acp-*` session with `header.agentPreset`, and kicks
 * off turn 1 carrying the full task context.
 */
export async function handoffSessionToAcp(ctx, agentsMap, {
  sourceSessionId = '',
  agentId = '',
  model = '',
  reasoning = '',
  prompt = '',
  cwd: explicitCwd = '',
  location = 'project',
  runAcpFn = runAcp,
} = {}) {
  const cleanAgentId = String(agentId ?? '').trim().toLowerCase()
  const enabledList = Array.from(agentsMap.values()).filter(a => a.enabled !== false)
  const spec = cleanAgentId
    ? agentsMap.get(cleanAgentId)
    : (agentsMap.get('antigravity') && agentsMap.get('antigravity').enabled !== false
      ? agentsMap.get('antigravity')
      : enabledList[0])
  if (!spec || spec.enabled === false) {
    throw new Error(cleanAgentId ? `ACP 智能体 "${cleanAgentId}" 不存在或已停用` : '当前没有已启用的 ACP 智能体')
  }
  const resolvedCommand = resolveExecutable(spec.command)
  if (!resolvedCommand) {
    throw new Error(`找不到可执行命令 "${spec.command}"`)
  }
  const source = await readSourceSessionForHandoff(ctx, sourceSessionId)
  const initialBridge = source.events.length > 0
    ? buildContextBridge(source.events, -1, 20_000)
    : { bridge: null, hasContent: false, throughSeq: -1 }

  const cwd = String(explicitCwd ?? '').trim() || source.cwd || spec.cwd || resolveDefaultWorkspaceCwd(ctx)
  const effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : (spec.model || '')
  const effectiveReasoning = typeof reasoning === 'string' && reasoning.trim() ? reasoning.trim() : (spec.reasoning || '')
  const userPrompt = String(prompt ?? '').trim()
  const effectivePrompt = userPrompt
    || (initialBridge.hasContent
      ? '请承接上方 DSH 会话的任务脉络与当前进度，简要确认你理解的现状并继续推进下一步工作。'
      : '请检查当前工作区并说明可以如何继续推进任务。')
  const firstRealUserText = initialBridge.bridge?.recentTurns
    ?.filter(t => t.role === 'user')
    ?.map(t => t.text)
    ?.find(t => !isBoilerplateSessionTitle(t)) || ''
  const sessionTitle = buildHandoffSessionTitle({
    label: spec.name,
    userPrompt,
    sourceTitle: String(source.title ?? '').trim(),
    firstRealUserText,
  })
  const normalizedLocation = location === 'ad-hoc' ? 'ad-hoc' : 'project'
  const childId = `session-acp-${randomUUID()}`

  const agentPreset = await resolveDefaultAgentPresetId(ctx)
  const acquired = await acquireChildSession(ctx, childId, false, {
    cwd,
    ...(agentPreset ? { agentPreset } : {}),
  }, 0)
  // Write `session/title` directly to the event log BEFORE closing persistence so DSH's
  // fallback title generator never overwrites it with the boilerplate handoff prompt.
  setSessionTitle(ctx, acquired.childSession, sessionTitle)
  try { await ctx.sessions?.flush?.(acquired.childSession) } catch {}
  await acquired.persistence?.close?.()
  // Attach only after the header is durable, otherwise the workspace cannot validate its cwd.
  if (normalizedLocation === 'project') await ensureWorkspaceProject(ctx, cwd, childId)

  recordContinuationEntry(childId, {
    remoteSessionId: '',
    remoteSessions: {},
    parentSessionId: '',
    handoffFromSessionId: String(sourceSessionId ?? '').trim(),
    agentId: spec.id,
    label: spec.name,
    title: sessionTitle,
    model: effectiveModel,
    reasoning: effectiveReasoning,
    pendingSwitch: null,
    generation: 1,
    standalone: true,
    cwd,
    location: normalizedLocation,
    canResume: true,
    turn: 0,
    unseenDone: false,
    unseenError: false,
  })

  const effectiveSpec = {
    ...spec,
    model: effectiveModel,
    reasoning: effectiveReasoning,
  }
  let started
  try {
    started = await runAcpFn(null, ctx, effectiveSpec, effectivePrompt, spec.id, 'handoff_to_acp', {
      resumeChildId: childId,
      standalone: true,
      notifyParent: false,
      cwd,
      agentsMap,
      initialBridge,
      initialBridgeFrom: sourceSessionId ? `dsh:${String(sourceSessionId).slice(0, 20)}` : 'dsh-main',
    })
  } catch (handoffErr) {
    const ledgerNow = lookupContinuationEntry(childId)
    if (ledgerNow && Number(ledgerNow.turn ?? 0) === 0 && !activeRuns.has(childId)) {
      try { await deleteAcpSession(ctx, childId, { permanent: true }) } catch {}
    }
    throw handoffErr
  }

  return {
    childId: started?.childId || childId,
    sourceSessionId: String(sourceSessionId ?? '').trim(),
    agentId: spec.id,
    label: spec.name,
    model: started?.model || effectiveModel,
    reasoning: started?.reasoning || effectiveReasoning,
    title: sessionTitle,
    bridgedTurns: initialBridge.bridge?.recentTurns?.length ?? 0,
    bridgedFiles: initialBridge.bridge?.keyFiles?.length ?? 0,
    hasBridge: Boolean(initialBridge.hasContent),
    started,
  }
}

/**
 * Build `AgentOptions` for a freshly created DSH main session.
 *
 * `agentLoop.create(id, options, meta)` expects `AgentOptions` (`provider`, `model`,
 * `reasoningEffort`, `maxTokens`, `subagentDepth`) as its SECOND argument. A new session has no
 * recorded `model/selection`, so `AgentModel.current()` falls back to `options` — and returns
 * `undefined` when `provider`/`model` are missing, making the first turn fail with
 * `agent "..." has no provider/model`.
 *
 * Getters (instead of a snapshot) mirror `dsh-api-session-controller`, so a default-model switch
 * while the agent is still starting is picked up rather than pinned to a stale route.
 * Falls back to the host `llm` registry when `agentDefaultModel` is unavailable.
 */
export function buildDefaultAgentOptions(ctx) {
  const readSelection = () => {
    try {
      const sel = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
      if (sel?.provider && sel?.model) return sel
    } catch {}
    return null
  }
  return {
    get provider() {
      return readSelection()?.provider ?? ''
    },
    get model() {
      return readSelection()?.model ?? ''
    },
    get reasoningEffort() {
      return readSelection()?.reasoningEffort
    },
  }
}

/**
 * Carry-over Fork: ACP session -> fresh standalone ACP session with 4-pointer compact bridge.
 * Records `forkedFromSessionId` in the continuation ledger so Session Atlas draws a `fork` edge.
 */
export async function forkAcpSession(ctx, agentsMap, {
  sourceChildId = '',
  agentId = '',
  model = '',
  reasoning = '',
  prompt = '',
  isolation = 'none',
  targetRepo = '',
  location = 'project',
  runAcpFn = runAcp,
} = {}) {
  const srcId = String(sourceChildId ?? '').trim()
  if (!srcId) throw new Error('sourceChildId 不能为空')
  const srcLedger = lookupContinuationEntry(srcId)
  const cleanAgentId = String(agentId || srcLedger?.agentId || '').trim().toLowerCase()
  const enabledList = Array.from(agentsMap.values()).filter(a => a.enabled !== false)
  const spec = cleanAgentId
    ? agentsMap.get(cleanAgentId)
    : (agentsMap.get('antigravity') && agentsMap.get('antigravity').enabled !== false
      ? agentsMap.get('antigravity')
      : enabledList[0])
  if (!spec || spec.enabled === false) {
    throw new Error(cleanAgentId ? `ACP 智能体 "${cleanAgentId}" 不存在或已停用` : '当前没有已启用的 ACP 智能体')
  }
  const resolvedCommand = resolveExecutable(spec.command)
  if (!resolvedCommand) {
    throw new Error(`找不到可执行命令 "${spec.command}"`)
  }
  const source = await readSourceSessionForHandoff(ctx, srcId)
  const initialBridge = source.events.length > 0
    ? buildContextBridge(source.events, -1, 14_000)
    : { bridge: null, hasContent: false, throughSeq: -1 }

  // If the source session ran inside an ephemeral worktree, resolve the forked session's cwd
  // back to the owning repository (only when it exists on disk; never return a missing subdir).
  const srcOwnerCwd = (() => {
    const ownerRepo = srcLedger?.worktree?.ownerRepo || ''
    if (!ownerRepo) return ''
    if (srcLedger.worktree.relSubdir) {
      const sub = join(ownerRepo, srcLedger.worktree.relSubdir)
      if (existsSync(sub)) return sub
    }
    return existsSync(ownerRepo) ? ownerRepo : ''
  })()
  const rawCwdCandidates = [srcOwnerCwd, srcLedger?.cwd, source.cwd, spec.cwd, resolveDefaultWorkspaceCwd(ctx)]
  const cwd = rawCwdCandidates.find(p => typeof p === 'string' && p.trim() && existsSync(p.trim()))
    || resolveDefaultWorkspaceCwd(ctx)
  const effectiveModel = typeof model === 'string' && model.trim() ? model.trim() : (srcLedger?.agentId === spec.id && srcLedger?.model ? srcLedger.model : (spec.model || ''))
  const effectiveReasoning = typeof reasoning === 'string' && reasoning.trim() ? reasoning.trim() : (srcLedger?.agentId === spec.id && srcLedger?.reasoning ? srcLedger.reasoning : (spec.reasoning || ''))
  const userPrompt = String(prompt ?? '').trim()
  const effectivePrompt = userPrompt || '请承接上方精简续接上下文（保留文件路径、已定/否决决策、带出处数字与待办），简述现状并继续推进。'

  const baseTitle = String(srcLedger?.title || source.title || '').replace(/^Fork\s*·\s*/i, '').trim()
  const sessionTitle = userPrompt
    ? `Fork · ${spec.name} · ${clipText(userPrompt, 36)}`
    : `Fork · ${baseTitle || spec.name}`

  const normalizedLocation = location === 'ad-hoc' ? 'ad-hoc' : 'project'
  const childId = `session-acp-${randomUUID()}`

  const agentPreset = await resolveDefaultAgentPresetId(ctx)
  const acquired = await acquireChildSession(ctx, childId, false, {
    cwd,
    ...(agentPreset ? { agentPreset } : {}),
  }, 0)
  setSessionTitle(ctx, acquired.childSession, sessionTitle)
  try { await ctx.sessions?.flush?.(acquired.childSession) } catch {}
  await acquired.persistence?.close?.()
  if (normalizedLocation === 'project') await ensureWorkspaceProject(ctx, cwd, childId)

  const initialBridgePrefix = formatCarryoverForkPrefix(initialBridge, {
    fromSessionId: srcId,
    fromTitle: baseTitle,
    fromAgent: srcLedger?.agentId || 'acp',
    toAgent: spec.id,
    cwd,
    diffStat: srcLedger?.lastCheckpointDiff?.stat || '',
    worktreePath: srcLedger?.worktree?.path || '',
  })

  recordContinuationEntry(childId, {
    remoteSessionId: '',
    remoteSessions: {},
    parentSessionId: '',
    handoffFromSessionId: '',
    forkedFromSessionId: srcId,
    agentId: spec.id,
    label: spec.name,
    title: sessionTitle,
    model: effectiveModel,
    reasoning: effectiveReasoning,
    pendingSwitch: null,
    generation: 1,
    standalone: true,
    cwd,
    location: normalizedLocation,
    canResume: true,
    turn: 0,
    unseenDone: false,
    unseenError: false,
  })

  const effectiveSpec = {
    ...spec,
    model: effectiveModel,
    reasoning: effectiveReasoning,
  }
  let started
  try {
    started = await runAcpFn(null, ctx, effectiveSpec, effectivePrompt, spec.id, 'acp_fork_session', {
      resumeChildId: childId,
      standalone: true,
      notifyParent: false,
      cwd,
      isolation: isolation === 'worktree' ? 'worktree' : 'none',
      targetRepo: String(targetRepo ?? '').trim(),
      agentsMap,
      initialBridge,
      initialBridgePrefix,
      initialBridgeFrom: `fork:${srcId.slice(0, 20)}`,
    })
  } catch (forkErr) {
    // Roll back empty turn-0 zombie session if startup (e.g. bad worktree targetRepo) fails.
    const ledgerNow = lookupContinuationEntry(childId)
    if (ledgerNow && Number(ledgerNow.turn ?? 0) === 0 && !activeRuns.has(childId)) {
      try { await deleteAcpSession(ctx, childId, { permanent: true }) } catch {}
    }
    throw forkErr
  }
  return {
    childId,
    forkedFromSessionId: srcId,
    agentId: spec.id,
    label: spec.name,
    title: sessionTitle,
    model: effectiveModel,
    reasoning: effectiveReasoning,
    cwd,
    hasBridge: Boolean(initialBridgePrefix),
    round: started?.round ?? 1,
  }
}

/**
 * Reverse handoff: ACP session -> DSH native main session.
 * Extracts a deterministic 6-slot ContextBridge + latest checkpoint diff + worktree info
 * from an ACP session and delivers it either to an existing DSH main session (`targetSessionId`)
 * or to a freshly created DSH main session via `ctx.get('agentLoop').create(...)`.
 */
export async function handoffAcpToDsh(ctx, {
  childId: rawChildId = '',
  targetSessionId: rawTargetId = '',
  prompt = '',
  cwd: explicitCwd = '',
  // Explicit opt-in to deliver into a session that is neither the origin nor the parent.
  allowAnyTarget = false,
} = {}) {
  const ledger = lookupContinuationEntry(rawChildId)
  if (!ledger) {
    throw new Error(`未找到该 ACP 会话记录 "${rawChildId || ''}"`)
  }
  const childId = ledger.childId
  let bridgeSource = ctx?.sessions?.get?.(childId) || null
  if (!bridgeSource) {
    const cold = await readSourceSessionForHandoff(ctx, childId)
    if (Array.isArray(cold?.events) && cold.events.length > 0) bridgeSource = cold.events
  }
  const built = bridgeSource
    ? buildContextBridge(bridgeSource, -1, 16_000)
    : { bridge: null, hasContent: false, throughSeq: -1 }
  const digest = built?.hasContent ? formatBridgeDigest(built.bridge, { maxTurns: 6 }) : ''
  const lastTurn = Number(ledger.turn) || 0
  const diffs = (ledger.checkpointDiffs && typeof ledger.checkpointDiffs === 'object') ? ledger.checkpointDiffs : {}
  const lastDiff = diffs[String(lastTurn)] || ledger.lastCheckpointDiff || null
  const worktreePath = ledger.worktree?.path || ''
  const repoCwd = String(explicitCwd ?? '').trim() || ledger.worktree?.repoRoot || ledger.cwd || resolveDefaultWorkspaceCwd(ctx)
  const userNote = String(prompt ?? '').trim()

  const summaryLines = [
    '[从 ACP 会话移交回 DSH 主会话]',
    `- 来源：${ledger.label || ledger.agentId || 'ACP'}（${childId}${ledger.model ? ` · ${ledger.model}` : ''}，共 ${lastTurn} 轮）`,
    ledger.title ? `- 原标题：${ledger.title}` : '',
    worktreePath ? `- 隔离 Worktree 路径：${worktreePath}（基线 ${(ledger.worktree?.baseSha || '').slice(0, 8)}）` : '',
    lastDiff?.changed ? `- 最新变更（第 ${lastDiff.turn ?? lastTurn} 轮）：${lastDiff.stat}` : '',
    lastDiff?.changed && Array.isArray(lastDiff.files) && lastDiff.files.length > 0
      ? lastDiff.files.slice(0, 12).map(f => `  - ${f.status} ${f.path}`).join('\n')
      : '',
    digest ? `\n${digest}` : '',
    `\n---\n${userNote || '请承接上方 ACP 会话的工作成果与进度，简要确认现状并继续推进下一步工作。'}`,
  ].filter(Boolean)
  const handoffText = summaryLines.join('\n')

  const rawTopic = String(ledger.title || '').replace(/^(?:Antigravity|Google Antigravity|DSH-ACP|Codex|Claude Code|OpenCode|ZCode|MiniMax Code|CodeBuddy|Qoder|Gemini CLI|ACP)\s*·\s*/i, '').trim()
  const dshTitle = buildHandoffSessionTitle({
    label: 'DSH',
    userPrompt: userNote,
    sourceTitle: rawTopic,
    firstRealUserText: built?.bridge?.recentTurns?.find(t => t.role === 'user')?.text || '',
  })

  const requestedTarget = String(rawTargetId ?? '').trim()
  const agentsSvc = ctx?.get?.('agents')
  const agentLoop = ctx?.get?.('agentLoop')

  // Path A: deliver into an existing DSH main session
  if (requestedTarget) {
    // Never deliver into an ACP child session: `requestedTarget` comes from the client, and
    // `agents.get()` would happily return another ACP child, letting one child's transcript be
    // injected into an unrelated session.
    if (requestedTarget.startsWith('session-acp-')) {
      throw new Error('目标不能是 ACP 子会话，请选择 DSH 主会话。')
    }
    // Ownership guard: this child's transcript (bridge digest, diff, worktree path) may only be
    // injected into the session it actually came from, unless the caller explicitly confirms an
    // arbitrary target. Without this, any reachable session id could receive another session's
    // content and trigger a model turn.
    const knownOrigins = [ledger.handoffFromSessionId, ledger.parentSessionId]
      .map(v => String(v ?? '').trim())
      .filter(Boolean)
    if (!allowAnyTarget && !knownOrigins.includes(requestedTarget)) {
      throw new Error(
        `目标会话 "${requestedTarget}" 不是该 ACP 会话的来源或父会话；如确需交回其他会话，请显式确认。`,
      )
    }
    let targetAgent = agentsSvc?.get?.(requestedTarget) || null
    if (!targetAgent) {
      // DSH >=0.3.0 (and >=0.2.2) canonical entry: `ctx.agents.resume({ resumeSessionId })`
      // returns `AgentHandle = { agent, dispose }` (`AgentLoop.resume` became private in 0.3.0).
      if (typeof agentsSvc?.resume === 'function') {
        try {
          const resumed = await agentsSvc.resume({ resumeSessionId: requestedTarget })
          targetAgent = resumed?.agent ?? resumed ?? null
        } catch (resumeErr) {
          ctx?.logger?.warn?.(`acp-hub: agents.resume target session ${requestedTarget} failed: ${String(resumeErr?.message ?? resumeErr)}`)
        }
      } else if (typeof agentLoop?.resume === 'function') {
        // Legacy 0.2.x fallback (and unit-test mocks without `agents.resume`).
        // Host signature is `resume(ownerCtx, { resumeSessionId })` and returns `AgentHandle`.
        try {
          const resumed = await agentLoop.resume(ctx, { resumeSessionId: requestedTarget })
          targetAgent = resumed?.agent ?? resumed ?? null
        } catch (resumeErr) {
          ctx?.logger?.warn?.(`acp-hub: resume target session ${requestedTarget} failed: ${String(resumeErr?.message ?? resumeErr)}`)
        }
      }
    }
    if (targetAgent && typeof targetAgent.followup === 'function') {
      // Defensive: a resumed session normally carries a recorded `model/selection`, but one that
      // never ran a turn has none — pin the host default so the first turn cannot fail with
      // `agent "..." has no provider/model`. `AgentModel.select` is a no-op when unchanged.
      try {
        const current = targetAgent?.model?.current?.()
        if (!current?.provider || !current?.model) {
          const fallback = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
          if (fallback?.provider && fallback?.model && typeof targetAgent?.model?.select === 'function') {
            targetAgent.model.select(fallback)
          }
        }
      } catch {}
      targetAgent.followup({
        id: makeId('acp-return'),
        role: 'user',
        content: text(handoffText),
        source: { kind: 'user' },
      })
      try { await ctx?.sessions?.flush?.(targetAgent.session) } catch {}
      return {
        mode: 'existing',
        targetSessionId: requestedTarget,
        createdNew: false,
        title: dshTitle,
        cwd: repoCwd,
        childId,
        bridgedTurns: built?.bridge?.recentTurns?.length ?? 0,
        bridgedFiles: built?.bridge?.keyFiles?.length ?? 0,
        diffStat: lastDiff?.stat || '',
        worktreePath,
      }
    }
    throw new Error(`无法定位或唤醒目标 DSH 主会话 "${requestedTarget}"，请改用新建 DSH 主会话移交。`)
  }

  // Path B: create a brand-new native DSH main session
  await ensureWorkspaceProject(ctx, repoCwd)
  const agentPreset = await resolveDefaultAgentPresetId(ctx)
  const canCreateViaAgents = typeof agentsSvc?.create === 'function'
  const canCreateViaLoop = typeof agentLoop?.create === 'function'
  if (canCreateViaAgents || canCreateViaLoop) {
    const newSessionId = `session-${randomUUID()}`
    const agentOptions = buildDefaultAgentOptions(ctx)
    const sessionMeta = {
      cwd: repoCwd,
      ...(agentPreset ? { agentPreset } : {}),
    }
    // Prefer `ctx.agents.create({ sessionId, agentOptions, meta })` (canonical in DSH 0.2.2+ & 0.3.0+),
    // falling back to `agentLoop.create(id, options, meta)` when only `agentLoop` is provided.
    // A brand-new session has no recorded `model/selection`, and `AgentModel.current()` returns
    // `undefined` unless `options.provider` AND `options.model` are both set — which made the
    // first turn die with `agent "..." has no provider/model`.
    // Getters (not a snapshot) mirror `dsh-api-session-controller` so the route stays live.
    const createdResult = canCreateViaAgents
      ? await agentsSvc.create({ sessionId: newSessionId, agentOptions, meta: sessionMeta })
      : await agentLoop.create(newSessionId, agentOptions, sessionMeta)
    const createdAgent = createdResult?.agent ?? createdResult
    const createdSession = createdAgent?.session || ctx?.sessions?.get?.(newSessionId)
    if (createdSession) {
      setSessionTitle(ctx, createdSession, dshTitle)
    }
    if (typeof createdAgent?.followup === 'function') {
      createdAgent.followup({
        id: makeId('acp-return'),
        role: 'user',
        content: text(handoffText),
        source: { kind: 'user' },
      })
    }
    if (createdSession) {
      try { await ctx?.sessions?.flush?.(createdSession) } catch {}
    }
    // Attach only after the session header is durable (same ordering rule as handoffSessionToAcp).
    await ensureWorkspaceProject(ctx, repoCwd, newSessionId)
    return {
      mode: 'created',
      targetSessionId: createdAgent?.id || newSessionId,
      createdNew: true,
      title: dshTitle,
      cwd: repoCwd,
      childId,
      bridgedTurns: built?.bridge?.recentTurns?.length ?? 0,
      bridgedFiles: built?.bridge?.keyFiles?.length ?? 0,
      diffStat: lastDiff?.stat || '',
      worktreePath,
    }
  }

  // Fallback when `agentLoop` is unavailable (e.g. unit test / minimal host)
  return {
    mode: 'draft',
    targetSessionId: '',
    createdNew: false,
    title: dshTitle,
    cwd: repoCwd,
    childId,
    handoffText,
    bridgedTurns: built?.bridge?.recentTurns?.length ?? 0,
    bridgedFiles: built?.bridge?.keyFiles?.length ?? 0,
    diffStat: lastDiff?.stat || '',
    worktreePath,
  }
}

/**
 * Shared structured inspection helper used by both the `acp_inspect` model tool and
 * `GET /api/acp-hub.inspect-session` for UI drawers (delegation card & right supervisor panel).
 */
export async function inspectAcpSession(ctx, rawChildId, { sections = null, turn = 0 } = {}) {
  const ledger = lookupContinuationEntry(rawChildId)
  if (!ledger) throw new Error(`未找到该 ACP 会话记录 "${rawChildId || ''}"`)
  const childId = ledger.childId
  const wanted = Array.isArray(sections) && sections.length > 0
    ? new Set(sections.map(section => String(section).toLowerCase()))
    : new Set(['status', 'diff', 'bridge', 'output'])
  const pending = pendingPermissions.get(childId)?.size ?? 0
  const running = activeRuns.has(childId)
  // Approval wins over "running": a child waiting on a decision is blocked, and that
  // is the state the parent has to act on.
  const state = pending > 0 ? 'blocked' : (running ? 'running' : 'idle')
  const requestedTurn = Number(turn)
  const explicitTurn = Number.isFinite(requestedTurn) && requestedTurn > 0
    ? Math.trunc(requestedTurn)
    : 0
  const lastTurn = explicitTurn || Number(ledger.turn) || 0
  const diffs = (ledger.checkpointDiffs && typeof ledger.checkpointDiffs === 'object') ? ledger.checkpointDiffs : {}
  // An explicitly requested turn must never fall back to another turn's diff.
  const turnDiff = explicitTurn
    ? (diffs[String(explicitTurn)] || null)
    : (diffs[String(lastTurn)] || ledger.lastCheckpointDiff || null)
  const out = {
    childId,
    state,
    agentId: ledger.agentId || '',
    label: ledger.label || '',
    title: ledger.title || '',
    model: ledger.model || '',
    cwd: ledger.cwd || '',
    turn: lastTurn,
    pendingApproval: pending,
    lastStopReason: ledger.lastStopReason || '',
    lastTurnAt: Number(ledger.lastTurnAt) || 0,
    checkpointPending: Boolean(ledger.checkpointPending),
  }
  if (ledger.worktree && typeof ledger.worktree === 'object') {
    out.worktree = ledger.worktree
    const wtStatus = summarizeWorktreeStatus(ledger.worktree)
    if (wtStatus) out.worktreeStatus = wtStatus
  }
  if (ledger.lastClosingDecision && typeof ledger.lastClosingDecision === 'object') {
    out.lastClosingDecision = ledger.lastClosingDecision
  }
  if (wanted.has('diff') && turnDiff) out.diff = turnDiff
  if (wanted.has('bridge')) {
    try {
      let bridgeSource = ctx?.sessions?.get?.(childId) || null
      if (!bridgeSource) {
        const cold = await readSourceSessionForHandoff(ctx, childId)
        if (Array.isArray(cold?.events) && cold.events.length > 0) bridgeSource = cold.events
      }
      if (bridgeSource) {
        const built = buildContextBridge(bridgeSource, -1, 4000)
        if (built?.hasContent) out.bridge = formatBridgeDigest(built.bridge, { maxTurns: 3 })
      }
    } catch {
      // A missing or unreadable session log only costs the bridge section.
    }
  }
  if (wanted.has('output')) {
    const dir = resolveSessionTurnsDir(dshHomeRoot(), childId, { create: false })
    let target = ''
    if (dir) {
      const direct = lastTurn > 0 ? join(dir, `turn-${lastTurn}-closing.md`) : ''
      if (direct && existsSync(direct)) target = direct
      if (!target && !explicitTurn) {
        try {
          const spillFiles = readdirSync(dir)
            .filter(name => /^turn-\d+-closing\.md$/.test(name))
            .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0))
          if (spillFiles.length > 0) target = join(dir, spillFiles[spillFiles.length - 1])
        } catch {
          target = ''
        }
      }
    }
    if (target && existsSync(target)) {
      try {
        const raw = readFileSync(target, 'utf8')
        out.outputPath = target
        out.outputText = raw.length > 8000 ? raw.slice(0, 8000) : raw
        out.outputTruncated = raw.length > 8000
      } catch {
        out.outputPath = target
      }
    }
  }
  return out
}

export function apply(ctx, config = {}) {
  activeSettlement = normalizeSettlement(config)
  repairStoredSessionLogsOnDisk(ctx)
  const settingsPath = hubSettingsPath()
  const seedAgents = {
    ...buildDefaultSeedAgents(),
    ...(config.agents && typeof config.agents === 'object' ? config.agents : {}),
  }
  const loaded = loadMergedSettings(seedAgents, settingsPath, legacyMirrorSettingsPath())
  const agentsMap = loaded.map
  const deletedSet = loaded.deleted
  let promptDisclosure = loaded.promptDisclosure
  const perAgentDisposers = new Map()

  const reconcileAgentRegistrations = () => {
    const signatureOf = (spec) => `${spec.name || ''}\u0000${spec.model || ''}\u0000${spec.allowResume !== false}`
    for (const [id, disp] of perAgentDisposers.entries()) {
      const spec = agentsMap.get(id)
      if (!spec || spec.enabled === false || disp.sig !== signatureOf(spec)) {
        try { disp.tool?.() } catch {}
        try { disp.cmd?.() } catch {}
        perAgentDisposers.delete(id)
      }
    }
    for (const [id, spec] of agentsMap.entries()) {
      if (spec.enabled === false || RESERVED_TOOL_NAMES.has(id)) continue
      if (perAgentDisposers.has(id)) continue
      const getSpec = () => agentsMap.get(id)
      let toolDisp = () => {}
      let cmdDisp = () => {}
      try {
        toolDisp = registerDirectAgentTool(ctx, id, getSpec, agentsMap)
      } catch (error) {
        ctx.logger?.warn?.(`acp-hub: tool register "${id}" skipped: ${String(error?.message ?? error)}`)
      }
      try {
        cmdDisp = registerDirectAgentCommand(ctx, id, getSpec, agentsMap)
      } catch (error) {
        ctx.logger?.warn?.(`acp-hub: command register "/${id}" skipped: ${String(error?.message ?? error)}`)
      }
      perAgentDisposers.set(id, { tool: toolDisp, cmd: cmdDisp, sig: signatureOf(spec) })
    }
  }

  reconcileAgentRegistrations()

  // Auto-sync DSH desktop model additions/edits/removals (both built-in llm-* and third-party
  // model-provider plugins like dsh-connect-workbuddy) into the `acp` profile, mirror live
  // routes into `subagent-model-selection-settings`, and notify open UI clients via SSE.
  let subagentSyncTimer = null
  const scheduleSubagentSync = (reason = 'auto', delayMs = 800) => {
    if (subagentSyncTimer) clearTimeout(subagentSyncTimer)
    subagentSyncTimer = setTimeout(() => {
      subagentSyncTimer = null
      void syncSubagentAllowedModelsFromHost(ctx, { reason }).catch(() => {})
    }, delayMs)
    subagentSyncTimer?.unref?.()
  }
  const desktopProfileWatcher = watchDesktopModelsSync({
    onSynced: (_res, reason) => {
      invalidateDshAcpModels(reason)
      scheduleSubagentSync(reason, 600)
    },
    logger: ctx.logger,
  })
  scheduleSubagentSync('startup', 2000)
  const stopLlmServiceListener = typeof ctx.on === 'function'
    ? ctx.on('internal/service', (serviceName) => {
      if (serviceName !== 'llm' && serviceName !== 'agentDefaultModel') return
      desktopProfileWatcher.syncNow(`service:${serviceName}`)
      invalidateDshAcpModels(`service:${serviceName}`)
      scheduleSubagentSync(`service:${serviceName}`, 800)
    })
    : null

  ctx.effect(() => () => {
    if (subagentSyncTimer) {
      clearTimeout(subagentSyncTimer)
      subagentSyncTimer = null
    }
    try { desktopProfileWatcher.dispose() } catch {}
    try { stopLlmServiceListener?.() } catch {}
    for (const [, disp] of perAgentDisposers) {
      try { disp.tool?.() } catch {}
      try { disp.cmd?.() } catch {}
    }
    perAgentDisposers.clear()
    clearPendingBatches()
    activeRunCwds.clear()
    activeCwdRuns.clear()
    overlappedRuns.clear()
    for (const [, run] of activeRuns) {
      try { run.cancel('plugin-disposed') } catch {}
    }
    activeRuns.clear()
    for (const [cid] of pendingPermissions) {
      try { cancelAllPendingPermissions(cid) } catch {}
    }
    pendingPermissions.clear()
    closeAllSseSubscribers()
    void hibernateAllWarmSessions('plugin-disposed')
  }, 'acp-hub: cleanup dynamic tools and active ACP children')

  // Single narrow always-visible dispatcher (`delegate_acp`) + on-demand full catalog (`list_acp_agents`)
  ctx.effect(() => ctx.tools.register({
    name: 'delegate_acp',
    description: 'Delegate a self-contained task to an external ACP agent (e.g. zcode, minimax, codebuddy, opencode, codex, claude). Do NOT pass resumeChildId by default: decide per task whether to continue a prior subagent session (pass resumeChildId ONLY when directly iterating on its prior findings/edits and the agent allows continuation) or start a fresh independent subagent session (omit resumeChildId for new topics or clean-slate unbiased review). Asynchronous: end your turn after calling; completion wakes you via notice.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['agent', 'prompt'],
      properties: {
        agent: { type: 'string', description: 'Target ACP agent id.' },
        prompt: { type: 'string', description: 'Complete task instructions (or follow-up prompt when resumeChildId is provided).' },
        resumeChildId: { type: 'string', description: 'Optional childId from a previous run of the same ACP agent ONLY when continuing the same work thread. Omit for fresh independent sessions; forbidden if the agent has allowResume=false.' },
        cwd: { type: 'string', description: 'Optional absolute working directory.' },
        contextMode: {
          type: 'string',
          enum: ['none', 'compact'],
          description: "Optional. 'compact' prepends a deterministic ContextBridge digest of the main session's plan, task state and key files so the child starts oriented. Omit (or 'none') for clean-slate isolation and unbiased review.",
        },
        batchId: {
          type: 'string',
          description: 'Optional fan-in group id. Children that share a batchId wake the parent ONCE with a single aggregated notice instead of one message each; the first result is held for batchWindowMs to collect the rest.',
        },
        batchWindowMs: {
          type: 'number',
          description: 'Optional hold window for batchId fan-in, in milliseconds (default 15000). Ignored without batchId.',
        },
        isolation: {
          type: 'string',
          enum: ['none', 'worktree'],
          description: "Optional. 'worktree' checks out a detached Git worktree under $DSH_HOME/acp-worktrees/ for this child so concurrent writers never collide on the same workspace tree.",
        },
      },
    },
    output: makeActivationOutput('acp', 'ACP Agent', ''),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) throw new Error('delegate_acp requires a calling agent')
      const key = typeof args?.agent === 'string' ? args.agent.trim().toLowerCase() : ''
      const spec = agentsMap.get(key)
      if (!spec) {
        const available = Array.from(agentsMap.values()).filter(a => a.enabled !== false).map(a => a.id)
        throw new Error(`Unknown ACP agent "${key}". Enabled ACP agents: ${available.join(', ') || '(none)'}`)
      }
      if (spec.enabled === false) throw new Error(`ACP agent "${key}" is currently disabled`)
      const task = typeof args?.prompt === 'string' ? args.prompt : ''
      if (!task.trim()) throw new Error('prompt must not be empty')
      const cwd = typeof args?.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : undefined
      const resumeChildId = typeof args?.resumeChildId === 'string' && args.resumeChildId.trim()
        ? args.resumeChildId.trim()
        : undefined
      const batchId = getSettlementPolicy().mode === 'enhanced' && typeof args?.batchId === 'string' && args.batchId.trim()
        ? args.batchId.trim()
        : ''
      // Honour an explicit 0 (no hold) instead of letting `|| 15000` swallow it.
      const rawWindowMs = Number(args?.batchWindowMs)
      const batchWindowMs = Number.isFinite(rawWindowMs) ? Math.max(0, Math.trunc(rawWindowMs)) : 15000
      if (batchId) registerBatchExpectation(batchId, batchWindowMs)
      let started
      try {
        started = await runAcp(parent, ctx, spec, task, key, 'delegate_acp', {
          cwd,
          resumeChildId,
          agentsMap,
          batchId,
          contextMode: args?.contextMode === 'compact' ? 'compact' : 'none',
          isolation: args?.isolation === 'worktree' ? 'worktree' : 'none',
        })
      } catch (startError) {
        // A member that never started must not keep the batch waiting for it.
        if (batchId) releaseBatchExpectation(batchId)
        throw startError
      }
      return {
        kind: 'activation',
        name: started.agentId || key,
        agent: started.agentId || key,
        label: (agentsMap.get(started.agentId || key) || spec).name,
        model: started.model || spec.model || '',
        childId: started.childId,
        parentSessionId: started.parentSessionId,
        startedAt: started.startedAt,
        resumed: started.resumed,
        round: started.round,
      }
    },
  }), 'acp-hub: delegate_acp tool')

  ctx.effect(() => ctx.tools.register({
    name: 'list_acp_agents',
    description: 'Return the full routing catalog of enabled external ACP agents, including their id, display name, pinned model, reasoning effort, permission mode, executable readiness, and complete whenToUse guidance.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['agents'],
        properties: {
          agents: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'name', 'ready', 'allowResume'],
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                model: { type: 'string' },
                reasoning: { type: 'string' },
                mode: { type: 'string' },
                allowResume: { type: 'boolean' },
                whenToUse: { type: 'string' },
                ready: { type: 'boolean' },
              },
            },
          },
        },
      },
      render: (_args, value) => text(
        value.agents.length === 0
          ? 'No enabled ACP agents.'
          : value.agents.map(a => `- ${a.id} (${a.name})${a.model ? ` [${a.model}]` : ''}${a.allowResume === false ? ' [clean-slate only]' : ' [resumable on demand]'}: ${a.whenToUse || 'External ACP agent'}`).join('\n'),
      ),
    },
    isConcurrencySafe: () => true,
    async execute() {
      const list = Array.from(agentsMap.values())
        .filter(spec => spec.enabled !== false)
        .map(spec => ({
          id: spec.id,
          name: spec.name,
          model: spec.model ?? '',
          reasoning: spec.reasoning ?? '',
          mode: spec.mode ?? '',
          allowResume: spec.allowResume !== false,
          whenToUse: spec.whenToUse ?? '',
          ready: Boolean(resolveExecutable(spec.command)),
        }))
      return { agents: list }
    },
  }), 'acp-hub: list_acp_agents tool')

  function stageSessionRouteSwitch(rawChildId, { agentId, model, reasoning, clear = false } = {}) {
    const ledger = lookupContinuationEntry(rawChildId)
    if (!ledger) throw new Error(`未找到该 ACP 会话记录 "${rawChildId}"`)
    const childId = ledger.childId
    const effectiveAgentId = (typeof agentId === 'string' && agentId.trim())
      ? agentId.trim().toLowerCase()
      : ledger.agentId
    const spec = agentsMap.get(effectiveAgentId)
    if (!spec || spec.enabled === false) {
      throw new Error(`ACP 智能体 "${effectiveAgentId}" 不存在或已停用`)
    }
    const isSameEngine = effectiveAgentId === (ledger.agentId || '')
    const nextModel = typeof model === 'string'
      ? model.trim()
      : (isSameEngine ? (ledger.model || '') : (spec.model || ''))
    const nextReasoning = typeof reasoning === 'string'
      ? reasoning.trim()
      : (isSameEngine && nextModel === (ledger.model || '') ? (ledger.reasoning || '') : '')
    const sameAsEffective = !clear
      && isSameEngine
      && nextModel === (ledger.model || '')
      && nextReasoning === (ledger.reasoning || '')
    const nextPending = (clear || sameAsEffective)
      ? null
      : {
        agentId: effectiveAgentId,
        model: nextModel,
        reasoning: nextReasoning,
        requestedAt: Date.now(),
      }
    const immediateApply = Boolean(ledger.standalone && Number(ledger.turn ?? 0) === 0 && !activeRuns.has(childId) && !clear)
    recordContinuationEntry(childId, immediateApply
      ? {
        agentId: effectiveAgentId,
        label: spec.name,
        model: nextModel,
        reasoning: nextReasoning,
        pendingSwitch: null,
      }
      : { pendingSwitch: nextPending })
    const updated = lookupContinuationEntry(childId)
    return {
      childId,
      immediate: immediateApply,
      crossEngine: Boolean(ledger.agentId && ledger.agentId !== effectiveAgentId),
      pendingSwitch: updated?.pendingSwitch ?? null,
      agentId: updated?.agentId ?? effectiveAgentId,
      model: updated?.model ?? nextModel,
      reasoning: updated?.reasoning ?? nextReasoning,
    }
  }

  ctx.effect(() => ctx.tools.register({
    name: 'acp_set_model',
    description: 'Stage an engine/model/reasoning switch on an existing ACP child session (effective on its next prompt). Supports same-engine hot model switch via ACP set_config_option and cross-engine switch (e.g. antigravity <-> dsh-acp) with deterministic ContextBridge handoff.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['childId'],
      properties: {
        childId: { type: 'string', description: 'Target session-acp-* childId (or unambiguous prefix).' },
        agent: { type: 'string', description: 'Optional target ACP agent id (e.g. antigravity, dsh-acp). Defaults to the session current agent.' },
        model: { type: 'string', description: 'Target model id supported by the target ACP agent.' },
        reasoning: { type: 'string', description: 'Optional reasoning / thought_level value (auto-downgraded if unsupported by the target model).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          childId: { type: 'string' },
          agentId: { type: 'string' },
          model: { type: 'string' },
          reasoning: { type: 'string' },
          crossEngine: { type: 'boolean' },
        },
      },
      render: (_args, value) => text(
        `Staged route switch for ${value.childId}: engine=${value.agentId}${value.model ? `, model=${value.model}` : ''}${value.reasoning ? `, reasoning=${value.reasoning}` : ''}${value.crossEngine ? ' (cross-engine ContextBridge handoff on next turn)' : ' (same-engine hot switch on next turn)'}.`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return stageSessionRouteSwitch(args?.childId, {
        agentId: args?.agent,
        model: args?.model,
        reasoning: args?.reasoning,
      })
    },
  }), 'acp-hub: acp_set_model tool')

  ctx.effect(() => ctx.tools.register({
    name: 'acp_delete_session',
    description: 'Delete an ACP child session (stop it, drop pending approvals, remove its ledger row and move persisted history into a 7-day restorable trash under $DSH_HOME/acp-trash). Pass permanent=true only when explicitly asked to destroy irreversibly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['childId'],
      properties: {
        childId: { type: 'string', description: 'Target session-acp-* childId (or unambiguous prefix).' },
        permanent: { type: 'boolean', description: 'Optional. If true, permanently delete without moving to trash (default false).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          childId: { type: 'string' },
          trashed: { type: 'boolean' },
          trashId: { type: 'string' },
          removedLedger: { type: 'boolean' },
          removedDirs: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => text(
        value.trashed
          ? `Moved ACP session ${value.childId} to 7-day trash (${value.trashId}, ${value.removedDirs.length} history dir(s) archived; restorable from ACP Hub).`
          : `Permanently deleted ACP session ${value.childId} (ledger row: ${value.removedLedger ? 'removed' : 'absent'}, ${value.removedDirs.length} history dir(s) removed).`,
      ),
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      return deleteAcpSession(ctx, args?.childId, { permanent: Boolean(args?.permanent) })
    },
  }), 'acp-hub: acp_delete_session tool')

  ctx.effect(() => ctx.tools.register({
    name: 'handoff_to_acp',
    description: 'Hand off the current DSH session into a new standalone ACP session (e.g. antigravity, dsh-acp, codex) carrying a deterministic 6-slot ContextBridge summary of recent turns, plan, task state, key files, and tool outputs. Use when the user asks to transfer or continue the current main session work inside an external ACP agent.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agent: { type: 'string', description: 'Target ACP agent id (defaults to antigravity or first enabled agent).' },
        model: { type: 'string', description: 'Optional target model id.' },
        reasoning: { type: 'string', description: 'Optional reasoning / thought_level value.' },
        prompt: { type: 'string', description: 'Optional opening instruction for the handed-off ACP session.' },
        sourceSessionId: { type: 'string', description: 'Optional DSH session id to bridge from (defaults to the calling session).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          childId: { type: 'string' },
          agentId: { type: 'string' },
          label: { type: 'string' },
          model: { type: 'string' },
          bridgedTurns: { type: 'number' },
          bridgedFiles: { type: 'number' },
          hasBridge: { type: 'boolean' },
        },
      },
      render: (_args, value) => text(
        `Handed off to standalone ACP session ${value.childId} (${value.label}${value.model ? ` · ${value.model}` : ''}; bridged ${value.bridgedTurns} turn(s), ${value.bridgedFiles} key file(s)).`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const sourceSessionId = typeof args?.sourceSessionId === 'string' && args.sourceSessionId.trim()
        ? args.sourceSessionId.trim()
        : (exec?.agent?.session?.id || '')
      return await handoffSessionToAcp(ctx, agentsMap, {
        sourceSessionId,
        agentId: args?.agent || '',
        model: args?.model || '',
        reasoning: args?.reasoning || '',
        prompt: args?.prompt || '',
      })
    },
  }), 'acp-hub: handoff_to_acp tool')

  ctx.effect(() => ctx.tools.register({
    name: 'acp_hibernate',
    description: 'Hibernate a warm ACP session (or "all" idle warm sessions) to free child process memory without losing conversation history; the next message auto-wakes it.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        childId: { type: 'string', description: 'Target session-acp-* id or "all" (default: "all").' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          // Single type only: DSH rejects `type: [...]` arrays at registration time.
          hibernated: { type: 'number', description: 'Number of warm sessions that were hibernated.' },
          skipped: { type: 'number', description: 'Sessions skipped because they were running or awaiting approval.' },
        },
      },
      render: (_args, value) => text(
        `Hibernated ${Number(value?.hibernated ?? 0)} idle warm ACP session(s)`
        + `${value?.skipped ? ` (${value.skipped} active/blocked skipped)` : ''}.`,
      ),
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const target = typeof args?.childId === 'string' && args.childId.trim() ? args.childId.trim() : 'all'
      if (target === 'all') {
        return await hibernateIdleWarmSessions('tool-hibernate-all')
      }
      const ledger = lookupContinuationEntry(target)
      const canonicalId = ledger?.childId || target
      if (activeRuns.has(canonicalId) || hasPendingPermission(canonicalId)) {
        throw new Error(`ACP 会话 "${canonicalId}" 正在运行或等待审批，无法休眠`)
      }
      const done = await hibernateWarmSession(canonicalId, 'tool-hibernate')
      return { hibernated: done ? 1 : 0, skipped: 0 }
    },
  }), 'acp-hub: acp_hibernate tool')

  ctx.effect(() => ctx.tools.register({
    name: 'acp_checkpoints',
    description: 'Inspect recorded hidden Git Ref workspace checkpoints and per-turn file diffs for an ACP session.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['childId'],
      properties: {
        childId: { type: 'string', description: 'Target session-acp-* id (or unambiguous prefix).' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          childId: { type: 'string' },
          gitAvailable: { type: 'boolean' },
          checkpoints: { type: 'array' },
          checkpointDiffs: { type: 'object' },
          // Present only when a capture attempt failed; explains an empty snapshot list.
          diagnostic: { type: 'object' },
          // `type: ['object','null']` is rejected; the key is omitted when absent.
          lastCheckpointDiff: { type: 'object' },
        },
      },
      render: (_args, value) => {
        const pre = (value.checkpoints || []).filter(c => c.stage === 'pre')
        const diag = value.diagnostic
        if (pre.length === 0) {
          return text([
            `No workspace checkpoints recorded for ${value.childId}.`,
            value.gitAvailable === false
              ? 'git: NOT FOUND (set DSH_ACP_GIT to a git executable, or install git)'
              : 'git: found',
            diag
              ? `last capture failed -> reason=${diag.reason} stage=${diag.stage}`
                + `${diag.error ? ` error=${String(diag.error).slice(0, 200)}` : ''}`
                + `${diag.cwd ? ` cwd=${diag.cwd}` : ''}`
              : 'no capture error recorded',
          ].join('\n'))
        }
        return text([
          `Workspace checkpoints for ${value.childId} (${pre.length} turn(s)):`,
          ...pre.map(c => `- Turn ${c.turn}: ${(c.treeSha || '').slice(0, 10)} (${c.ref || ''})`
            + `${c.snapshotMode === 'stash' ? ' [tracked-only]' : ''}`),
          value.lastCheckpointDiff?.changed ? `Latest diff: ${value.lastCheckpointDiff.stat}` : '',
          pre.some(c => c.snapshotMode === 'stash')
            ? 'Note: these snapshots were captured without untracked files (git add -A failed in this workspace).'
            : '',
          pre.find(c => c.snapshotWarning)?.snapshotWarning
            ? `git add reason: ${String(pre.find(c => c.snapshotWarning).snapshotWarning).slice(0, 200)}`
            : '',
        ].filter(Boolean).join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const ledger = lookupContinuationEntry(args?.childId)
      if (!ledger) throw new Error(`未找到该 ACP 会话记录 "${args?.childId || ''}"`)
      // Prefer session-scoped diagnostic so failures never leak across unrelated sessions.
      const diag = lastCheckpointDiagnostic(ledger.childId) || ledger.checkpointDiagnostic || null
      return {
        childId: ledger.childId,
        gitAvailable: Boolean(resolveGitBinary(ledger.cwd || '')),
        checkpoints: Array.isArray(ledger.checkpoints) ? ledger.checkpoints : [],
        checkpointDiffs: ledger.checkpointDiffs || {},
        ...(diag ? { diagnostic: diag } : {}),
        ...(ledger.lastCheckpointDiff && typeof ledger.lastCheckpointDiff === 'object'
          ? { lastCheckpointDiff: ledger.lastCheckpointDiff }
          : {}),
      }
    },
  }), 'acp-hub: acp_checkpoints tool')

  ctx.effect(() => ctx.tools.register({
    name: 'acp_inspect',
    description: 'Pull a structured digest of one ACP child session instead of trusting its closing message: run state, pending approval count, the recorded diff, a ContextBridge summary of what it actually did, and the spilled full report when the closing message was long. Use after a child finishes when the notice is not enough, or while it is still running.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['childId'],
      properties: {
        childId: { type: 'string', description: 'Target session-acp-* id (or unambiguous prefix).' },
        sections: {
          type: 'array',
          description: 'Optional subset to include: status, diff, bridge, output. Defaults to every section.',
          items: { type: 'string', enum: ['status', 'diff', 'bridge', 'output'] },
        },
        turn: { type: 'number', description: 'Optional turn for the diff/output sections; defaults to the latest recorded turn.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          childId: { type: 'string' },
          state: { type: 'string', description: 'running | blocked | idle' },
          agentId: { type: 'string' },
          label: { type: 'string' },
          title: { type: 'string' },
          model: { type: 'string' },
          cwd: { type: 'string' },
          turn: { type: 'number' },
          pendingApproval: { type: 'number' },
          lastStopReason: { type: 'string' },
          lastTurnAt: { type: 'number' },
          checkpointPending: { type: 'boolean' },
          lastClosingDecision: { type: 'object' },
          diff: { type: 'object' },
          bridge: { type: 'string' },
          outputPath: { type: 'string' },
          outputText: { type: 'string' },
          outputTruncated: { type: 'boolean' },
          worktree: { type: 'object' },
          worktreeStatus: { type: 'object' },
        },
      },
      render: (_args, value) => {
        const lines = [
          `${value.label || value.agentId || 'ACP child'} ${value.childId}: ${value.state}`
          + `${value.lastStopReason ? ` (last stop: ${value.lastStopReason})` : ''}`
          + `${value.pendingApproval > 0 ? ` — ${value.pendingApproval} pending approval(s)` : ''}`,
        ]
        if (value.checkpointPending) lines.push('checkpoint: still committing this turn')
        if (value.title) lines.push(`title: ${value.title}`)
        if (value.worktree?.path) {
          lines.push(`worktree: ${value.worktree.path} (base ${(value.worktree.baseSha || '').slice(0, 8)})`)
        }
        if (value.lastClosingDecision) {
          const decision = value.lastClosingDecision
          lines.push(
            `last settlement: busy=${decision.busy} fallback=${decision.fallback}`
            + ` step=${decision.step} toolCalls=${decision.toolCallsInFinalStep}`
            + ` turnToolWork=${decision.turnToolWork} textChars=${decision.textChars}`
            + ` stop=${decision.stop}`,
          )
        }
        if (value.diff?.stat) {
          lines.push(`diff (turn ${value.diff.turn ?? value.turn}): ${value.diff.stat}`)
          for (const file of (value.diff.files || []).slice(0, 8)) lines.push(`  ${file.status} ${file.path}`)
        }
        if (value.bridge) lines.push(value.bridge)
        if (value.outputPath) {
          lines.push(`full closing report: ${value.outputPath}${value.outputTruncated ? ' (preview below)' : ''}`)
        }
        if (value.outputText) lines.push(`--- closing report ---\n${value.outputText}`)
        return text(lines.join('\n'))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return inspectAcpSession(ctx, args?.childId, {
        sections: args?.sections,
        turn: args?.turn,
      })
    },
  }), 'acp-hub: acp_inspect tool')

  ctx.effect(() => ctx.tools.register({
    name: 'handoff_from_acp',
    description: 'Hand off an ACP session back into a native DSH main session (creating a new DSH main session by default, or delivering into an existing targetSessionId), carrying its 6-slot ContextBridge summary, latest diff, and worktree path.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['childId'],
      properties: {
        childId: { type: 'string', description: 'Source session-acp-* id (or unambiguous prefix).' },
        targetSessionId: { type: 'string', description: 'Optional existing DSH main session id to deliver into; omit to create a new native DSH main session. By default it must be the origin or parent session of this ACP child.' },
        allowAnyTarget: { type: 'boolean', description: 'Set true only to deliberately deliver into a session that is neither the origin nor the parent of this ACP child.' },
        prompt: { type: 'string', description: 'Optional follow-up instruction for the receiving DSH main session.' },
        cwd: { type: 'string', description: 'Optional working directory override for the DSH main session.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          mode: { type: 'string' },
          targetSessionId: { type: 'string' },
          createdNew: { type: 'boolean' },
          title: { type: 'string' },
          cwd: { type: 'string' },
          childId: { type: 'string' },
          bridgedTurns: { type: 'number' },
          bridgedFiles: { type: 'number' },
          diffStat: { type: 'string' },
          worktreePath: { type: 'string' },
        },
      },
      render: (_args, value) => text(
        value.targetSessionId
          ? `Handed off ${value.childId} back to DSH session ${value.targetSessionId} (${value.createdNew ? 'new' : 'existing'}, title: "${value.title}", bridged ${value.bridgedTurns} turn(s), ${value.bridgedFiles} file(s)${value.diffStat ? `, diff: ${value.diffStat}` : ''}).`
          : `Prepared return handoff from ${value.childId} (${value.bridgedTurns} turn(s), ${value.bridgedFiles} file(s)).`,
      ),
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      return handoffAcpToDsh(ctx, {
        childId: args?.childId,
        targetSessionId: args?.targetSessionId,
        prompt: args?.prompt,
        cwd: args?.cwd,
        allowAnyTarget: args?.allowAnyTarget === true,
      })
    },
  }), 'acp-hub: handoff_from_acp tool')

  if (typeof ctx.commands?.register === 'function') {
    ctx.effect(() => ctx.commands.register({
      name: 'acp-handoff',
      description: '将当前 DSH 会话上下文一键移交到独立 ACP 会话（用法: /acp-handoff [agentId] [补充说明]）',
      input: { hint: '[agentId] [补充说明]' },
      handler: async ({ rawInput, session, agent }) => {
        const raw = typeof rawInput === 'string' ? rawInput.trim() : ''
        const leadMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(raw)
        let targetAgent = ''
        let prompt = raw
        if (leadMatch && agentsMap.has(leadMatch[1].toLowerCase())) {
          targetAgent = leadMatch[1].toLowerCase()
          prompt = (leadMatch[2] || '').trim()
        }
        const sourceSessionId = session?.id || agent?.session?.id || ''
        try {
          const res = await handoffSessionToAcp(ctx, agentsMap, {
            sourceSessionId,
            agentId: targetAgent,
            prompt,
          })
          return {
            kind: 'success',
            text: `已将当前会话移交至 ${res.label}（${res.childId}，携带 ${res.bridgedTurns} 条历史对话与 ${res.bridgedFiles} 个关键文件），请在侧栏打开查看。`,
          }
        } catch (err) {
          return { kind: 'error', text: `移交失败：${String(err?.message ?? err)}` }
        }
      },
    }), 'acp-hub: /acp-handoff command')

    ctx.effect(() => ctx.commands.register({
      name: 'acp-stop',
      description: '停止正在运行的 ACP 委派子会话（传入 childId 前缀或 all）',
      input: { hint: '<childId | all>' },
      handler: async ({ rawInput }) => {
        const target = typeof rawInput === 'string' ? rawInput.trim() : ''
        if (!target || target === 'all') {
          const count = activeRuns.size
          const retries = cancelPendingQuotaRetry('all', { markError: true })
          if (count === 0 && retries === 0) return { kind: 'success', text: '当前没有正在运行或等待重试的 ACP 子任务。' }
          for (const [, run] of activeRuns) run.cancel('command-stop-all')
          return { kind: 'success', text: `已发送取消信号给 ${count} 个运行中任务${retries > 0 ? `及 ${retries} 个等待重试任务` : ''}。` }
        }
        const hit = Array.from(activeRuns.values()).find(r => r.childId === target || r.childId.startsWith(target))
        const ledgerHit = lookupContinuationEntry(target)
        const cancelledRetry = cancelPendingQuotaRetry(hit?.childId || ledgerHit?.childId || target, { markError: true })
        if (!hit && !cancelledRetry) return { kind: 'error', text: `未找到运行中的子会话 "${target}"` }
        if (hit) hit.cancel('command-stop')
        return { kind: 'success', text: hit ? `已停止 ${hit.label}（${hit.childId}）。` : `已取消等待重试任务（${ledgerHit?.childId || target}）。` }
      },
    }), 'acp-hub: /acp-stop command')
  }

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => promptCtx.systemPrompt.section({
      name: 'acp-hub:agents',
      order: (promptCtx.systemPrompt.getSectionOrder?.('TOOL_SUBAGENT') ?? 50) + 2,
      interpolate: false,
      text: () => buildRoutingPromptText(agentsMap, promptDisclosure),
    }), 'acp-hub: prompt section')
  })

  function serializeAgentForClient(spec) {
    const resolved = resolveExecutable(spec.command)
    return {
      id: spec.id,
      name: spec.name,
      family: inferClientFamily(spec.id, spec),
      enabled: spec.enabled !== false,
      autoLaunch: spec.autoLaunch !== false,
      allowResume: spec.allowResume !== false,
      command: spec.command,
      resolvedCommand: resolved,
      ready: Boolean(resolved),
      args: spec.args ?? [],
      commandLine: formatCommandLine(spec.command, spec.args ?? []),
      mode: spec.mode ?? '',
      modeSource: spec.modeSource ?? '',
      modeConfigId: spec.modeConfigId ?? '',
      permission: spec.permission ?? 'allow',
      cwd: spec.cwd ?? '',
      model: spec.model ?? '',
      reasoning: spec.reasoning ?? '',
      reasoningConfigId: spec.reasoningConfigId ?? '',
      whenToUse: spec.whenToUse ?? '',
      instructions: spec.instructions ?? '',
      forwardMcpIds: spec.forwardMcpIds ?? [],
      extraMcpServers: spec.extraMcpServers ?? [],
      sessionMcpCandidates: buildSessionMcpCandidatesForAgent(spec.id, spec, ctx),
      env: spec.env ?? {},
      activeCount: Array.from(activeRuns.values()).filter(r => r.agentId === spec.id).length,
    }
  }

  function buildPromptBudgetSummary() {
    const rendered = buildRoutingPromptText(agentsMap, promptDisclosure)
    return {
      promptDisclosure,
      chars: rendered.length,
      estimatedTokens: estimateTokensApprox(rendered),
      preview: rendered,
    }
  }

  function buildSessionLiveEntry(cid, rec) {
    const active = activeRuns.get(cid)
    const agentId = active?.agentId ?? rec?.agentId ?? ''
    const spec = agentId ? agentsMap.get(agentId) : undefined
    const turn = Number(rec?.turn ?? 0)
    const allowResume = spec ? spec.allowResume !== false : true
    const canResume = Boolean(spec && spec.enabled !== false && (rec?.standalone || (rec?.canResume && allowResume)))
    const pendingPerm = firstPendingPermission(cid)
    const warm = warmSessions.get(cid)
    const resolvedModel = active?.model
      || rec?.model
      || spec?.model
      || (agentId ? extractEffectiveModelHint(inferClientFamily(agentId, spec), spec?.model, '') : '')
    const resolvedReasoning = active?.reasoning ?? rec?.reasoning ?? spec?.reasoning ?? ''
    const pendingSwitch = rec?.pendingSwitch && typeof rec.pendingSwitch === 'object' ? rec.pendingSwitch : null
    return {
      childId: cid,
      running: Boolean(active),
      parentSessionId: active?.parentSessionId ?? rec?.parentSessionId ?? '',
      handoffFromSessionId: rec?.handoffFromSessionId ?? '',
      forkedFromSessionId: rec?.forkedFromSessionId ?? '',
      quotaRetryPending: pendingQuotaRetryTimers.has(cid),
      quotaRetry: getPendingQuotaRetryInfo(cid),
      lastErrorMessage: rec?.lastErrorMessage ?? '',
      lastContextTokens: Number(rec?.lastContextTokens ?? 0),
      lastContextWindow: Number(rec?.lastContextWindow ?? 0),
      agentId,
      label: active?.label || spec?.name || rec?.label || (agentId || 'ACP'),
      title: rec?.title ?? '',
      model: resolvedModel,
      reasoning: resolvedReasoning,
      pendingSwitch,
      generation: Number(active?.generation ?? rec?.generation ?? 1),
      standalone: Boolean(rec?.standalone),
      cwd: rec?.cwd ?? '',
      worktree: rec?.worktree && typeof rec.worktree === 'object' ? rec.worktree : null,
      location: rec?.location === 'ad-hoc' ? 'ad-hoc' : 'project',
      turn,
      round: active?.round ?? turn,
      startedAt: active?.startedAt ?? null,
      allowResume,
      remoteResumable: Boolean(rec?.canResume || rec?.standalone),
      canResume,
      status: deriveHerdrSessionStatus(cid, active, rec, Boolean(pendingPerm), pendingQuotaRetryTimers.has(cid)),
      warm: Boolean(warm && !warm.disposed),
      hibernated: Boolean(rec?.hibernatedAt) && !warm,
      checkpoints: Array.isArray(rec?.checkpoints) ? rec.checkpoints.slice(-24) : [],
      checkpointDiffs: (rec?.checkpointDiffs && typeof rec.checkpointDiffs === 'object') ? rec.checkpointDiffs : {},
      lastCheckpointDiff: rec?.lastCheckpointDiff ?? null,
      checkpointDiagnostic: lastCheckpointDiagnostic(cid) || rec?.checkpointDiagnostic || null,
      checkpointPending: Boolean(rec?.checkpointPending),
      pendingPermission: pendingPerm
        ? {
          requestId: pendingPerm.requestId,
          toolTitle: pendingPerm.toolTitle,
          toolKind: pendingPerm.toolKind,
          options: pendingPerm.options,
          createdAt: pendingPerm.createdAt,
        }
        : null,
      updatedAt: Number(rec?.updatedAt ?? 0),
    }
  }

  function buildAllSessionsSnapshot(limit = 40) {
    const ledger = readContinuationLedger()
    const entries = Object.entries(ledger)
      .map(([cid, rec]) => buildSessionLiveEntry(cid, rec))
      .sort((a, b) => (Number(b.running) - Number(a.running)) || (b.updatedAt - a.updatedAt))
    return limit > 0 ? entries.slice(0, limit) : entries
  }

  // Cap each SSE response lifetime well below DSH Desktop's 10s update-admission drain
  // (`installDesktopUpdateTaskControl` awaits all in-flight `/api` responses before installing an
  // update — see deepseek-harness#13773). Clients reconnect seamlessly with `?after=<seq>`, so
  // idle rotations do zero work while guaranteeing in-app updates never hit `task inspection timed out`.
  const SSE_MAX_LIFETIME_MS = 5_000

  const routes = [
    {
      path: '/api/acp-hub.events',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request?.url || 'http://acp-hub.invalid/api/acp-hub.events', 'http://acp-hub.invalid')
        const rawAfter = url.searchParams.get('after')
        const afterSeq = rawAfter !== null && /^\d+$/.test(rawAfter) ? Number(rawAfter) : -1
        const rawMaxMs = url.searchParams.get('maxMs')
        const requestedMaxMs = rawMaxMs !== null && /^\d+$/.test(rawMaxMs) ? Number(rawMaxMs) : SSE_MAX_LIFETIME_MS
        const maxLifetimeMs = Math.max(200, Math.min(SSE_MAX_LIFETIME_MS, requestedMaxMs))

        const encoder = new TextEncoder()
        let unsubscribe = null
        let heartbeat = null
        let maxAgeTimer = null
        let closed = false
        let abortCleanup = null
        const stream = new ReadableStream({
          start(controller) {
            const safeSend = (eventName, data) => {
              if (closed) return
              try {
                controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`))
              } catch {
                cleanup()
              }
            }
            const cleanup = () => {
              if (closed) return
              closed = true
              if (maxAgeTimer) {
                clearTimeout(maxAgeTimer)
                maxAgeTimer = null
              }
              if (heartbeat) {
                clearInterval(heartbeat)
                heartbeat = null
              }
              if (unsubscribe) {
                try { unsubscribe() } catch {}
                unsubscribe = null
              }
              if (abortCleanup && request?.signal) {
                try { request.signal.removeEventListener('abort', abortCleanup) } catch {}
                abortCleanup = null
              }
              try { controller.close() } catch {}
            }
            abortCleanup = cleanup
            const initialSeq = getHubEventSeq()
            // Immediate snapshot on first connect or when events occurred during a rotation gap.
            // On an idle rotation reconnect (`after === initialSeq`), skip the redundant snapshot.
            if (afterSeq !== initialSeq) {
              safeSend('snapshot', {
                sessions: buildAllSessionsSnapshot(80),
                activeCount: activeRuns.size,
                seq: initialSeq,
                at: Date.now(),
              })
            }
            unsubscribe = subscribeHubEvents((ev) => {
              if (ev.type === 'close') {
                cleanup()
                return
              }
              const seq = typeof ev.seq === 'number' ? ev.seq : getHubEventSeq()
              // Hub-wide events must reach the client under their own name. Without these
              // branches they fall through to the generic `snapshot` branch below, so the
              // client's `catalog-invalidated` / trash handlers would never fire.
              if (ev.type === 'catalog-invalidated') {
                safeSend('catalog-invalidated', { agentId: ev.agentId, reason: ev.reason, seq, at: ev.at })
                return
              }
              if (ev.type === 'trash-updated' || ev.type === 'session-restored') {
                safeSend(ev.type, {
                  childId: ev.childId,
                  trashId: ev.trashId,
                  purged: ev.purged,
                  seq,
                  at: ev.at,
                })
                return
              }
              if (ev.type === 'session-deleted' && ev.childId) {
                safeSend('session-deleted', { childId: ev.childId, trashed: ev.trashed, trashId: ev.trashId, seq, at: ev.at })
                return
              }
              if (ev.childId) {
                const rec = lookupContinuationEntry(ev.childId)
                if (rec || activeRuns.has(ev.childId)) {
                  safeSend('session', {
                    childId: ev.childId,
                    session: buildSessionLiveEntry(ev.childId, rec),
                    activeCount: activeRuns.size,
                    seq,
                    at: ev.at,
                  })
                  return
                }
              }
              safeSend('snapshot', {
                sessions: buildAllSessionsSnapshot(80),
                activeCount: activeRuns.size,
                seq,
                at: ev.at,
              })
            })
            maxAgeTimer = setTimeout(() => {
              maxAgeTimer = null
              safeSend('rotate', { reason: 'max-age', seq: getHubEventSeq(), at: Date.now() })
              cleanup()
            }, maxLifetimeMs)
            maxAgeTimer.unref?.()
            if (request?.signal) {
              if (request.signal.aborted) cleanup()
              else request.signal.addEventListener('abort', abortCleanup, { once: true })
            }
          },
          cancel() {
            closed = true
            if (maxAgeTimer) {
              clearTimeout(maxAgeTimer)
              maxAgeTimer = null
            }
            if (heartbeat) {
              clearInterval(heartbeat)
              heartbeat = null
            }
            if (unsubscribe) {
              try { unsubscribe() } catch {}
              unsubscribe = null
            }
            if (abortCleanup && request?.signal) {
              try { request.signal.removeEventListener('abort', abortCleanup) } catch {}
              abortCleanup = null
            }
          },
        })
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'x-accel-buffering': 'no',
          },
        })
      },
    },
    {
      path: '/api/acp-hub.handoff',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        try {
          const result = await handoffSessionToAcp(ctx, agentsMap, {
            sourceSessionId: typeof body?.sourceSessionId === 'string' ? body.sourceSessionId : '',
            agentId: typeof body?.agentId === 'string' ? body.agentId : '',
            model: typeof body?.model === 'string' ? body.model : '',
            reasoning: typeof body?.reasoning === 'string' ? body.reasoning : '',
            prompt: typeof body?.prompt === 'string' ? body.prompt : '',
            cwd: typeof body?.cwd === 'string' ? body.cwd : '',
            location: body?.location === 'ad-hoc' ? 'ad-hoc' : 'project',
          })
          const ledger = lookupContinuationEntry(result.childId)
          return jsonResponse(200, {
            ok: true,
            ...result,
            session: buildSessionLiveEntry(result.childId, ledger),
          })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.icon',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const key = (new URL(request.url, 'http://acp-hub.invalid').searchParams.get('id') ?? '').trim().toLowerCase()
        return serveAgentIcon(key, agentsMap)
      },
    },
    {
      path: '/api/acp-hub.state',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => jsonResponse(200, {
        ok: true,
        promptBudget: buildPromptBudgetSummary(),
        agents: Array.from(agentsMap.values()).map(serializeAgentForClient),
        activeRuns: Array.from(activeRuns.values()).map(r => ({
          childId: r.childId,
          parentSessionId: r.parentSessionId,
          agentId: r.agentId,
          label: r.label,
          model: r.model,
          round: r.round,
          startedAt: r.startedAt,
          status: r.status || 'working',
        })),
        recentSessions: buildAllSessionsSnapshot(16),
        trashCount: listTrashedAcpSessions().length,
        hostMcpCandidates: discoverRawHostDshMcpServers(ctx).map(srv => ({
          id: normalizeAcpServerName(srv.name),
          name: srv.name,
          transport: classifyMcpTransport(srv),
          wireType: classifyWireType(srv),
          summary: safeTargetSummary(srv),
          inDshHost: true,
          nativeState: 'absent',
          sourceLabel: srv.source || 'DSH 宿主',
          ready: isRawServerReady(srv),
        })),
      }),
    },
    {
      path: '/api/acp-hub.session',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const rawChildId = (new URL(request.url, 'http://acp-hub.invalid').searchParams.get('childId') ?? '').trim()
        if (!rawChildId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        const ledger = lookupContinuationEntry(rawChildId)
        const canonicalId = ledger?.childId || rawChildId
        return jsonResponse(200, {
          ok: true,
          session: buildSessionLiveEntry(canonicalId, ledger),
        })
      },
    },
    {
      path: '/api/acp-hub.debug-composer',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'POST') {
          try {
            const body = await readJsonBody(request)
            composerDebugLog.push({
              at: Date.now(),
              phase: String(body?.phase ?? 'unknown'),
              childId: String(body?.childId ?? ''),
              error: body?.error ? String(body.error) : '',
              stack: body?.stack ? String(body.stack) : '',
              matchedKeys: Array.isArray(body?.matchedKeys) ? body.matchedKeys.map(String) : [],
            })
            if (composerDebugLog.length > 60) composerDebugLog.splice(0, composerDebugLog.length - 60)
          } catch {}
          return jsonResponse(200, { ok: true })
        }
        return jsonResponse(200, { ok: true, entries: composerDebugLog.slice(-40) })
      },
    },
    {
      path: '/api/acp-hub.create-session',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const agentId = typeof body?.agentId === 'string' ? body.agentId.trim().toLowerCase() : ''
        const spec = agentsMap.get(agentId)
        if (!spec || spec.enabled === false) {
          return jsonResponse(200, { ok: false, error: `ACP 智能体 "${agentId}" 不存在或已停用` })
        }
        const resolvedCommand = resolveExecutable(spec.command)
        if (!resolvedCommand) {
          return jsonResponse(200, { ok: false, error: `找不到可执行命令 "${spec.command}"` })
        }
        const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : (spec.model || '')
        const reasoning = typeof body?.reasoning === 'string' ? body.reasoning.trim() : (spec.reasoning || '')
        const cwd = typeof body?.cwd === 'string' && body.cwd.trim()
          ? body.cwd.trim()
          : (spec.cwd || resolveDefaultWorkspaceCwd(ctx))
        const childId = `session-acp-${randomUUID()}`
        // Vibex-style placement: `project` sessions join the workspace grouping, `ad-hoc`
        // (临时会话) deliberately stay outside any project — usable for one-off runs.
        const location = body?.location === 'ad-hoc' ? 'ad-hoc' : 'project'
        try {
          const agentPreset = await resolveDefaultAgentPresetId(ctx)
          // No synthetic events here. A hand-written welcome turn is not accepted by the
          // DSH projection (the transcript renders the seeded user line but no assistant
          // body), and a zero-event session stays "blank". The first real turn is driven by
          // `/api/acp-hub.followup`, which appends genuine user/assistant events through the
          // same AcpMirrorStream path every working session uses.
          const acquired = await acquireChildSession(ctx, childId, false, {
            cwd,
            title: `${spec.name} 会话`,
            ...(agentPreset ? { agentPreset } : {}),
          }, 0)
          await acquired.persistence?.close?.()
          // Attach only after the header is durable, otherwise the workspace cannot validate its cwd.
          if (location === 'project') await ensureWorkspaceProject(ctx, cwd, childId)
          recordContinuationEntry(childId, {
            remoteSessionId: '',
            remoteSessions: {},
            parentSessionId: '',
            agentId,
            label: spec.name,
            model,
            reasoning,
            pendingSwitch: null,
            generation: 1,
            standalone: true,
            cwd,
            location,
            canResume: true,
            turn: 0,
            unseenDone: false,
            unseenError: false,
          })
          return jsonResponse(200, {
            ok: true,
            childId,
            session: {
              childId,
              running: false,
              agentId,
              label: spec.name,
              model,
              reasoning,
              pendingSwitch: null,
              generation: 1,
              standalone: true,
              status: 'idle',
              warm: false,
              hibernated: false,
              cwd,
              round: 0,
              startedAt: null,
              allowResume: true,
              remoteResumable: true,
              canResume: true,
              parentSessionId: '',
              checkpoints: [],
              lastCheckpointDiff: null,
              pendingPermission: null,
            },
          })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.set-session-route',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const childId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        if (!childId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        try {
          const result = stageSessionRouteSwitch(childId, {
            agentId: body?.agentId,
            model: body?.model,
            reasoning: body?.reasoning,
            clear: Boolean(body?.clear),
          })
          return jsonResponse(200, { ok: true, ...result })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.unified-catalog',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const force = new URL(request.url, 'http://acp-hub.invalid').searchParams.get('refresh') === '1'
        const enabledAgents = Array.from(agentsMap.values()).filter(a => a.enabled !== false)
        const results = await Promise.all(enabledAgents.map(async (spec) => {
          const resolved = resolveExecutable(spec.command)
          if (!resolved) {
            return {
              agentId: spec.id,
              name: spec.name,
              family: inferClientFamily(spec.id, spec),
              ready: false,
              models: [],
              current: spec.model || '',
              reasoning: [],
              reasoningCurrent: spec.reasoning || '',
              error: `未找到命令: ${spec.command}`,
            }
          }
          try {
            const cat = await probeAcpCatalog(ctx, spec, { forceRefresh: force })
            return {
              agentId: spec.id,
              name: spec.name,
              family: inferClientFamily(spec.id, spec),
              ready: true,
              models: Array.isArray(cat.models) ? cat.models : [],
              current: cat.current || spec.model || '',
              reasoning: Array.isArray(cat.reasoning) ? cat.reasoning : [],
              reasoningCurrent: cat.reasoningCurrent || spec.reasoning || '',
              reasoningConfigId: cat.reasoningConfigId || '',
            }
          } catch (error) {
            return {
              agentId: spec.id,
              name: spec.name,
              family: inferClientFamily(spec.id, spec),
              ready: false,
              models: spec.model ? [{ value: spec.model, name: spec.model }] : [],
              current: spec.model || '',
              reasoning: [],
              reasoningCurrent: spec.reasoning || '',
              error: String(error?.message ?? error),
            }
          }
        }))
        return jsonResponse(200, { ok: true, engines: results })
      },
    },
    {
      path: '/api/acp-hub.followup',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const childId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : ''
        const notifyParent = Boolean(body?.notifyParent)
        if (!childId || !prompt) {
          return jsonResponse(200, { ok: false, error: 'childId 和追问内容不能为空' })
        }
        const ledger = lookupContinuationEntry(childId)
        if (!ledger || !ledger.agentId) {
          return jsonResponse(200, { ok: false, error: '未找到该 ACP 子会话的远端续接记录' })
        }
        const targetAgentId = ledger.pendingSwitch?.agentId || ledger.agentId
        const spec = agentsMap.get(targetAgentId)
        if (!spec || spec.enabled === false) {
          return jsonResponse(200, { ok: false, error: `ACP 智能体 "${targetAgentId}" 不存在或已停用（已阻止发送，未回退旧引擎）` })
        }
        if (spec.allowResume === false && !ledger.standalone) {
          return jsonResponse(200, { ok: false, error: `已在配置中关闭 "${spec.name}" 的同子会话续接，禁止在原会话继续追问` })
        }
        try {
          const started = await runAcp(null, ctx, spec, prompt, targetAgentId, targetAgentId, {
            resumeChildId: childId,
            notifyParent,
            agentsMap,
          })
          return jsonResponse(200, { ok: true, started })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.open-source',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const id = typeof body?.id === 'string' ? body.id.trim().toLowerCase() : ''
        const action = typeof body?.action === 'string' ? body.action.trim() : ''
        const targetPath = typeof body?.targetPath === 'string' ? body.targetPath.trim() : ''
        const spec = agentsMap.get(id)
        if (!spec) return jsonResponse(200, { ok: false, error: `未知 ACP 智能体: ${id}` })
        try {
          const result = await openAllowedTrueSource(id, spec, action, targetPath, ctx)
          return jsonResponse(200, { ok: true, ...result })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.presets',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => jsonResponse(200, {
        ok: true,
        presets: PRESET_TEMPLATES.map((tpl) => {
          let resolvedCommand = null
          let matchedCandidate = ''
          for (const candidate of tpl.candidates) {
            const hit = resolveExecutable(candidate)
            if (hit) {
              resolvedCommand = hit
              matchedCandidate = candidate
              break
            }
          }
          const isPlainDshFallback = tpl.id === 'dsh-acp' && (matchedCandidate === 'dsh' || !resolvedCommand)
          const effectiveArgs = isPlainDshFallback ? ['--profile', 'acp'] : (tpl.args ?? [])
          const effectiveEnv = isPlainDshFallback ? {} : (tpl.env ?? {})
          return {
            id: tpl.id,
            name: tpl.name,
            iconKey: tpl.iconKey,
            command: resolvedCommand ?? tpl.candidates[tpl.candidates.length - 1],
            resolvedCommand,
            installed: Boolean(resolvedCommand),
            alreadyAdded: agentsMap.has(tpl.id),
            args: effectiveArgs,
            env: effectiveEnv,
            commandLine: formatCommandLine(resolvedCommand ?? tpl.candidates[tpl.candidates.length - 1], effectiveArgs),
            permission: tpl.permission,
            whenToUse: tpl.whenToUse,
            loginHint: tpl.loginHint,
          }
        }),
      }),
    },
    {
      path: '/api/acp-hub.catalog',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url, 'http://acp-hub.invalid')
        const id = (url.searchParams.get('id') ?? '').trim().toLowerCase()
        const forceRefresh = url.searchParams.get('refresh') === '1'
        const targetModel = (url.searchParams.get('model') ?? '').trim()
        const spec = agentsMap.get(id)
        if (!spec) return jsonResponse(200, { ok: false, error: `未知 ACP 智能体: ${id}` })
        try {
          const catalog = await probeAcpCatalog(ctx, spec, { forceRefresh, targetModel })
          return jsonResponse(200, { ok: true, catalog })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.inspect',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url, 'http://acp-hub.invalid')
        const childId = (url.searchParams.get('childId') ?? '').trim()
        if (childId && !url.searchParams.get('id')) {
          const rawSections = (url.searchParams.get('sections') ?? '').trim()
          const sections = rawSections ? rawSections.split(',').map(s => s.trim()).filter(Boolean) : null
          const turn = Number(url.searchParams.get('turn') ?? 0) || 0
          try {
            const data = await inspectAcpSession(ctx, childId, { sections, turn })
            return jsonResponse(200, { ok: true, inspect: data })
          } catch (error) {
            return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
          }
        }
        const id = (url.searchParams.get('id') ?? '').trim().toLowerCase()
        const spec = agentsMap.get(id)
        if (!spec) return jsonResponse(200, { ok: false, error: `未知 ACP 智能体: ${id}` })
        try {
          const inspection = await inspectExternalAgent(id, spec, ctx)
          return jsonResponse(200, { ok: true, inspection })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.save-settings',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        if (body?.promptDisclosure !== undefined) {
          promptDisclosure = normalizePromptDisclosure(body.promptDisclosure)
        }
        persistSettings(settingsPath, agentsMap, deletedSet, promptDisclosure)
        return jsonResponse(200, { ok: true, promptBudget: buildPromptBudgetSummary() })
      },
    },
    {
      path: '/api/acp-hub.save-agent',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const raw = body?.agent
        const id = typeof raw?.id === 'string' ? raw.id.trim().toLowerCase() : ''
        if (!AGENT_ID_PATTERN.test(id)) {
          return jsonResponse(200, { ok: false, error: 'ID 需以小写字母开头，仅含小写字母、数字和连字符（2–32 字符）' })
        }
        if (RESERVED_TOOL_NAMES.has(id)) {
          return jsonResponse(200, { ok: false, error: `"${id}" 与内置工具重名，请换一个 ID` })
        }
        const existing = agentsMap.get(id)
        const normalized = normalizeAgentEntry(id, raw, existing)
        if (!normalized) {
          return jsonResponse(200, { ok: false, error: '启动命令（command）不能为空' })
        }
        deletedSet.delete(id)
        agentsMap.set(id, normalized)
        persistSettings(settingsPath, agentsMap, deletedSet, promptDisclosure)
        reconcileAgentRegistrations()
        return jsonResponse(200, {
          ok: true,
          agent: serializeAgentForClient(normalized),
          promptBudget: buildPromptBudgetSummary(),
        })
      },
    },
    {
      path: '/api/acp-hub.toggle-agent',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const id = typeof body?.id === 'string' ? body.id.trim().toLowerCase() : ''
        const spec = agentsMap.get(id)
        if (!spec) return jsonResponse(200, { ok: false, error: `未找到智能体 "${id}"` })
        if (typeof body.enabled === 'boolean') spec.enabled = body.enabled
        if (typeof body.autoLaunch === 'boolean') spec.autoLaunch = body.autoLaunch
        if (typeof body.allowResume === 'boolean') spec.allowResume = body.allowResume
        persistSettings(settingsPath, agentsMap, deletedSet, promptDisclosure)
        reconcileAgentRegistrations()
        return jsonResponse(200, {
          ok: true,
          agent: serializeAgentForClient(spec),
          promptBudget: buildPromptBudgetSummary(),
        })
      },
    },
    {
      path: '/api/acp-hub.remove-agent',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const id = typeof body?.id === 'string' ? body.id.trim().toLowerCase() : ''
        if (!agentsMap.has(id)) return jsonResponse(200, { ok: false, error: `未找到智能体 "${id}"` })
        agentsMap.delete(id)
        deletedSet.add(id)
        persistSettings(settingsPath, agentsMap, deletedSet, promptDisclosure)
        reconcileAgentRegistrations()
        return jsonResponse(200, { ok: true, promptBudget: buildPromptBudgetSummary() })
      },
    },
    {
      path: '/api/acp-hub.save',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const incoming = body?.agents
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
          return jsonResponse(200, { ok: false, error: 'agents must be an object' })
        }
        for (const [rawId, raw] of Object.entries(incoming)) {
          const id = String(rawId ?? '').trim().toLowerCase()
          if (!AGENT_ID_PATTERN.test(id) || RESERVED_TOOL_NAMES.has(id)) continue
          const existing = agentsMap.get(id)
          const next = normalizeAgentEntry(id, raw, existing)
          if (next) {
            deletedSet.delete(id)
            agentsMap.set(id, next)
          }
        }
        persistSettings(settingsPath, agentsMap, deletedSet, promptDisclosure)
        reconcileAgentRegistrations()
        return jsonResponse(200, { ok: true, promptBudget: buildPromptBudgetSummary() })
      },
    },
    {
      path: '/api/acp-hub.cancel',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const childId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        if (childId === 'all') {
          let stopped = cancelPendingQuotaRetry('all', { markError: true })
          for (const [, run] of activeRuns) {
            if (run.cancel('ui-cancel-all')) stopped += 1
          }
          return jsonResponse(200, { ok: true, stopped })
        }
        const ledger = lookupContinuationEntry(childId)
        const canonicalId = ledger?.childId || childId
        const cancelledRetry = cancelPendingQuotaRetry(canonicalId, { markError: true })
        const hit = activeRuns.get(canonicalId)
        if (!hit && !cancelledRetry) return jsonResponse(200, { ok: false, error: '该子任务已结束或不存在' })
        if (hit) hit.cancel('ui-cancel')
        return jsonResponse(200, { ok: true, stopped: (hit ? 1 : 0) + cancelledRetry })
      },
    },
    {
      path: '/api/acp-hub.resolve-permission',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const rawChildId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        if (!rawChildId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        const ledger = lookupContinuationEntry(rawChildId)
        const childId = ledger?.childId || rawChildId
        if (body?.rejectAll === true) {
          const cancelled = cancelAllPendingPermissions(childId)
          if (cancelled === 0) return jsonResponse(200, { ok: false, error: '该会话当前没有待审批的权限请求' })
          return jsonResponse(200, { ok: true, resolved: 'cancelled-all', cancelled })
        }
        const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : ''
        const bucket = pendingPermissions.get(childId)
        if (!bucket || bucket.size === 0) {
          return jsonResponse(200, { ok: false, error: '该会话当前没有待审批的权限请求' })
        }
        const entry = requestId ? (bucket.get(requestId) || null) : firstPendingPermission(childId)
        if (!entry) {
          return jsonResponse(200, { ok: false, error: '该权限请求已失效或已被处理（未误操作其它并行请求）' })
        }
        let optionId = typeof body?.optionId === 'string' ? body.optionId.trim() : ''
        const decision = typeof body?.decision === 'string' ? body.decision.trim() : ''
        if (optionId && !entry.options.some(o => o.optionId === optionId)) {
          return jsonResponse(200, { ok: false, error: '无效的权限选项 ID' })
        }
        if (!optionId && decision) {
          if (decision === 'reject') {
            const rejectOpt = entry.options.find(o => o.kind === 'reject_once' || o.kind === 'reject_always')
            optionId = rejectOpt?.optionId || ''
          } else if (decision === 'allow') {
            const allowOpt = entry.options.find(o => o.kind === 'allow_once' || o.kind === 'allow_always')
            if (!allowOpt) {
              return jsonResponse(200, { ok: false, error: '该请求未提供允许选项，请显式选择具体按钮' })
            }
            optionId = allowOpt.optionId
          }
        }
        if (!optionId) {
          resolvePendingPermission(childId, { outcome: 'cancelled', requestId: entry.requestId })
          return jsonResponse(200, { ok: true, resolved: 'cancelled', requestId: entry.requestId })
        }
        resolvePendingPermission(childId, { optionId, requestId: entry.requestId })
        return jsonResponse(200, { ok: true, resolved: 'selected', optionId, requestId: entry.requestId })
      },
    },
    {
      path: '/api/acp-hub.ack-session',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const rawChildId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        if (!rawChildId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        const ledger = lookupContinuationEntry(rawChildId)
        if (!ledger) return jsonResponse(200, { ok: false, error: '未找到该 ACP 会话记录' })
        const canonicalId = ledger.childId
        recordContinuationEntry(canonicalId, { unseenDone: false, unseenError: false })
        return jsonResponse(200, { ok: true, childId: canonicalId, status: 'idle' })
      },
    },
    {
      path: '/api/acp-hub.hibernate',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const rawChildId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        if (rawChildId === 'all') {
          const result = await hibernateIdleWarmSessions('ui-hibernate-all')
          return jsonResponse(200, {
            ok: true,
            hibernated: result.hibernated,
            skipped: result.skipped,
            ...(result.skipped > 0 ? { note: `${result.skipped} 个会话正在运行或等待审批，已跳过` } : {}),
          })
        }
        if (!rawChildId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        const ledger = lookupContinuationEntry(rawChildId)
        const canonicalId = ledger?.childId || rawChildId
        if (activeRuns.has(canonicalId) || hasPendingPermission(canonicalId)) {
          return jsonResponse(200, { ok: false, error: '该会话正在运行或等待审批，无法休眠' })
        }
        const done = await hibernateWarmSession(canonicalId, 'ui-hibernate')
        return jsonResponse(200, { ok: true, childId: canonicalId, hibernated: done })
      },
    },
    {
      path: '/api/acp-hub.checkpoints',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const rawChildId = (new URL(request.url, 'http://acp-hub.invalid').searchParams.get('childId') ?? '').trim()
        if (!rawChildId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        const ledger = lookupContinuationEntry(rawChildId)
        if (!ledger) return jsonResponse(200, { ok: false, error: '未找到该 ACP 会话记录' })
        const canonicalId = ledger.childId
        return jsonResponse(200, {
          ok: true,
          childId: canonicalId,
          cwd: ledger.cwd ?? '',
          checkpoints: Array.isArray(ledger.checkpoints) ? ledger.checkpoints : [],
          checkpointDiffs: (ledger.checkpointDiffs && typeof ledger.checkpointDiffs === 'object') ? ledger.checkpointDiffs : {},
          lastCheckpointDiff: ledger.lastCheckpointDiff ?? null,
          checkpointPending: Boolean(ledger.checkpointPending),
          // Surface checkpoint capability so an empty snapshot list can be explained
          // (missing git) instead of looking like "this turn changed nothing".
          checkpointAvailable: Boolean(resolveGitBinary(ledger.cwd || '')),
          checkpointDiagnostic: lastCheckpointDiagnostic(canonicalId) || ledger.checkpointDiagnostic || null,
          location: ledger.location === 'ad-hoc' ? 'ad-hoc' : 'project',
        })
      },
    },
    {
      path: '/api/acp-hub.restore-checkpoint',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const rawChildId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        const targetTreeSha = typeof body?.treeSha === 'string' ? body.treeSha.trim() : ''
        if (!rawChildId || !targetTreeSha) return jsonResponse(200, { ok: false, error: 'childId 和 treeSha 不能为空' })
        const ledger = lookupContinuationEntry(rawChildId)
        if (!ledger) return jsonResponse(200, { ok: false, error: '未找到该 ACP 会话记录' })
        const canonicalId = ledger.childId
        if (activeRuns.has(canonicalId) || startingRuns.has(canonicalId)) {
          return jsonResponse(200, { ok: false, error: '该会话正在运行，请先停止或等待本轮结束再回滚' })
        }
        // T3 rule: reverting must coordinate workspace state with the provider conversation.
        // ACP agents cannot rewind their own conversation, so rolling the files back to an
        // older turn would leave the agent talking about code that no longer exists.
        const mode = typeof body?.mode === 'string' ? body.mode.trim() : ''
        const requestedTurn = Number.isFinite(Number(body?.turn)) ? Number(body.turn) : null
        const requestedStage = typeof body?.stage === 'string' ? body.stage.trim() : ''
        const checkpoints = Array.isArray(ledger.checkpoints) ? ledger.checkpoints : []
        const shaMatches = checkpoints.filter(c => c.treeSha === targetTreeSha)
        const snapshot = (
          (requestedTurn !== null && requestedStage
            ? shaMatches.find(c => Number(c.turn) === requestedTurn && c.stage === requestedStage)
            : null)
          || (requestedTurn !== null
            ? shaMatches.find(c => Number(c.turn) === requestedTurn)
            : null)
          || [...shaMatches].reverse().find(c => c.stage === 'pre')
          || shaMatches[shaMatches.length - 1]
          || null
        )
        if (!snapshot) {
          return jsonResponse(200, { ok: false, error: '未找到该快照（可能已被清理，仅保留最近 24 条）' })
        }
        const latestTurn = Math.max(
          0,
          ...checkpoints.map(c => Number(c.turn ?? 0)),
          Number(ledger.turn ?? 0),
        )
        const isCurrentTurnSnapshot = Number(snapshot.turn ?? 0) >= latestTurn
        const hasProviderConversation = Boolean(ledger.remoteSessionId)
        if (!isCurrentTurnSnapshot && mode !== 'files-only' && mode !== 'reset-session') {
          return jsonResponse(200, {
            ok: false,
            error: `该快照属于第 ${snapshot.turn ?? '?'} 轮，而会话已进行到第 ${latestTurn} 轮：ACP 引擎无法回退自己的对话，请选择「回滚并重建引擎上下文（推荐）」或「仅回滚文件」。`,
            needsConfirm: true,
            needsFilesOnlyConfirm: true,
            targetTurn: Number(snapshot.turn ?? 0),
            latestTurn,
          })
        }
        const cwd = ledger.cwd || process.cwd()
        const includesUntracked = snapshot.includesUntracked !== false && snapshot.snapshotMode !== 'stash'
        try {
          // Hibernate any warm ACP child BEFORE modifying workspace files so it doesn't hold Windows locks.
          let discardedProviderSession = false
          if (hasProviderConversation && mode !== 'files-only') {
            await hibernateWarmSession(canonicalId, 'checkpoint-restore', { immediate: true })
            discardedProviderSession = true
          }
          const result = await restoreGitCheckpointAsync(cwd, canonicalId, targetTreeSha, {
            includesUntracked,
            snapshot,
          })
          if (discardedProviderSession) {
            const sourceForCutoff = await readSourceSessionForHandoff(ctx, canonicalId)
            let cutoffSeq = -1
            const targetTurnNum = Number(snapshot.turn ?? 0)
            for (let i = 0; i < sourceForCutoff.events.length; i += 1) {
              const ev = sourceForCutoff.events[i]
              const evTurn = Number(ev?.data?.turn ?? ev?.payload?.turn ?? 0)
              const seq = typeof ev?.seq === 'number' ? ev.seq : i
              if (evTurn > 0 && evTurn < targetTurnNum) {
                if (seq > cutoffSeq) cutoffSeq = seq
              }
            }
            recordContinuationEntry(canonicalId, {
              remoteSessionId: '',
              remoteSessions: {},
              generation: Number(ledger.generation ?? 1) + 1,
              restoreCutoffSeq: cutoffSeq,
              restoreNotice: `Workspace files were rolled back to the state before Turn ${targetTurnNum} (tree ${targetTreeSha.slice(0, 10)}). Edits from Turn ${targetTurnNum}..${latestTurn} have been reverted on disk.`,
            })
          }
          recordContinuationEntry(canonicalId, {
            lastRestoreAt: Date.now(),
            lastRestore: { targetTreeSha, targetTurn: Number(snapshot.turn ?? 0), mode: mode || 'coordinated', ...result },
          })
          const untrackedNote = result.preservedUntracked
            ? '（该快照为仅跟踪文件模式，工作区未跟踪文件已保留未被清理）'
            : ''
          return jsonResponse(200, {
            ok: true,
            ...result,
            discardedProviderSession,
            note: (discardedProviderSession
              ? '已回滚文件并重建引擎会话：下一轮将基于回滚后的历史重新交接上下文。'
              : '已回滚文件（模式 files-only）：引擎会保留回滚前的上下文。') + untrackedNote,
          })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.handoff-to-dsh',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const childId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        if (!childId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        try {
          const result = await handoffAcpToDsh(ctx, {
            childId,
            targetSessionId: typeof body?.targetSessionId === 'string' ? body.targetSessionId : '',
            prompt: typeof body?.prompt === 'string' ? body.prompt : '',
            cwd: typeof body?.cwd === 'string' ? body.cwd : '',
            allowAnyTarget: body?.allowAnyTarget === true,
          })
          return jsonResponse(200, { ok: true, ...result })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.inspect-session',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url, 'http://acp-hub.invalid')
        const childId = (url.searchParams.get('childId') ?? '').trim()
        if (!childId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        const rawSections = (url.searchParams.get('sections') ?? '').trim()
        const sections = rawSections ? rawSections.split(',').map(s => s.trim()).filter(Boolean) : null
        const turn = Number(url.searchParams.get('turn') ?? 0) || 0
        try {
          const data = await inspectAcpSession(ctx, childId, { sections, turn })
          return jsonResponse(200, { ok: true, inspect: data })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.trash',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => jsonResponse(200, { ok: true, items: listTrashedAcpSessions() }),
    },
    {
      path: '/api/acp-hub.trash-restore',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const trashId = typeof body?.trashId === 'string' ? body.trashId.trim() : ''
        if (!trashId) return jsonResponse(200, { ok: false, error: 'missing trashId' })
        try {
          const result = await restoreTrashedAcpSession(ctx, trashId)
          return jsonResponse(200, { ok: true, ...result })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.trash-purge',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const trashId = typeof body?.trashId === 'string' ? body.trashId.trim() : ''
        if (!trashId) return jsonResponse(200, { ok: false, error: 'missing trashId' })
        try {
          const result = await purgeTrashedAcpSession(ctx, trashId)
          return jsonResponse(200, { ok: true, ...result })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.delete-session',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        const childId = typeof body?.childId === 'string' ? body.childId.trim() : ''
        if (!childId) return jsonResponse(200, { ok: false, error: 'missing childId' })
        try {
          const result = await deleteAcpSession(ctx, childId, { permanent: Boolean(body?.permanent) })
          return jsonResponse(200, { ok: true, ...result })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.sync-profile',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const result = syncDesktopModelsToAcpProfile()
          const subagent = await syncSubagentAllowedModelsFromHost(ctx, { reason: 'manual' }).catch(() => null)
          return jsonResponse(200, { ok: true, ...result, ...(subagent ? { subagent } : {}) })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.quota',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url, 'http://acp-hub.invalid')
        const agentId = (url.searchParams.get('agent') ?? 'antigravity').trim().toLowerCase() || 'antigravity'
        const forceRefresh = url.searchParams.get('refresh') === '1'
        if (agentId !== 'antigravity') {
          return jsonResponse(200, { ok: false, agentId, error: `暂不支持查询 "${agentId}" 的账号额度` })
        }
        const spec = agentsMap.get('antigravity')
        const binary = (spec?.command ? resolveExecutable(spec.command) : null) || resolveExecutable('agy-auto')
        const env = buildRichEnv(spec?.env || {})
        const result = await quotaService.queryAntigravityQuota(binary, { forceRefresh, env })
        return jsonResponse(200, { agentId: 'antigravity', ...result })
      },
    },
    {
      path: '/api/acp-hub.file-diff',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url, 'http://acp-hub.invalid')
        const rawChildId = (url.searchParams.get('childId') ?? '').trim()
        const filePath = (url.searchParams.get('file') ?? '').trim()
        const reqTurn = Number(url.searchParams.get('turn') ?? 0)
        if (!rawChildId || !filePath) {
          return jsonResponse(200, { ok: false, error: 'childId 和 file 参数不能为空' })
        }
        const ledger = lookupContinuationEntry(rawChildId)
        if (!ledger) return jsonResponse(200, { ok: false, error: '未找到该 ACP 会话记录' })
        const cps = Array.isArray(ledger.checkpoints) ? ledger.checkpoints : []
        const targetTurn = reqTurn > 0
          ? reqTurn
          : Math.max(0, ...cps.filter(c => c.stage === 'post').map(c => Number(c.turn || 0)))
        const preCp = cps.find(c => Number(c.turn) === targetTurn && c.stage === 'pre') || null
        const postCp = cps.find(c => Number(c.turn) === targetTurn && c.stage === 'post') || null
        if (!preCp || !postCp) {
          return jsonResponse(200, { ok: false, error: `未找到第 ${targetTurn || '?'} 轮的 pre/post 快照` })
        }
        const diffRes = await getGitCheckpointFileDiffAsync(
          ledger.cwd || process.cwd(),
          preCp.treeSha,
          postCp.treeSha,
          filePath,
          { preCheckpoint: preCp, postCheckpoint: postCp },
        )
        return jsonResponse(200, { ...diffRes, turn: targetTurn, childId: ledger.childId })
      },
    },
    {
      path: '/api/acp-hub.fork',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        try {
          const result = await forkAcpSession(ctx, agentsMap, {
            sourceChildId: typeof body?.sourceChildId === 'string' ? body.sourceChildId : '',
            agentId: typeof body?.agentId === 'string' ? body.agentId : '',
            model: typeof body?.model === 'string' ? body.model : '',
            reasoning: typeof body?.reasoning === 'string' ? body.reasoning : '',
            prompt: typeof body?.prompt === 'string' ? body.prompt : '',
            isolation: body?.isolation === 'worktree' ? 'worktree' : 'none',
            targetRepo: typeof body?.targetRepo === 'string' ? body.targetRepo : '',
            location: body?.location === 'ad-hoc' ? 'ad-hoc' : 'project',
          })
          const ledger = lookupContinuationEntry(result.childId)
          return jsonResponse(200, {
            ok: true,
            ...result,
            session: buildSessionLiveEntry(result.childId, ledger),
          })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.notifications',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          if (request.method === 'POST') {
            const body = await readJsonBody(request)
            if (typeof body?.webhookUrl === 'string' && body.webhookUrl.trim()) {
              const whCheck = validateHttpUrl(body.webhookUrl, { rejectMetadata: true })
              if (!whCheck.valid) {
                return jsonResponse(200, { ok: false, error: `Webhook URL 无效：${whCheck.reason}` })
              }
            }
            if (typeof body?.webBaseUrl === 'string' && body.webBaseUrl.trim()) {
              const webCheck = validateHttpUrl(body.webBaseUrl, { rejectMetadata: true })
              if (!webCheck.valid) {
                return jsonResponse(200, { ok: false, error: `Web 入口 URL 无效：${webCheck.reason}` })
              }
            }
            const saved = writeHubOpsSettings({ notifications: body })
            return jsonResponse(200, {
              ok: true,
              notifications: saved.notifications,
              recentDeliveries: notifierService.getRecentDeliveries(),
            })
          }
          const cur = readHubOpsSettings()
          return jsonResponse(200, {
            ok: true,
            notifications: cur.notifications,
            recentDeliveries: notifierService.getRecentDeliveries(),
          })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.notifications-test',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => {
        try {
          const res = await notifierService.notifyEvent({
            kind: 'test',
            childId: 'test',
            title: '测试推送连通性',
            agentId: 'acp-hub',
            turn: 1,
            detail: '如果你看到这条消息，说明待审批与任务完成推送已配置成功。',
          })
          return jsonResponse(200, { ok: res.sent, ...res })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.quota-policy',
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          if (request.method === 'POST') {
            const body = await readJsonBody(request)
            const saved = writeHubOpsSettings({ quotaPolicy: body })
            return jsonResponse(200, { ok: true, quotaPolicy: saved.quotaPolicy })
          }
          const cur = readHubOpsSettings()
          const enabledAgents = Array.from(agentsMap.values())
            .filter(a => a.enabled !== false)
            .map(a => ({ id: a.id, name: a.name, model: a.model || '' }))
          return jsonResponse(200, { ok: true, quotaPolicy: cur.quotaPolicy, agents: enabledAgents })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
    {
      path: '/api/acp-hub.unlink-worktree',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const body = await readJsonBody(request)
          const rawPath = typeof body?.worktreePath === 'string' ? body.worktreePath.trim() : ''
          if (!rawPath) return jsonResponse(200, { ok: false, error: 'worktreePath 不能为空' })
          const resolvedTarget = resolve(rawPath)
          if (existsSync(resolvedTarget) && !body?.force) {
            return jsonResponse(200, { ok: false, error: 'Worktree 目录仍存在，拒绝解除账本关联' })
          }
          const targetNorm = resolvedTarget.toLowerCase()
          const targetPrefix = targetNorm.endsWith(sep) ? targetNorm : `${targetNorm}${sep}`
          const isInsideTarget = (p) => {
            if (!p) return false
            const norm = resolve(p).toLowerCase()
            return norm === targetNorm || norm.startsWith(targetPrefix)
          }
          const sessions = readContinuationLedger()
          let updated = 0
          for (const [cid, rec] of Object.entries(sessions)) {
            const wtRoot = rec?.worktree?.worktreeRoot || rec?.worktree?.path || ''
            if (wtRoot && resolve(wtRoot).toLowerCase() === targetNorm) {
              const ownerRepo = rec?.worktree?.ownerRepo || ''
              const sub = rec?.worktree?.relSubdir ? join(ownerRepo, rec.worktree.relSubdir) : ''
              const fallbackCwd = (sub && existsSync(sub)) ? sub : (ownerRepo && existsSync(ownerRepo) ? ownerRepo : '')
              const cwdWasInWt = isInsideTarget(rec.cwd)
              recordContinuationEntry(cid, {
                worktree: null,
                // If ownerRepo also vanished, clear cwd to null so resume falls back cleanly instead of spawning in a deleted dir.
                ...(cwdWasInWt ? { cwd: fallbackCwd || null } : {}),
              }, { preserveUpdatedAt: true })
              updated += 1
            }
          }
          return jsonResponse(200, { ok: true, updated })
        } catch (error) {
          return jsonResponse(200, { ok: false, error: String(error?.message ?? error) })
        }
      },
    },
  ]

  for (const route of routes) {
    ctx.effect(() => ctx.connection.fetch.register(route), `acp-hub: ${route.path}`)
  }
  ctx.effect(() => () => { cancelPendingQuotaRetry('all') }, 'acp-hub: quota retry timers cleanup')
}

export async function runHostContractSmokeTest() {
  const { default: assert } = await import('node:assert/strict')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')

  const createMemorySession = (id) => {
    const events = []
    return {
      id,
      header: { id, createdAt: Date.now() },
      events,
      append(type, payload, opts) {
        const seq = events.length + 1
        events.push({ seq, type, payload, opts })
        return { seq }
      },
    }
  }

  const assertV4Invariants = (events) => {
    const advertisedTools = new Map()
    const startedTools = new Set()
    const completedTools = new Set()
    const assistantMsgSteps = new Set()
    for (const ev of events) {
      if (ev.type === 'assistant/message') {
        const key = `${ev.payload.turn}:${ev.payload.step}`
        assert.equal(assistantMsgSteps.has(key), false, `duplicate assistant/message in ${key}`)
        assistantMsgSteps.add(key)
        for (const blk of ev.payload.message.content || []) {
          if (blk.type === 'tool-call') {
            assert.equal(advertisedTools.has(blk.id), false, `repeated tool-call ${blk.id}`)
            advertisedTools.set(blk.id, {
              turn: ev.payload.turn,
              step: ev.payload.step,
              name: blk.name,
              arguments: blk.arguments,
            })
          }
        }
      } else if (ev.type === 'tool/call') {
        const adv = advertisedTools.get(ev.payload.callId)
        assert.ok(adv, `tool/call ${ev.payload.callId} has no advertised tool lifecycle`)
        assert.equal(adv.turn, ev.payload.turn)
        assert.equal(adv.step, ev.payload.step)
        assert.equal(adv.name, ev.payload.name)
        assert.equal(adv.arguments, ev.payload.arguments)
        assert.equal(startedTools.has(ev.payload.callId), false, `duplicate tool/call ${ev.payload.callId}`)
        startedTools.add(ev.payload.callId)
      } else if (ev.type === 'tool/result') {
        const cid = ev.payload.message.toolCallId
        assert.ok(startedTools.has(cid), `tool/result ${cid} before tool/call`)
        completedTools.add(cid)
      }
    }
    assert.equal(startedTools.size, advertisedTools.size, 'all advertised tools must emit tool/call')
    assert.equal(completedTools.size, startedTools.size, 'all started tools must emit tool/result')
  }

  // 1. Parallel coalescing + straggler deferral + final step answer isolation
  const ctx = { emit() {} }
  const session = createMemorySession('session-acp-contract-1')
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const stream = new AcpMirrorStream(ctx, session, 'glm-test', 1, { provider: 'zcode' })
  const state = { stepText: '', toolResultSeen: false, deferredChunks: [] }
  const advanceToNextStep = () => {
    stream.nextStep()
    state.toolResultSeen = false
    state.stepText = ''
  }
  const flushDeferred = () => {
    if (state.deferredChunks.length === 0 || coordinator.hasPendingOrActiveTools()) return
    if (state.toolResultSeen || stream.stepSettled) advanceToNextStep()
    for (const c of state.deferredChunks.splice(0)) {
      if (c.trackAsAnswer) state.stepText += c.text
      stream.append(c.type, c.text)
    }
  }
  let queue = Promise.resolve()
  const coordinator = createAcpToolCoordinator({
    stream,
    session,
    coalesceMs: 25,
    enqueue: (fn) => { queue = queue.then(fn); return queue },
    onStepSettled: () => { state.stepText = '' },
    onAllStepToolsFinished: ({ advanceStepOnly }) => {
      if (advanceStepOnly) return advanceToNextStep()
      state.toolResultSeen = true
      flushDeferred()
    },
  })

  stream.append('reasoning', 'thinking step 1')
  state.stepText += 'intermediate text'
  stream.append('text', 'intermediate text')
  const r = new AcpToolCallReducer()
  coordinator.onToolUpdate(r.apply({ toolCallId: 'c1', title: 'read', rawInput: { path: 'a.js' } }), false)
  coordinator.onToolUpdate(r.apply({ toolCallId: 'c2', title: 'read', rawInput: { path: 'b.js' } }), false)
  await new Promise(res => setTimeout(res, 60))
  await queue
  assert.equal(stream.step, 1)
  assert.equal(stream.stepSettled, true)
  assert.equal(state.stepText, '')

  // Straggler arrives after Step 1 settled while c1,c2 still open
  coordinator.onToolUpdate(r.apply({ toolCallId: 'c3', title: 'bash', rawInput: { command: 'pwd' } }), false)
  assert.equal(stream.step, 1, 'straggler c3 must defer until step 1 tools finish')

  coordinator.onToolUpdate(r.apply({ toolCallId: 'c1', status: 'completed', rawOutput: 'ok1' }), true)
  coordinator.onToolUpdate(r.apply({ toolCallId: 'c2', status: 'completed', rawOutput: 'ok2' }), true)
  assert.equal(stream.step, 2, 'straggler c3 should promote into step 2')

  coordinator.onToolUpdate(r.apply({ toolCallId: 'c3', status: 'completed', rawOutput: 'ok3' }), true)
  assert.equal(state.toolResultSeen, true)

  advanceToNextStep()
  stream.append('reasoning', 'final reasoning')
  state.stepText += 'final closing answer'
  stream.append('text', 'final closing answer')
  stream.finishAll({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, totalTokens: 30 })
  session.append('step/end', { turn: 1, step: stream.step })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  assertV4Invariants(session.events)
  const msgs = session.events.filter(e => e.type === 'assistant/message')
  const lastMsg = msgs.at(-1)
  assert.equal(lastMsg.payload.step, stream.step)
  assert.ok(lastMsg.payload.message.content.some(b => b.type === 'text' && b.text === 'final closing answer'))
  assert.equal(state.stepText, 'final closing answer')

  // 2. Incomplete tool flush (both unready and active tools)
  const s2 = createMemorySession('session-acp-contract-2')
  s2.append('turn/start', { turn: 1 })
  s2.append('step/start', { turn: 1, step: 1 })
  const st2 = new AcpMirrorStream(ctx, s2, 'minimax-m3', 1, { provider: 'minimax' })
  const c2 = createAcpToolCoordinator({
    stream: st2,
    session: s2,
    coalesceMs: 60,
    onAllStepToolsFinished: ({ advanceStepOnly }) => {
      if (advanceStepOnly) st2.nextStep()
    },
  })
  const r2 = new AcpToolCallReducer()
  c2.onToolUpdate(r2.apply({ toolCallId: 'u1', title: 'bash' }), false)
  c2.onToolUpdate(r2.apply({ toolCallId: 'a1', title: 'glob', rawInput: { pattern: '*.js' } }), false)
  c2.flushAllIncomplete('cancelled')
  st2.append('text', 'aborted cleanly')
  st2.finishAll()
  s2.append('step/end', { turn: 1, step: st2.step })
  s2.append('turn/end', { turn: 1, reason: buildTurnEndReason('aborted') })
  assertV4Invariants(s2.events)

  // 3. MiniMax SQLite usage normalization & no-double-count guard
  const consumed = new Set([10])
  const rows = [
    { id: 10, model: 'minimax-m3.1-flash', ts: 1, input_tokens: 100, output_tokens: 20, cache_read_tokens: 500, cache_write_tokens: 0, reasoning_tokens: 0 },
    { id: 11, model: 'minimax-m3.1-flash', ts: 2, input_tokens: 250, output_tokens: 80, cache_read_tokens: 1000, cache_write_tokens: 0, reasoning_tokens: 5 },
  ]
  const stepRes = consumeNewSqliteStepUsage('minimax', 'mvs_test123', consumed, () => rows)
  assert.equal(stepRes.rowCount, 1)
  assert.equal(stepRes.usage.inputTokens, 250)
  assert.equal(stepRes.usage.cacheReadTokens, 1000)
  assert.equal(stepRes.usage.outputTokens, 80)
  assert.equal(stepRes.usage.totalTokens, 1330)
  assert.equal(stepRes.route.model, 'minimax-m3.1-flash')

  const noDoubleCount = await resolveTurnTokenUsage(
    'minimax',
    'mvs_test123',
    consumed,
    { used: 99999 },
    { used: 99999, size: 512000 },
    { priorSqliteRowsConsumed: 1, queryFn: () => rows },
  )
  assert.equal(noDoubleCount.usage, undefined)

  // 4. parseCommandLine / formatCommandLine round-trip & edge cases
  const cases = [
    ['zcode-acp', []],
    ['/usr/local/bin/mcode', ['acp']],
    ['/path/with space/my agent', ['--prefix', '', 'a"b', 'c\\d']],
  ]
  for (const [cmd, args] of cases) {
    const line = formatCommandLine(cmd, args)
    assert.deepEqual(parseCommandLine(line), { command: cmd, args })
  }
  assert.deepEqual(parseCommandLine('cmd\\'), { command: 'cmd\\', args: [] })
  assert.deepEqual(parseCommandLine('   '), { command: '', args: [] })

  // 5. parseCordisPatchMcpEntries + buildSessionMcpCandidatesForAgent + wire compliance + zero secret leaks
  const scratch = mkdtempSync(join(tmpdir(), 'acp-hub-contract-'))
  try {
    const { writeFileSync, chmodSync } = await import('node:fs')
    const binPath = join(scratch, process.platform === 'win32' ? 'dummy-mcp.cmd' : 'dummy-mcp')
    writeFileSync(binPath, process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n')
    chmodSync(binPath, 0o755)
    const patchFile = join(scratch, 'cordis.patch.yml')
    writeFileSync(patchFile, [
      '- insert:',
      '    - id: mcp-chrome',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: agent-in-chrome',
      '        transport: stdio',
      `        command: '${binPath}'`,
      '        args: []',
      '- insert:',
      '    - id: mcp-mem',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: ai-memory',
      '        transport: stdio',
      `        command: '${binPath}'`,
      '        args:',
      '          [',
      '            "mcp-bridge",',
      '            "--data-dir",',
      '            "/tmp/mem"',
      '          ]',
      '        env: { SECRET_KEY: "super-secret" }',
      '- insert:',
      '    - id: mcp-magpie',
      '      name: "@deepseek-ai/dsh-mcp-client"',
      '      config:',
      '        serverName: magpie',
      '        transport: streamable-http',
      '        url: "http://127.0.0.1:3425/mcp/magpie/hub/dsh?token=secret123"',
      '        headers: { Authorization: "Bearer tok-xyz" }',
    ].join('\n'))
    const parsedHost = parseCordisPatchMcpEntries(readFileSync(patchFile, 'utf8'))
    assert.equal(parsedHost.length, 3)

    const fakeHome = join(scratch, 'home')
    mkdirSync(join(fakeHome, '.zcode', 'cli'), { recursive: true })
    writeFileSync(join(fakeHome, '.zcode', 'cli', 'config.json'), JSON.stringify({
      mcpServers: {
        'agent-in-chrome': { command: binPath, args: [], enabled: true },
        'exa': { type: 'streamable-http', url: 'https://mcp.exa.ai/mcp?exaApiKey=secret999', headers: { Authorization: 'Bearer hide' }, enabled: false },
        'on-mac': { command: binPath, args: ['--fast'], env: { API_KEY: 'hidden' }, disabled: true },
      },
    }))

    const specZ = {
      id: 'zcode',
      name: 'ZCode',
      command: binPath,
      args: [],
      forwardMcpIds: ['agent-in-chrome', 'exa', 'on-mac', 'ai-memory'],
    }
    const candidates = buildSessionMcpCandidatesForAgent('zcode', specZ, null, { homeDir: fakeHome, patchPath: patchFile })
    const serialized = JSON.stringify(candidates)
    assert.equal(serialized.includes('secret999'), false, 'query secret must be redacted')
    assert.equal(serialized.includes('super-secret'), false, 'env secret must not serialize')
    assert.equal(serialized.includes('tok-xyz'), false, 'header secret must not serialize')
    assert.equal(candidates.find(c => c.id === 'agent-in-chrome')?.nativeState, 'enabled')
    assert.equal(candidates.find(c => c.id === 'exa')?.nativeState, 'disabled')
    assert.equal(candidates.find(c => c.id === 'ai-memory')?.nativeState, 'absent')

    const wire = buildSessionMcpServers(specZ, {}, null, { homeDir: fakeHome, patchPath: patchFile })
    assert.equal(wire.some(s => s.name === 'agent-in-chrome'), false, 'natively enabled MCP must be skipped')
    const exaWire = wire.find(s => s.name === 'exa')
    assert.equal(exaWire?.type, 'http')
    const onMacWire = wire.find(s => s.name === 'on-mac')
    assert.equal('type' in onMacWire, false, 'stdio wire server must not have type property')
    assert.equal(onMacWire.command, binPath)

    // 6. safeAppendEvent & legacy migration test
    const badSess = { append() { throw new Error('schema mismatch') } }
    assert.equal(safeAppendEvent(badSess, 'subagent/descriptor', {}, undefined, null), null)

    const legPath = join(scratch, 'acp-mirror.json')
    const newPath = join(scratch, 'acp-hub.json')
    writeFileSync(legPath, JSON.stringify({ version: 3, promptDisclosure: 'compact', agents: { custom: { command: '/bin/sh', args: [] } }, deleted: [] }))
    const loadedLegacy = loadMergedSettings({}, newPath, legPath)
    assert.ok(loadedLegacy.map.has('custom'), 'legacy settings must migrate seamlessly')

    // 7. Context window resolution, chunk extraction, usage+finish frames & monotonic revisions across turns
    assert.equal(resolveAgentContextWindow('minimax', 'magpie/auto/minimax-m3.1-flash'), 1_000_000)
    assert.equal(resolveAgentContextWindow('minimax', 'magpie/auto/claude-sonnet-4'), 200_000)
    assert.equal(resolveAgentContextWindow('minimax', 'minimax-m3.1-flash'), 512_000)

    assert.equal(extractAcpChunkText('plain'), 'plain')
    assert.equal(extractAcpChunkText({ type: 'text', text: 'hello' }), 'hello')
    assert.equal(extractAcpChunkText({ type: 'thinking', text: 'thought' }), 'thought')
    assert.equal(extractAcpChunkText({ text: 'bare' }), 'bare')
    assert.equal(extractAcpChunkText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'ab')
    assert.equal(extractAcpChunkText({ type: 'image', text: 'ignored' }), '')

    const emittedFrames = []
    const streamCtx = {
      emit(evt, data) {
        if (evt === 'agent/assistant-stream') emittedFrames.push(data.frame)
      },
    }
    const multiSession = createMemorySession(`session-acp-contract-multi-${Date.now()}`)
    multiSession.append('subagent/descriptor', { version: 3, mode: 'one-shot', provider: 'acp-hub', label: 'MiniMax' })
    multiSession.append('turn/start', { turn: 1 })
    multiSession.append('request/context', { contextWindow: 1_000_000 })
    multiSession.append('step/start', { turn: 1, step: 1 })

    const sTurn1 = new AcpMirrorStream(streamCtx, multiSession, 'magpie/auto/minimax-m3.1-flash', 1, { provider: 'minimax' })
    sTurn1.tool({ toolCallId: 'tc-1', title: 'bash', rawInput: { cmd: 'ls' } })
    sTurn1.nextStep()
    sTurn1.append('text', 'Turn 1 answer')
    sTurn1.finishAll({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, totalTokens: 150 })
    multiSession.append('step/end', { turn: 1, step: sTurn1.step })
    multiSession.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    const t1Chunks = emittedFrames.filter(f => f.type === 'chunk').map(f => f.chunk)
    assert.ok(t1Chunks.some(c => c.type === 'finish' && c.reason?.kind === 'tool-calls'), 'tool step must emit tool-calls finish chunk')
    assert.ok(t1Chunks.some(c => c.type === 'usage' && c.usage?.totalTokens === 150), 'final step must emit usage chunk')
    assert.ok(t1Chunks.some(c => c.type === 'finish' && c.reason?.kind === 'stop'), 'final step must emit stop finish chunk')

    const lastTurn1Rev = emittedFrames.at(-1).revision
    const framesBeforeTurn2 = emittedFrames.length

    multiSession.append('turn/start', { turn: 2 })
    multiSession.append('step/start', { turn: 2, step: 1 })
    const sTurn2 = new AcpMirrorStream(streamCtx, multiSession, 'magpie/auto/minimax-m3.1-flash', 2, { provider: 'minimax' })
    sTurn2.append('text', 'Turn 2 answer')
    sTurn2.finishAll({ inputTokens: 200, outputTokens: 40, cacheReadTokens: 50, totalTokens: 290 })
    multiSession.append('step/end', { turn: 2, step: sTurn2.step })
    multiSession.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

    assert.equal(emittedFrames[framesBeforeTurn2].type, 'start')
    assert.equal(emittedFrames[framesBeforeTurn2].revision, lastTurn1Rev + 1, 'Turn 2 start revision must continue monotonically')
    for (let i = 0; i < emittedFrames.length; i += 1) {
      assert.equal(emittedFrames[i].revision, i + 1, `frame ${i} revision must be strictly sequential`)
    }
    const descIdx = multiSession.events.findIndex(e => e.type === 'subagent/descriptor')
    const turnIdx = multiSession.events.findIndex(e => e.type === 'turn/start')
    assert.ok(descIdx >= 0 && turnIdx > descIdx, 'subagent/descriptor must precede turn/start')

    // 8. Grouped model flattening, ContextBridge 6-slot projection + incremental cursor,
    //    T3 lazy reasoning downgrade, and Cindy pendingSwitch planning
    const groupedFlat = flattenModelConfigOptions([
      {
        group: 'deepseek-account',
        name: 'DeepSeek Account',
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
        ],
      },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    ])
    assert.equal(groupedFlat.length, 3)
    assert.equal(groupedFlat[0].group, 'deepseek-account')
    assert.equal(groupedFlat[0].groupName, 'DeepSeek Account')
    assert.equal(groupedFlat[2].value, 'gemini-4-carbon')

    const bridgeEvents = [
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'Inspect src/app.ts and fix bug' }] } },
      { seq: 2, type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ file_path: 'src/app.ts' }) } },
      { seq: 3, type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'Found NPE at line 42' }], isError: false } } },
      { seq: 4, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'secret chain of thought' }, { type: 'text', text: 'Fixed NPE in src/app.ts.' }] } } },
      { seq: 5, type: 'user/message', data: { content: [{ type: 'text', text: 'Now add unit tests' }] } },
    ]
    const fullBridge = buildContextBridge(bridgeEvents, 0, 20_000)
    assert.equal(fullBridge.hasContent, true)
    assert.equal(fullBridge.throughSeq, 5)
    assert.ok(fullBridge.bridge.keyFiles.some(f => f.includes('src/app.ts')))
    const renderedBridge = formatContextBridgePrefix(fullBridge.bridge, { fromEngine: 'antigravity', toEngine: 'dsh-acp' })
    assert.ok(renderedBridge.includes('ACP_HUB_CONTEXT_BRIDGE_BEGIN'))
    assert.ok(!renderedBridge.includes('secret chain of thought'), 'reasoning must not leak into ContextBridge')

    const deltaBridge = buildContextBridge(bridgeEvents, 4, 20_000)
    assert.equal(deltaBridge.bridge.recentTurns.length, 1)
    assert.equal(deltaBridge.bridge.recentTurns[0].text, 'Now add unit tests')

    const setCalls = []
    const mockAgent = {
      async request(method, params) {
        setCalls.push({ method, params })
        return {
          configOptions: [
            { id: 'model', category: 'model', currentValue: params.value, options: [] },
            { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
          ],
        }
      },
    }
    const selRes = await applyAcpSelection(
      {},
      mockAgent,
      'sess-1',
      { model: 'gemini-4-carbon', reasoning: 'xhigh' },
      [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [] }],
    )
    assert.equal(selRes.effectiveModel, 'gemini-4-carbon')
    assert.equal(selRes.effectiveReasoning, 'high', 'unsupported xhigh must lazy-downgrade without throwing')
    assert.equal(setCalls.length, 1, 'must not send unsupported reasoning option over wire')

    // Failing model setConfigOption must fall back to initial currentValue rather than lying
    const failModelAgent = {
      async request() {
        throw new Error('model not allowed')
      },
    }
    const failSelRes = await applyAcpSelection(
      {},
      failModelAgent,
      'sess-fail',
      { model: 'non-existent-model' },
      [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [] }],
    )
    assert.equal(failSelRes.effectiveModel, 'gemini-4-neon', 'failed setConfigOption must report actual currentValue')
    assert.ok(failSelRes.modelSwitchError.includes('model not allowed'), 'failed setConfigOption must surface modelSwitchError')
    assert.equal(failSelRes.requestedModel, 'non-existent-model')

    // 0-based SessionSeq & maxSeq cutoff & most-recent 8 keyFiles
    const zeroBasedEvents = [
      { seq: 0, type: 'user/message', data: { content: [{ type: 'text', text: 'Turn 0 prompt' }] } },
      { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Turn 0 reply' }] } } },
      { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'Turn 1 prompt (already appended)' }] } },
    ]
    const cutoffBridge = buildContextBridge(zeroBasedEvents, -1, 20_000, 1)
    assert.equal(cutoffBridge.bridge.recentTurns.length, 2, 'maxSeq=1 must exclude seq=2 current turn prompt')
    assert.equal(cutoffBridge.throughSeq, 1)
    const afterZeroBridge = buildContextBridge(zeroBasedEvents, 0, 20_000, 1)
    assert.equal(afterZeroBridge.bridge.recentTurns.length, 1, 'fromSeq=0 must skip seq=0 event')
    assert.equal(afterZeroBridge.bridge.recentTurns[0].text, 'Turn 0 reply')

    const parsedWinCmd = parseCommandLine('C:\\Users\\Li\\agy.exe acp --flag')
    assert.equal(parsedWinCmd.command, 'C:\\Users\\Li\\agy.exe')
    assert.deepEqual(parsedWinCmd.args, ['acp', '--flag'])

    const testAgentsMap = new Map([
      ['antigravity', { id: 'antigravity', name: 'Antigravity', enabled: true, model: 'gemini-4-neon' }],
      ['dsh-acp', { id: 'dsh-acp', name: 'DSH-ACP', enabled: true, model: '["deepseek-account","deepseek-flash"]' }],
      ['disabled-agent', { id: 'disabled-agent', name: 'Disabled', enabled: false }],
    ])
    const crossPlan = planSessionRouteSwitch(
      {
        agentId: 'antigravity',
        model: 'gemini-4-neon',
        generation: 2,
        pendingSwitch: { agentId: 'dsh-acp', model: '["qwen-token-plan","qwen4-max"]', reasoning: 'high' },
      },
      'antigravity',
      testAgentsMap.get('antigravity'),
      testAgentsMap,
    )
    assert.equal(crossPlan.isCrossEngine, true)
    assert.equal(crossPlan.targetAgentKey, 'dsh-acp')
    assert.equal(crossPlan.nextGeneration, 3)
    const defaultResetPlan = planSessionRouteSwitch(
      {
        agentId: 'antigravity',
        model: 'gemini-4-carbon',
        reasoning: 'low',
        generation: 1,
        pendingSwitch: { agentId: 'antigravity', model: '', reasoning: '' },
      },
      'antigravity',
      testAgentsMap.get('antigravity'),
      testAgentsMap,
    )
    assert.equal(defaultResetPlan.effectiveSpec.model, 'gemini-4-neon', 'explicit empty pendingSwitch.model must switch back to agent default model')
    assert.equal(defaultResetPlan.isModelOrReasoningSwitch, true)
    assert.throws(() => planSessionRouteSwitch(
      { agentId: 'antigravity', pendingSwitch: { agentId: 'disabled-agent', model: '' } },
      'antigravity',
      testAgentsMap.get('antigravity'),
      testAgentsMap,
    ), /已停用/)

    // 9. P1: Herdr 5-state machine precedence & transitions (+ `unknown` when unobservable)
    assert.equal(deriveHerdrSessionStatus('c1', null, { unseenDone: true, turn: 1, lastStopReason: 'completed' }, false), 'done')
    assert.equal(deriveHerdrSessionStatus('c1', null, { unseenDone: true }, true), 'blocked', 'pending permission outranks done')
    assert.equal(
      deriveHerdrSessionStatus('c1', { status: 'blocked' }, null, false),
      'blocked',
    )
    assert.equal(deriveHerdrSessionStatus('c1', { status: 'working' }, { unseenDone: true }, false), 'working')
    assert.equal(deriveHerdrSessionStatus('c1', null, { lastStopReason: 'error', unseenError: true, turn: 1 }, false), 'error')
    assert.equal(deriveHerdrSessionStatus('c1', null, { lastStopReason: 'error', unseenError: false, turn: 1 }, false), 'idle')
    assert.equal(deriveHerdrSessionStatus('c1', null, { lastStopReason: 'error', unseenError: false, turn: 1 }, false, true), 'retrying', 'explicit hasPendingQuotaRetry => retrying')
    assert.equal(deriveHerdrSessionStatus('c1', null, { lastStopReason: 'completed', turn: 2 }, false), 'idle')
    // Unobservable states must NOT be reported as idle.
    assert.equal(deriveHerdrSessionStatus('c1', null, null, false), 'unknown', 'no ledger record => unknown')
    assert.equal(deriveHerdrSessionStatus('c1', null, { turn: 0 }, false), 'unknown', 'never ran a turn => unknown')
    assert.equal(deriveHerdrSessionStatus('c1', null, { turn: 1 }, false), 'unknown', 'turn recorded but never settled => unknown')

    // 10. P1: Hidden Git Ref checkpoints operate without touching the user's real index or branch
    const repoDir = join(scratch, 'checkpoint-repo')
    mkdirSync(repoDir, { recursive: true })
    const gitBinForTest = resolveGitBinary()
    // The DSH sandbox blocks piped child stdio (EPERM) in some shells; detect that and
    // assert graceful degradation instead of pretending the checkpoint path ran.
    const canSpawnGit = (() => {
      if (!gitBinForTest) return false
      try {
        runGitSync(gitBinForTest, ['--version'], repoDir)
        return true
      } catch {
        return false
      }
    })()
    if (!canSpawnGit) {
      // Graceful degradation: an unavailable/unspawnable git must yield null, never throw.
      assert.equal(captureGitCheckpoint(repoDir, 'session-acp-cp-test', 1, 'pre'), null)
      assert.throws(
        () => restoreGitCheckpoint(repoDir, 'session-acp-cp-test', 'f'.repeat(40)),
        /回滚失败|未找到 git|无效/,
        'restore must fail loudly with a meaningful message when git cannot run',
      )
    } else {
      const gitIn = (args) => runGitSync(gitBinForTest, args, repoDir)
      gitIn(['init', '-q'])
      gitIn(['config', 'user.email', 'test@local'])
      gitIn(['config', 'user.name', 'test'])
      writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
      gitIn(['add', '-A'])
      gitIn(['commit', '-q', '-m', 'init'])
      const headBefore = gitIn(['rev-parse', 'HEAD'])
      const branchBefore = gitIn(['rev-parse', '--abbrev-ref', 'HEAD'])

      const pre = captureGitCheckpoint(repoDir, 'session-acp-cp-test', 1, 'pre')
      assert.ok(pre && pre.treeSha, 'pre checkpoint must capture a tree')

      writeFileSync(join(repoDir, 'a.txt'), 'v2 changed\n', 'utf8')
      writeFileSync(join(repoDir, 'b.txt'), 'new file\n', 'utf8')

      const post = captureGitCheckpoint(repoDir, 'session-acp-cp-test', 1, 'post')
      assert.ok(post && post.treeSha, 'post checkpoint must capture a tree')
      assert.notEqual(pre.treeSha, post.treeSha)

      const diff = summarizeGitCheckpointDiff(repoDir, pre.treeSha, post.treeSha)
      assert.equal(diff.changed, true)
      assert.ok(diff.files.some(f => f.path === 'a.txt'))
      assert.ok(diff.files.some(f => f.path === 'b.txt'))

      // The real branch, HEAD, and index must be untouched by checkpointing
      assert.equal(gitIn(['rev-parse', 'HEAD']), headBefore, 'HEAD must not move')
      assert.equal(gitIn(['rev-parse', '--abbrev-ref', 'HEAD']), branchBefore, 'branch must not change')
      assert.equal(gitIn(['diff', '--cached', '--name-only']), '', 'checkpoint staging must not stage entries into the real index')
      assert.equal(gitIn(['status', '--porcelain']).includes('?? b.txt'), true, 'untracked file must remain untracked in the real index')

      // Restore the pre-turn tree and verify contents roll back + a backup ref exists
      const restored = restoreGitCheckpoint(repoDir, 'session-acp-cp-test', pre.treeSha, { includesUntracked: true })
      assert.equal(readFileSync(join(repoDir, 'a.txt'), 'utf8').trim(), 'v1')
      assert.equal(existsSync(join(repoDir, 'b.txt')), false, 'restore must remove files created after the checkpoint')
      assert.ok(restored.backupRef.includes('before-restore'))

      // Restore back to `post` (which included untracked `b.txt`) — must NOT wipe `b.txt`
      restoreGitCheckpoint(repoDir, 'session-acp-cp-test', post.treeSha, { includesUntracked: true })
      assert.equal(existsSync(join(repoDir, 'b.txt')), true, 'restore with GIT_INDEX_FILE must preserve untracked files that existed in the snapshot')

      // Stash-mode restore (`includesUntracked: false`) must restore tracked `a.txt` without deleting untracked `b.txt`
      const stashRestore = restoreGitCheckpoint(repoDir, 'session-acp-cp-test', pre.treeSha, { includesUntracked: false })
      assert.equal(stashRestore.preservedUntracked, true)
      assert.equal(readFileSync(join(repoDir, 'a.txt'), 'utf8').trim(), 'v1')
      assert.equal(existsSync(join(repoDir, 'b.txt')), true, 'tracked-only restore must never run git clean and wipe untracked files')

      // Hidden refs live under refs/dsh-acp-hub/ and never pollute refs/heads/
      const refList = gitIn(['for-each-ref', '--format=%(refname)', 'refs/dsh-acp-hub'])
      assert.ok(refList.includes('refs/dsh-acp-hub/checkpoints/'), 'checkpoints must use hidden refs namespace')
      const branchRefs = gitIn(['for-each-ref', '--format=%(refname)', 'refs/heads'])
      assert.equal(branchRefs.split(/\r?\n/).filter(Boolean).length, 1, 'only the original branch may exist')
    }

    // 10b. Deterministic checkpoint-service contract (runs even in sandboxes where real git cannot spawn):
    //      verifies disposable index lives inside resolvedGitDir (not os.tmpdir) and clean -fd safety.
    const mockRepoDir = join(scratch, 'mock-cp-repo')
    const mockGitDir = join(mockRepoDir, '.git')
    mkdirSync(mockGitDir, { recursive: true })
    writeFileSync(join(mockGitDir, 'index'), 'fake-index', 'utf8')
    const recordedGitCalls = []
    const treeA = '1'.repeat(40)
    const commitA = '2'.repeat(40)
    const mockCpSvc = createCheckpointService(
      () => 'mock-git',
      () => {},
      (_bin, args, _cwd, extraEnv = {}) => {
        recordedGitCalls.push({ args, extraEnv })
        if (args[0] === 'rev-parse' && args[1] === '--git-dir') return '.git'
        if (args[0] === 'write-tree') return treeA
        if (args[0] === 'commit-tree') return commitA
        return ''
      },
    )
    const mockPre = mockCpSvc.captureGitCheckpoint(mockRepoDir, 'session-acp-mock', 1, 'pre')
    assert.equal(mockPre?.snapshotMode, 'index')
    assert.equal(mockPre?.includesUntracked, true)
    const addCall = recordedGitCalls.find(c => c.args.includes('add'))
    assert.ok(addCall?.extraEnv?.GIT_INDEX_FILE?.startsWith(mockGitDir), 'temp index must live inside resolvedGitDir, not os.tmpdir()')
    assert.ok(addCall?.args.includes('core.safecrlf=false'), 'git add must silence CRLF warning chatter')

    recordedGitCalls.length = 0
    const mockIdxRestore = mockCpSvc.restoreGitCheckpoint(mockRepoDir, 'session-acp-mock', treeA, { includesUntracked: true })
    assert.equal(mockIdxRestore.preservedUntracked, false)
    const readTreeCall = recordedGitCalls.find(c => c.args[0] === 'read-tree')
    const cleanCall = recordedGitCalls.find(c => c.args[0] === 'clean')
    assert.ok(readTreeCall?.extraEnv?.GIT_INDEX_FILE?.startsWith(mockGitDir), 'restore temp index must live inside resolvedGitDir')
    assert.equal(cleanCall?.extraEnv?.GIT_INDEX_FILE, readTreeCall?.extraEnv?.GIT_INDEX_FILE, 'git clean -fd must use the same GIT_INDEX_FILE as read-tree')

    recordedGitCalls.length = 0
    const mockStashRestore = mockCpSvc.restoreGitCheckpoint(mockRepoDir, 'session-acp-mock', treeA, { includesUntracked: false })
    assert.equal(mockStashRestore.preservedUntracked, true)
    assert.equal(recordedGitCalls.some(c => c.args[0] === 'clean'), false, 'tracked-only restore must NEVER invoke git clean')

    // Tracked-only snapshots are blind to new files. The diff must say so instead of
    // claiming "no files changed" when the work happened in untracked files.
    const partialSame = summarizeGitCheckpointDiff(mockRepoDir, treeA, treeA, { untrackedExcluded: true })
    assert.equal(partialSame.changed, false)
    assert.equal(partialSame.partial, true)
    assert.match(partialSame.stat, /未跟踪/)
    const plainSame = summarizeGitCheckpointDiff(mockRepoDir, treeA, treeA)
    assert.equal(plainSame.partial, undefined)
    assert.equal(plainSame.stat, '无文件变更')

    // 11. A freshly created standalone session carries NO synthetic events: the first real
    //     turn must come from `followup` (real user+assistant events through AcpMirrorStream).
    //     A hand-written welcome turn is rejected by the DSH projection: it renders the user
    //     line but no assistant body ("只有标题，下面空白").
    const blankSession = createMemorySession('session-acp-blank')
    assert.equal(blankSession.events.length, 0, 'create-session must not seed fake events')
    assert.equal(computeNextTurnAndRepairOpenTail(blankSession, 0), 1,
      'the first real prompt on a fresh standalone session must be turn 1')

    let permResolvedWith = null
    pendingPermissionEntries('session-acp-perm-test').set('req-1', {
      requestId: 'req-1',
      childId: 'session-acp-perm-test',
      agentId: 'dsh-acp',
      toolTitle: 'Write file',
      toolKind: 'edit',
      options: [
        { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
      ],
      createdAt: Date.now(),
      timer: null,
      resolve: (value) => { permResolvedWith = value },
    })
    activeRuns.set('session-acp-perm-test', { childId: 'session-acp-perm-test', status: 'blocked' })
    assert.equal(hasPendingPermission('session-acp-perm-test'), true)
    assert.equal(resolvePendingPermission('session-acp-perm-test', { optionId: 'opt-allow' }), true)
    assert.deepEqual(permResolvedWith, { outcome: { outcome: 'selected', optionId: 'opt-allow' } })
    assert.equal(hasPendingPermission('session-acp-perm-test'), false)
    assert.equal(activeRuns.get('session-acp-perm-test').status, 'working')
    activeRuns.delete('session-acp-perm-test')
    assert.equal(resolvePendingPermission('session-acp-does-not-exist', { optionId: 'x' }), false)

    // 12. P1: parallel approvals on one session must not overwrite each other
    const resolvedParallel = []
    const bucket = pendingPermissionEntries('session-acp-parallel')
    for (const rid of ['r1', 'r2', 'r3']) {
      bucket.set(rid, {
        requestId: rid,
        childId: 'session-acp-parallel',
        options: [{ optionId: `opt-${rid}`, kind: 'allow_once' }],
        timer: null,
        resolve: (v) => resolvedParallel.push({ rid, v }),
      })
    }
    assert.equal(bucket.size, 3, 'three parallel approvals must coexist')
    activeRuns.set('session-acp-parallel', { childId: 'session-acp-parallel', status: 'blocked' })
    resolvePendingPermission('session-acp-parallel', { requestId: 'r2', optionId: 'opt-r2' })
    assert.equal(resolvedParallel.length, 1)
    assert.equal(resolvedParallel[0].rid, 'r2', 'explicit requestId must resolve exactly that request')
    assert.equal(bucket.size, 2)
    assert.equal(activeRuns.get('session-acp-parallel').status, 'blocked', 'still blocked while other approvals pending')
    // Teardown path resolves whatever is left without leaking
    assert.equal(cancelAllPendingPermissions('session-acp-parallel'), 2)
    assert.equal(hasPendingPermission('session-acp-parallel'), false)
    assert.equal(activeRuns.get('session-acp-parallel').status, 'working')
    activeRuns.delete('session-acp-parallel')
    assert.equal(cancelAllPendingPermissions('session-acp-never-pending'), 0)

    // 13. P1: YAML profile sync must not swallow neighbouring patch ops or nested ids
    const profileRoot = join(scratch, 'profile-sync')
    mkdirSync(join(profileRoot, 'profiles', 'desktop'), { recursive: true })
    mkdirSync(join(profileRoot, 'profiles', 'acp'), { recursive: true })
    const desktopYml = [
      '# desktop patch',
      '- override:',
      '  id: llm-pi-ai   # trailing comment must be tolerated',
      '  config:',
      '    providers:',
      '      google:',
      '        apiKey: A',
      '- override:',
      '  id: llm-deepseek',
      '  config:',
      '    model: deepseek-v4-pro',
      '- override:',
      '  id: llm-unrelated',
      '  config:',
      '    keep: true',
    ].join('\n')
    const acpYml = [
      '# acp patch',
      '- override:',
      '  id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      google:',
      '        apiKey: OLD',
      '- remove:',
      '  id: llm-obsolete',
      '- override:',
      '  id: llm-unrelated',
      '  config:',
      '    keep: true',
    ].join('\n')
    writeFileSync(join(profileRoot, 'profiles', 'desktop', 'cordis.patch.yml'), desktopYml, 'utf8')
    writeFileSync(join(profileRoot, 'profiles', 'acp', 'cordis.patch.yml'), acpYml, 'utf8')
    const syncRes = syncDesktopModelsToAcpProfile(profileRoot)
    assert.equal(syncRes.synced, true, 'llm-pi-ai must be found despite a trailing YAML comment')
    const rewrittenAcp = readFileSync(join(profileRoot, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8')
    assert.ok(rewrittenAcp.includes('apiKey: A'), 'desktop model config must be copied in')
    assert.ok(!rewrittenAcp.includes('apiKey: OLD'), 'stale acp value must be replaced')
    assert.ok(rewrittenAcp.includes('- remove:') && rewrittenAcp.includes('llm-obsolete'),
      'neighbouring - remove: item must survive, not be swallowed')
    assert.ok(rewrittenAcp.includes('llm-deepseek'), 'missing target must be appended from desktop')
    assert.ok(rewrittenAcp.includes('llm-unrelated'), 'unrelated rows must be preserved')
    assert.ok(rewrittenAcp.startsWith('# acp patch'), 'file preamble comment must be preserved')
    // A second run must be a no-op (idempotent)
    const secondRun = syncDesktopModelsToAcpProfile(profileRoot)
    assert.equal(secondRun.changed, false, 'sync must be idempotent')

    // 13b. Real DSH shorthand patch format (`- id: llm-pi-ai` on column 0, no `- override:` wrapper)
    const shorthandRoot = join(scratch, 'profile-sync-shorthand')
    mkdirSync(join(shorthandRoot, 'profiles', 'desktop'), { recursive: true })
    mkdirSync(join(shorthandRoot, 'profiles', 'acp'), { recursive: true })
    writeFileSync(join(shorthandRoot, 'profiles', 'desktop', 'cordis.patch.yml'), [
      '- id: ui-chat',
      '  name: "@deepseek-ai/dsh-client-ui-chat"',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      google:',
      '        apiKeyEnv: GEMINI_API_KEY_NEW',
      '# desktop-only trailing comment',
      '- id: llm-deepseek',
      '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
      '  config:',
      '    models: [deepseek-v4]',
    ].join('\n'), 'utf8')
    writeFileSync(join(shorthandRoot, 'profiles', 'acp', 'cordis.patch.yml'), [
      '- id: acp',
      '  config:',
      '    model: deepseek-flash',
      '# keep this acp header comment',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      google:',
      '        apiKeyEnv: GEMINI_API_KEY_OLD',
    ].join('\n'), 'utf8')
    const shortRes = syncDesktopModelsToAcpProfile(shorthandRoot)
    assert.equal(shortRes.synced, true, 'shorthand `- id: llm-pi-ai` format must sync')
    assert.equal(shortRes.changed, true)
    assert.deepEqual(shortRes.syncedIds, ['llm-pi-ai', 'llm-deepseek'])
    const rewrittenShort = readFileSync(join(shorthandRoot, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8')
    assert.ok(rewrittenShort.includes('GEMINI_API_KEY_NEW'))
    assert.ok(!rewrittenShort.includes('GEMINI_API_KEY_OLD'))
    assert.ok(rewrittenShort.includes('deepseek-v4'), 'missing llm-deepseek must be appended')
    assert.ok(rewrittenShort.includes('# keep this acp header comment'), 'acp header comment must survive')
    assert.ok(!rewrittenShort.includes('# desktop-only trailing comment'), 'desktop trailing comment must not bleed into acp')
    assert.equal(syncDesktopModelsToAcpProfile(shorthandRoot).changed, false, 'shorthand sync must be idempotent')

    // 13c. Antigravity official CLI `/usage` JSON + TSV parsing, TTL caching, in-flight dedupe, stale fallback
    const sampleAgyJson = JSON.stringify({
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\t57%\t2026-12-01T03:20:24Z\nGemini Models\tFive Hour Limit Remaining\t54%\t2026-11-25T14:22:19Z\n',
      command: {
        name: 'usage',
        data: {
          description: 'Shared 5h and weekly limits.',
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini 4 Neon, Carbon',
              buckets: [
                { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.5682, reset_time: '2026-12-01T03:20:24Z' },
                { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.541, reset_time: '2026-11-25T14:22:19Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: 'claude-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2026-11-25T17:27:02Z' },
              ],
            },
          ],
        },
      },
    })
    const parsedJsonQuota = parseAntigravityQuotaOutput(sampleAgyJson)
    assert.equal(parsedJsonQuota?.groups.length, 2)
    assert.equal(parsedJsonQuota.groups[0].buckets[0].window, '5h', '5h bucket must sort ahead of weekly')
    assert.equal(parsedJsonQuota.groups[0].buckets[0].remainingPercent, 54)
    assert.equal(parsedJsonQuota.groups[0].buckets[1].remainingPercent, 57)

    const parsedTsvQuota = parseAntigravityQuotaOutput(
      'Gemini Models\tWeekly Limit Remaining\t42%\t2026-12-01T03:20:24Z\nGemini Models\tFive Hour Limit Remaining\t18%\t2026-11-25T14:22:19Z\n',
    )
    assert.equal(parsedTsvQuota?.groups[0]?.buckets.length, 2)
    assert.equal(parsedTsvQuota.groups[0].buckets.find(b => b.window === '5h')?.remainingPercent, 18)

    // Real T3 Antigravity CLI shape: JSON envelope WITHOUT `command.data.groups`,
    // carrying the quota table as a tab-separated `response` string.
    const parsedResponseTsv = parseAntigravityQuotaOutput(JSON.stringify({
      conversation_id: '',
      status: 'SUCCESS',
      response: 'Gemini Models\tWeekly Limit Remaining\t56%\t2026-12-01T03:20:24Z\n'
        + 'Gemini Models\tFive Hour Limit Remaining\t52%\t2026-11-25T14:22:19Z\n'
        + 'Claude and GPT models\tWeekly Limit Remaining\t99%\t2026-11-30T09:28:41Z\n'
        + 'Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-11-25T17:57:25Z\n',
      command: { name: 'usage' },
    }))
    assert.equal(parsedResponseTsv?.groups.length, 2)
    assert.equal(parsedResponseTsv.groups[0].buckets[0].window, '5h')
    assert.equal(parsedResponseTsv.groups[0].buckets[0].remainingPercent, 52)
    assert.equal(parsedResponseTsv.groups[1].buckets.find(b => b.window === 'weekly')?.remainingPercent, 99)

    // Forward compatibility: accept a direct `remaining_percent` field when the CLI
    // switches away from 0..1 `remaining_fraction`.
    const parsedPctQuota = parseAntigravityQuotaOutput(JSON.stringify({
      command: {
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [{ id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_percent: 37 }],
          }],
        },
      },
    }))
    assert.equal(parsedPctQuota?.groups[0]?.buckets[0]?.remainingPercent, 37)

    // A non-zero CLI exit can still carry a valid payload on stdout (log-write errors).
    const salvageSvc = createQuotaService({
      runCli: async () => {
        const err = new Error('failed to redirect log output')
        err.stdout = sampleAgyJson
        throw err
      },
    })
    const salvagedQuota = await salvageSvc.queryAntigravityQuota('agy-mock')
    assert.equal(salvagedQuota.ok, true, 'valid stdout must survive a non-zero CLI exit')
    assert.equal(salvagedQuota.recovered, true)
    assert.equal(salvagedQuota.groups.length, 2)
    assert.ok(salvagedQuota.warning.includes('log output'))

    let cliCallCount = 0
    let failNextCli = false
    const testQuotaSvc = createQuotaService({
      ttlMs: 60_000,
      runCli: async () => {
        cliCallCount += 1
        await new Promise(res => setTimeout(res, 15))
        if (failNextCli) throw new Error('network timeout')
        return { stdout: sampleAgyJson, stderr: '' }
      },
    })
    const [q1, q2] = await Promise.all([
      testQuotaSvc.queryAntigravityQuota('agy-mock'),
      testQuotaSvc.queryAntigravityQuota('agy-mock'),
    ])
    assert.equal(cliCallCount, 1, 'concurrent quota probes must coalesce into a single CLI spawn')
    assert.equal(q1.ok, true)
    assert.equal(q2.groups.length, 2)
    const qCached = await testQuotaSvc.queryAntigravityQuota('agy-mock')
    assert.equal(cliCallCount, 1, 'TTL cache must avoid re-spawning CLI')
    assert.equal(qCached.cached, true)
    failNextCli = true
    const qStale = await testQuotaSvc.queryAntigravityQuota('agy-mock', { forceRefresh: true })
    assert.equal(cliCallCount, 2)
    assert.equal(qStale.ok, true, 'failed refresh must retain last good quota bars')
    assert.equal(qStale.stale, true)
    assert.ok(qStale.error.includes('network timeout'))

    // 14. Auto-title derivation, SSE hub pub/sub, and main-session -> ACP ContextBridge handoff
    assert.equal(deriveSessionTitleFromPrompt('   修复输入框TDZ报错。然后再检查一下布局  '), '修复输入框TDZ报错')
    assert.equal(deriveSessionTitleFromPrompt('   ', '默认标题'), '默认标题')
    const titledSession = createMemorySession('session-acp-title-test')
    const committedTitle = applySessionAutoTitle({}, titledSession, '帮我排查登录接口 500 错误')
    assert.equal(committedTitle, '帮我排查登录接口 500 错误')
    assert.ok(titledSession.events.some(e => e.type === 'session/title' && e.payload?.title === '帮我排查登录接口 500 错误'))

    const receivedSse = []
    const unsubSse = subscribeHubEvents(ev => receivedSse.push(ev))
    emitHubEvent('session', { childId: 'session-acp-sse-1' })
    assert.equal(receivedSse.length, 1)
    assert.equal(receivedSse[0].childId, 'session-acp-sse-1')
    unsubSse()
    emitHubEvent('session', { childId: 'session-acp-sse-2' })
    assert.equal(receivedSse.length, 1, 'unsubscribed SSE listener must not receive further events')

    const sourceMainSession = {
      id: 'session-main-handoff-1',
      header: { id: 'session-main-handoff-1', cwd: scratch },
      snapshotEvents: () => [
        { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '分析 dsh-acp-hub 的 SSE 方案' }] } },
        { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已确认 http-bridge 支持 ReadableStream 流式推送。' }] } } },
      ],
    }
    const createdMockSessions = new Map([[sourceMainSession.id, sourceMainSession]])
    let capturedHandoffRun = null
    const mockHandoffCtx = {
      sessions: {
        get: id => createdMockSessions.get(id),
        prepare: (id, opts) => {
          const s = createMemorySession(id)
          s.header = { ...s.header, ...(opts?.meta || {}) }
          createdMockSessions.set(id, s)
          return s
        },
        enter() {},
        announce() {},
        async flush() {},
      },
      get(svc) {
        if (svc === 'agentPresets') return { async resolve() { return { id: 'standard' } } }
        return undefined
      },
    }
    const handoffAgents = new Map([
      ['antigravity', { id: 'antigravity', name: 'Google Antigravity', enabled: true, command: binPath, args: [], model: 'gemini-4-neon' }],
    ])
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(scratch, 'dsh-home-test')
    try {
      const handoffOut = await handoffSessionToAcp(mockHandoffCtx, handoffAgents, {
        sourceSessionId: sourceMainSession.id,
        agentId: 'antigravity',
        prompt: '继续落地 SSE 推送',
        runAcpFn: async (_p, _c, spec, rawPrompt, agentKey, toolName, opts) => {
          capturedHandoffRun = { spec, rawPrompt, agentKey, toolName, opts }
          return { childId: opts.resumeChildId, agentId: agentKey, model: spec.model, reasoning: '', round: 1 }
        },
      })
      assert.equal(handoffOut.hasBridge, true, 'handoff must extract ContextBridge from main DSH session')
      assert.equal(handoffOut.bridgedTurns, 2)
      assert.ok(capturedHandoffRun?.opts?.initialBridge?.hasContent)
      assert.equal(capturedHandoffRun.rawPrompt, '继续落地 SSE 推送')
      assert.equal(createdMockSessions.get(handoffOut.childId)?.header?.agentPreset, 'standard', 'handed-off session must carry default agentPreset')
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
