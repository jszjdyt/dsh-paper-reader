/**
 * dsh-paper-reader 客户端纯函数单测（不依赖浏览器）。
 *
 * 运行：node test/client-logic.test.mjs
 *
 * client.js 是浏览器模块（window.__ModuleLoader__.load），但在 node 里
 * （typeof window === 'undefined'）只会把纯函数挂到 globalThis.__PR_TEST__，
 * 所以这里直接 import 它、断言纯函数行为 + 静态合规约束。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const CLIENT_URL = new URL('../client.js', import.meta.url)
await import(CLIENT_URL.href)

const PR = globalThis.__PR_TEST__
assert.ok(PR, 'node 环境应通过 globalThis.__PR_TEST__ 暴露纯函数')

// ---------------------------------------------------------------------------
// SSE 分帧
// ---------------------------------------------------------------------------

test('SSE：单帧解析 + data: 前缀的空格', () => {
  const parser = PR.createSseParser()
  const events = parser.push('data: {"type":"status","stage":"read","message":"已解析 24 页"}\n\n')
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { type: 'status', stage: 'read', message: '已解析 24 页' })
  assert.equal(parser.buffer, '')
})

test('SSE：一帧被切成多个 chunk 也能拼回来（含中文）', () => {
  const parser = PR.createSseParser()
  const frame = 'data: {"type":"delta","text":"表观遗传"}\n\n'
  const chunks = [frame.slice(0, 3), frame.slice(3, 11), frame.slice(11, frame.length - 4), frame.slice(frame.length - 4)]
  let events = []
  for (const chunk of chunks) events = events.concat(parser.push(chunk))
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'delta')
  assert.equal(events[0].text, '表观遗传')
  assert.equal(parser.buffer, '')
})

test('SSE：一个 chunk 里多帧 + CRLF 分隔', () => {
  const parser = PR.createSseParser()
  const raw = 'data: {"type":"delta","text":"a"}\r\n\r\ndata: {"type":"delta","text":"b"}\r\n\r\n'
  const events = parser.push(raw)
  assert.deepEqual(events.map((event) => event.text), ['a', 'b'])
})

test('SSE：多行 data 用换行拼接，注释/event 行忽略', () => {
  const parser = PR.createSseParser()
  const raw = ': keep-alive\n\nevent: message\ndata: {"type":"status",\ndata: "message":"ok"}\n\n'
  const events = parser.push(raw)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'status')
  assert.equal(events[0].message, 'ok')
})

test('SSE：[DONE] 与无 type 的对象', () => {
  const parser = PR.createSseParser()
  assert.deepEqual(parser.push('data: [DONE]\n\n'), [{ type: 'done' }])
  assert.deepEqual(PR.parseSseFrame('data: {"foo":1}'), { type: 'message', payload: { foo: 1 } })
})

test('SSE：坏 JSON 帧变成可读 error 事件（带 raw 片段）', () => {
  const parser = PR.createSseParser()
  const events = parser.push('data: {oops\n\n')
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'error')
  assert.match(events[0].raw, /oops/)
})

test('SSE：结尾没有空行的残帧由 flush() 收掉', () => {
  const parser = PR.createSseParser()
  assert.deepEqual(parser.push('data: {"type":"result","translation":"全文"}\n'), [])
  const tail = parser.flush()
  assert.equal(tail.length, 1)
  assert.equal(tail[0].type, 'result')
  assert.equal(tail[0].translation, '全文')
})

// ---------------------------------------------------------------------------
// markdown-lite
// ---------------------------------------------------------------------------

test('markdown-lite：标题/段落/列表/引用/代码块分块', () => {
  const source = [
    '# 标题',
    '',
    '第一段 **重点** 与 `code`。',
    '',
    '- 甲',
    '- 乙',
    '',
    '1. 一',
    '2. 二',
    '',
    '> 引用',
    '',
    '```js',
    'const a = 1',
    '```',
  ].join('\n')
  const blocks = PR.parseMarkdownLite(source)
  assert.deepEqual(blocks.map((block) => block.type), ['h', 'p', 'ul', 'ol', 'quote', 'code'])
  assert.equal(blocks[0].level, 1)
  assert.equal(blocks[0].text, '标题')
  assert.deepEqual(blocks[2].items, ['甲', '乙'])
  assert.deepEqual(blocks[3].items, ['一', '二'])
  assert.equal(blocks[4].text, '引用')
  assert.equal(blocks[5].lang, 'js')
  assert.equal(blocks[5].text, 'const a = 1')
})

test('markdown-lite：行内 token（粗体/斜体/行内码/链接）', () => {
  assert.deepEqual(PR.parseInlineMarkdown('A **B** C `D` E'), [
    { type: 'text', text: 'A ' },
    { type: 'strong', text: 'B' },
    { type: 'text', text: ' C ' },
    { type: 'code', text: 'D' },
    { type: 'text', text: ' E' },
  ])
  assert.deepEqual(PR.parseInlineMarkdown('*斜体*'), [{ type: 'em', text: '斜体' }])
  assert.deepEqual(PR.parseInlineMarkdown('[论文](https://example.com/a)'), [
    { type: 'link', text: '论文', href: 'https://example.com/a' },
  ])
  // 非 http(s) 链接不带 href（避免 javascript: 之类的注入）
  const unsafe = PR.parseInlineMarkdown('[x](javascript:bad)')
  assert.equal(unsafe[0].type, 'link')
  assert.equal(unsafe[0].href, '')
  assert.deepEqual(PR.parseInlineMarkdown(''), [])
})

test('markdown-lite：HTML 原样作为文本，不会被当成标签', () => {
  const blocks = PR.parseMarkdownLite('<b>不是粗体</b>')
  assert.deepEqual(blocks, [{ type: 'p', text: '<b>不是粗体</b>' }])
  assert.deepEqual(PR.parseInlineMarkdown('<script>alert(1)</script>'), [
    { type: 'text', text: '<script>alert(1)</script>' },
  ])
  assert.deepEqual(PR.parseMarkdownLite(''), [])
})

// ---------------------------------------------------------------------------
// 文本工具 / 转义 / 模板
// ---------------------------------------------------------------------------

test('escapeHtml：把标签与引号全部转义', () => {
  assert.equal(
    PR.escapeHtml('<a href="x">&\'</a>'),
    '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;',
  )
  assert.equal(PR.escapeHtml(null), '')
})

test('plainText：统一换行、去控制字符、可选截断', () => {
  assert.equal(PR.plainText('a\r\nb\u0000c'), 'a\nbc')
  assert.equal(PR.plainText('abcdef', 3), 'abc…')
  assert.equal(PR.plainText(123), '123')
})

test('tf：{v} 占位符替换（不依赖宿主 t 的插值）', () => {
  const fakeT = (key) => ({ termPrompt: '解释术语「{v}」', nav: 'nav' }[key])
  assert.equal(PR.tf(fakeT, 'termPrompt', 'epigenetic'), '解释术语「epigenetic」')
  assert.equal(PR.tf(fakeT, 'termPrompt', null), '解释术语「」')
})

test('createTranslator：宿主 t 缺 key/抛错时回落中文词典', () => {
  const okay = PR.createTranslator({ bind: () => (key) => (key === 'nav' ? 'Paper Reader' : undefined) })
  assert.equal(okay('nav'), 'Paper Reader')
  assert.equal(okay('openPdf'), '打开 PDF')
  const broken = PR.createTranslator({ bind: () => { throw new Error('locale unavailable') } })
  assert.equal(broken('nav'), '文献阅读')
  assert.equal(broken('__missing__'), '__missing__')
})

// ---------------------------------------------------------------------------
// localStorage 讨论历史
// ---------------------------------------------------------------------------

function makeMemoryStorage() {
  const store = new Map()
  return {
    store,
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
  }
}

test('chat 历史：键名、读写往返、最多 40 条', () => {
  assert.equal(PR.chatStorageKey('abc'), 'dsh-paper-reader:chat:abc')
  const storage = makeMemoryStorage()
  const messages = Array.from({ length: 50 }, (_, index) => ({
    id: 'id-' + index,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: '消息 ' + index,
    streaming: false,
  }))
  assert.equal(PR.writeChatHistory(storage, 'doc1', messages), true)
  const restored = PR.readChatHistory(storage, 'doc1')
  assert.equal(restored.length, 40)
  assert.equal(restored[0].content, '消息 10')
  assert.deepEqual(Object.keys(restored[0]).sort(), ['content', 'role'])
  assert.equal(storage.store.size, 1)
})

test('chat 历史：非法条目被丢弃、坏 JSON/异常 storage 返回空', () => {
  assert.deepEqual(
    PR.trimChatHistory([
      null,
      { role: 'system', content: 'x' },
      { role: 'user', content: '   ' },
      { role: 'user', content: 'ok' },
    ]),
    [{ role: 'user', content: 'ok' }],
  )
  assert.deepEqual(PR.trimChatHistory('not-an-array'), [])

  const brokenJson = makeMemoryStorage()
  brokenJson.store.set(PR.chatStorageKey('d'), '{not json')
  assert.deepEqual(PR.readChatHistory(brokenJson, 'd'), [])

  const throwing = {
    getItem() { throw new Error('blocked') },
    setItem() { throw new Error('blocked') },
  }
  assert.deepEqual(PR.readChatHistory(throwing, 'd'), [])
  assert.equal(PR.writeChatHistory(throwing, 'd', [{ role: 'user', content: 'x' }]), false)
  assert.deepEqual(PR.readChatHistory(null, 'd'), [])
  assert.equal(PR.writeChatHistory(null, 'd', []), false)
})

// ---------------------------------------------------------------------------
// 选区 → 行映射 / 取词 / 浮动条定位 / 图片 URL
// ---------------------------------------------------------------------------

const LINES = [
  { text: 'line one', x0: 10, y0: 10, x1: 100, y1: 20 },
  { text: 'line two', x0: 10, y0: 22, x1: 100, y1: 32 },
  { text: 'line three', x0: 10, y0: 40, x1: 100, y1: 50 },
]

test('linesIntersecting：按 PDF 坐标命中行', () => {
  assert.deepEqual(PR.linesIntersecting(LINES, { x0: 5, y0: 12, x1: 50, y1: 18 }), [0])
  assert.deepEqual(PR.linesIntersecting(LINES, { x0: 5, y0: 18, x1: 50, y1: 25 }), [0, 1])
  assert.deepEqual(PR.linesIntersecting(LINES, { x0: 200, y0: 0, x1: 300, y1: 100 }), [])
  assert.deepEqual(PR.linesIntersecting(null, { x0: 1, y0: 1, x1: 2, y1: 2 }), [])
})

test('hitTestLine：命中返回下标，否则返回纵向最近行', () => {
  assert.equal(PR.hitTestLine(LINES, 50, 15), 0)
  assert.equal(PR.hitTestLine(LINES, 50, 36), 1)
  assert.equal(PR.hitTestLine(LINES, 50, 48), 2)
  assert.equal(PR.hitTestLine(LINES, 999, 15), 0)
  assert.equal(PR.hitTestLine('nope', 0, 0), -1)
  assert.equal(PR.hitTestLine(LINES, NaN, 1), -1)
})

test('wordAtRatio：双击取词兜底', () => {
  assert.equal(PR.wordAtRatio('the quick brown fox', 0.01), 'the')
  assert.equal(PR.wordAtRatio('the quick brown fox', 0.5), 'brown')
  assert.equal(PR.wordAtRatio('DNA-binding proteins', 0.05), 'DNA-binding')
  assert.equal(PR.wordAtRatio('word', 2), 'word')
  assert.equal(PR.wordAtRatio('', 0.5), '')
  assert.equal(PR.wordAtRatio('word', NaN), '')
})

test('chooseBarPosition：上方优先、放不下落下方、夹在视口内', () => {
  assert.deepEqual(
    PR.chooseBarPosition({ left: 100, top: 100, width: 20, height: 10 }, { width: 800, height: 600 }, { width: 200, height: 34 }),
    { left: 10, top: 58, placement: 'above' },
  )
  assert.deepEqual(
    PR.chooseBarPosition({ left: 400, top: 2, width: 20, height: 10 }, { width: 800, height: 600 }, { width: 200, height: 34 }),
    { left: 310, top: 20, placement: 'below' },
  )
  // 右侧越界 → 夹到视口内
  assert.equal(
    PR.chooseBarPosition({ left: 780, top: 100, width: 20, height: 10 }, { width: 800, height: 600 }, { width: 200, height: 34 }).left,
    592,
  )
})

test('withWidth：追加/覆盖 w 参数', () => {
  assert.equal(PR.withWidth('/paper-reader/page-image?docId=1&n=0', 1400), '/paper-reader/page-image?docId=1&n=0&w=1400')
  assert.equal(PR.withWidth('/a?docId=1&w=10', 800), '/a?docId=1&w=800')
  assert.equal(PR.withWidth('', 800), '')
  assert.equal(PR.withWidth('/a', 0), '/a')
})

test('formatError / formatTime / isPdfFile', () => {
  assert.equal(PR.formatError(new Error('boom')), 'boom')
  assert.equal(PR.formatError('直接字符串'), '直接字符串')
  assert.equal(PR.formatTime(0), '')
  assert.match(PR.formatTime(1762000000000), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.equal(PR.isPdfFile({ name: 'a.PDF' }), true)
  assert.equal(PR.isPdfFile({ name: 'a.txt', type: 'application/pdf' }), true)
  assert.equal(PR.isPdfFile({ name: 'a.txt', type: 'text/plain' }), false)
  assert.equal(PR.isPdfFile(null), false)
})

// ---------------------------------------------------------------------------
// 静态合规约束（验收要求写死在这里，防止后续改动回退）
// ---------------------------------------------------------------------------

test('client.js 只 require react，不引 @deepseek-ai 包，不用 innerHTML', async () => {
  const source = await readFile(CLIENT_URL, 'utf8')
  const requires = [...source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1])
  assert.ok(requires.length >= 1)
  assert.deepEqual([...new Set(requires)], ['react'])
  assert.equal(source.includes('dangerouslySetInnerHTML'), false)
  assert.equal(source.includes('.innerHTML'), false)
  assert.equal(source.includes('document.body'), false)
  assert.equal(/from\s+['"]@deepseek-ai\//.test(source), false)
  assert.equal(/import\(\s*['"]@deepseek-ai\//.test(source), false)
})

test('client.js 只用契约允许的 --dsw-alias-* 主题变量，且类名有 pr- 前缀', async () => {
  const source = await readFile(CLIENT_URL, 'utf8')
  const allowed = new Set([
    '--dsw-alias-bg-base',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-bg-overlay',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-brand-primary',
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-idle-primary',
  ])
  const used = new Set([...source.matchAll(/--dsw-alias-[a-z0-9-]+/g)].map((match) => match[0]))
  assert.deepEqual([...used].filter((token) => !allowed.has(token)), [])

  // 不出现硬编码色值（figure 图本身除外，本插件不写死任何颜色）
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(source.replace(/&#39;/g, '')), false)
  assert.equal(/\brgba?\(/.test(source), false)
  assert.equal(/\bhsla?\(/.test(source), false)

  // 模块格式 & 两个槽的关键字段
  assert.match(source, /window\.__ModuleLoader__\.load\(\{\s*id: NS, factory: factory \}\)/)
  assert.match(source, /inject: \['slots', 'locale'\]/)
  assert.match(source, /name: 'main', key: 'paper-reader'/)
  assert.match(source, /name: 'sidebar\.panellist'/)
  assert.match(source, /id: 'paper-reader'/)
  assert.match(source, /order: 2/)
})

// ---------------------------------------------------------------------------
// 与 pdf-engine fixture 的形状对齐（fixtures 还没生成时自动跳过）
// ---------------------------------------------------------------------------

test('fixtures：open/page 形状与 UI 假设一致（缺失则跳过）', async () => {
  async function readJson(relative) {
    try {
      const raw = await readFile(new URL(relative, import.meta.url), 'utf8')
      return JSON.parse(raw)
    } catch (error) {
      return null
    }
  }
  const open = await readJson('./fixtures/open-sample.json')
  const page0 = await readJson('./fixtures/page0-sample.json')
  if (!open || !page0) {
    // pdf-engine 还没产出 fixture：契约里的示例已内联在 UI 的 mock 逻辑里，这里不算失败
    return
  }
  assert.equal(open.ok, true)
  const doc = open.doc
  assert.equal(typeof doc.docId, 'string')
  assert.ok(doc.pageCount > 0)
  assert.ok(Array.isArray(doc.pages) && doc.pages.length === doc.pageCount)
  for (const page of doc.pages) {
    assert.ok(page.width > 0 && page.height > 0)
    assert.match(page.imageUrl, /^\/paper-reader\/page-image\?/)
  }
  assert.ok(Array.isArray(doc.figures))
  for (const figure of doc.figures) {
    assert.equal(typeof figure.id, 'string')
    assert.ok(figure.rect.x1 > figure.rect.x0 && figure.rect.y1 > figure.rect.y0)
    assert.ok(figure.page >= 0 && figure.page < doc.pageCount)
  }

  assert.equal(page0.ok, true)
  const page = page0.page
  assert.ok(page.width > 0 && page.height > 0)
  assert.ok(Array.isArray(page.lines) && page.lines.length > 0)
  for (const line of page.lines) {
    assert.equal(typeof line.text, 'string')
    assert.ok(line.x1 > line.x0 && line.y1 > line.y0)
    assert.ok(line.y0 >= 0 && line.y1 <= page.height + 1)
  }
  assert.ok(Array.isArray(page.figures))
})
