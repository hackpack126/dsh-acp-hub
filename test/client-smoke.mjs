/**
 * Headless Client Render, Hook-Parity & Lifecycle Smoke Test for dsh-acp-hub.
 * Catches TDZ errors, Rules-of-Hooks mismatches, missing slot registrations,
 * and leaked style/SSE resources without requiring a full browser runtime.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))
const clientPath = join(rootDir, 'client.js')

let hookCounter = 0
const countHook = () => { hookCounter += 1 }

const reactStub = {
  Fragment: Symbol('Fragment'),
  Component: class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
  },
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useState(init) {
    countHook()
    return [typeof init === 'function' ? init() : init, () => {}]
  },
  useEffect() { countHook() },
  useRef(v) {
    countHook()
    return { current: v }
  },
  useMemo(fn) {
    countHook()
    return fn()
  },
  useCallback(fn) {
    countHook()
    return fn
  },
}

let loaded = null
const sandbox = {
  window: {
    __ModuleLoader__: { load(def) { loaded = def } },
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
  },
  document: {
    head: {
      children: [],
      appendChild(el) {
        this.children.push(el)
        el.parentNode = this
      },
      removeChild(el) {
        this.children = this.children.filter(x => x !== el)
      },
    },
    body: {},
    getElementById(id) {
      return sandbox.document.head.children.find(c => c.id === id) || null
    },
    createElement(tag) {
      return { tag, id: '', textContent: '', parentNode: null }
    },
  },
  fetch: async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, agents: [], engines: [], session: null }),
    body: null,
  }),
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  Date,
  Math,
  JSON,
  Map,
  Set,
  Array,
  Object,
  String,
  Number,
  Boolean,
  RegExp,
  Error,
  Promise,
  Symbol,
  URL,
  encodeURIComponent,
  decodeURIComponent,
}

const code = readFileSync(clientPath, 'utf8')
vm.runInNewContext(code, sandbox, { filename: 'client.js' })
assert.ok(loaded && typeof loaded.factory === 'function', 'client.js must register module factory')

const plugin = loaded.factory((id) => {
  if (id === 'react') return reactStub
  if (id === 'react-dom') return { createPortal: el => el }
  throw new Error(`unexpected require: ${id}`)
})

const T = plugin.__testing
assert.ok(T.AcpSubagentComposer, 'AcpSubagentComposer exported')
assert.ok(T.AcpAgentCall, 'AcpAgentCall exported')
assert.ok(T.AcpInspectDrawer, 'AcpInspectDrawer exported')
assert.equal(typeof T.refreshHostSessionsList, 'function', 'refreshHostSessionsList exported')
assert.ok(T.SidebarSessionLeading, 'SidebarSessionLeading exported')
assert.ok(T.SidebarSessionTrailing, 'SidebarSessionTrailing exported')
assert.ok(T.ConversationHeaderUtility, 'ConversationHeaderUtility exported')
assert.ok(T.AcpRightConsoleTab, 'AcpRightConsoleTab exported')
assert.ok(T.AcpRightConsoleTitle, 'AcpRightConsoleTitle exported')
assert.ok(T.AcpTurnCheckpointTail, 'AcpTurnCheckpointTail exported')

// 1. Verify apply(ctx) registers every expected native DSH slot + right sidebar tab type
const registeredSlots = []
const registeredRightTabs = []
const effects = []
const events = []
const mockCtx = {
  effect(fn, label) {
    const disp = typeof fn === 'function' ? fn() : null
    effects.push({ label, disp })
    return disp
  },
  on(evt, fn) {
    events.push({ evt, fn })
    return () => {}
  },
  locale: { register: () => () => {} },
  slots: {
    inject(_name, fn) { fn() },
    register(opts, comp) {
      registeredSlots.push({ name: opts.name, id: opts.id, key: opts.key, priority: opts.priority, comp })
      return () => {}
    },
  },
  get(svc) {
    if (svc === 'sidebarRightTabs') {
      return {
        register(def) {
          registeredRightTabs.push(def)
          return () => {}
        },
      }
    }
    return null
  },
}

plugin.apply(mockCtx)
assert.ok(sandbox.document.getElementById('dsh-acp-hub-styles'), 'styles must be injected')
assert.equal(registeredRightTabs.length, 1, 'must register right sidebar tab definition')
assert.equal(registeredRightTabs[0].kind, 'acp-hub-console')

const slotNames = new Set(registeredSlots.map(s => s.name))
for (const expected of [
  'main',
  'sidebar.panellist',
  'sidebar.session.row.leading',
  'sidebar.session.row.trailing',
  'conversation.session.header.utilities',
  'conversation.chat.turnTail',
  'sidebar.right.pane.tab',
  'sidebar.right.pane.tab.title',
  'conversation.composer',
  'tool.call.toolview',
]) {
  assert.ok(slotNames.has(expected), `missing expected slot registration: ${expected}`)
}
assert.ok(events.some(e => e.evt === 'workspace/archive-notice'), 'must hook workspace/archive-notice')

// 2. Seed a rich live session into hubLiveStore
const sampleSession = {
  childId: 'session-acp-test-1',
  parentSessionId: 'session-main-1',
  handoffFromSessionId: 'session-main-1',
  agentId: 'antigravity',
  label: 'Google Antigravity',
  title: '排查 SSE 推送与右侧控制台',
  model: 'gemini-4-neon',
  reasoning: 'high',
  round: 2,
  turn: 2,
  running: true,
  warm: true,
  status: 'blocked',
  standalone: true,
  canResume: true,
  allowResume: true,
  pendingPermission: {
    requestId: 'p1',
    toolTitle: 'Write foo.js',
    toolKind: 'edit',
    options: [{ optionId: 'o1', name: 'Allow', kind: 'allow_once' }],
  },
  checkpoints: [
    { turn: 1, stage: 'pre', treeSha: 'a'.repeat(40), createdAt: Date.now() - 10_000 },
    { turn: 2, stage: 'pre', treeSha: 'b'.repeat(40), createdAt: Date.now() },
  ],
  checkpointDiffs: {
    1: { turn: 1, changed: true, stat: '2 files changed', files: [{ status: 'M', path: 'index.js' }, { status: 'A', path: 'lib/sse-hub.js' }] },
  },
  lastCheckpointDiff: { turn: 1, changed: true, stat: '2 files changed', files: [{ status: 'M', path: 'index.js' }] },
  worktree: {
    path: 'C:/tmp/acp-worktrees/test-1',
    worktreeRoot: 'C:/tmp/acp-worktrees/test-1',
    repoRoot: 'C:/tmp/repo',
    baseSha: 'a'.repeat(40),
  },
}
T.hubLiveStore.upsert(sampleSession)

// 3. Verify AcpSubagentComposer Hook-count parity between running/blocked and read-only states
hookCounter = 0
const composerRunning = T.AcpSubagentComposer({
  matched: { sessionId: 'session-acp-test-1', running: true },
  initialInfo: sampleSession,
})
const hooksWhenActive = hookCounter
assert.ok(composerRunning && composerRunning.type === 'div')

hookCounter = 0
const composerReadOnly = T.AcpSubagentComposer({
  matched: { sessionId: 'session-acp-ro', running: false },
  initialInfo: { childId: 'session-acp-ro', label: 'RO', allowResume: false, canResume: false, running: false },
})
const hooksWhenReadOnly = hookCounter
assert.ok(composerReadOnly && composerReadOnly.type === 'div')
assert.equal(hooksWhenActive, hooksWhenReadOnly, `Rules of Hooks violation: active=${hooksWhenActive} vs readOnly=${hooksWhenReadOnly}`)

// 4. Verify Sidebar rows, Header utility, Right Console (both ACP & Main modes), and TurnTail
assert.equal(T.SidebarSessionLeading({ sessionId: 'session-acp-test-1' })?.props?.className, 'acpSideIcon')
assert.equal(T.SidebarSessionLeading({ sessionId: 'session-main-1' }), null)
assert.equal(T.SidebarSessionTrailing({ sessionId: 'session-acp-test-1' })?.props?.className, 'acpSideTrail')
assert.equal(T.SidebarSessionTrailing({ sessionId: 'session-main-1' }), null)

assert.equal(T.ConversationHeaderUtility({ sessionId: 'session-main-1' })?.props?.className, 'acpHdrWrap')
hookCounter = 0
const hdrMain = T.ConversationHeaderUtility({ sessionId: 'session-main-1' })
const hdrMainHooks = hookCounter
hookCounter = 0
const hdrAcp = T.ConversationHeaderUtility({ sessionId: 'session-acp-test-1' })
const hdrAcpHooks = hookCounter
hookCounter = 0
const hdrEmpty = T.ConversationHeaderUtility({ sessionId: '' })
const hdrEmptyHooks = hookCounter
assert.equal(hdrMain?.props?.className, 'acpHdrWrap')
assert.equal(hdrAcp?.props?.className, 'acpHdrWrap')
assert.equal(hdrEmpty, null)
assert.equal(hdrMainHooks, hdrAcpHooks, `ConversationHeaderUtility hook parity mismatch: main=${hdrMainHooks} vs acp=${hdrAcpHooks}`)
assert.equal(hdrMainHooks, hdrEmptyHooks, `ConversationHeaderUtility hook parity mismatch: main=${hdrMainHooks} vs empty=${hdrEmptyHooks}`)

// 4b. Verify AcpAgentCall delegation card + AcpInspectDrawer + refreshHostSessionsList
const cardEl = T.AcpAgentCall({
  toolName: 'delegate_acp',
  phase: 'result',
  block: {
    args: { agent: 'antigravity', isolation: 'worktree' },
    meta: { agent: 'antigravity', label: 'Google Antigravity', childId: 'session-acp-test-1', parentSessionId: 'session-main-1', round: 1 },
  },
})
assert.ok(cardEl && cardEl.type === 'div', 'AcpAgentCall must render root wrapper')

hookCounter = 0
const drawerOpenEl = T.AcpInspectDrawer({ childId: 'session-acp-test-1', open: true })
const drawerOpenHooks = hookCounter
hookCounter = 0
const drawerClosedEl = T.AcpInspectDrawer({ childId: 'session-acp-test-1', open: false })
const drawerClosedHooks = hookCounter
assert.equal(drawerOpenEl?.props?.className, 'acpInspectDrawer')
assert.equal(drawerClosedEl, null)
assert.equal(drawerOpenHooks, drawerClosedHooks, `AcpInspectDrawer hook parity mismatch: open=${drawerOpenHooks} vs closed=${drawerClosedHooks}`)

let refreshCalled = 0
let refreshListCalled = 0
await T.refreshHostSessionsList({
  async refresh() { refreshCalled += 1 },
  async refreshList() { refreshListCalled += 1 },
})
assert.equal(refreshCalled, 1, 'refreshHostSessionsList must prefer sessions.refresh()')
assert.equal(refreshListCalled, 0, 'refreshHostSessionsList must not fall back when refresh() exists')

assert.equal(T.AcpRightConsoleTitle()?.props?.className, 'acpRightTitleChip')
assert.equal(T.AcpRightConsoleTab({ sessionId: 'session-acp-test-1' })?.props?.className, 'acpRightPane')
assert.equal(T.AcpRightConsoleTab({ sessionId: 'session-main-1' })?.props?.className, 'acpRightPane')
assert.equal(T.AntigravityQuotaCard()?.props?.className, 'acpRightCard')
T.antigravityQuotaCache.data = {
  ok: true,
  fetchedAt: Date.now(),
  groups: [
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-5h', window: '5h', remainingPercent: 54, resetTime: '2026-11-25T14:22:19Z' },
        { id: 'gemini-weekly', window: 'weekly', remainingPercent: 12, resetTime: '2026-12-01T03:20:24Z' },
      ],
    },
  ],
}
T.antigravityQuotaCache.fetchedAt = Date.now()
assert.equal(T.AntigravityQuotaCard()?.props?.className, 'acpRightCard')
assert.ok(T.formatQuotaResetTime('2026-12-01T03:20:24Z').includes('重置'))

const turnTailHit = T.AcpTurnCheckpointTail({ sessionId: 'session-acp-test-1', turn: { turn: 1 }, openFile: () => {} })
assert.equal(turnTailHit?.props?.className, 'acpTurnTail', 'turn 1 with diff must render checkpoint tail card')
assert.equal(T.AcpTurnCheckpointTail({ sessionId: 'session-acp-test-1', turn: { turn: 2 } }), null, 'turn without changed diff must return null')
assert.equal(T.AcpTurnCheckpointTail({ sessionId: 'session-main-1', turn: { turn: 1 } }), null, 'non-ACP session must return null')

// 4c. Verify file:// URI helpers, checkpoint chip context menu props, and delegated interceptor
const findNodes = (node, pred, out = []) => {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, pred, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  findNodes(node.children, pred, out)
  return out
}
const fileBtns = findNodes(turnTailHit, n => n.type === 'button' && n.props?.className === 'acpTurnFileBtn')
assert.ok(fileBtns.length >= 2, 'checkpoint tail must render file chip buttons')
assert.equal(typeof fileBtns[0].props.onContextMenu, 'function', 'checkpoint chip must bind onContextMenu')
assert.equal(typeof fileBtns[0].props.onKeyDown, 'function', 'checkpoint chip must bind onKeyDown')

const toPlain = v => (v === null || v === undefined ? v : JSON.parse(JSON.stringify(v)))
assert.deepEqual(
  toPlain(T.parseFileUriToLocalPath('file:///D:/stock/a-share-intel/midday_scan.py#L69-L79')),
  { path: 'D:/stock/a-share-intel/midday_scan.py', line: 69 },
)
assert.deepEqual(
  toPlain(T.parseFileUriToLocalPath('file:///C:/my%20dir/note.md:12')),
  { path: 'C:/my dir/note.md', line: 12 },
)
assert.deepEqual(
  toPlain(T.parseFileUriToLocalPath('file:///Users/dev/app.ts')),
  { path: '/Users/dev/app.ts' },
)
assert.equal(T.parseFileUriToLocalPath('https://example.com/a.py'), null)
assert.deepEqual(
  toPlain(T.parseFileUriToLocalPath('file:///D:/a.py?foo=1')),
  { path: 'D:/a.py' },
)
assert.deepEqual(
  toPlain(T.parseFileUriToLocalPath('file:///D:/a.py?v=2#L33-L40')),
  { path: 'D:/a.py', line: 33 },
)
assert.deepEqual(
  toPlain(T.parseFileUriToLocalPath('file:///D:/a.py:0')),
  { path: 'D:/a.py' },
)
assert.deepEqual(
  toPlain(T.parseFileUriToLocalPath('file:///D:/a.py:20-10')),
  { path: 'D:/a.py' },
)
assert.equal(
  T.buildSessionFileResourceAddress('session-acp-1', 'D:\\a\\b c.py'),
  'dsh-resource://file/session/session-acp-1/D:/a/b%20c.py',
)

// Test contextMenu dispatch on checkpoint chip + delegated file:// click/contextmenu interceptor
const openedMenus = []
const openedResources = []
const openedDesktop = []
const docListeners = new Map()
const prevAdd = sandbox.document.addEventListener
const prevRemove = sandbox.document.removeEventListener
sandbox.document.addEventListener = (type, fn, opts) => {
  if (!docListeners.has(type)) docListeners.set(type, [])
  docListeners.get(type).push({ fn, opts })
}
sandbox.document.removeEventListener = (type, fn) => {
  const arr = docListeners.get(type)
  if (!arr) return
  docListeners.set(type, arr.filter(x => x.fn !== fn))
}
const prevRuntimeGet = mockCtx.get
mockCtx.get = (svc) => {
  if (svc === 'contextMenus') return { open(target, point) { openedMenus.push({ target, point }) } }
  if (svc === 'sidebarRight') return { openResource(url, opts) { openedResources.push({ url, opts }) } }
  if (svc === 'remote') {
    return {
      workspaceFiles: {
        async stat(_sid, path) {
          if (path.endsWith('ashare-fix-1221')) {
            return { ok: false, error: { code: 'workspace-file/not-regular-file', details: { kind: 'directory' } } }
          }
          if (path.endsWith('linked-file.py')) {
            return { ok: false, error: { code: 'workspace-file/not-regular-file', details: { kind: 'symlink' } } }
          }
          return { ok: true, value: { absolutePath: path } }
        },
      },
      desktopFiles: {
        async open(req) {
          openedDesktop.push(req)
          return { ok: true }
        },
      },
    }
  }
  return prevRuntimeGet(svc)
}

let prevented = 0
let stopped = 0
fileBtns[0].props.onContextMenu({
  clientX: 120,
  clientY: 240,
  defaultPrevented: false,
  preventDefault() { prevented += 1 },
  stopPropagation() { stopped += 1 },
  currentTarget: { focus() {} },
})
assert.equal(prevented, 1)
assert.equal(stopped, 1)
assert.equal(openedMenus.length, 1)
assert.deepEqual(toPlain(openedMenus[0].target), {
  kind: 'file',
  value: { sessionId: 'session-acp-test-1', path: 'index.js' },
})

const detachInterceptor = T.installAcpFileLinkInterceptor()
const mkEvent = (href, sessionId, extra = {}) => {
  let dp = false
  let sp = false
  const anchor = {
    getAttribute: k => (k === 'href' ? href : null),
    getBoundingClientRect: () => ({ left: 10, bottom: 20 }),
    focus() {},
    closest: sel => (sel === '[data-conversation-session]' ? { dataset: { conversationSession: sessionId } } : null),
  }
  return {
    ev: {
      button: 0,
      clientX: 44,
      clientY: 55,
      defaultPrevented: false,
      target: { closest: sel => (sel === 'a[href]' ? anchor : null) },
      preventDefault() { dp = true; this.defaultPrevented = true },
      stopPropagation() { sp = true },
      ...extra,
    },
    wasPrevented: () => dp,
    wasStopped: () => sp,
  }
}

// File link click & contextmenu inside ACP session
const fileClick = mkEvent('file:///D:/stock/a-share-intel/src/utils/release.py#L15-L20', 'session-acp-test-1')
for (const l of docListeners.get('click') || []) l.fn(fileClick.ev)
assert.equal(fileClick.wasPrevented(), true)
await new Promise(r => setTimeout(r, 10))
assert.equal(openedResources.length, 1)
assert.equal(openedResources[0].url, 'dsh-resource://file/session/session-acp-test-1/D:/stock/a-share-intel/src/utils/release.py')
assert.deepEqual(toPlain(openedResources[0].opts), { params: { line: 15 } })

// Directory link click & contextmenu inside ACP session
const dirClick = mkEvent('file:///C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221', 'session-acp-test-1')
for (const l of docListeners.get('click') || []) l.fn(dirClick.ev)
await new Promise(r => setTimeout(r, 10))
assert.equal(openedDesktop.length, 1)
assert.deepEqual(toPlain(openedDesktop[0]), { path: 'C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221', action: 'reveal' })

const dirMenu = mkEvent('file:///C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221', 'session-acp-test-1')
for (const l of docListeners.get('contextmenu') || []) l.fn(dirMenu.ev)
assert.equal(dirMenu.wasPrevented(), true)
await new Promise(r => setTimeout(r, 10))
assert.equal(openedMenus.length, 2)
assert.deepEqual(toPlain(openedMenus[1].target), {
  kind: 'directory',
  value: { sessionId: 'session-acp-test-1', path: 'C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221' },
})

// Symlink to a file must NOT be treated as a directory (shared not-regular-file code).
const symlinkMenu = mkEvent('file:///D:/repo/linked-file.py', 'session-acp-test-1')
for (const l of docListeners.get('contextmenu') || []) l.fn(symlinkMenu.ev)
await new Promise(r => setTimeout(r, 10))
assert.equal(openedMenus.length, 3)
assert.deepEqual(toPlain(openedMenus[2].target), {
  kind: 'file',
  value: { sessionId: 'session-acp-test-1', path: 'D:/repo/linked-file.py' },
})
const symlinkClick = mkEvent('file:///D:/repo/linked-file.py', 'session-acp-test-1')
for (const l of docListeners.get('click') || []) l.fn(symlinkClick.ev)
await new Promise(r => setTimeout(r, 10))
assert.equal(openedDesktop.length, 1, 'symlink file click must not trigger directory reveal')
assert.equal(openedResources.length, 2)
assert.equal(openedResources[1].url, 'dsh-resource://file/session/session-acp-test-1/D:/repo/linked-file.py')

// file:/// URL with a query string: query is dropped and the local file opens.
const queryClick = mkEvent('file:///D:/stock/a-share-intel/reports/latest.html?v=2', 'session-acp-test-1')
for (const l of docListeners.get('click') || []) l.fn(queryClick.ev)
await new Promise(r => setTimeout(r, 10))
assert.equal(openedResources.length, 3)
assert.equal(openedResources[2].url, 'dsh-resource://file/session/session-acp-test-1/D:/stock/a-share-intel/reports/latest.html')

// Modifier-clicks (Ctrl/Cmd/Shift/Alt) use the same local-file action, never native file:///.
for (const mods of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
  const before = openedResources.length
  const modClick = mkEvent('file:///D:/stock/a-share-intel/src/utils/release.py', 'session-acp-test-1', mods)
  for (const l of docListeners.get('click') || []) l.fn(modClick.ev)
  assert.equal(modClick.wasPrevented(), true, `modifier click ${Object.keys(mods)[0]} must be intercepted`)
  await new Promise(r => setTimeout(r, 10))
  assert.equal(openedResources.length, before + 1)
  assert.equal(openedResources[before].url, 'dsh-resource://file/session/session-acp-test-1/D:/stock/a-share-intel/src/utils/release.py')
}

// Non-ACP session must NOT be intercepted
const mainClick = mkEvent('file:///D:/stock/a-share-intel/src/utils/release.py', 'session-main-1')
for (const l of docListeners.get('click') || []) l.fn(mainClick.ev)
assert.equal(mainClick.wasPrevented(), false)

detachInterceptor()
assert.equal((docListeners.get('click') || []).length, 0, 'click listener must be detached')
assert.equal((docListeners.get('contextmenu') || []).length, 0, 'contextmenu listener must be detached')
assert.equal((docListeners.get('keydown') || []).length, 0, 'keydown listener must be detached')
mockCtx.get = prevRuntimeGet
sandbox.document.addEventListener = prevAdd
sandbox.document.removeEventListener = prevRemove

// 5. Verify clean teardown removes injected <style>
for (const ef of effects) {
  if (typeof ef.disp === 'function') ef.disp()
}
assert.equal(sandbox.document.getElementById('dsh-acp-hub-styles'), null, 'style element must be cleaned up on dispose')

console.log(`CLIENT_SMOKE_OK: slots=${registeredSlots.length}, rightTabs=${registeredRightTabs.length}, composerHooks=${hooksWhenActive}, effects=${effects.length}`)
