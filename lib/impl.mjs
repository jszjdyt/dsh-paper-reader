/**
 * dsh-paper-reader — Host HTTP 调度层。
 *
 * 由 index.js 在每次请求时带着 rev 动态 import（绕开 ESM 缓存，改代码不用重启宿主）。
 * 因此本文件里对兄弟模块的引用必须走 load()，不能写静态 import。
 *
 * 路由（前缀 /paper-reader，均由 index.js 先做回环地址校验）：
 *   GET  /health          GET  /recent        GET  /search
 *   POST /open            POST /upload
 *   GET  /page            GET  /page-image    GET  /figure-image
 *   POST /xray            POST /translate     POST /explain      POST /chat   （后四个为 SSE）
 * 另有 runTool()，给 agent 工具 paper_reader 复用同一套实现。
 */

const MAX_JSON_BYTES = 4 * 1024 * 1024

const REV = (() => {
  try {
    return new URL(import.meta.url).searchParams.get('rev') || String(Date.now())
  } catch {
    return String(Date.now())
  }
})()

async function load(name) {
  return import(new URL(`./${name}?rev=${REV}`, import.meta.url).href)
}

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function sendError(res, status, error) {
  sendJson(res, status, { ok: false, error: error && error.message ? error.message : String(error) })
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error(`请求体过大（上限 ${Math.round(limit / 1024 / 1024)}MB）`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJsonBody(req) {
  const raw = await readBody(req, MAX_JSON_BYTES)
  if (!raw.length) return {}
  try {
    const value = JSON.parse(raw.toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请求体必须是 JSON 对象')
    return value
  } catch (error) {
    throw new Error(`请求 JSON 解析失败：${error.message}`)
  }
}

function openSse(res, onClose) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  if (typeof res.flushHeaders === 'function') res.flushHeaders()
  const controller = new AbortController()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    if (onClose) onClose()
    if (!res.writableEnded) res.end()
  }
  res.on('close', () => {
    if (!closed) {
      closed = true
      controller.abort()
    }
  })
  return {
    signal: controller.signal,
    send(payload) {
      if (res.writableEnded || closed) return
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    },
    end() {
      if (closed) return
      closed = true
      controller.abort()
      if (!res.writableEnded) res.end()
    },
  }
}

function sseHandler(res, handler) {
  const sse = openSse(res)
  const safeSend = (payload) => {
    try {
      sse.send(payload)
    } catch {}
  }
  Promise.resolve()
    .then(() => handler(sse))
    .catch((error) => {
      safeSend({ type: 'error', message: error && error.message ? error.message : String(error) })
    })
    .finally(() => {
      safeSend({ type: 'done' })
      sse.end()
    })
}

// ---------------------------------------------------------------------------
// agent 工具（paper_reader）：自愈注册
//
// 为什么不 import '@deepseek-ai/dsh-tools'：本插件是 workspace 里的 linked 安装，
// 宿主 ESM 解析钩子只对 profile 内模块的 bare specifier 生效，import 会 ERR_MODULE_NOT_FOUND。
// ctx.tools.register 本身接受普通对象，只要求 output { schema, render }，所以直接手写定义。
// 注册放在每次请求的最前面（幂等）：插件激活后第一次任何请求进来，工具就对所有 agent 可见。
// ---------------------------------------------------------------------------

function buildToolDefinition(runtimeRef) {
  return {
    name: 'paper_reader',
    description:
      '阅读/分析本地 PDF 论文（英文文献阅读助手）。action: ' +
      'open=打开并返回元信息/目录/图清单（path 必填）; ' +
      'xray=生成全文 X-ray 速览(一句话总结/研究问题/方法/关键发现/术语表/阅读路径); ' +
      'page=取某页文字（page 从 0 开始）; ' +
      'figures=列出图注与页码; ' +
      'translate=把英文段落翻成学术中文（text 必填，可带 context）; ' +
      'explain_figure=解释某张图（docId+figureId）; ' +
      'search=在全文中做关键词检索。' +
      '先 open（或用户给出 docId）再用其它 action；docId 从 open 的结果里拿。',
    parameters: {
      action: {
        type: 'string',
        enum: ['open', 'xray', 'page', 'figures', 'translate', 'explain_figure', 'search'],
        description: '要执行的操作',
      },
      path: { type: 'string', description: 'PDF 路径（open 时必填，绝对路径或相对 DSH 工作目录）' },
      docId: { type: 'string', description: '已打开文档的 docId（open 之后可用）' },
      page: { type: 'number', description: '页码，从 0 开始（page 用）' },
      text: { type: 'string', description: '待翻译的英文文本（translate 用）' },
      context: { type: 'string', description: '翻译上下文，可选（translate 用）' },
      figureId: { type: 'string', description: '图 id，如 fig-1（explain_figure 用）' },
      query: { type: 'string', description: '检索关键词（search 用）' },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => {
        const text = value && typeof value.message === 'string' ? value.message : JSON.stringify(value)
        return [{ type: 'text', text: String(text) }]
      },
    },
    execute: async (args) => {
      // 每次执行都加载一份新的 impl（带 rev），保证工具逻辑永远跟磁盘上的代码一致。
      const url = new URL(`./impl.mjs?rev=${Date.now()}-${Math.random().toString(36).slice(2)}`, import.meta.url)
      const fresh = await import(url.href)
      return fresh.runTool(runtimeRef, args || {})
    },
  }
}

function ensureToolRegistered(runtime) {
  const flag = globalThis.__DSH_PAPER_READER_TOOL__
  if (flag && flag.tools === true) return
  try {
    const ctx = runtime.ctx
    const tools = ctx && typeof ctx.get === 'function' ? ctx.get('tools') : null
    if (!tools || typeof tools.register !== 'function') return
    tools.register(buildToolDefinition(runtime))
    globalThis.__DSH_PAPER_READER_TOOL__ = { tools: true, at: Date.now() }
  } catch (error) {
    globalThis.__DSH_PAPER_READER_TOOL__ = { tools: false, error: String(error && error.message ? error.message : error), at: Date.now() }
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export async function handle(runtime, req, res) {
  ensureToolRegistered(runtime)
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const route = url.pathname.replace(/^\/paper-reader/, '')
  const method = req.method || 'GET'
  // pdf 引擎按需加载：引擎模块缺失时，翻译/讨论/X-ray 仍然可用，health 会报告原因。
  const store = await load('store.mjs')
  const pdf = await pdfEngineOptional()

  try {
    switch (route) {
      case '/health':
        return await handleHealth(runtime, res, store, pdf, url)
      case '/open':
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        return await handleOpen(runtime, req, res, store, pdfEngine(pdf))
      case '/upload':
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        return await handleUpload(runtime, req, res, store, pdfEngine(pdf))
      case '/page':
        return await handlePage(runtime, res, url, store)
      case '/page-image':
        return await handlePageImage(runtime, res, url, store, pdfEngine(pdf))
      case '/figure-image':
        return await handleFigureImage(runtime, res, url, store, pdfEngine(pdf))
      case '/recent':
        return await handleRecent(runtime, res, store)
      case '/search':
        return await handleSearch(runtime, res, url, store)
      case '/xray':
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        return sseHandler(res, (sse) => xrayStream(runtime, req, sse, store))
      case '/translate':
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        return sseHandler(res, (sse) => translateStream(runtime, req, sse, store))
      case '/explain':
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        return sseHandler(res, (sse) => explainStream(runtime, req, sse, store))
      case '/chat':
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST' })
        return sseHandler(res, (sse) => chatStream(runtime, req, sse, store))
      default:
        return sendJson(res, 404, { ok: false, error: `未知路由：${route}` })
    }
  } catch (error) {
    sendError(res, 500, error)
  }
}

async function pdfEngineOptional() {
  try {
    return await load('pdf.mjs')
  } catch {
    return null
  }
}

function pdfEngine(engine) {
  if (!engine) throw new Error('PDF 引擎模块不可用（lib/pdf.mjs 未就绪）')
  return engine
}


async function aiModule() {
  return load('ai.mjs')
}

function modelKeyOf(ai, runtime) {
  try {
    const model = ai.resolveModel(runtime)
    return model ? `${model.provider}/${model.model}` : 'default'
  } catch {
    return 'default'
  }
}

/** X-ray 缓存键带提示词版本：改了 X-ray prompt/页码规则就 bump，旧缓存自动失效。 */
const XRAY_CACHE_VERSION = 'xray-v2'
function xrayKeyOf(ai, runtime) {
  return `${modelKeyOf(ai, runtime)}|${XRAY_CACHE_VERSION}`
}

function pageUrl(docId, n) {
  return `/paper-reader/page-image?docId=${docId}&n=${n}`
}

function figureUrl(docId, id) {
  return `/paper-reader/figure-image?docId=${docId}&fig=${encodeURIComponent(id)}`
}

function docSummary(entry, docId) {
  return {
    docId,
    path: entry.sourcePath,
    fileName: entry.fileName,
    title: entry.title,
    authors: entry.authors,
    pageCount: entry.pageCount,
    figures: entry.figures.map((figure) => ({ ...figure, imageUrl: figureUrl(docId, figure.id) })),
    outline: entry.outline,
    sections: entry.sections.map((section) => ({ title: section.title, page: section.page, chars: section.text.length })),
  }
}

// ---------------------------------------------------------------------------
// 只读 / 打开
// ---------------------------------------------------------------------------

/** /health?diag=1：只读诊断（tools 服务、工具注册标记、agent 数），用于排障。 */
async function toolDiagnostics(runtime) {
  const ctx = runtime.ctx
  const out = { tools: false, toolNames: [], agents: 0, registeredFlag: globalThis.__DSH_PAPER_READER_TOOL__ || null }
  let tools = null
  try {
    tools = ctx.get('tools')
  } catch (error) {
    out.toolsError = String(error)
  }
  out.tools = Boolean(tools && typeof tools.register === 'function')
  if (tools && typeof tools.schemas === 'function') {
    try {
      out.toolNames = (tools.schemas() || []).map((schema) => schema && schema.name).filter(Boolean)
    } catch (error) {
      out.schemasError = String(error && error.stack ? error.stack : error)
    }
  }
  try {
    const agents = ctx.get('agents')
    out.agents = agents && typeof agents.list === 'function' ? agents.list().length : 0
  } catch (error) {
    out.agentsError = String(error)
  }
  return out
}

async function handleHealth(runtime, res, store, pdf, url) {
  const ai = await aiModule()
  if (url && url.searchParams.get('diag') === '1') {
    const diag = await toolDiagnostics(runtime)
    return sendJson(res, 200, { ok: true, version: runtime.version, diag })
  }
  const [engine, model] = await Promise.all([
    pdf ? pdf.detectEngine().catch((error) => ({ ok: false, error: error.message })) : Promise.resolve({ ok: false, error: 'lib/pdf.mjs 未就绪' }),
    ai.describeModel(runtime).catch((error) => ({ available: false, error: error.message })),
  ])
  sendJson(res, 200, {
    ok: true,
    version: runtime.version,
    engine,
    model,
    cacheDir: store.cacheRoot(runtime),
    routes: ['open', 'upload', 'page', 'page-image', 'figure-image', 'xray', 'translate', 'explain', 'chat', 'recent', 'search'],
  })
}

async function handleOpen(runtime, req, res, store, pdf) {
  const body = await readJsonBody(req)
  let result
  if (body.docId) result = await store.getDoc(runtime, body.docId)
  else if (body.path) result = await store.openPath(runtime, pdf, body.path)
  else throw new Error('需要 path 或 docId')
  sendJson(res, 200, { ok: true, doc: result.doc, cached: Boolean(result.cached) })
}

async function handleUpload(runtime, req, res, store, pdf) {
  const maxMB = Number(runtime.config && runtime.config.maxUploadMB) || 150
  const limit = maxMB * 1024 * 1024
  const contentType = String(req.headers['content-type'] || '')
  if (contentType && !contentType.includes('pdf') && !contentType.includes('octet-stream')) {
    // 不硬性失败：浏览器偶发会带 application/x-www-form-urlencoded，最终仍以 %PDF- 魔数判断
  }
  const raw = await readBody(req, limit)
  if (raw.length < 5 || raw.toString('latin1', 0, 5) !== '%PDF-') {
    throw new Error('上传内容不是有效的 PDF（缺少 %PDF- 文件头）')
  }
  let fileName = 'paper.pdf'
  try {
    const header = req.headers['x-paper-name']
    if (header) fileName = decodeURIComponent(String(header)) || fileName
  } catch {}
  const result = await store.openBuffer(runtime, pdf, raw, fileName)
  sendJson(res, 200, { ok: true, doc: result.doc, cached: Boolean(result.cached) })
}

async function handlePage(runtime, res, url, store) {
  const docId = String(url.searchParams.get('docId') || '')
  const n = Number(url.searchParams.get('n'))
  const entry = await store.getEntry(runtime, docId)
  if (!Number.isInteger(n) || n < 0 || n >= entry.pageCount) throw new Error(`页码越界：${n}`)
  const page = entry.pages[n]
  sendJson(res, 200, {
    ok: true,
    page: {
      n,
      width: page.width,
      height: page.height,
      imageUrl: pageUrl(docId, n),
      lines: page.lines,
      figures: entry.figures.filter((figure) => figure.page === n).map((figure) => ({ ...figure, imageUrl: figureUrl(docId, figure.id) })),
    },
  })
}

async function sendPng(res, rendered) {
  const png = rendered && rendered.png
  if (!png || !png.length) throw new Error('渲染失败：没有返回图片')
  res.writeHead(200, {
    'content-type': 'image/png',
    'content-length': png.length,
    'cache-control': 'public, max-age=31536000, immutable',
  })
  res.end(png)
}

async function handlePageImage(runtime, res, url, store, pdf) {
  const docId = String(url.searchParams.get('docId') || '')
  const n = Number(url.searchParams.get('n'))
  if (!Number.isInteger(n)) throw new Error('缺少页码 n')
  const rendered = await store.pageImage(runtime, pdf, docId, n, url.searchParams.get('w'))
  await sendPng(res, rendered)
}

async function handleFigureImage(runtime, res, url, store, pdf) {
  const docId = String(url.searchParams.get('docId') || '')
  const fig = String(url.searchParams.get('fig') || '')
  if (!fig) throw new Error('缺少 fig')
  const rendered = await store.figureImage(runtime, pdf, docId, fig, url.searchParams.get('w'))
  await sendPng(res, rendered)
}

async function handleRecent(runtime, res, store) {
  const items = await store.listRecent(runtime)
  sendJson(res, 200, { ok: true, items })
}

async function handleSearch(runtime, res, url, store) {
  const docId = String(url.searchParams.get('docId') || '')
  const query = String(url.searchParams.get('q') || url.searchParams.get('query') || '')
  const limit = Number(url.searchParams.get('limit')) || 8
  if (!query.trim()) throw new Error('缺少检索词 q')
  const hits = await store.searchText(runtime, docId, query, limit)
  sendJson(res, 200, { ok: true, hits })
}

// ---------------------------------------------------------------------------
// SSE：X-ray / 翻译 / 图解 / 讨论
// ---------------------------------------------------------------------------

function ensureSseDoc(body) {
  if (!body.docId) throw new Error('缺少 docId')
  return String(body.docId)
}

async function xrayStream(runtime, req, sse, store) {
  const ai = await aiModule()
  const body = await readJsonBody(req)
  const docId = ensureSseDoc(body)
  const entry = await store.getEntry(runtime, docId)
  const modelKey = xrayKeyOf(ai, runtime)
  if (!body.force) {
    const cached = await store.readXray(runtime, docId, modelKey)
    if (cached) {
      sse.send({ type: 'result', xray: { ...cached, _cached: true } })
      return
    }
  }
  sse.send({ type: 'status', stage: 'read', message: `已打开 ${entry.pageCount} 页 / ${(entry.fullText.length / 1000).toFixed(1)}k 字符` })
  const xray = await ai.buildXray(runtime, entry, {
    signal: sse.signal,
    onStatus: (message) => sse.send({ type: 'status', stage: 'analyze', message }),
  })
  await store.writeXray(runtime, docId, modelKey, xray)
  sse.send({ type: 'result', xray: { ...xray, _cached: false } })
}

async function translateStream(runtime, req, sse, store) {
  const ai = await aiModule()
  const body = await readJsonBody(req)
  const text = String(body.text || '')
  if (!text.trim()) throw new Error('缺少待翻译文本')
  const translation = await ai.translateStream(
    runtime,
    { text, context: body.context, targetLang: body.targetLang || (runtime.config && runtime.config.translateTarget) || 'zh-CN', signal: sse.signal },
    (delta) => sse.send({ type: 'delta', text: delta }),
  )
  const trimmed = translation.trim()
  if (!trimmed) throw new Error('模型没有返回译文')
  sse.send({ type: 'result', translation: trimmed, notes: [] })
}

function nearbyPageText(entry, page, radius = 0) {
  const from = Math.max(0, page - radius)
  const to = Math.min(entry.pageCount, page + radius + 1)
  const parts = []
  for (let n = from; n < to; n += 1) {
    const lines = entry.pages[n] ? entry.pages[n].lines : []
    parts.push(lines.map((line) => line.text).join('\n'))
  }
  return parts.join('\n\n')
}

async function explainStream(runtime, req, sse, store) {
  const ai = await aiModule()
  const body = await readJsonBody(req)
  const docId = ensureSseDoc(body)
  const entry = await store.getEntry(runtime, docId)
  const kind = body.kind === 'passage' ? 'passage' : 'figure'
  if (kind === 'figure') {
    if (!body.figureId) throw new Error('缺少 figureId')
    const figure = entry.figures.find((item) => item.id === body.figureId)
    if (!figure) throw new Error(`找不到图：${body.figureId}`)
    const info = await ai.describeModel(runtime, sse.signal)
    let png = null
    if (info.vision) {
      try {
        const engine = await pdfEngineOptional()
        if (engine) png = (await store.figureImage(runtime, engine, docId, body.figureId, 1400)).png
      } catch {
        png = null
      }
    }
    const explanation = await ai.explainStream(
      runtime,
      { entry, docId, kind, figure, png, page: figure.page, question: body.question, signal: sse.signal },
      (delta) => sse.send({ type: 'delta', text: delta }),
    )
    sse.send({ type: 'result', explanation: explanation.trim() })
    return
  }
  const page = Number.isInteger(body.page) ? body.page : null
  const text = String(body.text || '')
  if (!text.trim()) throw new Error('缺少选中文本')
  const explanation = await ai.explainStream(
    runtime,
    { entry, docId, kind, page, text, question: body.question, signal: sse.signal },
    (delta) => sse.send({ type: 'delta', text: delta }),
  )
  sse.send({ type: 'result', explanation: explanation.trim() })
}

async function chatStream(runtime, req, sse, store) {
  const ai = await aiModule()
  const body = await readJsonBody(req)
  const docId = ensureSseDoc(body)
  const entry = await store.getEntry(runtime, docId)
  const xray = await store.readXray(runtime, docId, xrayKeyOf(ai, runtime))
  const reply = await ai.chatStream(
    runtime,
    { entry, docId, xray, messages: body.messages, focus: body.focus, signal: sse.signal },
    (delta) => sse.send({ type: 'delta', text: delta }),
  )
  sse.send({ type: 'result', reply: reply.trim() })
}

// ---------------------------------------------------------------------------
// agent 工具（paper_reader）
// ---------------------------------------------------------------------------

function toolMessage(runtime, message, extra) {
  return { ok: true, message, ...(extra || {}) }
}

async function requireEntry(runtime, store, pdf, args) {
  if (args.docId) return { entry: await store.getEntry(runtime, String(args.docId)), docId: String(args.docId) }
  if (args.path) {
    const opened = await store.openPath(runtime, pdf, String(args.path))
    return { entry: await store.getEntry(runtime, opened.docId), docId: opened.docId }
  }
  throw new Error('需要 path 或 docId（先 open 一篇论文）')
}

export async function runTool(runtime, args) {
  const store = await load('store.mjs')
  const pdf = await pdfEngineOptional()
  const ai = await aiModule()
  const action = String(args && args.action ? args.action : 'open')
  try {
    if (action === 'open') {
      if (!args.path) throw new Error('open 需要 path')
      const opened = await store.openPath(runtime, pdfEngine(pdf), String(args.path))
      const entry = await store.getEntry(runtime, opened.docId)
      const lines = [
        `已打开《${entry.title || entry.fileName}》（${entry.pageCount} 页，docId=${opened.docId}）`,
        entry.authors ? `作者：${entry.authors}` : '',
        entry.sections.length ? `章节：${entry.sections.map((s) => `${s.title}(p.${s.page + 1})`).join('；')}` : '',
        entry.figures.length ? `图：${entry.figures.map((f) => `${f.label}(p.${f.page + 1})`).join('；')}` : '',
        `接下来可调用 paper_reader(action=xray|page|figures|translate|explain_figure|search)`,
      ].filter(Boolean)
      return toolMessage(runtime, lines.join('\n'), { doc: docSummary(entry, opened.docId) })
    }
    if (action === 'xray') {
      const { entry, docId } = await requireEntry(runtime, store, pdf, args)
      const modelKey = xrayKeyOf(ai, runtime)
      let xray = args.force ? null : await store.readXray(runtime, docId, modelKey)
      const cached = Boolean(xray)
      if (!xray) {
        xray = await ai.buildXray(runtime, entry)
        await store.writeXray(runtime, docId, modelKey, xray)
      }
      return toolMessage(runtime, `《${entry.title || entry.fileName}》X-ray${cached ? '（缓存）' : ''}：\n\n` + (await ai.xrayToMarkdown(xray)), { xray, docId })
    }
    if (action === 'page') {
      const { entry } = await requireEntry(runtime, store, pdf, args)
      const n = Number.isInteger(args.page) ? args.page : 0
      if (n < 0 || n >= entry.pageCount) throw new Error(`页码越界：${n}（共 ${entry.pageCount} 页，从 0 开始）`)
      const text = entry.pages[n].lines.map((line) => line.text).join('\n')
      return toolMessage(runtime, `第 ${n + 1} 页（page=${n}，共 ${entry.pageCount} 页）：\n\n${text.slice(0, 8000)}`, { page: n, text })
    }
    if (action === 'figures') {
      const { entry } = await requireEntry(runtime, store, pdf, args)
      if (!entry.figures.length) return toolMessage(runtime, '这篇 PDF 里没有检测到图。')
      const lines = entry.figures.map((figure) => `- ${figure.label} [page=${figure.page}] ${figure.caption ? figure.caption.slice(0, 300) : ''}`)
      return toolMessage(runtime, `检测到 ${entry.figures.length} 张图：\n${lines.join('\n')}`, { figures: entry.figures })
    }
    if (action === 'translate') {
      if (!args.text) throw new Error('translate 需要 text')
      let context = args.context || ''
      const translation = await ai.translateStream(runtime, { text: String(args.text), context: String(context) })
      return toolMessage(runtime, translation.trim(), { translation: translation.trim() })
    }
    if (action === 'explain_figure') {
      const { entry, docId } = await requireEntry(runtime, store, pdf, args)
      if (!args.figureId) throw new Error('explain_figure 需要 figureId（可用 action=figures 查看）')
      const figure = entry.figures.find((item) => item.id === String(args.figureId))
      if (!figure) throw new Error(`找不到图：${args.figureId}`)
      const info = await ai.describeModel(runtime)
      let png = null
      if (info.vision) {
        try {
          png = (await store.figureImage(runtime, pdf, docId, figure.id, 1400)).png
        } catch {}
      }
      const explanation = await ai.explainStream(runtime, { entry, docId, kind: 'figure', figure, png, page: figure.page, question: args.question })
      return toolMessage(runtime, explanation.trim(), { explanation: explanation.trim(), figure: { id: figure.id, label: figure.label, page: figure.page } })
    }
    if (action === 'search') {
      const { entry, docId } = await requireEntry(runtime, store, pdf, args)
      if (!args.query) throw new Error('search 需要 query')
      const hits = await store.searchText(runtime, docId, String(args.query), 8)
      if (!hits.length) return toolMessage(runtime, `没有找到与「${args.query}」相关的段落。`)
      const lines = hits.map((hit) => `（第 ${hit.page + 1} 页）${hit.text.slice(0, 600)}`)
      return toolMessage(runtime, `检索「${args.query}」命中 ${hits.length} 段：\n\n${lines.join('\n\n')}`, { hits })
    }
    throw new Error(`未知 action：${action}`)
  } catch (error) {
    return { ok: false, message: `paper_reader 失败：${error && error.message ? error.message : String(error)}` }
  }
}
