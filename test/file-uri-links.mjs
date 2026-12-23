/**
 * Host-side regression tests for file:// Markdown normalization:
 * - inline links become DSH-native local paths (line fragments/suffixes preserved)
 * - directory links stay file:/// so the client interceptor can reveal them
 * - code samples (indented blocks, fenced blocks in containers, multi-line
 *   inline code spans) are never rewritten
 * - query strings are dropped while resolving the local path
 * - AcpMirrorStream emits normalized block-end and persisted assistant/message text
 */
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { AcpMirrorStream, normalizeFileUriLinksInMarkdown } from '../index.js'

let passed = 0
const test = (name, fn) => {
  try {
    fn()
    passed += 1
    console.log('ok   ', name)
  } catch (error) {
    console.error('FAIL ', name)
    throw error
  }
}

test('rewrites plain inline file:// links to native local paths', () => {
  const input = [
    '查看 [release.py](file:///D:/stock/a-share-intel/src/utils/release.py) 与 [midday_scan.py](file:///D:/stock/a-share-intel/midday_scan.py#L69-L79)',
    '带空格 [doc](file:///C:/my%20dir/a%20b.md#L10) 和编码盘符 [x](file:///C%3A/foo/bar.ts)',
    '外链 [repo](https://github.com/hackpack126/dsh-acp-hub) 和 POSIX [app](file:///Users/me/app.ts:42)',
    'UNC [net](file://fileserver/share/report.pdf)',
    '带括号 [p](file:///D:/a(1).py) 与标题 [a](file:///D:/foo/bar.py "my title")',
  ].join('\n')
  const out = normalizeFileUriLinksInMarkdown(input)
  assert.ok(out.includes('[release.py](D:/stock/a-share-intel/src/utils/release.py)'), out)
  assert.ok(out.includes('[midday_scan.py](D:/stock/a-share-intel/midday_scan.py#L69-L79)'), out)
  assert.ok(out.includes('[doc](C:/my%20dir/a%20b.md#L10)'), out)
  assert.ok(out.includes('[x](C:/foo/bar.ts)'), out)
  assert.ok(out.includes('[repo](https://github.com/hackpack126/dsh-acp-hub)'), out)
  assert.ok(out.includes('[app](/Users/me/app.ts:42)'), out)
  assert.ok(out.includes('[net](//fileserver/share/report.pdf)'), out)
  assert.ok(out.includes('[p](<D:/a(1).py>)'), out)
  assert.ok(out.includes('[a](D:/foo/bar.py "my title")'), out)
})

test('leaves directory links as file:/// via the isDirectory predicate', () => {
  const input = '[dir](file:///C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221) [file](file:///C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221/a%20b.py)'
  const out = normalizeFileUriLinksInMarkdown(input, {
    isDirectory: path => path.endsWith('ashare-fix-1221'),
  })
  assert.ok(out.includes('[dir](file:///C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221)'), out)
  assert.ok(out.includes('[file](C:/Users/Li/Documents/deepseek-harness/default-workspace/ashare-fix-1221/a%20b.py)'), out)
})

test('drops query strings on file:// URLs and keeps line fragments', () => {
  const input = '[q](file:///D:/app.py?v=1) [h](file:///D:/app.py?v=2#L33-L40)'
  const out = normalizeFileUriLinksInMarkdown(input)
  assert.ok(out.includes('[q](D:/app.py)'), out)
  assert.ok(out.includes('[h](D:/app.py#L33-L40)'), out)
})

test('does not rewrite indented or tab-indented code blocks', () => {
  const input = [
    '示例：',
    '',
    '    [not-a-link](file:///D:/stock/a-share-intel/app.py)',
    '\t[tab-not-a-link](file:///D:/stock/a-share-intel/tab.py)',
    '',
    '[real](file:///D:/stock/a-share-intel/real.py)',
  ].join('\n')
  const out = normalizeFileUriLinksInMarkdown(input)
  assert.ok(out.includes('    [not-a-link](file:///D:/stock/a-share-intel/app.py)'), out)
  assert.ok(out.includes('\t[tab-not-a-link](file:///D:/stock/a-share-intel/tab.py)'), out)
  assert.ok(out.includes('[real](D:/stock/a-share-intel/real.py)'), out)
})

test('does not rewrite top-level, blockquote, list, or tilde fenced code blocks', () => {
  const input = [
    '```md',
    '[fenced](file:///D:/inside/fence.py)',
    '```',
    '',
    '> ```md',
    '> [quoted](file:///D:/inside/quote.py)',
    '> ```',
    '',
    '> > ```md',
    '> > [nested](file:///D:/inside/nested.py)',
    '> > ```',
    '',
    '- ```md',
    '  [listed](file:///D:/inside/list.py)',
    '  ```',
    '',
    '~~~md',
    '[tilde](file:///D:/inside/tilde.py)',
    '~~~',
    '',
    '[after](file:///D:/outside/after.py)',
  ].join('\n')
  const out = normalizeFileUriLinksInMarkdown(input)
  assert.ok(out.includes('[fenced](file:///D:/inside/fence.py)'), out)
  assert.ok(out.includes('[quoted](file:///D:/inside/quote.py)'), out)
  assert.ok(out.includes('[nested](file:///D:/inside/nested.py)'), out)
  assert.ok(out.includes('[listed](file:///D:/inside/list.py)'), out)
  assert.ok(out.includes('[tilde](file:///D:/inside/tilde.py)'), out)
  assert.ok(out.includes('[after](D:/outside/after.py)'), out)
})

test('does not rewrite inline code, including double-backtick, multi-line, and blockquote spans', () => {
  const input = [
    '行内 `[skip](file:///D:/inside/inline.py)` 后 [ok](file:///D:/outside/one.py)',
    '双反引号 ``code ` [skip](file:///D:/inside/double.py)`` 后 [ok2](file:///D:/outside/two.py)',
    '跨行 `code start [skip](file:///D:/inside/multi.py)',
    'still code [skip](file:///D:/inside/multi2.py)',
    'code end` 结束 [ok3](file:///D:/outside/three.py)',
    '转义反引号 \\`literal\\` 后 [ok4](file:///D:/outside/four.py)',
    '',
    '> `quoted start',
    '> [skip](file:///D:/inside/quote-inline.py)',
    '> end` 后 [ok5](file:///D:/outside/five.py)',
  ].join('\n')
  const out = normalizeFileUriLinksInMarkdown(input)
  assert.ok(out.includes('`[skip](file:///D:/inside/inline.py)`'), out)
  assert.ok(out.includes('[ok](D:/outside/one.py)'), out)
  assert.ok(out.includes('``code ` [skip](file:///D:/inside/double.py)``'), out)
  assert.ok(out.includes('[ok2](D:/outside/two.py)'), out)
  assert.ok(out.includes('跨行 `code start [skip](file:///D:/inside/multi.py)'), out)
  assert.ok(out.includes('still code [skip](file:///D:/inside/multi2.py)'), out)
  assert.ok(out.includes('[ok3](D:/outside/three.py)'), out)
  assert.ok(out.includes('\\`literal\\` 后 [ok4](D:/outside/four.py)'), out)
  assert.ok(out.includes('> [skip](file:///D:/inside/quote-inline.py)'), out)
  assert.ok(out.includes('[ok5](D:/outside/five.py)'), out)
})

test('rewrites nested list item links indented 4+ spaces while preserving indented code after blank line', () => {
  const input = [
    '- 外层：',
    '    - 内层 [nested.py](file:///D:/repo/nested.py#L3)',
    '',
    '    - [indented-code](file:///D:/repo/code.py)',
  ].join('\n')
  const out = normalizeFileUriLinksInMarkdown(input)
  assert.ok(out.includes('    - 内层 [nested.py](D:/repo/nested.py#L3)'), out)
  assert.ok(out.includes('    - [indented-code](file:///D:/repo/code.py)'), out)
})

test('stays conservative after an unmatched backtick until the paragraph ends', () => {
  const input = 'stray ` tick [x](file:///D:/a.py)\n\n[next](file:///D:/b.py)'
  const out = normalizeFileUriLinksInMarkdown(input)
  assert.ok(out.includes('stray ` tick [x](file:///D:/a.py)'), 'unmatched tick paragraph stays untouched')
  assert.ok(out.includes('[next](D:/b.py)'), 'next paragraph is rewritten')
})

test('reference-style destinations and plain text are unchanged', () => {
  const input = 'plain file:///D:/a.py and [ref][id]\n\n[id]: file:///D:/b.py'
  assert.equal(normalizeFileUriLinksInMarkdown(input), input)
})

test('AcpMirrorStream emits normalized block-end and assistant/message', () => {
  const frames = []
  const appended = []
  const fakeCtx = { emit(_name, event) { frames.push(event.frame) } }
  const fakeSession = {
    id: 'session-acp-file-uri-test',
    append(type, payload) { appended.push({ type, payload }); return { seq: appended.length } },
  }
  const stream = new AcpMirrorStream(fakeCtx, fakeSession, 'test-model', 1)
  stream.append(
    'text',
    '完成 [release.py](file:///D:/stock/a-share-intel/src/utils/release.py#L12)\n\n    [sample](file:///D:/inside/code.py)\n',
  )
  stream.settle(undefined, undefined, { isFinal: true })
  const expected = '完成 [release.py](D:/stock/a-share-intel/src/utils/release.py#L12)\n\n    [sample](file:///D:/inside/code.py)\n'
  const blockEnd = frames.find(frame => frame.type === 'chunk' && frame.chunk?.type === 'block-end')
  assert.equal(blockEnd.chunk.block.text, expected)
  const message = appended.find(event => event.type === 'assistant/message')
  assert.equal(message.payload.message.content[0].text, expected)
})

test('AcpMirrorStream preserves existing local directory links and never sync-stats UNC paths', () => {
  const cwdUri = pathToFileURL(process.cwd()).href
  const uncUri = 'file://fileserver/share/report.pdf'
  const input = `[dir](${cwdUri}) [unc](${uncUri})\n`
  const appended = []
  const fakeCtx = { emit() {} }
  const fakeSession = {
    id: 'session-acp-dir-probe-test',
    append(type, payload) { appended.push({ type, payload }); return { seq: appended.length } },
  }
  const stream = new AcpMirrorStream(fakeCtx, fakeSession, 'test-model', 1)
  const started = performance.now()
  stream.append('text', input)
  stream.settle(undefined, undefined, { isFinal: true })
  const elapsed = performance.now() - started
  const message = appended.find(event => event.type === 'assistant/message')
  assert.equal(message.payload.message.content[0].text, input)
  assert.ok(elapsed < 2000, `network paths must not be probed synchronously (took ${elapsed}ms)`)
})

console.log(`FILE_URI_LINKS_TEST_OK: ${passed}/${passed} passed`)
