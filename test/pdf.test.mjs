/**
 * dsh-paper-reader —— PDF 引擎自测（契约第 3 节 / 第 5 节）。
 *
 * 用工作区根目录里的三篇真实论文跑：
 *   huang2021_genomebiol_gastric_promoter.pdf   (24 页，有图有表)
 *   liu2022_advsci_gastric_nanovaccine.pdf      (13 页，图注跨页)
 *   sun2023_genomemed_crc_longread.pdf          (24 页，两页一图的跨页 layout)
 *
 * 断言：pageCount / lines 非空 / figures ≥1 / PNG 头 / 性能预算；
 * 并把 huang2021 的 open 形状与第 0 页写进 test/fixtures/ 给 reader-ui 用。
 *
 * 运行：node test/pdf.test.mjs
 */

import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as pdf from '../lib/pdf.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN_DIR = fileURLToPath(new URL('..', import.meta.url))
const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const FIXTURE_DIR = join(HERE, 'fixtures')

const PDFS = {
  huang: join(ROOT, 'huang2021_genomebiol_gastric_promoter.pdf'),
  liu: join(ROOT, 'liu2022_advsci_gastric_nanovaccine.pdf'),
  sun: join(ROOT, 'sun2023_genomemed_crc_longread.pdf'),
}

const PERF = {
  parse24p: 3000, // 24 页 parse ≤ 3s
  renderPage: 1500, // 单页 1400px 渲染 ≤ 1.5s
}

// ---------------------------------------------------------------------------
// 迷你测试框架（不引第三方包）
// ---------------------------------------------------------------------------

let passed = 0
const failures = []

async function test(name, fn) {
  const started = Date.now()
  try {
    await fn()
    passed += 1
    console.log(`✔ ${name} (${Date.now() - started}ms)`)
  } catch (error) {
    failures.push({ name, error })
    const stack = error && error.stack ? String(error.stack).split('\n').slice(0, 5).join('\n  ') : String(error)
    console.error(`✘ ${name} (${Date.now() - started}ms)\n  ${stack}`)
  }
}

function info(...args) {
  console.log('  ·', ...args)
}

const results = {}

function assertPng(buffer, label) {
  assert.ok(Buffer.isBuffer(buffer), `${label}: 不是 Buffer`)
  assert.ok(buffer.length > 100, `${label}: PNG 太小 (${buffer.length}B)`)
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${label}: PNG 文件头不对`)
}

function assertLineShape(page, label) {
  assert.ok(Array.isArray(page.lines), `${label}: lines 不是数组`)
  assert.ok(page.lines.length > 5, `${label}: lines 太少 (${page.lines.length})`)
  for (const line of page.lines.slice(0, 20)) {
    assert.equal(typeof line.text, 'string', `${label}: line.text 不是字符串`)
    assert.ok(line.text.trim().length > 0, `${label}: 空行文本`)
    for (const key of ['x0', 'y0', 'x1', 'y1']) {
      assert.equal(typeof line[key], 'number', `${label}: line.${key} 不是数字`)
      assert.ok(Number.isFinite(line[key]), `${label}: line.${key} 非有限数`)
    }
    assert.ok(line.x1 >= line.x0 && line.y1 >= line.y0, `${label}: 行 bbox 反了`)
  }
}

// ---------------------------------------------------------------------------
// 0. 引擎探测 / worker 路径 / 契约约束
// ---------------------------------------------------------------------------

await test('detectEngine 返回契约形状（pymupdf/python/pdftotext/pdftoppm）', async () => {
  const engine = await pdf.detectEngine()
  info('detectEngine =', JSON.stringify(engine))
  assert.equal(typeof engine, 'object')
  assert.equal(typeof engine.pymupdf, 'boolean')
  assert.equal(typeof engine.pdftotext, 'boolean')
  assert.equal(typeof engine.pdftoppm, 'boolean')
  assert.equal(engine.pymupdf, true, `PyMuPDF 不可用：${engine.error || ''}`)
  assert.equal(typeof engine.python, 'string', 'python 应该返回解释器名（如 python3）')
  assert.ok(engine.python.length > 0)
  if (!engine.pdftotext || !engine.pdftoppm) info('⚠ 未检测到 poppler（pdftotext/pdftoppm），仅影响 fallback')
})

await test('workerPath() 指向存在的 pdf-worker.py 绝对路径', async () => {
  const path = pdf.workerPath()
  info('workerPath =', path)
  assert.ok(isAbsolute(path), 'workerPath 必须是绝对路径')
  assert.ok(path.endsWith('pdf-worker.py'), 'workerPath 应以 pdf-worker.py 结尾')
  assert.ok(existsSync(path), 'pdf-worker.py 不存在')
})

await test('lib/pdf.mjs 只用 node: 内置模块（契约第 3 节）', async () => {
  const source = await readFile(join(PLUGIN_DIR, 'lib', 'pdf.mjs'), 'utf8')
  const imports = [...source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((match) => match[1])
  for (const specifier of imports) {
    assert.ok(
      specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
      `不允许 import 非内置模块：${specifier}`,
    )
  }
  assert.ok(!/\brequire\s*\(/.test(source), 'pdf.mjs 不应出现 require()')
  info(`import 了 ${imports.length} 个模块，全部为 node: 内置或相对路径`)
})

await test('三篇论文文件都在位', async () => {
  for (const [name, path] of Object.entries(PDFS)) {
    assert.ok(existsSync(path), `缺少 ${name}: ${path}`)
    const fileStat = await stat(path)
    assert.ok(fileStat.size > 100_000, `${name} 文件过小`)
  }
})

await test('不存在的 PDF 会抛人类可读错误', async () => {
  await assert.rejects(() => pdf.parsePdf(join(ROOT, 'definitely-not-here.pdf')), /PDF 不存在/)
})

// ---------------------------------------------------------------------------
// 1. parse：三篇论文
// ---------------------------------------------------------------------------

async function parseOne(name, path, expected) {
  const started = Date.now()
  const parsed = await pdf.parsePdf(path)
  const elapsed = Date.now() - started
  results[name] = { parsed, elapsed }
  info(
    `${basename(path)}: pageCount=${parsed.pageCount} lines=${parsed.pages.reduce((sum, page) => sum + page.lines.length, 0)} ` +
      `figures=${parsed.figures.length} sections=${parsed.sections.length} outline=${parsed.outline.length} ` +
      `fullText=${parsed.fullText.length}字 parse=${elapsed}ms`,
  )
  assert.equal(typeof parsed.meta, 'object')
  assert.equal(parsed.pageCount, expected.pageCount, `${name}: pageCount 不对`)
  assert.equal(parsed.pages.length, expected.pageCount, `${name}: pages 数量不对`)
  assert.equal(parsed.meta.pageCount, expected.pageCount, `${name}: meta.pageCount 不对`)
  assert.ok(parsed.fullText.length > 10_000, `${name}: fullText 太短`)
  assert.ok(parsed.fullText.includes('\f'), `${name}: fullText 应用 \\f 分页`)
  assert.equal(parsed.fullTextByPage.length, expected.pageCount, `${name}: fullTextByPage 数量不对`)
  assert.ok(Array.isArray(parsed.outline), `${name}: outline 不是数组`)
  assert.ok(Array.isArray(parsed.sections), `${name}: sections 不是数组`)
  assert.ok(Array.isArray(parsed.figures), `${name}: figures 不是数组`)

  for (const page of parsed.pages) {
    assert.equal(typeof page.n, 'number')
    assert.ok(page.width > 100 && page.height > 100, `${name}: 页尺寸异常`)
    assert.ok(Array.isArray(page.lines))
  }
  assertLineShape(parsed.pages[0], `${name} page0`)
  assertLineShape(parsed.pages[parsed.pageCount - 1], `${name} last page`)

  assert.ok(parsed.figures.length >= expected.minFigures, `${name}: figures 太少 (${parsed.figures.length})`)
  assert.ok(parsed.sections.length >= expected.minSections, `${name}: sections 太少 (${parsed.sections.length})`)

  for (const figure of parsed.figures) {
    assert.match(figure.id, /^fig-\d+$/, `${name}: figure.id 形状不对`)
    assert.ok(Number.isInteger(figure.page) && figure.page >= 0 && figure.page < parsed.pageCount, `${name}: figure.page 越界`)
    assert.ok(['image', 'chart', 'table'].includes(figure.kind), `${name}: figure.kind 非法`)
    const { x0, y0, x1, y1 } = figure.rect
    const page = parsed.pages[figure.page]
    assert.ok(x1 > x0 && y1 > y0, `${name}: figure.rect 反了`)
    assert.ok(x0 >= -2 && y0 >= -2 && x1 <= page.width + 2 && y1 <= page.height + 2, `${name}: figure.rect 超出页面`)
  }
  for (const section of parsed.sections) {
    assert.equal(typeof section.title, 'string')
    assert.ok(section.title.trim().length > 0)
    assert.ok(Number.isInteger(section.page) && section.page >= 0 && section.page < parsed.pageCount)
    assert.equal(typeof section.text, 'string')
    assert.ok(section.text.length > 0)
    assert.ok(section.text.length <= 20000, `${name}: section 未截断到 20000 字符`)
  }
  return parsed
}

await test('huang2021 parse（24 页）', async () => {
  const parsed = await parseOne('huang', PDFS.huang, { pageCount: 24, minFigures: 5, minSections: 6 })
  assert.ok(parsed.outline.length > 10, 'huang: outline 应来自 PDF 目录')
  const titles = parsed.sections.map((section) => section.title)
  for (const wanted of ['Abstract', 'Results', 'Methods', 'References']) {
    assert.ok(titles.includes(wanted), `huang: sections 缺少 ${wanted}`)
  }
  const fig1 = parsed.figures.find((figure) => figure.label === 'Fig. 1')
  assert.ok(fig1, 'huang: 没识别到 Fig. 1')
  assert.ok(fig1.caption.startsWith('Fig. 1'), 'huang: Fig. 1 caption 应来自同页图注')
  assert.ok(fig1.caption.length > 100, 'huang: Fig. 1 caption 太短')
  assert.equal(fig1.kind, 'image')
  info(`huang: ${parsed.figures.map((figure) => `${figure.label}@p${figure.page + 1}`).join(', ')}`)
})

await test('liu2022 parse（13 页，图注在下一页）', async () => {
  const parsed = await parseOne('liu', PDFS.liu, { pageCount: 13, minFigures: 5, minSections: 5 })
  assert.ok(parsed.outline.length >= 5, 'liu: 无 PDF 目录时应由 sections 兜底生成 outline')
  const crossPage = parsed.figures.find((figure) => figure.page === 5 && /^Figure 3/.test(figure.caption))
  assert.ok(crossPage, 'liu: Figure 3 的图注在下一页，应能跨页关联')
  const references = parsed.sections.find((section) => section.title === 'References')
  assert.ok(references, 'liu: 无 References 标题行时应有兜底识别')
  info(`liu: ${parsed.figures.map((figure) => `${figure.label}@p${figure.page + 1}`).join(', ')}`)
})

await test('sun2023 parse（24 页，图/注分两页）', async () => {
  const parsed = await parseOne('sun', PDFS.sun, { pageCount: 24, minFigures: 7, minSections: 6 })
  assert.ok(parsed.outline.length > 10)
  const fig1 = parsed.figures.find((figure) => figure.label === 'Fig. 1')
  assert.ok(fig1, 'sun: 没识别到 Fig. 1')
  assert.ok(
    !/see legend on previous page/i.test(fig1.caption),
    'sun: 跨页图的占位图注应被上一页完整图注替换',
  )
  assert.ok(fig1.caption.length > 100, 'sun: Fig. 1 caption 太短（占位图注未替换？）')
  const table = parsed.figures.find((figure) => figure.label.startsWith('Table'))
  if (!table) info('⚠ sun: 文本表格未被识别为 figure（kind=table 依赖位图/矢量候选，属已知限制）')
  info(`sun: ${parsed.figures.map((figure) => `${figure.label}@p${figure.page + 1}`).join(', ')}`)
})

await test('性能：24 页 parse ≤ 3s', async () => {
  const huang = results.huang
  const sun = results.sun
  assert.ok(huang.elapsed <= PERF.parse24p, `huang parse ${huang.elapsed}ms 超过 ${PERF.parse24p}ms`)
  assert.ok(sun.elapsed <= PERF.parse24p, `sun parse ${sun.elapsed}ms 超过 ${PERF.parse24p}ms`)
  info(`huang parse=${huang.elapsed}ms, sun parse=${sun.elapsed}ms（预算 ${PERF.parse24p}ms）`)
})

// ---------------------------------------------------------------------------
// 2. render
// ---------------------------------------------------------------------------

await test('renderPage(huang, 0, 1400)：PNG + 尺寸 + 性能 ≤1.5s', async () => {
  const started = Date.now()
  const rendered = await pdf.renderPage(PDFS.huang, 0, 1400)
  const elapsed = Date.now() - started
  results.renderPage = { elapsed, ...rendered }
  info(`renderPage p0 @1400: ${rendered.width}x${rendered.height}, ${rendered.png.length}B, ${elapsed}ms`)
  assertPng(rendered.png, 'renderPage')
  assert.ok(Math.abs(rendered.width - 1400) <= 2, `renderPage 宽度应为 1400，实际 ${rendered.width}`)
  assert.ok(rendered.height > 1000, 'renderPage 高度异常')
  assert.ok(elapsed <= PERF.renderPage, `renderPage ${elapsed}ms 超过 ${PERF.renderPage}ms`)
})

await test('renderPage(sun, 23, 900)：PNG 正常', async () => {
  const rendered = await pdf.renderPage(PDFS.sun, 23, 900)
  info(`renderPage p23 @900: ${rendered.width}x${rendered.height}, ${rendered.png.length}B`)
  assertPng(rendered.png, 'renderPage sun')
  assert.ok(Math.abs(rendered.width - 900) <= 2)
})

await test('renderPage 页码越界抛错', async () => {
  await assert.rejects(() => pdf.renderPage(PDFS.huang, 999, 800), /页码越界/)
  await assert.rejects(() => pdf.renderPage(PDFS.huang, -1, 800), /非法页码/)
})

await test('renderFigure(huang Fig.1, 1600)：PNG + 宽度', async () => {
  const parsed = results.huang.parsed
  const figure = parsed.figures[0]
  const started = Date.now()
  const rendered = await pdf.renderFigure(PDFS.huang, figure, 1600)
  const elapsed = Date.now() - started
  results.renderFigure = { elapsed, ...rendered }
  info(`renderFigure ${figure.label} @1600: ${rendered.width}x${rendered.height}, ${rendered.png.length}B, ${elapsed}ms`)
  assertPng(rendered.png, 'renderFigure')
  assert.ok(rendered.width >= 1400 && rendered.width <= 1700, `renderFigure 宽度异常 (${rendered.width})`)
  assert.ok(rendered.height > 300, 'renderFigure 高度异常')
})

await test('renderFigure(sun Fig.1, 1200)：跨页图裁剪 PNG 正常', async () => {
  const parsed = results.sun.parsed
  const figure = parsed.figures[0]
  const rendered = await pdf.renderFigure(PDFS.sun, figure, 1200)
  info(`renderFigure sun ${figure.label} @1200: ${rendered.width}x${rendered.height}, ${rendered.png.length}B`)
  assertPng(rendered.png, 'renderFigure sun')
  assert.ok(Math.abs(rendered.width - 1200) <= 30)
})

await test('renderRegion(huang, 0, 文字区域)：PNG 正常（内部用接口）', async () => {
  const page = results.huang.parsed.pages[0]
  const rendered = await pdf.renderRegion(PDFS.huang, 0, { x0: page.width * 0.1, y0: 80, x1: page.width * 0.9, y1: 400 }, 800)
  info(`renderRegion: ${rendered.width}x${rendered.height}, ${rendered.png.length}B`)
  assertPng(rendered.png, 'renderRegion')
})

// ---------------------------------------------------------------------------
// 3. worker 协议与 fixtures
// ---------------------------------------------------------------------------

await test('worker 协议：错误命令返回 {ok:false} 且非零退出码', async () => {
  const outcome = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('python3', [pdf.workerPath()], { stdio: ['pipe', 'pipe', 'pipe'] })
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.on('error', rejectPromise)
    child.on('close', (code) => resolvePromise({ code, stdout: Buffer.concat(chunks).toString('utf8') }))
    child.stdin.end(JSON.stringify({ cmd: 'no-such-command' }))
  })
  info(`worker error → exit=${outcome.code}, stdout=${outcome.stdout.slice(0, 120)}`)
  assert.notEqual(outcome.code, 0, '错误命令应返回非零退出码')
  const payload = JSON.parse(outcome.stdout)
  assert.equal(payload.ok, false)
  assert.equal(typeof payload.error, 'string')
  assert.ok(payload.error.length > 0)
})

await test('生成 test/fixtures/{open-sample,page0-sample}.json（huang2021）', async () => {
  const parsed = results.huang.parsed
  const pdfPath = PDFS.huang
  const fileStat = await stat(pdfPath)
  const docId = 'a1b2c3d4e5f6'
  const doc = {
    docId,
    path: pdfPath,
    fileName: basename(pdfPath),
    title: parsed.meta.title,
    authors: parsed.meta.authors,
    pageCount: parsed.pageCount,
    sizeBytes: fileStat.size,
    openedAt: 1762000000000,
    pages: parsed.pages.map((page) => ({
      width: page.width,
      height: page.height,
      imageUrl: `/paper-reader/page-image?docId=${docId}&n=${page.n}`,
    })),
    outline: parsed.outline,
    figures: parsed.figures.map((figure) => ({
      ...figure,
      imageUrl: `/paper-reader/figure-image?docId=${docId}&fig=${figure.id}`,
    })),
    sections: parsed.sections.map((section) => ({ title: section.title, page: section.page, chars: section.text.length })),
    _cached: false,
  }
  const firstPage = parsed.pages[0]
  const page = {
    n: 0,
    width: firstPage.width,
    height: firstPage.height,
    imageUrl: `/paper-reader/page-image?docId=${docId}&n=0`,
    lines: firstPage.lines,
    figures: parsed.figures
      .filter((figure) => figure.page === 0)
      .map((figure) => ({ ...figure, imageUrl: `/paper-reader/figure-image?docId=${docId}&fig=${figure.id}` })),
  }
  await mkdir(FIXTURE_DIR, { recursive: true })
  const openPath = join(FIXTURE_DIR, 'open-sample.json')
  const pagePath = join(FIXTURE_DIR, 'page0-sample.json')
  await writeFile(openPath, `${JSON.stringify({ ok: true, doc }, null, 2)}\n`, 'utf8')
  await writeFile(pagePath, `${JSON.stringify({ ok: true, page }, null, 2)}\n`, 'utf8')

  const openFixture = JSON.parse(await readFile(openPath, 'utf8'))
  const pageFixture = JSON.parse(await readFile(pagePath, 'utf8'))
  assert.equal(openFixture.ok, true)
  assert.equal(openFixture.doc.docId, docId)
  assert.equal(openFixture.doc.pageCount, 24)
  assert.equal(openFixture.doc.pages.length, 24)
  assert.ok(openFixture.doc.figures.length >= 1)
  assert.ok(openFixture.doc.sections.length >= 3)
  assert.ok(openFixture.doc.pages.every((item) => /^\/paper-reader\/page-image\?docId=/.test(item.imageUrl)))
  assert.ok(openFixture.doc.figures.every((item) => /^\/paper-reader\/figure-image\?docId=/.test(item.imageUrl)))
  assert.ok(!JSON.stringify(openFixture).includes('base64'), 'fixture 不应内嵌 base64 图片')
  assert.equal(pageFixture.ok, true)
  assert.equal(pageFixture.page.n, 0)
  assert.ok(pageFixture.page.lines.length > 10)
  assert.ok(pageFixture.page.imageUrl.includes('n=0'))
  const openSize = (await stat(openPath)).size
  const pageSize = (await stat(pagePath)).size
  info(`fixtures: ${openPath} (${openSize}B), ${pagePath} (${pageSize}B)`)
})

await test('fixtures 可直接给 reader-ui 用（形状校验）', async () => {
  const openFixture = JSON.parse(await readFile(join(FIXTURE_DIR, 'open-sample.json'), 'utf8'))
  const pageFixture = JSON.parse(await readFile(join(FIXTURE_DIR, 'page0-sample.json'), 'utf8'))
  const doc = openFixture.doc
  for (const key of ['docId', 'path', 'fileName', 'title', 'pageCount', 'pages', 'outline', 'figures', 'sections']) {
    assert.ok(key in doc, `open-sample 缺少字段 ${key}`)
  }
  for (const figure of doc.figures) {
    for (const key of ['id', 'page', 'label', 'caption', 'kind', 'rect', 'imageUrl']) {
      assert.ok(key in figure, `figure 缺少字段 ${key}`)
    }
  }
  for (const line of pageFixture.page.lines) {
    for (const key of ['text', 'x0', 'y0', 'x1', 'y1']) {
      assert.ok(key in line, `page line 缺少字段 ${key}`)
    }
  }
  info('open-sample / page0-sample 字段与契约 2.2 / 2.4 一致')
})

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

console.log('')
console.log('='.repeat(72))
if (failures.length) {
  console.error(`FAIL ${failures.length} 项，PASS ${passed} 项`)
  for (const failure of failures) console.error(`  ✘ ${failure.name}`)
  process.exit(1)
}
console.log(`ALL PASS（${passed} 项）`)
console.log(
  '性能：' +
    `huang parse=${results.huang.elapsed}ms ` +
    `sun parse=${results.sun.elapsed}ms ` +
    `renderPage=${results.renderPage ? results.renderPage.elapsed : '-'}ms`,
)
console.log('fixtures：test/fixtures/open-sample.json, test/fixtures/page0-sample.json')
