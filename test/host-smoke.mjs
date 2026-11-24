/**
 * Host 半边的离线冒烟测试：不依赖 DSH 宿主，用假的 ctx/llm/req/res 直接驱动 lib/impl.mjs。
 * 覆盖：health / page / search / translate(SSE) / chat(SSE) / xray(SSE + 缓存)。
 *
 * 运行：node test/host-smoke.mjs
 * 说明：PDF 引擎（lib/pdf.mjs）不存在时跳过 open/upload/page-image；这些由 test/pdf.test.mjs 覆盖。
 */
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const here = new URL('.', import.meta.url).pathname
const implUrl = new URL('../lib/impl.mjs', import.meta.url)
const impl = await import(implUrl.href)

// ---------------------------------------------------------------------------
// 假宿主
// ---------------------------------------------------------------------------

const MODEL = { provider: 'fake-provider', model: 'fake-model-1' }

function fakeLlm(answerFor) {
  return {
    async resolveModelInfo() {
      return { provider: MODEL.provider, model: MODEL.model, inputModalities: ['text'], context: { contextWindow: 128000 }, defaultMaxTokens: 8192 }
    },
    stream(options) {
      const system = String(options.system || '')
      const text = answerFor(system, options)
      return (async function* () {
        for (const piece of splitPieces(text)) {
          yield { type: 'text-delta', index: 0, text: piece }
        }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

function splitPieces(text) {
  const out = []
  const size = 23
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out
}

function fakeCtx({ llm }) {
  const services = {
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: MODEL.provider, model: MODEL.model }) },
    attachments: {
      async saveImage(input) {
        return { attachment: { attachmentId: 'att-1' }, mediaType: 'image/png', bytes: input.data.length, width: 100, height: 100 }
      },
    },
  }
  return { get: (name) => services[name] }
}

function fakeReq({ method = 'GET', url = '/', headers = {}, body = null }) {
  const stream = body === null ? Readable.from([]) : Readable.from([Buffer.isBuffer(body) ? body : Buffer.from(String(body))])
  Object.assign(stream, { method, url, headers: { host: '127.0.0.1:49289', ...headers } })
  return stream
}

function fakeRes() {
  const chunks = []
  const res = {
    status: 0,
    headers: {},
    chunks,
    writableEnded: false,
    headersSent: false,
    writeHead(status, headers) {
      res.status = status
      res.headers = { ...headers }
      res.headersSent = true
      return res
    },
    flushHeaders() {},
    write(chunk) {
      chunks.push(String(chunk))
      return true
    },
    end(chunk) {
      if (chunk) chunks.push(String(chunk))
      res.writableEnded = true
      return res
    },
    on() {},
  }
  return res
}

async function call(runtime, { method = 'GET', url, headers, body }) {
  const req = fakeReq({ method, url: `/paper-reader${url}`, headers, body })
  const res = fakeRes()
  await impl.handle(runtime, req, res)
  await waitEnded(res)
  return res
}

async function waitEnded(res, timeoutMs = 8000) {
  const started = Date.now()
  while (!res.writableEnded) {
    if (Date.now() - started > timeoutMs) throw new Error('响应超时未结束')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function jsonOf(res) {
  const raw = res.chunks.join('')
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error(`不是 JSON：${raw.slice(0, 400)}`)
  }
}

function sseOf(res) {
  const raw = res.chunks.join('')
  const frames = []
  for (const block of raw.split('\n\n')) {
    const line = block.trim()
    if (!line.startsWith('data: ')) continue
    try {
      frames.push(JSON.parse(line.slice(6)))
    } catch {
      throw new Error(`SSE 帧不是 JSON：${line.slice(0, 200)}`)
    }
  }
  return frames
}

// ---------------------------------------------------------------------------
// 准备假文档（直接写 store 的 meta.json 缓存）
// ---------------------------------------------------------------------------

const cacheDir = await mkdtemp(join(tmpdir(), 'pr-smoke-'))
const docId = createHash('sha1').update('smoke-doc').digest('hex').slice(0, 16)
const entry = {
  engineTag: 'pymupdf-v1',
  sig: 'smoke',
  sourcePath: '/tmp/smoke-paper.pdf',
  fileName: 'smoke-paper.pdf',
  sizeBytes: 123,
  openedAt: Date.now(),
  title: 'Long-read transcriptome sequencing reveals promoter diversity',
  authors: 'Kie Kyon Huang, et al.',
  subject: 'Genome Biology 2021',
  pageCount: 3,
  pages: [
    { n: 0, width: 595.28, height: 793.7, lines: [{ text: 'Abstract: long-read sequencing reveals promoter diversity in gastric cancer.', x0: 50, y0: 60, x1: 540, y1: 74 }] },
    { n: 1, width: 595.28, height: 793.7, lines: [{ text: 'Results: we identified 1234 alternative promoters across 24 samples.', x0: 50, y0: 60, x1: 540, y1: 74 }] },
    { n: 2, width: 595.28, height: 793.7, lines: [{ text: 'Methods: Nanopore sequencing and Iso-Seq were used for validation.', x0: 50, y0: 60, x1: 540, y1: 74 }] },
  ],
  outline: [{ title: 'Abstract', page: 0 }, { title: 'Results', page: 1 }, { title: 'Methods', page: 2 }],
  sections: [
    { title: 'Abstract', page: 0, text: 'Long-read sequencing reveals abundant promoter diversity in gastric cancer subtypes.' },
    { title: 'Results', page: 1, text: 'We identified 1234 alternative promoters across 24 samples, validated by Iso-Seq.' },
    { title: 'Methods', page: 2, text: 'Nanopore long-read sequencing and Iso-Seq validation were performed.' },
  ],
  figures: [],
  fullText: 'abstract results methods',
  fullTextByPage: [
    { page: 0, text: 'Long-read sequencing reveals abundant promoter diversity in gastric cancer subtypes. This study uses Nanopore sequencing to characterise promoter usage across 24 samples.' },
    { page: 1, text: 'We identified 1234 alternative promoters across 24 samples. Iso-Seq validated 87% of the detected isoforms in the validation cohort.' },
    { page: 2, text: 'Nanopore long-read sequencing and Iso-Seq validation were performed on gastric cancer organoids and primary tumours.' },
  ],
}
await mkdir(join(cacheDir, 'docs', docId), { recursive: true })
await writeFile(join(cacheDir, 'docs', docId, 'meta.json'), JSON.stringify(entry), 'utf8')

const xrayJson = {
  title_zh: '长读长测序揭示胃癌启动子多样性',
  one_liner: '用长读长测序揭示胃癌不同分子亚型的启动子使用差异。',
  tldr: ['长读长测序补全了启动子多样性', '1234 个可变启动子在 24 个样本中被发现'],
  research_question: '胃癌不同分子亚型的启动子使用有何差异？',
  why_matters: '启动子多样性影响肿瘤分型与治疗。',
  approach: [{ step: 'Nanopore 测序', detail: '对 24 个样本做长读长测序' }],
  key_findings: [{ claim: '鉴定出 1234 个可变启动子', evidence: '24 样本差异分析', page: 1 }],
  figures: [{ label: 'Fig. 1', page: 0, what: '研究设计', why: '展示样本与流程' }],
  terms: [{ term: 'alternative promoter', zh: '可变启动子', explain: '同一基因使用不同转录起始位点。', category: '概念' }],
  limitations: ['样本量有限'],
  open_questions: ['是否能在独立队列复现？'],
  reading_path: [{ step: '先读摘要', page: 0, why: '快速了解结论' }],
  _cached: false,
}

const ctx = fakeCtx({
  llm: fakeLlm((system) => {
    if (system.includes('Paper X-ray')) return JSON.stringify(xrayJson)
    if (system.includes('译者')) return '长读长测序揭示了胃癌中的启动子多样性。'
    if (system.includes('论文阅读搭档')) return '可变启动子（alternative promoter）指同一基因使用不同的转录起始位点。'
    if (system.includes('图注讲解员')) return '这张图展示了研究设计。'
    if (system.includes('精读助手')) return '这段话说明了长读长测序的结论。'
    return 'ok'
  }),
})

const runtime = { version: '0.1.0-test', config: { cacheDir }, ctx }

let passed = 0
async function check(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    console.error(`  ✗ ${name}\n    ${error && error.stack ? error.stack : error}`)
    process.exitCode = 1
  }
}

console.log('host smoke:')
await check('GET /health 返回 ok + model 信息', async () => {
  const res = await call(runtime, { url: '/health' })
  assert.equal(res.status, 200)
  const body = jsonOf(res)
  assert.equal(body.ok, true)
  assert.equal(body.model.model, MODEL.model)
  assert.ok(body.cacheDir)
})

await check('GET /page 返回文字层与图', async () => {
  const res = await call(runtime, { url: `/page?docId=${docId}&n=1` })
  assert.equal(res.status, 200)
  const body = jsonOf(res)
  assert.equal(body.page.n, 1)
  assert.equal(body.page.lines.length, 1)
  assert.match(body.page.lines[0].text, /1234/)
  assert.equal(body.page.imageUrl, `/paper-reader/page-image?docId=${docId}&n=1`)
})

await check('GET /search 命中段落（按页去重）', async () => {
  const res = await call(runtime, { url: `/search?docId=${docId}&q=promoter&limit=5` })
  const body = jsonOf(res)
  assert.equal(body.ok, true)
  assert.ok(body.hits.length >= 1)
  assert.ok(body.hits.every((hit) => typeof hit.page === 'number' && hit.text.length > 20))
})

await check('POST /translate 流式返回译文', async () => {
  const res = await call(runtime, {
    method: 'POST',
    url: '/translate',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId, text: 'Long-read sequencing reveals promoter diversity.' }),
  })
  assert.equal(res.status, 200)
  const frames = sseOf(res)
  const deltas = frames.filter((frame) => frame.type === 'delta')
  assert.ok(deltas.length >= 1)
  const result = frames.find((frame) => frame.type === 'result')
  assert.ok(result.translation.includes('启动子'))
  assert.equal(frames[frames.length - 1].type, 'done')
})

await check('POST /chat 流式回答术语问题', async () => {
  const res = await call(runtime, {
    method: 'POST',
    url: '/chat',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      docId,
      messages: [{ role: 'user', content: 'alternative promoter 是什么意思？' }],
      focus: { term: 'alternative promoter', page: 1 },
    }),
  })
  const frames = sseOf(res)
  assert.ok(frames.some((frame) => frame.type === 'delta'))
  const result = frames.find((frame) => frame.type === 'result')
  assert.match(result.reply, /可变启动子/)
  assert.equal(frames[frames.length - 1].type, 'done')
})

await check('POST /xray 返回结构化结果并写缓存', async () => {
  const res = await call(runtime, {
    method: 'POST',
    url: '/xray',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId }),
  })
  const frames = sseOf(res)
  const statuses = frames.filter((frame) => frame.type === 'status')
  assert.ok(statuses.length >= 2, '应有读取/分析状态帧')
  const result = frames.find((frame) => frame.type === 'result')
  assert.equal(result.xray.one_liner, xrayJson.one_liner)
  assert.equal(result.xray._cached, false)
  assert.ok(result.xray.key_findings[0].page === 1)
  const xrayDir = join(cacheDir, 'docs', docId)
  const xrayCaches = (await readdir(xrayDir)).filter((name) => name.startsWith('xray-') && name.endsWith('.json'))
  assert.ok(xrayCaches.length >= 1, `X-ray 缓存文件应存在（实际：${xrayCaches.join(',') || '无'}）`)
})

await check('POST /xray 第二次命中缓存', async () => {
  const res = await call(runtime, {
    method: 'POST',
    url: '/xray',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId }),
  })
  const frames = sseOf(res)
  const result = frames.find((frame) => frame.type === 'result')
  assert.equal(result.xray._cached, true)
})

await check('POST /explain(figure 不存在) 返回 error 帧而不是崩溃', async () => {
  const res = await call(runtime, {
    method: 'POST',
    url: '/explain',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId, kind: 'figure', figureId: 'fig-404' }),
  })
  const frames = sseOf(res)
  assert.ok(frames.some((frame) => frame.type === 'error'))
  assert.equal(frames[frames.length - 1].type, 'done')
})

await check('POST /translate 缺 text 返回 error 帧', async () => {
  const res = await call(runtime, {
    method: 'POST',
    url: '/translate',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ docId }),
  })
  const frames = sseOf(res)
  assert.ok(frames.some((frame) => frame.type === 'error'))
})

await check('GET /page 页码越界返回 500 JSON', async () => {
  const res = await call(runtime, { url: `/page?docId=${docId}&n=99` })
  assert.equal(res.status, 500)
  assert.equal(jsonOf(res).ok, false)
})

await check('GET /nonexistent 返回 404 JSON', async () => {
  const res = await call(runtime, { url: '/nonexistent' })
  assert.equal(res.status, 404)
  assert.equal(jsonOf(res).ok, false)
})

await check('runTool: figures / search / translate', async () => {
  const figures = await impl.runTool(runtime, { action: 'figures', docId })
  assert.equal(figures.ok, true)
  const search = await impl.runTool(runtime, { action: 'search', docId, query: 'Iso-Seq' })
  assert.equal(search.ok, true)
  assert.match(search.message, /第 2 页/)
  const translate = await impl.runTool(runtime, { action: 'translate', text: 'promoter diversity' })
  assert.equal(translate.ok, true)
  assert.match(translate.message, /启动子/)
})

await rm(cacheDir, { recursive: true, force: true })
console.log(`\n${passed} checks passed${process.exitCode ? ' (with failures)' : ''}`)
